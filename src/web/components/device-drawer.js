// 设备详情抽屉（Issue #310 Phase 1 重设计）：
// 顶部：电脑级工作区根目录（默认 ~/a2a-workspace / 自定义 / 关闭）
// 中部：工具矩阵（顶部「全部启用」，含图标与状态、启用开关、更多展开；「执行前问我」仅在固定脚本展开项中提供）
// 底部：Mac iMessage 唤醒（仅 macOS）、健康自检（Doctor）、暂停/恢复/移除设备
// 安全边界：仅下发 imessage / device_workspace_root / worker_workspace_root / worker_transcript_excerpts 白名单字段，绝不暴露或编辑 EXEC_CONTROL_KEYS。
import { resolveDeviceConnectionStatus } from "../agent-view-model.js";
import { api } from "../api.js";
import { agentAvatar, deviceAvatar, uiIcon } from "../icons.js";
import { isEn, localizeHubSystemText, tr } from "../i18n.js";
import { getDeviceById, registerUiModule, requestModalReset, setState, store } from "../state.js";
import { bindBackdropClose, escapeHtml, formatRelativeTime, isScriptAgent, showToast } from "../utils.js";

function settingsErrorText(code) {
  const map = isEn()
    ? {
        invalid_payload: "Invalid settings format",
        invalid_workspace_root: "Invalid directory path",
        missing_path: "Please enter a directory path",
        env_var_forbidden: "Environment variables are not allowed in the path",
        relative_path_forbidden: "Path must be absolute or start with ~/ and cannot contain ..",
        path_not_found: "Directory does not exist",
        path_not_directory: "Path is not a directory",
        path_inaccessible: "Directory is not accessible",
        path_realpath_failed: "Could not resolve the real directory path",
        trailing_symlink_forbidden: "Symlink directories are not allowed",
        root_forbidden: "Filesystem root cannot be used",
        home_forbidden: "Home directory itself cannot be used — choose a subfolder instead",
        t3_trusted_override: "A T3 trusted folders list exists on this device and takes precedence",
        worker_not_found: "Local worker not found",
        not_t3_worker: "This tool does not support execution excerpts",
        transcript_excerpts_unsupported: "This tool does not support execution excerpts",
        device_upgrade_required: "This device client is outdated; run `ah update` on that computer first",
        device_offline: "Device is offline; reconnect to apply changes",
        write_failed: "Failed to write local config",
        apply_failed: "Failed to apply device settings",
      }
    : {
        invalid_payload: "设置参数格式不合法",
        invalid_workspace_root: "目录路径不合法",
        missing_path: "请填写目录路径",
        env_var_forbidden: "路径不能含环境变量",
        relative_path_forbidden: "路径必须是绝对路径或以 ~/ 开头，且不能含 ..",
        path_not_found: "目录不存在",
        path_not_directory: "不是目录",
        path_inaccessible: "目录不可访问",
        path_realpath_failed: "无法解析目录真实路径",
        trailing_symlink_forbidden: "目录是符号链接，已拒绝",
        root_forbidden: "不能使用文件系统根目录",
        home_forbidden: "不能使用用户主目录本身，请选其下的子目录",
        t3_trusted_override: "该电脑存在 T3 可信清单，它优先于根目录",
        worker_not_found: "找不到指定的本机 Worker",
        not_t3_worker: "该工具不支持执行过程留痕设置",
        transcript_excerpts_unsupported: "该工具不支持执行过程留痕设置",
        device_upgrade_required: "该电脑客户端版本较旧，请先在该电脑运行 ah update 升级",
        device_offline: "设备当前离线，请上线后重试",
        write_failed: "写入本机配置失败",
        apply_failed: "应用设备设置失败",
      };
  return map[code] || "";
}

function doctorLevelMeta(levelKey) {
  const map = isEn()
    ? {
        OK: { label: "OK", cls: "pill-success" },
        INFO: { label: "Info", cls: "" },
        WARN: { label: "Warn", cls: "pill-warning" },
        FAIL: { label: "Error", cls: "pill-danger" },
      }
    : {
        OK: { label: "正常", cls: "pill-success" },
        INFO: { label: "提示", cls: "" },
        WARN: { label: "告警", cls: "pill-warning" },
        FAIL: { label: "异常", cls: "pill-danger" },
      };
  return map[levelKey] || map.INFO;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let cachedDoctorByDevice = new Map();
let doctorFetchSeq = 0;
let expandedWorkerKeys = new Set();
let lastRenderedDeviceId = "";

export function clearDeviceDrawerCache() {
  cachedDoctorByDevice = new Map();
  expandedWorkerKeys = new Set();
  lastRenderedDeviceId = "";
  doctorFetchSeq += 1;
}

function formatSettingsApplyStatus(applied) {
  if (!applied || typeof applied !== "object") return "";
  const en = isEn();
  const when = applied.at ? formatRelativeTime(applied.at) : tr("刚刚", "just now");
  if (applied.ok) return en ? `Last applied (${when}): active` : `最近一次保存（${when}）：已生效`;
  const reason = settingsErrorText(applied.code) || applied.message || applied.code || tr("未知原因", "Unknown error");
  return en
    ? `Last applied (${when}): <span style="color:var(--danger)">not applied</span> · ${escapeHtml(reason)}`
    : `最近一次保存（${when}）：<span style="color:var(--danger)">未生效</span> · ${escapeHtml(reason)}`;
}

function parseTargetsInput(raw) {
  return String(raw || "")
    .split(/[\r\n,;，；]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function isMacDevice(dev) {
  const cap = dev?.capabilities && typeof dev.capabilities === "object" ? dev.capabilities : null;
  if (cap?.imessage_config && typeof cap.imessage_config.supported === "boolean") {
    return cap.imessage_config.supported;
  }
  return dev?.platform === "darwin" || /darwin|mac/i.test(String(dev?.os_info || ""));
}

function resolveDeviceTranscriptSource(w) {
  if (!w || typeof w !== "object" || isScriptAgent(w)) return "";
  const key = String(w.worker_key || "").trim().toLowerCase();
  const platform = String(w.platform || "").trim().toLowerCase();
  const preset = String(w.preset || "").trim().toLowerCase();
  if (key === "t3" || platform === "t3" || preset === "t3") return "t3";
  if (platform) {
    if (platform === "claude-code" || platform === "claude") return "claude";
    if (platform === "codex") return "codex";
    return "";
  }
  if (key === "claude" || preset === "claude") return "claude";
  if (key === "codex" || preset === "codex") return "codex";
  return "";
}

function deviceSupportsTranscriptSource(cap, source) {
  if (cap?.supports_worker_transcript_toggle !== true) return false;
  if (!source || source === "t3") return true;
  return Array.isArray(cap?.transcript_excerpts_sources) && cap.transcript_excerpts_sources.includes(source);
}

function supportsTranscriptDeviceWorker(w, cap = null) {
  if (!w || typeof w !== "object" || isScriptAgent(w)) return false;
  if (typeof w.metadata?.save_transcript_excerpts === "boolean") return true;
  if (cap?.supports_worker_transcript_toggle === true) return false;
  return Boolean(resolveDeviceTranscriptSource(w));
}

function loginWarningByCli(report) {
  const out = new Map();
  const checks = Array.isArray(report?.checks) ? report.checks : [];
  for (const ck of checks) {
    if (ck?.category === "login" && ck?.code === "login_required" && ck?.cli) {
      out.set(String(ck.cli).toLowerCase(), localizeHubSystemText(ck.message || ""));
    }
  }
  return out;
}

function resolveWorkerStatusBadge(w, loginWarnings) {
  if (isScriptAgent(w)) {
    return {
      text: tr("快捷命令", "Script"),
      cls: "",
      title: tr("本机固定快捷命令", "Local fixed script shortcut"),
    };
  }
  const cmdErr = String(w.command_error || w.metadata?.command_error || "").trim();
  if (cmdErr || w.metadata?.local_missing === true) {
    return {
      text: tr("本机找不到", "Not found"),
      cls: "pill-danger",
      title: cmdErr || tr("本机未检测到可执行文件", "Executable not found on this device"),
    };
  }
  const source = resolveDeviceTranscriptSource(w);
  if ((source === "claude" || source === "codex") && loginWarnings.has(source)) {
    return {
      text: tr("需本机登录", "Sign-in required"),
      cls: "pill-warning",
      title: loginWarnings.get(source),
    };
  }
  return {
    text: tr("可用", "Ready"),
    cls: "pill-success",
    title: "",
  };
}

function renderDoctorBody(report, { loading = false, error = "" } = {}) {
  const en = isEn();
  if (loading && !report) {
  return `<div class="muted" style="font-size:12px">${tr("正在加载设备自检报告…", "Loading health check report…")}</div>`;
  }
  if (error) {
  return `<div class="error-banner" style="font-size:12px">${escapeHtml(error)}</div>`;
  }
  if (!report) {
  return `<div class="muted" style="font-size:12px">${tr("暂无自检报告。设备上线后会自动上报一次，也可点击右上角「立即重新自检」。", "No health report yet. The device reports automatically once online, or click Run check now above.")}</div>`;
  }
  const summary = report.summary || { ok: 0, info: 0, warn: 0, fail: 0 };
  const checks = Array.isArray(report.checks) ? report.checks : [];
  const reportedWhen = report.checked_at || report.reported_at || report.generated_at;
  return `
    <div class="row" style="gap:6px;flex-wrap:wrap;margin-bottom:8px">
      <span class="pill pill-success">${en ? `OK ${Number(summary.ok || 0)}` : `正常 ${Number(summary.ok || 0)}`}</span>
      <span class="pill">${en ? `Info ${Number(summary.info || 0)}` : `提示 ${Number(summary.info || 0)}`}</span>
      <span class="pill ${Number(summary.warn || 0) > 0 ? "pill-warning" : ""}">${en ? `Warn ${Number(summary.warn || 0)}` : `告警 ${Number(summary.warn || 0)}`}</span>
      <span class="pill ${Number(summary.fail || 0) > 0 ? "pill-danger" : ""}">${en ? `Error ${Number(summary.fail || 0)}` : `异常 ${Number(summary.fail || 0)}`}</span>
      ${reportedWhen ? `<span class="muted" style="font-size:11px;margin-left:auto">${en ? `Updated ${escapeHtml(formatRelativeTime(reportedWhen))}` : `更新于 ${escapeHtml(formatRelativeTime(reportedWhen))}`}</span>` : ""}
    </div>
    ${
      checks.length
        ? `<div class="stack-sm">
            ${checks
              .map((c) => {
                const levelKey = String(c.level || "INFO").trim().toUpperCase();
                const meta = doctorLevelMeta(levelKey);
  return `<div class="row" style="align-items:flex-start;gap:8px;font-size:12px;padding:6px 8px;border:1px solid var(--border);border-radius:6px"${c.category ? ` data-doctor-category="${escapeHtml(c.category)}"` : ""}${c.code ? ` data-doctor-code="${escapeHtml(c.code)}"` : ""}>
                  <span class="pill ${meta.cls}" style="flex-shrink:0">${escapeHtml(meta.label)}</span>
                  <span style="word-break:break-word">${escapeHtml(localizeHubSystemText(c.message || ""))}</span>
                </div>`;
              })
              .join("")}
          </div>`
        : `<div class="muted" style="font-size:12px">${tr("无详细检查项。", "No detailed check items.")}</div>`
    }
  `;
}

function renderDeviceWorkspaceCard(dev, cap) {
  const dws = cap?.device_workspace_state && typeof cap.device_workspace_state === "object"
    ? cap.device_workspace_state
    : { root_mode: "default", root_path: "~/a2a-workspace", suggestions: [] };
  const mode = dws.root_mode || "default";
  const customVal = mode === "custom" ? (dws.configured_path || dws.root_path || "") : (dws.root_path || "");
  const defaultLabel = mode === "default" && dws.root_path
    ? (isEn() ? `Default (${dws.root_path})` : `默认（${dws.root_path}）`)
    : tr("默认（~/a2a-workspace）", "Default (~/a2a-workspace)");
  const canEdit = Boolean(dev.online);
  const dis = canEdit ? "" : "disabled";
  const suggestions = Array.isArray(dws.suggestions) ? dws.suggestions : [];

  return `
    <section class="stack-sm card" style="padding:12px;margin-bottom:14px;background:var(--bg)" data-device-workspace-section>
      <div class="row-between" style="gap:8px;flex-wrap:wrap">
        <h3 style="margin:0;font-size:14px">${tr("默认工作区根目录", "Default Workspace Root")}</h3>
        <span class="muted" style="font-size:11px">${canEdit ? tr("可远程保存", "Remote editable") : tr("设备离线，暂只读", "Offline (read-only)")}</span>
      </div>
      <div class="muted" style="font-size:12px">${tr(
        "本机所有未单独覆盖的工具都会继承此目录；默认使用 ~/a2a-workspace，避开系统文稿权限弹窗。",
        "All tools without a per-tool override inherit this folder; defaults to ~/a2a-workspace to avoid OS Documents permission prompts."
      )}</div>
      <div class="stack-sm">
        <select id="dev-ws-mode" ${dis}>
          <option value="default" ${mode === "default" ? "selected" : ""}>${escapeHtml(defaultLabel)}</option>
          <option value="custom" ${mode === "custom" ? "selected" : ""}>${tr("自定义目录…", "Custom directory…")}</option>
          <option value="disabled" ${mode === "disabled" ? "selected" : ""}>${tr("关闭默认工作区", "Disable default workspace")}</option>
        </select>
        <input
          type="text"
          id="dev-ws-path"
          list="dev-ws-suggest"
          value="${escapeHtml(customVal)}"
          placeholder="${tr("~/Projects 或 /Users/you/code", "~/Projects or /path/to/code")}"
          ${dis}
          style="${mode === "custom" ? "" : "display:none"}"
        />
        <datalist id="dev-ws-suggest">
          ${suggestions.map((p) => `<option value="${escapeHtml(p)}"></option>`).join("")}
        </datalist>
      </div>
      ${
        !canEdit
          ? `<div class="muted" style="font-size:11px">${tr("设备当前离线，上线后可修改工作区根目录。", "Device is offline; reconnect to change the workspace root.")}</div>`
          : ""
      }
      <div class="row-between" style="gap:8px;flex-wrap:wrap">
        <div class="muted" style="font-size:11px" id="device-settings-apply-status">${formatSettingsApplyStatus(cap.settings_apply)}</div>
        <button type="button" class="btn btn-primary btn-sm" id="dev-ws-save-btn" ${dis}>${tr("保存目录", "Save folder")}</button>
      </div>
    </section>
  `;
}

function renderToolMoreSection(w, { dev, cap }) {
  const isScript = isScriptAgent(w);
  const wk = String(w.worker_key || "");
  const isOnline = Boolean(dev.online);
  if (isScript) {
    const localLocked = w.metadata?.local_approval_policy === "always";
    const askAlways = localLocked || w.approval_policy === "always";
    return `
      <div class="dev-tool-more stack-sm" data-tool-more-body="${escapeHtml(wk)}">
        <div class="row-between" style="gap:8px;flex-wrap:wrap" data-script-approval-row="${escapeHtml(wk)}">
          <div style="min-width:0">
            <div style="font-size:12px;font-weight:550">${tr("执行前问我", "Ask before running")}</div>
            <div class="muted" style="font-size:11px">${
              localLocked
                ? tr("本机 workers.json 规则要求每次执行前确认", "Required by local workers.json rule")
                : tr("适用于修改、重启、外发等有副作用的固定脚本（离线同样生效）", "Recommended for scripts with side effects like writes, restarts, or sends (works offline)")
            }</div>
          </div>
          <label class="dev-tool-switch" title="${localLocked ? tr("本机规则要求每次执行前确认", "Required by local workers.json rule") : tr("保存在中台，离线同样生效", "Stored on Hub; works offline")}">
            <input
              type="checkbox"
              data-agent-approval-toggle="${escapeHtml(w.id)}"
              data-worker-key="${escapeHtml(wk)}"
              ${askAlways ? "checked" : ""}
              ${localLocked ? "disabled" : ""}
            />
            <span>${localLocked ? tr("本机规则要求", "Local rule") : askAlways ? tr("已开启", "On") : tr("已关闭", "Off")}</span>
          </label>
        </div>
        <div class="row-between" style="gap:8px;flex-wrap:wrap;padding-top:8px;border-top:1px dashed var(--border)">
          <span class="muted" style="font-size:11px">${tr("快捷命令不使用模型、工作区或执行过程留痕。", "Script shortcuts do not use models, workspaces, or execution excerpts.")}</span>
          <button type="button" class="btn btn-secondary btn-sm" data-open-agent-drawer="${escapeHtml(w.id)}">${tr("打开详情", "Open details")}</button>
        </div>
      </div>
    `;
  }

  const legacyHubApproval = w.approval_policy === "always";
  const legacyLocalApproval = w.metadata?.local_approval_policy === "always";
  const legacyApprovalBlock = legacyHubApproval || legacyLocalApproval
    ? `<div class="row-between" style="gap:8px;flex-wrap:wrap;padding-bottom:8px;border-bottom:1px dashed var(--border)" data-ai-legacy-approval-row="${escapeHtml(wk)}">
        <div style="min-width:0">
          <div style="font-size:12px;font-weight:550;color:var(--warn, #b26a00)">${tr("当前处于「每次执行前确认」状态", "Pre-run approval is active")}</div>
          <div class="muted" style="font-size:11px">${
            legacyHubApproval && legacyLocalApproval
              ? tr("中台与本机 workers.json 均开启了执行前确认；可先关闭中台设置，并清理本机 workers.json 的 approval_policy。", "Both Hub and local workers.json require approval; clear Hub first and remove approval_policy in local workers.json.")
              : legacyHubApproval
                ? tr("AI 工具默认直接执行（「执行前问我」仅针对固定脚本）；点击右侧按钮即可恢复。", "AI tools run directly by default (pre-run approval is for fixed scripts). Click to restore.")
                : tr("本机 workers.json 配置了执行前确认规则；如需取消请在该电脑 workers.json 中移除 approval_policy。", "Local workers.json requires pre-run approval; remove approval_policy on that computer to disable.")
          }</div>
        </div>
        ${legacyHubApproval ? `<button type="button" class="btn btn-secondary btn-sm" data-agent-reset-approval="${escapeHtml(w.id)}">${tr("恢复直接执行", "Restore direct run")}</button>` : ""}
      </div>`
    : "";

  const wsState = w.metadata?.workspace_state || { root_mode: "inherit", inherited: true, root_path: "", suggestions: [] };
  const overriddenByT3 = Boolean(wsState.trusted_override);
  const wsMode = wsState.inherited ? "inherit" : (wsState.root_mode || "inherit");
  const wsCustomVal = wsMode === "custom" ? (wsState.configured_path || wsState.root_path || "") : (wsState.root_path || "");
  const wsSuggestions = Array.isArray(wsState.suggestions) ? wsState.suggestions : [];
  const canEditWs = isOnline && !overriddenByT3;

  const showTranscript = supportsTranscriptDeviceWorker(w, cap);
  const transcriptSource = resolveDeviceTranscriptSource(w);
  const transcriptVal = w.metadata?.save_transcript_excerpts;
  const hasTranscriptBool = typeof transcriptVal === "boolean";
  const supportsTranscriptToggle = deviceSupportsTranscriptSource(cap, transcriptSource);
  const canToggleTranscript = Boolean(isOnline && supportsTranscriptToggle && wk && hasTranscriptBool);

  const transcriptHint = !isOnline
    ? tr("设备离线，上线后可调整", "Device offline; adjust after reconnect")
    : !supportsTranscriptToggle
      ? tr("需先在该电脑运行 ah update 升级", "Run `ah update` on this computer first")
      : transcriptSource === "t3"
        ? tr("默认开启 · 阶段文字可能包含业务信息（已脱敏）", "On by default · phase text may include business information (redacted)")
        : tr("默认关闭 · 阶段文字可能包含业务信息（已脱敏）", "Off by default · phase text may include business information (redacted)");
  const platformKey = String(w.platform || wk || "").trim().toLowerCase();
  const showLocalUpgradeNotice = platformKey === "claude" || platformKey === "claude-code" || platformKey === "codex";

  return `
    <div class="dev-tool-more stack-sm" data-tool-more-body="${escapeHtml(wk)}">
      ${legacyApprovalBlock}
      <div class="stack-sm">
        <div class="row-between" style="gap:8px;flex-wrap:wrap">
          <strong style="font-size:12px">${tr("工作区目录覆盖", "Workspace root override")}</strong>
          ${overriddenByT3 ? `<span class="pill pill-warning">${tr("由 T3 清单决定", "Managed by T3 list")}</span>` : ""}
        </div>
        ${
          overriddenByT3
            ? `<div class="muted" style="font-size:11px">${tr("该电脑存在 T3 trusted-folders.json，目录列表由 T3 清单决定。", "A T3 trusted-folders.json exists on this device and overrides the workspace root.")}</div>`
            : `<div class="stack-sm">
                <select data-worker-ws-mode="${escapeHtml(wk)}" ${canEditWs ? "" : "disabled"}>
                  <option value="inherit" ${wsMode === "inherit" ? "selected" : ""}>${tr("继承电脑默认根目录", "Inherit computer default")}</option>
                  <option value="default" ${wsMode === "default" ? "selected" : ""}>${tr("默认（~/a2a-workspace）", "Default (~/a2a-workspace)")}</option>
                  <option value="custom" ${wsMode === "custom" ? "selected" : ""}>${tr("自定义目录…", "Custom directory…")}</option>
                  <option value="disabled" ${wsMode === "disabled" ? "selected" : ""}>${tr("关闭工作区", "Disable workspaces")}</option>
                </select>
                <input
                  type="text"
                  data-worker-ws-path="${escapeHtml(wk)}"
                  list="worker-ws-suggest-${escapeHtml(wk)}"
                  value="${escapeHtml(wsCustomVal)}"
                  placeholder="${tr("~/Projects 或 /path/to/dir", "~/Projects or /path/to/dir")}"
                  ${canEditWs ? "" : "disabled"}
                  style="${wsMode === "custom" ? "" : "display:none"}"
                />
                <datalist id="worker-ws-suggest-${escapeHtml(wk)}">
                  ${wsSuggestions.map((p) => `<option value="${escapeHtml(p)}"></option>`).join("")}
                </datalist>
                <div class="row-between" style="gap:8px">
                  <span class="muted" style="font-size:11px" data-worker-ws-status="${escapeHtml(wk)}">${isOnline ? "" : tr("设备离线，暂只读", "Offline (read-only)")}</span>
                  <button type="button" class="btn btn-secondary btn-sm" data-worker-ws-save="${escapeHtml(wk)}" ${canEditWs ? "" : "disabled"}>${tr("保存", "Save")}</button>
                </div>
              </div>`
        }
      </div>

      ${
        showTranscript
          ? `<div class="row-between" style="gap:8px;flex-wrap:wrap;padding-top:8px;border-top:1px dashed var(--border)" data-device-transcript-row="${escapeHtml(wk)}">
              <div style="min-width:0">
                <div style="font-size:12px;font-weight:550">${tr("执行过程留痕", "Execution Excerpts")}</div>
                <div class="muted" style="font-size:11px">${transcriptHint}</div>
              </div>
              <label class="dev-tool-switch">
                <input
                  type="checkbox"
                  data-device-transcript-toggle="${escapeHtml(wk)}"
                  ${transcriptVal === true ? "checked" : ""}
                  ${canToggleTranscript ? "" : "disabled"}
                />
                <span>${transcriptVal === true ? tr("已开启", "On") : tr("已关闭", "Off")}</span>
              </label>
            </div>`
          : ""
      }

      ${
        showLocalUpgradeNotice
          ? `<div class="muted" style="font-size:11px;padding-top:8px;border-top:1px dashed var(--border)" data-local-template-upgrade-notice="${escapeHtml(wk)}">${tr(
              "内置模板升级仅限本机操作（在目标电脑的 Local Node Management / 本机面板中预览并应用）。",
              "Local only: preview and apply built-in template upgrades in Local Node Management on that computer."
            )}</div>`
          : ""
      }

      <div class="row-between" style="gap:8px;flex-wrap:wrap;padding-top:8px;border-top:1px dashed var(--border)">
        <span class="muted" style="font-size:11px">${tr("默认模型、思考等级与遥测", "Default model, thinking & telemetry")}</span>
        <button type="button" class="btn btn-secondary btn-sm" data-open-agent-drawer="${escapeHtml(w.id)}">${tr("配置模型与详情", "Model & details")}</button>
      </div>
    </div>
  `;
}

export function refreshDeviceDrawerStatus(root) {
  const dev = store.selectedDeviceId ? getDeviceById(store.selectedDeviceId) : null;
  if (!dev || !root) return;
  const statusEl = root.querySelector("[data-device-drawer-status]");
  if (statusEl) {
    const devWorkers = (store.state?.agents || []).filter((a) => a.kind === "device-worker" && a.device_id === dev.id);
    const devConn = resolveDeviceConnectionStatus(dev, devWorkers);
    const seenPart = devConn.needsOnboarding
      ? tr("尚未上线", "Never connected")
      : isEn()
        ? `Last seen ${formatRelativeTime(dev.last_seen_at)}`
        : `最近活跃 ${formatRelativeTime(dev.last_seen_at)}`;
    statusEl.textContent = `${devConn.label} · ${seenPart}`;
  }
  const applyStatusEl = root.querySelector("#device-settings-apply-status");
  if (applyStatusEl && dev.capabilities?.settings_apply) {
    applyStatusEl.innerHTML = formatSettingsApplyStatus(dev.capabilities.settings_apply);
  }
}

function revealExpandedToolCard(panel, workerKey) {
  if (!panel || !workerKey || typeof panel.getBoundingClientRect !== "function") return;
  const escWk = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(workerKey) : workerKey;
  const card = panel.querySelector?.(`[data-device-tool-row="${escWk}"]`);
  if (!card || typeof card.getBoundingClientRect !== "function") return;
  const panelRect = panel.getBoundingClientRect();
  const cardRect = card.getBoundingClientRect();
  const overflowBottom = cardRect.bottom - panelRect.bottom;
  const roomAbove = cardRect.top - panelRect.top;
  if (overflowBottom > 0 && roomAbove > 0) {
    panel.scrollTop += Math.min(overflowBottom + 12, roomAbove);
  }
}

export function renderDeviceDrawer(root, refreshFn, options = {}) {
  const dev = store.selectedDeviceId ? getDeviceById(store.selectedDeviceId) : null;
  if (!dev) {
    lastRenderedDeviceId = "";
    root.innerHTML = "";
    return;
  }

  const prevPanel = root.querySelector?.(".drawer-panel");
  const prevDeviceId = prevPanel?.getAttribute?.("data-device-drawer-panel") || lastRenderedDeviceId;
  const prevScrollTop =
    prevPanel && prevDeviceId === dev.id && typeof prevPanel.scrollTop === "number"
      ? prevPanel.scrollTop
      : null;

  const en = isEn();
  const cap = dev.capabilities && typeof dev.capabilities === "object" ? dev.capabilities : {};
  const canSubmitRemote = Boolean(dev.online);
  const imCfg = cap.imessage_config && typeof cap.imessage_config === "object" ? cap.imessage_config : null;
  const isMac = isMacDevice(dev);
  const imEnabled = Boolean(imCfg ? imCfg.enabled : cap.imessage_wake_enabled);
  const imTargets = Array.isArray(imCfg?.targets) ? imCfg.targets : [];
  const overriddenByEnv = Array.isArray(imCfg?.overridden_by_env) ? imCfg.overridden_by_env : [];
  const devWorkers = (store.state?.agents || []).filter((a) => a.kind === "device-worker" && a.device_id === dev.id);
  const devConn = resolveDeviceConnectionStatus(dev, devWorkers);
  const cachedDoctor = cachedDoctorByDevice.get(dev.id) || null;
  const loginWarnings = loginWarningByCli(cachedDoctor);
  const anyDisabled = devWorkers.some((w) => w.enabled === false);

  root.innerHTML = `
    <div class="drawer-backdrop" data-drawer-backdrop>
      <aside class="drawer-panel" data-device-drawer-panel="${escapeHtml(dev.id)}">
        <div class="row-between" style="margin-bottom:14px">
          <div class="row" style="min-width:0;gap:12px">
            ${deviceAvatar(dev, { size: "xl", status: devConn.avatarStatus, title: devConn.label })}
            <div style="min-width:0">
              <div class="row" style="gap:6px;flex-wrap:wrap">
                <h2 style="margin:0;font-size:18px" class="truncate">${escapeHtml(dev.name || dev.id)}</h2>
                ${dev.is_local ? `<span class="pill pill-primary">${tr("这台电脑", "This computer")}</span>` : ""}
              </div>
              <div class="muted mono truncate" style="font-size:12px">${escapeHtml(dev.id)} · ${escapeHtml(dev.os_info || dev.platform || tr("未知系统", "Unknown OS"))}</div>
            </div>
          </div>
          <button type="button" class="btn btn-ghost btn-sm" id="device-drawer-close">${tr("关闭", "Close")}</button>
        </div>

        <div class="row-between card" style="padding:10px 12px;margin-bottom:14px;background:var(--bg);gap:8px;flex-wrap:wrap">
          <div style="font-size:12px" data-device-drawer-status>
            ${escapeHtml(devConn.label)} · ${devConn.needsOnboarding ? tr("尚未上线", "Never connected") : en ? `Last seen ${formatRelativeTime(dev.last_seen_at)}` : `最近活跃 ${formatRelativeTime(dev.last_seen_at)}`}
          </div>
          <span class="pill ${dev.needs_reconnect ? "pill-warning" : dev.online ? "pill-success" : ""}">${dev.needs_reconnect ? tr("待重新连接", "Reconnect required") : dev.enabled === false ? tr("已暂停", "Paused") : dev.online ? tr("在线", "Online") : tr("离线", "Offline")}</span>
        </div>

        ${
          dev.needs_reconnect
            ? `<div class="card row-between" style="padding:10px 12px;margin-bottom:14px;background:var(--bg);border-color:var(--warn, #b26a00);font-size:12px;gap:10px;flex-wrap:wrap" data-device-needs-reconnect-note>
                <span>${tr("迁移后设备凭据已清空，请点击「重新连接」生成一次性接入命令恢复连接（保留名称、简介与备注）。", "Device credentials were cleared during migration. Click Reconnect to generate a one-time command (keeps name, summary, and note).")}</span>
                ${!dev.is_local ? `<button type="button" class="btn btn-primary btn-sm" id="device-reconnect-banner-btn">${uiIcon("link", 12)} ${tr("重新连接", "Reconnect")}</button>` : ""}
              </div>`
            : devConn.needsOnboarding
            ? `<div class="card" style="padding:10px 12px;margin-bottom:14px;background:var(--bg);font-size:12px" data-device-first-connect-note>
                ${tr("这台电脑尚未首次连接，请先在目标电脑运行接入命令完成配对。", "This computer hasn't connected yet. Run the join command on that computer to finish pairing.")}
              </div>`
            : ""
        }

        ${renderDeviceWorkspaceCard(dev, cap)}

        <section class="stack-sm card" style="padding:12px;margin-bottom:14px;background:var(--bg)" data-device-workers-section>
          <div class="row-between" style="gap:8px;flex-wrap:wrap">
            <h3 style="margin:0;font-size:14px">${en ? `Tools (${devWorkers.length})` : `工具管理 (${devWorkers.length})`}</h3>
            <button
              type="button"
              class="btn btn-secondary btn-sm"
              id="device-enable-all-btn"
              ${devWorkers.length && anyDisabled ? "" : "disabled"}
            >${tr("全部启用", "Enable all")}</button>
          </div>
          ${
            devWorkers.length
              ? `<div class="dev-tool-table">
                  <div class="dev-tool-head">
                    <span>${tr("工具", "Tool")}</span>
                    <span>${tr("启用", "Enabled")}</span>
                    <span>${tr("更多", "More")}</span>
                  </div>
                  ${devWorkers
                    .map((w) => {
                      const wk = String(w.worker_key || "");
                      const isScript = isScriptAgent(w);
                      const isEnabled = w.enabled !== false;
                      const localLocked = w.metadata?.local_approval_policy === "always";
                      const askAlways = localLocked || w.approval_policy === "always";
                      const badge = resolveWorkerStatusBadge(w, loginWarnings);
                      const isExpanded = expandedWorkerKeys.has(wk);
                      const approvalPill = askAlways
                        ? isScript
                          ? `<span class="pill pill-warning" title="${escapeHtml(localLocked ? tr("本机规则要求每次执行前确认", "Required by local workers.json rule") : tr("每次执行前需机主确认", "Requires approval before every run"))}">${tr("执行前问我", "Ask first")}</span>`
                          : `<span class="pill pill-warning" title="${escapeHtml(localLocked ? tr("本机 workers.json 规则要求执行前确认", "Required by local workers.json rule") : tr("历史开启了执行前确认，可点「更多」恢复直接执行", "Legacy pre-run approval active; click More to restore direct execution"))}">${tr("执行前确认", "Approval on")}</span>`
                        : "";
  return `
                        <div class="dev-tool-card" data-device-tool-row="${escapeHtml(wk)}">
                          <div class="dev-tool-row">
                            <div class="dev-tool-name">
                              ${agentAvatar(w, { size: "sm" })}
                              <div style="min-width:0">
                                <div class="row" style="gap:6px;flex-wrap:wrap">
                                  <strong class="truncate" style="font-size:13px">${escapeHtml(w.name || wk)}</strong>
                                  <span class="pill ${badge.cls}"${badge.title ? ` title="${escapeHtml(badge.title)}"` : ""}>${escapeHtml(badge.text)}</span>
                                  ${approvalPill}
                                </div>
                                <div class="muted mono truncate" style="font-size:11px">${escapeHtml(wk)}</div>
                              </div>
                            </div>
                            <div class="dev-tool-cell">
                              <span class="dev-tool-cell-label">${tr("启用", "Enabled")}</span>
                              <label class="dev-tool-switch" title="${tr("保存在中台，离线同样生效", "Stored on Hub; works offline")}">
                                <input
                                  type="checkbox"
                                  data-agent-enabled-toggle="${escapeHtml(w.id)}"
                                  data-worker-key="${escapeHtml(wk)}"
                                  ${isEnabled ? "checked" : ""}
                                />
                              </label>
                            </div>
                            <div class="dev-tool-cell">
                              <span class="dev-tool-cell-label">${tr("更多", "More")}</span>
                              <button
                                type="button"
                                class="btn btn-ghost btn-sm"
                                data-toggle-tool-more="${escapeHtml(wk)}"
                                aria-expanded="${isExpanded ? "true" : "false"}"
                              >${isExpanded ? tr("收起", "Hide") : tr("更多", "More")}</button>
                            </div>
                          </div>
                          ${isExpanded ? renderToolMoreSection(w, { dev, cap }) : ""}
                        </div>
                      `;
                    })
                    .join("")}
                </div>`
              : `<div class="muted" style="font-size:12px">${tr("这台电脑尚未同步任何工具。", "No tools synced on this device yet.")}</div>`
          }
        </section>

        ${
          isMac
            ? `<section class="stack-sm card" style="padding:12px;margin-bottom:14px;background:var(--bg)" data-imessage-settings-section>
                <div class="row-between">
                  <h3 style="margin:0;font-size:14px">${tr("iMessage 提醒设置", "iMessage Wake Alerts")}</h3>
                  <span class="pill ${imEnabled ? "pill-success" : ""}">${imEnabled ? tr("已开启", "Enabled") : tr("未开启", "Disabled")}</span>
                </div>
                ${
                  overriddenByEnv.length
                    ? `<div class="card" style="padding:8px 10px;border-color:var(--warn, #b26a00);font-size:12px;color:var(--warn, #b26a00)" data-env-override-warning>
                        ${en
                          ? `⚠ Process environment variables override <span class="mono">${escapeHtml(overriddenByEnv.join(", "))}</span>.`
                          : `⚠ 检测到进程环境变量覆盖了 <span class="mono">${escapeHtml(overriddenByEnv.join(", "))}</span>。`}
                      </div>`
                    : ""
                }
                <form id="device-imessage-form" class="stack-sm">
                  <label class="row" style="gap:8px;cursor:pointer;font-size:13px">
                    <input type="checkbox" id="device-imessage-enabled" name="imessage_enabled" ${imEnabled ? "checked" : ""} ${canSubmitRemote ? "" : "disabled"} />
                    <span>${tr("允许这台 Mac 发送 iMessage 提醒", "Allow this Mac to send iMessage alerts")}</span>
                  </label>
                  <label class="field">
                    <span>${tr("联系人白名单（每行一个手机号或 Apple ID）", "Allowed recipients (one phone number or Apple ID per line)")}</span>
                    <textarea id="device-imessage-targets" name="imessage_targets" rows="2" placeholder="${en ? "+14155550123&#10;bot@icloud.com" : "+8613800138000&#10;bot@icloud.com"}" ${canSubmitRemote ? "" : "disabled"}>${escapeHtml(imTargets.join("\n"))}</textarea>
                  </label>
                  <div class="row-between" style="gap:8px;flex-wrap:wrap">
                    <span class="muted" style="font-size:11px">${tr("仅发送简短唤醒词，不含任务正文。", "Sends only a short wake ping with no task content.")}</span>
                    <div class="row" style="gap:8px">
                      <button type="button" class="btn btn-secondary btn-sm" id="device-imessage-test-btn" ${dev.online ? "" : "disabled"}>${tr("测试提醒", "Test alert")}</button>
                      <button type="submit" class="btn btn-primary btn-sm" id="device-imessage-save-btn" ${canSubmitRemote ? "" : "disabled"}>${tr("保存", "Save")}</button>
                    </div>
                  </div>
                </form>
              </section>`
            : ""
        }

        <section class="stack-sm card" style="padding:12px;margin-bottom:14px;background:var(--bg)" data-device-doctor-section>
          <div class="row-between">
            <h3 style="margin:0;font-size:14px">${tr("健康自检（Doctor）", "Health Check (Doctor)")}</h3>
            <button type="button" class="btn btn-secondary btn-sm" id="device-doctor-refresh-btn" ${dev.online ? "" : "disabled"}>
              ${uiIcon("retry", 12)} ${tr("立即重新自检", "Run check now")}
            </button>
          </div>
          <div id="device-doctor-body">
            ${renderDoctorBody(cachedDoctor, { loading: !cachedDoctor })}
          </div>
        </section>

        <section class="row-between card" style="padding:10px 12px;background:var(--bg);gap:8px;flex-wrap:wrap" data-device-actions-footer>
          <div class="row" style="gap:8px;flex-wrap:wrap">
            ${!dev.is_local ? `<button type="button" class="btn ${dev.needs_reconnect ? "btn-primary" : "btn-secondary"} btn-sm" id="device-reconnect-btn">${uiIcon("link", 12)} ${tr("重新连接", "Reconnect")}</button>` : ""}
            <button type="button" class="btn btn-secondary btn-sm" id="device-toggle-enabled-btn">
              ${dev.enabled === false ? tr("恢复电脑", "Resume device") : tr("暂停电脑", "Pause device")}
            </button>
          </div>
          <button type="button" class="btn btn-danger btn-sm" id="device-delete-btn">
            ${tr("移除电脑", "Remove device")}
          </button>
        </section>
      </aside>
    </div>
  `;

  lastRenderedDeviceId = dev.id;
  const nextPanel = root.querySelector?.(".drawer-panel");
  if (prevScrollTop !== null && nextPanel && typeof nextPanel.scrollTop === "number") {
    nextPanel.scrollTop = prevScrollTop;
  }

  bindBackdropClose(root.querySelector("[data-drawer-backdrop]"), () => {
    setState({ selectedDeviceId: null });
  });
  root.querySelector("#device-drawer-close")?.addEventListener("click", () => {
    setState({ selectedDeviceId: null });
  });

  const waitForSettingsResult = async (requestId, statusEl) => {
    for (let i = 0; i < 30; i++) {
      await sleep(1000);
      await refreshFn();
      const latest = getDeviceById(dev.id)?.capabilities?.settings_apply;
      if (latest?.request_id === requestId) {
        if (statusEl) statusEl.innerHTML = formatSettingsApplyStatus(latest);
        showToast(
          latest.ok
            ? tr("设备设置已生效", "Device settings applied")
            : isEn()
              ? `Settings not applied: ${settingsErrorText(latest.code) || latest.message || latest.code}`
              : `设置未生效：${settingsErrorText(latest.code) || latest.message || latest.code}`,
          !latest.ok
        );
        renderDeviceDrawer(root, refreshFn);
        return true;
      }
    }
    if (statusEl) statusEl.textContent = tr("已下发，设备暂未确认（可稍后刷新查看）。", "Sent to device; awaiting confirmation (refresh later to check).");
    return false;
  };

  // 电脑级工作区根目录
  const devWsModeEl = root.querySelector("#dev-ws-mode");
  const devWsPathEl = root.querySelector("#dev-ws-path");
  const devWsSaveBtn = root.querySelector("#dev-ws-save-btn");
  if (devWsModeEl && devWsPathEl) {
    devWsModeEl.addEventListener("change", () => {
      devWsPathEl.style.display = devWsModeEl.value === "custom" ? "" : "none";
      if (devWsModeEl.value === "custom") devWsPathEl.focus();
    });
  }
  devWsSaveBtn?.addEventListener("click", async () => {
    const mode = devWsModeEl?.value || "default";
    const pathVal = devWsPathEl?.value?.trim() || "";
    if (mode === "custom" && !pathVal) {
      showToast(tr("请填写自定义目录路径", "Please enter a custom directory path"), true);
      return;
    }
    const statusEl = root.querySelector("#device-settings-apply-status");
    devWsSaveBtn.disabled = true;
    let confirmed = false;
    try {
      const payload = mode === "custom"
        ? { device_workspace_root: { mode: "custom", path: pathVal } }
        : { device_workspace_root: { mode } };
      const res = await api.updateDeviceSettings(dev.id, payload);
      if (statusEl) statusEl.textContent = tr("保存中…", "Saving…");
      confirmed = await waitForSettingsResult(res.request_id, statusEl);
    } catch (err) {
      showToast(err.message || tr("保存工作区根目录失败", "Failed to save workspace root"), true);
    } finally {
      if (!confirmed && devWsSaveBtn) devWsSaveBtn.disabled = !canSubmitRemote;
    }
  });

  // 全部启用（Hub SSOT）
  root.querySelector("#device-enable-all-btn")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      await api.enableAllDeviceWorkers(dev.id);
      await refreshFn();
      showToast(tr("已启用该电脑上的全部工具", "All tools on this device enabled"));
      renderDeviceDrawer(root, refreshFn);
    } catch (err) {
      showToast(err.message || tr("批量启用失败", "Failed to enable all tools"), true);
      btn.disabled = false;
    }
  });

  // 单工具启用开关（Hub SSOT，离线可用）
  root.querySelectorAll("[data-agent-enabled-toggle]").forEach((chk) => {
    chk.addEventListener("change", async () => {
      const agentId = chk.getAttribute("data-agent-enabled-toggle") || "";
      const nextEnabled = Boolean(chk.checked);
      chk.disabled = true;
      try {
        await api.updateAgent(agentId, { enabled: nextEnabled });
        await refreshFn();
        showToast(nextEnabled ? tr("已启用工具", "Tool enabled") : tr("已停用工具", "Tool disabled"));
        renderDeviceDrawer(root, refreshFn);
      } catch (err) {
        chk.checked = !nextEnabled;
        chk.disabled = false;
        showToast(err.message || tr("更新启用状态失败", "Failed to update enabled state"), true);
      }
    });
  });

  // 固定脚本执行前问我（Hub SSOT 二元开关，离线可用）
  root.querySelectorAll("[data-agent-approval-toggle]").forEach((chk) => {
    chk.addEventListener("change", async () => {
      const agentId = chk.getAttribute("data-agent-approval-toggle") || "";
      const nextPolicy = chk.checked ? "always" : "never";
      chk.disabled = true;
      try {
        await api.updateAgent(agentId, { approval_policy: nextPolicy });
        await refreshFn();
        showToast(nextPolicy === "always" ? tr("已开启执行前确认", "Approval required before runs") : tr("已关闭执行前确认", "Runs directly without approval"));
        renderDeviceDrawer(root, refreshFn);
      } catch (err) {
        chk.checked = !chk.checked;
        chk.disabled = false;
        showToast(err.message || tr("更新审批策略失败", "Failed to update approval policy"), true);
      }
    });
  });

  // AI 工具历史开启的「每次执行前确认」一键恢复直接执行
  root.querySelectorAll("[data-agent-reset-approval]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const agentId = btn.getAttribute("data-agent-reset-approval") || "";
      if (!agentId) return;
      btn.disabled = true;
      try {
        await api.updateAgent(agentId, { approval_policy: "never" });
        await refreshFn();
        showToast(tr("已恢复直接执行", "Restored direct execution"));
        renderDeviceDrawer(root, refreshFn);
      } catch (err) {
        btn.disabled = false;
        showToast(err.message || tr("恢复直接执行失败", "Failed to restore direct execution"), true);
      }
    });
  });

  // 展开/收起「更多」
  root.querySelectorAll("[data-toggle-tool-more]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const wk = btn.getAttribute("data-toggle-tool-more") || "";
      if (!wk) return;
      const expanding = !expandedWorkerKeys.has(wk);
      if (expanding) expandedWorkerKeys.add(wk);
      else expandedWorkerKeys.delete(wk);
      renderDeviceDrawer(root, refreshFn, { skipDoctorFetch: true });
      const panel = root.querySelector?.(".drawer-panel");
      if (expanding) revealExpandedToolCard(panel, wk);
      const escWk = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(wk) : wk;
      const nextBtn = root.querySelector?.(`[data-toggle-tool-more="${escWk}"]`);
      if (typeof nextBtn?.focus === "function") nextBtn.focus({ preventScroll: true });
    });
  });

  // 单工具工作区覆盖
  root.querySelectorAll("[data-worker-ws-mode]").forEach((sel) => {
    const wk = sel.getAttribute("data-worker-ws-mode") || "";
    const escWk = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(wk) : wk;
    const pathEl = root.querySelector(`[data-worker-ws-path="${escWk}"]`);
    sel.addEventListener("change", () => {
      if (pathEl) {
        pathEl.style.display = sel.value === "custom" ? "" : "none";
        if (sel.value === "custom") pathEl.focus();
      }
    });
  });

  root.querySelectorAll("[data-worker-ws-save]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const wk = btn.getAttribute("data-worker-ws-save") || "";
      const escWk = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(wk) : wk;
      const mode = root.querySelector(`[data-worker-ws-mode="${escWk}"]`)?.value || "inherit";
      const pathVal = root.querySelector(`[data-worker-ws-path="${escWk}"]`)?.value?.trim() || "";
      const statusEl = root.querySelector(`[data-worker-ws-status="${escWk}"]`);
      if (mode === "custom" && !pathVal) {
        showToast(tr("请填写自定义目录路径", "Please enter a custom directory path"), true);
        return;
      }
      btn.disabled = true;
      let confirmed = false;
      try {
        const wwr = mode === "custom"
          ? { worker_key: wk, mode: "custom", path: pathVal }
          : { worker_key: wk, mode };
        const res = await api.updateDeviceSettings(dev.id, { worker_workspace_root: wwr });
        if (statusEl) statusEl.textContent = tr("保存中…", "Saving…");
        confirmed = await waitForSettingsResult(res.request_id, statusEl || root.querySelector("#device-settings-apply-status"));
      } catch (err) {
        showToast(err.message || tr("保存工具目录覆盖失败", "Failed to save worker workspace root"), true);
      } finally {
        if (!confirmed) btn.disabled = !canSubmitRemote;
      }
    });
  });

  // 执行过程留痕开关
  root.querySelectorAll("[data-device-transcript-toggle]").forEach((chk) => {
    chk.addEventListener("change", async () => {
      const wk = chk.getAttribute("data-device-transcript-toggle") || "";
      const nextVal = Boolean(chk.checked);
      chk.disabled = true;
      const statusEl = root.querySelector("#device-settings-apply-status");
      let confirmed = false;
      try {
        const res = await api.updateDeviceSettings(dev.id, {
          worker_transcript_excerpts: { worker_key: wk, enabled: nextVal },
        });
        if (statusEl) statusEl.textContent = tr("保存中…", "Saving…");
        confirmed = await waitForSettingsResult(res.request_id, statusEl);
      } catch (err) {
        chk.checked = !nextVal;
        showToast(err.message || tr("更新执行过程留痕失败", "Failed to update execution excerpts"), true);
      } finally {
        if (!confirmed) {
          const wObj = devWorkers.find((x) => x.worker_key === wk);
          const src = resolveDeviceTranscriptSource(wObj);
          chk.disabled = !(canSubmitRemote && deviceSupportsTranscriptSource(cap, src));
        }
      }
    });
  });

  // 跳转到 Agent 详情抽屉（模型 / 思考等级 / 遥测）
  root.querySelectorAll("[data-open-agent-drawer]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const agentId = btn.getAttribute("data-open-agent-drawer") || "";
      if (!agentId) return;
      setState({ selectedDeviceId: null, selectedAgentId: agentId });
    });
  });

  // iMessage
  root.querySelector("#device-imessage-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const saveBtn = root.querySelector("#device-imessage-save-btn");
    const statusEl = root.querySelector("#device-settings-apply-status");
    const enabled = Boolean(root.querySelector("#device-imessage-enabled")?.checked);
    const targets = parseTargetsInput(root.querySelector("#device-imessage-targets")?.value || "");
    if (saveBtn) saveBtn.disabled = true;
    let confirmed = false;
    try {
      const res = await api.updateDeviceSettings(dev.id, { imessage: { enabled, targets } });
      if (statusEl) statusEl.textContent = tr("保存中…", "Saving…");
      confirmed = await waitForSettingsResult(res.request_id, statusEl);
    } catch (err) {
      showToast(err.message || tr("保存设置失败", "Failed to save settings"), true);
    } finally {
      if (!confirmed && saveBtn) saveBtn.disabled = !canSubmitRemote;
    }
  });

  root.querySelector("#device-imessage-test-btn")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const targets = parseTargetsInput(root.querySelector("#device-imessage-targets")?.value || "");
    const target = targets[0] || "";
    if (!target) {
      showToast(tr("请先在白名单里填写至少一个联系人", "Add at least one contact to the allowlist first"), true);
      return;
    }
    btn.disabled = true;
    try {
      const res = await api.testDeviceImessage(dev.id, target);
      showToast(en ? `Test alert delivered to ${target} (${res.result?.latency_ms || 0}ms)` : `测试提醒已送达 ${target}（耗时 ${res.result?.latency_ms || 0}ms）`);
    } catch (err) {
      showToast(en ? `Test alert failed: ${err.message}` : `测试提醒失败：${err.message}`, true);
    } finally {
      btn.disabled = !dev.online;
    }
  });

  // 重新连接 / 暂停 / 恢复 / 移除电脑
  const openReconnectModal = () => {
    requestModalReset("add-modal", ["device", { reconnectDeviceId: dev.id }]);
    setState({
      selectedDeviceId: null,
      showAddModal: "device",
      addModalTargetId: dev.id,
      showDispatchModal: false,
      showSettingsDrawer: false,
    });
  };
  root.querySelector("#device-reconnect-btn")?.addEventListener("click", openReconnectModal);
  root.querySelector("#device-reconnect-banner-btn")?.addEventListener("click", openReconnectModal);

  root.querySelector("#device-toggle-enabled-btn")?.addEventListener("click", async () => {
    const nextEnabled = dev.enabled === false;
    try {
      await api.updateDevice(dev.id, { enabled: nextEnabled });
      await refreshFn();
      showToast(nextEnabled ? tr("已恢复电脑接活", "Device resumed") : tr("已暂停电脑接活", "Device paused"));
      renderDeviceDrawer(root, refreshFn);
    } catch (err) {
      showToast(err.message || tr("操作失败", "Action failed"), true);
    }
  });

  root.querySelector("#device-delete-btn")?.addEventListener("click", async () => {
    const msg = en
      ? `Remove computer "${dev.name || dev.id}" and its synced agents?`
      : `确认移除电脑「${dev.name || dev.id}」及其同步的工具记录？`;
    if (!confirm(msg)) return;
    try {
      await api.deleteDevice(dev.id);
      setState({ selectedDeviceId: null });
      await refreshFn();
      showToast(tr("已移除电脑", "Device removed"));
    } catch (err) {
      showToast(err.message || tr("移除电脑失败", "Failed to remove device"), true);
    }
  });

  // Doctor
  const loadDoctor = async () => {
    const seq = ++doctorFetchSeq;
    const bodyEl = root.querySelector("#device-doctor-body");
    try {
      const res = await api.getDeviceDoctor(dev.id);
      if (seq !== doctorFetchSeq || store.selectedDeviceId !== dev.id) return;
      const report = res?.report || null;
      if (report) cachedDoctorByDevice.set(dev.id, report);
      if (bodyEl) bodyEl.innerHTML = renderDoctorBody(report);
    } catch (err) {
      if (seq !== doctorFetchSeq || store.selectedDeviceId !== dev.id) return;
      if (bodyEl) bodyEl.innerHTML = renderDoctorBody(cachedDoctorByDevice.get(dev.id) || null, { error: err.message || tr("加载自检报告失败", "Failed to load health report") });
    }
  };

  root.querySelector("#device-doctor-refresh-btn")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const bodyEl = root.querySelector("#device-doctor-body");
    btn.disabled = true;
    try {
      const res = await api.refreshDeviceDoctor(dev.id);
      const reqId = res?.request_id || "";
      showToast(tr("已触发设备重新自检，等待上报…", "Triggered health check on device, waiting for report…"));
      for (let i = 0; i < 20; i++) {
        await sleep(1000);
        const latest = await api.getDeviceDoctor(dev.id).catch(() => null);
        const report = latest?.report || null;
        if (report && (!reqId || report.request_id === reqId)) {
          cachedDoctorByDevice.set(dev.id, report);
          if (bodyEl) bodyEl.innerHTML = renderDoctorBody(report);
          await refreshFn();
          showToast(tr("设备自检报告已更新", "Health report updated"));
          renderDeviceDrawer(root, refreshFn);
          return;
        }
      }
      await loadDoctor();
    } catch (err) {
      showToast(err.message || tr("触发自检失败", "Failed to trigger health check"), true);
    } finally {
      btn.disabled = !dev.online;
    }
  });

  if (!options?.skipDoctorFetch || !cachedDoctorByDevice.has(dev.id)) {
    void loadDoctor();
  }
}

registerUiModule("device-drawer", { clearCache: clearDeviceDrawerCache });
