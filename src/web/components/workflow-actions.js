import { api } from "../api.js";
import { isEn, localizeHubSystemText, tr, translateErrorMessage } from "../i18n.js";
import { uiIcon } from "../icons.js";
import { registerUiModule, store } from "../state.js";
import {
  explainFailureVM,
  getReliableWorkflowStepTotal,
  getWorkflowDisplayName,
  isParallelOrDagWorkflow,
  projectReceiptReading,
  redactSensitiveDisplayText,
  resolveTaskFailureInfo,
} from "../thread-view-model.js";
import { actorDisplayName, copyText, escapeHtml, renderAttachmentsBar, showToast } from "../utils.js";

// 草稿按「runId::stepIndex::reviewRef」严格隔离，防止跨步骤或跨交付版本串用。
const wfConfirmDrafts = new Map();
const wfReviseDrafts = new Map();
// 409 冲突后按「runId::stepIndex」保留待复制意见，但不自动填入新版草稿。
const wfConflictDrafts = new Map();
// 跨重渲染防重复提交锁：key 为 `${runId}::${stepIndex}` 或 `run:${runId}`。
const wfInFlightKeys = new Set();

const DEFAULT_MAX_REVISE_ROUNDS = 5;

function escSelectorVal(val) {
  const s = String(val ?? "");
  return typeof globalThis.CSS?.escape === "function" ? globalThis.CSS.escape(s) : s.replace(/["\\]/g, "\\$&");
}

function makeStepDraftKey(runId, stepIndex, reviewRef = "") {
  return `${String(runId || "")}::${Number(stepIndex)}::${String(reviewRef || "missing").trim() || "missing"}`;
}

function makeStepConflictKey(runId, stepIndex) {
  return `${String(runId || "")}::${Number(stepIndex)}`;
}

function makeStepLockKey(runId, stepIndex, reviewRef = "") {
  return `step:${String(runId || "")}::${Number(stepIndex)}::${String(reviewRef || "missing").trim() || "missing"}`;
}

function isStepBusy(runId, stepIndex, reviewRef = "") {
  const id = String(runId || "");
  if (wfInFlightKeys.has(`run:${id}`)) return true;
  if (reviewRef) return wfInFlightKeys.has(makeStepLockKey(id, stepIndex, reviewRef));
  const prefix = `step:${id}::${Number(stepIndex)}::`;
  for (const k of wfInFlightKeys) {
    if (k.startsWith(prefix)) return true;
  }
  return false;
}

export function isWorkflowActionBusy(runId, stepIndex = null, reviewRef = "") {
  const id = String(runId || "");
  if (!id) return false;
  if (wfInFlightKeys.has(`run:${id}`)) return true;
  if (stepIndex !== null && stepIndex !== undefined && stepIndex !== "") {
    return isStepBusy(id, Number(stepIndex), reviewRef);
  }
  const prefix = `step:${id}::`;
  for (const k of wfInFlightKeys) {
    if (k.startsWith(prefix)) return true;
  }
  return false;
}

export function clearWorkflowActionDrafts(runId, { stepIndex = null, reviewRef = null, includeConflicts = true } = {}) {
  const id = String(runId || "");
  if (!id) return;
  if (stepIndex !== null && stepIndex !== undefined) {
    const idx = Number(stepIndex);
    if (reviewRef !== null && reviewRef !== undefined) {
      const exactKey = makeStepDraftKey(id, idx, reviewRef);
      wfConfirmDrafts.delete(exactKey);
      wfReviseDrafts.delete(exactKey);
    } else {
      const prefix = `${id}::${idx}::`;
      for (const k of [...wfConfirmDrafts.keys()]) if (k.startsWith(prefix)) wfConfirmDrafts.delete(k);
      for (const k of [...wfReviseDrafts.keys()]) if (k.startsWith(prefix)) wfReviseDrafts.delete(k);
    }
    if (includeConflicts) wfConflictDrafts.delete(makeStepConflictKey(id, idx));
    return;
  }
  const runPrefix = `${id}::`;
  for (const k of [...wfConfirmDrafts.keys()]) if (k.startsWith(runPrefix)) wfConfirmDrafts.delete(k);
  for (const k of [...wfReviseDrafts.keys()]) if (k.startsWith(runPrefix)) wfReviseDrafts.delete(k);
  if (includeConflicts) {
    for (const k of [...wfConflictDrafts.keys()]) if (k.startsWith(runPrefix)) wfConflictDrafts.delete(k);
  }
}

export function getWorkflowDraftSnapshot(runId, stepIndex = null, reviewRef = "") {
  const id = String(runId || "");
  if (stepIndex !== null && stepIndex !== undefined) {
    const key = makeStepDraftKey(id, stepIndex, reviewRef);
    return {
      confirmNote: wfConfirmDrafts.get(key) ?? "",
      reviseNote: wfReviseDrafts.get(key) ?? "",
      conflict: wfConflictDrafts.get(makeStepConflictKey(id, stepIndex)) || null,
    };
  }
  const confirmPrefix = `${id}::`;
  let confirmNote = "";
  let reviseNote = "";
  for (const [k, v] of wfConfirmDrafts.entries()) {
    if (k.startsWith(confirmPrefix)) {
      confirmNote = v;
      break;
    }
  }
  for (const [k, v] of wfReviseDrafts.entries()) {
    if (k.startsWith(confirmPrefix)) {
      reviseNote = v;
      break;
    }
  }
  let conflict = null;
  for (const [k, v] of wfConflictDrafts.entries()) {
    if (k.startsWith(confirmPrefix)) {
      conflict = v;
      break;
    }
  }
  return { confirmNote, reviseNote, conflict };
}

function isConflictError(err) {
  const status = Number(err?.status || 0);
  const code = String(err?.code || "").toLowerCase();
  if (status === 409) return true;
  return /^(review_ref_mismatch|invalid_step_state|delivery_incomplete|downstream_already_started)$/.test(code);
}

function collectWaitingConfirmSteps(run) {
  const steps = Array.isArray(run?.steps) ? run.steps : [];
  const stepStates = Array.isArray(run?.step_states) ? run.step_states : [];
  const waiting = [];
  for (let i = 0; i < stepStates.length; i += 1) {
    const ss = stepStates[i];
    if (ss && ss.status === "waiting_confirm") {
      const idx = Number.isInteger(ss.index) && ss.index >= 0 ? ss.index : i;
      waiting.push({
        stepIndex: idx,
        step: steps[idx] || {},
        stepState: ss,
      });
    }
  }
  waiting.sort((a, b) => a.stepIndex - b.stepIndex);
  if (!waiting.length && run?.status === "waiting_confirm") {
    const curIdx = Number(run?.current_step_index ?? 0);
    if (Number.isInteger(curIdx) && curIdx >= 0) {
      waiting.push({
        stepIndex: curIdx,
        step: steps[curIdx] || {},
        stepState: stepStates[curIdx] || {},
      });
    }
  }
  return waiting;
}

function resolveStepTasks(run, stepState, stepIndex, extraTasks = []) {
  const pool = [];
  const seen = new Set();
  for (const src of [extraTasks, run?.step_tasks]) {
    if (!Array.isArray(src)) continue;
    for (const t of src) {
      if (t?.id && !seen.has(t.id)) {
        seen.add(t.id);
        pool.push(t);
      }
    }
  }
  const ids = Array.isArray(stepState?.task_ids) ? new Set(stepState.task_ids.filter(Boolean)) : null;
  if (ids && ids.size > 0) {
    return pool.filter((t) => ids.has(t.id));
  }
  return pool.filter((t) => Number(t.step_index) === Number(stepIndex));
}

function resolveStepExecutorLabel(step, stepTasks, agentMap, controllerMap) {
  const ids = [];
  for (const t of stepTasks || []) {
    if (t?.to_agent_id && !ids.includes(t.to_agent_id)) ids.push(t.to_agent_id);
  }
  if (!ids.length && Array.isArray(step?.agents)) {
    for (const id of step.agents) {
      if (id && !ids.includes(id)) ids.push(id);
    }
  }
  if (!ids.length) return tr("未指定", "Unspecified");
  return ids.map((id) => actorDisplayName(id, agentMap, controllerMap)).join(isEn() ? ", " : "、");
}

function resolveNextStepAction(run, stepIndex) {
  const steps = Array.isArray(run?.steps) ? run.steps : [];
  const isDag = isParallelOrDagWorkflow(run);
  if (isDag) {
    return {
      actionKind: "confirm_step",
      buttonLabel: tr("确认此步", "Confirm This Step"),
      description: tr(
        "确认后将推进满足依赖的后续步骤（全部必需分支完成时结案）",
        "Advances dependent steps that are ready (completes once all required branches finish)"
      ),
    };
  }
  if (stepIndex >= Math.max(steps.length - 1, 0)) {
    return {
      actionKind: "confirm_complete",
      buttonLabel: tr("确认完成", "Confirm Complete"),
      description: tr("确认后将结束本次协作", "Completes this workflow upon confirmation"),
    };
  }
  const nextStep = steps[stepIndex + 1];
  const nextName = nextStep?.name ? localizeHubSystemText(nextStep.name) : "";
  return {
    actionKind: "confirm_continue",
    buttonLabel: tr("确认继续", "Confirm & Continue"),
    description: isEn()
      ? `Next after approval: Step ${stepIndex + 2}${nextName ? ` (${nextName})` : ""}`
      : `确认后进入：第 ${stepIndex + 2} 步${nextName ? `「${nextName}」` : ""}`,
  };
}

function buildDisabledAttrs({ disconnected = false, busy = false, missingRef = false } = {}) {
  if (!disconnected && !busy && !missingRef) return "";
  if (missingRef) return "disabled";
  if (busy) return 'disabled data-busy-disabled="1"';
  return 'disabled data-offline-disabled="1"';
}

export function syncActionButtonDisabled(btn, { disconnected = false, busy = false, missingRef = false } = {}) {
  if (!btn) return;
  const getAttr = (k) => (typeof btn.getAttribute === "function" ? btn.getAttribute(k) : null);
  const setAttr = (k, v) => btn.setAttribute?.(k, v);
  const removeAttr = (k) => btn.removeAttribute?.(k);

  if (disconnected) {
    if (!btn.disabled) {
      btn.disabled = true;
      setAttr("data-offline-disabled", "1");
    } else if (busy && getAttr("data-offline-disabled") !== "1") {
      setAttr("data-busy-disabled", "1");
    }
    if (getAttr("data-orig-title") === null) {
      setAttr("data-orig-title", getAttr("title") || "");
      setAttr("title", tr("连接已中断，恢复并核对最新状态后再操作", "Disconnected. Reconnect and verify state before taking action."));
    }
    return;
  }

  if (getAttr("data-orig-title") !== null) {
    const orig = getAttr("data-orig-title");
    if (orig) setAttr("title", orig);
    else removeAttr("title");
    removeAttr("data-orig-title");
  }

  const offlineOwned = getAttr("data-offline-disabled") === "1";
  const busyOwned = getAttr("data-busy-disabled") === "1";
  if (offlineOwned) removeAttr("data-offline-disabled");

  if (missingRef) {
    if (busyOwned) removeAttr("data-busy-disabled");
    btn.disabled = true;
  } else if (busy) {
    setAttr("data-busy-disabled", "1");
    btn.disabled = true;
  } else if (offlineOwned || busyOwned) {
    // 仅解除因断线或本组件 busy 锁定而禁用的按钮，避免重连后误放开原本已被禁用的按钮。
    if (busyOwned) removeAttr("data-busy-disabled");
    btn.disabled = false;
  }
}

export function updateWorkflowActionDisabledState(container, { prefix = "wf", pollConnected = true } = {}) {
  if (!container || typeof container.querySelectorAll !== "function") return;
  const disconnected = !pollConnected;
  const attrs = ["confirm", "revise", "retry", "skip", "cancel"].map((action) => `data-${prefix}-${action}`);
  container.querySelectorAll(attrs.map((attr) => `[${attr}]`).join(", ")).forEach((btn) => {
    const attr = attrs.find((key) => btn.getAttribute(key));
    if (!attr) return;
    const wfRunId = btn.getAttribute(attr);
    const rawStepIdx = btn.getAttribute("data-wf-step-index");
    const wfStepIdx = rawStepIdx ? Number(rawStepIdx) : null;
    const wfReviewRef = btn.getAttribute("data-wf-review-ref") || "";
    const missingRef = (attr === attrs[0] || attr === attrs[1]) && !wfReviewRef.trim();
    const busy = Boolean(wfRunId && isWorkflowActionBusy(wfRunId, wfStepIdx, wfReviewRef));
    syncActionButtonDisabled(btn, { disconnected, busy, missingRef });
  });
}

function resolveCannotReviseReason(stepState) {
  const rawServerReason = String(stepState?.revise_block_reason || "").trim();
  const blockCode = String(stepState?.revise_block_code || "").trim();
  if (rawServerReason) {
    if (!isEn()) return rawServerReason;
    const localized = localizeHubSystemText(rawServerReason);
    // 后端新增的能力变化原因若暂未被前端逐句翻译，避免在英文界面泄漏中文，回退到错误码或通用英文提示。
    if (localized && !/[\u4e00-\u9fff]/.test(localized)) return localized;
  }
  if (isEn() && blockCode) {
    const mapped = translateErrorMessage("", blockCode);
    if (mapped && mapped !== "Request failed.") return mapped;
  }
  if (blockCode) {
    return isEn()
      ? `One-click revision is unavailable for this step (${blockCode}). You can still confirm or stop and re-dispatch.`
      : `当前步骤暂不支持一键修改（${blockCode}），你仍可确认继续或终止后重新派单。`;
  }
  return tr(
    "当前步骤不支持一键修改，你仍可确认继续或终止后重新派单。",
    "One-click revision is unavailable for this step. You can still confirm or stop and re-dispatch."
  );
}

// 统一待确认步骤任务的正面可读正文提取（完整任务优先走 projectReceiptReading，轻量快照回退 display_summary）。
export function resolveStepTaskDelivery(task) {
  if (!task) return { displayText: "", rawText: "", hasRawDelivery: false, sourceTruncated: false, displaySummaryTruncated: false };
  const rawReceiptText = String(task.receipt?.text || "").trim();
  const sourceTruncated = Boolean(task.receipt?.text_truncated);
  if (task.state !== "failed" && task.state !== "rejected") {
    const receiptData = task.receipt?.data;
    if (receiptData !== undefined && receiptData !== null) {
      const reading = projectReceiptReading(task);
      // 裸 JSON 回声或无 receipt.text 但存在可读 notify/summary 时，正面呈现人话并保留原始交付核对入口。
      if (
        (reading?.isJsonEcho || !rawReceiptText) &&
        (reading?.bodySource === "notify" || reading?.bodySource === "summary") &&
        reading.body &&
        reading.body !== rawReceiptText
      ) {
        return {
          displayText: reading.body,
          rawText: rawReceiptText,
          hasRawDelivery: Boolean(reading.isJsonEcho || reading.structuredResult?.hasData),
          sourceTruncated,
          displaySummaryTruncated: false,
        };
      }
    }
    const displaySummary = String(task.receipt?.display_summary || "").trim();
    if (displaySummary) {
      return {
        displayText: displaySummary,
        rawText: rawReceiptText,
        hasRawDelivery: Boolean((rawReceiptText && rawReceiptText !== displaySummary) || task.receipt?.has_raw_data),
        sourceTruncated,
        displaySummaryTruncated: Boolean(task.receipt?.display_summary_truncated),
      };
    }
  }
  return {
    displayText: String(task.receipt?.text || task.receipt?.summary || "").trim(),
    rawText: "",
    hasRawDelivery: false,
    sourceTruncated,
    displaySummaryTruncated: false,
  };
}

function buildDeliveryPreviewInfo(stepState, stepTasks, { previewLimit = 1200, agentMap = null, controllerMap = null } = {}) {
  const en = isEn();
  const list = Array.isArray(stepTasks) ? stepTasks : [];
  const parts = [];
  const rawParts = [];
  let hasRawDelivery = false;
  let hasRawTruncated = false;
  let hasPlainTruncated = false;
  let hasSummaryTruncated = false;
  for (const t of list) {
    if (!t) continue;
    const label = actorDisplayName(t.to_agent_id, agentMap, controllerMap);
    const delivery = resolveStepTaskDelivery(t);
    if (delivery.displayText) {
      parts.push(list.length > 1 ? (en ? `**${label}**:\n${delivery.displayText}` : `**${label}**：\n${delivery.displayText}`) : delivery.displayText);
    }
    if (delivery.displaySummaryTruncated) hasSummaryTruncated = true;
    if (delivery.hasRawDelivery) {
      hasRawDelivery = true;
      if (delivery.sourceTruncated) hasRawTruncated = true;
      if (delivery.rawText) {
        rawParts.push(list.length > 1 ? (en ? `**${label}**:\n${delivery.rawText}` : `**${label}**：\n${delivery.rawText}`) : delivery.rawText);
      }
    } else if (delivery.sourceTruncated) {
      hasPlainTruncated = true;
    }
  }
  const fullText = parts.join("\n\n") || String(stepState?.summary || "").trim();
  if (!fullText) {
    return {
      fullText: "",
      previewText: "",
      isTruncated: false,
      sourceTruncated: false,
      hasRawDelivery: false,
      rawText: "",
      rawTruncated: false,
    };
  }
  // 展示 display_summary 时依据 display_summary_truncated（而非 raw text_truncated）判断人话预览是否截断。
  const isTruncated = hasPlainTruncated || hasSummaryTruncated || fullText.length > previewLimit;
  return {
    fullText,
    previewText: isTruncated ? `${fullText.slice(0, previewLimit)}...` : fullText,
    isTruncated,
    sourceTruncated: hasPlainTruncated || hasSummaryTruncated,
    hasRawDelivery,
    rawText: rawParts.join("\n\n"),
    rawTruncated: hasRawTruncated,
  };
}

function resolveWorkflowActionErrorInfo(run) {
  const wfName = getWorkflowDisplayName(run, { fallback: "" });
  if (run?.failure && typeof run.failure === "object" && run.failure.error_class) {
    return resolveTaskFailureInfo(
      { state: "failed", failure: run.failure, error_message: run.error_message },
      { agentName: wfName }
    );
  }
  const curIdx = Number(run?.current_step_index ?? 0);
  const curTaskIds = Array.isArray(run?.step_states?.[curIdx]?.task_ids)
    ? new Set(run.step_states[curIdx].task_ids)
    : null;
  const stepTasks = Array.isArray(run?.step_tasks) ? run.step_tasks : [];
  const failedStepTasks = stepTasks.filter(
    (t) =>
      t &&
      (t.state === "failed" || t.state === "rejected") &&
      (!curTaskIds || curTaskIds.size === 0 || curTaskIds.has(t.id))
  );
  if (failedStepTasks.length > 0) {
    const infos = failedStepTasks.map((t) => resolveTaskFailureInfo(t)).filter(Boolean);
    if (infos.length === failedStepTasks.length && infos.every((info) => info.canDirectRetry === false)) {
      return infos[0];
    }
  }
  return explainFailureVM(run?.error_message, { agentName: wfName });
}

function renderWaitingStepCard(
  run,
  entry,
  {
    prefix = "wf",
    pollConnected = true,
    tasks = [],
    agentMap = null,
    controllerMap = null,
    showDeliveryPreview = false,
    previewLimit = 1200,
    detailJumpAttr = "",
    detailJumpVal = "",
    multiWaiting = false,
  } = {}
) {
  const en = isEn();
  const id = String(run.id || "");
  const { stepIndex, step, stepState } = entry;
  const reviewRef = typeof stepState?.review_ref === "string" ? stepState.review_ref.trim() : "";
  const canRevise = stepState?.can_revise === true;
  const round = Math.max(1, Number(stepState?.round || 1));
  const maxRounds = Math.max(1, Number(stepState?.max_rounds || step?.max_rounds || DEFAULT_MAX_REVISE_ROUNDS));
  const stepKey = makeStepDraftKey(id, stepIndex, reviewRef);
  const conflictKey = makeStepConflictKey(id, stepIndex);
  const conflict = wfConflictDrafts.get(conflictKey) || null;
  const stepBusy = isStepBusy(id, stepIndex, reviewRef);
  const inputDisabledAttr = !pollConnected || stepBusy ? "disabled" : "";
  const confirmBtnDisabledAttrs = buildDisabledAttrs({ disconnected: !pollConnected, busy: stepBusy, missingRef: !reviewRef });
  const reviseBtnDisabledAttrs = buildDisabledAttrs({ disconnected: !pollConnected, busy: stepBusy });
  const stepName = localizeHubSystemText(step?.name || stepState?.name || "") || (en ? `Step ${stepIndex + 1}` : `第 ${stepIndex + 1} 步`);
  const serialTotal = getReliableWorkflowStepTotal(run);
  const stepHeading = serialTotal
    ? en
      ? `Step ${stepIndex + 1}/${serialTotal} · ${stepName}`
      : `第 ${stepIndex + 1}/${serialTotal} 步 · ${stepName}`
    : en
      ? `Step ${stepIndex + 1} · ${stepName}`
      : `第 ${stepIndex + 1} 步 · ${stepName}`;
  const stepTasks = resolveStepTasks(run, stepState, stepIndex, tasks);
  const executorLabel = resolveStepExecutorLabel(step, stepTasks, agentMap, controllerMap);
  const nextInfo = resolveNextStepAction(run, stepIndex);
  const confirmDraft = wfConfirmDrafts.get(stepKey) ?? "";
  const reviseDraft = wfReviseDrafts.get(stepKey) ?? "";

  const deliveryInfo = showDeliveryPreview || multiWaiting
    ? buildDeliveryPreviewInfo(stepState, stepTasks, { previewLimit, agentMap, controllerMap })
    : null;
  const deliveryHtml =
    deliveryInfo && deliveryInfo.fullText
      ? (() => {
          const jumpBtnHtml =
            detailJumpAttr && detailJumpVal
              ? `<button type="button" class="hm-inline-link" ${detailJumpAttr}="${escapeHtml(detailJumpVal)}">${tr("前往完整记录 →", "Open full thread →")}</button>`
              : "";
          const truncatedRowHtml = deliveryInfo.isTruncated
            ? `<div class="wf-review-truncated-row">
                <span class="muted">${tr("预览已截断", "Preview truncated")}</span>
                <details class="tr-subfold wf-full-delivery-fold">
                  <summary>${deliveryInfo.sourceTruncated ? tr("展开预览", "Expand preview") : tr("展开查看完整交付", "View full delivery")}</summary>
                  <pre class="code-box tr-raw-pre">${escapeHtml(deliveryInfo.fullText)}</pre>
                </details>
                ${jumpBtnHtml}
              </div>`
            : "";
          // 待确认涉及继续/终止决策，正面呈现人话摘要时仍保留原始交付折叠核对入口。
          const rawFoldHtml = deliveryInfo.hasRawDelivery
            ? `<div class="wf-review-truncated-row">
                <details class="tr-subfold wf-full-delivery-fold">
                  <summary>${tr("查看原始交付", "View raw delivery")}</summary>
                  ${
                    deliveryInfo.rawText
                      ? `<pre class="code-box tr-raw-pre">${escapeHtml(deliveryInfo.rawText)}</pre>`
                      : `<div class="muted">${tr("原始数据未包含在当前摘要中。", "Raw data is not included in this summary.")}</div>`
                  }
                  ${
                    deliveryInfo.rawTruncated
                      ? `<div class="muted">${tr("原始交付较长，此处仅显示前段预览。", "Raw delivery is long; only the leading preview is shown here.")}</div>`
                      : ""
                  }
                </details>
                ${!deliveryInfo.isTruncated ? jumpBtnHtml : ""}
              </div>`
            : "";
          return `<div class="wf-review-delivery">
            <div class="wf-review-delivery-text">${escapeHtml(deliveryInfo.previewText)}</div>
            ${truncatedRowHtml}
            ${rawFoldHtml}
          </div>`;
        })()
      : "";

  const stepAttachments = [];
  if (multiWaiting) {
    for (const t of stepTasks) {
      for (const att of t?.receipt?.attachments || t?.attachments || []) {
        stepAttachments.push(att);
      }
    }
  }
  const stepAttsHtml = stepAttachments.length ? renderAttachmentsBar(stepAttachments) : "";

  const conflictHtml = conflict
    ? `<div class="wf-conflict-banner" role="alert" data-wf-conflict="${escapeHtml(conflictKey)}">
        <div class="wf-conflict-head">
          <span>${tr("上一版已更新或已处理（409），以下内容未提交，也不会自动应用到当前新版：", "The previous delivery changed or was already handled (409). Your draft was not submitted and will not be auto-applied to this new version:")}</span>
          <div class="row" style="gap:6px">
            <button type="button" class="btn btn-ghost btn-sm" data-${prefix}-copy-conflict="${escapeHtml(conflictKey)}">${tr("复制内容", "Copy Draft")}</button>
            <button type="button" class="btn btn-ghost btn-sm" data-${prefix}-dismiss-conflict="${escapeHtml(conflictKey)}">${tr("忽略", "Dismiss")}</button>
          </div>
        </div>
        <div class="wf-conflict-text">${escapeHtml(conflict.text)}</div>
      </div>`
    : "";

  const missingRefHtml = !reviewRef
    ? `<div class="wf-missing-ref-banner" role="alert">
        ${tr(
          "缺少当前交付的版本标识，暂时无法确认或修改。请刷新页面重试；若持续缺失，请先升级 Hub 或检查本步任务状态。",
          "Missing review reference for this delivery. Refresh the page; if this persists, upgrade the Hub or inspect this step's task status."
        )}
      </div>`
    : "";

  const reviseHtml = !reviewRef
    ? ""
    : canRevise
      ? `<div class="wf-revise-box">
          <div class="wf-revise-risk">${uiIcon("alert", 12)} <span>${tr(
            "将向原助手重新派单，请确认上次没有发送、发布或写入外部系统",
            "This dispatches a new task to the original agent. Confirm the previous round did not send, publish, or write to external systems."
          )}</span></div>
          <div class="wf-action-bar">
            <input
              type="text"
              placeholder="${escapeHtml(tr("请写明需要修改的具体意见（提交修改时必填）...", "Describe what should be revised (required)..."))}"
              value="${escapeHtml(reviseDraft)}"
              data-${prefix}-revise-note="${escapeHtml(stepKey)}"
              data-wf-run-id="${escapeHtml(id)}"
              data-wf-step-index="${stepIndex}"
              data-wf-review-ref="${escapeHtml(reviewRef)}"
              ${inputDisabledAttr}
            />
            <button
              type="button"
              class="btn btn-sm btn-secondary"
              data-${prefix}-revise="${escapeHtml(id)}"
              data-wf-step-index="${stepIndex}"
              data-wf-review-ref="${escapeHtml(reviewRef)}"
              data-wf-step-key="${escapeHtml(stepKey)}"
              ${reviseBtnDisabledAttrs}
            >${tr("提出修改意见", "Request Revision")}</button>
          </div>
        </div>`
      : `<div class="wf-revise-disabled-note">${escapeHtml(resolveCannotReviseReason(stepState))}</div>`;

  return `
    <div class="wf-review-step" data-wf-step-group="${escapeHtml(stepKey)}" data-wf-step-index="${stepIndex}" data-wf-review-ref="${escapeHtml(reviewRef)}">
      <div class="wf-review-meta">
        <div class="wf-review-meta-main">
          <strong>${escapeHtml(stepHeading)}</strong>
          <span class="tag-subtle">${en ? `v${round} (${round}/${maxRounds})` : `第 ${round} 版（${round}/${maxRounds}）`}</span>
        </div>
        <div class="wf-review-meta-sub">
          <span>${en ? `Agent: ${escapeHtml(executorLabel)}` : `原执行者：${escapeHtml(executorLabel)}`}</span>
          <span>·</span>
          <span>${escapeHtml(nextInfo.description)}</span>
        </div>
      </div>
      ${deliveryHtml}
      ${stepAttsHtml}
      ${conflictHtml}
      ${missingRefHtml}
      <div class="wf-action-bar">
        <input
          type="text"
          placeholder="${escapeHtml(
            nextInfo.actionKind === "confirm_complete"
              ? tr("填写完成备注（可选）...", "Completion note (optional)...")
              : tr("给后续步骤补充备注（可选）...", "Note for subsequent steps (optional)...")
          )}"
          value="${escapeHtml(confirmDraft)}"
          data-${prefix}-confirm-note="${escapeHtml(stepKey)}"
          data-wf-run-id="${escapeHtml(id)}"
          data-wf-step-index="${stepIndex}"
          data-wf-review-ref="${escapeHtml(reviewRef)}"
          ${!reviewRef || !pollConnected || stepBusy ? "disabled" : ""}
        />
        <button
          type="button"
          class="btn btn-sm btn-primary"
          data-${prefix}-confirm="${escapeHtml(id)}"
          data-wf-step-index="${stepIndex}"
          data-wf-review-ref="${escapeHtml(reviewRef)}"
          data-wf-step-key="${escapeHtml(stepKey)}"
          data-wf-action-kind="${escapeHtml(nextInfo.actionKind)}"
          data-wf-last-step="${nextInfo.actionKind === "confirm_complete" ? "1" : "0"}"
          ${confirmBtnDisabledAttrs}
        >
          ${uiIcon("check", 12)} ${escapeHtml(nextInfo.buttonLabel)}
        </button>
      </div>
      ${reviseHtml}
    </div>
  `;
}

export function renderWorkflowActionControls(
  run,
  {
    prefix = "wf",
    showErrorSummary = true,
    hideRetry = false,
    pollConnected = undefined,
    tasks = [],
    agentMap = null,
    controllerMap = null,
    showDeliveryPreview = false,
    previewLimit = 1200,
    detailJumpAttr = "",
    detailJumpVal = "",
  } = {}
) {
  if (!run) return "";
  const id = String(run.id || "");
  const effectiveConnected = pollConnected !== undefined ? Boolean(pollConnected) : store.pollConnected !== false;
  const runBusy = wfInFlightKeys.has(`run:${id}`);
  const runDisabledAttr = buildDisabledAttrs({ disconnected: !effectiveConnected, busy: runBusy });
  const curIdx = Number(run.current_step_index ?? 0);
  const waitingEntries = collectWaitingConfirmSteps(run);

  if (run.status === "paused_error") {
    const isGateBlocked = Boolean(run.step_states?.[curIdx]?.gate_blocked);
    const failInfo = !isGateBlocked ? resolveWorkflowActionErrorInfo(run) : null;
    const effectiveHideRetry = !isGateBlocked && Boolean(hideRetry || failInfo?.canDirectRetry === false);
    const rawEvidence = failInfo ? (failInfo.rawEvidence || failInfo.error_text || "") : "";
    const safeEvidence = rawEvidence ? redactSensitiveDisplayText(rawEvidence).trim() : "";
    const showEvidenceFold = Boolean(safeEvidence && safeEvidence !== failInfo?.summary);
    const errorBoxHtml = !showErrorSummary
      ? ""
      : isGateBlocked
        ? `<div class="tr-failure-box is-warn" style="margin-bottom:6px">
            <div class="tr-failure-summary">${tr("该检查关卡未收到明确放行判定", "This check gate did not receive a clear pass decision")}</div>
          </div>`
        : `<div class="tr-failure-box${failInfo.isCapacityBlocked ? " is-warn" : ""}" style="margin-bottom:6px">
            <div class="tr-failure-summary">${escapeHtml(failInfo.summary)}</div>
            ${failInfo.suggestion ? `<div class="tr-failure-suggestion">${escapeHtml(failInfo.suggestion)}</div>` : ""}
            ${showEvidenceFold ? `<details class="tr-subfold tr-evidence-fold"><summary>${tr("技术细节（已脱敏）", "Technical details (redacted)")}</summary><pre class="code-box tr-raw-pre">${escapeHtml(safeEvidence)}</pre></details>` : ""}
          </div>`;
    const hintText = isGateBlocked
      ? tr(
          "提示：该步为检查关卡，未收到明确放行判定；核对回执后可点「手动放行继续」推进，或「重新执行本步」重跑。",
          'Note: This check gate did not receive a clear pass decision. Review the output, then click "Approve & Continue" or "Re-run Step".'
        )
      : effectiveHideRetry
        ? tr(
            "提示：当前步骤受额度、限流或登录状态限制，暂不直接重试。处理完限制后可重新执行，或选择跳过此步继续 / 终止协作。",
            'Note: This step is blocked by quota, rate limit, or auth status. Resolve the limit first, or choose "Skip & Continue" / "Stop Workflow".'
          )
        : tr(
            "提示：「跳过此步继续」会带着已完成的结果推进到下一步，失败节点的内容不会自动重跑。",
            'Note: "Skip & Continue" advances with completed outputs only; failed items will not be re-run automatically.'
          );

    const parallelWaitingHtml = waitingEntries.length
      ? `<div class="wf-parallel-waiting-box">
          <div class="wf-parallel-waiting-title">${tr("另有并行分支正在等待确认：", "Other parallel branch(es) awaiting confirmation:")}</div>
          ${waitingEntries
            .map((entry) =>
              renderWaitingStepCard(run, entry, {
                prefix,
                pollConnected: effectiveConnected,
                tasks,
                agentMap,
                controllerMap,
                showDeliveryPreview: true,
                previewLimit,
                detailJumpAttr,
                detailJumpVal,
                multiWaiting: true,
              })
            )
            .join("")}
        </div>`
      : "";

    return `
      <div class="wf-action-group" data-wf-group="${escapeHtml(id)}">
        ${errorBoxHtml}
        <div class="wf-action-bar">
          ${
            !effectiveHideRetry
              ? `<button type="button" class="btn btn-sm btn-primary" data-${prefix}-retry="${escapeHtml(id)}" ${runDisabledAttr}>${uiIcon("retry", 12)} ${isGateBlocked ? tr("重新执行本步", "Re-run Step") : tr("重试失败项", "Retry Failed")}</button>`
              : ""
          }
          <button type="button" class="btn btn-sm btn-secondary" data-${prefix}-skip="${escapeHtml(id)}" title="${escapeHtml(isGateBlocked ? tr("人工核对本步产出后手动放行并进入下一步", "Manually approve this step's output and move to the next step") : tr("将带着已完成的部分继续推进，失败部分不会重跑", "Continue with completed outputs; failed parts will not be re-run"))}" ${runDisabledAttr}>${isGateBlocked ? tr("手动放行继续", "Approve & Continue") : tr("跳过此步继续", "Skip & Continue")}</button>
          <button type="button" class="btn btn-sm btn-danger" data-${prefix}-cancel="${escapeHtml(id)}" ${runDisabledAttr}>${tr("终止协作", "Stop Workflow")}</button>
        </div>
        <div class="muted" style="font-size:11px;margin-top:4px">${hintText}</div>
        ${parallelWaitingHtml}
      </div>
    `;
  }

  if (run.status === "waiting_confirm") {
    const multiWaiting = waitingEntries.length > 1;
    const cardsHtml = waitingEntries
      .map((entry) =>
        renderWaitingStepCard(run, entry, {
          prefix,
          pollConnected: effectiveConnected,
          tasks,
          agentMap,
          controllerMap,
          showDeliveryPreview,
          previewLimit,
          detailJumpAttr,
          detailJumpVal,
          multiWaiting,
        })
      )
      .join("");
    return `
      <div class="stack-sm wf-action-group" data-wf-group="${escapeHtml(id)}">
        ${cardsHtml}
        <div class="wf-group-footer">
          <span class="muted" style="font-size:11px">${tr("终止协作将取消整个协作的全部在途任务。", "Stopping cancels all in-flight tasks across this entire workflow.")}</span>
          <button type="button" class="btn btn-sm btn-danger" data-${prefix}-cancel="${escapeHtml(id)}" ${runDisabledAttr}>${tr("终止协作", "Stop Workflow")}</button>
        </div>
      </div>
    `;
  }

  return "";
}

async function runLockedAction(btn, lockKey, busyLabel, fn, { scopeSelector = "[data-wf-group]", onConflict = null } = {}) {
  if (!btn || btn.disabled) return;
  if (wfInFlightKeys.has(lockKey)) return;
  if (!store.pollConnected) {
    showToast(tr("连接已中断，恢复并核对最新状态后再操作", "Disconnected. Reconnect and verify state before taking action."), true);
    return;
  }
  const scope = btn.closest?.(scopeSelector) || btn.closest?.("[data-wf-group]");
  const buttons = scope ? [...scope.querySelectorAll("button")] : [btn];
  const prevDisabled = buttons.map((b) => b.disabled);
  const origHtml = btn.innerHTML;
  wfInFlightKeys.add(lockKey);
  buttons.forEach((b) => {
    b.disabled = true;
  });
  function restoreButtons() {
    buttons.forEach((b, i) => {
      b.disabled = prevDisabled[i] || !store.pollConnected;
      if (!store.pollConnected && !prevDisabled[i]) b.setAttribute?.("data-offline-disabled", "1");
    });
    btn.innerHTML = origHtml;
  }
  btn.textContent = busyLabel;
  try {
    const outcome = await fn();
    if (outcome?.cancelled) {
      restoreButtons();
    }
  } catch (err) {
    if (isConflictError(err) && typeof onConflict === "function") {
      await onConflict(err);
    } else {
      restoreButtons();
      showToast(redactSensitiveDisplayText(err?.message || tr("操作失败", "Action failed")), true);
    }
  } finally {
    wfInFlightKeys.delete(lockKey);
  }
}

export function bindWorkflowActionEvents(container, { prefix = "wf", reloadFn, cancelSource = tr("控制台", "Console") } = {}) {
  if (!container || typeof container.querySelectorAll !== "function") return;

  container.querySelectorAll(`[data-${prefix}-confirm-note]`).forEach((input) => {
    input.addEventListener("input", () => {
      const key = input.getAttribute(`data-${prefix}-confirm-note`);
      if (key) wfConfirmDrafts.set(key, input.value);
    });
  });

  container.querySelectorAll(`[data-${prefix}-revise-note]`).forEach((input) => {
    input.addEventListener("input", () => {
      const key = input.getAttribute(`data-${prefix}-revise-note`);
      if (key) wfReviseDrafts.set(key, input.value);
    });
  });

  container.querySelectorAll(`[data-${prefix}-copy-conflict]`).forEach((btn) => {
    btn.addEventListener("click", () => {
      const ck = btn.getAttribute(`data-${prefix}-copy-conflict`);
      const item = ck ? wfConflictDrafts.get(ck) : null;
      if (item?.text) void copyText(item.text, tr("已复制上次填写的意见", "Copied previous draft"));
    });
  });

  container.querySelectorAll(`[data-${prefix}-dismiss-conflict]`).forEach((btn) => {
    btn.addEventListener("click", async () => {
      const ck = btn.getAttribute(`data-${prefix}-dismiss-conflict`);
      if (ck) wfConflictDrafts.delete(ck);
      btn.closest?.("[data-wf-conflict]")?.remove?.();
    });
  });

  container.querySelectorAll(`[data-${prefix}-confirm]`).forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute(`data-${prefix}-confirm`);
      const stepIndex = Number(btn.getAttribute("data-wf-step-index"));
      const reviewRef = String(btn.getAttribute("data-wf-review-ref") || "").trim();
      const stepKey = btn.getAttribute("data-wf-step-key") || makeStepDraftKey(id, stepIndex, reviewRef);
      const actionKind = btn.getAttribute("data-wf-action-kind") || "";
      if (!Number.isInteger(stepIndex) || stepIndex < 0 || !reviewRef) {
        showToast(tr("缺少当前交付的版本标识，请先刷新页面或升级 Hub", "Missing review reference for this delivery. Refresh or upgrade the Hub first."), true);
        return;
      }
      const noteEl = container.querySelector(`[data-${prefix}-confirm-note="${escSelectorVal(stepKey)}"]`);
      const note = String(noteEl?.value ?? wfConfirmDrafts.get(stepKey) ?? "").trim();
      const toastMsg =
        actionKind === "confirm_complete"
          ? tr("多步协作已确认完成", "Workflow confirmed complete")
          : actionKind === "confirm_step"
            ? tr("已确认此步，正在按依赖推进", "Step confirmed — advancing ready dependencies")
            : tr("已确认继续，正在推进下一步", "Confirmed — advancing to the next step");

      void runLockedAction(
        btn,
        makeStepLockKey(id, stepIndex, reviewRef),
        tr("处理中...", "Processing..."),
        async () => {
          await api.confirmWorkflow(id, { step_index: stepIndex, review_ref: reviewRef, note });
          clearWorkflowActionDrafts(id, { stepIndex, reviewRef, includeConflicts: true });
          showToast(toastMsg);
          await reloadFn?.();
        },
        {
          scopeSelector: "[data-wf-step-group]",
          onConflict: async () => {
            wfConfirmDrafts.delete(stepKey);
            if (note) {
              wfConflictDrafts.set(makeStepConflictKey(id, stepIndex), {
                staleReviewRef: reviewRef,
                kind: "confirm",
                text: note,
              });
            }
            showToast(
              note
                ? tr("该交付已更新或已处理（409），已刷新到最新状态；你的备注已保留待复制，不会自动应用到新版", "This delivery changed or was already handled (409). Refreshed; your note is preserved to copy and will not auto-apply.")
                : tr("该交付已更新或已处理（409），已刷新到最新状态", "This delivery changed or was already handled (409). Refreshed to latest state."),
              true
            );
            await reloadFn?.();
          },
        }
      );
    });
  });

  container.querySelectorAll(`[data-${prefix}-revise]`).forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute(`data-${prefix}-revise`);
      const stepIndex = Number(btn.getAttribute("data-wf-step-index"));
      const reviewRef = String(btn.getAttribute("data-wf-review-ref") || "").trim();
      const stepKey = btn.getAttribute("data-wf-step-key") || makeStepDraftKey(id, stepIndex, reviewRef);
      if (!Number.isInteger(stepIndex) || stepIndex < 0 || !reviewRef) {
        showToast(tr("缺少当前交付的版本标识，请先刷新页面或升级 Hub", "Missing review reference for this delivery. Refresh or upgrade the Hub first."), true);
        return;
      }
      const noteEl = container.querySelector(`[data-${prefix}-revise-note="${escSelectorVal(stepKey)}"]`);
      const feedback = String(noteEl?.value ?? wfReviseDrafts.get(stepKey) ?? "").trim();
      if (!feedback) {
        showToast(tr("请先填写需要修改的具体意见", "Please enter revision feedback first"), true);
        noteEl?.focus?.();
        return;
      }

      void runLockedAction(
        btn,
        makeStepLockKey(id, stepIndex, reviewRef),
        tr("提交中...", "Submitting..."),
        async () => {
          await api.reviseWorkflow(id, { step_index: stepIndex, review_ref: reviewRef, feedback });
          clearWorkflowActionDrafts(id, { stepIndex, reviewRef, includeConflicts: true });
          showToast(tr("已交还原助手修改，完成后将再次等你确认", "Sent back to the original agent for revision"));
          await reloadFn?.();
        },
        {
          scopeSelector: "[data-wf-step-group]",
          onConflict: async () => {
            wfReviseDrafts.delete(stepKey);
            wfConflictDrafts.set(makeStepConflictKey(id, stepIndex), {
              staleReviewRef: reviewRef,
              kind: "revise",
              text: feedback,
            });
            showToast(
              tr(
                "该交付已更新或已处理（409），修改意见未提交；已为你保留意见待复制，且不会自动应用到新版",
                "This delivery changed or was already handled (409). Your feedback was not submitted; it is kept to copy and will not auto-apply to the new version."
              ),
              true
            );
            await reloadFn?.();
          },
        }
      );
    });
  });

  container.querySelectorAll(`[data-${prefix}-retry]`).forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute(`data-${prefix}-retry`);
      void runLockedAction(btn, `run:${id}`, tr("重试中...", "Retrying..."), async () => {
        try {
          await api.retryWorkflow(id);
        } catch (firstErr) {
          if (firstErr?.code !== "replay_confirmation_required") throw firstErr;
          const ok = confirm(
            tr(
              "连接中断，原任务可能已执行。系统无法保证外部操作仅执行一次。\n\n请先核对目标结果，再确认是否重新发起新一轮任务？",
              "Connection was interrupted and the original task may have already executed. External exactly-once execution is not guaranteed.\n\nHave you verified the result and want to start a new retry round?"
            )
          );
          if (!ok) return { cancelled: true };
          await api.retryWorkflow(id, { confirm_replay: true });
        }
        clearWorkflowActionDrafts(id);
        showToast(tr("已重新派发失败步骤", "Failed step re-dispatched"));
        await reloadFn?.();
        return { cancelled: false };
      });
    });
  });

  container.querySelectorAll(`[data-${prefix}-skip]`).forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute(`data-${prefix}-skip`);
      void runLockedAction(btn, `run:${id}`, tr("推进中...", "Advancing..."), async () => {
        let res;
        try {
          res = await api.skipWorkflow(id);
        } catch (err) {
          if (err?.code === "no_completed_output_to_skip") {
            if (
              !confirm(
                tr(
                  "当前步骤尚无已完成的产出，强行跳过将不带本步结果继续推进下一步（建议优先「重试失败项」或「终止协作」）。确定仍要强行跳过吗？",
                  'This step has no completed output yet. Force-skipping will advance without its result (consider "Retry Failed" or "Stop Workflow" instead). Force skip anyway?'
                )
              )
            ) {
              return { cancelled: true };
            }
            res = await api.skipWorkflow(id, { force: true });
          } else {
            throw err;
          }
        }
        clearWorkflowActionDrafts(id);
        const nextStatus = res?.workflow_run?.status || res?.run?.status || "";
        showToast(
          nextStatus === "waiting_confirm"
            ? tr("已解除异常，请确认当前交付后继续", "Issue cleared — please confirm the current delivery to continue")
            : nextStatus === "completed"
              ? tr("已跳过当前失败，协作已完成", "Skipped failed step — workflow completed")
              : tr("已跳过当前失败并推进下一步", "Skipped failed step and advanced")
        );
        await reloadFn?.();
        return { cancelled: false };
      });
    });
  });

  container.querySelectorAll(`[data-${prefix}-cancel]`).forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute(`data-${prefix}-cancel`);
      if (
        !confirm(
          tr(
            "终止协作将取消整个协作的全部在途任务（包含其他并行步骤），且无法恢复。确认终止吗？",
            "Stopping this workflow cancels all in-flight tasks across the entire workflow (including other parallel steps) and cannot be undone. Continue?"
          )
        )
      ) {
        return;
      }
      void runLockedAction(btn, `run:${id}`, tr("终止中...", "Stopping..."), async () => {
        await api.cancelWorkflow(id, isEn() ? `Workflow stopped (${cancelSource})` : `${cancelSource}终止协作`);
        clearWorkflowActionDrafts(id);
        showToast(tr("已终止协作", "Workflow stopped"));
        await reloadFn?.();
      });
    });
  });
}

registerUiModule("workflow-actions", {
  renderWorkflowActionControls,
  bindWorkflowActionEvents,
  resolveStepTaskDelivery,
  syncActionButtonDisabled,
  updateWorkflowActionDisabledState,
});
