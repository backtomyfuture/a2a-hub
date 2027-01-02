// 右侧任务记录三层阅读深度渲染器：
// Depth 1（协作概览）、Depth 2（点击节点内联详情）、Depth 3（原始执行日志）。
// 硬不变量：auth-required 与 input-required 的交互表单只在顶部「待你处理」区渲染唯一 1 份 DOM。

import { isEn, localizeHubSystemText, tr } from "../i18n.js";
import { renderMarkdown } from "../markdown.js";
import {
  buildNodeProcessDisplayModel,
  explainFailureVM,
  getAttachmentDedupKey,
  getWorkflowDisplayName,
  hasMeaningfulTransfer,
  redactSensitiveDisplayText,
  resolveTaskFailureInfo,
} from "../thread-view-model.js";
import {
  actorDisplayName,
  agentDisplayName,
  escapeHtml,
  formatClockTime,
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
import { renderWorkspaceFieldContent, resolveWorkspaceFieldPolicy } from "./workspace-picker.js";

function formatNodeTimingLabel(node) {
  if (!node) return "";
  const en = isEn();
  if (node.state === "submitted" && node.queueWaitMs !== null && node.queueWaitMs !== undefined) {
    return en ? `Queued ${formatDuration(node.queueWaitMs)}` : `已排队 ${formatDuration(node.queueWaitMs)}`;
  }
  if (node.state === "working") {
    if (node.queueWaitMs !== null && node.queueWaitMs !== undefined && node.execDurationMs !== null && node.execDurationMs !== undefined) {
      return en
        ? `Queued ${formatDuration(node.queueWaitMs)} · Running ${formatDuration(node.execDurationMs)}`
        : `排队 ${formatDuration(node.queueWaitMs)} · 执行 ${formatDuration(node.execDurationMs)}`;
    }
    if (node.execDurationMs !== null && node.execDurationMs !== undefined) {
      return en ? `Running ${formatDuration(node.execDurationMs)}` : `已持续 ${formatDuration(node.execDurationMs)}`;
    }
  }
  return node.durationMs !== null && node.durationMs !== undefined ? formatDuration(node.durationMs) : "";
}

function renderRedactedEvidenceFold(rawEvidence, { label = "", foldKey = "" } = {}) {
  const safe = redactSensitiveDisplayText(rawEvidence || "").trim();
  if (!safe) return "";
  const effectiveLabel = label || tr("技术细节（已脱敏）", "Technical details (redacted)");
  const keyAttr = foldKey ? ` data-fold-key="${escapeHtml(foldKey)}"` : "";
  return `
    <details class="tr-subfold tr-evidence-fold"${keyAttr}>
      <summary>${escapeHtml(effectiveLabel)}</summary>
      <pre class="code-box tr-raw-pre">${escapeHtml(safe)}</pre>
    </details>
  `;
}

function formatStructuredJsonPreview(value, { redact = false, maxChars = 4000 } = {}) {
  if (value === undefined) return "";
  let text = "";
  try {
    // 标量统一走 JSON.stringify，确保字符串根保留引号且 "" 渲染为 "" 不被吞掉。
    text = JSON.stringify(value, null, 2);
  } catch {
    text = String(value);
  }
  if (text === undefined) return "";
  if (redact) text = redactSensitiveDisplayText(text);
  if (text.length > maxChars) {
    return `${text.slice(0, maxChars)}\n${tr("…（内容较长已截断，完整内容请查看原始执行日志）", "… (truncated; see raw execution log for full output)")}`;
  }
  return text;
}

function renderStructuredResultBox(structuredResult, { open = false, label = "", redact = false, foldKey = "" } = {}) {
  if (!structuredResult || typeof structuredResult !== "object") return "";
  const hasData = Boolean(structuredResult.hasData) || structuredResult.data !== undefined;
  const hasTransfer = Boolean(structuredResult.transfer);
  if (!hasData && !hasTransfer) return "";
  const payload = hasData && hasTransfer
    ? { data: structuredResult.data, transfer: structuredResult.transfer }
    : hasData
      ? structuredResult.data
      : structuredResult.transfer;
  const previewText = formatStructuredJsonPreview(payload, { redact });
  if (!previewText) return "";
  const effectiveLabel = label || (open ? tr("返回数据", "Returned Data") : tr("原始数据", "Raw Data"));
  if (open) {
    return `
      <div class="tr-structured-box">
        <div class="tr-detail-label">${escapeHtml(effectiveLabel)}</div>
        <pre class="code-box tr-structured-pre">${escapeHtml(previewText)}</pre>
      </div>
    `;
  }
  const keyAttr = foldKey ? ` data-fold-key="${escapeHtml(foldKey)}"` : "";
  return `
    <details class="tr-subfold tr-structured-fold"${keyAttr}>
      <summary>${escapeHtml(effectiveLabel)}</summary>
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

function isHubFileDeliverable(d) {
  const raw = String(d?.url || d?.uri || "").trim();
  return /^hub:\/\/files\/[a-zA-Z0-9_-]+/i.test(raw);
}

function renderDeliverableLinkChip(d) {
  const safeUrl = resolveDeliverableHref(d.url || d.uri);
  const prTag = d.type === "pr" && d.number ? `PR #${d.number}` : "";
  const label = prTag
    ? (d.title ? `${d.title} · ${prTag}` : (d.repo ? `${d.repo} ${prTag}` : prTag))
    : (d.title || (d.repo && d.number ? `${d.repo}#${d.number}` : (d.url || d.uri || tr("交付物", "Deliverable"))));
  const icon = d.type === "pr" ? "🔀" : d.type === "doc" ? "📄" : d.type === "commit" ? "📌" : "🔗";
  if (safeUrl) {
    return `<a class="tr-deliv-chip" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer" data-stop-prop><span>${icon}</span><span class="truncate">${escapeHtml(label)}</span></a>`;
  }
  return `<span class="tr-deliv-chip"><span>${icon}</span><span class="truncate">${escapeHtml(label)}</span></span>`;
}

function renderDeliverablesChips(deliverables = [], { scopeKey = "", linksExpanded = false } = {}) {
  if (!Array.isArray(deliverables) || !deliverables.length) return "";
  const en = isEn();
  const attItems = deliverables.filter((d) => d.kind === "attachment");
  const linkItems = deliverables.filter((d) => d.kind === "link" || (!d.kind && (d.url || d.uri)));
  // 真实文件交付（hub://files 与 attachment）始终直达，不折叠进 >3 外部链接折叠里
  const hubFileItems = linkItems.filter((d) => isHubFileDeliverable(d));
  const externalLinkItems = linkItems.filter((d) => !isHubFileDeliverable(d));
  const shouldFoldLinks = externalLinkItems.length > 3;
  const shownExternalLinks = shouldFoldLinks && !linksExpanded
    ? externalLinkItems.slice(0, 2)
    : externalLinkItems;
  const hiddenLinkCount = shouldFoldLinks ? externalLinkItems.length - shownExternalLinks.length : 0;

  const linksToggleHtml = shouldFoldLinks
    ? `<button type="button" class="btn btn-ghost btn-sm tr-links-toggle" data-toggle-links="${escapeHtml(scopeKey || "default")}" aria-expanded="${linksExpanded ? "true" : "false"}" data-stop-prop>${
        linksExpanded
          ? tr("收起链接", "Collapse links")
          : (en ? `Show ${hiddenLinkCount} more links` : `展开其余 ${hiddenLinkCount} 条链接`)
      }</button>`
    : "";
  const linksHtml = [...hubFileItems, ...shownExternalLinks].map(renderDeliverableLinkChip).join("") + linksToggleHtml;
  const attsHtml = attItems.length ? renderAttachmentsBar(attItems) : "";
  if (!linksHtml && !attsHtml) return "";
  return `
    <div class="tr-deliverables">
      ${linksHtml ? `<div class="tr-deliv-links">${linksHtml}</div>` : ""}
      ${attsHtml}
    </div>
  `;
}

function resolveReplyExpanded(ctx, replyKey, { allowLegacyMainFallback = false } = {}) {
  if (typeof ctx?.isReplyExpandedFn === "function") return Boolean(ctx.isReplyExpandedFn(replyKey));
  if (ctx?.expandedReplyKeys instanceof Set) return ctx.expandedReplyKeys.has(replyKey);
  if (allowLegacyMainFallback) return Boolean(ctx?.replyExpanded);
  return false;
}

function resolveLinksExpanded(ctx, scopeKey) {
  if (typeof ctx?.isLinksExpandedFn === "function") return Boolean(ctx.isLinksExpandedFn(scopeKey));
  if (ctx?.expandedLinkKeys instanceof Set) return ctx.expandedLinkKeys.has(scopeKey);
  return false;
}

function renderHeader(vm, { rawLogMode = false, menuOpen = false } = {}) {
  const { header } = vm;
  const en = isEn();
  const metaParts = [
    en ? `From: ${header.fromName}` : `发起人：${header.fromName}`,
    header.createdAt ? formatRelativeTime(header.createdAt) : "",
    header.totalDurationMs > 0
      ? (en ? `Duration ${formatDuration(header.totalDurationMs)}` : `耗时 ${formatDuration(header.totalDurationMs)}`)
      : "",
  ].filter(Boolean);

  const primaryActions = [];
  const hasActiveWf = Boolean(header.workflowRun && ["running", "waiting_confirm", "paused_error"].includes(header.workflowRun.status));
  const cancelableTasks = Array.isArray(header.cancelableTasks) ? header.cancelableTasks : [];
  if (header.activeCoordinator) {
    const rootId = escapeHtml(header.activeCoordinator.root_task_id);
    primaryActions.push(
      `<button type="button" class="btn btn-danger btn-sm" data-coord-stop="${rootId}" data-coord-root="${rootId}">${tr("停止协作", "Stop Collaboration")}</button>`
    );
  } else if (hasActiveWf) {
    primaryActions.push(
      `<button type="button" class="btn btn-danger btn-sm" data-wf-cancel="${escapeHtml(header.workflowRun.id)}">${tr("终止流程", "Cancel Workflow")}</button>`
    );
  } else {
    if (cancelableTasks.length === 1) {
      const t = cancelableTasks[0];
      primaryActions.push(
        `<button type="button" class="btn btn-danger btn-sm" data-cancel-task="${escapeHtml(t.id)}" data-cancel-task-state="${escapeHtml(t.state || "")}">${tr("取消任务", "Cancel Task")}</button>`
      );
    } else if (cancelableTasks.length > 1) {
      primaryActions.push(
        `<button type="button" class="btn btn-danger btn-sm" data-cancel-thread="${escapeHtml(header.contextId)}" data-cancel-thread-count="${cancelableTasks.length}">${
          en ? `Cancel All (${cancelableTasks.length})` : `取消全部任务（${cancelableTasks.length}）`
        }</button>`
      );
    }
    if (header.latestCoordinator) {
      const rootId = escapeHtml(header.latestCoordinator.root_task_id);
      primaryActions.push(
        `<button type="button" class="btn btn-primary btn-sm" data-coord-continue-toggle="${rootId}" data-toggle-coord-continue="${rootId}">${tr("继续推进（+4 轮）", "Continue (+4 rounds)")}</button>`
      );
    }
  }

  const deleteDisabledReason = header.activeCoordinator
    ? tr("协作正在进行中，请先点击「停止协作」后再删除", 'Collaboration is running. Click "Stop Collaboration" before deleting.')
    : hasActiveWf
      ? tr("流程尚未结束，请先点击「终止流程」后再删除", 'Workflow is still active. Click "Cancel Workflow" before deleting.')
      : tr("任务尚未结束，请先点击「取消任务」后再删除", 'Task is still active. Click "Cancel Task" before deleting.');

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
          <button type="button" class="btn btn-ghost btn-sm tr-more-btn" data-toggle-thread-menu aria-expanded="${menuOpen ? "true" : "false"}" title="${escapeHtml(tr("更多操作", "More actions"))}">···</button>
          <div class="tr-more-menu${menuOpen ? "" : " hidden"}" data-thread-more-menu>
            <button type="button" class="tr-menu-item" data-toggle-raw-log>
              ${rawLogMode ? tr("✓ 退出原始执行日志", "✓ Exit raw execution log") : tr("查看原始执行日志", "View raw execution log")}
            </button>
            <button type="button" class="tr-menu-item" data-thread-relay-latest>${tr("接力给下一位", "Relay to next agent")}</button>
            <button type="button" class="tr-menu-item" id="thread-make-schedule-btn" data-thread-make-schedule>${tr("设为定时任务", "Save as schedule")}</button>
            <button type="button" class="tr-menu-item" data-copy-context-id="${escapeHtml(header.contextId)}">${tr("复制记录编号", "Copy record ID")}</button>
            <button type="button" class="tr-menu-item is-danger" data-delete-thread="${escapeHtml(header.contextId)}" ${header.canDelete ? "" : `disabled title="${escapeHtml(deleteDisabledReason)}"`}>${tr("删除记录", "Delete record")}</button>
          </div>
        </div>
      </div>
    </header>
  `;
}

function renderReadingBody(text, collapsed, lines = 5) {
  if (!collapsed) return renderMarkdown(text);
  return `<div class="tr-text-preview" style="--preview-lines:${lines}">${escapeHtml(text)}</div>`;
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
        <span class="tr-section-title">${tr("你的需求", "Your Request")}</span>
        ${
          requirement.isLong
            ? `<button type="button" class="btn btn-ghost btn-sm tr-inline-toggle" data-toggle-requirement>${expanded ? tr("收起", "Collapse") : tr("展开", "Expand")}</button>`
            : ""
        }
      </div>
      ${displayText ? `<div class="tr-req-body md-content">${renderReadingBody(displayText, !expanded && requirement.isLong, 3)}</div>` : ""}
      ${requirement.attachments.length ? renderAttachmentsBar(requirement.attachments) : ""}
    </section>
  `;
}

// 顶部「待你处理」区：唯一表单 DOM 承载点（复用共享 workflow-actions / task-actions 组件）
function renderActionZone(vm, { agentMap = null, controllerMap = null, replyFilesMap = null } = {}) {
  if (!vm.actionItems.length) return "";
  const en = isEn();
  const cards = vm.actionItems
    .map((item) => {
      if (item.kind === "auth") {
        const t = item.task;
        const lastAuth = [...(t.messages || [])].reverse().find((m) => m.kind === "auth_request");
        const reason = localizeHubSystemText(String(lastAuth?.data?.reason || lastAuth?.body || "").trim());
        const agName = actorDisplayName(t.to_agent_id, agentMap, controllerMap);
        return `
          <div class="tr-action-card is-auth" data-action-task-id="${escapeHtml(t.id)}">
            <div class="tr-action-head">
              <span class="pill pill-danger">${tr("待你审批", "Needs Approval")}</span>
              <strong>${escapeHtml(agName)}</strong>
              <span class="muted truncate">${escapeHtml(t.title || "")}</span>
            </div>
            ${reason ? `<div class="tr-action-body">${escapeHtml(reason)}</div>` : ""}
            ${renderTaskAuthControls(t, { compact: false, notePlaceholder: tr("审批备注（可选）...", "Approval note (optional)...") })}
          </div>
        `;
      }

      if (item.kind === "input") {
        const t = item.task;
        const lastQ = [...(t.messages || [])].reverse().find((m) => m.kind === "question");
        const promptText = String(lastQ?.body || tr("需要你补充信息", "Additional information needed"));
        const agName = actorDisplayName(t.to_agent_id, agentMap, controllerMap);
        return `
          <div class="tr-action-card is-input" data-action-task-id="${escapeHtml(t.id)}">
            <div class="tr-action-head">
              <span class="pill pill-warning">${tr("等你回复", "Needs Reply")}</span>
              <strong>${escapeHtml(agName)}</strong>
              <span class="muted truncate">${escapeHtml(t.title || "")}</span>
            </div>
            <div class="tr-action-body md-content">${renderMarkdown(promptText)}</div>
            ${renderTaskReplyForm(t, {
              filesMap: replyFilesMap,
              showCancel: true,
              placeholder: tr("输入补充说明...", "Enter your reply..."),
              submitHtml: tr("发送回复", "Send Reply"),
            })}
          </div>
        `;
      }

      if (item.kind === "workflow_confirm") {
        const run = item.run;
        const wfTitle = getWorkflowDisplayName(run);
        return `
          <div class="tr-action-card is-input" data-action-run-id="${escapeHtml(run.id)}">
            <div class="tr-action-head">
              <span class="pill pill-warning">${tr("待你确认", "Awaiting Confirmation")}</span>
              <strong>${escapeHtml(wfTitle)}</strong>
            </div>
            ${renderWorkflowActionControls(run, {
              prefix: "wf",
              tasks: vm.rawTasks || [],
              agentMap,
              controllerMap,
              showDeliveryPreview: true,
              previewLimit: 1200,
            })}
          </div>
        `;
      }

      if (item.kind === "workflow_error") {
        const run = item.run;
        const curIdx = Number(run.current_step_index || 0);
        const isGateBlocked = Boolean(run.step_states?.[curIdx]?.gate_blocked);
        const wfTitle = getWorkflowDisplayName(run);
        const fInfo = item.failureInfo || explainFailureVM(run.error_message, { agentName: getWorkflowDisplayName(run, { fallback: "" }) });
        const wfEvidence = fInfo.rawEvidence || fInfo.error_text || "";
        const showWfEvidence = wfEvidence && wfEvidence !== fInfo.summary;
        return `
          <div class="tr-action-card ${fInfo.isCapacityBlocked ? "is-warn" : "is-error"}" data-action-run-id="${escapeHtml(run.id)}">
            <div class="tr-action-head">
              <span class="pill ${fInfo.isCapacityBlocked ? "pill-warning" : "pill-danger"}">${
                isGateBlocked
                  ? tr("检查关卡待放行", "Gate Check Pending")
                  : fInfo.isCapacityBlocked
                    ? escapeHtml(fInfo.label || tr("额度阻塞", "Quota Blocked"))
                    : fInfo.isAuthExpired
                      ? tr("需重新登录", "Sign-in Required")
                      : tr("流程受阻", "Workflow Blocked")
              }</span>
              <strong>${escapeHtml(wfTitle)}</strong>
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
            ${renderWorkflowActionControls(run, {
              prefix: "wf",
              showErrorSummary: false,
              hideRetry: !isGateBlocked && fInfo.canDirectRetry === false,
              tasks: vm.rawTasks || [],
              agentMap,
              controllerMap,
              showDeliveryPreview: true,
              previewLimit: 1200,
            })}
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
          ? tr("空回执", "Empty Receipt")
          : isCapBlocked
            ? (failInfo.label || tr("额度阻塞", "Quota Blocked"))
            : isAuthExpired
              ? tr("需重新登录", "Sign-in Required")
              : tr("执行异常", "Execution Error");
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
                    <div class="tr-failure-summary">${tr("成员标记完成，但未返回正文、附件或返回数据。", "Marked completed, but returned no text, attachments, or returned data.")}</div>
                    <div class="tr-failure-suggestion">${tr("可先核对记录确认是否有遗漏输出，再决定是否重试。", "Review the execution log for missing output before deciding whether to retry.")}</div>
                  </div>`
                : `<div class="tr-failure-box${isCapBlocked ? " is-warn" : ""}">
                    <div class="tr-failure-summary">${escapeHtml(failInfo.summary)}</div>
                    ${failInfo.suggestion ? `<div class="tr-failure-suggestion">${escapeHtml(failInfo.suggestion)}</div>` : ""}
                    ${showEvidence ? renderRedactedEvidenceFold(evidenceText) : ""}
                  </div>`
            }
            <div class="tr-action-controls">
              ${!isRestricted ? `<button type="button" class="btn btn-primary btn-sm" data-retry-task="${escapeHtml(t.id)}">${tr("重试", "Retry")}</button>` : ""}
              ${!isEmpty ? `<button type="button" class="btn btn-ghost btn-sm" data-resolve-task="${escapeHtml(t.id)}">${tr("标为已处理", "Mark Resolved")}</button>` : ""}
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
              <span class="pill pill-danger">${tr("协作未完成", "Collaboration Incomplete")}</span>
              <strong>${escapeHtml(agName)}</strong>
            </div>
            <div class="tr-failure-box">
              <div class="tr-failure-summary">${escapeHtml(fInfo.summary)}</div>
              ${fInfo.suggestion ? `<div class="tr-failure-suggestion">${escapeHtml(fInfo.suggestion)}</div>` : ""}
              ${renderRedactedEvidenceFold(fInfo.rawEvidence)}
            </div>
            <div class="tr-action-controls">
              <button type="button" class="btn btn-primary btn-sm" data-coord-continue-toggle="${escapeHtml(c.root_task_id)}">${tr("继续推进", "Continue")}</button>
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
        <span class="tr-section-title">${en ? `Needs Your Action (${vm.actionItems.length})` : `待你处理（${vm.actionItems.length}）`}</span>
      </div>
      <div class="tr-action-list">${cards}</div>
    </section>
  `;
}

function renderLiveProgressBar(vm, { steerDraft = "" } = {}) {
  const lp = vm.liveProgress;
  if (!lp) return "";
  const en = isEn();
  const toneCls = lp.signalType === "offline" ? "is-offline" : lp.signalType === "activity" ? "is-active" : "is-calm";
  const meta = lp.progressMeta || null;
  const timingParts = [];
  if (meta) {
    if (lp.workingCount > 0 && meta.queueWaitMs !== null && meta.queueWaitMs !== undefined && meta.execDurationMs !== null && meta.execDurationMs !== undefined) {
      timingParts.push(en ? `Queued ${formatDuration(meta.queueWaitMs)}` : `排队等待 ${formatDuration(meta.queueWaitMs)}`);
      timingParts.push(en ? `Running ${formatDuration(meta.execDurationMs)}` : `已执行 ${formatDuration(meta.execDurationMs)}`);
    } else if (lp.workingCount > 0 && meta.execDurationMs !== null && meta.execDurationMs !== undefined) {
      timingParts.push(en ? `Elapsed ${formatDuration(meta.execDurationMs)}` : `已持续 ${formatDuration(meta.execDurationMs)}`);
    } else if (meta.queueWaitMs !== null && meta.queueWaitMs !== undefined) {
      timingParts.push(en ? `Waiting in queue ${formatDuration(meta.queueWaitMs)}` : `已排队等待 ${formatDuration(meta.queueWaitMs)}`);
    }
  }
  // 仅在并行分支 / 动态协作下展示实际运行与已完成项目（未知分母与未来步骤不绘制）。
  const showParallelBreakdown = meta && (meta.mode === "workflow_parallel" || meta.mode === "fanout" || meta.mode === "coordinator");
  const currentNames = showParallelBreakdown
    ? (meta.currentItems || []).map((it) => ({
        agentName: it.agentName,
        label: it.label,
        stateLabel: it.state === "working" ? tr("执行中", "Running") : tr("排队中", "Queued"),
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
                ? `<span class="tr-live-step-badge">${en ? `Step ${meta.stepIndex}/${meta.stepTotal}` : `第 ${meta.stepIndex}/${meta.stepTotal} 步`}</span>`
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
                      ? `<span class="tr-live-item is-running">${
                          en
                            ? `Active: ${currentNames
                                .slice(0, 4)
                                .map((c) => escapeHtml(`${c.agentName}${c.label && c.label !== c.agentName ? ` (${c.label})` : ""} · ${c.stateLabel}`))
                                .join(", ")}${currentNames.length > 4 ? ` (+${currentNames.length - 4} more)` : ""}`
                            : `当前：${currentNames
                                .slice(0, 4)
                                .map((c) => escapeHtml(`${c.agentName}${c.label && c.label !== c.agentName ? `（${c.label}）` : ""} · ${c.stateLabel}`))
                                .join("，")}${currentNames.length > 4 ? ` 等 ${currentNames.length} 项` : ""}`
                        }</span>`
                      : ""
                  }
                  ${
                    completedItems.length
                      ? `<span class="tr-live-item is-done">${
                          en
                            ? `Completed ${completedItems.length}${
                                completedItems.length <= 4
                                  ? `: ${completedItems.map((c) => escapeHtml(c.agentName || c.label)).join(", ")}`
                                  : ""
                              }`
                            : `已完成 ${completedItems.length} 项${
                                completedItems.length <= 4
                                  ? `：${completedItems.map((c) => escapeHtml(c.agentName || c.label)).join("、")}`
                                  : ""
                              }`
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
                ? `<div class="tr-final-round-hint muted">${tr("当前已是最后一轮，结束后可点击「继续推进」追加轮次", 'Final round in progress. Click "Continue" after it finishes to add more rounds.')}</div>`
                : `<form class="tr-steer-form" data-coord-steer-form="${escapeHtml(vm.header.contextId)}" data-coord-root="${escapeHtml(lp.activeCoordinatorRootId)}">
                    <input type="text" name="note" value="${escapeHtml(steerDraft)}" placeholder="${escapeHtml(tr("补充要求（负责人下轮唤醒生效）…", "Add guidance (applied on next leader round)…"))}" />
                    <button type="submit" class="btn btn-secondary btn-sm">${tr("补充要求", "Send Guidance")}</button>
                  </form>`
            }
            ${
              lp.pendingNotes.length
                ? `<div class="tr-pending-notes muted">${
                    en
                      ? `Queued guidance: ${lp.pendingNotes.map((n) => escapeHtml(String(n?.note || n?.body || n).slice(0, 120))).join("; ")}`
                      : `已排队补充：${lp.pendingNotes.map((n) => escapeHtml(String(n?.note || n?.body || n).slice(0, 120))).join("；")}`
                  }</div>`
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
        <textarea name="instruction" rows="2" placeholder="${escapeHtml(tr("输入新的补充目标或要求，继续推进协作…", "Enter follow-up goals or instructions to continue…"))}">${escapeHtml(continueDraft)}</textarea>
        <div class="row" style="justify-content:flex-end;gap:8px;margin-top:6px">
          <button type="button" class="btn btn-ghost btn-sm" data-coord-continue-cancel>${tr("取消", "Cancel")}</button>
          <button type="submit" class="btn btn-primary btn-sm">${tr("发送并继续", "Send & Continue")}</button>
        </div>
      </form>
    </section>
  `;
}

// 简洁内联接力面板：基于最新有效终态任务调用真实 api.relayTask，完整保留原任务附件与服务端交接打包
function renderRelayInlineBox(vm, { relaySourceTaskId = "", relayDraft = null, agents = [], agentMap = null, controllerMap = null } = {}) {
  if (!relaySourceTaskId) return "";
  const sourceTask = (vm.rawTasks || []).find((t) => t.id === relaySourceTaskId) || null;
  if (!sourceTask) return "";
  const en = isEn();
  const candidates = sortAgentsForDisplay((agents || []).filter((a) => a && a.enabled && a.kind !== "controller"));
  const sourceAgentName = actorDisplayName(sourceTask.to_agent_id, agentMap, controllerMap);
  const matchingDraft = relayDraft && relayDraft.taskId === relaySourceTaskId ? relayDraft : null;
  const candidateIdSet = new Set(candidates.map((a) => a.id));
  const selectedIds = [...new Set((matchingDraft?.toIds || []).filter((id) => candidateIdSet.has(id)))];
  const selectedAgents = selectedIds.map((id) => candidates.find((a) => a.id === id)).filter(Boolean);
  const rawWs = String(matchingDraft?.workspace || "").trim();
  const wsPolicy = resolveWorkspaceFieldPolicy(selectedAgents, {
    currentValue: rawWs,
    hintContext: "relay",
  });
  const effectiveWs = wsPolicy.automatic || wsPolicy.mode === "hidden" ? "" : rawWs;
  const wsField = renderWorkspaceFieldContent({
    policy: wsPolicy,
    value: effectiveWs,
    selectId: "thread-relay-workspace-select",
    name: "workspace",
    extraAttrs: 'data-thread-relay-workspace="1"',
  });
  return `
    <section class="tr-section">
      <form class="relay-inline-box stack-sm" data-thread-relay-form="${escapeHtml(relaySourceTaskId)}">
        <div class="row-between">
          <strong style="font-size:13px">${tr("接力给下一位成员", "Relay to Next Agent")}</strong>
          <span class="muted" style="font-size:12px">${
            en
              ? `Source task: ${escapeHtml(sourceAgentName)} · ${escapeHtml(sourceTask.title || sourceTask.id)}`
              : `源任务：${escapeHtml(sourceAgentName)} · ${escapeHtml(sourceTask.title || sourceTask.id)}`
          }</span>
        </div>
        <div class="muted" style="font-size:11.5px">${tr(
          "将由中台完整打包上一棒回执与附件，原样移交给所选成员（支持多选并行接力）。",
          "The hub will package the previous receipt and attachments verbatim and hand them off to the selected agent(s) in parallel."
        )}</div>
        ${
          candidates.length
            ? `<div class="step-agent-pills">
                ${candidates
                  .map(
                    (ag) => `
                      <label class="step-agent-pill">
                        <input type="checkbox" name="relay_to" value="${escapeHtml(ag.id)}" ${selectedIds.includes(ag.id) ? "checked" : ""} />
                        <span>${escapeHtml(agentDisplayName(ag, ag.id))}</span>
                      </label>
                    `
                  )
                  .join("")}
              </div>`
            : `<div class="muted" style="font-size:12px">${tr("暂无可用成员", "No available agents")}</div>`
        }
        <div class="field ${wsField.visible ? "" : "hidden"}" data-thread-relay-workspace-slot>
          ${wsField.html}
        </div>
        <textarea name="instruction" rows="2" placeholder="${escapeHtml(tr("给下一位成员的补充要求（可选）…", "Additional instructions for the next agent (optional)…"))}">${escapeHtml(matchingDraft?.instruction || "")}</textarea>
        <div class="row" style="justify-content:flex-end;gap:8px">
          <button type="button" class="btn btn-ghost btn-sm" data-thread-relay-cancel>${tr("取消", "Cancel")}</button>
          <button type="submit" class="btn btn-primary btn-sm" ${candidates.length ? "" : "disabled"}>${tr("确认接力", "Confirm Relay")}</button>
        </div>
      </form>
    </section>
  `;
}

function renderResultSection(vm, ctx = {}) {
  const res = vm.resultSection;
  if (!res) return "";
  const en = isEn();

  if (res.mode === "empty_receipt") {
    return `
      <section class="tr-section tr-result-section is-empty" data-result-section>
        <div class="tr-section-head">
          <span class="tr-section-title">${en ? `Needs Verification · ${escapeHtml(res.authorName)}` : `结果待核实 · ${escapeHtml(res.authorName)}`}</span>
        </div>
        <div class="tr-result-hint">${tr("未收到有效交付内容（空回执）：成员标记为已完成，但未返回正文、附件或返回数据。", "No deliverable received (empty receipt): marked completed without text, attachments, or returned data.")}</div>
        ${res.limitationNotice ? `<div class="tr-limitation-notice">${escapeHtml(res.limitationNotice)}</div>` : ""}
      </section>
    `;
  }

  if (res.mode === "orchestrated_final") {
    const replyKey = res.taskId ? `result:${res.taskId}` : `result:wf:${vm.header.workflowRun?.id || "final"}`;
    const linkScopeKey = `links:${replyKey}`;
    const isExpanded = resolveReplyExpanded(ctx, replyKey, { allowLegacyMainFallback: true });
    const linksExpanded = resolveLinksExpanded(ctx, linkScopeKey);
    const shownText = !isExpanded && res.isLong ? res.previewText : res.fullText;
    const hasExtraAttachments = Array.isArray(res.resultAttachments) && res.resultAttachments.length > 0;
    const hasDelivs = Array.isArray(res.deliverables) && res.deliverables.length > 0;
    const hasStructured = Boolean(res.structuredResult);
    const additionalStructured = Array.isArray(res.additionalStructuredResults) ? res.additionalStructuredResults : [];
    const showDepth1Structured = !shownText && !hasDelivs && !hasExtraAttachments && hasStructured;
    return `
      <section class="tr-section tr-result-section" data-result-section>
        <div class="tr-section-head">
          <span class="tr-section-title">${en ? `Final Answer · ${escapeHtml(res.authorName)}` : `最终答复 · ${escapeHtml(res.authorName)}`}</span>
          ${
            res.isLong
              ? `<button type="button" class="btn btn-ghost btn-sm tr-inline-toggle" data-toggle-full-reply="${escapeHtml(replyKey)}" aria-expanded="${isExpanded ? "true" : "false"}">${isExpanded ? tr("收起全文", "Collapse") : tr("展开全文", "Expand")}</button>`
              : ""
          }
        </div>
        ${
          shownText
            ? `<div class="tr-result-body md-content">${renderReadingBody(shownText, !isExpanded && res.isLong)}</div>`
            : showDepth1Structured || additionalStructured.length
              ? ""
              : res.limitationNotice
                ? ""
                : `<div class="tr-result-hint muted">${
                    hasDelivs || hasExtraAttachments
                      ? tr("未附带正文，已返回交付附件。", "No body text; attachments returned.")
                      : tr("未收到有效交付内容（空回执）。", "No deliverable received (empty receipt).")
                  }</div>`
        }
        ${hasDelivs ? renderDeliverablesChips(res.deliverables, { scopeKey: linkScopeKey, linksExpanded }) : ""}
        ${hasExtraAttachments ? renderAttachmentsBar(res.resultAttachments) : ""}
        ${showDepth1Structured ? renderStructuredResultBox(res.structuredResult, { open: true, label: tr("返回数据", "Returned Data"), foldKey: `structured:${replyKey}` }) : ""}
        ${additionalStructured
          .map((extra) =>
            renderStructuredResultBox(extra.structuredResult, {
              open: true,
              label: extra.agentName
                ? (en ? `${extra.agentName} · Returned Data` : `${extra.agentName} · 返回数据`)
                : tr("返回数据", "Returned Data"),
              foldKey: `structured:result:${extra.taskId}`,
            })
          )
          .join("")}
        ${res.limitationNotice ? `<div class="tr-limitation-notice">${escapeHtml(res.limitationNotice)}</div>` : ""}
      </section>
    `;
  }

  if (res.mode === "fanout_opinions") {
    return `
      <section class="tr-section tr-result-section" data-result-section>
        <div class="tr-section-head">
          <span class="tr-section-title">${en ? `Agent Responses (${res.opinions.length} independent views)` : `成员答复（${res.opinions.length} 位独立意见）`}</span>
          ${
            res.canSummarize
              ? `<button type="button" class="btn btn-secondary btn-sm" data-fanout-summarize>${tr("交给总管汇总 →", "Synthesize with Leader →")}</button>`
              : ""
          }
        </div>
        <div class="tr-fanout-grid">
          ${res.opinions
            .map((op) => {
              const isFailed = op.state === "failed" || op.state === "rejected";
              const opReplyKey = `opinion:${op.taskId}`;
              const opLinkKey = `links:${opReplyKey}`;
              const opExpanded = resolveReplyExpanded(ctx, opReplyKey);
              const opLinksExpanded = resolveLinksExpanded(ctx, opLinkKey);
              const shownOpText = !opExpanded && op.isLong ? op.previewText : op.text;
              const hasDelivs = Array.isArray(op.deliverables) && op.deliverables.length > 0;
              const hasAtts = Array.isArray(op.resultAttachments) && op.resultAttachments.length > 0;
              const hasStructured = !isFailed && Boolean(op.structuredResult);
              const showDepth1Structured = !isFailed && !shownOpText && !hasDelivs && !hasAtts && hasStructured;
              let bodyHtml = "";
              if (isFailed) {
                const fInfo = op.failureInfo || explainFailureVM("", { state: op.state });
                bodyHtml = `
                  <div class="tr-failure-box">
                    <div class="tr-failure-summary">${escapeHtml(fInfo.summary)}</div>
                    ${fInfo.suggestion ? `<div class="tr-failure-suggestion">${escapeHtml(fInfo.suggestion)}</div>` : ""}
                    ${renderRedactedEvidenceFold(fInfo.rawEvidence, { foldKey: `evidence:op:${op.taskId}` })}
                  </div>
                `;
              } else if (shownOpText) {
                bodyHtml = `<div class="tr-opinion-body md-content">${renderReadingBody(shownOpText, !opExpanded && op.isLong)}</div>`;
              } else if (hasDelivs || hasAtts) {
                bodyHtml = `<div class="tr-result-hint muted">${tr("未附带正文，已返回交付附件。", "No body text; attachments returned.")}</div>`;
              } else if (showDepth1Structured) {
                bodyHtml = "";
              } else {
                bodyHtml = `<div class="tr-result-hint muted">${tr("未收到有效交付内容", "No deliverable received")}</div>`;
              }
              return `
                <article class="tr-opinion-card" data-opinion-task="${escapeHtml(op.taskId)}">
                  <div class="tr-opinion-head">
                    <strong>${escapeHtml(op.agentName)}</strong>
                    <span class="pill ${stateTone(op.state)}">${escapeHtml(stateLabel(op.state))}</span>
                    ${op.state === "completed" && op.receiptQuality === "empty" ? `<span class="pill pill-warning">${tr("⚠ 空回执 · 未验证", "⚠ Empty receipt · Unverified")}</span>` : ""}
                    ${
                      !isFailed && op.isLong
                        ? `<button type="button" class="btn btn-ghost btn-sm tr-inline-toggle tr-opinion-toggle" data-toggle-full-reply="${escapeHtml(opReplyKey)}" aria-expanded="${opExpanded ? "true" : "false"}">${opExpanded ? tr("收起全文", "Collapse") : tr("展开全文", "Expand")}</button>`
                        : ""
                    }
                  </div>
                  ${bodyHtml}
                  ${hasDelivs ? renderDeliverablesChips(op.deliverables, { scopeKey: opLinkKey, linksExpanded: opLinksExpanded }) : ""}
                  ${hasAtts ? renderAttachmentsBar(op.resultAttachments) : ""}
                  ${showDepth1Structured ? renderStructuredResultBox(op.structuredResult, { open: true, label: tr("返回数据", "Returned Data"), foldKey: `structured:${opReplyKey}` }) : ""}
                </article>
              `;
            })
            .join("")}
        </div>
      </section>
    `;
  }

  if (res.mode === "direct_reply") {
    const replyKey = res.taskId ? `result:${res.taskId}` : "result:direct";
    const linkScopeKey = `links:${replyKey}`;
    const isExpanded = resolveReplyExpanded(ctx, replyKey, { allowLegacyMainFallback: true });
    const linksExpanded = resolveLinksExpanded(ctx, linkScopeKey);
    const shownText = !isExpanded && res.isLong ? res.previewText : res.fullText;
    const hasDelivs = Array.isArray(res.deliverables) && res.deliverables.length > 0;
    const hasExtraAttachments = Array.isArray(res.resultAttachments) && res.resultAttachments.length > 0;
    const hasStructured = Boolean(res.structuredResult);
    const showDepth1Structured = !shownText && !hasDelivs && !hasExtraAttachments && hasStructured;
    return `
      <section class="tr-section tr-result-section" data-result-section>
        <div class="tr-section-head">
          <span class="tr-section-title">${en ? `Reply · ${escapeHtml(res.authorName)}` : `答复 · ${escapeHtml(res.authorName)}`}</span>
          ${
            res.isLong
              ? `<button type="button" class="btn btn-ghost btn-sm tr-inline-toggle" data-toggle-full-reply="${escapeHtml(replyKey)}" aria-expanded="${isExpanded ? "true" : "false"}">${isExpanded ? tr("收起全文", "Collapse") : tr("展开全文", "Expand")}</button>`
              : ""
          }
        </div>
        ${
          shownText
            ? `<div class="tr-result-body md-content">${renderReadingBody(shownText, !isExpanded && res.isLong)}</div>`
            : showDepth1Structured
              ? ""
              : `<div class="tr-result-hint muted">${
                  hasDelivs || hasExtraAttachments
                    ? tr("未附带正文，已返回交付附件。", "No body text; attachments returned.")
                    : tr("未收到有效交付内容（空回执）。", "No deliverable received (empty receipt).")
                }</div>`
        }
        ${hasDelivs ? renderDeliverablesChips(res.deliverables, { scopeKey: linkScopeKey, linksExpanded }) : ""}
        ${hasExtraAttachments ? renderAttachmentsBar(res.resultAttachments) : ""}
        ${showDepth1Structured ? renderStructuredResultBox(res.structuredResult, { open: true, label: tr("返回数据", "Returned Data"), foldKey: `structured:${replyKey}` }) : ""}
      </section>
    `;
  }

  if (res.mode === "incomplete") {
    const fItems = Array.isArray(res.failureItems) ? res.failureItems : [];
    const partialLinkKey = `links:partial:${vm.header.contextId || "main"}`;
    const partialLinksExpanded = resolveLinksExpanded(ctx, partialLinkKey);
    return `
      <section class="tr-section tr-result-section is-incomplete" data-result-section>
        <div class="tr-section-head">
          <span class="tr-section-title">${escapeHtml(res.stopped ? (res.stoppedTitle || tr("协作已停止", "Collaboration Stopped")) : tr("未完成原因", "Why It Didn't Finish"))}</span>
        </div>
        ${
          res.stopped || !fItems.length
            ? `<div class="tr-cause-line">${escapeHtml(res.cause)}</div>`
            : `<div class="tr-failure-list">
                ${fItems
                  .slice(0, 5)
                  .map(
                    (it, idx) => `
                      <div class="tr-failure-box">
                        <div class="tr-failure-summary">${escapeHtml(it.summary)}</div>
                        ${it.suggestion ? `<div class="tr-failure-suggestion">${escapeHtml(it.suggestion)}</div>` : ""}
                        ${renderRedactedEvidenceFold(it.rawEvidence, { foldKey: `evidence:incomplete:${it.taskId || idx}` })}
                      </div>
                    `
                  )
                  .join("")}
              </div>`
        }
        ${
          res.partialOutputs.length
            ? `<div class="tr-partial-outputs">
                <div class="muted" style="font-size:12px;margin-bottom:4px">${en ? `Saved partial outputs (${res.partialCount}):` : `已保留的局部产出（${res.partialCount} 项）：`}</div>
                ${res.partialOutputs
                  .map(
                    (p) => `<div class="tr-partial-item"><strong>${escapeHtml(p.agentName)}</strong>${tr("：", ": ")}${escapeHtml(p.summary)}</div>`
                  )
                  .join("")}
              </div>`
            : ""
        }
        ${renderDeliverablesChips(res.partialDeliverables, { scopeKey: partialLinkKey, linksExpanded: partialLinksExpanded })}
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
  return `<a class="tr-t3-link" href="${escapeHtml(parsed.href)}" target="_blank" rel="noopener noreferrer" data-stop-prop>${tr("打开 T3 线程 ↗", "Open T3 thread ↗")}</a>`;
}

function renderEngineeringChips(node) {
  const en = isEn();
  const modelChipHtml = node.runtimeInfo.model
    ? `<span class="chip chip-model">${escapeHtml(node.runtimeInfo.model)}</span>`
    : (node.actualModel ? `<span class="chip chip-model chip-model-auto" title="${escapeHtml(tr("工具实际使用模型", "Actual model used by CLI"))}">${escapeHtml(node.actualModel)}</span>` : "");
  const thinkingChipHtml = node.runtimeInfo.thinkingLevel
    ? `<span class="chip chip-thinking" title="${escapeHtml(tr("思考等级", "Thinking level"))}">${escapeHtml(node.runtimeInfo.thinkingLevel)}</span>`
    : "";
  const schemaChipHtml = node.schemaValidation?.status === "passed"
    ? `<span class="chip chip-schema is-pass">${tr("✓ schema已校验", "✓ Schema verified")}</span>`
    : (node.schemaValidation?.status === "failed"
        ? `<span class="chip chip-schema is-fail" title="${escapeHtml(redactSensitiveDisplayText((node.schemaValidation.errors || []).join("; ")))}">${tr("结果格式不符合要求", "Output format mismatch")}</span>`
        : "");
  const retryChipHtml = node.runtimeInfo.retryCount > 0
    ? `<span class="chip chip-retry">${en ? `Retry ×${node.runtimeInfo.retryCount}` : `重试×${node.runtimeInfo.retryCount}`}</span>`
    : "";
  return `${modelChipHtml}${thinkingChipHtml}${schemaChipHtml}${retryChipHtml}`;
}

// Depth 2：节点内联详情（剥离协议后的任务指令、该节点完整原始时间线、未在顶部展示的回执/链接/附件/结构化结果，次级折叠运行信息与内部交接）
function renderNodeTimelineSection(node, { agentMap = null, controllerMap = null, renderActivityItemFn = null, activityState = null } = {}) {
  const en = isEn();
  const st = activityState && typeof activityState === "object" ? activityState : null;
  const count = node.timeline.length;
  const isInitialLoading = Boolean(st?.loading && !st?.loaded && count === 0);
  const isPrefetchTruncated = Boolean(st?.prefetchTruncated && !st?.loaded && !st?.hasMore);
  const isPartialLoad = Boolean(st?.partial || st?.hasMore || isPrefetchTruncated);
  const hasPartialRecord = node.timeline.some((ev) => ev?.raw?.transcript_meta?.partial === true);
  const hasError = Boolean(st?.error);

  let labelHtml = "";
  const statusHints = [];
  if (isInitialLoading) {
    labelHtml = `<div class="tr-detail-label">${tr("执行过程（加载中…）", "Execution Log (loading…)")}</div>`;
    statusHints.push(`<div class="tr-proc-state muted">${tr("正在按页加载执行过程记录…", "Loading execution log pages…")}</div>`);
  } else if (hasError && count === 0) {
    labelHtml = `<div class="tr-detail-label">${tr("执行过程（加载失败）", "Execution Log (failed to load)")}</div>`;
    statusHints.push(`
      <div class="tr-proc-state is-error">
        <span>${en ? `Failed to load execution log: ${escapeHtml(st.error)}` : `过程记录加载失败：${escapeHtml(st.error)}`}</span>
        <button type="button" class="btn btn-ghost btn-sm" data-retry-node-activities="${escapeHtml(node.taskId)}" data-stop-prop>${tr("重试", "Retry")}</button>
      </div>
    `);
  } else if (hasError && count > 0) {
    const countLabel = st?.loaded ? String(count)
      : st?.hasMore || st?.afterId > 0
        ? (en ? `${count} loaded` : `已加载 ${count} 条`)
        : (en ? `${count} prefetched` : `已预取 ${count} 条`);
    labelHtml = `<div class="tr-detail-label">${
      en
        ? `Execution Log (${countLabel} · load failed${isPartialLoad ? " · load incomplete" : ""}${hasPartialRecord ? " · capture incomplete" : ""})`
        : `执行过程（${countLabel} · 加载失败${isPartialLoad ? " · 加载不全" : ""}${hasPartialRecord ? " · 采集不全" : ""}）`
    }</div>`;
    if (st?.hasMore) {
      statusHints.push(`
        <div class="tr-proc-state is-error">
          <span>${en ? `Load incomplete (next page failed): ${escapeHtml(st.error)}` : `加载不全（后续分页失败）：${escapeHtml(st.error)}`}</span>
          <button type="button" class="btn btn-ghost btn-sm" data-more-node-activities="${escapeHtml(node.taskId)}" data-stop-prop>${st?.loadingMore ? tr("加载中…", "Loading…") : tr("重试续读", "Retry loading more")}</button>
        </div>
      `);
    } else {
      statusHints.push(`
        <div class="tr-proc-state is-error">
          <span>${en ? `Failed to load full log: ${escapeHtml(st.error)}` : `完整过程加载失败：${escapeHtml(st.error)}`}</span>
          <button type="button" class="btn btn-ghost btn-sm" data-retry-node-activities="${escapeHtml(node.taskId)}" data-stop-prop>${tr("重试", "Retry")}</button>
        </div>
      `);
    }
  } else if (isPartialLoad) {
    const partialTags = [
      tr("加载不全", "load incomplete"),
      ...(hasPartialRecord ? [tr("采集不全", "capture incomplete")] : []),
    ].join(" · ");
    const shownLabel = isPrefetchTruncated
      ? (en ? `${count}+ prefetched` : `已预取 ${count}+ 条`)
      : (en ? `${count} loaded` : `已加载 ${count} 条`);
    labelHtml = `<div class="tr-detail-label">${
      en ? `Execution Log (${shownLabel} · ${partialTags})` : `执行过程（${shownLabel} · ${partialTags}）`
    }</div>`;
    statusHints.push(`
      <div class="tr-proc-state muted">
        <span>${
          isPrefetchTruncated
            ? tr("加载不全：链预取达到 100 条上限，当前数量不是精确总数。", "Load incomplete: chain prefetch hit the 100-item cap; current count is not an exact total.")
            : tr("加载不全：尚未读完全部记录，当前数量不是总数。", "Load incomplete: not all records loaded yet; count is not total.")
        }</span>
        ${
          st?.hasMore
            ? `<button type="button" class="btn btn-ghost btn-sm" data-more-node-activities="${escapeHtml(node.taskId)}" data-stop-prop>${st?.loadingMore ? tr("加载中…", "Loading…") : tr("继续加载", "Load more")}</button>`
            : ""
        }
      </div>
    `);
  } else if (st?.loaded && count === 0) {
    labelHtml = `<div class="tr-detail-label">${tr("执行过程", "Execution Log")}</div>`;
    statusHints.push(`<div class="tr-proc-state muted">${tr("未记录执行过程（没有摘录不表示任务未执行）", "No execution log recorded (absence of excerpts does not mean the task didn't run)")}</div>`);
  } else if (count > 0) {
    const countLabel = st?.loaded ? String(count) : (en ? `${count} prefetched` : `已预取 ${count} 条`);
    const partialSuffix = hasPartialRecord ? tr(" · 采集不全", " · capture incomplete") : "";
    const loadingSuffix = st?.loading ? tr(" · 刷新中…", " · refreshing…") : "";
    labelHtml = `<div class="tr-detail-label">${
      en
        ? `Execution Log (${countLabel}${partialSuffix}${loadingSuffix})`
        : `执行过程（${countLabel}${partialSuffix}${loadingSuffix}）`
    }</div>`;
  }

  // 采集不全独立提示，绝不被加载不全分支掩盖，且不再写死错误的「10 条上限」
  if (hasPartialRecord && !isInitialLoading && !(hasError && count === 0)) {
    statusHints.push(
      `<div class="tr-proc-state muted">${tr("采集不全：源过程记录曾被截断、触及采集上限或顺序不完整，已排除不完整片段。", "Capture incomplete: source records were truncated, hit the collection limit, or had incomplete ordering; incomplete fragments excluded.")}</div>`
    );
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
            const actor = String(rawActor || "").startsWith("ctl_") ? tr("外部控制台", "External Controller") : rawActor;
            const rawBody = ev.kind === "error" ? redactSensitiveDisplayText(ev.body || "") : (ev.body || "");
            const safeBody =
              ev.kind === "auth_request" || ev.kind === "auth_decision"
                ? localizeHubSystemText(rawBody)
                : rawBody;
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
      ${statusHints.join("")}
    </div>
  `;
}

function renderUnifiedDisplayEventLine(item, { showRelativeTime = false } = {}) {
  let tagCls = "is-progress";
  let tagText = tr("进展", "Update");
  const bodyText = String(item?.text || "");

  if (item?.rowKind === "subagent_group") {
    tagCls = item.allDone ? "is-sub-group-done" : "is-sub-group";
    tagText = item.allDone ? tr("✓ 子任务", "✓ Subagents") : tr("子任务", "Subagents");
  } else if (item?.rowKind === "todo") {
    tagCls = "is-todo";
    tagText = tr("☑ 计划进度", "☑ Plan");
  } else if (item?.rowKind === "subagent_fail") {
    tagCls = "is-sub-fail";
    tagText = tr("✕ 子任务失败", "✕ Failed");
  } else if (item?.rowKind === "subagent_interrupt") {
    tagCls = "is-sub-fail";
    tagText = tr("✕ 子任务中断", "✕ Interrupted");
  } else if (item?.rowKind === "finding") {
    tagCls = "is-finding";
    tagText = tr("发现", "Finding");
  } else if (item?.rowKind === "message") {
    const safeKind = String(item.kind || "msg").replace(/[^a-z0-9_-]/gi, "") || "msg";
    tagCls = item.isException ? "is-sub-fail" : `is-msg-${safeKind}`;
    tagText = messageKindLabel(item.kind);
  } else if (item?.rowKind === "excerpt") {
    tagCls = "is-excerpt";
    tagText = tr("阶段进展", "Update");
  } else if (item?.rowKind === "system") {
    tagCls = "is-system";
    tagText = tr("系统", "System");
  }

  const tsVal = item?.timeMs;
  const exactTime = tsVal ? formatDateTime(tsVal) : "";
  const timeText = tsVal ? (showRelativeTime ? formatRelativeTime(tsVal) : formatClockTime(tsVal)) : "";
  const timeTitle = exactTime && exactTime !== "-" ? exactTime : "";
  return `
    <div class="tr-proc-line ${tagCls}">
      <span class="tr-proc-tag ${tagCls}">${escapeHtml(tagText)}</span>
      <span class="tr-proc-text">${escapeHtml(bodyText)}</span>
      ${timeText ? `<span class="tr-proc-time muted" title="${escapeHtml(timeTitle)}">${escapeHtml(timeText)}</span>` : ""}
    </div>
  `;
}

function renderInlineProcessPreview(node, { isSingleDirect = false, activityState = null } = {}) {
  if (!node || !Array.isArray(node.timeline) || node.timeline.length === 0) return "";
  const en = isEn();
  const isCompact = !isSingleDirect;
  const disp = isCompact ? buildNodeProcessDisplayModel(node.timeline, { isActive: node.isActive, isCompact }) : node.processDisplay;
  const isPrefetchTruncated = Boolean(activityState?.prefetchTruncated && !activityState?.loaded && !activityState?.hasMore);
  const isLoadIncomplete = Boolean(activityState?.hasMore || activityState?.partial || isPrefetchTruncated);

  const notes = [];
  if (disp.hiddenOrdinaryCount > 0) {
    notes.push(
      en
        ? `${disp.hiddenOrdinaryCount} earlier update(s) folded; open full timeline for all raw events.`
        : `另有 ${disp.hiddenOrdinaryCount} 条较早普通进展已折叠，展开完整时间线可查看全部原始事件。`
    );
  }
  if (isLoadIncomplete) {
    notes.push(
      isPrefetchTruncated
        ? tr("加载不全：预取已达 100 条上限（非总数），展开完整时间线按页读取。", "Load incomplete: prefetch hit 100-item cap (not total); open full timeline to load all pages.")
        : tr("加载不全：尚未读完全部记录（非总数）。", "Load incomplete: not all records loaded yet (not total).")
    );
  }
  if (disp.hasCapturePartial) {
    notes.push(
      tr("采集不全：部分源记录曾被截断或触及采集上限。", "Capture incomplete: some source records were truncated or hit the collection limit.")
    );
  }

  // 已在节点摘要显示的启停信息不再插入带时间戳的进展行。
  const rows = disp.displayItems.filter(item => item.rowKind !== "subagent_group" ||
    (!isCompact && node.state !== "completed" && node.shortResult !== item.text));
  const headHtml = isCompact && disp.summaryText && disp.summaryText !== node.shortResult
    ? `<div class="tr-proc-preview-head">
        <span class="tr-proc-summary-chip">${escapeHtml(disp.summaryText)}</span>
      </div>`
    : "";

  return `
    <div class="tr-node-proc-preview ${isCompact ? "is-compact" : "is-direct"}" data-node-process-preview="${escapeHtml(node.taskId)}">
      ${headHtml}
      <div class="tr-proc-preview-list">
        ${rows.map((item) => renderUnifiedDisplayEventLine(item, { showRelativeTime: node.isActive })).join("")}
      </div>
      ${notes.length ? `<div class="tr-proc-preview-note muted">${notes.map((n) => escapeHtml(n)).join(" · ")}</div>` : ""}
    </div>
  `;
}

function renderNodeDetail(node, ctx = {}) {
  const {
    agentMap = null,
    controllerMap = null,
    renderActivityItemFn = null,
    threadIsActive = false,
    activityState = null,
    topPresented = null,
  } = ctx;
  const en = isEn();
  const runtimeParts = [
    node.runtimeInfo.model ? (en ? `Model: ${node.runtimeInfo.model}` : `模型：${node.runtimeInfo.model}`) : "",
    !node.runtimeInfo.model && node.actualModel ? (en ? `Actual model: ${node.actualModel}` : `实际模型：${node.actualModel}`) : "",
    node.runtimeInfo.thinkingLevel ? (en ? `Thinking: ${node.runtimeInfo.thinkingLevel}` : `思考档：${node.runtimeInfo.thinkingLevel}`) : "",
    node.runtimeInfo.workspace ? (en ? `Workspace: ${node.runtimeInfo.workspace}` : `工作区：${node.runtimeInfo.workspace}`) : "",
    node.runtimeInfo.retryCount > 0 ? (en ? `Retries: ${node.runtimeInfo.retryCount}/${node.runtimeInfo.maxRetries}` : `重试：${node.runtimeInfo.retryCount}/${node.runtimeInfo.maxRetries}`) : "",
    node.queueWaitMs !== null && node.queueWaitMs !== undefined && node.runtimeInfo.claimedAt ? (en ? `Queue wait: ${formatDuration(node.queueWaitMs)}` : `排队等待：${formatDuration(node.queueWaitMs)}`) : "",
    node.execDurationMs !== null && node.execDurationMs !== undefined && node.runtimeInfo.claimedAt ? (en ? `Exec time: ${formatDuration(node.execDurationMs)}` : `实际执行：${formatDuration(node.execDurationMs)}`) : "",
    node.runtimeInfo.createdAt ? (en ? `Started: ${formatDateTime(node.runtimeInfo.createdAt)}` : `开始：${formatDateTime(node.runtimeInfo.createdAt)}`) : "",
    node.runtimeInfo.completedAt ? (en ? `Finished: ${formatDateTime(node.runtimeInfo.completedAt)}` : `结束：${formatDateTime(node.runtimeInfo.completedAt)}`) : "",
  ].filter(Boolean);
  const engChipsHtml = renderEngineeringChips(node);
  const deleteTaskBtnHtml = node.isTerminal && !threadIsActive
    ? `<button type="button" class="btn btn-ghost btn-sm" data-delete-task="${escapeHtml(node.taskId)}" data-stop-prop title="${escapeHtml(tr("删除此条任务记录", "Delete this task record"))}">${tr("删除此任务", "Delete task")}</button>`
    : "";

  const timelineHtml = renderNodeTimelineSection(node, { agentMap, controllerMap, renderActivityItemFn, activityState });

  const receiptBody = String(node.receiptBody ?? "").trim();
  const top = topPresented && typeof topPresented === "object" ? topPresented : null;
  // 按来源逐项去重：仅隐藏顶部已以相同来源/内容实际呈现的项，绝不生成重复折叠全文
  const promptAlreadyShown = Boolean(
    top &&
    top.reqTaskId &&
    top.reqTaskId === node.taskId &&
    top.reqText &&
    node.cleanInput === top.reqText
  );
  const replyAlreadyShown = Boolean(
    top &&
    receiptBody &&
    top.replyByTaskId?.get?.(node.taskId) === receiptBody
  );
  const visibleDeliverables = (Array.isArray(node.deliverables) ? node.deliverables : []).filter((d) => {
    if (!top) return true;
    const url = String(d?.url || d?.uri || "");
    if (!url) return true;
    return !top.linkKeys?.has?.(`${node.taskId}|${url}`);
  });
  const visibleAttachments = (Array.isArray(node.businessAttachments) ? node.businessAttachments : []).filter((att) => {
    if (!top) return true;
    const k = getAttachmentDedupKey(att);
    if (!k) return true;
    const ref = `${node.taskId}|${k}`;
    return !top.reqAttKeys?.has?.(ref) && !top.attKeys?.has?.(ref);
  });
  const isFailedNode = node.state === "failed" || node.state === "rejected";
  const showStructured = !isFailedNode && Boolean(node.structuredResult) && !(top?.structuredTaskIds?.has?.(node.taskId));
  const hasAnyNodeBodyText = Boolean(receiptBody);
  const hasAnyNodeFilesOrLinks = Boolean(node.deliverables.length || node.businessAttachments.length);
  // 非末步纯数据节点在正文区直接展开「返回数据」；其余未上浮数据统一收进底部 .tr-detail-subfolds 折叠为「原始数据」。
  const showStructuredOpen = showStructured && !hasAnyNodeBodyText && !hasAnyNodeFilesOrLinks;
  const showStructuredFolded = showStructured && !showStructuredOpen;
  const hasAnyNodeOutputs = Boolean(
    visibleDeliverables.length ||
    visibleAttachments.length ||
    showStructured ||
    node.deliverables.length ||
    node.businessAttachments.length ||
    node.structuredResult
  );

  const nodeEvidence = node.failureInfo ? (node.failureInfo.rawEvidence || node.failureInfo.error_text || "") : "";
  const showNodeEvidence = nodeEvidence && nodeEvidence !== node.failureInfo?.summary;

  const nodeReqKey = `node-req:${node.taskId}`;
  const nodeReqExpanded = resolveReplyExpanded(ctx, nodeReqKey);
  const shownNodeInput = !nodeReqExpanded && node.isInputLong ? node.inputPreviewText : node.cleanInput;
  const inputBlockHtml = !promptAlreadyShown && node.cleanInput
    ? `<div class="tr-detail-block">
        <div class="tr-detail-label-row">
          <span class="tr-detail-label">${tr("收到的任务", "Received Prompt")}</span>
          ${
            node.isInputLong
              ? `<button type="button" class="btn btn-ghost btn-sm tr-inline-toggle" data-toggle-full-reply="${escapeHtml(nodeReqKey)}" aria-expanded="${nodeReqExpanded ? "true" : "false"}" data-stop-prop>${nodeReqExpanded ? tr("收起", "Collapse") : tr("展开", "Expand")}</button>`
              : ""
          }
        </div>
        <div class="tr-detail-md md-content">${renderReadingBody(shownNodeInput, !nodeReqExpanded && node.isInputLong, 3)}</div>
      </div>`
    : "";

  const nodeReplyKey = `node-reply:${node.taskId}`;
  const nodeReplyExpanded = resolveReplyExpanded(ctx, nodeReplyKey);
  const shownNodeReply = !nodeReplyExpanded && node.isReceiptLong ? node.receiptPreviewText : receiptBody;
  const replyBlockHtml = !replyAlreadyShown && receiptBody
    ? `<div class="tr-detail-block">
        <div class="tr-detail-label-row">
          <span class="tr-detail-label">${tr("答复内容", "Reply")}</span>
          ${
            node.isReceiptLong
              ? `<button type="button" class="btn btn-ghost btn-sm tr-inline-toggle" data-toggle-full-reply="${escapeHtml(nodeReplyKey)}" aria-expanded="${nodeReplyExpanded ? "true" : "false"}" data-stop-prop>${nodeReplyExpanded ? tr("收起全文", "Collapse") : tr("展开全文", "Expand")}</button>`
              : ""
          }
        </div>
        <div class="tr-detail-md md-content">${renderReadingBody(shownNodeReply, !nodeReplyExpanded && node.isReceiptLong)}</div>
      </div>`
    : (!replyAlreadyShown && node.state === "completed" && !hasAnyNodeOutputs && node.receiptQuality === "empty"
        ? `<div class="tr-detail-block"><div class="tr-result-hint muted">${tr("未收到有效交付内容（空回执）。", "No deliverable received (empty receipt).")}</div></div>`
        : (!replyAlreadyShown && node.state === "completed" && (visibleDeliverables.length || visibleAttachments.length)
            ? `<div class="tr-detail-block"><div class="tr-result-hint muted">${tr("未附带正文，已返回交付附件。", "No body text; attachments returned.")}</div></div>`
            : ""));

  const nodeLinkKey = `links:node:${node.taskId}`;
  const nodeLinksExpanded = resolveLinksExpanded(ctx, nodeLinkKey);

  return `
    <div class="tr-node-detail" data-node-detail="${escapeHtml(node.taskId)}">
      ${
        node.failureInfo
          ? `<div class="tr-detail-block">
              <div class="tr-detail-label">${escapeHtml(node.failureInfo.isCapacityBlocked ? tr("阻塞原因", "Blocked Reason") : node.failureInfo.isAuthExpired ? tr("需处理认证", "Authentication Required") : tr("失败说明", "Failure Details"))}</div>
              <div class="tr-failure-box${node.failureInfo.isCapacityBlocked ? " is-warn" : ""}">
                <div class="tr-failure-summary">${escapeHtml(node.failureInfo.summary)}</div>
                ${node.failureInfo.suggestion ? `<div class="tr-failure-suggestion">${escapeHtml(node.failureInfo.suggestion)}</div>` : ""}
                ${showNodeEvidence ? renderRedactedEvidenceFold(nodeEvidence, { foldKey: `evidence:node:${node.taskId}` }) : ""}
              </div>
            </div>`
          : ""
      }
      ${timelineHtml}
      ${inputBlockHtml}
      ${replyBlockHtml}
      ${visibleDeliverables.length ? renderDeliverablesChips(visibleDeliverables, { scopeKey: nodeLinkKey, linksExpanded: nodeLinksExpanded }) : ""}
      ${visibleAttachments.length ? `<div class="tr-detail-block"><div class="tr-detail-label">${tr("业务附件", "Attachments")}</div>${renderAttachmentsBar(visibleAttachments)}</div>` : ""}
      ${showStructuredOpen ? renderStructuredResultBox(node.structuredResult, { open: true, label: tr("返回数据", "Returned Data"), foldKey: `structured:node:${node.taskId}` }) : ""}
      <div class="tr-detail-subfolds">
        ${showStructuredFolded ? renderStructuredResultBox(node.structuredResult, { open: false, label: tr("原始数据", "Raw Data"), foldKey: `structured:node:${node.taskId}` }) : ""}
        ${
          runtimeParts.length || engChipsHtml || deleteTaskBtnHtml
            ? `<details class="tr-subfold" data-fold-key="runtime:${escapeHtml(node.taskId)}">
                <summary>${tr("运行信息", "Runtime Info")}</summary>
                ${engChipsHtml ? `<div class="chip-row" style="margin-bottom:6px">${engChipsHtml}</div>` : ""}
                ${runtimeParts.length ? `<div class="tr-runtime-grid muted">${runtimeParts.map((p) => `<span>${escapeHtml(p)}</span>`).join("")}</div>` : ""}
                ${deleteTaskBtnHtml ? `<div class="row" style="justify-content:flex-end;margin-top:8px">${deleteTaskBtnHtml}</div>` : ""}
              </details>`
            : ""
        }
        ${
          node.internalHandoffs.length
            ? `<details class="tr-subfold" data-fold-key="handoffs:${escapeHtml(node.taskId)}">
                <summary>${en ? `Internal handoff files (${node.internalHandoffs.length})` : `内部交接材料（${node.internalHandoffs.length}）`}</summary>
                ${renderAttachmentsBar(node.internalHandoffs)}
              </details>`
            : ""
        }
      </div>
    </div>
  `;
}

function getTrustedTaskOrigin(task) {
  if (!task || typeof task !== "object") return null;
  if (task.origin_kind === "event") return { isEvent: true, label: tr("事件", "Event") };
  if (task.origin_kind === "cron") return { isEvent: false, label: tr("定时", "Scheduled") };
  if (task.source === "hub_event" || (Boolean(task.schedule_id) && task.from_node === "hub:event")) {
    return { isEvent: true, label: tr("事件", "Event") };
  }
  if (task.source === "hub_cron" || task.source === "edge_cron" || (Boolean(task.schedule_id) && task.from_node === "hub:cron")) {
    return { isEvent: false, label: tr("定时", "Scheduled") };
  }
  return null;
}

function renderProcessNodeRow(node, ctx, { depth = 0 } = {}) {
  const en = isEn();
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
    totalNodesInThread = 0,
    topPresented = null,
  } = ctx;
  const isExpanded = expandedNodeIds.has(node.taskId);
  const isSingleDirect = threadMode === "direct" && totalNodesInThread === 1;
  const activityState = typeof getNodeActivityStateFn === "function" ? getNodeActivityStateFn(node.taskId) : null;
  const isSearchHit = highlightTaskId && highlightTaskId === node.taskId;
  const activeT3Html = node.isActive && typeof renderTaskT3PulseFn === "function"
    ? renderTaskT3PulseFn(node.task, agentMap, { pageHostname, localDeviceId })
    : "";
  const terminalT3Html = node.isTerminal ? renderTerminalT3Link(node, { pageHostname, localDeviceId, agentMap }) : "";

  // 展开完整时间线时不再同步渲染预览，避免预览与完整时间线重复出现
  const inlineActivitiesHtml = !isExpanded && node.timeline.length > 0
    ? renderInlineProcessPreview(node, { isSingleDirect, activityState })
    : "";

  const triggerHint = node.triggerActivity
    ? `<div class="tr-trigger-hint muted">${
        en
          ? `↳ Triggered by finding: ${escapeHtml(String(node.triggerActivity.body || "").slice(0, 90))}`
          : `↳ 由线索触发：${escapeHtml(String(node.triggerActivity.body || "").slice(0, 90))}`
      }</div>`
    : "";

  const followUpsHtml = node.followUps?.length
    ? `<div class="tr-followups">
        ${node.followUps.map((child) => renderProcessNodeRow(child, ctx, { depth: depth + 1 })).join("")}
      </div>`
    : "";

  // Depth 1 降噪：节点行仅保留异常警示（如 schema 校验失败），正常态工程芯片与删除按钮收纳在 Depth 2 / Depth 3
  const schemaFailChipHtml = node.schemaValidation?.status === "failed"
    ? `<span class="chip chip-schema is-fail" title="${escapeHtml(redactSensitiveDisplayText((node.schemaValidation.errors || []).join("; ")))}">${tr("结果格式不符合要求", "Output format mismatch")}</span>`
    : "";
  const pillTone = node.failureInfo?.isCapacityBlocked ? "pill-warning" : stateTone(node.state);
  const pillText = (node.state === "failed" || node.state === "rejected") && node.resolvedAt
    ? tr("失败 · 已处理", "Failed · Resolved")
    : node.failureInfo?.isCapacityBlocked || node.failureInfo?.isAuthExpired
      ? node.failureInfo.label
      : stateLabel(node.state);
  const skipSubtaskBtnHtml = node.isActive && node.isCoordinatorSubtask
    ? `<button type="button" class="btn btn-ghost btn-sm" data-cancel-task="${escapeHtml(node.taskId)}" data-cancel-task-state="${escapeHtml(node.state || "")}" data-cancel-task-kind="subtask" data-stop-prop>${tr("跳过此节点", "Skip node")}</button>`
    : !node.isTerminal && !node.isCoordinatorSubtask
      ? `<button type="button" class="btn btn-ghost btn-sm tr-node-cancel-btn" data-cancel-task="${escapeHtml(node.taskId)}" data-cancel-task-state="${escapeHtml(node.state || "")}"${node.task?.run_id ? ` data-cancel-task-wf="1"` : ""} data-stop-prop title="${escapeHtml(tr("取消此任务", "Cancel this task"))}">${tr("取消", "Cancel")}</button>`
      : "";

  const nodeTimingLabel = formatNodeTimingLabel(node);
  const omitNodeTitle =
    threadMode === "direct" &&
    String(node.title || "").trim() === String(threadTitle || "").trim();
  const rowSummaryText =
    isSingleDirect && node.state === "completed" && node.processSummary?.summaryText
      ? node.processSummary.summaryText
      : node.shortResult;
  const showNodeTitle = Boolean(
    node.title &&
      !omitNodeTitle &&
      node.title !== rowSummaryText &&
      node.title !== node.taskId
  );
  const origin = getTrustedTaskOrigin(node.task);
  const originChipHtml = origin
    ? `<span class="tl-origin-chip${origin.isEvent ? " is-event" : ""}">${escapeHtml(origin.label)}</span>`
    : "";
  const timelineCount = node.timeline.length;
  const isUncertainTotal = Boolean(activityState?.hasMore || activityState?.partial || activityState?.prefetchTruncated);
  const countTag = timelineCount > 0 ? (isUncertainTotal ? `${timelineCount}+` : String(timelineCount)) : "";
  const procBtnLabel = isExpanded
    ? (countTag ? (en ? `Hide timeline (${countTag})` : `收起完整时间线 (${countTag})`) : tr("收起完整时间线", "Hide timeline"))
    : (countTag ? (en ? `Full timeline (${countTag})` : `查看完整时间线 (${countTag})`) : tr("查看完整时间线", "Full timeline"));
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
        <span class="tr-node-summary truncate">${escapeHtml(rowSummaryText)}</span>
        ${terminalT3Html}
        <button type="button" class="btn btn-ghost btn-sm tr-view-proc-btn" data-open-process="${escapeHtml(node.taskId)}" aria-expanded="${isExpanded ? "true" : "false"}" data-stop-prop>${escapeHtml(procBtnLabel)}</button>
        ${skipSubtaskBtnHtml}
        ${nodeTimingLabel ? `<span class="tr-node-dur muted">${escapeHtml(nodeTimingLabel)}</span>` : ""}
      </div>
      ${inlineActivitiesHtml}
      ${activeT3Html ? `<div class="tr-node-t3">${activeT3Html}</div>` : ""}
      ${isExpanded ? renderNodeDetail(node, { ...ctx, agentMap, controllerMap, renderActivityItemFn, threadIsActive, activityState, topPresented }) : ""}
      ${followUpsHtml}
    </div>
  `;
}

function renderProcessSkeleton(vm, ctx) {
  const en = isEn();
  const { chains, hiddenProactiveCount } = vm.processModel;
  const { expandedChainIds, pagination } = ctx;
  if (!chains.length) return "";
  const nodeCtx = {
    ...ctx,
    threadIsActive: vm.header.isActive,
    threadTitle: vm.header.title,
    threadMode: vm.header.threadMode,
    totalNodesInThread: Array.isArray(vm.rawTasks) ? vm.rawTasks.length : 0,
    topPresented: vm.topPresented || null,
  };

  const loadOlderBtn = pagination?.has_more
    ? `<button type="button" class="btn btn-ghost btn-sm" data-load-older-tasks>${
        en
          ? `Load earlier tasks (${pagination.returned_tasks}/${pagination.total_tasks} shown)`
          : `加载更早记录（已显示 ${pagination.returned_tasks}/${pagination.total_tasks}）`
      }</button>`
    : "";

  const chainsHtml = chains
    .map((chain) => {
      const isCollapsed = chain.collapsedByDefault && !expandedChainIds.has(chain.rootTaskId);
      if (isCollapsed) {
        const chainStatusText =
          chain.status === "completed"
            ? tr("已完成", "Completed")
            : chain.status === "stopped"
              ? tr("已停止", "Stopped")
              : chain.status;
        return `
          <div class="tr-chain is-collapsed" data-chain-id="${escapeHtml(chain.rootTaskId)}">
            <button type="button" class="tr-chain-summary-btn" data-toggle-chain="${escapeHtml(chain.rootTaskId)}">
              <span>▸</span>
              <strong>${en ? `Earlier delegation · ${escapeHtml(chain.agentName)}` : `历史委托 · ${escapeHtml(chain.agentName)}`}</strong>
              <span class="muted">${en ? `${chain.subtaskCount} tasks · ${escapeHtml(chainStatusText)}` : `${chain.subtaskCount} 项执行 · ${escapeHtml(chainStatusText)}`}</span>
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
            ? `<span class="wf-step-node is-skipped" title="${escapeHtml(st.skipReason || tr("已跳过", "Skipped"))}"><span>–</span></span>`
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
                    ${chain.isActive ? `<span class="pill pill-primary">${tr("进行中", "Active")}</span>` : ""}
                  </button>
                  ${
                    chain.isActive && !chain.rootTaskId.startsWith("extra:") && !chain.rootTaskId.startsWith("wf:")
                      ? `<button type="button" class="btn btn-danger btn-sm" data-coord-stop="${chainRootEsc}" data-coord-root="${chainRootEsc}">${tr("停止此协作", "Stop collaboration")}</button>`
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
        <span class="tr-section-title">${tr("协作过程", "Collaboration Timeline")}</span>
        <div class="row" style="gap:8px">
          ${loadOlderBtn}
          ${hiddenProactiveCount > 0 ? `<span class="muted" style="font-size:12px">${en ? `${hiddenProactiveCount} no-op routine check(s) collapsed` : `已折叠 ${hiddenProactiveCount} 次无动作例行检查`}</span>` : ""}
        </div>
      </div>
      ${chainsHtml}
    </section>
  `;
}

// Depth 3：原始执行日志模式（默认关闭，仅通过右上角「···」开启；绝不重复挂载 auth/input 交互表单）
function renderRawExecutionLog(vm, ctx) {
  const en = isEn();
  const { agentMap = null, controllerMap = null, highlightTaskId = "", pagination = null, renderTaskT3PulseFn = null, pageHostname = "", localDeviceId = "" } = ctx;
  const tasks = vm.rawTasks || [];
  const loadOlderBtn = pagination?.has_more
    ? `<button type="button" class="btn btn-ghost btn-sm" data-load-older-tasks>${
        en
          ? `Load earlier tasks (${pagination.returned_tasks}/${pagination.total_tasks} shown)`
          : `加载更早记录（已显示 ${pagination.returned_tasks}/${pagination.total_tasks}）`
      }</button>`
    : "";

  return `
    <section class="tr-section tr-raw-log" data-raw-log-view>
      <div class="tr-raw-banner">
        <div>
          <strong>${tr("原始执行日志（排障视图）", "Raw Execution Log (Troubleshooting)")}</strong>
          <span class="muted" style="font-size:12px;margin-left:8px">${
            en
              ? `${tasks.length} underlying task(s) · includes no-op wakeups, internal handoffs & full message stream`
              : `共 ${tasks.length} 条底层任务 · 含零动作唤醒、内部交接材料与完整消息流`
          }</span>
          <div class="tr-raw-redact-note muted">${tr("已自动对常见令牌、密钥、口令与带凭据链接做脱敏显示。", "Common tokens, keys, passwords, and credentialed URLs are automatically redacted.")}</div>
        </div>
        <div class="row" style="gap:8px">
          ${loadOlderBtn}
          <button type="button" class="btn btn-secondary btn-sm" data-toggle-raw-log>${tr("返回协作概览", "Back to Overview")}</button>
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
              ? `<span class="chip chip-schema is-pass">${tr("✓ schema已校验", "✓ Schema verified")}</span>`
              : (schemaVal?.status === "failed" ? `<span class="chip chip-schema is-fail" title="${escapeHtml(safeSchemaErrors.join("; "))}">${tr("结果格式不符合要求", "Output format mismatch")}</span>` : "");
            const isTerminal = ["completed", "failed", "canceled", "rejected"].includes(t.state);
            const delBtn = isTerminal && !vm.header.isActive
              ? `<button type="button" class="btn btn-ghost btn-sm" data-delete-task="${escapeHtml(t.id)}" title="${escapeHtml(tr("删除此条任务记录", "Delete this task record"))}">${tr("删除", "Delete")}</button>`
              : "";
            const safeInput = redactSensitiveDisplayText(t.input_text || "");
            const safeReceiptText = t.receipt ? redactSensitiveDisplayText(t.receipt.text || t.receipt.summary || "") : "";
            const hasRawReceiptData = Boolean(
              t.receipt &&
              Object.prototype.hasOwnProperty.call(t.receipt, "data") &&
              t.receipt.data !== undefined
            );
            const safeReceiptData = hasRawReceiptData
              ? formatStructuredJsonPreview(t.receipt.data, { redact: true, maxChars: Infinity })
              : "";
            const hasRawTransfer = Boolean(t.receipt && hasMeaningfulTransfer(t.receipt.transfer));
            const safeReceiptTransfer = hasRawTransfer
              ? formatStructuredJsonPreview(t.receipt.transfer, { redact: true, maxChars: Infinity })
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
                  ${t.retry_count > 0 ? `<span class="chip chip-retry">${en ? `Retry ×${t.retry_count}` : `重试×${t.retry_count}`}</span>` : ""}
                  <span class="muted" style="margin-left:auto;font-size:11px">${escapeHtml(formatDateTime(t.created_at))}</span>
                  ${delBtn}
                </div>
                ${
                  isActionPinned
                    ? `<div class="tr-raw-pointer">${
                        en
                          ? `This task is currently "${escapeHtml(stateLabel(t.state))}". Complete the action in the "Needs Your Action" card at the top.`
                          : `此任务当前处于「${escapeHtml(stateLabel(t.state))}」，请在页面顶部「待你处理」卡片中完成操作。`
                      }</div>`
                    : ""
                }
                ${t3Html}
                ${safeWorkspace ? `<div class="muted" style="font-size:11.5px;word-break:break-all">${en ? `Workspace: ${escapeHtml(safeWorkspace)}` : `工作区：${escapeHtml(safeWorkspace)}`}</div>` : ""}
                <details class="tr-subfold">
                  <summary>${en ? `Raw prompt (redacted · ${safeInput.length} chars)` : `原始指令原文（已脱敏 · ${safeInput.length} 字）`}</summary>
                  <pre class="code-box tr-raw-pre">${escapeHtml(safeInput)}</pre>
                </details>
                ${
                  t.receipt
                    ? `<details class="tr-subfold">
                        <summary>${en ? `Raw receipt (redacted · ${safeReceiptText.length} chars)` : `回执原文（已脱敏 · ${safeReceiptText.length} 字）`}</summary>
                        <pre class="code-box tr-raw-pre">${escapeHtml(safeReceiptText)}</pre>
                      </details>`
                    : ""
                }
                ${
                  hasRawReceiptData && safeReceiptData
                    ? `<details class="tr-subfold">
                        <summary>${tr("原始返回数据（已脱敏）", "Raw receipt data (redacted)")}</summary>
                        <pre class="code-box tr-raw-pre">${escapeHtml(safeReceiptData)}</pre>
                      </details>`
                    : ""
                }
                ${
                  hasRawTransfer && safeReceiptTransfer
                    ? `<details class="tr-subfold">
                        <summary>${tr("交接摘要数据（已脱敏）", "Transfer data (redacted)")}</summary>
                        <pre class="code-box tr-raw-pre">${escapeHtml(safeReceiptTransfer)}</pre>
                      </details>`
                    : ""
                }
                ${
                  rawFailInfo || safeErrorText
                    ? `<div class="${rawFailInfo?.isCapacityBlocked ? "tr-failure-box is-warn" : "tr-raw-err"}">
                        <div class="${rawFailInfo?.isCapacityBlocked ? "tr-failure-summary" : ""}">${rawFailInfo?.isCapacityBlocked || rawFailInfo?.isAuthExpired ? `<span class="pill ${rawFailInfo.isCapacityBlocked ? "pill-warning" : "pill-danger"}" style="margin-right:6px">${escapeHtml(rawFailInfo.label)}</span>` : ""}${escapeHtml(rawFailInfo ? rawFailInfo.summary : (en ? `Error: ${safeErrorText}` : `错误：${safeErrorText}`))}</div>
                        ${rawFailInfo?.suggestion ? `<div class="tr-failure-suggestion">${escapeHtml(rawFailInfo.suggestion)}</div>` : ""}
                        ${showRawEvidence ? renderRedactedEvidenceFold(rawEvidence, { label: tr("查看脱敏报错原文", "View redacted raw error") }) : ""}
                      </div>`
                    : ""
                }
                ${
                  safeSchemaErrors.length
                    ? `<details class="tr-subfold">
                        <summary>${en ? `Schema validation issues (${safeSchemaErrors.length})` : `格式校验问题（${safeSchemaErrors.length}）`}</summary>
                        <pre class="code-box tr-raw-pre">${escapeHtml(safeSchemaErrors.join("\n"))}</pre>
                      </details>`
                    : ""
                }
                ${allAtts.length ? renderAttachmentsBar(allAtts) : ""}
                ${
                  Array.isArray(t.messages) && t.messages.length
                    ? `<details class="tr-subfold">
                        <summary>${en ? `Underlying message stream (redacted · ${t.messages.length})` : `底层消息流（已脱敏 · ${t.messages.length}）`}</summary>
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
    continueOpen = false,
    continueDraft = "",
    steerDraft = "",
    replyFilesMap = null,
    relaySourceTaskId = "",
    relayDraft = null,
    agents = [],
    agentMap = null,
    controllerMap = null,
  } = ctx;

  return `
    <div class="tr-detail-shell" data-thread-detail="${escapeHtml(vm.header.contextId)}">
      ${renderHeader(vm, { rawLogMode, menuOpen })}
      ${renderActionZone(vm, { agentMap, controllerMap, replyFilesMap })}
      ${renderContinueForm(vm, { continueOpen, continueDraft })}
      ${renderRelayInlineBox(vm, { relaySourceTaskId, relayDraft, agents, agentMap, controllerMap })}
      ${
        rawLogMode
          ? renderRawExecutionLog(vm, ctx)
          : `
              ${renderRequirement(vm, { expanded: reqExpanded })}
              ${renderLiveProgressBar(vm, { steerDraft })}
              ${renderResultSection(vm, ctx)}
              ${renderProcessSkeleton(vm, ctx)}
            `
      }
    </div>
  `;
}
