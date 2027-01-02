// 设备设置与健康自检抽屉：
// - 管理对应设备的远程设置（iMessage 唤醒开关与联系人白名单、已有 Worker 启停、T3 / Claude Code / Codex 执行过程留痕开关）
// - 展示脱敏后的本机 Doctor 健康自检结果并触发重新自检
// 安全边界：前端仅下发 imessage / worker_enabled / worker_transcript_excerpts 白名单字段，绝不暴露或编辑自定义 Worker 的 EXEC_CONTROL_KEYS。
import { resolveDeviceConnectionStatus } from "../agent-view-model.js";
import { api } from "../api.js";
import { buildDeviceUiCommand, isGrantControlledDevice, resolveHubUrlForOnboarding } from "../device-pair.js";
import { deviceAvatar, uiIcon } from "../icons.js";
import { isEn, localizeHubSystemText, tr } from "../i18n.js";
import { getDeviceById, registerUiModule, setState, store } from "../state.js";
import { bindBackdropClose, copyText, escapeHtml, formatRelativeTime, showToast } from "../utils.js";

function settingsErrorText(code) {
  const map = isEn()
    ? {
        remote_settings_disabled: "Remote device settings are disabled on this computer (set AH_REMOTE_DEVICE_SETTINGS=1 in app.env)",
        invalid_payload: "Invalid settings format",
        worker_not_found: "Local worker not found",
        not_t3_worker: "This tool does not support execution excerpts",
        transcript_excerpts_unsupported: "This tool does not support execution excerpts",
        device_upgrade_required: "This device client is outdated and does not support toggling execution excerpts remotely; run `ah update` on that computer first",
        write_failed: "Failed to write local config",
        apply_failed: "Failed to apply device settings",
      }
    : {
        remote_settings_disabled: "该电脑未开启远程设备设置（请在 app.env 设置 AH_REMOTE_DEVICE_SETTINGS=1）",
        invalid_payload: "设置参数格式不合法",
        worker_not_found: "找不到指定的本机 Worker",
        not_t3_worker: "该工具不支持执行过程留痕设置",
        transcript_excerpts_unsupported: "该工具不支持执行过程留痕设置",
        device_upgrade_required: "该电脑客户端版本较旧，不支持远程修改执行过程留痕开关，请先在该电脑运行 ah update 升级",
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

export function clearDeviceDrawerCache() {
  cachedDoctorByDevice = new Map();
  doctorFetchSeq += 1;
}

function formatSettingsApplyStatus(applied) {
  if (!applied || typeof applied !== "object") return "";
  const en = isEn();
  const when = applied.at ? formatRelativeTime(applied.at) : tr("刚刚", "just now");
  if (applied.ok) return en ? `Last applied (${when}): active` : `最近一次下发（${when}）：已生效`;
  const reason = settingsErrorText(applied.code) || applied.message || applied.code || tr("未知原因", "Unknown error");
  return en
    ? `Last applied (${when}): <span style="color:var(--danger)">not applied</span> · ${escapeHtml(reason)}`
    : `最近一次下发（${when}）：<span style="color:var(--danger)">未生效</span> · ${escapeHtml(reason)}`;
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
  if (!w || typeof w !== "object") return "";
  if (w.metadata?.worker_kind === "script") return "";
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
  if (source === "t3") return true;
  if (!source) return true;
  return Array.isArray(cap?.transcript_excerpts_sources) && cap.transcript_excerpts_sources.includes(source);
}

function supportsTranscriptDeviceWorker(w, cap) {
  if (!w || typeof w !== "object") return false;
  if (w.metadata?.worker_kind === "script") return false;
  if (typeof w.metadata?.save_transcript_excerpts === "boolean") return true;
  const source = resolveDeviceTranscriptSource(w);
  // 已升级新设备以服务端上报布尔字段为唯一权威，避免对非标准 key 自定义工具渲染幽灵禁用行；
  // 但对 PR3 老设备（无 transcript_excerpts_sources）上的 Claude/Codex 仍提示需升级。
  if (cap?.supports_worker_transcript_toggle === true) {
    if ((source === "claude" || source === "codex") && !deviceSupportsTranscriptSource(cap, source)) {
      return true;
    }
    return false;
  }
  if (w.metadata?.worker_kind) return false;
  return Boolean(source);
}

function isTemplateUpgradeLocalOnlyWorker(w) {
  if (!w || typeof w !== "object") return false;
  if (w.metadata?.worker_kind === "script") return false;
  const key = String(w.worker_key || "").trim().toLowerCase();
  const platform = String(w.platform || "").trim().toLowerCase();
  const preset = String(w.preset || "").trim().toLowerCase();
  return (
    key === "claude" ||
    key === "codex" ||
    platform === "claude-code" ||
    platform === "codex" ||
    preset === "claude" ||
    preset === "codex"
  );
}

function renderLocalTemplateUpgradeNotice(w) {
  return `
    <div style="margin-top:8px;padding-top:8px;border-top:1px dashed var(--border)" data-local-template-upgrade-notice="${escapeHtml(w.worker_key || "")}">
      <div class="row" style="gap:6px;flex-wrap:wrap">
        <span style="font-size:12px;font-weight:500">${tr("模板升级", "Template Upgrade")}</span>
        <span class="pill">${tr("仅限本机操作", "Local only")}</span>
      </div>
      <div class="muted" style="font-size:11px;margin-top:4px">${tr(
        "如需检查或升级 Claude Code / Codex CLI 模板，请在该电脑本地打开「本机节点管理」操作。",
        "To check or upgrade the Claude Code or Codex CLI template, open Local Node Management on that computer."
      )}</div>
    </div>
  `;
}

function renderWorkerTranscriptControl(w, { dev, cap, remoteEnabled }) {
  const source = resolveDeviceTranscriptSource(w);
  const isT3Source = source === "t3" || (!source && typeof w.metadata?.save_transcript_excerpts === "boolean");
  const rawVal = w.metadata?.save_transcript_excerpts;
  const hasKnownBool = typeof rawVal === "boolean";
  const valueLabel = rawVal === true ? tr("已开启", "Enabled") : rawVal === false ? tr("已关闭", "Disabled") : "";
  const valueCls = rawVal === true ? "pill-success" : "";
  const supportsToggle = deviceSupportsTranscriptSource(cap, source);

  let stateLabel = "";
  let stateCls = "";
  let stateHint = "";
  let canToggle = false;
  const grantLocked = isGrantControlledDevice(dev) || cap?.remote_settings_source === "grant_locked";
  if (!dev?.online) {
    stateLabel = tr("设备离线", "Device offline");
    stateHint = tr("设备离线，上线后可调整", "Device is offline; adjust after it reconnects");
  } else if (grantLocked) {
    stateLabel = tr("受控锁定", "Locked by grants");
    stateHint = tr(
      "受本机授权策略锁定，当前不可通过控制台开启或修改执行过程留痕",
      "Locked by local grant policy; execution excerpts cannot be enabled or changed from the console"
    );
  } else if (!supportsToggle) {
    stateLabel = tr("需升级", "Upgrade required");
    stateCls = "pill-warning";
    stateHint = tr("请在该电脑运行 ah update 升级后远程管理", "Run `ah update` on this computer to manage this remotely");
  } else if (!remoteEnabled) {
    stateLabel = tr("仅本机管理", "Local only");
    stateHint = tr("可在该电脑运行 ah ui 管理，或在 app.env 开启 AH_REMOTE_DEVICE_SETTINGS=1", "Run `ah ui` on this computer or set AH_REMOTE_DEVICE_SETTINGS=1 in app.env");
  } else {
    canToggle = Boolean(w.worker_key);
  }

  const nextVal = rawVal === true ? "0" : "1";
  const toggleBtnText = rawVal === true ? tr("关闭留痕", "Disable Excerpts") : tr("开启留痕", "Enable Excerpts");
  const privacyHint = isT3Source
    ? tr(
        "仅保存 T3 公开阶段进展与结构化里程碑（不含思考过程/工具原文/子任务正文），已脱敏上传至 Hub",
        "Saves only T3 public phase progress and structured milestones (no private thoughts, raw tool I/O, or subtask bodies), redacted before upload to Hub"
      )
    : tr(
        "默认关闭；开启后将保存阶段文字与结构化里程碑（不含隐藏推理/命令/输入回显/工具原文/子任务正文），阶段文字可能包含业务信息，脱敏后上传至 Hub。关闭仅保留基础心跳与安全计数，已存历史不会自动删除",
        "Off by default. When enabled, saves phase notes and structured milestones (no hidden reasoning, commands, input echoes, raw tool output, or subtask bodies); phase notes may contain business information and are redacted before upload to Hub. Turning it off keeps only base heartbeat and safe counts without deleting saved history"
      );

  return `
    <div style="margin-top:8px;padding-top:8px;border-top:1px dashed var(--border)" data-device-transcript-row="${escapeHtml(w.worker_key || "")}">
      <div class="row-between" style="gap:8px;flex-wrap:wrap">
        <div class="row" style="gap:6px;flex-wrap:wrap;min-width:0">
          <span style="font-size:12px;font-weight:500">${tr("执行过程留痕", "Execution Excerpts")}</span>
          ${hasKnownBool ? `<span class="pill ${valueCls}" data-transcript-value-pill>${escapeHtml(valueLabel)}</span>` : ""}
          ${stateLabel ? `<span class="pill ${stateCls}" data-transcript-state-pill>${escapeHtml(stateLabel)}</span>` : ""}
        </div>
        <button
          type="button"
          class="btn btn-sm ${rawVal === true ? "btn-secondary" : "btn-primary"}"
          data-device-transcript-toggle="${escapeHtml(w.worker_key || "")}"
          data-next-transcript="${nextVal}"
          ${canToggle && hasKnownBool ? "" : "disabled"}
        >
          ${toggleBtnText}
        </button>
      </div>
      ${stateHint ? `<div class="muted" style="font-size:11px;margin-top:4px" data-transcript-state-hint>${escapeHtml(stateHint)}</div>` : ""}
      <div class="muted" style="font-size:11px;margin-top:4px">${privacyHint}</div>
    </div>
  `;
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

export function refreshDeviceDrawerStatus(root) {
  const dev = store.selectedDeviceId ? getDeviceById(store.selectedDeviceId) : null;
  if (!dev || !root) return;
  const statusEl = root.querySelector("[data-device-drawer-status]");
  if (statusEl) {
    const cap = dev.capabilities && typeof dev.capabilities === "object" ? dev.capabilities : {};
    const remoteEnabled = !isGrantControlledDevice(dev) && cap.remote_settings_enabled === true;
    const devWorkers = (store.state?.agents || []).filter((a) => a.kind === "device-worker" && a.device_id === dev.id);
    const devConn = resolveDeviceConnectionStatus(dev, devWorkers);
    const seenPart = devConn.needsOnboarding
      ? tr("尚未上线", "Never connected")
      : isEn()
        ? `Last seen ${formatRelativeTime(dev.last_seen_at)}`
        : `最近活跃 ${formatRelativeTime(dev.last_seen_at)}`;
    statusEl.textContent = `${devConn.label} · ${seenPart} · ${
      remoteEnabled ? tr("已开启远程设备设置", "Remote settings enabled") : tr("未开启远程设备设置", "Remote settings disabled")
    }`;
  }
  const applyStatusEl = root.querySelector("#device-settings-apply-status");
  if (applyStatusEl && dev.capabilities?.settings_apply) {
    applyStatusEl.innerHTML = formatSettingsApplyStatus(dev.capabilities.settings_apply);
  }
}

export function renderDeviceDrawer(root, refreshFn) {
  const dev = store.selectedDeviceId ? getDeviceById(store.selectedDeviceId) : null;
  if (!dev) {
    root.innerHTML = "";
    return;
  }

  const en = isEn();
  const cap = dev.capabilities && typeof dev.capabilities === "object" ? dev.capabilities : {};
  const grantControlled = isGrantControlledDevice(dev);
  const deviceUiCmd = buildDeviceUiCommand(dev, { hubUrl: resolveHubUrlForOnboarding(store.state) });
  const remoteEnabled = !grantControlled && cap.remote_settings_enabled === true;
  const canSubmitRemote = Boolean(dev.online && remoteEnabled);
  const imCfg = cap.imessage_config && typeof cap.imessage_config === "object" ? cap.imessage_config : null;
  const isMac = isMacDevice(dev);
  const imEnabled = Boolean(imCfg ? imCfg.enabled : cap.imessage_wake_enabled);
  const imTargets = Array.isArray(imCfg?.targets) ? imCfg.targets : [];
  const overriddenByEnv = Array.isArray(imCfg?.overridden_by_env) ? imCfg.overridden_by_env : [];
  const devWorkers = (store.state?.agents || []).filter((a) => a.kind === "device-worker" && a.device_id === dev.id);
  const devConn = resolveDeviceConnectionStatus(dev, devWorkers);
  const cachedDoctor = cachedDoctorByDevice.get(dev.id) || null;

  root.innerHTML = `
    <div class="drawer-backdrop" data-drawer-backdrop>
      <aside class="drawer-panel">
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
            ${escapeHtml(devConn.label)} · ${devConn.needsOnboarding ? tr("尚未上线", "Never connected") : en ? `Last seen ${formatRelativeTime(dev.last_seen_at)}` : `最近活跃 ${formatRelativeTime(dev.last_seen_at)}`} · ${
              remoteEnabled ? tr("已开启远程设备设置", "Remote settings enabled") : tr("未开启远程设备设置", "Remote settings disabled")
            }
          </div>
          <span class="pill ${remoteEnabled ? "pill-success" : ""}">${
            grantControlled
              ? tr("本机授权管理", "Managed locally")
              : remoteEnabled
                ? tr("可远程配置", "Remote editable")
                : tr("仅本机只读", "Local read-only")
          }</span>
        </div>

        ${
          devConn.needsOnboarding
            ? `<div class="device-connect-guide is-first-connect" style="margin-bottom:14px">
                <div class="device-connect-guide-text">
                  <div class="device-connect-guide-title">${uiIcon("link", 13)} <span>${tr("这台电脑尚未首次连接", "This device hasn't connected yet")}</span></div>
                  <div class="muted" style="font-size:12px">${tr("在列表页点击「获取连接命令」并在目标电脑运行后，这里将自动同步在线状态与自检报告。", "Click Get join command in the list and run it on the target computer; online status and health reports will sync here automatically.")}</div>
                </div>
              </div>`
            : ""
        }

        ${
          grantControlled
            ? `<div class="card stack-sm" style="padding:10px 12px;margin-bottom:14px;background:var(--bg);font-size:12px" data-device-local-grants-card="1">
                <div class="row-between" style="gap:8px;flex-wrap:wrap">
                  <div style="font-weight:600">${dev.is_local ? tr("本机中台授权模式（本地管理）", "Local Hub Grant Mode (Managed Locally)") : tr("本机授权模式（本地管理）", "Local-Grant Mode (Managed Locally)")}</div>
                  <button type="button" class="btn btn-secondary btn-sm" id="btn-copy-device-drawer-ui-cmd">${tr("复制授权命令", "Copy command")}</button>
                </div>
                <div class="muted">${dev.is_local
                  ? tr(
                      "这是中台所在电脑，无需配对。工具授权、允许目录、执行档位与暂停均由本机管理，中台不会远程改写本机配置。请在本机打开「本机管理」或运行下方命令：",
                      "This is the Hub computer; no pairing is needed. Tool grants, allowed directories, execution presets, and pause are managed locally here without remote writes. Open Local settings or run:"
                    )
                  : tr(
                      "该电脑通过短码配对接入，工具授权、允许目录、执行档位、离线停用与永久撤权均由该电脑本地控制，中台不会远程改写其本机配置。请在该电脑终端运行下方命令管理：",
                      "This computer was paired via short code. Tool grants, allowed directories, execution presets, pause, and permanent revocation are managed locally on that computer; the hub cannot modify its local config remotely. Run the command below on that computer:"
                    )}</div>
                <div class="code-box" style="font-size:12px" data-device-drawer-ui-cmd>${escapeHtml(deviceUiCmd)}</div>
              </div>`
            : !remoteEnabled
            ? `<div class="card" style="padding:10px 12px;margin-bottom:14px;background:var(--bg);font-size:12px" data-remote-settings-gate>
                <div style="font-weight:600;margin-bottom:4px">${tr("远程设备设置当前未开启", "Remote device settings are disabled")}</div>
                <div class="muted">
                  ${
                    en
                      ? `For security, remote devices do not allow the hub to modify local config by default. On legacy devices without local grant locking, add <span class="mono">AH_REMOTE_DEVICE_SETTINGS=1</span> (or legacy <span class="mono">AH_REMOTE_WORKSPACE_EDIT=1</span>) to <span class="mono">app.env</span> in that device's config directory (no restart needed; enabled by default for legacy unlocked embedded hub devices). Grant-locked devices always manage settings locally via <span class="mono">ah ui</span>.`
                      : `出于安全边界，远端设备默认禁止中台修改本机配置。仅未启用本机授权锁定的传统设备支持在该电脑配置目录的 <span class="mono">app.env</span> 中加入\n                  <span class="mono">AH_REMOTE_DEVICE_SETTINGS=1</span>（兼容旧键 <span class="mono">AH_REMOTE_WORKSPACE_EDIT=1</span>），保存后无需重启（未锁定的传统内嵌 Hub 设备默认开启）；启用本机授权锁定的设备请统一在本地 <span class="mono">ah ui</span> 管理。`
                  }
                </div>
              </div>`
            : ""
        }

        <section class="stack-sm card" style="padding:12px;margin-bottom:14px;background:var(--bg)" data-imessage-settings-section>
          <div class="row-between">
            <h3 style="margin:0;font-size:14px">${tr("iMessage 提醒设置", "iMessage Wake Alerts")}</h3>
            <span class="pill ${imEnabled ? "pill-success" : ""}">${imEnabled ? tr("已开启", "Enabled") : tr("未开启", "Disabled")}</span>
          </div>
          ${
            !isMac
              ? `<div class="muted" style="font-size:12px">${tr("当前设备不是 macOS，不支持通过本机「信息」应用发送提醒。", "This device is not macOS and cannot send alerts through the Messages app.")}</div>`
              : `
                ${
                  overriddenByEnv.length
                    ? `<div class="card" style="padding:8px 10px;border-color:var(--warn, #b26a00);font-size:12px;color:var(--warn, #b26a00)" data-env-override-warning>
                        ${
                          en
                            ? `⚠ Process environment variables override <span class="mono">${escapeHtml(overriddenByEnv.join(", "))}</span>. Remove those variables and restart the daemon for changes in <span class="mono">app.env</span> to take effect.`
                            : `⚠ 检测到进程环境变量覆盖了 <span class="mono">${escapeHtml(overriddenByEnv.join(", "))}</span>，修改 <span class="mono">app.env</span> 后需移除对应环境变量并重启守护进程才能生效。`
                        }
                      </div>`
                    : ""
                }
                <form id="device-imessage-form" class="stack-sm">
                  <label class="row" style="gap:8px;cursor:pointer;font-size:13px">
                    <input type="checkbox" id="device-imessage-enabled" name="imessage_enabled" ${imEnabled ? "checked" : ""} ${canSubmitRemote ? "" : "disabled"} />
                    <span>${en ? `Allow this Mac to send iMessage alerts (<span class="mono">AH_IMESSAGE_WAKE</span>)` : `允许这台 Mac 发送 iMessage 提醒（<span class="mono">AH_IMESSAGE_WAKE</span>）`}</span>
                  </label>
                  <label class="field">
                    <span>${en ? `Allowed recipients (<span class="mono">AH_IMESSAGE_WAKE_TARGETS</span>, one phone number or Apple ID per line)` : `允许接收提醒的联系人白名单（<span class="mono">AH_IMESSAGE_WAKE_TARGETS</span>，每行一个手机号或 Apple ID）`}</span>
                    <textarea id="device-imessage-targets" name="imessage_targets" rows="3" placeholder="${en ? "+14155550123&#10;bot@icloud.com" : "+8613800138000&#10;bot@icloud.com"}" ${canSubmitRemote ? "" : "disabled"}>${escapeHtml(imTargets.join("\n"))}</textarea>
                  </label>
                  <div class="muted" style="font-size:11px">${tr("仅发送简短唤醒词，不含任务正文或附件；白名单仅在机主控制台可见，不会暴露给 Agent 或 MCP 工具。", "Sends only a short wake ping with no task content or attachments. This allowlist is only visible in the owner console and never exposed to agents or MCP tools.")}</div>
                  <div class="row-between" style="gap:8px;flex-wrap:wrap">
                    <div class="muted" style="font-size:11px" id="device-settings-apply-status">${formatSettingsApplyStatus(cap.settings_apply)}</div>
                    <div class="row" style="gap:8px">
                      <button type="button" class="btn btn-secondary btn-sm" id="device-imessage-test-btn" ${dev.online ? "" : "disabled"}>${tr("发一条测试提醒", "Send test alert")}</button>
                      <button type="submit" class="btn btn-primary btn-sm" id="device-imessage-save-btn" ${canSubmitRemote ? "" : "disabled"}>${tr("保存设置", "Save settings")}</button>
                    </div>
                  </div>
                </form>
              `
          }
        </section>

        <section class="stack-sm card" style="padding:12px;margin-bottom:14px;background:var(--bg)" data-device-workers-section>
          <div class="row-between">
            <h3 style="margin:0;font-size:14px">${en ? `Local Workers (${devWorkers.length})` : `本机 Worker 启停 (${devWorkers.length})`}</h3>
            <span class="muted" style="font-size:11px">${tr("仅控制已配置 Worker 开关", "Toggle configured workers only")}</span>
          </div>
          ${
            devWorkers.length
              ? `<div class="stack-sm">
                  ${devWorkers
                    .map((w) => {
                      const grantOnlyUnavailable =
                        (w.grant_unavailable === true || w.metadata?.grant_unavailable === true) &&
                        w.manually_paused !== true;
                      return `
                    <div style="padding:8px 10px;border:1px solid var(--border);border-radius:6px">
                      <div class="row-between" style="gap:8px">
                        <div style="min-width:0">
                          <div class="truncate" style="font-weight:550;font-size:13px">${escapeHtml(w.name || w.worker_key || w.id)}</div>
                          <div class="muted mono" style="font-size:11px">${escapeHtml(w.worker_key || w.id)} · ${
                            grantOnlyUnavailable
                              ? tr("需要本机授权", "Local grant required")
                              : w.enabled !== false
                                ? tr("已启用", "Enabled")
                                : tr("已停用", "Disabled")
                          }</div>
                        </div>
                        ${
                          grantOnlyUnavailable
                            ? ""
                            : `<button
                          type="button"
                          class="btn btn-sm ${w.enabled !== false ? "btn-secondary" : "btn-primary"}"
                          data-device-worker-toggle="${escapeHtml(w.worker_key || "")}"
                          data-next-enabled="${w.enabled !== false ? "0" : "1"}"
                          ${canSubmitRemote && w.worker_key ? "" : "disabled"}
                        >
                          ${w.enabled !== false ? tr("停用", "Disable") : tr("启用", "Enable")}
                        </button>`
                        }
                      </div>
                      ${supportsTranscriptDeviceWorker(w, cap) ? renderWorkerTranscriptControl(w, { dev, cap, remoteEnabled }) : ""}
                      ${isTemplateUpgradeLocalOnlyWorker(w) ? renderLocalTemplateUpgradeNotice(w) : ""}
                    </div>
                  `;
                    })
                    .join("")}
                </div>`
              : `<div class="muted" style="font-size:12px">${tr("这台电脑尚未注册本地 Worker。", "No local workers registered on this device yet.")}</div>`
          }
        </section>

        <section class="stack-sm card" style="padding:12px;background:var(--bg)" data-device-doctor-section>
          <div class="row-between">
            <h3 style="margin:0;font-size:14px">${tr("健康自检（Doctor）", "Health Check (Doctor)")}</h3>
            <button type="button" class="btn btn-secondary btn-sm" id="device-doctor-refresh-btn" ${dev.online ? "" : "disabled"}>
              ${uiIcon("retry", 12)} ${tr("立即重新自检", "Run check now")}
            </button>
          </div>
          <div class="muted" style="font-size:11px">${tr("所有凭据与敏感路径已在设备端与中台双重脱敏，仅机主可见。", "All credentials and sensitive paths are redacted on both device and hub; visible only to the owner.")}</div>
          <div id="device-doctor-body">
            ${renderDoctorBody(cachedDoctor, { loading: !cachedDoctor })}
          </div>
        </section>
      </aside>
    </div>
  `;

  bindBackdropClose(root.querySelector("[data-drawer-backdrop]"), () => {
    setState({ selectedDeviceId: null });
  });
  root.querySelector("#device-drawer-close")?.addEventListener("click", () => {
    setState({ selectedDeviceId: null });
  });
  root.querySelector("#btn-copy-device-drawer-ui-cmd")?.addEventListener("click", () => {
    void copyText(deviceUiCmd, tr("已复制本机授权命令", "Copied local authorization command"));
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
      if (statusEl) statusEl.textContent = tr("已下发设置，等待设备确认…", "Settings sent, waiting for device confirmation…");
      confirmed = await waitForSettingsResult(res.request_id, statusEl);
    } catch (err) {
      showToast(err.message || tr("下发设置失败", "Failed to send settings"), true);
    } finally {
      if (!confirmed && saveBtn) saveBtn.disabled = !canSubmitRemote;
    }
  });

  root.querySelector("#device-imessage-test-btn")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const targets = parseTargetsInput(root.querySelector("#device-imessage-targets")?.value || "");
    const target = targets[0] || "";
    if (!target) {
      showToast(tr("请先在白名单里填写至少一个联系人（手机号或 Apple ID）", "Add at least one contact (phone number or Apple ID) to the allowlist first"), true);
      return;
    }
    if (btn) btn.disabled = true;
    try {
      const res = await api.testDeviceImessage(dev.id, target);
      showToast(isEn() ? `Test alert delivered to ${target} (${res.result?.latency_ms || 0}ms)` : `测试提醒已送达 ${target}（耗时 ${res.result?.latency_ms || 0}ms）`);
    } catch (err) {
      showToast(isEn() ? `Test alert failed: ${err.message}` : `测试提醒失败：${err.message}`, true);
    } finally {
      if (btn) btn.disabled = !dev.online;
    }
  });

  root.querySelectorAll("[data-device-worker-toggle]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const workerKey = btn.getAttribute("data-device-worker-toggle") || "";
      const nextEnabled = btn.getAttribute("data-next-enabled") === "1";
      if (!workerKey) return;
      btn.disabled = true;
      const statusEl = root.querySelector("#device-settings-apply-status");
      let confirmed = false;
      try {
        const res = await api.updateDeviceSettings(dev.id, {
          worker_enabled: { worker_key: workerKey, enabled: nextEnabled },
        });
        if (statusEl) {
          statusEl.textContent = isEn()
            ? `Sent ${nextEnabled ? "enable" : "disable"} command for worker "${workerKey}", waiting for device confirmation…`
            : `已下发 Worker「${workerKey}」${nextEnabled ? "启用" : "停用"}指令，等待设备确认…`;
        }
        confirmed = await waitForSettingsResult(res.request_id, statusEl);
      } catch (err) {
        showToast(err.message || tr("下发 Worker 开关失败", "Failed to toggle worker"), true);
      } finally {
        if (!confirmed) btn.disabled = !canSubmitRemote;
      }
    });
  });

  root.querySelectorAll("[data-device-transcript-toggle]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const workerKey = btn.getAttribute("data-device-transcript-toggle") || "";
      const nextVal = btn.getAttribute("data-next-transcript") === "1";
      if (!workerKey) return;
      btn.disabled = true;
      const statusEl = root.querySelector("#device-settings-apply-status");
      let confirmed = false;
      try {
        const res = await api.updateDeviceSettings(dev.id, {
          worker_transcript_excerpts: { worker_key: workerKey, enabled: nextVal },
        });
        if (statusEl) {
          statusEl.textContent = isEn()
            ? `Sent ${nextVal ? "enable" : "disable"} execution excerpts command for worker "${workerKey}", waiting for device confirmation…`
            : `已下发 Worker「${workerKey}」过程留痕${nextVal ? "开启" : "关闭"}指令，等待设备确认…`;
        }
        confirmed = await waitForSettingsResult(res.request_id, statusEl);
      } catch (err) {
        showToast(err.message || tr("下发过程留痕开关失败", "Failed to toggle execution excerpts"), true);
      } finally {
        if (!confirmed) {
          const wObj = devWorkers.find((x) => x.worker_key === workerKey);
          const src = resolveDeviceTranscriptSource(wObj);
          btn.disabled = !(canSubmitRemote && deviceSupportsTranscriptSource(cap, src));
        }
      }
    });
  });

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
    if (btn) btn.disabled = true;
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
          return;
        }
      }
      await loadDoctor();
    } catch (err) {
      showToast(err.message || tr("触发自检失败", "Failed to trigger health check"), true);
    } finally {
      if (btn) btn.disabled = !dev.online;
    }
  });

  void loadDoctor();
}

registerUiModule("device-drawer", { clearCache: clearDeviceDrawerCache });
