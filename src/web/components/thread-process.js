// 右侧任务记录三层阅读深度渲染器：
// Depth 1（协作概览）、Depth 2（点击节点内联详情）、Depth 3（原始执行日志）。
// 硬不变量：auth-required 与 input-required 的交互表单只在顶部「待你处理」区渲染唯一 1 份 DOM。

import { renderMarkdown } from "../markdown.js";
import {
  explainFailureVM,
  redactSensitiveDisplayText,
  resolveTaskFailureInfo,
} from "../thread-view-model.js";
import {
  actorDisplayName,
  agentDisplayName,
  escapeHtml,
  formatDateTime,
  formatDuration,
  formatRelativeTime,
  isLoopbackHostname,
  messageKindLabel,
  parseSafeHttpUrl,
  renderAttachmentsBar,
  sortAgentsForDisplay,
  stateLabel,
  stateTone,
} from "../utils.js";
import { renderTaskAuthControls, renderTaskReplyForm } from "./task-actions.js";
import { renderWorkflowActionControls } from "./workflow-actions.js";

function formatNodeTimingLabel(node) {
  if (!node) return "";
  if (node.state === "submitted" && node.queueWaitMs !== null && node.queueWaitMs !== undefined) {
    return `已排队 ${formatDuration(node.queueWaitMs)}`;
  }
  if (node.state === "working") {
    if (node.queueWaitMs !== null && node.queueWaitMs !== undefined && node.execDurationMs !== null && node.execDurationMs !== undefined) {
      return `排队 ${formatDuration(node.queueWaitMs)} · 执行 ${formatDuration(node.execDurationMs)}`;
    }
    if (node.execDurationMs !== null && node.execDurationMs !== undefined) {
      return `已持续 ${formatDuration(node.execDurationMs)}`;
    }
  }
  return node.durationMs !== null && node.durationMs !== undefined ? formatDuration(node.durationMs) : "";
}

function renderRedactedEvidenceFold(rawEvidence, { label = "技术细节（已脱敏）" } = {}) {
  const safe = redactSensitiveDisplayText(rawEvidence || "").trim();
  if (!safe) return "";
  return `
    <details class="tr-subfold tr-evidence-fold">
      <summary>${escapeHtml(label)}</summary>
      <pre class="code-box tr-raw-pre">${escapeHtml(safe)}</pre>
    </details>
  `;
}

function formatStructuredJsonPreview(value, { redact = false, maxChars = 4000 } = {}) {
  if (value === undefined || value === null) return "";
  let text = "";
  try {
    text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  } catch {
    text = String(value);
  }
  if (redact) text = redactSensitiveDisplayText(text);
  if (text.length > maxChars) {
    return `${text.slice(0, maxChars)}\n…（内容较长已截断，完整内容请查看原始执行日志）`;
  }
  return text;
}

function renderStructuredResultBox(structuredResult, { open = false, label = "结构化结果", redact = false } = {}) {
  if (!structuredResult || typeof structuredResult !== "object") return "";
  const previewText = formatStructuredJsonPreview(
    structuredResult.data !== undefined && !structuredResult.transfer ? structuredResult.data : structuredResult,
    { redact }
  );
  if (!previewText) return "";
  if (open) {
    return `
      <div class="tr-structured-box">
        <div class="tr-detail-label">${escapeHtml(label)}</div>
        <pre class="code-box tr-structured-pre">${escapeHtml(previewText)}</pre>
      </div>
    `;
  }
  return `
    <details class="tr-subfold tr-structured-fold">
      <summary>${escapeHtml(label)}</summary>
      <pre class="code-box tr-structured-pre">${escapeHtml(previewText)}</pre>
    </details>
  `;
}

// 除 http(s) 外恢复 hub://files/<id> 交付物为可下载链接，其余协议仍降级为纯文本
function resolveDeliverableHref(raw) {
  const s = String(raw || "").trim();
  const m = /^hub:\/\/files\/([a-zA-Z0-9_-]+)(?:\?[^#\s<>"'`]*)?$/i.exec(s);
  if (m) return `/api/v1/files/${encodeURIComponent(m[1])}`;
  return parseSafeHttpUrl(s)?.href || "";
}

function renderDeliverablesChips(deliverables = []) {
  if (!Array.isArray(deliverables) || !deliverables.length) return "";
  const linkItems = deliverables.filter((d) => d.kind === "link" || (!d.kind && (d.url || d.uri)));
  const attItems = deliverables.filter((d) => d.kind === "attachment");
  const linksHtml = linkItems
    .map((d) => {
      const safeUrl = resolveDeliverableHref(d.url || d.uri);
      const prTag = d.type === "pr" && d.number ? `PR #${d.number}` : "";
      const label = prTag
        ? (d.title ? `${d.title} · ${prTag}` : (d.repo ? `${d.repo} ${prTag}` : prTag))
        : (d.title || (d.repo && d.number ? `${d.repo}#${d.number}` : (d.url || d.uri || "交付物")));
      const icon = d.type === "pr" ? "🔀" : d.type === "doc" ? "📄" : d.type === "commit" ? "📌" : "🔗";
      if (safeUrl) {
        return `<a class="tr-deliv-chip" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer"><span>${icon}</span><span class="truncate">${escapeHtml(label)}</span></a>`;
      }
      return `<span class="tr-deliv-chip"><span>${icon}</span><span class="truncate">${escapeHtml(label)}</span></span>`;
    })
    .join("");
  const attsHtml = attItems.length ? renderAttachmentsBar(attItems) : "";
  if (!linksHtml && !attsHtml) return "";
  return `
    <div class="tr-deliverables">
      ${linksHtml ? `<div class="tr-deliv-links">${linksHtml}</div>` : ""}
      ${attsHtml}
    </div>
  `;
}

function renderHeader(vm, { rawLogMode = false, menuOpen = false } = {}) {
  const { header } = vm;
  const metaParts = [
    `发起人：${header.fromName}`,
    header.createdAt ? formatRelativeTime(header.createdAt) : "",
    header.totalDurationMs > 0 ? `耗时 ${formatDuration(header.totalDurationMs)}` : "",
  ].filter(Boolean);

  const primaryActions = [];
  const hasActiveWf = Boolean(header.workflowRun && ["running", "waiting_confirm", "paused_error"].includes(header.workflowRun.status));
  const cancelableTasks = Array.isArray(header.cancelableTasks) ? header.cancelableTasks : [];
  if (header.activeCoordinator) {
    const rootId = escapeHtml(header.activeCoordinator.root_task_id);
    primaryActions.push(
      `<button type="button" class="btn btn-danger btn-sm" data-coord-stop="${rootId}" data-coord-root="${rootId}">停止协作</button>`
    );
  } else if (hasActiveWf) {
    primaryActions.push(
      `<button type="button" class="btn btn-danger btn-sm" data-wf-cancel="${escapeHtml(header.workflowRun.id)}">终止流程</button>`
    );
  } else {
    if (cancelableTasks.length === 1) {
      const t = cancelableTasks[0];
      primaryActions.push(
        `<button type="button" class="btn btn-danger btn-sm" data-cancel-task="${escapeHtml(t.id)}" data-cancel-task-state="${escapeHtml(t.state || "")}">取消任务</button>`
      );
    } else if (cancelableTasks.length > 1) {
      primaryActions.push(
        `<button type="button" class="btn btn-danger btn-sm" data-cancel-thread="${escapeHtml(header.contextId)}" data-cancel-thread-count="${cancelableTasks.length}">取消全部任务（${cancelableTasks.length}）</button>`
      );
    }
    if (header.latestCoordinator) {
      const rootId = escapeHtml(header.latestCoordinator.root_task_id);
      primaryActions.push(
        `<button type="button" class="btn btn-primary btn-sm" data-coord-continue-toggle="${rootId}" data-toggle-coord-continue="${rootId}">继续推进（+4 轮）</button>`
      );
    }
  }

  const deleteDisabledReason = header.activeCoordinator
    ? "协作正在进行中，请先点击「停止协作」后再删除"
    : hasActiveWf
      ? "流程尚未结束，请先点击「终止流程」后再删除"
      : "任务尚未结束，请先点击「取消任务」后再删除";

  return `
    <header class="tr-header">
      <div class="tr-header-main">
        <div class="tr-header-title-row">
          <h2 class="tr-title">${escapeHtml(header.title)}</h2>
          <span class="tr-status-badge is-${escapeHtml(header.overallStatusTone)}">${escapeHtml(header.overallStatusLabel)}</span>
        </div>
        <div class="tr-header-meta muted">${escapeHtml(metaParts.join(" · "))}</div>
      </div>
      <div class="tr-header-actions">
        ${primaryActions.join("")}
        <div class="tr-more-wrap">
          <button type="button" class="btn btn-ghost btn-sm tr-more-btn" data-toggle-thread-menu aria-expanded="${menuOpen ? "true" : "false"}" title="更多操作">···</button>
          <div class="tr-more-menu${menuOpen ? "" : " hidden"}" data-thread-more-menu>
            <button type="button" class="tr-menu-item" data-toggle-raw-log>
              ${rawLogMode ? "✓ 退出原始执行日志" : "查看原始执行日志"}
            </button>
            <button type="button" class="tr-menu-item" data-thread-relay-latest>接力给下一位</button>
            <button type="button" class="tr-menu-item" id="thread-make-schedule-btn" data-thread-make-schedule>设为定时任务</button>
            <button type="button" class="tr-menu-item" data-copy-context-id="${escapeHtml(header.contextId)}">复制记录编号</button>
            <button type="button" class="tr-menu-item is-danger" data-delete-thread="${escapeHtml(header.contextId)}" ${header.canDelete ? "" : `disabled title="${escapeHtml(deleteDisabledReason)}"`}>删除记录</button>
          </div>
        </div>
      </div>
    </header>
  `;
}

function renderRequirement(vm, { expanded = false } = {}) {
  const { requirement } = vm;
  if (!requirement.text && !requirement.attachments.length) return "";
  // 与标题完全一致且无附件时，不再重复占据一块高度
  if (requirement.redundantWithTitle && !requirement.attachments.length) return "";

  const displayText = !expanded && requirement.isLong ? requirement.previewText : requirement.text;
  return `
    <section class="tr-section tr-requirement">
      <div class="tr-section-head">
        <span class="tr-section-title">你的需求</span>
        ${
          requirement.isLong
            ? `<button type="button" class="btn btn-ghost btn-sm tr-inline-toggle" data-toggle-requirement>${expanded ? "收起" : "展开"}</button>`
            : ""
        }
      </div>
      ${displayText ? `<div class="tr-req-body md-content">${renderMarkdown(displayText)}</div>` : ""}
      ${requirement.attachments.length ? renderAttachmentsBar(requirement.attachments) : ""}
    </section>
  `;
}

// 顶部「待你处理」区：唯一表单 DOM 承载点（复用共享 workflow-actions / task-actions 组件）
function renderActionZone(vm, { agentMap = null, controllerMap = null, replyFilesMap = null } = {}) {
  if (!vm.actionItems.length) return "";
  const cards = vm.actionItems
    .map((item) => {
      if (item.kind === "auth") {
        const t = item.task;
        const lastAuth = [...(t.messages || [])].reverse().find((m) => m.kind === "auth_request");
        const reason = String(lastAuth?.data?.reason || lastAuth?.body || "").trim();
        const agName = actorDisplayName(t.to_agent_id, agentMap, controllerMap);
        return `
          <div class="tr-action-card is-auth" data-action-task-id="${escapeHtml(t.id)}">
            <div class="tr-action-head">
              <span class="pill pill-danger">待你审批</span>
              <strong>${escapeHtml(agName)}</strong>
              <span class="muted truncate">${escapeHtml(t.title || "")}</span>
            </div>
            ${reason ? `<div class="tr-action-body">${escapeHtml(reason)}</div>` : ""}
            ${renderTaskAuthControls(t, { compact: false, notePlaceholder: "审批备注（可选）..." })}
          </div>
        `;
      }

      if (item.kind === "input") {
        const t = item.task;
        const lastQ = [...(t.messages || [])].reverse().find((m) => m.kind === "question");
        const promptText = String(lastQ?.body || "需要你补充信息");
        const agName = actorDisplayName(t.to_agent_id, agentMap, controllerMap);
        return `
          <div class="tr-action-card is-input" data-action-task-id="${escapeHtml(t.id)}">
            <div class="tr-action-head">
              <span class="pill pill-warning">等你回复</span>
              <strong>${escapeHtml(agName)}</strong>
              <span class="muted truncate">${escapeHtml(t.title || "")}</span>
            </div>
            <div class="tr-action-body md-content">${renderMarkdown(promptText)}</div>
            ${renderTaskReplyForm(t, {
              filesMap: replyFilesMap,
              showCancel: true,
              placeholder: "输入补充说明...",
              submitHtml: "发送回复",
            })}
          </div>
        `;
      }

      if (item.kind === "workflow_confirm") {
        const run = item.run;
        const curIdx = Number(run.current_step_index || 0);
        const steps = Array.isArray(run.steps) ? run.steps : [];
        const curStep = steps[curIdx];
        const curState = run.step_states?.[curIdx];
        const isParallelWf =
          run.is_dag === true ||
          run.mode === "parallel" ||
          run.mode === "dag" ||
          steps.some((st) => Array.isArray(st?.depends_on));
        const stepTag = !isParallelWf && steps.length > 0
          ? `第 ${Math.min(curIdx + 1, steps.length)}/${steps.length} 步${curStep?.name ? ` · ${curStep.name}` : ""}`
          : (curStep?.name || "当前步骤");
        return `
          <div class="tr-action-card is-input" data-action-run-id="${escapeHtml(run.id)}">
            <div class="tr-action-head">
              <span class="pill pill-warning">待你确认</span>
              <strong>${escapeHtml(run.playbook_name || "协作流程")}</strong>
              <span class="muted">${escapeHtml(stepTag)}</span>
            </div>
            ${curState?.summary ? `<div class="tr-action-body md-content">${renderMarkdown(String(curState.summary).slice(0, 1200))}</div>` : ""}
            ${renderWorkflowActionControls(run, { prefix: "wf" })}
          </div>
        `;
      }

      if (item.kind === "workflow_error") {
        const run = item.run;
        const curIdx = Number(run.current_step_index || 0);
        const isGateBlocked = Boolean(run.step_states?.[curIdx]?.gate_blocked);
        const fInfo = item.failureInfo || explainFailureVM(run.error_message, { agentName: run.playbook_name || "" });
        const wfEvidence = fInfo.rawEvidence || fInfo.error_text || "";
        const showWfEvidence = wfEvidence && wfEvidence !== fInfo.summary;
        return `
          <div class="tr-action-card ${fInfo.isCapacityBlocked ? "is-warn" : "is-error"}" data-action-run-id="${escapeHtml(run.id)}">
            <div class="tr-action-head">
              <span class="pill ${fInfo.isCapacityBlocked ? "pill-warning" : "pill-danger"}">${isGateBlocked ? "检查关卡待放行" : fInfo.isCapacityBlocked ? escapeHtml(fInfo.label || "额度阻塞") : fInfo.isAuthExpired ? "需重新登录" : "流程受阻"}</span>
              <strong>${escapeHtml(run.playbook_name || "协作流程")}</strong>
            </div>
            ${
              !isGateBlocked
                ? `<div class="tr-failure-box${fInfo.isCapacityBlocked ? " is-warn" : ""}">
                    <div class="tr-failure-summary">${escapeHtml(fInfo.summary)}</div>
                    ${fInfo.suggestion ? `<div class="tr-failure-suggestion">${escapeHtml(fInfo.suggestion)}</div>` : ""}
                    ${showWfEvidence ? renderRedactedEvidenceFold(wfEvidence) : ""}
                  </div>`
                : ""
            }
            ${renderWorkflowActionControls(run, { prefix: "wf", showErrorSummary: false, hideRetry: !isGateBlocked && fInfo.canDirectRetry === false })}
          </div>
        `;
      }

      if (item.kind === "failed" || item.kind === "empty_receipt") {
        const t = item.task;
        const agName = actorDisplayName(t.to_agent_id, agentMap, controllerMap);
        const isEmpty = item.kind === "empty_receipt";
        const failInfo = !isEmpty
          ? (item.failureInfo || resolveTaskFailureInfo(t, { agentName: agName, schemaValidation: t.receipt_schema_validation || t.progress?.receipt_schema_validation || null }))
          : null;
        const isCapBlocked = Boolean(failInfo?.isCapacityBlocked);
        const isAuthExpired = Boolean(failInfo?.isAuthExpired);
        const isRestricted = Boolean(t.state === "rejected" || isCapBlocked || isAuthExpired || failInfo?.canDirectRetry === false);
        const useWarnTone = isEmpty || isCapBlocked;
        const pillLabel = isEmpty
          ? "空回执"
          : isCapBlocked
            ? (failInfo.label || "额度阻塞")
            : isAuthExpired
              ? "需重新登录"
              : "执行异常";
        const evidenceText = !isEmpty ? (failInfo?.rawEvidence || failInfo?.error_text || "") : "";
        const showEvidence = evidenceText && evidenceText !== failInfo?.summary;
        return `
          <div class="tr-action-card ${useWarnTone ? "is-warn" : "is-error"}" data-action-task-id="${escapeHtml(t.id)}">
            <div class="tr-action-head">
              <span class="pill ${useWarnTone ? "pill-warning" : "pill-danger"}">${escapeHtml(pillLabel)}</span>
              <strong>${escapeHtml(agName)}</strong>
              <span class="muted truncate">${escapeHtml(t.title || "")}</span>
            </div>
            ${
              isEmpty
                ? `<div class="tr-failure-box is-warn">
                    <div class="tr-failure-summary">成员标记完成，但未返回正文、附件或结构化结果。</div>
                    <div class="tr-failure-suggestion">可先核对记录确认是否有遗漏输出，再决定是否重试。</div>
                  </div>`
                : `<div class="tr-failure-box${isCapBlocked ? " is-warn" : ""}">
                    <div class="tr-failure-summary">${escapeHtml(failInfo.summary)}</div>
                    ${failInfo.suggestion ? `<div class="tr-failure-suggestion">${escapeHtml(failInfo.suggestion)}</div>` : ""}
                    ${showEvidence ? renderRedactedEvidenceFold(evidenceText) : ""}
                  </div>`
            }
            <div class="tr-action-controls">
              ${!isRestricted ? `<button type="button" class="btn btn-primary btn-sm" data-retry-task="${escapeHtml(t.id)}">重试</button>` : ""}
              ${!isEmpty ? `<button type="button" class="btn btn-ghost btn-sm" data-resolve-task="${escapeHtml(t.id)}">标为已处理</button>` : ""}
            </div>
          </div>
        `;
      }

      if (item.kind === "coordinator_failed") {
        const c = item.coordinator;
        const agName = actorDisplayName(c.agent_id, agentMap, controllerMap);
        const fInfo = item.failureInfo || explainFailureVM(c.error_message, { agentName: agName });
        return `
          <div class="tr-action-card is-error">
            <div class="tr-action-head">
              <span class="pill pill-danger">协作未完成</span>
              <strong>${escapeHtml(agName)}</strong>
            </div>
            <div class="tr-failure-box">
              <div class="tr-failure-summary">${escapeHtml(fInfo.summary)}</div>
              ${fInfo.suggestion ? `<div class="tr-failure-suggestion">${escapeHtml(fInfo.suggestion)}</div>` : ""}
              ${renderRedactedEvidenceFold(fInfo.rawEvidence)}
            </div>
            <div class="tr-action-controls">
              <button type="button" class="btn btn-primary btn-sm" data-coord-continue-toggle="${escapeHtml(c.root_task_id)}">继续推进</button>
            </div>
          </div>
        `;
      }

      return "";
    })
    .filter(Boolean)
    .join("");

  if (!cards) return "";
  return `
    <section class="tr-section tr-action-zone" data-action-zone>
      <div class="tr-section-head">
        <span class="tr-section-title">待你处理（${vm.actionItems.length}）</span>
      </div>
      <div class="tr-action-list">${cards}</div>
    </section>
  `;
}

function renderLiveProgressBar(vm, { steerDraft = "" } = {}) {
  const lp = vm.liveProgress;
  if (!lp) return "";
  const toneCls = lp.signalType === "offline" ? "is-offline" : lp.signalType === "activity" ? "is-active" : "is-calm";
  const meta = lp.progressMeta || null;
  const timingParts = [];
  if (meta) {
    if (lp.workingCount > 0 && meta.queueWaitMs !== null && meta.queueWaitMs !== undefined && meta.execDurationMs !== null && meta.execDurationMs !== undefined) {
      timingParts.push(`排队等待 ${formatDuration(meta.queueWaitMs)}`);
      timingParts.push(`已执行 ${formatDuration(meta.execDurationMs)}`);
    } else if (lp.workingCount > 0 && meta.execDurationMs !== null && meta.execDurationMs !== undefined) {
      timingParts.push(`已持续 ${formatDuration(meta.execDurationMs)}`);
    } else if (meta.queueWaitMs !== null && meta.queueWaitMs !== undefined) {
      timingParts.push(`已排队等待 ${formatDuration(meta.queueWaitMs)}`);
    }
  }
  // 仅在并行分支 / 动态协作下展示实际运行与已完成项目（未知分母与未来步骤不绘制）。
  const showParallelBreakdown = meta && (meta.mode === "workflow_parallel" || meta.mode === "fanout" || meta.mode === "coordinator");
  const currentNames = showParallelBreakdown
    ? (meta.currentItems || []).map((it) => ({
        agentName: it.agentName,
        label: it.label,
        stateLabel: it.state === "working" ? "执行中" : "排队中",
      }))
    : [];
  const completedItems = showParallelBreakdown ? (meta.completedItems || []) : [];

  return `
    <section class="tr-section tr-live-bar ${toneCls}" data-live-progress>
      <div class="tr-live-row">
        <span class="tr-live-pulse"></span>
        <div class="tr-live-text">
          <div class="tr-live-headline">
            ${
              meta?.mode === "workflow_serial" && meta.stepTotal !== null
                ? `<span class="tr-live-step-badge">第 ${meta.stepIndex}/${meta.stepTotal} 步</span>`
                : ""
            }
            <strong>${escapeHtml(lp.headline)}</strong>
            ${lp.latestActivityAt ? `<span class="muted" style="font-size:12px">${escapeHtml(formatRelativeTime(lp.latestActivityAt))}</span>` : ""}
          </div>
          ${lp.detailLine ? `<div class="tr-live-detail muted">${escapeHtml(lp.detailLine)}</div>` : ""}
          ${timingParts.length ? `<div class="tr-live-timing muted">${escapeHtml(timingParts.join(" · "))}</div>` : ""}
          ${
            showParallelBreakdown && (currentNames.length > 0 || completedItems.length > 0)
              ? `<div class="tr-live-items">
                  ${
                    currentNames.length
                      ? `<span class="tr-live-item is-running">当前：${currentNames
                          .slice(0, 4)
                          .map((c) => escapeHtml(`${c.agentName}${c.label && c.label !== c.agentName ? `（${c.label}）` : ""} · ${c.stateLabel}`))
                          .join("，")}${currentNames.length > 4 ? ` 等 ${currentNames.length} 项` : ""}</span>`
                      : ""
                  }
                  ${
                    completedItems.length
                      ? `<span class="tr-live-item is-done">已完成 ${completedItems.length} 项${
                          completedItems.length <= 4
                            ? `：${completedItems.map((c) => escapeHtml(c.agentName || c.label)).join("、")}`
                            : ""
                        }</span>`
                      : ""
                  }
                </div>`
              : ""
          }
        </div>
      </div>
      ${
        lp.canSteerCoordinator
          ? `${
              lp.isFinalRound
                ? `<div class="tr-final-round-hint muted">当前已是最后一轮，结束后可点击「继续推进」追加轮次</div>`
                : `<form class="tr-steer-form" data-coord-steer-form="${escapeHtml(vm.header.contextId)}" data-coord-root="${escapeHtml(lp.activeCoordinatorRootId)}">
                    <input type="text" name="note" value="${escapeHtml(steerDraft)}" placeholder="补充要求（负责人下轮唤醒生效）…" />
                    <button type="submit" class="btn btn-secondary btn-sm">补充要求</button>
                  </form>`
            }
            ${
              lp.pendingNotes.length
                ? `<div class="tr-pending-notes muted">已排队补充：${lp.pendingNotes.map((n) => escapeHtml(String(n?.note || n?.body || n).slice(0, 120))).join("；")}</div>`
                : ""
            }`
          : ""
      }
    </section>
  `;
}

// 独立渲染继续推进表单，避免线程内同时存在活跃直派任务时结果区为空导致头部按钮成为死按钮
function renderContinueForm(vm, { continueOpen = false, continueDraft = "" } = {}) {
  if (!continueOpen || !vm.header.latestCoordinator || vm.header.activeCoordinator) return "";
  return `
    <section class="tr-section tr-continue-section">
      <form class="tr-continue-form" data-coord-continue-form="${escapeHtml(vm.header.latestCoordinator.root_task_id)}">
        <textarea name="instruction" rows="2" placeholder="输入新的补充目标或要求，继续推进协作…">${escapeHtml(continueDraft)}</textarea>
        <div class="row" style="justify-content:flex-end;gap:8px;margin-top:6px">
          <button type="button" class="btn btn-ghost btn-sm" data-coord-continue-cancel>取消</button>
          <button type="submit" class="btn btn-primary btn-sm">发送并继续</button>
        </div>
      </form>
    </section>
  `;
}

// 简洁内联接力面板：基于最新有效终态任务调用真实 api.relayTask，完整保留原任务附件与服务端交接打包
function renderRelayInlineBox(vm, { relaySourceTaskId = "", agents = [], agentMap = null, controllerMap = null } = {}) {
  if (!relaySourceTaskId) return "";
  const sourceTask = (vm.rawTasks || []).find((t) => t.id === relaySourceTaskId) || null;
  if (!sourceTask) return "";
  const candidates = sortAgentsForDisplay((agents || []).filter((a) => a && a.enabled && a.kind !== "controller"));
  const sourceAgentName = actorDisplayName(sourceTask.to_agent_id, agentMap, controllerMap);
  return `
    <section class="tr-section">
      <form class="relay-inline-box stack-sm" data-thread-relay-form="${escapeHtml(relaySourceTaskId)}">
        <div class="row-between">
          <strong style="font-size:13px">接力给下一位成员</strong>
          <span class="muted" style="font-size:12px">源任务：${escapeHtml(sourceAgentName)} · ${escapeHtml(sourceTask.title || sourceTask.id)}</span>
        </div>
        <div class="muted" style="font-size:11.5px">将由中台完整打包上一棒回执与附件，原样移交给所选成员（支持多选并行接力）。</div>
        ${
          candidates.length
            ? `<div class="step-agent-pills">
                ${candidates
                  .map(
                    (ag) => `
                      <label class="step-agent-pill">
                        <input type="checkbox" name="relay_to" value="${escapeHtml(ag.id)}" />
                        <span>${escapeHtml(agentDisplayName(ag, ag.id))}</span>
                      </label>
                    `
                  )
                  .join("")}
              </div>`
            : `<div class="muted" style="font-size:12px">暂无可用成员</div>`
        }
        <textarea name="instruction" rows="2" placeholder="给下一位成员的补充要求（可选）…"></textarea>
        <div class="row" style="justify-content:flex-end;gap:8px">
          <button type="button" class="btn btn-ghost btn-sm" data-thread-relay-cancel>取消</button>
          <button type="submit" class="btn btn-primary btn-sm" ${candidates.length ? "" : "disabled"}>确认接力</button>
        </div>
      </form>
    </section>
  `;
}

function renderResultSection(vm, { replyExpanded = false } = {}) {
  const res = vm.resultSection;
  if (!res) return "";

  if (res.mode === "empty_receipt") {
    return `
      <section class="tr-section tr-result-section is-empty" data-result-section>
        <div class="tr-section-head">
          <span class="tr-section-title">结果待核实 · ${escapeHtml(res.authorName)}</span>
        </div>
        <div class="tr-result-hint">未收到有效交付内容（空回执）：成员标记为已完成，但未返回正文、附件或结构化结果。</div>
        ${res.limitationNotice ? `<div class="tr-limitation-notice">${escapeHtml(res.limitationNotice)}</div>` : ""}
      </section>
    `;
  }

  if (res.mode === "orchestrated_final") {
    const shownText = !replyExpanded && res.isLong ? res.previewText : res.fullText;
    const hasExtraAttachments = Array.isArray(res.resultAttachments) && res.resultAttachments.length > 0;
    const hasDelivs = Array.isArray(res.deliverables) && res.deliverables.length > 0;
    const hasStructured = Boolean(res.structuredResult);
    return `
      <section class="tr-section tr-result-section" data-result-section>
        <div class="tr-section-head">
          <span class="tr-section-title">最终答复 · ${escapeHtml(res.authorName)}</span>
          ${
            res.isLong
              ? `<button type="button" class="btn btn-ghost btn-sm tr-inline-toggle" data-toggle-full-reply>${replyExpanded ? "收起全文" : "查看完整答复"}</button>`
              : ""
          }
        </div>
        ${
          shownText
            ? `<div class="tr-result-body md-content">${renderMarkdown(shownText)}</div>`
            : `<div class="tr-result-hint muted">${
                hasDelivs || hasExtraAttachments || hasStructured
                  ? "未附带正文，已返回交付附件或结构化结果。"
                  : "未收到有效交付内容（空回执）。"
              }</div>`
        }
        ${hasDelivs ? renderDeliverablesChips(res.deliverables) : ""}
        ${hasExtraAttachments ? renderAttachmentsBar(res.resultAttachments) : ""}
        ${hasStructured ? renderStructuredResultBox(res.structuredResult, { open: !shownText && !hasDelivs && !hasExtraAttachments }) : ""}
        ${res.limitationNotice ? `<div class="tr-limitation-notice">${escapeHtml(res.limitationNotice)}</div>` : ""}
      </section>
    `;
  }

  if (res.mode === "fanout_opinions") {
    return `
      <section class="tr-section tr-result-section" data-result-section>
        <div class="tr-section-head">
          <span class="tr-section-title">成员答复（${res.opinions.length} 位独立意见）</span>
          ${
            res.canSummarize
              ? `<button type="button" class="btn btn-secondary btn-sm" data-fanout-summarize>交给总管汇总 →</button>`
              : ""
          }
        </div>
        <div class="tr-fanout-grid">
          ${res.opinions
            .map((op) => {
              const isFailed = op.state === "failed" || op.state === "rejected";
              const hasDelivs = Array.isArray(op.deliverables) && op.deliverables.length > 0;
              const hasAtts = Array.isArray(op.resultAttachments) && op.resultAttachments.length > 0;
              const hasStructured = Boolean(op.structuredResult);
              let bodyHtml = "";
              if (isFailed) {
                const fInfo = op.failureInfo || explainFailureVM("", { state: op.state });
                bodyHtml = `
                  <div class="tr-failure-box">
                    <div class="tr-failure-summary">${escapeHtml(fInfo.summary)}</div>
                    ${fInfo.suggestion ? `<div class="tr-failure-suggestion">${escapeHtml(fInfo.suggestion)}</div>` : ""}
                    ${renderRedactedEvidenceFold(fInfo.rawEvidence)}
                  </div>
                `;
              } else if (op.text) {
                bodyHtml = `<div class="tr-opinion-body md-content">${renderMarkdown(op.text)}</div>`;
              } else if (hasDelivs || hasAtts || hasStructured) {
                bodyHtml = `<div class="tr-result-hint muted">未附带正文，已返回交付附件或结构化结果。</div>`;
              } else {
                bodyHtml = `<div class="tr-result-hint muted">未收到有效交付内容</div>`;
              }
              return `
                <article class="tr-opinion-card">
                  <div class="tr-opinion-head">
                    <strong>${escapeHtml(op.agentName)}</strong>
                    <span class="pill ${stateTone(op.state)}">${escapeHtml(stateLabel(op.state))}</span>
                    ${op.state === "completed" && op.receiptQuality === "empty" ? `<span class="pill pill-warning">⚠ 空回执 · 未验证</span>` : ""}
                  </div>
                  ${bodyHtml}
                  ${hasDelivs ? renderDeliverablesChips(op.deliverables) : ""}
                  ${hasAtts ? renderAttachmentsBar(op.resultAttachments) : ""}
                  ${hasStructured ? renderStructuredResultBox(op.structuredResult, { open: !op.text && !hasDelivs && !hasAtts }) : ""}
                </article>
              `;
            })
            .join("")}
        </div>
      </section>
    `;
  }

  if (res.mode === "direct_reply") {
    const hasDelivs = Array.isArray(res.deliverables) && res.deliverables.length > 0;
    const hasExtraAttachments = Array.isArray(res.resultAttachments) && res.resultAttachments.length > 0;
    const hasStructured = Boolean(res.structuredResult);
    return `
      <section class="tr-section tr-result-section" data-result-section>
        <div class="tr-section-head">
          <span class="tr-section-title">答复 · ${escapeHtml(res.authorName)}</span>
        </div>
        ${
          res.fullText
            ? `<div class="tr-result-body md-content">${renderMarkdown(res.fullText)}</div>`
            : `<div class="tr-result-hint muted">${
                hasDelivs || hasExtraAttachments || hasStructured
                  ? "未附带正文，已返回交付附件或结构化结果。"
                  : "未收到有效交付内容（空回执）。"
              }</div>`
        }
        ${hasDelivs ? renderDeliverablesChips(res.deliverables) : ""}
        ${hasExtraAttachments ? renderAttachmentsBar(res.resultAttachments) : ""}
        ${hasStructured ? renderStructuredResultBox(res.structuredResult, { open: !res.fullText && !hasDelivs && !hasExtraAttachments }) : ""}
      </section>
    `;
  }

  if (res.mode === "incomplete") {
    const fItems = Array.isArray(res.failureItems) ? res.failureItems : [];
    return `
      <section class="tr-section tr-result-section is-incomplete" data-result-section>
        <div class="tr-section-head">
          <span class="tr-section-title">${escapeHtml(res.stopped ? (res.stoppedTitle || "协作已停止") : "未完成原因")}</span>
        </div>
        ${
          res.stopped || !fItems.length
            ? `<div class="tr-cause-line">${escapeHtml(res.cause)}</div>`
            : `<div class="tr-failure-list">
                ${fItems
                  .slice(0, 5)
                  .map(
                    (it) => `
                      <div class="tr-failure-box">
                        <div class="tr-failure-summary">${escapeHtml(it.summary)}</div>
                        ${it.suggestion ? `<div class="tr-failure-suggestion">${escapeHtml(it.suggestion)}</div>` : ""}
                        ${renderRedactedEvidenceFold(it.rawEvidence)}
                      </div>
                    `
                  )
                  .join("")}
              </div>`
        }
        ${
          res.partialOutputs.length
            ? `<div class="tr-partial-outputs">
                <div class="muted" style="font-size:12px;margin-bottom:4px">已保留的局部产出（${res.partialCount} 项）：</div>
                ${res.partialOutputs
                  .map(
                    (p) => `<div class="tr-partial-item"><strong>${escapeHtml(p.agentName)}</strong>：${escapeHtml(p.summary)}</div>`
                  )
                  .join("")}
              </div>`
            : ""
        }
        ${renderDeliverablesChips(res.partialDeliverables)}
        ${Array.isArray(res.partialAttachments) && res.partialAttachments.length ? renderAttachmentsBar(res.partialAttachments) : ""}
      </section>
    `;
  }

  return "";
}

function renderTerminalT3Link(node, { pageHostname = "", localDeviceId = "", agentMap = null } = {}) {
  const t3 = node.t3Info;
  if (!t3 || !t3.thread_link) return "";
  const parsed = parseSafeHttpUrl(t3.thread_link);
  if (!parsed) return "";
  const ag = agentMap instanceof Map ? agentMap.get(node.agentId) : agentMap?.[node.agentId];
  const execDeviceId = String(t3.source_device_id || ag?.device_id || "").trim();
  // 复用完整回环安全校验：非本机访问或跨设备任务时绝不暴露回环死链
  if (isLoopbackHostname(parsed.hostname)) {
    if (!isLoopbackHostname(pageHostname)) return "";
    if (ag?.is_local === false) return "";
    if (ag?.is_local !== true) {
      if (localDeviceId) {
        if (!execDeviceId || execDeviceId !== localDeviceId) return "";
      } else if (execDeviceId) {
        return "";
      }
    }
  }
  return `<a class="tr-t3-link" href="${escapeHtml(parsed.href)}" target="_blank" rel="noopener noreferrer" data-stop-prop>打开 T3 线程 ↗</a>`;
}

function renderEngineeringChips(node) {
  const modelChipHtml = node.runtimeInfo.model
    ? `<span class="chip chip-model">${escapeHtml(node.runtimeInfo.model)}</span>`
    : (node.actualModel ? `<span class="chip chip-model chip-model-auto" title="工具实际使用模型">${escapeHtml(node.actualModel)}</span>` : "");
  const thinkingChipHtml = node.runtimeInfo.thinkingLevel
    ? `<span class="chip chip-thinking" title="思考等级">${escapeHtml(node.runtimeInfo.thinkingLevel)}</span>`
    : "";
  const schemaChipHtml = node.schemaValidation?.status === "passed"
    ? `<span class="chip chip-schema is-pass">✓ schema已校验</span>`
    : (node.schemaValidation?.status === "failed"
        ? `<span class="chip chip-schema is-fail" title="${escapeHtml(redactSensitiveDisplayText((node.schemaValidation.errors || []).join("; ")))}">结果格式不符合要求</span>`
        : "");
  const retryChipHtml = node.runtimeInfo.retryCount > 0
    ? `<span class="chip chip-retry">重试×${node.runtimeInfo.retryCount}</span>`
    : "";
  return `${modelChipHtml}${thinkingChipHtml}${schemaChipHtml}${retryChipHtml}`;
}

// Depth 2：节点内联详情（剥离协议后的任务指令、该节点时间线、完整回执、业务附件，次级折叠运行信息、工程芯片与内部交接）
function renderNodeTimelineSection(node, { agentMap = null, controllerMap = null, renderActivityItemFn = null, activityState = null } = {}) {
  const st = activityState && typeof activityState === "object" ? activityState : null;
  const count = node.timeline.length;
  const isInitialLoading = Boolean(st?.loading && !st?.loaded && count === 0);
  const isPartialLoad = Boolean(st?.partial || st?.hasMore);
  const hasPartialRecord = node.timeline.some((ev) => ev?.raw?.transcript_meta?.partial === true);
  const hasError = Boolean(st?.error);

  let labelHtml = "";
  let statusHintHtml = "";
  if (isInitialLoading) {
    labelHtml = `<div class="tr-detail-label">执行过程（加载中…）</div>`;
    statusHintHtml = `<div class="tr-proc-state muted">正在按页加载执行过程记录…</div>`;
  } else if (hasError && count === 0) {
    labelHtml = `<div class="tr-detail-label">执行过程（加载失败）</div>`;
    statusHintHtml = `
      <div class="tr-proc-state is-error">
        <span>过程记录加载失败：${escapeHtml(st.error)}</span>
        <button type="button" class="btn btn-ghost btn-sm" data-retry-node-activities="${escapeHtml(node.taskId)}" data-stop-prop>重试</button>
      </div>
    `;
  } else if (isPartialLoad) {
    labelHtml = `<div class="tr-detail-label">执行过程（已加载 ${count} 条 · 部分加载${hasPartialRecord ? " · 含部分记录" : ""}）</div>`;
    statusHintHtml = `
      <div class="tr-proc-state${hasError ? " is-error" : " muted"}">
        <span>${hasError ? `后续分页加载失败：${escapeHtml(st.error)}` : "尚未读完全部记录，当前数量不是总数"}</span>
        <button type="button" class="btn btn-ghost btn-sm" data-more-node-activities="${escapeHtml(node.taskId)}" data-stop-prop>${st?.loadingMore ? "加载中…" : (hasError ? "重试续读" : "继续加载")}</button>
      </div>
    `;
  } else if (st?.loaded && count === 0) {
    labelHtml = `<div class="tr-detail-label">执行过程</div>`;
    statusHintHtml = `<div class="tr-proc-state muted">未记录执行过程（没有摘录不表示任务未执行）</div>`;
  } else if (count > 0) {
    const countLabel = st?.loaded ? String(count) : `已预取 ${count} 条`;
    const errSuffix = hasError ? " · 加载失败" : "";
    const partialSuffix = hasPartialRecord ? " · 含部分记录" : "";
    const loadingSuffix = st?.loading ? " · 刷新中…" : "";
    labelHtml = `<div class="tr-detail-label">执行过程（${countLabel}${partialSuffix}${errSuffix}${loadingSuffix}）</div>`;
    if (hasError) {
      statusHintHtml = `
        <div class="tr-proc-state is-error">
          <span>完整过程加载失败：${escapeHtml(st.error)}</span>
          <button type="button" class="btn btn-ghost btn-sm" data-retry-node-activities="${escapeHtml(node.taskId)}" data-stop-prop>重试</button>
        </div>
      `;
    } else if (hasPartialRecord) {
      statusHintHtml = `<div class="tr-proc-state muted">部分过程记录（源数据已截断、超 10 条上限或顺序不完整，已排除不完整片段）</div>`;
    }
  }

  if (!labelHtml) return "";
  const listHtml = count
    ? `<div class="tr-timeline-list">
        ${node.timeline
          .map((ev) => {
            if (ev.source === "activity" && typeof renderActivityItemFn === "function") {
              return renderActivityItemFn(ev.raw, agentMap, controllerMap);
            }
            const rawActor = actorDisplayName(ev.actor, agentMap, controllerMap);
            const actor = String(rawActor || "").startsWith("ctl_") ? "外部控制台" : rawActor;
            const safeBody = ev.kind === "error" ? redactSensitiveDisplayText(ev.body || "") : (ev.body || "");
            return `
              <div class="tr-timeline-ev is-${escapeHtml(ev.kind)}">
                <span class="tr-tl-badge">${escapeHtml(messageKindLabel(ev.kind))}</span>
                <span class="tr-tl-actor">${escapeHtml(actor)}</span>
                <span class="tr-tl-body">${escapeHtml(safeBody)}</span>
                <span class="tr-tl-time muted">${escapeHtml(formatDateTime(ev.created_at))}</span>
              </div>
            `;
          })
          .join("")}
      </div>`
    : "";

  return `
    <div class="tr-node-timeline" data-node-timeline="${escapeHtml(node.taskId)}">
      ${labelHtml}
      ${listHtml}
      ${statusHintHtml}
    </div>
  `;
}

function renderNodeDetail(node, { agentMap = null, controllerMap = null, renderActivityItemFn = null, threadIsActive = false, activityState = null } = {}) {
  const runtimeParts = [
    node.runtimeInfo.model ? `模型：${node.runtimeInfo.model}` : "",
    !node.runtimeInfo.model && node.actualModel ? `实际模型：${node.actualModel}` : "",
    node.runtimeInfo.thinkingLevel ? `思考档：${node.runtimeInfo.thinkingLevel}` : "",
    node.runtimeInfo.workspace ? `工作区：${node.runtimeInfo.workspace}` : "",
    node.runtimeInfo.retryCount > 0 ? `重试：${node.runtimeInfo.retryCount}/${node.runtimeInfo.maxRetries}` : "",
    node.queueWaitMs !== null && node.queueWaitMs !== undefined && node.runtimeInfo.claimedAt ? `排队等待：${formatDuration(node.queueWaitMs)}` : "",
    node.execDurationMs !== null && node.execDurationMs !== undefined && node.runtimeInfo.claimedAt ? `实际执行：${formatDuration(node.execDurationMs)}` : "",
    node.runtimeInfo.createdAt ? `开始：${formatDateTime(node.runtimeInfo.createdAt)}` : "",
    node.runtimeInfo.completedAt ? `结束：${formatDateTime(node.runtimeInfo.completedAt)}` : "",
  ].filter(Boolean);
  const engChipsHtml = renderEngineeringChips(node);
  const deleteTaskBtnHtml = node.isTerminal && !threadIsActive
    ? `<button type="button" class="btn btn-ghost btn-sm" data-delete-task="${escapeHtml(node.taskId)}" data-stop-prop title="删除此条任务记录">删除此任务</button>`
    : "";

  const timelineHtml = renderNodeTimelineSection(node, { agentMap, controllerMap, renderActivityItemFn, activityState });

  const receiptBody = node.receiptText || node.receiptSummary;
  const hasNodeOutputs = Boolean(node.deliverables.length || node.businessAttachments.length || node.structuredResult);

  const nodeEvidence = node.failureInfo ? (node.failureInfo.rawEvidence || node.failureInfo.error_text || "") : "";
  const showNodeEvidence = nodeEvidence && nodeEvidence !== node.failureInfo?.summary;
  return `
    <div class="tr-node-detail" data-node-detail="${escapeHtml(node.taskId)}">
      ${
        node.failureInfo
          ? `<div class="tr-detail-block">
              <div class="tr-detail-label">${escapeHtml(node.failureInfo.isCapacityBlocked ? "阻塞原因" : node.failureInfo.isAuthExpired ? "需处理认证" : "失败说明")}</div>
              <div class="tr-failure-box${node.failureInfo.isCapacityBlocked ? " is-warn" : ""}">
                <div class="tr-failure-summary">${escapeHtml(node.failureInfo.summary)}</div>
                ${node.failureInfo.suggestion ? `<div class="tr-failure-suggestion">${escapeHtml(node.failureInfo.suggestion)}</div>` : ""}
                ${showNodeEvidence ? renderRedactedEvidenceFold(nodeEvidence) : ""}
              </div>
            </div>`
          : ""
      }
      ${
        node.cleanInput
          ? `<div class="tr-detail-block">
              <div class="tr-detail-label">收到的任务</div>
              <div class="tr-detail-md md-content">${renderMarkdown(node.cleanInput)}</div>
            </div>`
          : ""
      }
      ${timelineHtml}
      ${
        receiptBody
          ? `<div class="tr-detail-block">
              <div class="tr-detail-label">完整答复</div>
              <div class="tr-detail-md md-content">${renderMarkdown(receiptBody)}</div>
            </div>`
          : (node.state === "completed" && hasNodeOutputs
              ? `<div class="tr-detail-block"><div class="tr-result-hint muted">未附带正文，已返回交付附件或结构化结果。</div></div>`
              : (node.state === "completed" && node.receiptQuality === "empty"
                  ? `<div class="tr-detail-block"><div class="tr-result-hint muted">未收到有效交付内容（空回执）。</div></div>`
                  : ""))
      }
      ${node.deliverables.length ? renderDeliverablesChips(node.deliverables) : ""}
      ${node.businessAttachments.length ? `<div class="tr-detail-block"><div class="tr-detail-label">业务附件</div>${renderAttachmentsBar(node.businessAttachments)}</div>` : ""}
      ${node.structuredResult ? renderStructuredResultBox(node.structuredResult, { open: !receiptBody && !node.businessAttachments.length && !node.deliverables.length }) : ""}
      <div class="tr-detail-subfolds">
        ${
          runtimeParts.length || engChipsHtml || deleteTaskBtnHtml
            ? `<details class="tr-subfold">
                <summary>运行信息</summary>
                ${engChipsHtml ? `<div class="chip-row" style="margin-bottom:6px">${engChipsHtml}</div>` : ""}
                ${runtimeParts.length ? `<div class="tr-runtime-grid muted">${runtimeParts.map((p) => `<span>${escapeHtml(p)}</span>`).join("")}</div>` : ""}
                ${deleteTaskBtnHtml ? `<div class="row" style="justify-content:flex-end;margin-top:8px">${deleteTaskBtnHtml}</div>` : ""}
              </details>`
            : ""
        }
        ${
          node.internalHandoffs.length
            ? `<details class="tr-subfold">
                <summary>内部交接材料（${node.internalHandoffs.length}）</summary>
                ${renderAttachmentsBar(node.internalHandoffs)}
              </details>`
            : ""
        }
      </div>
    </div>
  `;
}

function getTrustedTaskOriginLabel(task) {
  if (!task || typeof task !== "object") return "";
  if (task.origin_kind === "event") return "事件";
  if (task.origin_kind === "cron") return "定时";
  if (task.source === "hub_event" || (Boolean(task.schedule_id) && task.from_node === "hub:event")) {
    return "事件";
  }
  if (task.source === "hub_cron" || task.source === "edge_cron" || (Boolean(task.schedule_id) && task.from_node === "hub:cron")) {
    return "定时";
  }
  return "";
}

function renderProcessNodeRow(node, ctx, { depth = 0 } = {}) {
  const {
    expandedNodeIds,
    highlightTaskId = "",
    agentMap = null,
    controllerMap = null,
    renderTaskT3PulseFn = null,
    renderActivityItemFn = null,
    getNodeActivityStateFn = null,
    pageHostname = "",
    localDeviceId = "",
    threadIsActive = false,
    threadTitle = "",
    threadMode = "",
  } = ctx;
  const isExpanded = expandedNodeIds.has(node.taskId);
  const activityState = typeof getNodeActivityStateFn === "function" ? getNodeActivityStateFn(node.taskId) : null;
  const isSearchHit = highlightTaskId && highlightTaskId === node.taskId;
  const activeT3Html = node.isActive && typeof renderTaskT3PulseFn === "function"
    ? renderTaskT3PulseFn(node.task, agentMap, { pageHostname, localDeviceId })
    : "";
  const terminalT3Html = node.isTerminal ? renderTerminalT3Link(node, { pageHostname, localDeviceId, agentMap }) : "";

  const inlineActivitiesHtml = node.isActive && node.recentActivities.length
    ? `<div class="tr-node-live-acts">
        ${node.recentActivities
          .map(
            (act) => `
              <div class="tr-live-act-line${act.kind === "finding" ? " is-finding" : ""}">
                ${act.kind === "finding" ? `<span class="tr-finding-tag">发现</span>` : `<span class="tr-prog-dot"></span>`}
                <span class="truncate">${escapeHtml(act.body || "")}</span>
                <span class="muted" style="font-size:11px;flex-shrink:0">${escapeHtml(formatRelativeTime(act.created_at))}</span>
              </div>
            `
          )
          .join("")}
      </div>`
    : "";

  const triggerHint = node.triggerActivity
    ? `<div class="tr-trigger-hint muted">↳ 由线索触发：${escapeHtml(String(node.triggerActivity.body || "").slice(0, 90))}</div>`
    : "";

  const followUpsHtml = node.followUps?.length
    ? `<div class="tr-followups">
        ${node.followUps.map((child) => renderProcessNodeRow(child, ctx, { depth: depth + 1 })).join("")}
      </div>`
    : "";

  // Depth 1 降噪：节点行仅保留异常警示（如 schema 校验失败），正常态工程芯片与删除按钮收纳在 Depth 2 / Depth 3
  const schemaFailChipHtml = node.schemaValidation?.status === "failed"
    ? `<span class="chip chip-schema is-fail" title="${escapeHtml(redactSensitiveDisplayText((node.schemaValidation.errors || []).join("; ")))}">结果格式不符合要求</span>`
    : "";
  const pillTone = node.failureInfo?.isCapacityBlocked ? "pill-warning" : stateTone(node.state);
  const pillText = (node.state === "failed" || node.state === "rejected") && node.resolvedAt
    ? "失败 · 已处理"
    : node.failureInfo?.isCapacityBlocked || node.failureInfo?.isAuthExpired
      ? node.failureInfo.label
      : stateLabel(node.state);
  const skipSubtaskBtnHtml = node.isActive && node.isCoordinatorSubtask
    ? `<button type="button" class="btn btn-ghost btn-sm" data-cancel-task="${escapeHtml(node.taskId)}" data-cancel-task-state="${escapeHtml(node.state || "")}" data-cancel-task-kind="subtask" data-stop-prop>跳过此节点</button>`
    : !node.isTerminal && !node.isCoordinatorSubtask
      ? `<button type="button" class="btn btn-ghost btn-sm tr-node-cancel-btn" data-cancel-task="${escapeHtml(node.taskId)}" data-cancel-task-state="${escapeHtml(node.state || "")}"${node.task?.run_id ? ` data-cancel-task-wf="1"` : ""} data-stop-prop title="取消此任务">取消</button>`
      : "";

  const nodeTimingLabel = formatNodeTimingLabel(node);
  const omitNodeTitle =
    threadMode === "direct" &&
    String(node.title || "").trim() === String(threadTitle || "").trim();
  const showNodeTitle = Boolean(
    node.title &&
      !omitNodeTitle &&
      node.title !== node.shortResult &&
      node.title !== node.taskId
  );
  const originLabel = getTrustedTaskOriginLabel(node.task);
  const originChipHtml = originLabel
    ? `<span class="tl-origin-chip${originLabel === "事件" ? " is-event" : ""}">${escapeHtml(originLabel)}</span>`
    : "";
  return `
    <div
      class="tr-node${isExpanded ? " is-expanded" : ""}${isSearchHit ? " is-search-hit" : ""}${depth > 0 ? " is-nested" : ""}"
      data-task-id="${escapeHtml(node.taskId)}"
    >
      ${triggerHint}
      <div class="tr-node-row" data-toggle-node="${escapeHtml(node.taskId)}" role="button" tabindex="0" aria-expanded="${isExpanded ? "true" : "false"}">
        <span class="tr-node-caret">${isExpanded ? "▾" : "▸"}</span>
        <span class="tr-node-agent truncate" title="${escapeHtml(node.agentName)}">${escapeHtml(node.agentName)}</span>
        ${node.roleLabel ? `<span class="tr-node-role">${escapeHtml(node.roleLabel)}</span>` : ""}
        ${originChipHtml}
        <span class="pill tr-node-status ${pillTone}">${escapeHtml(pillText)}</span>
        ${schemaFailChipHtml}
        ${showNodeTitle ? `<span class="tr-node-title truncate" title="${escapeHtml(node.title)}">${escapeHtml(node.title)}</span>` : ""}
        <span class="tr-node-summary truncate">${escapeHtml(node.shortResult)}</span>
        ${terminalT3Html}
        <button type="button" class="btn btn-ghost btn-sm tr-view-proc-btn" data-open-process="${escapeHtml(node.taskId)}" data-stop-prop>${isExpanded ? "收起过程" : "查看过程"}</button>
        ${skipSubtaskBtnHtml}
        ${nodeTimingLabel ? `<span class="tr-node-dur muted">${escapeHtml(nodeTimingLabel)}</span>` : ""}
      </div>
      ${inlineActivitiesHtml}
      ${activeT3Html ? `<div class="tr-node-t3">${activeT3Html}</div>` : ""}
      ${isExpanded ? renderNodeDetail(node, { agentMap, controllerMap, renderActivityItemFn, threadIsActive, activityState }) : ""}
      ${followUpsHtml}
    </div>
  `;
}

function renderProcessSkeleton(vm, ctx) {
  const { chains, hiddenProactiveCount } = vm.processModel;
  const { expandedChainIds, pagination } = ctx;
  if (!chains.length) return "";
  const nodeCtx = {
    ...ctx,
    threadIsActive: vm.header.isActive,
    threadTitle: vm.header.title,
    threadMode: vm.header.threadMode,
  };

  const loadOlderBtn = pagination?.has_more
    ? `<button type="button" class="btn btn-ghost btn-sm" data-load-older-tasks>加载更早记录（已显示 ${pagination.returned_tasks}/${pagination.total_tasks}）</button>`
    : "";

  const chainsHtml = chains
    .map((chain) => {
      const isCollapsed = chain.collapsedByDefault && !expandedChainIds.has(chain.rootTaskId);
      if (isCollapsed) {
        return `
          <div class="tr-chain is-collapsed" data-chain-id="${escapeHtml(chain.rootTaskId)}">
            <button type="button" class="tr-chain-summary-btn" data-toggle-chain="${escapeHtml(chain.rootTaskId)}">
              <span>▸</span>
              <strong>历史委托 · ${escapeHtml(chain.agentName)}</strong>
              <span class="muted">${chain.subtaskCount} 项执行 · ${escapeHtml(chain.status === "completed" ? "已完成" : chain.status === "stopped" ? "已停止" : chain.status)}</span>
            </button>
          </div>
        `;
      }

      const stagesHtml = chain.stages
        .map((st) => {
          const nodesHtml = [
            ...(st.leaderNode ? [renderProcessNodeRow(st.leaderNode, nodeCtx)] : []),
            ...(st.workerNodes || []).map((wn) => renderProcessNodeRow(wn, nodeCtx)),
          ].join("");
          const skippedBadge = st.stepStatus === "skipped"
            ? `<span class="wf-step-node is-skipped" title="${escapeHtml(st.skipReason || "已跳过")}"><span>–</span></span>`
            : "";
          return `
            <div class="tr-stage">
              <div class="tr-stage-label">${skippedBadge}${escapeHtml(st.label)}</div>
              <div class="tr-stage-nodes">${nodesHtml}</div>
            </div>
          `;
        })
        .join("");

      const chainRootEsc = escapeHtml(chain.rootTaskId);
      return `
        <div class="tr-chain" data-chain-id="${chainRootEsc}">
          ${
            chains.length > 1
              ? `<div class="tr-chain-head">
                  <button type="button" class="tr-chain-head-btn" data-toggle-chain="${chainRootEsc}">
                    <span>▾</span>
                    <strong>${escapeHtml(chain.agentName)}</strong>
                    ${chain.isActive ? `<span class="pill pill-primary">进行中</span>` : ""}
                  </button>
                  ${
                    chain.isActive && !chain.rootTaskId.startsWith("extra:") && !chain.rootTaskId.startsWith("wf:")
                      ? `<button type="button" class="btn btn-danger btn-sm" data-coord-stop="${chainRootEsc}" data-coord-root="${chainRootEsc}">停止此协作</button>`
                      : ""
                  }
                </div>`
              : ""
          }
          <div class="tr-stages">${stagesHtml}</div>
        </div>
      `;
    })
    .join("");

  return `
    <section class="tr-section tr-process-section" data-process-section>
      <div class="tr-section-head">
        <span class="tr-section-title">协作过程</span>
        <div class="row" style="gap:8px">
          ${loadOlderBtn}
          ${hiddenProactiveCount > 0 ? `<span class="muted" style="font-size:12px">已折叠 ${hiddenProactiveCount} 次无动作例行检查</span>` : ""}
        </div>
      </div>
      ${chainsHtml}
    </section>
  `;
}

// Depth 3：原始执行日志模式（默认关闭，仅通过右上角「···」开启；绝不重复挂载 auth/input 交互表单）
function renderRawExecutionLog(vm, ctx) {
  const { agentMap = null, controllerMap = null, highlightTaskId = "", pagination = null, renderTaskT3PulseFn = null, pageHostname = "", localDeviceId = "" } = ctx;
  const tasks = vm.rawTasks || [];
  const loadOlderBtn = pagination?.has_more
    ? `<button type="button" class="btn btn-ghost btn-sm" data-load-older-tasks>加载更早记录（已显示 ${pagination.returned_tasks}/${pagination.total_tasks}）</button>`
    : "";

  return `
    <section class="tr-section tr-raw-log" data-raw-log-view>
      <div class="tr-raw-banner">
        <div>
          <strong>原始执行日志（排障视图）</strong>
          <span class="muted" style="font-size:12px;margin-left:8px">共 ${tasks.length} 条底层任务 · 含零动作唤醒、内部交接材料与完整消息流</span>
          <div class="tr-raw-redact-note muted">已自动对常见令牌、密钥、口令与带凭据链接做脱敏显示。</div>
        </div>
        <div class="row" style="gap:8px">
          ${loadOlderBtn}
          <button type="button" class="btn btn-secondary btn-sm" data-toggle-raw-log>返回协作概览</button>
        </div>
      </div>
      <div class="tr-raw-list">
        ${tasks
          .map((t) => {
            const agName = actorDisplayName(t.to_agent_id, agentMap, controllerMap);
            const isSearchHit = highlightTaskId && highlightTaskId === t.id;
            const isActionPinned = vm.actionTaskIds.has(t.id) && (t.state === "auth-required" || t.state === "input-required");
            const t3Html = typeof renderTaskT3PulseFn === "function"
              ? renderTaskT3PulseFn(t, agentMap, { pageHostname, localDeviceId })
              : "";
            const allAtts = [...(t.attachments || []), ...(t.receipt?.attachments || [])];
            const actualModel = String(t.receipt?.meta?.actual_model || t.receipt?.data?.actual_model || "").trim();
            const thinkingLevel = t.thinking_level || String(t.receipt?.data?.effective_thinking || "").trim();
            const schemaVal = t.receipt_schema_validation || t.progress?.receipt_schema_validation || null;
            const safeSchemaErrors = Array.isArray(schemaVal?.errors)
              ? schemaVal.errors.map((e) => redactSensitiveDisplayText(String(e || ""))).filter(Boolean)
              : [];
            const modelChip = t.model
              ? `<span class="chip chip-model">${escapeHtml(t.model)}</span>`
              : (actualModel ? `<span class="chip chip-model chip-model-auto">${escapeHtml(actualModel)}</span>` : "");
            const thinkingChip = thinkingLevel ? `<span class="chip chip-thinking">${escapeHtml(thinkingLevel)}</span>` : "";
            const schemaChip = schemaVal?.status === "passed"
              ? `<span class="chip chip-schema is-pass">✓ schema已校验</span>`
              : (schemaVal?.status === "failed" ? `<span class="chip chip-schema is-fail" title="${escapeHtml(safeSchemaErrors.join("; "))}">结果格式不符合要求</span>` : "");
            const isTerminal = ["completed", "failed", "canceled", "rejected"].includes(t.state);
            const delBtn = isTerminal && !vm.header.isActive
              ? `<button type="button" class="btn btn-ghost btn-sm" data-delete-task="${escapeHtml(t.id)}" title="删除此条任务记录">删除</button>`
              : "";
            const safeInput = redactSensitiveDisplayText(t.input_text || "");
            const safeReceiptText = t.receipt ? redactSensitiveDisplayText(t.receipt.text || t.receipt.summary || "") : "";
            const safeReceiptData = t.receipt?.data !== undefined && t.receipt?.data !== null
              ? formatStructuredJsonPreview(t.receipt.data, { redact: true })
              : "";
            const safeErrorText = t.error_message ? redactSensitiveDisplayText(t.error_message) : "";
            const rawFailInfo = (t.state === "failed" || t.state === "rejected")
              ? resolveTaskFailureInfo(t, { schemaValidation: schemaVal })
              : null;
            const rawPillTone = rawFailInfo?.isCapacityBlocked ? "pill-warning" : stateTone(t.state);
            const rawPillLabel = rawFailInfo?.isCapacityBlocked || rawFailInfo?.isAuthExpired
              ? rawFailInfo.label
              : stateLabel(t.state);
            const rawEvidence = rawFailInfo?.rawEvidence || rawFailInfo?.error_text || safeErrorText;
            const showRawEvidence = rawEvidence && (!rawFailInfo || rawEvidence !== rawFailInfo.summary);
            const safeWorkspace = t.workspace ? redactSensitiveDisplayText(t.workspace) : "";
            return `
              <article class="tr-raw-card${isSearchHit ? " is-search-hit" : ""}" data-task-id="${escapeHtml(t.id)}">
                <div class="tr-raw-card-head">
                  <span class="mono" style="font-size:12px">${escapeHtml(t.id)}</span>
                  <strong>${escapeHtml(agName)}</strong>
                  <span class="pill ${rawPillTone}">${escapeHtml(rawPillLabel)}</span>
                  <span class="tag-subtle">${escapeHtml(t.source || "direct")}</span>
                  ${modelChip}${thinkingChip}${schemaChip}
                  ${t.retry_count > 0 ? `<span class="chip chip-retry">重试×${t.retry_count}</span>` : ""}
                  <span class="muted" style="margin-left:auto;font-size:11px">${escapeHtml(formatDateTime(t.created_at))}</span>
                  ${delBtn}
                </div>
                ${
                  isActionPinned
                    ? `<div class="tr-raw-pointer">此任务当前处于「${escapeHtml(stateLabel(t.state))}」，请在页面顶部「待你处理」卡片中完成操作。</div>`
                    : ""
                }
                ${t3Html}
                ${safeWorkspace ? `<div class="muted" style="font-size:11.5px;word-break:break-all">工作区：${escapeHtml(safeWorkspace)}</div>` : ""}
                <details class="tr-subfold">
                  <summary>原始指令原文（已脱敏 · ${safeInput.length} 字）</summary>
                  <pre class="code-box tr-raw-pre">${escapeHtml(safeInput)}</pre>
                </details>
                ${
                  t.receipt
                    ? `<details class="tr-subfold">
                        <summary>回执原文（已脱敏 · ${safeReceiptText.length} 字）</summary>
                        <pre class="code-box tr-raw-pre">${escapeHtml(safeReceiptText)}</pre>
                      </details>`
                    : ""
                }
                ${
                  safeReceiptData
                    ? `<details class="tr-subfold">
                        <summary>结构化回执数据（已脱敏）</summary>
                        <pre class="code-box tr-raw-pre">${escapeHtml(safeReceiptData)}</pre>
                      </details>`
                    : ""
                }
                ${
                  rawFailInfo || safeErrorText
                    ? `<div class="${rawFailInfo?.isCapacityBlocked ? "tr-failure-box is-warn" : "tr-raw-err"}">
                        <div class="${rawFailInfo?.isCapacityBlocked ? "tr-failure-summary" : ""}">${rawFailInfo?.isCapacityBlocked || rawFailInfo?.isAuthExpired ? `<span class="pill ${rawFailInfo.isCapacityBlocked ? "pill-warning" : "pill-danger"}" style="margin-right:6px">${escapeHtml(rawFailInfo.label)}</span>` : ""}${escapeHtml(rawFailInfo ? rawFailInfo.summary : `错误：${safeErrorText}`)}</div>
                        ${rawFailInfo?.suggestion ? `<div class="tr-failure-suggestion">${escapeHtml(rawFailInfo.suggestion)}</div>` : ""}
                        ${showRawEvidence ? renderRedactedEvidenceFold(rawEvidence, { label: "查看脱敏报错原文" }) : ""}
                      </div>`
                    : ""
                }
                ${
                  safeSchemaErrors.length
                    ? `<details class="tr-subfold">
                        <summary>格式校验问题（${safeSchemaErrors.length}）</summary>
                        <pre class="code-box tr-raw-pre">${escapeHtml(safeSchemaErrors.join("\n"))}</pre>
                      </details>`
                    : ""
                }
                ${allAtts.length ? renderAttachmentsBar(allAtts) : ""}
                ${
                  Array.isArray(t.messages) && t.messages.length
                    ? `<details class="tr-subfold">
                        <summary>底层消息流（已脱敏 · ${t.messages.length}）</summary>
                        <div class="tr-raw-msgs">
                          ${t.messages
                            .map(
                              (m) => `<div class="tr-raw-msg"><span class="tag-subtle">${escapeHtml(m.kind)}</span> <span>${escapeHtml(m.from_node || "")}</span>: <span>${escapeHtml(redactSensitiveDisplayText(String(m.body || "")).slice(0, 400))}</span></div>`
                            )
                            .join("")}
                        </div>
                      </details>`
                    : ""
                }
              </article>
            `;
          })
          .join("")}
      </div>
    </section>
  `;
}

export function renderThreadDetailView(vm, ctx = {}) {
  const {
    rawLogMode = false,
    menuOpen = false,
    reqExpanded = false,
    replyExpanded = false,
    continueOpen = false,
    continueDraft = "",
    steerDraft = "",
    replyFilesMap = null,
    relaySourceTaskId = "",
    agents = [],
    agentMap = null,
    controllerMap = null,
  } = ctx;

  return `
    <div class="tr-detail-shell" data-thread-detail="${escapeHtml(vm.header.contextId)}">
      ${renderHeader(vm, { rawLogMode, menuOpen })}
      ${renderActionZone(vm, { agentMap, controllerMap, replyFilesMap })}
      ${renderContinueForm(vm, { continueOpen, continueDraft })}
      ${renderRelayInlineBox(vm, { relaySourceTaskId, agents, agentMap, controllerMap })}
      ${
        rawLogMode
          ? renderRawExecutionLog(vm, ctx)
          : `
              ${renderRequirement(vm, { expanded: reqExpanded })}
              ${renderLiveProgressBar(vm, { steerDraft })}
              ${renderResultSection(vm, { replyExpanded })}
              ${renderProcessSkeleton(vm, ctx)}
            `
      }
    </div>
  `;
}
