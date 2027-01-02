// 任务记录页的交互随页面加载。首页有独立的草稿和提交状态，只复用表单渲染。
import { api } from "../api.js";
import { isEn, taskRetryWorkspaceHint, tr } from "../i18n.js";
import { showToast, uploadFilesToAttachments } from "../utils.js";
import { bindTaskReplyFiles } from "./file-upload-list.js";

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
          showToast(taskRetryWorkspaceHint(err) || err?.message || tr("重试失败", "Retry failed"), true);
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
