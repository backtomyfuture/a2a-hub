// 共享本机节点管理面板（零构建原生 ESM，Issue #205 PR 2）。
// 同时供 Hub 控制台 /#local-node 抽屉与独立 ah ui 使用，严格克制在本机独占 4 项。

import { getLocale, isEn, localizeHubSystemText, tr, translateErrorMessage } from "../i18n.js";

function esc(str) {
  return String(str ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[ch]);
}

function isLoopbackLocation() {
  try {
    const h = String(window.location?.hostname || "").toLowerCase();
    return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
  } catch {
    return true;
  }
}

export function mountLocalNodePanel(container, {
  apiBase = "/api/v1/local-node",
  getCsrfToken = () => "",
  mode = "device",
  readOnly = false,
  onChanged = null,
} = {}) {
  if (!container) return { refresh: async () => {}, destroy: () => {} };
  const base = String(apiBase || "/api/v1/local-node").replace(/\/+$/, "");
  let destroyed = false;
  let csrfToken = String(getCsrfToken() || "");
  let effectiveReadOnly = Boolean(readOnly) || !isLoopbackLocation();
  let state = {
    session: null,
    connection: null,
    hostedPolicy: null,
    workers: [],
    presets: [],
    t3Items: [],
    doctor: null,
    logs: null,
    activeTab: "connection",
    busy: false,
    flash: null,
    t3Fallback: null,
    upgradePreview: null,
  };

  function isHostedMode() {
    return Boolean(state.session?.hosted || state.connection?.hosted || state.hostedPolicy?.hosted);
  }

  async function reqJson(subPath, { method = "GET", body = null } = {}) {
    const headers = {
      Accept: "application/json",
      "X-AH-Locale": getLocale(),
    };
    if (body !== null) headers["Content-Type"] = "application/json";
    if (method !== "GET" && method !== "HEAD") {
      const tok = csrfToken || String(getCsrfToken() || "");
      if (tok) headers["X-AH-Local-CSRF"] = tok;
    }
    const resp = await fetch(`${base}${subPath}`, {
      method,
      credentials: "same-origin",
      headers,
      ...(body !== null ? { body: JSON.stringify(body) } : {}),
    });
    const text = await resp.text();
    let json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { ok: false, error: text || `HTTP ${resp.status}` };
    }
    if (!resp.ok) {
      const rawMsg = json.message || json.error || `HTTP ${resp.status}`;
      const code = json.error || "";
      const err = new Error(isEn() ? translateErrorMessage(rawMsg, code) : rawMsg);
      err.rawMessage = rawMsg;
      err.status = resp.status;
      err.code = code;
      err.payload = json;
      throw err;
    }
    return json;
  }

  function setFlash(kind, text) {
    state.flash = text ? { kind, text } : null;
    render();
  }

  async function loadAll() {
    if (effectiveReadOnly) {
      render();
      return;
    }
    state.busy = true;
    render();
    try {
      const ses = await reqJson("/session");
      state.session = ses;
      if (ses.csrf_token) csrfToken = ses.csrf_token;
      const reqs = [
        reqJson("/connection"),
        reqJson("/workers"),
        ses.hosted ? reqJson("/hosted-policy") : reqJson("/t3-auth"),
      ];
      const [connRes, workersRes, thirdRes] = await Promise.all(reqs);
      state.connection = connRes.connection || null;
      state.workers = workersRes.workers || [];
      state.presets = workersRes.presets || [];
      if (ses.hosted) {
        state.hostedPolicy = thirdRes.policy || null;
        state.t3Items = [];
      } else {
        state.hostedPolicy = null;
        state.t3Items = thirdRes.items || [];
      }
    } catch (err) {
      if (err.status === 403 && err.payload?.error) {
        effectiveReadOnly = true;
      }
      state.flash = { kind: "err", text: err.message || tr("加载本机节点状态失败", "Failed to load local node status") };
    } finally {
      state.busy = false;
      if (!destroyed) render();
    }
  }

  function renderConnectionTab() {
    const c = state.connection || {};
    const lock = c.daemon_lock || {};
    const svc = c.service || {};
    const dis = effectiveReadOnly ? "disabled" : "";
    const en = isEn();
    const lockText = lock.status === "running"
      ? (en ? `Running (PID ${esc(lock.pid)})` : `运行中 (PID ${esc(lock.pid)})`)
      : lock.status === "stale"
        ? tr("已停止（残留锁）", "Stopped (stale lock)")
        : tr("未运行", "Not running");
    const svcDetail = svc.label || svc.unit || "";
    const svcText = svc.installed
      ? (svc.kind ? `${esc(svc.kind)}${svcDetail ? ` (${esc(svcDetail)})` : ""}` : esc(svcDetail || tr("已安装", "Installed")))
      : tr("未安装", "Not installed");

    if (isHostedMode()) {
      const hp = state.hostedPolicy || {};
      const statusText = hp.revoked
        ? tr("已撤权（需重新配对）", "Revoked (re-pair required)")
        : hp.disabled
          ? tr("已离线停用", "Disabled offline")
          : tr("受限运行就绪", "Restricted mode active");
      const allowedCount = Object.keys(hp.allowed_workers || {}).length;
      const wsCount = Object.keys(hp.authorized_workspaces || {}).length;
      const pendingCount = Array.isArray(hp.pending_confirmations) ? hp.pending_confirmations.length : 0;
      const cancelNote = en
        ? (hp.cancellation_notice?.en || "Disabling or revoking immediately stops new tasks and signals active local subprocesses; completed external side effects cannot be rolled back.")
        : (hp.cancellation_notice?.zh || "停用或撤权会立即阻止新任务并向运行中的本机子进程发送中止信号；已完成的外部副作用无法自动回滚。");
      return `
        <div class="ln-card">
          <h4>${tr("托管受限模式连接与撤权", "Hosted Restricted Connection & Revocation")}</h4>
          <div class="ln-meta-grid">
            <div><span class="ln-label">${tr("托管状态", "Hosted Status")}</span><strong>${statusText}</strong></div>
            <div><span class="ln-label">${tr("目标中台", "Target Hub")}</span><strong>${esc(c.hub_url || hp.hub_url || "-")}</strong></div>
            <div><span class="ln-label">${tr("已授权工具 / 隔离目录", "Authorized Tools / Dirs")}</span><strong>${allowedCount} / ${wsCount}</strong></div>
            <div><span class="ln-label">${tr("待本机确认", "Pending Confirmations")}</span><strong>${pendingCount}</strong></div>
            <div><span class="ln-label">${tr("凭据状态", "Credentials")}</span><strong>${c.has_token ? tr("已配对（0600 app.env）", "Paired (0600 app.env)") : tr("已清除 / 未配对", "Wiped / Unpaired")}</strong></div>
            <div><span class="ln-label">${tr("Daemon 锁", "Daemon Lock")}</span><strong>${lockText}</strong></div>
          </div>
          <p class="ln-muted">${tr(
            "托管连接使用独立隔离目录与配对协议，禁止在此填写长期凭据或直接切换中台；如需重连或切换中台，请在终端重新运行 <code>ah join --pair</code>。",
            "Hosted connections use an isolated config directory and pairing exchange; manual long-lived tokens and direct Hub switching are disabled. Run <code>ah join --pair</code> to reconnect."
          )}</p>
          <div class="ln-actions" style="margin-top:10px">
            ${!hp.revoked && !hp.disabled ? `<button type="button" id="ln-hosted-disable" class="btn" ${dis}>${tr("离线停用", "Disable Offline")}</button>` : ""}
            ${!hp.revoked && hp.disabled ? `<button type="button" id="ln-hosted-enable" class="btn primary" ${dis}>${tr("重新启用", "Re-enable")}</button>` : ""}
            <button type="button" id="ln-hosted-revoke" class="btn danger" ${dis}>${tr("本机撤权并清除凭据", "Revoke & Wipe Credentials")}</button>
            <button type="button" id="ln-hosted-test" class="btn" ${dis}>${tr("测试连通性", "Test Connection")}</button>
          </div>
          <p class="ln-muted" style="margin-top:8px">${esc(cancelNote)}</p>
        </div>
      `;
    }

    return `
      <div class="ln-card">
        <h4>${tr("节点连接与重连", "Node Connection & Reconnect")}</h4>
        <div class="ln-meta-grid">
          <div><span class="ln-label">${tr("节点模式", "Node Mode")}</span><strong>${esc(c.mode || mode)}</strong></div>
          <div><span class="ln-label">${tr("凭据状态", "Credentials")}</span><strong>${c.has_token ? tr("已配置（0600 app.env）", "Configured (0600 app.env)") : tr("未配置", "Not configured")}</strong></div>
          <div><span class="ln-label">${tr("Daemon 锁", "Daemon Lock")}</span><strong>${lockText}</strong></div>
          <div><span class="ln-label">${tr("自启动服务", "Auto-start Service")}</span><strong>${svcText}</strong></div>
        </div>
        <form id="ln-conn-form" class="ln-form">
          <label>${tr("Hub 地址（支持粘贴 <code>http://&lt;token&gt;@host:port</code>）", "Hub URL (supports pasting <code>http://&lt;token&gt;@host:port</code>)")}
            <input name="hub_url" type="text" value="${esc(c.hub_url || "")}" placeholder="http://127.0.0.1:8787" ${dis}>
          </label>
          <label>${tr("设备 / 机主 Token（留空保持不变，绝不回显）", "Device / Owner Token (leave blank to keep unchanged; never echoed)")}
            <input name="token" type="password" value="" autocomplete="off" placeholder="••••••••" ${dis}>
          </label>
          <div class="ln-row">
            <label>Device ID
              <input name="device_id" type="text" value="${esc(c.device_id || "")}" ${dis}>
            </label>
            <label>${tr("最大并发 (1~32)", "Max Concurrency (1–32)")}
              <input name="max_concurrent" type="number" min="1" max="32" value="${esc(c.max_concurrent || 4)}" ${dis}>
            </label>
          </div>
          <div class="ln-actions">
            <button type="submit" class="btn primary" ${dis}>${tr("保存连接配置", "Save Connection")}</button>
            <button type="button" id="ln-conn-test" class="btn" ${dis}>${tr("测试连通性", "Test Connection")}</button>
          </div>
        </form>
      </div>
    `;
  }

  function renderDoctorTab() {
    const checks = state.doctor?.checks || [];
    const dis = effectiveReadOnly ? "disabled" : "";
    return `
      <div class="ln-card">
        <div class="ln-head-row">
          <h4>${tr("离线 Doctor 体检", "Offline Doctor Diagnostics")}</h4>
          <button type="button" id="ln-run-doctor" class="btn primary" ${dis}>${tr("运行本机 Doctor", "Run Local Doctor")}</button>
        </div>
        ${checks.length ? `
          <ul class="ln-check-list">
            ${checks.map((ck) => {
              const level = String(ck.level || ck.status || "INFO");
              const category = String(ck.category || ck.name || ck.id || "");
              return `
              <li class="ln-check ln-check-${esc(level.toLowerCase())}">
                <strong>[${esc(level)}] ${esc(category)}</strong>
                <span>${esc(localizeHubSystemText(ck.message || ck.detail || ""))}</span>
              </li>
            `;
            }).join("")}
          </ul>
        ` : `<p class="ln-muted">${tr("点击上方按钮在离线或断网状态下执行本机环境体检。", "Click the button above to run local diagnostics even when offline.")}</p>`}
      </div>
      <div class="ln-card">
        <div class="ln-head-row">
          <h4>${tr("本机脱敏日志（daemon.log）", "Redacted Local Logs (daemon.log)")}</h4>
          <button type="button" id="ln-load-logs" class="btn" ${dis}>${tr("刷新最近 200 行", "Load Last 200 Lines")}</button>
        </div>
        <pre class="ln-log-box">${esc(state.logs ? (state.logs.exists ? (state.logs.text || tr("(日志为空)", "(Log is empty)")) : tr("未找到 daemon.log", "daemon.log not found")) : tr("点击「刷新最近 200 行」加载脱敏日志。", 'Click "Load Last 200 Lines" to view redacted logs.'))}</pre>
      </div>
    `;
  }

  function upgradeReasonText(reason) {
    const map = isEn()
      ? {
          legacy_template_matched: "Matches legacy built-in template; safe to upgrade while keeping custom settings and binary path.",
          missing_output_mode: "Command already uses the new template; output_mode=jsonl can be added.",
          already_upgraded: "Already on the new built-in template.",
          hand_edited: "Skipped because command or resume_command was manually edited.",
          binary_mismatch: "Skipped because binary path does not match the built-in CLI or differs between command and resume_command.",
          output_mode_conflict: "Skipped because explicit output_mode conflicts with the new template.",
          concurrent_modification: "Skipped because workers.json changed before write; preview again.",
          new_templates_disabled: "Skipped because AH_LEGACY_CLI_TEMPLATES=1 rollback switch is active.",
        }
      : {
          legacy_template_matched: "匹配旧版内置模板，可安全升级（保留开关、工作区、审批、模型、环境、热池与原二进制路径）。",
          missing_output_mode: "命令已为新模板，可补齐 output_mode=jsonl。",
          already_upgraded: "已是新版内置模板，无需升级。",
          hand_edited: "检测到命令或续聊模板已被手工修改，已跳过。",
          binary_mismatch: "二进制路径不匹配内置 CLI 或与续聊路径不一致，已跳过。",
          output_mode_conflict: "显式手填的 output_mode 与新模板冲突，已跳过。",
          concurrent_modification: "写前检测到 workers.json 已被并发修改，已跳过，请重新预览。",
          new_templates_disabled: "当前启用了 AH_LEGACY_CLI_TEMPLATES=1 回退开关，已暂停升级。",
        };
    return map[reason] || String(reason || "");
  }

  function renderHostedWorkersTab() {
    const dis = effectiveReadOnly ? "disabled" : "";
    const en = isEn();
    const hp = state.hostedPolicy || {};
    const pending = Array.isArray(hp.pending_confirmations) ? hp.pending_confirmations : [];
    const workspaces = Object.values(hp.authorized_workspaces || {});
    const tools = Array.isArray(hp.discovered_tools) ? hp.discovered_tools : [];
    const allowedMap = hp.allowed_workers || {};

    return `
      <div class="ln-card">
        <div class="ln-head-row">
          <h4>${tr("待本机确认的任务执行轮次", "Pending Local Execution Confirmations")} (${pending.length})</h4>
          <button type="button" id="ln-hosted-refresh" class="btn" ${dis}>${tr("刷新", "Refresh")}</button>
        </div>
        ${pending.length ? `
          <div class="ln-worker-list">
            ${pending.map((p) => `
              <div class="ln-worker-item" style="flex-direction:column;align-items:stretch" data-pending-key="${esc(p.confirmation_key)}">
                <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px">
                  <div>
                    <strong>${esc(p.worker_key)}</strong>
                    <span class="ln-badge">${esc(p.access_level)}</span>
                    <span class="ln-badge">${esc(p.workspace)}</span>
                    <div class="ln-code">${en ? "Task" : "任务"}: ${esc(p.task_id)} · ${en ? "Round" : "轮次"}: ${esc(String(p.execution_round || "").slice(0, 16))}</div>
                    <div class="ln-muted">${en ? "Directory" : "隔离目录"}: <code>${esc(p.workspace_real_path)}</code></div>
                    ${p.input_preview ? `<div class="ln-muted" style="margin-top:4px">${esc(p.input_preview)}</div>` : ""}
                  </div>
                  <div class="ln-actions" style="flex-shrink:0">
                    <button type="button" class="btn primary ln-hosted-decide" data-key="${esc(p.confirmation_key)}" data-decision="approved" ${dis}>${tr("批准本次执行", "Approve Run")}</button>
                    <button type="button" class="btn danger ln-hosted-decide" data-key="${esc(p.confirmation_key)}" data-decision="rejected" ${dis}>${tr("拒绝", "Reject")}</button>
                  </div>
                </div>
              </div>
            `).join("")}
          </div>
        ` : `<p class="ln-muted">${tr("当前无待确认的任务轮次。所有托管执行均绑定任务 ID、执行轮次、目录与实际参数，并由本机私钥签名校验。", "No pending task rounds. Every hosted execution is HMAC-bound locally to task ID, execution round, isolated directory, and exact parameters.")}</p>`}
      </div>

      <div class="ln-card">
        <h4>${tr("本机已授权隔离目录", "Locally Authorized Isolated Directories")} (${workspaces.length})</h4>
        ${workspaces.length ? `
          <div class="ln-worker-list" style="margin-bottom:10px">
            ${workspaces.map((ws) => `
              <div class="ln-worker-item">
                <div>
                  <strong>${esc(ws.name)}</strong>
                  <div class="ln-code">${esc(ws.real_path || ws.path)}</div>
                </div>
                <button type="button" class="btn danger ln-hosted-del-ws" data-name="${esc(ws.name)}" ${dis}>${tr("移除授权", "Revoke Dir")}</button>
              </div>
            `).join("")}
          </div>
        ` : `<p class="ln-muted">${tr("尚未授权任何隔离目录。托管模式禁止默认访问主目录或文稿目录，必须先在此添加隔离项目目录。", "No isolated directories authorized yet. Default home/Documents access is blocked in hosted mode.")}</p>`}
        <form id="ln-hosted-ws-form" class="ln-form">
          <div class="ln-row">
            <label>${tr("目录别名", "Workspace Alias")}
              <input name="name" type="text" required placeholder="${tr("例如 sandbox-proj", "e.g. sandbox-proj")}" ${dis}>
            </label>
            <label>${tr("本机绝对路径（禁止符号链接、根目录与主目录）", "Absolute Local Path (no symlinks, / or $HOME)")}
              <input name="path" type="text" required placeholder="/path/to/isolated-project" ${dis}>
            </label>
          </div>
          <div class="ln-actions">
            <button type="submit" class="btn primary" ${dis}>${tr("授权隔离目录", "Authorize Directory")}</button>
          </div>
        </form>
      </div>

      <div class="ln-card">
        <div class="ln-head-row">
          <h4>${tr("本机发现的工具（空权限起步，默认全部关闭）", "Locally Discovered Tools (Empty Start, All Disabled by Default)")}</h4>
          <button type="button" id="ln-scan-workers" class="btn" ${dis}>${tr("重新扫描本机工具", "Rescan Local Tools")}</button>
        </div>
        <p class="ln-muted">${tr(
          "仅开放具备可验证沙箱能力的 CLI；脚本 Worker、全权限参数、远程设置与过程摘录均已硬锁定关闭。",
          "Only CLIs with verifiable sandbox flags can be enabled; script workers, full-permission flags, remote settings, and transcript excerpts are permanently locked off."
        )}</p>
        ${tools.length ? `
          <div class="ln-worker-list" style="margin-top:8px">
            ${tools.map((t) => {
              const grant = allowedMap[t.key] || null;
              const isEnabled = Boolean(grant && grant.enabled === true);
              const curLevel = grant?.access_level || t.default_access_level || "read-only";
              const curWs = new Set(Array.isArray(grant?.workspaces) ? grant.workspaces : []);
              const levels = Array.isArray(t.supported_access_levels) ? t.supported_access_levels : [];
              return `
                <div class="ln-worker-item" style="flex-direction:column;align-items:stretch" data-hosted-tool="${esc(t.key)}">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:10px">
                    <div>
                      <strong>${esc(t.name || t.key)}</strong>
                      <span class="ln-badge">${esc(t.key)}</span>
                      ${t.sandbox_supported
                        ? `<span class="ln-badge" style="background:${isEnabled ? "rgba(34,197,94,0.18);color:#22c55e" : "rgba(127,127,127,0.2)"}">${isEnabled ? tr("已本机授权", "Authorized") : tr("未启用", "Disabled")}</span>`
                        : `<span class="ln-badge" style="background:rgba(239,68,68,0.16);color:#ef4444">${tr("无法保证沙箱 · 保持关闭", "Sandbox unverified · Locked off")}</span>`}
                      <div class="ln-muted" style="margin-top:4px">${esc(en ? (t.sandbox_summary_en || "") : (t.sandbox_summary_zh || ""))}</div>
                    </div>
                  </div>
                  ${t.sandbox_supported ? `
                    <form class="ln-hosted-worker-auth-form ln-form" data-key="${esc(t.key)}" style="margin-top:8px">
                      <div class="ln-row">
                        <label>${tr("沙箱权限级别", "Sandbox Access Level")}
                          <select name="access_level" ${dis}>
                            ${levels.map((lv) => `<option value="${esc(lv)}" ${curLevel === lv ? "selected" : ""}>${esc(lv)}${lv === "workspace-write" ? tr("（高权限：需机主审批+本机确认）", " (high-priv: owner approval + local confirm)") : tr("（只读）", " (read-only)")}</option>`).join("")}
                          </select>
                        </label>
                        <div>
                          <span class="ln-label">${tr("允许访问的隔离目录", "Allowed Isolated Directories")}</span>
                          ${workspaces.length
                            ? workspaces.map((ws) => `
                                <label class="ln-checkbox" style="margin-top:4px">
                                  <input type="checkbox" name="ws" value="${esc(ws.name)}" ${curWs.has(ws.name) ? "checked" : ""} ${dis}>
                                  <span>${esc(ws.name)}</span>
                                </label>
                              `).join("")
                            : `<div class="ln-muted">${tr("请先在上方添加隔离目录", "Authorize an isolated directory above first")}</div>`}
                        </div>
                      </div>
                      <div class="ln-actions">
                        <button type="submit" class="btn primary" data-enable="1" ${dis || workspaces.length === 0 ? "disabled" : ""}>${isEnabled ? tr("保存授权", "Update Authorization") : tr("本机授权启用", "Authorize & Enable")}</button>
                        ${isEnabled ? `<button type="button" class="btn danger ln-hosted-disable-worker" data-key="${esc(t.key)}" ${dis}>${tr("停用此工具", "Disable Tool")}</button>` : ""}
                      </div>
                    </form>
                  ` : ""}
                </div>
              `;
            }).join("")}
          </div>
        ` : `<p class="ln-muted">${tr("尚未在本机发现可用 CLI 工具。", "No local CLI tools discovered yet.")}</p>`}
      </div>
    `;
  }

  function renderWorkersTab() {
    if (isHostedMode()) return renderHostedWorkersTab();
    const dis = effectiveReadOnly ? "disabled" : "";
    const preview = state.upgradePreview;
    return `
      <div class="ln-card">
        <div class="ln-head-row">
          <h4>${tr("本机 Workers（workers.json）", "Local Workers (workers.json)")}</h4>
          <button type="button" id="ln-scan-workers" class="btn" ${dis}>${tr("一键扫描本机 CLI", "Scan Local CLIs")}</button>
        </div>
        ${state.workers.length ? `
          <div class="ln-worker-list">
            ${state.workers.map((w) => {
              const showTranscriptToggle = typeof w.save_transcript_excerpts === "boolean";
              const saveTranscriptOn = w.save_transcript_excerpts === true;
              const isT3Transcript = (w.transcript_excerpts_source || "") === "t3" || (!w.transcript_excerpts_source && (w.preset === "t3" || w.key === "t3"));
              const up = w.template_upgrade || null;
              const showUpgradeBadge = Boolean(up && up.status === "upgrade_available");
              const showUpToDate = Boolean(up && up.status === "already_upgraded");
              const showSkippedHint = Boolean(
                up &&
                  up.status === "skipped" &&
                  ["output_mode_conflict", "hand_edited", "binary_mismatch", "new_templates_disabled"].includes(up.reason)
              );
              const isPreviewOpen = preview && preview.key === w.key;
              return `
              <div class="ln-worker-item" style="flex-direction:column;align-items:stretch">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:10px">
                  <div>
                    <strong>${esc(w.key)}</strong>
                    <span class="ln-badge">${esc(w.kind)}</span>
                    ${w.preset ? `<span class="ln-badge">${esc(w.preset)}</span>` : ""}
                    ${showUpgradeBadge ? `<span class="ln-badge" style="background:rgba(245,158,11,0.22);color:#f59e0b">${tr("可升级模板", "Template upgrade available")}</span>` : ""}
                    ${showUpToDate ? `<span class="ln-badge" style="background:rgba(34,197,94,0.18);color:#22c55e">${tr("新模板", "Up to date")}</span>` : ""}
                    <div class="ln-code">${esc(w.command)}</div>
                    ${showSkippedHint ? `<div class="ln-muted" style="margin-top:4px" data-upgrade-skip="${esc(w.key)}">${esc(upgradeReasonText(up.reason))}</div>` : ""}
                    ${showTranscriptToggle ? `
                      <label class="ln-checkbox" style="margin-top:6px;align-items:flex-start">
                        <input type="checkbox" class="ln-toggle-transcript" data-key="${esc(w.key)}" ${saveTranscriptOn ? "checked" : ""} ${dis}>
                        <span>
                          ${isT3Transcript ? `
                            <strong>${tr("保存执行过程摘要", "Save execution summary excerpts")}</strong>${tr("（默认开启）", " (on by default)")}<br>
                            <span class="ln-muted">${tr(
                              "保存执行过程摘要（默认开启）：仅保存 T3 公开阶段进展与结构化里程碑（不含思考过程、工具原文或子任务正文），脱敏上传至 Hub 后对有该任务读权限的角色（含 Leader）可见；可随时关闭。",
                              "Save execution summary excerpts (on by default): stores only T3 public phase progress and structured milestones (no private thoughts, raw tool I/O, or subtask bodies), redacted and uploaded to Hub for roles with task read access (including Leaders); can be turned off anytime."
                            )}</span>
                          ` : `
                            <strong>${tr("保存执行过程摘要", "Save execution summary excerpts")}</strong>${tr(" · 默认关闭", " · off by default")}<br>
                            <span class="ln-muted">${tr(
                              "默认关闭：开启后才保存阶段文字与结构化里程碑（不含隐藏推理、命令、输入回显、工具原文或子任务正文）。阶段文字可能包含业务信息，脱敏上传至 Hub 后对有该任务读权限的角色（含 Leader）可见；关闭后仅保留基础心跳与安全计数，已存历史不会自动删除。",
                              "Off by default: when enabled, stores phase notes and structured milestones (no hidden reasoning, commands, input echoes, raw tool output, or subtask bodies). Phase notes may contain business information and are redacted and uploaded to Hub for roles with task read access (including Leaders); turning it off keeps only base heartbeat and safe counts without deleting saved history."
                            )}</span>
                          `}
                        </span>
                      </label>
                    ` : ""}
                  </div>
                  <div class="ln-actions" style="flex-shrink:0">
                    ${showUpgradeBadge ? `<button type="button" class="btn ln-preview-upgrade" data-key="${esc(w.key)}" ${dis}>${tr("预览升级", "Preview Upgrade")}</button>` : ""}
                    <button type="button" class="btn danger ln-del-worker" data-key="${esc(w.key)}" ${dis}>${tr("删除", "Delete")}</button>
                  </div>
                </div>
                ${isPreviewOpen ? `
                  <div class="ln-callout warn" data-upgrade-preview="${esc(w.key)}">
                    <div><strong>${tr("模板升级预览", "Template Upgrade Preview")} (${esc(w.key)})</strong></div>
                    <div class="ln-muted">${esc(upgradeReasonText(preview.reason))}</div>
                    ${(preview.changed_fields || []).map((field) => `
                      <div style="font-size:12px">
                        <strong>${esc(field)}</strong>
                        <div class="ln-code">${tr("旧", "Old")}: ${esc(preview.current?.[field] === null || preview.current?.[field] === undefined ? "(unset)" : preview.current[field])}</div>
                        <div class="ln-code">${tr("新", "New")}: ${esc(preview.next?.[field] === null || preview.next?.[field] === undefined ? "(unset)" : preview.next[field])}</div>
                      </div>
                    `).join("")}
                    <div class="ln-actions">
                      <button type="button" class="btn primary ln-confirm-upgrade" data-key="${esc(w.key)}" data-fp="${esc(preview.expected_fingerprint || "")}" ${dis}>${tr("确认升级此助手", "Confirm Upgrade")}</button>
                      <button type="button" class="btn ln-cancel-upgrade">${tr("取消", "Cancel")}</button>
                    </div>
                  </div>
                ` : ""}
              </div>
            `;
            }).join("")}
          </div>
        ` : `<p class="ln-muted">${tr("当前本机尚未配置 Worker，可点击「一键扫描本机 CLI」或下方新增。", 'No local workers configured yet. Click "Scan Local CLIs" or add one below.')}</p>`}
      </div>
      <div class="ln-card">
        <h4>${tr("新增 / 更新本机 Worker", "Add / Update Local Worker")}</h4>
        <form id="ln-worker-form" class="ln-form">
          <div class="ln-row">
            <label>Key
              <input name="key" type="text" required placeholder="${tr("例如 claude 或 my-script", "e.g. claude or my-script")}" ${dis}>
            </label>
            <label>${tr("类型", "Kind")}
              <select name="kind" ${dis}>
                <option value="agent">agent</option>
                <option value="script">script</option>
              </select>
            </label>
          </div>
          <label>${tr("启动命令（禁止 Shell 管道与重定向）", "Command (no shell pipes or redirects)")}
            <input name="command" type="text" required placeholder="${tr("例如 claude 或 node scripts/job.mjs", "e.g. claude or node scripts/job.mjs")}" ${dis}>
          </label>
          <div class="ln-row">
            <label>${tr("Preset（可选）", "Preset (optional)")}
              <input name="preset" type="text" placeholder="claude / codex / t3 / ..." ${dis}>
            </label>
            <label>${tr("审批策略", "Approval Policy")}
              <select name="approval_policy" ${dis}>
                <option value="">${tr("默认", "Default")}</option>
                <option value="never">${tr("never（直接执行）", "never (run directly)")}</option>
                <option value="risk">${tr("risk（仅 agent）", "risk (agent only)")}</option>
                <option value="always">${tr("always（每次确认）", "always (confirm every run)")}</option>
              </select>
            </label>
          </div>
          <label>${tr("描述（可选）", "Description (optional)")}
            <input name="description" type="text" placeholder="${tr("简述该 Worker 用途", "Briefly describe what this worker does")}" ${dis}>
          </label>
          <label class="ln-checkbox">
            <input name="dry_test" type="checkbox" ${dis}>
            ${tr("保存前试跑校验（script 类型适用，失败不落盘）", "Dry-run check before saving (for script workers; unsaved on failure)")}
          </label>
          <div class="ln-actions">
            <button type="submit" class="btn primary" ${dis}>${tr("保存 Worker", "Save Worker")}</button>
          </div>
        </form>
      </div>
    `;
  }

  function renderAuthTab() {
    if (isHostedMode()) {
      return `
        <div class="ln-card">
          <h4>${tr("托管受限安全边界说明", "Hosted Restricted Security Boundaries")}</h4>
          <ul class="ln-check-list">
            <li class="ln-check"><strong>${tr("空权限起步", "Empty Permissions at Start")}</strong><span>${tr("自动发现的工具不会自动启用或上报云端；需先在本机显式授权隔离目录与沙箱工具。", "Discovered tools are never auto-enabled or exposed to cloud; authorize isolated directories and sandboxed tools locally first.")}</span></li>
            <li class="ln-check"><strong>${tr("本机确认不可冒充", "Unforgeable Local Confirmation")}</strong><span>${tr("每次执行轮次由仅存本机的 0600 密钥做 HMAC-SHA256 签名绑定，内容变更、离线、取消、过期或重试一律不放行。", "Every execution round is signed with a local-only 0600 HMAC-SHA256 secret; modified content, offline state, cancellation, expiry, or retries are blocked.")}</span></li>
            <li class="ln-check"><strong>${tr("远端改权与过程摘录已锁定关闭", "Remote Settings & Transcripts Locked Off")}</strong><span>${tr("云端无权修改本机权限、工作区目录、过程摘录开关、脚本 Worker 或 iMessage 通道。", "Cloud cannot modify local permissions, workspace roots, transcript excerpts, scripts, or iMessage channels.")}</span></li>
          </ul>
        </div>
      `;
    }
    const dis = effectiveReadOnly ? "disabled" : "";
    const en = isEn();
    const isDarwin = (state.session?.platform || state.connection?.platform) === "darwin";
    const im = state.connection?.imessage || { supported: isDarwin, enabled: false, targets: [] };
    return `
      <div class="ln-card">
        <h4>${tr("T3 Code 本机原生 MCP 配对", "T3 Code Local Native MCP Pairing")}</h4>
        ${state.t3Items.map((it) => `
          <div class="ln-worker-item">
            <div>
              <strong>${esc(it.name || it.worker_key)}</strong>
              <span class="ln-badge">${it.ready ? tr("已授权", "Authorized") : esc(it.reason || tr("未授权", "Not authorized"))}</span>
              <div class="ln-muted">${en
                ? `Directory: <code>${esc(it.base_dir)}</code> · Server: ${it.server_online ? "Online" : "Offline"}`
                : `目录：<code>${esc(it.base_dir)}</code> · 服务：${it.server_online ? "在线" : "离线"}`}</div>
            </div>
            <div class="ln-actions">
              <button type="button" class="btn primary ln-t3-pair" data-key="${esc(it.worker_key)}" data-base="${esc(it.base_dir)}" data-mode="headless" ${dis}>${tr("无头配对", "Headless Pair")}</button>
              <button type="button" class="btn ln-t3-revoke" data-key="${esc(it.worker_key)}" data-base="${esc(it.base_dir)}" ${dis}>${tr("撤销", "Revoke")}</button>
            </div>
          </div>
        `).join("")}
        ${state.t3Fallback ? `
          <div class="ln-callout warn">
            <div><strong>${tr("无头配对未完成：", "Headless pairing incomplete: ")}</strong>${esc(state.t3Fallback.reason)}</div>
            <div>${tr("手动命令：", "Manual command: ")}<code>${esc(state.t3Fallback.manual_pairing_cmd)}</code></div>
            ${state.t3Fallback.manual_t3_cli_cmd ? `<div>${tr("配对码命令：", "Pairing code command: ")}<code>${esc(state.t3Fallback.manual_t3_cli_cmd)}</code></div>` : ""}
            ${state.t3Fallback.fallback_available ? `
              <button type="button" id="ln-t3-browser-fallback" class="btn" data-key="${esc(state.t3Fallback.worker_key || "")}" data-base="${esc(state.t3Fallback.base_dir)}" ${dis}>${tr("使用本机浏览器授权回退", "Fall Back to Local Browser Auth")}</button>
            ` : ""}
          </div>
        ` : ""}
      </div>
      ${isDarwin ? `
        <div class="ln-card">
          <h4>${tr("macOS iMessage 本机提醒引导", "macOS iMessage Local Wake Guide")}</h4>
          <form id="ln-imessage-form" class="ln-form">
            <label class="ln-checkbox">
              <input name="enabled" type="checkbox" ${im.enabled ? "checked" : ""} ${dis}>
              ${tr("开启本机 iMessage 唤醒提醒（AH_IMESSAGE_WAKE=1）", "Enable local iMessage wake notifications (AH_IMESSAGE_WAKE=1)")}
            </label>
            <label>${tr("允许接收的联系人白名单（手机号或 Apple ID，逗号分隔）", "Allowed recipient whitelist (phone numbers or Apple IDs, comma-separated)")}
              <input name="targets" type="text" value="${esc((im.targets || []).join(", "))}" placeholder="+8613800138000, you@icloud.com" ${dis}>
            </label>
            <div class="ln-actions">
              <button type="submit" class="btn primary" ${dis}>${tr("保存 iMessage 设置", "Save iMessage Settings")}</button>
              <button type="button" id="ln-imessage-test" class="btn" ${dis}>${tr("测试发送门铃", "Send Test Ping")}</button>
            </div>
          </form>
        </div>
      ` : ""}
    `;
  }

  function render() {
    if (destroyed) return;
    const tab = state.activeTab;
    container.innerHTML = `
      <div class="ln-panel">
        <style>
          .ln-panel { display: flex; flex-direction: column; gap: 12px; font-size: 13px; }
          .ln-tabs { display: flex; gap: 6px; flex-wrap: wrap; border-bottom: 1px solid var(--border, #2a2f3a); padding-bottom: 8px; }
          .ln-tab { padding: 6px 12px; border-radius: 6px; border: 1px solid var(--border, #2a2f3a); background: transparent; color: inherit; cursor: pointer; }
          .ln-tab.active { background: var(--accent, #3b82f6); color: #fff; border-color: transparent; }
          .ln-card { border: 1px solid var(--border, #2a2f3a); border-radius: 10px; padding: 14px; background: var(--surface, rgba(255,255,255,0.02)); }
          .ln-card h4 { margin: 0 0 10px 0; font-size: 14px; }
          .ln-meta-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px; margin-bottom: 12px; }
          .ln-label { display: block; font-size: 11px; opacity: 0.7; }
          .ln-form { display: flex; flex-direction: column; gap: 10px; }
          .ln-form label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; }
          .ln-form label.ln-checkbox { flex-direction: row; align-items: center; gap: 8px; }
          .ln-form input[type="text"], .ln-form input[type="password"], .ln-form input[type="number"], .ln-form select {
            padding: 7px 10px; border-radius: 6px; border: 1px solid var(--border, #2a2f3a); background: var(--bg, #11151d); color: inherit;
          }
          .ln-row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
          .ln-head-row { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 8px; }
          .ln-actions { display: flex; gap: 8px; flex-wrap: wrap; }
          .ln-worker-list { display: flex; flex-direction: column; gap: 8px; }
          .ln-worker-item { display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 8px 10px; border: 1px solid var(--border, #2a2f3a); border-radius: 8px; }
          .ln-badge { display: inline-block; padding: 1px 6px; border-radius: 4px; font-size: 11px; background: rgba(127,127,127,0.2); margin-left: 6px; }
          .ln-code { font-family: monospace; font-size: 12px; opacity: 0.85; word-break: break-all; margin-top: 2px; }
          .ln-log-box { max-height: 280px; overflow: auto; padding: 10px; border-radius: 8px; background: rgba(0,0,0,0.35); font-family: monospace; font-size: 12px; white-space: pre-wrap; word-break: break-all; }
          .ln-check-list { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 6px; }
          .ln-check { padding: 6px 8px; border-radius: 6px; background: rgba(127,127,127,0.1); display: flex; flex-direction: column; gap: 2px; }
          .ln-callout { padding: 10px 12px; border-radius: 8px; border: 1px solid var(--border, #2a2f3a); display: flex; flex-direction: column; gap: 6px; }
          .ln-callout.ok { border-color: #22c55e; background: rgba(34,197,94,0.1); }
          .ln-callout.err { border-color: #ef4444; background: rgba(239,68,68,0.1); }
          .ln-callout.warn { border-color: #f59e0b; background: rgba(245,158,11,0.1); }
          .ln-muted { opacity: 0.72; font-size: 12px; }
        </style>
        ${effectiveReadOnly ? `
          <div class="ln-callout warn">
            ${tr(
              "<strong>只读提示：</strong>当前不是通过本机回环地址访问，已禁用本机高权写操作。请在该主机终端执行 <code>ah ui</code> 打开本机管理面。",
              "<strong>Read-only notice:</strong> You are not accessing via local loopback, so privileged local write actions are disabled. Run <code>ah ui</code> in the host terminal to open local management."
            )}
          </div>
        ` : ""}
        ${isHostedMode() && state.hostedPolicy?.revoked ? `
          <div class="ln-callout err">
            ${tr(
              "<strong>设备已撤权：</strong>本机已停止连接并清除凭据。如需恢复请重新通过配对协议 <code>ah join --pair</code> 连接。",
              "<strong>Device revoked:</strong> Polling has stopped and local credentials were wiped. Run <code>ah join --pair</code> to reconnect."
            )}
          </div>
        ` : isHostedMode() && state.hostedPolicy?.disabled ? `
          <div class="ln-callout warn">
            ${tr(
              "<strong>设备已离线停用：</strong>当前阻止一切新任务执行；可在「连接与撤权」中重新启用或彻底撤权。",
              "<strong>Disabled offline:</strong> All new task execution is blocked. Re-enable or revoke in the Connection tab."
            )}
          </div>
        ` : ""}
        ${state.flash ? `<div class="ln-callout ${esc(state.flash.kind)}">${esc(state.flash.text)}</div>` : ""}
        <div class="ln-tabs">
          <button type="button" class="ln-tab ${tab === "connection" ? "active" : ""}" data-tab="connection">${tr("① 连接与重连", "① Connection")}</button>
          <button type="button" class="ln-tab ${tab === "doctor" ? "active" : ""}" data-tab="doctor">${tr("② 离线体检与日志", "② Doctor & Logs")}</button>
          <button type="button" class="ln-tab ${tab === "workers" ? "active" : ""}" data-tab="workers">${tr("③ 本机 Workers", "③ Local Workers")}</button>
          <button type="button" class="ln-tab ${tab === "auth" ? "active" : ""}" data-tab="auth">${tr("④ T3 / Mac 授权", "④ T3 / Mac Auth")}</button>
        </div>
        <div class="ln-body">
          ${tab === "connection" ? renderConnectionTab() : ""}
          ${tab === "doctor" ? renderDoctorTab() : ""}
          ${tab === "workers" ? renderWorkersTab() : ""}
          ${tab === "auth" ? renderAuthTab() : ""}
        </div>
      </div>
    `;
    bindEvents();
  }

  function bindEvents() {
    container.querySelectorAll(".ln-tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.activeTab = btn.dataset.tab;
        render();
      });
    });

    const connForm = container.querySelector("#ln-conn-form");
    if (connForm) {
      connForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (effectiveReadOnly) return;
        const fd = new FormData(connForm);
        try {
          const res = await reqJson("/connection", {
            method: "POST",
            body: {
              hub_url: String(fd.get("hub_url") || "").trim(),
              token: String(fd.get("token") || "").trim(),
              device_id: String(fd.get("device_id") || "").trim(),
              max_concurrent: Number(fd.get("max_concurrent") || 4),
            },
          });
          state.connection = res.connection || state.connection;
          setFlash("ok", tr("连接配置已保存，请重启本机节点服务使变更生效。", "Connection settings saved. Restart the local node service for changes to take effect."));
          if (typeof onChanged === "function") onChanged("connection");
        } catch (err) {
          setFlash("err", err.message || tr("保存失败", "Failed to save"));
        }
      });
    }

    const connTestBtn = container.querySelector("#ln-conn-test");
    if (connTestBtn) {
      connTestBtn.addEventListener("click", async () => {
        if (effectiveReadOnly) return;
        const fd = new FormData(connForm);
        try {
          const res = await reqJson("/connection/test", {
            method: "POST",
            body: {
              hub_url: String(fd.get("hub_url") || "").trim(),
              token: String(fd.get("token") || "").trim(),
            },
          });
          if (res.ok) {
            setFlash("ok", isEn()
              ? `Hub reachable (${res.latency_ms}ms, HTTP ${res.status})`
              : `Hub 连通正常（${res.latency_ms}ms，HTTP ${res.status}）`);
          } else {
            setFlash("err", res.error ? (isEn() ? translateErrorMessage(res.error) : res.error) : tr("Hub 连通性测试失败", "Hub connectivity test failed"));
          }
        } catch (err) {
          setFlash("err", err.message || tr("测试失败", "Test failed"));
        }
      });
    }

    const doctorBtn = container.querySelector("#ln-run-doctor");
    if (doctorBtn) {
      doctorBtn.addEventListener("click", async () => {
        if (effectiveReadOnly) return;
        try {
          const res = await reqJson("/doctor");
          state.doctor = res.report || null;
          setFlash("ok", tr("离线体检完成", "Offline diagnostics complete"));
        } catch (err) {
          setFlash("err", err.message || tr("Doctor 执行失败", "Doctor check failed"));
        }
      });
    }

    const logsBtn = container.querySelector("#ln-load-logs");
    if (logsBtn) {
      logsBtn.addEventListener("click", async () => {
        if (effectiveReadOnly) return;
        try {
          state.logs = await reqJson("/logs?tail=200");
          render();
        } catch (err) {
          setFlash("err", err.message || tr("读取日志失败", "Failed to load logs"));
        }
      });
    }

    const scanBtn = container.querySelector("#ln-scan-workers");
    if (scanBtn) {
      scanBtn.addEventListener("click", async () => {
        if (effectiveReadOnly) return;
        try {
          const res = await reqJson("/workers/scan", { method: "POST", body: {} });
          state.workers = res.workers || [];
          if (res.policy) state.hostedPolicy = res.policy;
          setFlash("ok", isEn()
            ? `Scan complete: ${(res.added || []).length} added, ${(res.updated || []).length} updated, ${(res.repaired || []).length} repaired`
            : `扫描完成：新增 ${(res.added || []).length} 个，更新 ${(res.updated || []).length} 个，修复 ${(res.repaired || []).length} 个`);
          if (typeof onChanged === "function") onChanged("workers");
        } catch (err) {
          setFlash("err", err.message || tr("扫描失败", "Scan failed"));
        }
      });
    }

    const workerForm = container.querySelector("#ln-worker-form");
    if (workerForm) {
      workerForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (effectiveReadOnly) return;
        const fd = new FormData(workerForm);
        const key = String(fd.get("key") || "").trim();
        try {
          await reqJson(`/workers/${encodeURIComponent(key)}`, {
            method: "PUT",
            body: {
              kind: String(fd.get("kind") || "agent"),
              command: String(fd.get("command") || "").trim(),
              preset: String(fd.get("preset") || "").trim(),
              approval_policy: String(fd.get("approval_policy") || "").trim(),
              description: String(fd.get("description") || "").trim(),
              dry_test: fd.get("dry_test") === "on",
            },
          });
          const wRes = await reqJson("/workers");
          state.workers = wRes.workers || [];
          setFlash("ok", isEn() ? `Worker "${key}" saved` : `Worker "${key}" 已保存`);
          if (typeof onChanged === "function") onChanged("workers");
        } catch (err) {
          setFlash("err", err.message || tr("保存 Worker 失败", "Failed to save worker"));
        }
      });
    }

    container.querySelectorAll(".ln-toggle-transcript").forEach((chk) => {
      chk.addEventListener("change", async () => {
        if (effectiveReadOnly) return;
        const key = chk.dataset.key;
        const target = state.workers.find((w) => w && w.key === key);
        if (!target) return;
        const nextVal = Boolean(chk.checked);
        try {
          await reqJson(`/workers/${encodeURIComponent(key)}/transcript-excerpts`, {
            method: "PATCH",
            body: {
              save_transcript_excerpts: nextVal,
            },
          });
          target.save_transcript_excerpts = nextVal;
          setFlash(
            "ok",
            nextVal
              ? (isEn()
                  ? `Enabled execution summary excerpts for worker "${key}" (phase notes may include business information; takes effect on the next sync/task)`
                  : `已为 Worker "${key}" 开启执行过程摘要上传（阶段文字可能包含业务信息；下轮同步或新任务生效）`)
              : (isEn()
                  ? `Disabled execution summary excerpts for worker "${key}" (keeps base heartbeat and safe counts; existing records are kept)`
                  : `已为 Worker "${key}" 关闭执行过程摘要上传（仅保留基础心跳与安全计数，不删除已有记录）`)
          );
          if (typeof onChanged === "function") onChanged("workers");
        } catch (err) {
          chk.checked = !nextVal;
          setFlash("err", err.message || tr("更新过程摘要设置失败", "Failed to update summary excerpt setting"));
        }
      });
    });

    container.querySelectorAll(".ln-preview-upgrade").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (effectiveReadOnly) return;
        const key = btn.dataset.key;
        try {
          const res = await reqJson(`/workers/${encodeURIComponent(key)}/upgrade`, {
            method: "POST",
            body: { dry_run: true },
          });
          state.workers = res.workers || state.workers;
          if (res.result?.status === "upgrade_available") {
            state.upgradePreview = res.result;
            state.flash = null;
          } else {
            state.upgradePreview = null;
            state.flash = { kind: "warn", text: upgradeReasonText(res.result?.reason) };
          }
          render();
        } catch (err) {
          setFlash("err", err.message || tr("预览升级失败", "Failed to preview upgrade"));
        }
      });
    });

    container.querySelectorAll(".ln-cancel-upgrade").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.upgradePreview = null;
        render();
      });
    });

    container.querySelectorAll(".ln-confirm-upgrade").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (effectiveReadOnly) return;
        const key = btn.dataset.key;
        const fp = btn.dataset.fp || "";
        try {
          const res = await reqJson(`/workers/${encodeURIComponent(key)}/upgrade`, {
            method: "POST",
            body: { dry_run: false, expected_fingerprint: fp },
          });
          state.workers = res.workers || state.workers;
          state.upgradePreview = null;
          if (res.result?.status === "upgraded") {
            setFlash("ok", isEn()
              ? `Upgraded "${key}" template safely (custom settings preserved).`
              : `已安全升级「${key}」内置模板（已保留所有个性化设置）。`);
            if (typeof onChanged === "function") onChanged("workers");
          } else {
            setFlash("warn", upgradeReasonText(res.result?.reason));
          }
        } catch (err) {
          setFlash("err", err.message || tr("升级失败", "Failed to upgrade template"));
        }
      });
    });

    container.querySelectorAll(".ln-del-worker").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (effectiveReadOnly) return;
        const key = btn.dataset.key;
        try {
          const res = await reqJson(`/workers/${encodeURIComponent(key)}`, { method: "DELETE" });
          const wRes = await reqJson("/workers");
          state.workers = wRes.workers || [];
          const refs = res.referenced_scripts || [];
          setFlash(
            "ok",
            refs.length
              ? (isEn()
                  ? `Removed worker "${key}" (script files kept: ${refs.join(", ")})`
                  : `已移除 Worker "${key}"（未删除脚本文件：${refs.join(", ")}）`)
              : (isEn() ? `Removed worker "${key}"` : `已移除 Worker "${key}"`)
          );
          if (typeof onChanged === "function") onChanged("workers");
        } catch (err) {
          setFlash("err", err.message || tr("删除 Worker 失败", "Failed to delete worker"));
        }
      });
    });

    container.querySelectorAll(".ln-t3-pair").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (effectiveReadOnly) return;
        state.t3Fallback = null;
        try {
          await reqJson("/t3-auth/pair", {
            method: "POST",
            body: {
              worker_key: btn.dataset.key || "",
              base_dir: btn.dataset.base || "",
              mode: btn.dataset.mode || "headless",
            },
          });
          const t3Res = await reqJson("/t3-auth");
          state.t3Items = t3Res.items || [];
          setFlash("ok", tr("T3 本机配对成功", "T3 local pairing succeeded"));
        } catch (err) {
          if (err.payload?.fallback_available || err.payload?.manual_pairing_cmd) {
            state.t3Fallback = err.payload;
          }
          setFlash("err", err.message || tr("T3 配对失败", "T3 pairing failed"));
        }
      });
    });

    const t3BrowserBtn = container.querySelector("#ln-t3-browser-fallback");
    if (t3BrowserBtn) {
      t3BrowserBtn.addEventListener("click", async () => {
        if (effectiveReadOnly) return;
        try {
          await reqJson("/t3-auth/pair", {
            method: "POST",
            body: {
              worker_key: t3BrowserBtn.dataset.key || "",
              base_dir: t3BrowserBtn.dataset.base || "",
              mode: "browser",
            },
          });
          state.t3Fallback = null;
          const t3Res = await reqJson("/t3-auth");
          state.t3Items = t3Res.items || [];
          setFlash("ok", tr("T3 浏览器授权完成", "T3 browser authorization complete"));
        } catch (err) {
          setFlash("err", err.message || tr("T3 浏览器授权失败", "T3 browser authorization failed"));
        }
      });
    }

    container.querySelectorAll(".ln-t3-revoke").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (effectiveReadOnly) return;
        try {
          await reqJson("/t3-auth/revoke", {
            method: "POST",
            body: { worker_key: btn.dataset.key || "", base_dir: btn.dataset.base || "" },
          });
          const t3Res = await reqJson("/t3-auth");
          state.t3Items = t3Res.items || [];
          setFlash("ok", tr("已撤销本机 T3 授权凭据", "Local T3 authorization revoked"));
        } catch (err) {
          setFlash("err", err.message || tr("撤销失败", "Failed to revoke"));
        }
      });
    });

    const imForm = container.querySelector("#ln-imessage-form");
    if (imForm) {
      imForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (effectiveReadOnly) return;
        const fd = new FormData(imForm);
        try {
          const res = await reqJson("/imessage", {
            method: "PUT",
            body: {
              enabled: fd.get("enabled") === "on",
              targets: String(fd.get("targets") || "").trim(),
            },
          });
          if (state.connection) state.connection.imessage = res.imessage;
          setFlash("ok", tr("iMessage 本机提醒配置已保存", "iMessage local wake settings saved"));
        } catch (err) {
          setFlash("err", err.message || tr("保存 iMessage 配置失败", "Failed to save iMessage settings"));
        }
      });
    }

    const imTestBtn = container.querySelector("#ln-imessage-test");
    if (imTestBtn) {
      imTestBtn.addEventListener("click", async () => {
        if (effectiveReadOnly) return;
        const fd = new FormData(imForm);
        const firstTarget = String(fd.get("targets") || "").split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean)[0] || "";
        try {
          const res = await reqJson("/imessage/test", {
            method: "POST",
            body: { target: firstTarget },
          });
          if (res.ok) {
            setFlash("ok", isEn() ? `Test ping sent to ${res.target}` : `测试门铃已发送至 ${res.target}`);
          } else {
            setFlash("err", res.error ? (isEn() ? translateErrorMessage(res.error) : res.error) : tr("iMessage 测试发送失败", "Failed to send iMessage test"));
          }
        } catch (err) {
          setFlash("err", err.message || tr("测试发送失败", "Failed to send test"));
        }
      });
    }

    // ---- 托管受限模式事件绑定 ----
    const hostedRefreshBtn = container.querySelector("#ln-hosted-refresh");
    if (hostedRefreshBtn) {
      hostedRefreshBtn.addEventListener("click", async () => {
        if (effectiveReadOnly) return;
        try {
          const res = await reqJson("/hosted-policy");
          state.hostedPolicy = res.policy || state.hostedPolicy;
          render();
        } catch (err) {
          setFlash("err", err.message || tr("刷新策略失败", "Failed to refresh policy"));
        }
      });
    }

    const hostedDisableBtn = container.querySelector("#ln-hosted-disable");
    if (hostedDisableBtn) {
      hostedDisableBtn.addEventListener("click", async () => {
        if (effectiveReadOnly) return;
        try {
          const res = await reqJson("/hosted-policy/disable", { method: "POST", body: { reason: "disabled_by_user" } });
          state.hostedPolicy = res.policy || state.hostedPolicy;
          state.connection = res.connection || state.connection;
          setFlash("ok", tr("已在本机离线停用该设备，立即阻止新任务执行。", "Device disabled offline. New task execution is blocked immediately."));
          if (typeof onChanged === "function") onChanged("hosted_policy");
        } catch (err) {
          setFlash("err", err.message || tr("停用失败", "Failed to disable"));
        }
      });
    }

    const hostedEnableBtn = container.querySelector("#ln-hosted-enable");
    if (hostedEnableBtn) {
      hostedEnableBtn.addEventListener("click", async () => {
        if (effectiveReadOnly) return;
        try {
          const res = await reqJson("/hosted-policy/enable", { method: "POST", body: {} });
          state.hostedPolicy = res.policy || state.hostedPolicy;
          state.connection = res.connection || state.connection;
          setFlash("ok", tr("已重新启用该托管设备。", "Hosted device re-enabled."));
          if (typeof onChanged === "function") onChanged("hosted_policy");
        } catch (err) {
          setFlash("err", err.message || tr("重新启用失败", "Failed to re-enable"));
        }
      });
    }

    const hostedRevokeBtn = container.querySelector("#ln-hosted-revoke");
    if (hostedRevokeBtn) {
      hostedRevokeBtn.addEventListener("click", async () => {
        if (effectiveReadOnly) return;
        try {
          const res = await reqJson("/hosted-policy/revoke", {
            method: "POST",
            body: { reason: "revoked_locally", wipe_credentials: true, clear_sessions: true },
          });
          state.hostedPolicy = res.policy || state.hostedPolicy;
          state.connection = res.connection || state.connection;
          setFlash("ok", tr("已完成本机撤权、清空所有授权与会话并清除凭据。", "Device revoked locally; all grants, sessions, and credentials were wiped."));
          if (typeof onChanged === "function") onChanged("hosted_policy");
        } catch (err) {
          setFlash("err", err.message || tr("撤权失败", "Failed to revoke"));
        }
      });
    }

    const hostedTestBtn = container.querySelector("#ln-hosted-test");
    if (hostedTestBtn) {
      hostedTestBtn.addEventListener("click", async () => {
        if (effectiveReadOnly) return;
        try {
          const res = await reqJson("/connection/test", { method: "POST", body: {} });
          if (res.ok) {
            setFlash("ok", isEn()
              ? `Hub reachable (${res.latency_ms}ms, HTTP ${res.status})`
              : `Hub 连通正常（${res.latency_ms}ms，HTTP ${res.status}）`);
          } else {
            setFlash("err", res.error || tr("连通性测试失败", "Connectivity test failed"));
          }
        } catch (err) {
          setFlash("err", err.message || tr("连通性测试失败", "Connectivity test failed"));
        }
      });
    }

    const hostedWsForm = container.querySelector("#ln-hosted-ws-form");
    if (hostedWsForm) {
      hostedWsForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (effectiveReadOnly) return;
        const fd = new FormData(hostedWsForm);
        try {
          const res = await reqJson("/hosted-policy/workspaces", {
            method: "PUT",
            body: {
              name: String(fd.get("name") || "").trim(),
              path: String(fd.get("path") || "").trim(),
            },
          });
          state.hostedPolicy = res.policy || state.hostedPolicy;
          setFlash("ok", tr("已添加本机隔离目录授权。", "Isolated directory authorized."));
          if (typeof onChanged === "function") onChanged("hosted_policy");
        } catch (err) {
          setFlash("err", err.message || tr("授权目录失败", "Failed to authorize directory"));
        }
      });
    }

    container.querySelectorAll(".ln-hosted-del-ws").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (effectiveReadOnly) return;
        const wsName = btn.dataset.name;
        try {
          const res = await reqJson(`/hosted-policy/workspaces/${encodeURIComponent(wsName)}`, { method: "DELETE" });
          state.hostedPolicy = res.policy || state.hostedPolicy;
          setFlash("ok", isEn() ? `Revoked isolated directory "${wsName}"` : `已移除隔离目录「${wsName}」授权`);
          if (typeof onChanged === "function") onChanged("hosted_policy");
        } catch (err) {
          setFlash("err", err.message || tr("移除目录失败", "Failed to revoke directory"));
        }
      });
    });

    container.querySelectorAll(".ln-hosted-worker-auth-form").forEach((form) => {
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (effectiveReadOnly) return;
        const key = form.dataset.key;
        const fd = new FormData(form);
        const workspaces = fd.getAll("ws").map((v) => String(v)).filter(Boolean);
        try {
          const res = await reqJson(`/hosted-policy/workers/${encodeURIComponent(key)}`, {
            method: "PUT",
            body: {
              enabled: true,
              access_level: String(fd.get("access_level") || "read-only"),
              workspaces,
            },
          });
          state.hostedPolicy = res.policy || state.hostedPolicy;
          state.workers = res.workers || state.workers;
          setFlash("ok", isEn() ? `Authorized sandboxed tool "${key}"` : `已本机授权启用受限工具「${key}」`);
          if (typeof onChanged === "function") onChanged("hosted_policy");
        } catch (err) {
          setFlash("err", err.message || tr("更新工具授权失败", "Failed to update tool authorization"));
        }
      });
    });

    container.querySelectorAll(".ln-hosted-disable-worker").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (effectiveReadOnly) return;
        const key = btn.dataset.key;
        try {
          const res = await reqJson(`/hosted-policy/workers/${encodeURIComponent(key)}`, {
            method: "PUT",
            body: { enabled: false, workspaces: [] },
          });
          state.hostedPolicy = res.policy || state.hostedPolicy;
          state.workers = res.workers || state.workers;
          setFlash("ok", isEn() ? `Disabled tool "${key}"` : `已停用工具「${key}」`);
          if (typeof onChanged === "function") onChanged("hosted_policy");
        } catch (err) {
          setFlash("err", err.message || tr("停用工具失败", "Failed to disable tool"));
        }
      });
    });

    container.querySelectorAll(".ln-hosted-decide").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (effectiveReadOnly) return;
        const key = btn.dataset.key;
        const decision = btn.dataset.decision;
        try {
          const res = await reqJson(`/hosted-policy/confirmations/${encodeURIComponent(key)}/decide`, {
            method: "POST",
            body: { decision },
          });
          state.hostedPolicy = res.policy || state.hostedPolicy;
          setFlash(
            "ok",
            decision === "approved"
              ? tr("已批准该执行轮次（单次有效，HMAC 绑定本机确认）。", "Execution round approved (single-use, locally HMAC-bound).")
              : tr("已拒绝该执行轮次。", "Execution round rejected.")
          );
          if (typeof onChanged === "function") onChanged("hosted_policy");
        } catch (err) {
          setFlash("err", err.message || tr("提交本机确认失败", "Failed to submit confirmation"));
        }
      });
    });
  }

  void loadAll();

  return {
    refresh: loadAll,
    destroy: () => {
      destroyed = true;
      container.innerHTML = "";
    },
  };
}
