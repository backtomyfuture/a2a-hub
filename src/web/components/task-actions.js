// 待处理任务（审批/追问/快捷选项/附件回复/失败重跑消红）通用渲染与事件绑定（供首页与线程页复用）。

import { api } from "../api.js";
import { isEn, localizeHubSystemText, tr } from "../i18n.js";
import { uiIcon } from "../icons.js";
import { escapeHtml, showToast, uploadFilesToAttachments } from "../utils.js";
import { bindTaskReplyFiles, renderPendingFileChips } from "./file-upload-list.js";

function getLatestMessageData(task, kind) {
  const msgs = Array.isArray(task?.messages) ? task.messages : [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.kind === kind && msgs[i]?.data && typeof msgs[i].data === "object") {
      return msgs[i].data;
    }
  }
  return null;
}

// 渲染 Agent 主动上送的结构化确认区（action_summary / diff_preview / 快捷回复选项）。
export function renderStructuredConfirmBlock(task) {
  if (!task) return "";
  if (task.state === "input-required") {
    const data = getLatestMessageData(task, "question");
    if (!data) return "";
    const actionSummary = String(data.action_summary || "").trim();
    const diffPreview = String(data.diff_preview || "").trim();
    const rawOpts = Array.isArray(data.options) && data.options.length
      ? data.options
      : Array.isArray(data.choices)
        ? data.choices
        : [];
    const options = rawOpts
      .map((item) =>
        typeof item === "string"
          ? { label: item.trim(), value: item.trim(), description: "" }
          : {
              label: String(item?.label || item?.value || "").trim(),
              value: String(item?.value ?? item?.label ?? "").trim(),
              description: String(item?.description || "").trim(),
            }
      )
      .filter((o) => o.label);
    if (!actionSummary && !diffPreview && !options.length) return "";
    return `
      <div class="structured-confirm-box">
        ${actionSummary ? `<div class="structured-action-summary">${escapeHtml(actionSummary)}</div>` : ""}
        ${diffPreview ? `<pre class="code-box structured-diff-preview">${escapeHtml(diffPreview)}</pre>` : ""}
        ${
          options.length
            ? `<div class="muted" style="font-size:11px;margin-bottom:4px">${tr("以下快捷选项由该 Agent 提供，请核实后点击：", "Quick options provided by this agent—verify before clicking:")}</div>
               <div class="structured-options-row">
                ${options
                  .map(
                    (o) =>
                      `<button type="button" class="btn btn-sm btn-secondary" data-quick-reply-task="${escapeHtml(task.id)}" data-quick-reply-value="${escapeHtml(o.value)}" title="${escapeHtml(o.description)}">${escapeHtml(o.label)}</button>`
                  )
                  .join("")}
              </div>`
            : ""
        }
      </div>
    `;
  }
  if (task.state === "auth-required") {
    const data = getLatestMessageData(task, "auth_request");
    if (!data) return "";
    const actionSummary = localizeHubSystemText(String(data.action_summary || "").trim());
    const diffPreview = localizeHubSystemText(String(data.diff_preview || data.command_preview || "").trim());
    if (!actionSummary && !diffPreview) return "";
    return `
      <div class="structured-confirm-box is-auth">
        ${actionSummary ? `<div class="structured-action-summary">${escapeHtml(actionSummary)}</div>` : ""}
        ${diffPreview ? `<pre class="code-box structured-diff-preview">${escapeHtml(diffPreview)}</pre>` : ""}
      </div>
    `;
  }
  return "";
}

// 渲染高危审批操作区（compact=true 时保持首页紧凑单行样式）。
export function renderTaskAuthControls(task, { compact = false, notePlaceholder = "" } = {}) {
  const tid = escapeHtml(task.id);
  const block = renderStructuredConfirmBlock(task);
  const denyLabel = tr("拒绝", "Deny");
  const approveLabel = tr("批准执行", "Approve");
  const approveTitle = escapeHtml(tr("将使用你的专属密钥签名确认放行", "Signed with your owner key to authorize execution"));
  const denyHtml = compact
    ? `<button type="button" class="btn btn-sm btn-danger" data-decide-deny="${tid}">${uiIcon("x", 12)} ${denyLabel}</button>`
    : `<button type="button" class="btn btn-sm btn-danger" data-decide-deny="${tid}">${denyLabel}</button>`;
  const approveHtml = compact
    ? `<button type="button" class="btn btn-sm btn-primary" data-decide-approve="${tid}" title="${approveTitle}">${uiIcon("shield", 12)} ${approveLabel}</button>`
    : `<button type="button" class="btn btn-sm btn-primary" data-decide-approve="${tid}" title="${approveTitle}">${approveLabel}</button>`;
  const controlsHtml = compact
    ? `<div class="action-reply-row">
        <input type="text" placeholder="${escapeHtml(notePlaceholder || tr("可选备注说明...", "Optional note..."))}" data-auth-note="${tid}" />
        ${denyHtml}
        ${approveHtml}
      </div>`
    : `<div class="row-between">
        <input type="text" placeholder="${escapeHtml(notePlaceholder || tr("备注说明...", "Optional note..."))}" data-auth-note="${tid}" style="max-width:300px" />
        <div class="row">
          ${denyHtml}
          ${approveHtml}
        </div>
      </div>`;
  return `
    <div class="stack-sm">
      ${block}
      ${controlsHtml}
      <div class="muted" style="font-size:11px">${tr("安全提示：点击「批准执行」会使用你的专属密钥签名确认，仅你本人可操作。", "Security note: Clicking Approve signs the release with your owner key. Only you can authorize this.")}</div>
    </div>
  `;
}

// 渲染追问补充回复表单（含结构化快捷按钮与附件上传队列）。
export function renderTaskReplyForm(
  task,
  {
    filesMap = null,
    showCancel = false,
    placeholder = tr("输入补充说明...", "Add your reply..."),
    submitHtml = tr("回复并继续", "Send Reply"),
  } = {}
) {
  const tid = escapeHtml(task.id);
  const files = filesMap?.get(task.id) || [];
  return `
    <div class="stack-sm">
      ${renderStructuredConfirmBlock(task)}
      <form class="stack-sm" data-reply-form="${tid}">
        <div class="row" style="gap:8px">
          <input type="text" name="reply" placeholder="${escapeHtml(placeholder)}" />
          <input type="file" multiple class="hidden" data-reply-file-input="${tid}" />
          <button type="button" class="btn btn-sm btn-secondary" data-reply-file-btn="${tid}" style="white-space:nowrap;height:34px">📎 ${tr("附件", "Attach")}</button>
          ${showCancel ? `<button type="button" class="btn btn-sm btn-danger" data-cancel-task="${tid}" style="white-space:nowrap;height:34px">${uiIcon("x", 12)} ${tr("取消", "Cancel")}</button>` : ""}
          <button type="submit" class="btn btn-sm btn-primary" style="white-space:nowrap;height:34px">${submitHtml}</button>
        </div>
        <div class="attachment-pending-list" data-reply-pending-list="${tid}">${renderPendingFileChips(files, { attrName: "data-reply-file-rm", idPrefix: `${task.id}:` })}</div>
      </form>
    </div>
  `;
}

async function runTaskActionLocked(btn, fn) {
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  try {
    await fn();
  } finally {
    if (btn.isConnected !== false) btn.disabled = false;
  }
}

// 统一绑定审批、快捷回复、带附件回复、取消、重试与消红事件。
export function bindTaskActionEvents(
  container,
  {
    reloadFn,
    filesMap,
    cancelMessage = tr("控制台手动取消", "Canceled from console"),
    confirmActionCardCancel = false,
    denyDefaultNote = tr("拒绝", "Denied"),
    replyToast = tr("已发送回复", "Reply sent"),
    resolveToast = tr("已标为已处理", "Marked as resolved"),
  } = {}
) {
  if (!container) return;
  if (filesMap) bindTaskReplyFiles(container, filesMap);

  container.querySelectorAll("[data-quick-reply-task]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-quick-reply-task");
      const val = btn.getAttribute("data-quick-reply-value") || "";
      if (!id || !val) return;
      void runTaskActionLocked(btn, async () => {
        try {
          await api.replyTask(id, val);
          showToast(tr("已提交快捷回复", "Quick reply sent"));
          await reloadFn();
        } catch (err) {
          showToast(err.message, true);
        }
      });
    });
  });

  container.querySelectorAll("[data-reply-form]").forEach((form) => {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const id = form.getAttribute("data-reply-form");
      const submitBtn = form.querySelector('button[type="submit"]');
      if (submitBtn?.disabled) return;
      const fd = new FormData(form);
      const text = String(fd.get("reply") ?? fd.get("body") ?? "").trim();
      const files = filesMap?.get(id) || [];
      if (!text && !files.length) {
        showToast(tr("请输入补充说明或附加文件", "Please enter a reply or attach a file"), true);
        return;
      }
      if (submitBtn) submitBtn.disabled = true;
      try {
        const uploaded = files.length ? await uploadFilesToAttachments(files, { taskId: id }) : [];
        await api.replyTask(id, text, uploaded);
        filesMap?.delete(id);
        showToast(replyToast);
        await reloadFn();
      } catch (err) {
        showToast(err.message, true);
      } finally {
        if (submitBtn && submitBtn.isConnected !== false) submitBtn.disabled = false;
      }
    });
  });

  container.querySelectorAll("[data-decide-approve]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-decide-approve");
      const scope = btn.closest(".stack-sm") || container;
      const note = scope.querySelector(`[data-auth-note="${CSS.escape(id)}"]`)?.value || "";
      void runTaskActionLocked(btn, async () => {
        try {
          await api.decideApproval(id, "approve", note);
          showToast(tr("已签名批准执行", "Signed and approved"));
          await reloadFn();
        } catch (err) {
          showToast(err.message, true);
        }
      });
    });
  });

  container.querySelectorAll("[data-decide-deny]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-decide-deny");
      const scope = btn.closest(".stack-sm") || container;
      const note = scope.querySelector(`[data-auth-note="${CSS.escape(id)}"]`)?.value || denyDefaultNote;
      void runTaskActionLocked(btn, async () => {
        try {
          await api.decideApproval(id, "deny", note);
          showToast(
            denyDefaultNote === "拒绝执行" || denyDefaultNote === "Deny execution"
              ? tr("已拒绝该任务", "Task denied")
              : tr("已拒绝", "Denied")
          );
          await reloadFn();
        } catch (err) {
          showToast(err.message, true);
        }
      });
    });
  });

  container.querySelectorAll("[data-cancel-task]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const id = btn.getAttribute("data-cancel-task");
      if (
        confirmActionCardCancel &&
        btn.closest?.(".action-card, .tr-action-card") &&
        !confirm(tr("确认取消这个等待回复的任务吗？", "Cancel this task awaiting your reply?"))
      ) {
        return;
      }
      void runTaskActionLocked(btn, async () => {
        try {
          await api.cancelTask(id, cancelMessage);
          showToast(tr("任务已取消", "Task canceled"));
          await reloadFn();
        } catch (err) {
          showToast(err.message, true);
        }
      });
    });
  });

  container.querySelectorAll("[data-retry-task]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const id = btn.getAttribute("data-retry-task");
      void runTaskActionLocked(btn, async () => {
        try {
          let res;
          try {
            res = await api.retryTask(id);
          } catch (firstErr) {
            if (firstErr?.code !== "replay_confirmation_required") throw firstErr;
            const ok = confirm(
              tr(
                "连接中断，原任务可能已执行。系统无法保证外部操作仅执行一次。\n\n请先核对目标结果，再确认是否重新发起新一轮任务？",
                "Connection was interrupted and the original task may have already executed. External exactly-once execution is not guaranteed.\n\nHave you verified the result and want to start a new retry round?"
              )
            );
            if (!ok) return;
            res = await api.retryTask(id, { confirm_replay: true });
          }
          const dropped = Number(res?.dropped_attachments || 0);
          showToast(
            dropped > 0
              ? isEn()
                ? `Task retried (${dropped} expired temporary attachment${dropped === 1 ? "" : "s"} omitted)`
                : `已重新发起任务（原任务有 ${dropped} 个临时附件已过期未携带）`
              : tr("已重新发起任务", "Task retried")
          );
          await reloadFn();
        } catch (err) {
          showToast(err.message, true);
        }
      });
    });
  });

  container.querySelectorAll("[data-resolve-task]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const id = btn.getAttribute("data-resolve-task");
      void runTaskActionLocked(btn, async () => {
        try {
          await api.resolveTask(id);
          showToast(resolveToast);
          await reloadFn();
        } catch (err) {
          showToast(err.message, true);
        }
      });
    });
  });
}
