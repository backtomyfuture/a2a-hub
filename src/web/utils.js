import { api } from "./api.js";
import { isEn, tr } from "./i18n.js";
import { escapeHtml, renderMarkdown } from "./markdown.js";
import { formatActorDisplayName, parseMixedTimestampMs } from "./thread-view-model.js";

export { escapeHtml };

export function parseSafeHttpUrl(raw) {
  const rawStr = String(raw || "");
  if (/[\u0000-\u001f\u007f]/.test(rawStr)) return null;
  const s = rawStr.trim();
  if (!s || /[\s<>"'`]/.test(s)) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.username || u.password) return null;
    return u;
  } catch {
    return null;
  }
}

export function isLoopbackHostname(hostname) {
  const h = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!h) return false;
  if (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h === "0.0.0.0" ||
    h === "::" ||
    h === "0:0:0:0:0:0:0:0" ||
    h === "::1" ||
    h === "0:0:0:0:0:0:0:1"
  ) {
    return true;
  }
  if (/^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(h)) return true;
  if (/^::ffff:127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(h)) return true;
  if (/^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(h)) return true;
  if (h === "::ffff:0.0.0.0" || h === "::ffff:0:0") return true;
  return false;
}

export function isScriptAgent(agent) {
  if (!agent || typeof agent !== "object") return false;
  const kind = String(agent.kind || "").trim().toLowerCase();
  if (kind === "script") return true;
  // 云端/独立 Agent 与控制端绝不展示为快捷命令，防止脏 metadata 误导前端视图
  if (kind === "cloud" || kind === "independent" || kind === "controller" || kind === "agent") {
    return false;
  }
  return Boolean(
    agent.worker_kind === "script" ||
      agent.metadata?.worker_kind === "script"
  );
}

export function formatTelemetryDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return "-";
  if (n < 1000) return `${Math.round(n)}ms`;
  const sec = n / 1000;
  if (sec < 60) return `${sec >= 10 ? Math.round(sec) : sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return rem ? `${min}m${rem}s` : `${min}m`;
}

export function parseCoordinatorGuardrails({ rawRounds, rawSubtasks, allowedAgents = [], leaderId = "" } = {}) {
  const roundsText = rawRounds === undefined || rawRounds === null ? "" : String(rawRounds).trim();
  const subtasksText = rawSubtasks === undefined || rawSubtasks === null ? "" : String(rawSubtasks).trim();
  const maxRounds = roundsText === "" ? 8 : Number(roundsText);
  const maxSubtasks = subtasksText === "" ? 12 : Number(subtasksText);
  if (!Number.isInteger(maxRounds) || maxRounds < 2 || maxRounds > 20) {
    throw new Error(tr("最多自动唤醒轮次必须是 2 到 20 之间的整数", "Max auto-wakeup rounds must be an integer between 2 and 20"));
  }
  if (!Number.isInteger(maxSubtasks) || maxSubtasks < 1 || maxSubtasks > 50) {
    throw new Error(tr("累计子任务上限必须是 1 到 50 之间的整数", "Max total subtasks must be an integer between 1 and 50"));
  }
  const cleanAllowed = [...new Set((allowedAgents || []).map(String).filter((id) => id && id !== leaderId))];
  return { maxRounds, maxSubtasks, allowedAgents: cleanAllowed };
}

export function formatRelativeTime(ms) {
  const en = isEn();
  if (!ms) return en ? "Never active" : "从未活跃";
  const ts = parseMixedTimestampMs(ms);
  if (ts === null) return en ? "Never active" : "从未活跃";
  const diff = Math.max(0, Date.now() - ts);
  const sec = Math.floor(diff / 1000);
  if (sec < 10) return en ? "just now" : "刚刚";
  if (sec < 60) return en ? `${sec}s ago` : `${sec}秒前`;
  const min = Math.floor(sec / 60);
  if (min < 60) return en ? `${min}m ago` : `${min}分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return en ? `${hr}h ago` : `${hr}小时前`;
  return en ? `${Math.floor(hr / 24)}d ago` : `${Math.floor(hr / 24)}天前`;
}

export function formatDateTime(ms) {
  if (!ms) return "-";
  const ts = parseMixedTimestampMs(ms);
  if (ts === null) return "-";
  try {
    return new Date(ts).toLocaleString(isEn() ? "en-US" : "zh-CN", {
      hour12: false,
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return String(ms);
  }
}

export function formatClockTime(ms) {
  if (!ms) return "";
  const ts = parseMixedTimestampMs(ms);
  if (ts === null) return "";
  try {
    return new Date(ts).toLocaleTimeString(isEn() ? "en-US" : "zh-CN", {
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "";
  }
}

export function formatInterval(min) {
  const en = isEn();
  const m = Number(min || 0);
  if (!Number.isFinite(m) || m <= 0) return en ? "No interval" : "未设间隔";
  if (m < 60) return en ? `Every ${m} min` : `每 ${m} 分钟`;
  if (m % 1440 === 0) {
    if (en) return m === 1440 ? "Daily" : `Every ${m / 1440} days`;
    return m === 1440 ? "每天" : `每 ${m / 1440} 天`;
  }
  if (m % 60 === 0) {
    if (en) return m === 60 ? "Every hour" : `Every ${m / 60}h`;
    return `每 ${m / 60} 小时`;
  }
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return en ? `Every ${h}h ${rem}m` : `每 ${h} 小时 ${rem} 分`;
}

export function formatDuration(ms) {
  if (ms === null || ms === undefined) return "-";
  const num = Number(ms);
  if (!Number.isFinite(num) || num < 0) return "-";
  if (num < 1000) return `${Math.round(num)}ms`;
  const sec = Math.round(num / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  return remSec ? `${min}m ${remSec}s` : `${min}m`;
}

export function stateLabel(state) {
  const map = isEn()
    ? {
        submitted: "Queued",
        working: "Running",
        "input-required": "Needs Reply",
        "auth-required": "Needs Approval",
        completed: "Completed",
        failed: "Failed",
        canceled: "Canceled",
        rejected: "Rejected",
      }
    : {
        submitted: "排队中",
        working: "执行中",
        "input-required": "等你回复",
        "auth-required": "待你审批",
        completed: "已完成",
        failed: "失败",
        canceled: "已取消",
        rejected: "已拒绝",
      };
  return map[state] || state || "-";
}

export function stateTone(state) {
  if (state === "completed") return "pill-success";
  if (state === "working" || state === "submitted") return "pill-primary";
  if (state === "input-required") return "pill-warning";
  if (state === "auth-required" || state === "failed" || state === "rejected") return "pill-danger";
  return "";
}

// 同一套本机工具在每台电脑上名字相同（都叫 Grok CLI）。有电脑时带上电脑名；云端 Agent 没有电脑，只留名字。
export function agentDisplayName(agent, fallback = "") {
  if (!agent || typeof agent !== "object") return String(fallback || "");
  const name = String(agent.name || fallback || agent.id || "").trim();
  const deviceName = String(agent.device_name || "").trim();
  const deviceId = String(agent.device_id || "").trim();
  const onComputer = agent.kind === "device-worker" || Boolean(deviceName) || Boolean(deviceId);
  if (!onComputer) return name;
  const device = deviceName || deviceId;
  if (!device) return name;
  return `${device} · ${name}`;
}

export function agentSourceLabel(agent) {
  const en = isEn();
  if (agent.kind === "device-worker") {
    return `${agent.device_name || agent.device_id || (en ? "Device" : "电脑")} · ${en ? "Local CLI" : "本机工具"}`;
  }
  if (agent.transport === "webhook") return en ? "Webhook bell · Standalone Agent" : "按门铃唤醒 · 独立 Agent";
  if (agent.transport === "longpoll") return en ? "Live long-poll · Standalone Agent" : "实时在线 · 独立 Agent";
  const mins = agent.poll_interval_min || 5;
  return en ? `Polls every ${mins}m · Cloud/Standalone` : `每 ${mins} 分钟领任务 · 云端/独立`;
}

export function buildControllerMap(stateOrList) {
  const list = Array.isArray(stateOrList) ? stateOrList : stateOrList?.controllers;
  if (!Array.isArray(list) || !list.length) return new Map();
  const map = new Map();
  for (const ctl of list) {
    if (ctl && ctl.id) map.set(ctl.id, ctl);
  }
  return map;
}

export function actorDisplayName(nodeId, agentMap = null, controllerMap = null) {
  return formatActorDisplayName(nodeId, agentMap, controllerMap, {
    emptyLabel: tr("我", "Me"),
    maskUnknownController: false,
  });
}

export function messageKindLabel(kind) {
  const map = isEn()
    ? {
        dispatch: "Dispatched",
        status: "Status",
        question: "Question",
        answer: "Reply",
        auth_request: "Approval Request",
        auth_decision: "Approval Decision",
        receipt: "Result",
        owner_note: "Owner Note",
        steer: "Mid-Run Steer",
        error: "Error",
        retry: "Auto Retry",
        cancel: "Canceled",
      }
    : {
        dispatch: "下达任务",
        status: "状态更新",
        question: "向你提问",
        answer: "补充回复",
        auth_request: "请求批准",
        auth_decision: "审批结果",
        receipt: "提交结果",
        owner_note: "机主补充",
        steer: "运行中纠偏",
        error: "出错信息",
        retry: "自动重试",
        cancel: "已取消",
      };
  return map[kind] || kind || tr("消息", "Message");
}

export function workflowStatusLabel(status) {
  const map = isEn()
    ? {
        running: "Running",
        waiting_confirm: "Awaiting Confirmation",
        paused_error: "Paused on Error",
        completed: "Completed",
        canceled: "Canceled",
      }
    : {
        running: "进行中",
        waiting_confirm: "等你确认",
        paused_error: "出错暂停",
        completed: "已完成",
        canceled: "已终止",
      };
  return map[status] || status || "-";
}

export function workflowStatusTone(status) {
  if (status === "completed") return "pill-success";
  if (status === "running") return "pill-primary";
  if (status === "waiting_confirm") return "pill-warning";
  if (status === "paused_error") return "pill-danger";
  return "";
}

export function isEligibleCoordinatorAgent(agent) {
  return Boolean(agent && agent.role === "leader" && agent.kind !== "device-worker" && agent.kind !== "controller");
}

export function coordinatorStatusLabel(status) {
  const map = isEn()
    ? {
        running: "Leader Running",
        waiting_subtasks: "Waiting on Subtasks",
        completed: "Completed",
        stopped: "Stopped",
        failed: "Failed",
      }
    : {
        running: "负责人执行中",
        waiting_subtasks: "等待子任务",
        completed: "已闭环完成",
        stopped: "已停止",
        failed: "异常失败",
      };
  return map[status] || status || "-";
}

export function coordinatorStatusTone(status) {
  if (status === "completed") return "pill-success";
  if (status === "running") return "pill-primary";
  if (status === "waiting_subtasks") return "pill-warning";
  if (status === "failed") return "pill-danger";
  return "";
}

export function showToast(msg, isError = false) {
  const root = document.getElementById("toast-root");
  if (!root) return;
  const el = document.createElement("div");
  el.className = `toast${isError ? " is-error" : ""}`;
  el.textContent = msg;
  root.appendChild(el);
  setTimeout(() => el.remove(), 2600);
}

export async function copyText(text, label = null) {
  const toastLabel = label ?? tr("已复制", "Copied");
  const str = String(text ?? "");
  if (globalThis.navigator?.clipboard?.writeText) {
    try {
      await globalThis.navigator.clipboard.writeText(str);
      showToast(toastLabel);
      return true;
    } catch {
      // 局域网 http 访问时 navigator.clipboard 可能因非安全上下文抛错，降级到 textarea + execCommand
    }
  }
  const doc = globalThis.document;
  if (doc && typeof doc.createElement === "function" && typeof doc.execCommand === "function" && doc.body) {
    let ta = null;
    try {
      ta = doc.createElement("textarea");
      ta.value = str;
      ta.setAttribute?.("readonly", "");
      if (ta.style) {
        ta.style.position = "fixed";
        ta.style.top = "-9999px";
        ta.style.left = "-9999px";
        ta.style.opacity = "0";
      }
      doc.body.appendChild(ta);
      ta.focus?.();
      ta.select?.();
      ta.setSelectionRange?.(0, str.length);
      if (doc.execCommand("copy")) {
        showToast(toastLabel);
        return true;
      }
    } catch {
    } finally {
      try {
        ta?.remove?.();
      } catch {
        try {
          if (ta && doc.body?.removeChild) doc.body.removeChild(ta);
        } catch {}
      }
    }
  }
  showToast(tr("复制失败，请手动选中复制", "Copy failed, please select and copy manually"), true);
  return false;
}

/**
 * 安全绑定弹窗/抽屉遮罩层点击关闭
 * 核心：只有当 mousedown 和 mouseup 均发生在 backdrop 本身（空白处）时，才触发关闭。
 * 杜绝：在卡片内部选中文本拖拽出界、滚动条拖拽、或内部点击因重绘丢失元素后误触关闭。
 */
export function bindBackdropClose(backdropEl, onClose) {
  if (!backdropEl || typeof onClose !== "function") return;
  let downOnBackdrop = false;
  let upOnBackdrop = false;

  backdropEl.addEventListener("mousedown", (e) => {
    downOnBackdrop = e.target === backdropEl;
    upOnBackdrop = false;
  });

  // 内部按下、遮罩松开（或反之）时 click 的 target 会冒泡成共同祖先即遮罩，必须靠 mouseup 位置排除
  backdropEl.addEventListener("mouseup", (e) => {
    upOnBackdrop = e.target === backdropEl;
  });

  backdropEl.addEventListener("click", (e) => {
    const ok = downOnBackdrop && upOnBackdrop && e.target === backdropEl;
    downOnBackdrop = false;
    upOnBackdrop = false;
    if (ok) onClose(e);
  });
}

const HUB_FILE_HEX_RE = /^[a-f0-9]{16,64}$/;
const TEXT_PREVIEW_MIMES = new Set([
  "application/json",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/javascript",
  "text/javascript",
  "application/typescript",
  "application/x-sh",
]);
const TEXT_PREVIEW_EXTS = new Set([
  ".txt", ".log", ".md", ".markdown", ".json", ".csv", ".yaml", ".yml", ".xml",
  ".js", ".mjs", ".cjs", ".ts", ".mts", ".py", ".sh", ".css", ".toml", ".ini", ".env",
]);
const IMAGE_PREVIEW_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const IMAGE_PREVIEW_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

function fileExtOf(name) {
  const s = String(name || "").trim().toLowerCase();
  const idx = s.lastIndexOf(".");
  return idx >= 0 ? s.slice(idx) : "";
}

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return "";
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function extractAttachmentFileId(att) {
  if (!att) return "";
  if (typeof att === "string") {
    const raw = att.trim();
    const m = /^(?:hub:\/\/files\/|(?:https?:\/\/[^/]+)?\/api\/v1\/files\/)([a-f0-9]{16,64})(?:[/?#]|$)/.exec(raw);
    return m ? m[1] : "";
  }
  if (typeof att === "object") {
    for (const c of [att.uri, att.url, att.download_path]) {
      const hit = extractAttachmentFileId(c);
      if (hit) return hit;
    }
    for (const rawId of [att.id, att.file_id]) {
      const s = String(rawId || "").trim();
      if (HUB_FILE_HEX_RE.test(s)) return s;
    }
  }
  return "";
}

export function isTextPreviewMime(mime, name = "") {
  const base = String(mime || "").split(";")[0].trim().toLowerCase();
  if (base === "text/html" || base === "image/svg+xml") return false;
  if (base.startsWith("text/") || TEXT_PREVIEW_MIMES.has(base)) return true;
  return TEXT_PREVIEW_EXTS.has(fileExtOf(name));
}

export function isImagePreviewMime(mime, name = "") {
  const base = String(mime || "").split(";")[0].trim().toLowerCase();
  if (IMAGE_PREVIEW_MIMES.has(base)) return true;
  return IMAGE_PREVIEW_EXTS.has(fileExtOf(name));
}

export function isPdfPreviewMime(mime, name = "") {
  const base = String(mime || "").split(";")[0].trim().toLowerCase();
  return base === "application/pdf" || fileExtOf(name) === ".pdf";
}

export function attachmentUniqueKey(att) {
  const fid = extractAttachmentFileId(att);
  if (fid) return `hub:${fid}`;
  if (typeof att === "string") return `str:${att.trim()}`;
  return String(att?.uri || att?.url || att?.name || JSON.stringify(att || {}));
}

export function renderAttachmentsBar(attachments) {
  if (!Array.isArray(attachments) || !attachments.length) return "";
  const chips = attachments
    .filter(Boolean)
    .map((att) => {
      const id = extractAttachmentFileId(att);
      const name =
        typeof att === "string"
          ? att.split("/").pop() || "attachment"
          : String(att.name || att.uri || att.url || "attachment");
      const mime = typeof att === "object" ? String(att.mime || "") : "";
      const sizeStr = typeof att === "object" && Number.isFinite(Number(att.size)) ? formatBytes(Number(att.size)) : "";

      if (id) {
        const canPreview = isTextPreviewMime(mime, name) || isImagePreviewMime(mime, name) || isPdfPreviewMime(mime, name);
        const dlPath = `/api/v1/files/${encodeURIComponent(id)}`;
        return `
          <div class="attachment-chip" data-attachment-chip>
            <span class="attachment-icon">📎</span>
            <span class="attachment-name truncate" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
            ${sizeStr ? `<span class="attachment-size">${escapeHtml(sizeStr)}</span>` : ""}
            ${
              canPreview
                ? `<button type="button" class="btn btn-ghost btn-sm attachment-action-btn" data-preview-file="${escapeHtml(id)}" data-preview-name="${escapeHtml(name)}" data-preview-mime="${escapeHtml(mime)}">${tr("预览", "Preview")}</button>`
                : ""
            }
            <a class="btn btn-ghost btn-sm attachment-action-btn" href="${dlPath}" download="${escapeHtml(name)}">${tr("下载", "Download")}</a>
          </div>
        `;
      }

      const rawUrl = typeof att === "string" ? att.trim() : String(att.url || att.uri || "").trim();
      const safeExternal = /^https?:\/\//i.test(rawUrl);
      return `
        <div class="attachment-chip" data-attachment-chip>
          <span class="attachment-icon">📎</span>
          <span class="attachment-name truncate" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
          ${sizeStr ? `<span class="attachment-size">${escapeHtml(sizeStr)}</span>` : ""}
          ${
            safeExternal
              ? `<a class="btn btn-ghost btn-sm attachment-action-btn" href="${escapeHtml(rawUrl)}" target="_blank" rel="noopener noreferrer">${tr("打开", "Open")}</a>`
              : ""
          }
        </div>
      `;
    })
    .join("");
  return chips ? `<div class="attachment-bar">${chips}</div>` : "";
}

function isMarkdownPreviewFile(mime, name = "") {
  const base = String(mime || "").split(";")[0].trim().toLowerCase();
  if (base === "text/markdown" || base === "text/x-markdown") return true;
  const ext = fileExtOf(name);
  return ext === ".md" || ext === ".markdown";
}

export function bindMarkdownCopy(container) {
  if (!container || typeof container.querySelectorAll !== "function") return;
  container.querySelectorAll("[data-md-copy-code]").forEach((btn) => {
    if (btn.dataset?.mdCopyBound) return;
    if (btn.dataset) btn.dataset.mdCopyBound = "1";
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const code = btn.closest(".md-code-block")?.querySelector("pre code")?.textContent || "";
      void copyText(code, tr("已复制代码", "Code copied"));
    });
  });
}

function openAttachmentPreviewModal({ id, name, mime }) {
  const overlay = document.createElement("div");
  overlay.className = "modal-backdrop";
  const dlUrl = `/api/v1/files/${encodeURIComponent(id)}`;
  const inlineUrl = `${dlUrl}?inline=1`;
  const isMd = isMarkdownPreviewFile(mime, name);

  overlay.innerHTML = `
    <div class="modal-card" style="max-width:780px">
      <div class="row-between" style="margin-bottom:12px">
        <div style="min-width:0">
          <h3 style="margin:0;font-size:16px" class="truncate">${escapeHtml(name)}</h3>
          ${mime ? `<div class="muted mono" style="font-size:11px">${escapeHtml(mime)}</div>` : ""}
        </div>
        <div class="row">
          ${isMd ? `<button type="button" class="btn btn-ghost btn-sm hidden" data-preview-md-toggle>${tr("查看原文", "View raw")}</button>` : ""}
          <a class="btn btn-secondary btn-sm" href="${dlUrl}" download="${escapeHtml(name)}">${tr("下载原文件", "Download")}</a>
          <button type="button" class="btn btn-ghost btn-sm" data-preview-close>${tr("关闭", "Close")}</button>
        </div>
      </div>
      <div id="preview-modal-body"></div>
    </div>
  `;

  const close = () => {
    window.removeEventListener("keydown", onEsc);
    overlay.remove();
  };
  const onEsc = (e) => {
    if (e.key === "Escape") close();
  };

  bindBackdropClose(overlay, close);
  overlay.querySelector("[data-preview-close]")?.addEventListener("click", close);
  window.addEventListener("keydown", onEsc);
  document.body.appendChild(overlay);

  const bodyEl = overlay.querySelector("#preview-modal-body");
  if (!bodyEl) return;

  if (isImagePreviewMime(mime, name)) {
    bodyEl.innerHTML = `<div class="preview-media-wrap"><img src="${inlineUrl}" alt="${escapeHtml(name)}" class="preview-image" /></div>`;
    return;
  }

  if (isPdfPreviewMime(mime, name)) {
    bodyEl.innerHTML = `
      <div class="stack-sm">
        <p class="muted" style="margin:0">${tr("PDF 文档支持在新标签页内联预览或下载查看。", "Open this PDF inline in a new tab or download it.")}</p>
        <div class="row">
          <a class="btn btn-primary btn-sm" href="${inlineUrl}" target="_blank" rel="noopener noreferrer">${tr("在新标签页预览 PDF", "Open PDF in new tab")}</a>
          <a class="btn btn-secondary btn-sm" href="${dlUrl}" download="${escapeHtml(name)}">${tr("下载 PDF", "Download PDF")}</a>
        </div>
      </div>
    `;
    return;
  }

  const pre = document.createElement("pre");
  pre.className = "code-box preview-pre";
  pre.textContent = tr("正在加载文件内容...", "Loading file contents...");
  bodyEl.appendChild(pre);

  api.fetchFileText(id).then((text) => {
    const LIMIT = 200_000;
    const displayText =
      text.length > LIMIT
        ? `${text.slice(0, LIMIT)}\n\n${tr("...（内容超过 200KB，已截断预览，请点击右上角「下载原文件」查看完整内容）", "... (Content exceeds 200 KB; truncated for preview. Click Download to view the full file.)")}`
        : text;
    if (!isMd) {
      pre.textContent = displayText;
      return;
    }

    // Markdown 附件默认渲染排版，并提供「查看原文 / 排版预览」切换
    const mdBox = document.createElement("div");
    mdBox.className = "preview-md md-content";
    mdBox.innerHTML = renderMarkdown(displayText);
    pre.textContent = displayText;
    pre.classList.add("hidden");
    bodyEl.insertBefore(mdBox, pre);
    bindMarkdownCopy(mdBox);

    const toggleBtn = overlay.querySelector("[data-preview-md-toggle]");
    if (toggleBtn) {
      toggleBtn.classList.remove("hidden");
      let showRaw = false;
      toggleBtn.addEventListener("click", () => {
        showRaw = !showRaw;
        mdBox.classList.toggle("hidden", showRaw);
        pre.classList.toggle("hidden", !showRaw);
        toggleBtn.textContent = showRaw ? tr("排版预览", "Rendered") : tr("查看原文", "View raw");
      });
    }
  }).catch((err) => {
    pre.textContent = `${tr("预览失败：", "Preview failed: ")}${err?.message || err}`;
  });
}

export function bindAttachmentPreview(container) {
  if (!container) return;
  container.querySelectorAll(".attachment-bar a").forEach((link) => {
    link.addEventListener("click", (e) => e.stopPropagation());
  });
  container.querySelectorAll("[data-preview-file]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const id = btn.getAttribute("data-preview-file") || "";
      const name = btn.getAttribute("data-preview-name") || "attachment";
      const mime = btn.getAttribute("data-preview-mime") || "";
      if (id) openAttachmentPreviewModal({ id, name, mime });
    });
  });
}

export async function uploadFilesToAttachments(files = [], { taskId = "", onProgress = null } = {}) {
  const uploaded = [];
  for (let i = 0; i < files.length; i++) {
    onProgress?.(i + 1, files.length);
    const up = await api.uploadFile(files[i], taskId ? { taskId } : {});
    const f = up.file;
    uploaded.push({
      id: f.id,
      uri: f.uri,
      name: f.name,
      mime: f.mime,
      size: f.size,
      sha256: f.sha256,
    });
  }
  return uploaded;
}

// 展示排序：Leader 置顶；其余在线 → 连不上 → 已暂停，同组按名称，保证各视图顺序一致
function presenceRank(item) {
  if (!item.enabled) return 2;
  return item.online ? 0 : 1;
}

function byName(a, b) {
  return String(a.name || a.id).localeCompare(String(b.name || b.id), "zh-CN");
}

export function sortAgentsForDisplay(agents = []) {
  return [...agents].sort((a, b) => {
    const la = a.role === "leader" ? 0 : 1;
    const lb = b.role === "leader" ? 0 : 1;
    if (la !== lb) return la - lb;
    const pr = presenceRank(a) - presenceRank(b);
    if (pr) return pr;
    return byName(a, b);
  });
}

export function sortDevicesForDisplay(devices = []) {
  return [...devices].sort((a, b) => {
    const pr = presenceRank(a) - presenceRank(b);
    if (pr) return pr;
    if (Boolean(a.is_local) !== Boolean(b.is_local)) return a.is_local ? -1 : 1;
    return byName(a, b);
  });
}

// 在线 X/Y 只统计还在用的。整机暂停，或这个 Agent 自己暂停，分子分母都不进。
export function agentsInOnlineCount(agents, { deviceEnabled = true, pausedDeviceIds = null } = {}) {
  if (deviceEnabled === false) return [];
  return (agents || []).filter((agent) => {
    if (!agent || agent.enabled === false) return false;
    if (pausedDeviceIds && agent.device_id && pausedDeviceIds.has(agent.device_id)) return false;
    return true;
  });
}

// 没有可统计的在用 Agent 时：名单里本来有人，说明都暂停了；一张空名单不要写成已暂停。
export function onlineFractionLabel(agents, options = {}) {
  const list = agents || [];
  const active = agentsInOnlineCount(list, options);
  if (options.deviceEnabled === false || (list.length > 0 && active.length === 0)) return tr("已暂停", "Paused");
  if (!active.length) return "";
  const online = active.filter((agent) => agent.online).length;
  return isEn() ? `${online}/${active.length} online` : `在线 ${online}/${active.length}`;
}

const EMBEDDED_THINKING_SUFFIX_RE = /-(?:low|medium|high|xhigh|max)$/i;
const EMBEDDED_THINKING_PLATFORMS = new Set(["agy", "antigravity"]);

// 仅返回中台显式锁定的 default_model，避免编辑抽屉把终端探测的 detected_model 静默锁死。
export function agentConfiguredModel(agent) {
  return String(agent?.default_model || "").trim();
}

// 区分「中台已指定」与「跟随终端默认」，供卡片徽章、选择器默认提示及失效提醒共用。
export function agentDisplayModelInfo(agent) {
  const configured = agentConfiguredModel(agent);
  if (configured) {
    return {
      model: configured,
      source: "configured",
      invalid: Boolean(agent?.default_model_invalid),
    };
  }
  const detected = String(agent?.detected_model || "").trim();
  if (detected) {
    return {
      model: detected,
      source: "detected",
      invalid: false,
    };
  }
  return {
    model: "",
    source: "none",
    invalid: false,
  };
}

// 统一有效默认模型（兼容搜索与快速展示），不用于区分是否已配置。
export function effectiveAgentModel(agent) {
  return String(agent?.default_model || agent?.detected_model || "").trim();
}

export function getAgentCatalogIds(agent) {
  if (!agent || typeof agent !== "object" || !Array.isArray(agent.model_catalog)) return [];
  return [
    ...new Set(
      agent.model_catalog.map((m) => String(m?.id || m?.model || "").trim()).filter(Boolean)
    ),
  ];
}

export function isModelInAgentCatalog(agent, model) {
  const m = String(model || "").trim();
  const available = getAgentCatalogIds(agent);
  const suggested = isAgentSuggestedCatalog(agent);
  if (suggested) {
    return {
      valid: true,
      available,
      suggested: true,
      inCatalog: !m || available.length === 0 ? true : available.includes(m),
    };
  }
  if (!m || available.length === 0) {
    return { valid: true, available };
  }
  return { valid: available.includes(m), available };
}

export function agentCatalogMode(agent) {
  const mode = String(agent?.catalog_mode ?? agent?.metadata?.catalog_mode ?? "").trim().toLowerCase();
  // T3 始终只认权威目录，统一忽略 suggested 标记。
  if (mode === "suggested" && agentIsT3(agent)) return "";
  return mode === "suggested" || mode === "authoritative" ? mode : "";
}

export const SAVED_THINKING_CONFLICT_VALUE = "__saved_thinking_conflict__";
const CODEX_SAVED_EXTENDED_THINKING = new Set(["ultra", "persistent"]);

function agentIsCodex(agent) {
  const platform = String(agent?.platform || "").trim().toLowerCase();
  const key = String(agent?.worker_key || agent?.key || "").trim().toLowerCase();
  return platform === "codex" || key === "codex";
}

// 与后端 isSavedCodexExtendedThinkingAllowed 对齐：仅 Codex 建议卡缺模型或缺档位证据时，
// 机主既有已保存的同一个非空模型 + ultra/persistent 组合可按原值保留展示并交终端确认。
export function isSavedCodexExtendedThinkingValue(agent, model = "", thinkingValue = "") {
  if (!isAgentSuggestedCatalog(agent) || !agentIsCodex(agent)) return false;
  const reqModel = String(model || "").trim();
  const reqThinking = String(thinkingValue || "").trim();
  if (!reqModel || !CODEX_SAVED_EXTENDED_THINKING.has(reqThinking)) return false;
  const savedModel = String(agent?.default_model || "").trim();
  const savedThinking = String(agent?.default_thinking || "").trim();
  if (!savedModel || savedModel !== reqModel || savedThinking !== reqThinking) return false;
  if (isModelThinkingEmbedded(agent, reqModel)) return false;
  const entry = findAgentCatalogEntry(agent, reqModel);
  if (entry) {
    if (entry.options?.thinking === false || entry.options?.thinking_embedded === true) return false;
    if (catalogThinkingChoices(entry).length > 0) return false;
  }
  return true;
}

export function resolveThinkingSelectionState({ agent = null, model = "", value = "", state = null } = {}) {
  const resolved = state || resolveThinkingControlState(agent, model);
  const raw = String(value || "").trim();
  const cur = raw === SAVED_THINKING_CONFLICT_VALUE ? "" : raw;
  const options = Array.isArray(resolved?.levels)
    ? resolved.levels
        .map((lv) => ({
          id: thinkingChoiceId(lv),
          label: thinkingChoiceLabel(lv) || thinkingChoiceId(lv),
        }))
        .filter((lv) => lv.id)
    : [];
  if (!cur) {
    return { value: "", valid: true, savedAllowed: false, incompatibleValue: "", warning: "", options };
  }
  if (!resolved?.visible || !resolved?.supported) {
    return {
      value: "",
      valid: false,
      savedAllowed: false,
      incompatibleValue: cur,
      warning: tr(
        `原档位「${cur}」在当前模型下不被支持，请重新选择档位或跟随终端默认`,
        `Previous thinking level "${cur}" is not supported for this model — choose a level or follow CLI default`
      ),
      options,
    };
  }
  if (options.some((lv) => lv.id === cur)) {
    return { value: cur, valid: true, savedAllowed: false, incompatibleValue: "", warning: "", options };
  }
  if (isSavedCodexExtendedThinkingValue(agent, model, cur)) {
    return { value: cur, valid: true, savedAllowed: true, incompatibleValue: "", warning: "", options };
  }
  return {
    value: "",
    valid: false,
    savedAllowed: false,
    incompatibleValue: cur,
    warning: tr(
      `原档位「${cur}」不被当前模型确认支持，请重新选择档位或跟随终端默认`,
      `Previous thinking level "${cur}" is not confirmed for this model — choose a level or follow CLI default`
    ),
    options,
  };
}

export function isAgentSuggestedCatalog(agent) {
  if (!agent || agent.kind !== "device-worker") return false;
  if (agentIsT3(agent)) return false;
  return agentCatalogMode(agent) === "suggested";
}

function cliThinkingFallbackChoices(agent) {
  const raw = Array.isArray(agent?.cli_thinking_levels) ? agent.cli_thinking_levels : [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const id = thinkingChoiceId(item);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(typeof item === "string" ? { id, label: id } : { id, label: thinkingChoiceLabel(item) || id });
  }
  return out;
}

export function formatModelCatalogHint(agent, modelVal) {
  const m = String(modelVal || "").trim();
  if (!m) return { text: "", tone: "" };
  const check = isModelInAgentCatalog(agent, m);
  if (!check.valid) {
    return {
      text: isEn()
        ? `Note: "${m}" is not in this agent's latest catalog (available: ${check.available.slice(0, 6).join(", ")})`
        : `提示：「${m}」不在该节点最新可用目录中（可用：${check.available.slice(0, 6).join("、")}）`,
      tone: "warning",
    };
  }
  if (check.suggested && check.inCatalog === false) {
    return {
      text: isEn()
        ? `Custom model "${m}" (availability will be verified by the CLI)`
        : `自定义模型「${m}」，实际可用性由终端确认`,
      tone: "muted",
    };
  }
  return { text: "", tone: "" };
}

export function agentDefaultModelOptionLabel(agent, { forDrawer = false } = {}) {
  const en = isEn();
  if (!agent) return en ? "Use default" : "跟随默认";
  const info = agentDisplayModelInfo(agent);
  if (forDrawer) {
    return info.source === "detected" || (info.source === "configured" && agent.detected_model)
      ? en
        ? `Follow CLI default (current: ${agent.detected_model})`
        : `跟随终端默认（当前：${agent.detected_model}）`
      : en
        ? "Follow CLI default"
        : "跟随终端默认";
  }
  if (info.source === "configured") return en ? `Follow agent default (${info.model})` : `跟随 Agent 默认（${info.model}）`;
  if (info.source === "detected") return en ? `Follow CLI default (${info.model})` : `跟随终端默认（${info.model}）`;
  return en ? "Use default" : "跟随默认";
}

function findAgentCatalogEntry(agent, model) {
  const m = String(model || "").trim();
  if (!m || !Array.isArray(agent?.model_catalog)) return null;
  return agent.model_catalog.find((item) => String(item?.id || item?.model || "").trim() === m) || null;
}

// 模型名自带思考档位（如 agy 的 gemini-4-hydrogen-medium）时禁止再叠加独立思考等级，防止冲突。
export function isModelThinkingEmbedded(agent, model) {
  const m = String(model || "").trim();
  if (!m) return false;
  const catalogEntry = findAgentCatalogEntry(agent, m);
  if (catalogEntry?.options?.thinking_embedded === true) return true;
  const platform = String(agent?.platform || "").trim().toLowerCase();
  const workerKey = String(agent?.worker_key || "").trim().toLowerCase();
  if (
    (EMBEDDED_THINKING_PLATFORMS.has(platform) || EMBEDDED_THINKING_PLATFORMS.has(workerKey)) &&
    EMBEDDED_THINKING_SUFFIX_RE.test(m)
  ) {
    return true;
  }
  return false;
}

export function thinkingChoiceId(level) {
  return typeof level === "string" ? level.trim() : String(level?.id || "").trim();
}

export function thinkingChoiceLabel(level) {
  if (typeof level === "string") return level;
  const raw = String(level?.label || level?.id || "").trim();
  if (isEn() && raw === "开" && String(level?.id || "").trim() === "true") return "On";
  if (isEn() && raw === "关" && String(level?.id || "").trim() === "false") return "Off";
  return raw;
}

function catalogThinkingChoices(entry) {
  const raw = entry?.thinking_values;
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const id = thinkingChoiceId(item);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(typeof item === "string" ? { id, label: id } : { id, label: thinkingChoiceLabel(item) || id });
  }
  return out;
}

function agentIsT3(agent) {
  const platform = String(agent?.platform || "").trim().toLowerCase();
  const key = String(agent?.worker_key || agent?.key || "").trim().toLowerCase();
  return platform === "t3" || key === "t3";
}

// 电脑 Worker 的思考选项优先来自所选模型的能力卡；
// 建议目录缺项时仅回退本 CLI 明确支持的安全原词并标注由终端确认。云端 Agent 仍用自己上报的等级。
export function resolveThinkingControlState(agent, selectedModel = "") {
  const model = String(selectedModel || "").trim();
  const selectModelFirst = tr("请先选择模型", "Select a model first");
  const notSupported = tr("该模型不支持思考等级", "Thinking level not supported for this model");
  const cliUnsupported = tr("该终端不支持传递思考等级", "This CLI does not support passing thinking levels");
  const suggestedHint = tr("建议档位，实际支持情况由终端确认", "Suggested levels; verified by the CLI");
  if (agent?.kind === "device-worker") {
    const isSuggested = isAgentSuggestedCatalog(agent);
    const targetId = model || (agentIsT3(agent) ? "" : String(agent.detected_model || "").trim());
    if (!targetId) {
      if (isSuggested) {
        const fallback = cliThinkingFallbackChoices(agent);
        if (fallback.length) {
          return { visible: true, supported: true, levels: fallback, suggested: true, reason: "", hint: suggestedHint };
        }
        return { visible: true, supported: false, levels: [], reason: cliUnsupported };
      }
      return { visible: true, supported: false, levels: [], reason: selectModelFirst };
    }
    const entry = findAgentCatalogEntry(agent, targetId);
    if (isModelThinkingEmbedded(agent, targetId)) {
      return { visible: true, supported: false, levels: [], embedded: true, reason: notSupported };
    }
    if (entry?.options?.thinking === false) {
      return { visible: true, supported: false, levels: [], reason: notSupported };
    }
    const levels = catalogThinkingChoices(entry);
    if (!levels.length) {
      if (isSuggested) {
        const fallback = cliThinkingFallbackChoices(agent);
        if (fallback.length) {
          return { visible: true, supported: true, levels: fallback, suggested: true, reason: "", hint: suggestedHint };
        }
        return { visible: true, supported: false, levels: [], reason: cliUnsupported };
      }
      return { visible: true, supported: false, levels: [], reason: notSupported };
    }
    return { visible: true, supported: true, levels, reason: "" };
  }
  if (!model) {
    return { visible: false, supported: false, levels: [], reason: selectModelFirst };
  }
  if (isModelThinkingEmbedded(agent, model)) {
    return {
      visible: false,
      supported: false,
      levels: [],
      embedded: true,
      reason: tr("该模型已内置思考档位", "Thinking level is built into this model"),
    };
  }
  const catalogEntry = findAgentCatalogEntry(agent, model);
  const unsupportedByCatalog = catalogEntry?.options?.thinking === false;
  const modelMap = agent?.metadata?.model_thinking;
  const perModel = modelMap && typeof modelMap === "object" && Array.isArray(modelMap[model]) ? modelMap[model] : null;
  if (unsupportedByCatalog || (perModel && perModel.length === 0)) {
    return { visible: true, supported: false, levels: [], reason: notSupported };
  }
  const catalogLevels = catalogThinkingChoices(catalogEntry);
  const levels = catalogLevels.length ? catalogLevels : (perModel?.length ? perModel : []);
  if (!levels.length) {
    return { visible: false, supported: false, levels: [], reason: "" };
  }
  return { visible: true, supported: true, levels, reason: "" };
}

export function renderThinkingSelect({
  selectId = "",
  name = "thinking_level",
  value = "",
  state,
  emptyLabel = null,
  agent = null,
  model = "",
  allowSavedExtended = undefined,
  conflictPlaceholder = false,
  incompatibleValue = "",
} = {}) {
  const effectiveEmpty = emptyLabel ?? tr("跟随默认", "Use default");
  const idAttr = selectId ? ` id="${escapeHtml(selectId)}"` : "";
  const rawCur = String(value || "").trim();
  const cur = rawCur === SAVED_THINKING_CONFLICT_VALUE ? "" : rawCur;
  const conflictLabelVal = String(incompatibleValue || cur || "").trim();
  if (!state?.visible) {
    return `<select name="${escapeHtml(name)}"${idAttr} disabled><option value="" selected>${escapeHtml(state?.reason || tr("请先选择模型", "Select a model first"))}</option></select>`;
  }
  if (!state.supported) {
    if (conflictPlaceholder && conflictLabelVal) {
      return `
        <select name="${escapeHtml(name)}"${idAttr}>
          <option value="${escapeHtml(SAVED_THINKING_CONFLICT_VALUE)}" disabled selected>${escapeHtml(conflictLabelVal)} (${escapeHtml(tr("原保存，当前目录不支持", "saved, not supported by current catalog"))})</option>
          <option value="">${escapeHtml(effectiveEmpty)}</option>
        </select>
      `;
    }
    return `<select name="${escapeHtml(name)}"${idAttr} disabled><option value="" selected>${escapeHtml(state.reason || tr("该模型不支持思考等级", "Thinking level not supported for this model"))}</option></select>`;
  }
  const options = state.levels.map((lv) => ({
    id: thinkingChoiceId(lv),
    label: thinkingChoiceLabel(lv) || thinkingChoiceId(lv),
  })).filter((lv) => lv.id);
  const inOptions = Boolean(cur && options.some((lv) => lv.id === cur));
  const keepCustomSaved = Boolean(
    cur &&
      !inOptions &&
      (allowSavedExtended !== undefined
        ? allowSavedExtended
        : agent
          ? isSavedCodexExtendedThinkingValue(agent, model, cur)
          : false)
  );
  const showConflict = Boolean(conflictPlaceholder && conflictLabelVal && !inOptions && !keepCustomSaved);
  const effectiveSelected = inOptions ? cur : "";
  return `
    <select name="${escapeHtml(name)}"${idAttr}>
      <option value="" ${!effectiveSelected && !keepCustomSaved && !showConflict ? "selected" : ""}>${escapeHtml(effectiveEmpty)}</option>
      ${options.map((lv) => `<option value="${escapeHtml(lv.id)}" ${effectiveSelected === lv.id ? "selected" : ""}>${escapeHtml(lv.label)}</option>`).join("")}
      ${keepCustomSaved ? `<option value="${escapeHtml(cur)}" selected>${escapeHtml(cur)} (${escapeHtml(tr("已保存，由终端确认", "saved, verified by CLI"))})</option>` : ""}
      ${showConflict ? `<option value="${escapeHtml(SAVED_THINKING_CONFLICT_VALUE)}" disabled selected>${escapeHtml(conflictLabelVal)} (${escapeHtml(tr("原保存，当前目录未确认", "saved, not confirmed by catalog"))})</option>` : ""}
    </select>
  `;
}

export function normalizeModelPickerEntries(rawOptions = []) {
  const out = [];
  const seen = new Set();
  for (const item of rawOptions) {
    const id = typeof item === "object" && item !== null ? String(item.id || item.model || "").trim() : String(item || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof item === "object" && item !== null ? String(item.label || "").trim() : "";
    out.push({ id, label });
  }
  return out;
}

// 权威/旧版有候选模型（卡非空）只渲染 <select> 下拉框；
// 建议目录（allowCustom=true）使用 <input list> + <datalist> 允许手填合法模型；空卡退回纯文本 <input>。
export function renderModelPicker({
  selectId,
  inputId,
  inputName,
  value = "",
  options = [],
  emptyLabel = null,
  allowCustom = false,
} = {}) {
  const effectiveEmpty = emptyLabel ?? tr("跟随工具默认", "Follow tool default");
  const entries = normalizeModelPickerEntries(options);
  const cur = String(value || "").trim();
  if (!entries.length) {
    return `<input id="${escapeHtml(inputId)}" type="text" name="${escapeHtml(inputName)}" value="${escapeHtml(cur)}" placeholder="${escapeHtml(effectiveEmpty)}" />`;
  }
  if (allowCustom) {
    const listId = `${selectId}-list`;
    return `<input id="${escapeHtml(inputId)}" type="text" name="${escapeHtml(inputName)}" list="${escapeHtml(listId)}" value="${escapeHtml(cur)}" placeholder="${escapeHtml(effectiveEmpty)}" autocomplete="off" /><datalist id="${escapeHtml(listId)}">${entries
      .map((m) => {
        const text = m.label && m.label !== m.id ? `${m.id} (${m.label})` : m.id;
        return `<option value="${escapeHtml(m.id)}" label="${escapeHtml(text)}"></option>`;
      })
      .join("")}</datalist>`;
  }
  const hasMatch = entries.some((m) => m.id === cur);
  const shown = hasMatch ? cur : "";
  return `
    <select id="${escapeHtml(selectId)}" name="${escapeHtml(inputName)}">
      <option value="" ${!shown ? "selected" : ""}>${escapeHtml(effectiveEmpty)}</option>
      ${entries
        .map((m) => {
          const text = m.label && m.label !== m.id ? `${m.id} (${m.label})` : m.id;
          return `<option value="${escapeHtml(m.id)}" ${shown === m.id ? "selected" : ""}>${escapeHtml(text)}</option>`;
        })
        .join("")}
    </select>
  `;
}

export function bindModelPicker({ root, selectId, inputId, onChange } = {}) {
  const selectEl = root?.querySelector?.(`#${selectId}`);
  const inputEl = root?.querySelector?.(`#${inputId}`);
  if (selectEl) {
    selectEl.addEventListener("change", (e) => {
      onChange?.(String(e.target?.value ?? ""));
    });
  }
  if (inputEl) {
    inputEl.addEventListener("input", (e) => {
      onChange?.(String(e.target?.value ?? ""));
    });
  }
}

export function renderAgentModelThinkingPair({
  agent = null,
  modelValue = "",
  thinkingValue = "",
  selectId,
  inputId,
  inputName,
  thinkingBoxId,
  thinkingSelectId,
  thinkingName,
  warnId,
  modelLabel = null,
  thinkingLabel = null,
  rowClass = "sch-step-model-row",
  conflictPlaceholder = false,
} = {}) {
  const en = isEn();
  const effectiveModelLabel = modelLabel ?? tr("模型（可选）", "Model (optional)");
  const effectiveThinkingLabel = thinkingLabel ?? tr("思考等级（可选）", "Thinking level (optional)");
  const curModel = String(modelValue || "").trim();
  const isDevice = agent?.kind === "device-worker";
  const hintModel = agent && !isDevice ? effectiveAgentModel(agent) : "";
  const emptyModelLabel = agent ? agentDefaultModelOptionLabel(agent) : tr("跟随默认", "Use default");
  const modelOptions = !agent
    ? normalizeModelPickerEntries([curModel])
    : normalizeModelPickerEntries(Array.isArray(agent.model_catalog) ? agent.model_catalog : []);
  const allowCustom = isAgentSuggestedCatalog(agent);
  const activeModel = isDevice ? (curModel || agentConfiguredModel(agent)) : (curModel || hintModel);
  const thinkingState = resolveThinkingControlState(agent, activeModel);
  const rawThinking = String(thinkingValue || "").trim();
  const selState = resolveThinkingSelectionState({
    agent,
    model: activeModel,
    value: rawThinking,
    state: thinkingState,
  });
  const emptyThinkingLabel = agent?.default_thinking
    ? en
      ? `Use default (${agent.default_thinking})`
      : `跟随默认（${agent.default_thinking}）`
    : tr("跟随默认", "Use default");
  const modelHint = formatModelCatalogHint(agent, curModel);
  const hintColor = modelHint.tone === "warning" ? "color:var(--warning);" : "";
  const showThinkingBox = Boolean(thinkingState.visible || selState.warning);

  return `
    <div class="${escapeHtml(rowClass)}">
      <div class="field">
        <label for="${escapeHtml(modelOptions.length && !allowCustom ? selectId : inputId)}" style="font-weight:550;color:var(--muted);font-size:11px">${escapeHtml(effectiveModelLabel)}</label>
        ${renderModelPicker({
          selectId,
          inputId,
          inputName,
          value: curModel,
          options: modelOptions,
          emptyLabel: emptyModelLabel,
          allowCustom,
        })}
        <div id="${escapeHtml(warnId)}" class="muted ${modelHint.text ? "" : "hidden"}" style="font-size:11px;${hintColor}margin-top:3px">${escapeHtml(modelHint.text)}</div>
      </div>
      <div id="${escapeHtml(thinkingBoxId)}" class="field ${showThinkingBox ? "" : "hidden"}">
        <label for="${escapeHtml(thinkingSelectId)}" style="font-weight:550;color:var(--muted);font-size:11px">${escapeHtml(effectiveThinkingLabel)}</label>
        ${renderThinkingSelect({
          selectId: thinkingSelectId,
          name: thinkingName,
          value: selState.value,
          state: thinkingState,
          emptyLabel: emptyThinkingLabel,
          agent,
          model: activeModel,
          allowSavedExtended: selState.savedAllowed,
          conflictPlaceholder: Boolean(conflictPlaceholder && selState.incompatibleValue && !thinkingState.embedded),
          incompatibleValue: selState.incompatibleValue,
        })}
        ${selState.warning ? `<div data-thinking-warning class="muted" style="font-size:11px;color:var(--warning);margin-top:3px">${escapeHtml(selState.warning)}</div>` : thinkingState.suggested && thinkingState.hint ? `<div class="muted" style="font-size:11px;margin-top:3px">${escapeHtml(thinkingState.hint)}</div>` : ""}
      </div>
    </div>
  `;
}

export function bindAgentModelThinkingPair({
  root,
  agent = null,
  selectId,
  inputId,
  thinkingBoxId,
  thinkingSelectId,
  thinkingName,
  warnId,
  thinkingLabel = null,
  initialThinking = "",
  onModelChange,
  onThinkingChange,
} = {}) {
  const effectiveThinkingLabel = thinkingLabel ?? tr("思考等级（可选）", "Thinking level (optional)");
  let thinkingDraft = String(initialThinking || "").trim();
  if (thinkingDraft === SAVED_THINKING_CONFLICT_VALUE) thinkingDraft = "";
  let thinkingWarning = "";
  const isDevice = agent?.kind === "device-worker";
  const emptyThinkingLabel = agent?.default_thinking
    ? isEn()
      ? `Use default (${agent.default_thinking})`
      : `跟随默认（${agent.default_thinking}）`
    : tr("跟随默认", "Use default");

  const bindThinkingSelect = () => {
    root?.querySelector?.(`#${thinkingSelectId}`)?.addEventListener("change", (e) => {
      const nextVal = String(e.target?.value ?? "").trim();
      if (nextVal === SAVED_THINKING_CONFLICT_VALUE) return;
      thinkingDraft = nextVal;
      thinkingWarning = "";
      root?.querySelector?.(`#${thinkingBoxId} [data-thinking-warning]`)?.remove?.();
      onThinkingChange?.(thinkingDraft);
    });
  };

  bindModelPicker({
    root,
    selectId,
    inputId,
    onChange: (rawVal) => {
      const m = String(rawVal ?? "").trim();
      onModelChange?.(m);

      const warnEl = root?.querySelector?.(`#${warnId}`);
      if (warnEl) {
        const hint = formatModelCatalogHint(agent, m);
        warnEl.textContent = hint.text;
        if (warnEl.style) warnEl.style.color = hint.tone === "warning" ? "var(--warning)" : "";
        warnEl.classList?.toggle("hidden", !hint.text);
      }

      const tBox = root?.querySelector?.(`#${thinkingBoxId}`);
      if (tBox) {
        const curSel = root?.querySelector?.(`#${thinkingSelectId}`);
        if (curSel && !curSel.disabled) {
          const curVal = String(curSel.value ?? "").trim();
          if (curVal !== SAVED_THINKING_CONFLICT_VALUE) thinkingDraft = curVal;
        }
        const activeModel = isDevice
          ? (m || agentConfiguredModel(agent))
          : (m || (agent ? effectiveAgentModel(agent) : ""));
        const nextState = resolveThinkingControlState(agent, activeModel);
        const selState = resolveThinkingSelectionState({
          agent,
          model: activeModel,
          value: thinkingDraft,
          state: nextState,
        });
        if (thinkingDraft && !selState.valid) {
          thinkingWarning = selState.warning;
          thinkingDraft = "";
        } else {
          thinkingWarning = "";
        }
        onThinkingChange?.(thinkingDraft);
        tBox.classList?.toggle("hidden", !nextState.visible && !thinkingWarning);
        tBox.innerHTML = `
          <label for="${escapeHtml(thinkingSelectId)}" style="font-weight:550;color:var(--muted);font-size:11px">${escapeHtml(effectiveThinkingLabel)}</label>
          ${renderThinkingSelect({
            selectId: thinkingSelectId,
            name: thinkingName,
            value: selState.value,
            state: nextState,
            emptyLabel: emptyThinkingLabel,
            agent,
            model: activeModel,
            allowSavedExtended: selState.savedAllowed,
          })}
          ${thinkingWarning ? `<div data-thinking-warning class="muted" style="font-size:11px;color:var(--warning);margin-top:3px">${escapeHtml(thinkingWarning)}</div>` : nextState.suggested && nextState.hint ? `<div class="muted" style="font-size:11px;margin-top:3px">${escapeHtml(nextState.hint)}</div>` : ""}
        `;
        bindThinkingSelect();
      }
    },
  });

  bindThinkingSelect();
}

// 共享快捷命令动态参数表单渲染（供 dispatch-modal.js 与 schedule-form.js 复用）。
export function renderScriptInputsFields(
  agent,
  values = {},
  {
    namePrefix = "script_input__",
    stepIndex = null,
    allowFromBinding = false,
    emptyText = null,
    headerText = null,
  } = {}
) {
  if (!isScriptAgent(agent)) return { isScript: false, html: "" };
  const effectiveEmptyText =
    emptyText ??
    tr(
      "此快捷命令无需参数，零 Token 直跑；点击「立即运行」即可执行。",
      'This shortcut takes no parameters and runs directly with zero tokens. Click "Run now" to execute.'
    );
  const effectiveHeaderText =
    headerText ??
    tr("快捷命令参数（按白名单校验 · 零 shell 传参）", "Shortcut parameters (schema-validated · shell-free)");
  const schema = agent.args_schema && typeof agent.args_schema === "object" ? agent.args_schema : {};
  const entries = Object.entries(schema);
  const vals = values && typeof values === "object" && !Array.isArray(values) ? values : {};
  const hasStepIdx = Number.isInteger(stepIndex) && stepIndex >= 0;

  if (!entries.length) {
    return {
      isScript: true,
      html: `<div class="card" style="padding:10px 12px;background:var(--bg);font-size:12px">${escapeHtml(effectiveEmptyText)}</div>`,
    };
  }

  return {
    isScript: true,
    html: `<div class="card stack-sm" style="padding:12px;background:var(--bg)" ${hasStepIdx ? `data-sch-step-inputs-box="${stepIndex}"` : ""}>
      <div style="font-size:12px;font-weight:600">${escapeHtml(effectiveHeaderText)}</div>
      ${entries
        .map(([name, spec]) => {
          const fieldName = `${namePrefix}${name}`;
          const label = spec?.description ? `${name} — ${spec.description}` : name;
          const reqMark = spec?.required ? " *" : "";
          const reqAttr = !allowFromBinding && spec?.required ? "required" : "";
          const hasOwn = Object.prototype.hasOwnProperty.call(vals, name) && vals[name] !== undefined;
          const curVal = hasOwn ? vals[name] : spec?.default;
          const isFromVal = Boolean(
            allowFromBinding &&
              hasOwn &&
              vals[name] &&
              typeof vals[name] === "object" &&
              !Array.isArray(vals[name]) &&
              typeof vals[name].$from === "string"
          );
          const stepInputAttrs = hasStepIdx
            ? `data-sch-step-input="${stepIndex}" data-sch-input-name="${escapeHtml(name)}"`
            : "";

          if (isFromVal) {
            return `<div class="field" style="gap:4px">
              <div class="row-between" style="gap:6px">
                <span>${escapeHtml(label)}${reqMark} <span class="tag-subtle">${tr("$from 动态绑定", "$from binding")}</span></span>
                <button type="button" class="btn btn-ghost btn-sm" style="padding:1px 6px;font-size:11px" data-sch-step-input-toggle-from="${stepIndex}:${escapeHtml(name)}">${tr("切回静态值", "Switch to static")}</button>
              </div>
              <input
                type="text"
                class="mono"
                name="${escapeHtml(fieldName)}"
                ${stepInputAttrs}
                data-sch-input-mode="from"
                value="${escapeHtml(vals[name].$from)}"
                placeholder="${tr("trigger.payload.shift 或 steps.0.data.date", "trigger.payload.shift or steps.0.data.date")}"
              />
            </div>`;
          }

          const fromToggleBtn =
            allowFromBinding && hasStepIdx
              ? `<button type="button" class="btn btn-ghost btn-sm" style="padding:1px 6px;font-size:11px;margin-left:auto" data-sch-step-input-toggle-from="${stepIndex}:${escapeHtml(name)}">${tr("绑定 $from", "Bind $from")}</button>`
              : "";

          if (spec?.type === "boolean") {
            const checked = curVal === true ? "checked" : "";
            return `<div class="row-between" style="gap:8px;font-size:13px">
              <label class="row" style="gap:8px;flex:1">
                <input type="checkbox" name="${escapeHtml(fieldName)}" ${stepInputAttrs} data-sch-input-type="boolean" value="1" ${checked} />
                <span>${escapeHtml(label)}</span>
              </label>
              ${fromToggleBtn}
            </div>`;
          }
          if (Array.isArray(spec?.enum) && spec.enum.length > 0) {
            return `<label class="field">
              <div class="row-between" style="gap:6px">
                <span>${escapeHtml(label)}${reqMark}</span>
                ${fromToggleBtn}
              </div>
              <select name="${escapeHtml(fieldName)}" ${stepInputAttrs} data-sch-input-type="${escapeHtml(spec?.type || "string")}" ${reqAttr}>
                ${!spec?.required ? `<option value="">${tr("（不指定）", "(Not set)")}</option>` : ""}
                ${spec.enum
                  .map(
                    (opt) =>
                      `<option value="${escapeHtml(String(opt))}" ${curVal === opt ? "selected" : ""}>${escapeHtml(String(opt))}</option>`
                  )
                  .join("")}
              </select>
            </label>`;
          }
          const isNum = spec?.type === "integer" || spec?.type === "number";
          const defVal = curVal !== undefined && curVal !== null ? String(curVal) : "";
          return `<label class="field">
            <div class="row-between" style="gap:6px">
              <span>${escapeHtml(label)}${reqMark}</span>
              ${fromToggleBtn}
            </div>
            <input
              type="${isNum ? "number" : "text"}"
              name="${escapeHtml(fieldName)}"
              ${stepInputAttrs}
              data-sch-input-type="${escapeHtml(spec?.type || "string")}"
              value="${escapeHtml(defVal)}"
              ${isNum && spec?.type === "integer" ? 'step="1"' : ""}
              ${reqAttr}
            />
          </label>`;
        })
        .join("")}
    </div>`,
  };
}

const FAILURE_LABELS_WEB = {
  quota_exhausted: "额度阻塞",
  rate_limited: "暂时限流",
  auth_expired: "需重新登录",
  provider_error: "服务暂不可用",
  task_error: "执行失败",
  unknown: "执行失败",
};

const FAILURE_LABELS_WEB_EN = {
  quota_exhausted: "Quota Blocked",
  rate_limited: "Rate-Limited",
  auth_expired: "Re-auth Required",
  provider_error: "Provider Unavailable",
  task_error: "Execution Failed",
  unknown: "Execution Failed",
};

export function formatResetShort(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "";
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${min}`;
}

export function formatCooldownLabel(cd) {
  if (!cd || typeof cd !== "object") return "";
  const en = isEn();
  const provider = String(cd.provider || "*").trim() || "*";
  const cls = String(cd.error_class || "").trim().toLowerCase();
  if (cls === "auth_expired") return en ? `${provider} auth expired` : `${provider} 登录已过期`;
  const kind = cls === "rate_limited" ? (en ? "rate-limit" : "限流") : (en ? "quota" : "额度");
  const until = cd.reset_at ? formatResetShort(cd.reset_at) : "";
  if (until) return en ? `${provider} ${kind} cooldown until ${until}` : `${provider} ${kind}冷却至 ${until}`;
  return en ? `${provider} ${kind} cooling down` : `${provider} ${kind}冷却中`;
}

// 读取任务结构化失败视图（优先 Hub 派生 failure，回退 receipt.meta，零构建浏览器纯辅助）。
export function getTaskFailureInfo(task) {
  if (!task || typeof task !== "object") return null;
  const en = isEn();
  const f = task.failure && typeof task.failure === "object" ? task.failure : null;
  const meta = task.receipt?.meta && typeof task.receipt.meta === "object" ? task.receipt.meta : null;
  const rawClass = String(f?.error_class || meta?.error_class || "").trim().toLowerCase();
  const isFailed = task.state === "failed" || task.state === "rejected";
  if (!rawClass && !isFailed) return null;
  const errorClass = rawClass in FAILURE_LABELS_WEB ? rawClass : "unknown";
  const errorProvider = String(f?.error_provider || meta?.error_provider || "").trim();
  const resetAt = f?.reset_at || meta?.reset_at || null;
  const errorText = String(f?.error_text ?? meta?.error_text ?? "").trim();
  const label = en
    ? FAILURE_LABELS_WEB_EN[errorClass] || "Execution Failed"
    : String(f?.label || FAILURE_LABELS_WEB[errorClass] || "执行失败");
  const isCapacityBlocked = errorClass === "quota_exhausted" || errorClass === "rate_limited";
  const isAuthExpired = errorClass === "auth_expired";
  let summary = en ? "" : String(f?.summary || "").trim();
  if (!summary) {
    const provPart = errorProvider ? (en ? ` (${errorProvider})` : `（${errorProvider}）`) : "";
    const resetPart = resetAt ? formatResetShort(resetAt) : "";
    if (errorClass === "quota_exhausted") {
      summary = en
        ? `Quota blocked${provPart}${resetPart ? `, expected recovery ${resetPart}` : "; wait for quota reset or switch model"}`
        : `额度阻塞${provPart}${resetPart ? `，预计 ${resetPart} 恢复` : "，请等待额度重置或切换其他模型"}`;
    } else if (errorClass === "rate_limited") {
      summary = en
        ? `Rate-limited${provPart}${resetPart ? `, expected recovery ${resetPart}` : "; please try again shortly"}`
        : `暂时限流${provPart}${resetPart ? `，预计 ${resetPart} 恢复` : "，请稍后再试"}`;
    } else if (errorClass === "auth_expired") {
      summary = en
        ? `Auth expired${provPart}; please re-authenticate on the host machine`
        : `登录已过期${provPart}，请在本机重新登录或授权`;
    } else {
      summary = String(
        task.error_message || (task.state === "rejected" ? tr("审批被拒绝", "Approval denied") : tr("执行失败", "Execution failed"))
      ).trim();
    }
  }
  return {
    error_class: errorClass,
    error_provider: errorProvider,
    reset_at: resetAt,
    error_text: errorText,
    label,
    summary,
    leader_hint: String(f?.leader_hint || "").trim(),
    isCapacityBlocked,
    isAuthExpired,
  };
}
