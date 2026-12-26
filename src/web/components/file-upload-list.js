// 待上传附件队列渲染与交互绑定（供派单弹窗、首页待回复卡片与线程详情页复用）。

import { tr } from "../i18n.js";
import { escapeHtml, formatBytes } from "../utils.js";

// 按文件名 + 大小 + 修改时间去重追加待传文件。
export function appendPendingFiles(targetList, fileList) {
  if (!Array.isArray(targetList)) return;
  for (const f of Array.from(fileList || [])) {
    if (!f) continue;
    const dup = targetList.some((x) => x.name === f.name && x.size === f.size && x.lastModified === f.lastModified);
    if (!dup) targetList.push(f);
  }
}

// 渲染待上传文件 chip 列表 HTML。
export function renderPendingFileChips(files = [], { attrName = "data-remove-pending-file", idPrefix = "" } = {}) {
  if (!Array.isArray(files) || !files.length) return "";
  return files
    .map(
      (f, idx) => `
      <span class="attachment-chip">
        <span>📎</span>
        <span class="attachment-name truncate">${escapeHtml(f.name)}</span>
        <span class="attachment-size">${escapeHtml(formatBytes(f.size))}</span>
        <button type="button" class="btn btn-ghost btn-sm attachment-action-btn" ${attrName}="${escapeHtml(`${idPrefix}${idx}`)}" title="${escapeHtml(tr("移除", "Remove"))}">×</button>
      </span>
    `
    )
    .join("");
}

// 将文件列表渲染进容器并绑定单项移除事件。
export function bindPendingFileList(listEl, getFiles, { attrName = "data-remove-pending-file", idPrefix = "", onRemove = null } = {}) {
  if (!listEl) return;
  const files = typeof getFiles === "function" ? getFiles() : [];
  if (!files || !files.length) {
    listEl.innerHTML = "";
    return;
  }
  listEl.innerHTML = renderPendingFileChips(files, { attrName, idPrefix });
  listEl.querySelectorAll(`[${attrName}]`).forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const raw = btn.getAttribute(attrName) || "";
      const idxRaw = idPrefix && raw.startsWith(idPrefix) ? raw.slice(idPrefix.length) : raw;
      const idx = Number(idxRaw);
      if (Number.isInteger(idx) && idx >= 0) {
        if (onRemove) onRemove(idx);
        else files.splice(idx, 1);
        bindPendingFileList(listEl, getFiles, { attrName, idPrefix, onRemove });
      }
    });
  });
}

// 绑定任务回复表单里的附件按钮、隐藏 input 与队列列表（以 taskId 为键存入 filesMap）。
export function bindTaskReplyFiles(container, filesMap) {
  if (!container || !filesMap) return;
  const syncList = (taskId) => {
    const lists = container.querySelectorAll(`[data-reply-pending-list="${CSS.escape(taskId)}"]`);
    if (!lists.length) return;
    lists.forEach((listEl) => {
      bindPendingFileList(listEl, () => filesMap.get(taskId) || [], {
        attrName: "data-reply-file-rm",
        idPrefix: `${taskId}:`,
        onRemove: (idx) => {
          const cur = filesMap.get(taskId) || [];
          cur.splice(idx, 1);
          if (cur.length) filesMap.set(taskId, cur);
          else filesMap.delete(taskId);
          syncList(taskId);
        },
      });
    });
  };

  container.querySelectorAll("[data-reply-file-btn]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-reply-file-btn");
      if (!id) return;
      const scope = btn.closest("[data-reply-form]") || container;
      scope.querySelector(`[data-reply-file-input="${CSS.escape(id)}"]`)?.click();
    });
  });

  container.querySelectorAll("[data-reply-file-input]").forEach((input) => {
    input.addEventListener("change", () => {
      const id = input.getAttribute("data-reply-file-input");
      if (!id) return;
      const cur = filesMap.get(id) || [];
      appendPendingFiles(cur, input.files);
      if (cur.length) filesMap.set(id, cur);
      input.value = "";
      syncList(id);
    });
  });

  const syncedIds = new Set();
  for (const form of container.querySelectorAll("[data-reply-form]")) {
    const id = form.getAttribute("data-reply-form");
    if (id && !syncedIds.has(id)) {
      syncedIds.add(id);
      syncList(id);
    }
  }
}
