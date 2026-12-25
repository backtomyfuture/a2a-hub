// 设备设置与健康自检抽屉：
// - 管理对应设备的远程设置（iMessage 唤醒开关与联系人白名单、已有 Worker 启停、T3 Worker 执行过程留痕开关）
// - 展示脱敏后的本机 Doctor 健康自检结果并触发重新自检
// 安全边界：前端仅下发 imessage / worker_enabled / worker_transcript_excerpts 白名单字段，绝不暴露或编辑自定义 Worker 的 EXEC_CONTROL_KEYS。
import { resolveDeviceConnectionStatus } from "../agent-view-model.js";
import { api } from "../api.js";
import { deviceAvatar, uiIcon } from "../icons.js";
import { getDeviceById, setState, store } from "../state.js";
import { bindBackdropClose, escapeHtml, formatRelativeTime, showToast } from "../utils.js";

const SETTINGS_ERROR_TEXT = {
  remote_settings_disabled: "该电脑未开启远程设备设置（请在 app.env 设置 AH_REMOTE_DEVICE_SETTINGS=1）",
  invalid_payload: "设置参数格式不合法",
  worker_not_found: "找不到指定的本机 Worker",
  not_t3_worker: "该工具不是 T3 Worker，不支持此设置",
  device_upgrade_required: "该电脑客户端版本较旧，不支持远程修改执行过程留痕开关，请先在该电脑运行 ah update 升级",
  write_failed: "写入本机配置失败",
  apply_failed: "应用设备设置失败",
};

const DOCTOR_LEVEL_META = {
  OK: { label: "正常", cls: "pill-success" },
  INFO: { label: "提示", cls: "" },
  WARN: { label: "告警", cls: "pill-warning" },
  FAIL: { label: "异常", cls: "pill-danger" },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let cachedDoctorByDevice = new Map();
let doctorFetchSeq = 0;

export function clearDeviceDrawerCache() {
  cachedDoctorByDevice = new Map();
  doctorFetchSeq += 1;
}

function formatSettingsApplyStatus(applied) {
  if (!applied || typeof applied !== "object") return "";
  const when = applied.at ? formatRelativeTime(applied.at) : "刚刚";
  if (applied.ok) return `最近一次下发（${when}）：已生效`;
  const reason = SETTINGS_ERROR_TEXT[applied.code] || applied.message || applied.code || "未知原因";
  return `最近一次下发（${when}）：<span style="color:var(--danger)">未生效</span> · ${escapeHtml(reason)}`;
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

function isT3DeviceWorker(w, cap) {
  if (!w || typeof w !== "object") return false;
  if (w.metadata?.worker_kind === "script") return false;
  if (typeof w.metadata?.save_transcript_excerpts === "boolean") return true;
  // 已升级新设备以服务端上报布尔字段为唯一权威，避免对非标准 key 自定义工具渲染幽灵禁用行。
  if (cap?.supports_worker_transcript_toggle === true || w.metadata?.worker_kind) return false;
  const key = String(w.worker_key || "").trim().toLowerCase();
  const platform = String(w.platform || "").trim().toLowerCase();
  const preset = String(w.preset || "").trim().toLowerCase();
  return key === "t3" || platform === "t3" || preset === "t3";
}

function renderT3TranscriptControl(w, { dev, cap, remoteEnabled }) {
  const rawVal = w.metadata?.save_transcript_excerpts;
  const hasKnownBool = typeof rawVal === "boolean";
  const valueLabel = rawVal === true ? "已开启" : rawVal === false ? "已关闭" : "";
  const valueCls = rawVal === true ? "pill-success" : "";
  const supportsToggle = cap?.supports_worker_transcript_toggle === true;

  let stateLabel = "";
  let stateCls = "";
  let stateHint = "";
  let canToggle = false;
  if (!dev?.online) {
    stateLabel = "设备离线";
    stateHint = "设备离线，上线后可调整";
  } else if (!supportsToggle) {
    stateLabel = "需升级";
    stateCls = "pill-warning";
    stateHint = "请在该电脑运行 ah update 升级后远程管理";
  } else if (!remoteEnabled) {
    stateLabel = "仅本机管理";
    stateHint = "可在该电脑运行 ah ui 管理，或在 app.env 开启 AH_REMOTE_DEVICE_SETTINGS=1";
  } else {
    canToggle = Boolean(w.worker_key);
  }

  const nextVal = rawVal === true ? "0" : "1";
  const toggleBtnText = rawVal === true ? "关闭留痕" : "开启留痕";

  return `
    <div style="margin-top:8px;padding-top:8px;border-top:1px dashed var(--border)" data-device-transcript-row="${escapeHtml(w.worker_key || "")}">
      <div class="row-between" style="gap:8px;flex-wrap:wrap">
        <div class="row" style="gap:6px;flex-wrap:wrap;min-width:0">
          <span style="font-size:12px;font-weight:500">执行过程留痕</span>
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
      <div class="muted" style="font-size:11px;margin-top:4px">仅保存 T3 公开阶段进展与结构化里程碑（不含思考过程/工具原文/子任务正文），已脱敏上传至 Hub</div>
    </div>
  `;
}

function renderDoctorBody(report, { loading = false, error = "" } = {}) {
  if (loading && !report) {
    return `<div class="muted" style="font-size:12px">正在加载设备自检报告…</div>`;
  }
  if (error) {
    return `<div class="error-banner" style="font-size:12px">${escapeHtml(error)}</div>`;
  }
  if (!report) {
    return `<div class="muted" style="font-size:12px">暂无自检报告。设备上线后会自动上报一次，也可点击右上角「立即重新自检」。</div>`;
  }
  const summary = report.summary || { ok: 0, info: 0, warn: 0, fail: 0 };
  const checks = Array.isArray(report.checks) ? report.checks : [];
  const reportedWhen = report.checked_at || report.reported_at || report.generated_at;
  return `
    <div class="row" style="gap:6px;flex-wrap:wrap;margin-bottom:8px">
      <span class="pill pill-success">正常 ${Number(summary.ok || 0)}</span>
      <span class="pill">提示 ${Number(summary.info || 0)}</span>
      <span class="pill ${Number(summary.warn || 0) > 0 ? "pill-warning" : ""}">告警 ${Number(summary.warn || 0)}</span>
      <span class="pill ${Number(summary.fail || 0) > 0 ? "pill-danger" : ""}">异常 ${Number(summary.fail || 0)}</span>
      ${reportedWhen ? `<span class="muted" style="font-size:11px;margin-left:auto">更新于 ${escapeHtml(formatRelativeTime(reportedWhen))}</span>` : ""}
    </div>
    ${
      checks.length
        ? `<div class="stack-sm">
            ${checks
              .map((c) => {
                const levelKey = String(c.level || "INFO").trim().toUpperCase();
                const meta = DOCTOR_LEVEL_META[levelKey] || DOCTOR_LEVEL_META.INFO;
                return `<div class="row" style="align-items:flex-start;gap:8px;font-size:12px;padding:6px 8px;border:1px solid var(--border);border-radius:6px">
                  <span class="pill ${meta.cls}" style="flex-shrink:0">${escapeHtml(meta.label)}</span>
                  <span style="word-break:break-word">${escapeHtml(c.message || "")}</span>
                </div>`;
              })
              .join("")}
          </div>`
        : `<div class="muted" style="font-size:12px">无详细检查项。</div>`
    }
  `;
}

export function refreshDeviceDrawerStatus(root) {
  const dev = store.selectedDeviceId ? getDeviceById(store.selectedDeviceId) : null;
  if (!dev || !root) return;
  const statusEl = root.querySelector("[data-device-drawer-status]");
  if (statusEl) {
    const cap = dev.capabilities && typeof dev.capabilities === "object" ? dev.capabilities : {};
    const remoteEnabled = cap.remote_settings_enabled === true;
    const devWorkers = (store.state?.agents || []).filter((a) => a.kind === "device-worker" && a.device_id === dev.id);
    const devConn = resolveDeviceConnectionStatus(dev, devWorkers);
    const seenPart = devConn.needsOnboarding ? "尚未上线" : `最近活跃 ${formatRelativeTime(dev.last_seen_at)}`;
    statusEl.textContent = `${devConn.label} · ${seenPart} · ${
      remoteEnabled ? "已开启远程设备设置" : "未开启远程设备设置"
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

  const cap = dev.capabilities && typeof dev.capabilities === "object" ? dev.capabilities : {};
  const remoteEnabled = cap.remote_settings_enabled === true;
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
                ${dev.is_local ? `<span class="pill pill-primary">这台电脑</span>` : ""}
              </div>
              <div class="muted mono truncate" style="font-size:12px">${escapeHtml(dev.id)} · ${escapeHtml(dev.os_info || dev.platform || "未知系统")}</div>
            </div>
          </div>
          <button type="button" class="btn btn-ghost btn-sm" id="device-drawer-close">关闭</button>
        </div>

        <div class="row-between card" style="padding:10px 12px;margin-bottom:14px;background:var(--bg);gap:8px;flex-wrap:wrap">
          <div style="font-size:12px" data-device-drawer-status>
            ${escapeHtml(devConn.label)} · ${devConn.needsOnboarding ? "尚未上线" : `最近活跃 ${formatRelativeTime(dev.last_seen_at)}`} · ${
              remoteEnabled ? "已开启远程设备设置" : "未开启远程设备设置"
            }
          </div>
          <span class="pill ${remoteEnabled ? "pill-success" : ""}">${remoteEnabled ? "可远程配置" : "仅本机只读"}</span>
        </div>

        ${
          devConn.needsOnboarding
            ? `<div class="device-connect-guide is-first-connect" style="margin-bottom:14px">
                <div class="device-connect-guide-text">
                  <div class="device-connect-guide-title">${uiIcon("link", 13)} <span>这台电脑尚未首次连接</span></div>
                  <div class="muted" style="font-size:12px">在列表页点击「获取连接命令」并在目标电脑运行后，这里将自动同步在线状态与自检报告。</div>
                </div>
              </div>`
            : ""
        }

        ${
          !remoteEnabled
            ? `<div class="card" style="padding:10px 12px;margin-bottom:14px;background:var(--bg);font-size:12px" data-remote-settings-gate>
                <div style="font-weight:600;margin-bottom:4px">远程设备设置当前未开启</div>
                <div class="muted">
                  出于安全边界，远端设备默认禁止中台修改本机配置。如需在控制台远程修改 iMessage 提醒开关或启停本机 Worker，请在该电脑配置目录的 <span class="mono">app.env</span> 中加入
                  <span class="mono">AH_REMOTE_DEVICE_SETTINGS=1</span>（兼容旧键 <span class="mono">AH_REMOTE_WORKSPACE_EDIT=1</span>），保存后无需重启（内嵌 Hub 设备默认已开启）。
                </div>
              </div>`
            : ""
        }

        <section class="stack-sm card" style="padding:12px;margin-bottom:14px;background:var(--bg)" data-imessage-settings-section>
          <div class="row-between">
            <h3 style="margin:0;font-size:14px">iMessage 提醒设置</h3>
            <span class="pill ${imEnabled ? "pill-success" : ""}">${imEnabled ? "已开启" : "未开启"}</span>
          </div>
          ${
            !isMac
              ? `<div class="muted" style="font-size:12px">当前设备不是 macOS，不支持通过本机「信息」应用发送提醒。</div>`
              : `
                ${
                  overriddenByEnv.length
                    ? `<div class="card" style="padding:8px 10px;border-color:var(--warn, #b26a00);font-size:12px;color:var(--warn, #b26a00)" data-env-override-warning>
                        ⚠ 检测到进程环境变量覆盖了 <span class="mono">${escapeHtml(overriddenByEnv.join(", "))}</span>，修改 <span class="mono">app.env</span> 后需移除对应环境变量并重启守护进程才能生效。
                      </div>`
                    : ""
                }
                <form id="device-imessage-form" class="stack-sm">
                  <label class="row" style="gap:8px;cursor:pointer;font-size:13px">
                    <input type="checkbox" id="device-imessage-enabled" name="imessage_enabled" ${imEnabled ? "checked" : ""} ${canSubmitRemote ? "" : "disabled"} />
                    <span>允许这台 Mac 发送 iMessage 提醒（<span class="mono">AH_IMESSAGE_WAKE</span>）</span>
                  </label>
                  <label class="field">
                    <span>允许接收提醒的联系人白名单（<span class="mono">AH_IMESSAGE_WAKE_TARGETS</span>，每行一个手机号或 Apple ID）</span>
                    <textarea id="device-imessage-targets" name="imessage_targets" rows="3" placeholder="+8613800138000&#10;bot@icloud.com" ${canSubmitRemote ? "" : "disabled"}>${escapeHtml(imTargets.join("\n"))}</textarea>
                  </label>
                  <div class="muted" style="font-size:11px">仅发送简短唤醒词，不含任务正文或附件；白名单仅在机主控制台可见，不会暴露给 Agent 或 MCP 工具。</div>
                  <div class="row-between" style="gap:8px;flex-wrap:wrap">
                    <div class="muted" style="font-size:11px" id="device-settings-apply-status">${formatSettingsApplyStatus(cap.settings_apply)}</div>
                    <div class="row" style="gap:8px">
                      <button type="button" class="btn btn-secondary btn-sm" id="device-imessage-test-btn" ${dev.online ? "" : "disabled"}>发一条测试提醒</button>
                      <button type="submit" class="btn btn-primary btn-sm" id="device-imessage-save-btn" ${canSubmitRemote ? "" : "disabled"}>保存设置</button>
                    </div>
                  </div>
                </form>
              `
          }
        </section>

        <section class="stack-sm card" style="padding:12px;margin-bottom:14px;background:var(--bg)" data-device-workers-section>
          <div class="row-between">
            <h3 style="margin:0;font-size:14px">本机 Worker 启停 (${devWorkers.length})</h3>
            <span class="muted" style="font-size:11px">仅控制已配置 Worker 开关</span>
          </div>
          ${
            devWorkers.length
              ? `<div class="stack-sm">
                  ${devWorkers
                    .map(
                      (w) => `
                    <div style="padding:8px 10px;border:1px solid var(--border);border-radius:6px">
                      <div class="row-between" style="gap:8px">
                        <div style="min-width:0">
                          <div class="truncate" style="font-weight:550;font-size:13px">${escapeHtml(w.name || w.worker_key || w.id)}</div>
                          <div class="muted mono" style="font-size:11px">${escapeHtml(w.worker_key || w.id)} · ${w.enabled !== false ? "已启用" : "已停用"}</div>
                        </div>
                        <button
                          type="button"
                          class="btn btn-sm ${w.enabled !== false ? "btn-secondary" : "btn-primary"}"
                          data-device-worker-toggle="${escapeHtml(w.worker_key || "")}"
                          data-next-enabled="${w.enabled !== false ? "0" : "1"}"
                          ${canSubmitRemote && w.worker_key ? "" : "disabled"}
                        >
                          ${w.enabled !== false ? "停用" : "启用"}
                        </button>
                      </div>
                      ${isT3DeviceWorker(w, cap) ? renderT3TranscriptControl(w, { dev, cap, remoteEnabled }) : ""}
                    </div>
                  `
                    )
                    .join("")}
                </div>`
              : `<div class="muted" style="font-size:12px">这台电脑尚未注册本地 Worker。</div>`
          }
        </section>

        <section class="stack-sm card" style="padding:12px;background:var(--bg)" data-device-doctor-section>
          <div class="row-between">
            <h3 style="margin:0;font-size:14px">健康自检（Doctor）</h3>
            <button type="button" class="btn btn-secondary btn-sm" id="device-doctor-refresh-btn" ${dev.online ? "" : "disabled"}>
              ${uiIcon("retry", 12)} 立即重新自检
            </button>
          </div>
          <div class="muted" style="font-size:11px">所有凭据与敏感路径已在设备端与中台双重脱敏，仅机主可见。</div>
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

  const waitForSettingsResult = async (requestId, statusEl) => {
    for (let i = 0; i < 30; i++) {
      await sleep(1000);
      await refreshFn();
      const latest = getDeviceById(dev.id)?.capabilities?.settings_apply;
      if (latest?.request_id === requestId) {
        if (statusEl) statusEl.innerHTML = formatSettingsApplyStatus(latest);
        showToast(latest.ok ? "设备设置已生效" : `设置未生效：${SETTINGS_ERROR_TEXT[latest.code] || latest.message || latest.code}`, !latest.ok);
        renderDeviceDrawer(root, refreshFn);
        return true;
      }
    }
    if (statusEl) statusEl.textContent = "已下发，设备暂未确认（可稍后刷新查看）。";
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
      if (statusEl) statusEl.textContent = "已下发设置，等待设备确认…";
      confirmed = await waitForSettingsResult(res.request_id, statusEl);
    } catch (err) {
      showToast(err.message || "下发设置失败", true);
    } finally {
      if (!confirmed && saveBtn) saveBtn.disabled = !canSubmitRemote;
    }
  });

  root.querySelector("#device-imessage-test-btn")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const targets = parseTargetsInput(root.querySelector("#device-imessage-targets")?.value || "");
    const target = targets[0] || "";
    if (!target) {
      showToast("请先在白名单里填写至少一个联系人（手机号或 Apple ID）", true);
      return;
    }
    if (btn) btn.disabled = true;
    try {
      const res = await api.testDeviceImessage(dev.id, target);
      showToast(`测试提醒已送达 ${target}（耗时 ${res.result?.latency_ms || 0}ms）`);
    } catch (err) {
      showToast(`测试提醒失败：${err.message}`, true);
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
        if (statusEl) statusEl.textContent = `已下发 Worker「${workerKey}」${nextEnabled ? "启用" : "停用"}指令，等待设备确认…`;
        confirmed = await waitForSettingsResult(res.request_id, statusEl);
      } catch (err) {
        showToast(err.message || "下发 Worker 开关失败", true);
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
        if (statusEl) statusEl.textContent = `已下发 Worker「${workerKey}」过程留痕${nextVal ? "开启" : "关闭"}指令，等待设备确认…`;
        confirmed = await waitForSettingsResult(res.request_id, statusEl);
      } catch (err) {
        showToast(err.message || "下发过程留痕开关失败", true);
      } finally {
        if (!confirmed) btn.disabled = !(canSubmitRemote && cap.supports_worker_transcript_toggle === true);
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
      if (bodyEl) bodyEl.innerHTML = renderDoctorBody(cachedDoctorByDevice.get(dev.id) || null, { error: err.message || "加载自检报告失败" });
    }
  };

  root.querySelector("#device-doctor-refresh-btn")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const bodyEl = root.querySelector("#device-doctor-body");
    if (btn) btn.disabled = true;
    try {
      const res = await api.refreshDeviceDoctor(dev.id);
      const reqId = res?.request_id || "";
      showToast("已触发设备重新自检，等待上报…");
      for (let i = 0; i < 20; i++) {
        await sleep(1000);
        const latest = await api.getDeviceDoctor(dev.id).catch(() => null);
        const report = latest?.report || null;
        if (report && (!reqId || report.request_id === reqId)) {
          cachedDoctorByDevice.set(dev.id, report);
          if (bodyEl) bodyEl.innerHTML = renderDoctorBody(report);
          await refreshFn();
          showToast("设备自检报告已更新");
          return;
        }
      }
      await loadDoctor();
    } catch (err) {
      showToast(err.message || "触发自检失败", true);
    } finally {
      if (btn) btn.disabled = !dev.online;
    }
  });

  void loadDoctor();
}
