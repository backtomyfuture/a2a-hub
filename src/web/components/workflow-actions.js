import { api } from "../api.js";
import { uiIcon } from "../icons.js";
import {
  explainFailureVM,
  redactSensitiveDisplayText,
  resolveTaskFailureInfo,
} from "../thread-view-model.js";
import { escapeHtml, showToast } from "../utils.js";

// 按协作 run.id 缓存输入草稿，防止定时 /state 轮询重渲染时清空机主正在输入的内容
const wfConfirmDrafts = new Map();
const wfBackNoteDrafts = new Map();
const wfBackStepDrafts = new Map();

export function clearWorkflowActionDrafts(runId) {
  const id = String(runId || "");
  if (!id) return;
  wfConfirmDrafts.delete(id);
  wfBackNoteDrafts.delete(id);
  wfBackStepDrafts.delete(id);
}

export function getWorkflowDraftSnapshot(runId) {
  const id = String(runId || "");
  return {
    confirmNote: wfConfirmDrafts.get(id) ?? "",
    backNote: wfBackNoteDrafts.get(id) ?? "",
    backStep: wfBackStepDrafts.get(id),
  };
}

function resolveWorkflowActionErrorInfo(run) {
  if (run?.failure && typeof run.failure === "object" && run.failure.error_class) {
    return resolveTaskFailureInfo(
      { state: "failed", failure: run.failure, error_message: run.error_message },
      { agentName: run.playbook_name || "" }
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
  return explainFailureVM(run?.error_message, { agentName: run?.playbook_name || "" });
}

export function renderWorkflowActionControls(run, { prefix = "wf", showErrorSummary = true, hideRetry = false } = {}) {
  if (!run) return "";
  const id = String(run.id || "");
  const steps = Array.isArray(run.steps) ? run.steps : [];
  const curIdx = Number(run.current_step_index ?? 0);
  const isLastStep = curIdx >= Math.max(steps.length - 1, 0);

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
            <div class="tr-failure-summary">该检查关卡未收到明确放行判定</div>
          </div>`
        : `<div class="tr-failure-box${failInfo.isCapacityBlocked ? " is-warn" : ""}" style="margin-bottom:6px">
            <div class="tr-failure-summary">${escapeHtml(failInfo.summary)}</div>
            ${failInfo.suggestion ? `<div class="tr-failure-suggestion">${escapeHtml(failInfo.suggestion)}</div>` : ""}
            ${showEvidenceFold ? `<details class="tr-subfold tr-evidence-fold"><summary>技术细节（已脱敏）</summary><pre class="code-box tr-raw-pre">${escapeHtml(safeEvidence)}</pre></details>` : ""}
          </div>`;
    const hintText = isGateBlocked
      ? "提示：该步为检查关卡，未收到明确放行判定；核对回执后可点「手动放行继续」推进，或「重新执行本步」重跑。"
      : effectiveHideRetry
        ? "提示：当前步骤受额度、限流或登录状态限制，暂不直接重试。处理完限制后可重新执行，或选择跳过此步继续 / 终止协作。"
        : "提示：「跳过此步继续」会带着已完成的结果推进到下一步，失败节点的内容不会自动重跑。";
    return `
      <div class="wf-action-group" data-wf-group="${escapeHtml(id)}">
        ${errorBoxHtml}
        <div class="wf-action-bar">
          ${
            !effectiveHideRetry
              ? `<button type="button" class="btn btn-sm btn-primary" data-${prefix}-retry="${escapeHtml(id)}">${uiIcon("retry", 12)} ${isGateBlocked ? "重新执行本步" : "重试失败项"}</button>`
              : ""
          }
          <button type="button" class="btn btn-sm btn-secondary" data-${prefix}-skip="${escapeHtml(id)}" title="${isGateBlocked ? "人工核对本步产出后手动放行并进入下一步" : "将带着已完成的部分继续推进，失败部分不会重跑"}">${isGateBlocked ? "手动放行继续" : "跳过此步继续"}</button>
          <button type="button" class="btn btn-sm btn-danger" data-${prefix}-cancel="${escapeHtml(id)}">终止协作</button>
        </div>
        <div class="muted" style="font-size:11px;margin-top:4px">${hintText}</div>
      </div>
    `;
  }

  if (run.status === "waiting_confirm") {
    const confirmDraft = wfConfirmDrafts.get(id) ?? "";
    const backDraft = wfBackNoteDrafts.get(id) ?? "";
    const backChoices = steps.slice(0, curIdx + 1);
    const defaultBackIdx = curIdx > 0 ? curIdx - 1 : 0;
    const savedStep = wfBackStepDrafts.has(id) ? Number(wfBackStepDrafts.get(id)) : defaultBackIdx;
    const selectedBackIdx = Math.min(Math.max(Number.isFinite(savedStep) ? savedStep : defaultBackIdx, 0), Math.max(backChoices.length - 1, 0));

    return `
      <div class="stack-sm wf-action-group" data-wf-group="${escapeHtml(id)}">
        <div class="wf-action-bar">
          <input
            type="text"
            placeholder="${isLastStep ? "填写完成备注（可选）..." : "给下一步补充要求（可选）..."}"
            value="${escapeHtml(confirmDraft)}"
            data-${prefix}-confirm-note="${escapeHtml(id)}"
          />
          <button type="button" class="btn btn-sm btn-primary" data-${prefix}-confirm="${escapeHtml(id)}" data-wf-last-step="${isLastStep ? "1" : "0"}">
            ${uiIcon("check", 12)} ${isLastStep ? "确认完成" : "确认通过，进入下一步"}
          </button>
        </div>
        <div class="wf-action-bar">
          <select data-${prefix}-back-step="${escapeHtml(id)}" title="选择需要退回重做的步骤">
            ${backChoices
              .map(
                (s, idx) =>
                  `<option value="${idx}" ${idx === selectedBackIdx ? "selected" : ""}>退回重做：第 ${idx + 1} 步 ${escapeHtml(s.name)}</option>`
              )
              .join("")}
          </select>
          <input
            type="text"
            placeholder="请写明需要修改的具体问题（退回时必填）..."
            value="${escapeHtml(backDraft)}"
            data-${prefix}-back-note="${escapeHtml(id)}"
          />
          <button type="button" class="btn btn-sm btn-secondary" data-${prefix}-send-back="${escapeHtml(id)}">退回修改</button>
        </div>
      </div>
    `;
  }

  return "";
}

async function runLockedAction(btn, busyLabel, fn) {
  if (!btn || btn.disabled) return;
  const group = btn.closest?.("[data-wf-group]");
  const buttons = group ? [...group.querySelectorAll("button")] : [btn];
  const prevDisabled = buttons.map((b) => b.disabled);
  const origHtml = btn.innerHTML;
  buttons.forEach((b) => {
    b.disabled = true;
  });
  btn.textContent = busyLabel;
  try {
    const outcome = await fn();
    if (outcome?.cancelled) {
      buttons.forEach((b, i) => {
        b.disabled = prevDisabled[i];
      });
      btn.innerHTML = origHtml;
    }
  } catch (err) {
    buttons.forEach((b, i) => {
      b.disabled = prevDisabled[i];
    });
    btn.innerHTML = origHtml;
    showToast(redactSensitiveDisplayText(err?.message || "操作失败"), true);
  }
}

export function bindWorkflowActionEvents(container, { prefix = "wf", reloadFn, cancelSource = "控制台" } = {}) {
  if (!container || typeof container.querySelectorAll !== "function") return;

  container.querySelectorAll(`[data-${prefix}-confirm-note]`).forEach((input) => {
    input.addEventListener("input", () => {
      wfConfirmDrafts.set(input.getAttribute(`data-${prefix}-confirm-note`), input.value);
    });
  });

  container.querySelectorAll(`[data-${prefix}-back-note]`).forEach((input) => {
    input.addEventListener("input", () => {
      wfBackNoteDrafts.set(input.getAttribute(`data-${prefix}-back-note`), input.value);
    });
  });

  container.querySelectorAll(`[data-${prefix}-back-step]`).forEach((sel) => {
    sel.addEventListener("change", () => {
      wfBackStepDrafts.set(sel.getAttribute(`data-${prefix}-back-step`), Number(sel.value));
    });
  });

  container.querySelectorAll(`[data-${prefix}-confirm]`).forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute(`data-${prefix}-confirm`);
      const isLast = btn.getAttribute("data-wf-last-step") === "1";
      const noteEl = container.querySelector(`[data-${prefix}-confirm-note="${CSS.escape(id)}"]`);
      const note = String(noteEl?.value ?? wfConfirmDrafts.get(id) ?? "").trim();
      void runLockedAction(btn, "处理中...", async () => {
        await api.confirmWorkflow(id, note);
        clearWorkflowActionDrafts(id);
        showToast(isLast ? "多步协作已确认完成" : "已确认通过，正在推进下一步");
        await reloadFn();
      });
    });
  });

  container.querySelectorAll(`[data-${prefix}-send-back]`).forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute(`data-${prefix}-send-back`);
      const noteEl = container.querySelector(`[data-${prefix}-back-note="${CSS.escape(id)}"]`);
      const feedback = String(noteEl?.value ?? wfBackNoteDrafts.get(id) ?? "").trim();
      if (!feedback) {
        showToast("请先填写需要修改的具体意见", true);
        noteEl?.focus?.();
        return;
      }
      const stepSel = container.querySelector(`[data-${prefix}-back-step="${CSS.escape(id)}"]`);
      const targetStepIndex = Number(stepSel?.value ?? wfBackStepDrafts.get(id) ?? 0);
      void runLockedAction(btn, "退回中...", async () => {
        await api.sendBackWorkflow(id, { target_step_index: targetStepIndex, feedback });
        clearWorkflowActionDrafts(id);
        showToast("已退回修改，正在重新执行");
        await reloadFn();
      });
    });
  });

  container.querySelectorAll(`[data-${prefix}-retry]`).forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute(`data-${prefix}-retry`);
      void runLockedAction(btn, "重试中...", async () => {
        await api.retryWorkflow(id);
        clearWorkflowActionDrafts(id);
        showToast("已重新派发失败步骤");
        await reloadFn();
      });
    });
  });

  container.querySelectorAll(`[data-${prefix}-skip]`).forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute(`data-${prefix}-skip`);
      void runLockedAction(btn, "推进中...", async () => {
        try {
          await api.skipWorkflow(id);
        } catch (err) {
          if (err?.code === "no_completed_output_to_skip") {
            if (
              !confirm(
                "当前步骤尚无已完成的产出，强行跳过将不带本步结果继续推进下一步（建议优先「重试失败项」或「终止协作」）。确定仍要强行跳过吗？"
              )
            ) {
              return { cancelled: true };
            }
            await api.skipWorkflow(id, { force: true });
          } else {
            throw err;
          }
        }
        clearWorkflowActionDrafts(id);
        showToast("已跳过当前失败并推进下一步");
        await reloadFn();
        return { cancelled: false };
      });
    });
  });

  container.querySelectorAll(`[data-${prefix}-cancel]`).forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute(`data-${prefix}-cancel`);
      if (!confirm("确认终止这项多步协作吗？")) return;
      void runLockedAction(btn, "终止中...", async () => {
        await api.cancelWorkflow(id, `${cancelSource}终止协作`);
        clearWorkflowActionDrafts(id);
        showToast("已终止协作");
        await reloadFn();
      });
    });
  });
}
