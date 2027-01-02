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
    grants: null,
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

  function isGrantControlledMode() {
    return Boolean(
      state.session?.grant_controlled ||
      state.session?.paired ||
      state.connection?.grant_controlled ||
      state.connection?.paired ||
      state.grants?.grant_controlled ||
      state.grants?.paired
    );
  }

  function isLocalHubMode() {
    return Boolean(
      state.session?.is_local_hub === true ||
      state.connection?.is_local_hub === true ||
      state.grants?.is_local_hub === true
    );
  }

  function isRemotePairedMode() {
    return isGrantControlledMode() && !isLocalHubMode();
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
      const grantControlled = Boolean(ses.grant_controlled || ses.paired);
      const [connRes, workersRes, t3Res, grantsRes] = await Promise.all([
        reqJson("/connection"),
        reqJson("/workers"),
        reqJson("/t3-auth"),
        grantControlled ? reqJson("/grants") : Promise.resolve(null),
      ]);
      state.connection = connRes.connection || null;
      state.workers = workersRes.workers || [];
      state.presets = workersRes.presets || [];
      state.t3Items = t3Res.items || [];
      state.grants = grantsRes ? (grantsRes.grants || null) : null;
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

    if (isGrantControlledMode()) {
      const localHub = isLocalHubMode();
      const gv = state.grants || {};
      const statusText = gv.corrupted
        ? tr("授权配置损坏（已阻断）", "Grants corrupted (blocked)")
        : gv.revoked
          ? tr("已永久撤权（需重新配对）", "Revoked (re-pair required)")
          : gv.disabled
            ? tr("已离线暂停", "Paused offline")
            : localHub
              ? tr("本机中台受控就绪", "Local Hub grant mode active")
              : tr("本机受控就绪", "Local-grant mode active");
      const workerCount = Object.keys(gv.grants || {}).length;
      const wsCount = Object.keys(gv.workspaces || {}).length;
      const cancelNote = en
        ? (gv.cancellation_notice?.en || "Disabling or revoking immediately blocks new tasks and signals active local subprocesses to stop; completed external side effects cannot be automatically rolled back.")
        : (gv.cancellation_notice?.zh || "停用或撤权会立即阻止新任务并向运行中的本机子进程发送中止信号；已完成的外部副作用无法自动回滚。");
      return `
        <div class="ln-card" data-paired-grants-card="1"${localHub ? ' data-local-hub-grants-card="1"' : ""}>
          <h4>${localHub
            ? tr("本机中台授权与暂停", "Local Hub Grants & Pause")
            : tr("配对设备本机控制与撤权", "Paired Device Local Control & Revocation")}</h4>
          <div class="ln-meta-grid">
            <div><span class="ln-label">${tr("受控状态", "Grant Status")}</span><strong>${statusText}</strong></div>
            <div><span class="ln-label">${localHub ? tr("中台监听", "Hub Listen") : tr("绑定中台", "Bound Hub")}</span><strong>${esc(localHub ? (c.listen || c.hub_url || "-") : (c.hub_url || gv.hub_url || "-"))}</strong></div>
            <div><span class="ln-label">${tr("设备 ID", "Device ID")}</span><strong>${esc(c.device_id || gv.device_id || "-")}</strong></div>
            <div><span class="ln-label">${tr("已授权工具 / 目录", "Authorized Tools / Dirs")}</span><strong>${workerCount} / ${wsCount}</strong></div>
            <div><span class="ln-label">${tr("凭据状态", "Credentials")}</span><strong>${c.has_token
              ? (localHub ? tr("本机机主口令（0600 app.env）", "Local owner token (0600 app.env)") : tr("已配对（0600 app.env）", "Paired (0600 app.env)"))
              : tr("已清除 / 未配对", "Wiped / Unpaired")}</strong></div>
            <div><span class="ln-label">${tr("Daemon 锁", "Daemon Lock")}</span><strong>${lockText}</strong></div>
          </div>
          <p class="ln-muted">${localHub
            ? tr(
                "这是中台所在电脑，无需配对。工具与允许访问的目录由本机授权管理；远端设置与过程摘录默认锁定关闭。可随时暂停本机执行或逐项撤销工具授权，无需解除配对。",
                "This is the Hub computer; no pairing is required. Tools and allowed directories are managed locally here, with remote settings and transcript excerpts locked off. You can pause execution or revoke individual tool grants anytime."
              )
            : tr(
                "该设备通过短码配对接入，遵循独立配置与零工具起步原则；不支持在此填写长期 Token 或切换中台，如需重连请重新运行 <code>ah join --pair</code>。",
                "This device uses paired isolated configuration with zero tools by default. Manual long-lived tokens and direct Hub switching are disabled; run <code>ah join --pair</code> to reconnect."
              )}</p>
          <p class="ln-muted">${esc(cancelNote)}</p>
          <div class="ln-actions">
            ${!gv.revoked && !gv.disabled ? `<button type="button" id="ln-grant-disable" class="btn" ${dis}>${tr("离线暂停", "Pause Offline")}</button>` : ""}
            ${!gv.revoked && gv.disabled ? `<button type="button" id="ln-grant-enable" class="btn primary" ${dis}>${tr("恢复启用", "Resume Local Device")}</button>` : ""}
            ${localHub || c.mode === "hub" ? "" : `<button type="button" id="ln-grant-revoke" class="btn danger" ${dis}>${tr("永久撤权并清除凭据与会话", "Revoke Permanently (Wipe Credentials & Sessions)")}</button>`}
          </div>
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

  function renderWorkersTab() {
    const dis = effectiveReadOnly ? "disabled" : "";
    if (isGrantControlledMode()) {
      const localHub = isLocalHubMode();
      const gv = state.grants || {};
      const grantsMap = gv.grants || {};
      const pendingConfirmations = Array.isArray(gv.pending_confirmations) ? gv.pending_confirmations : [];
      const recentConfirmations = Array.isArray(gv.recent_confirmations) ? gv.recent_confirmations : [];
      const grantDisabled = Boolean(effectiveReadOnly || gv.revoked || gv.corrupted) ? "disabled" : "";
      const grantedKeys = Object.keys(grantsMap).sort();
      const modeLabel = (m) => {
        if (m === "strict") return tr("严格（每轮本机确认）", "Strict (confirm every round)");
        if (m === "trusted") return tr("信任（本机模板）", "Trusted (local template)");
        return tr("受限（推荐）", "Restricted (recommended)");
      };
      const accessLabel = (lvl) =>
        lvl === "workspace-write" ? tr("目录写入", "workspace-write") : tr("只读", "read-only");
      const trustedNotice = isEn()
        ? (gv.trusted_mode_notice?.en || "Trusted mode keeps the local worker's original command template and approval policy without extra CLI sandbox or per-round local confirmation. Only choose it explicitly on this machine if you trust the connected Hub.")
        : (gv.trusted_mode_notice?.zh || "信任模式会沿用本机 Worker 原始模板与既有审批规则（不附加 CLI 沙箱约束，也不强制每轮本机确认），仅在完全信任当前连接的中台时由本机显式选择，绝不由远程设置启用。");
      return `
        <div class="ln-card" data-pending-confirmations="1">
          <div class="ln-head-row">
            <h4>${tr("严格模式待本机确认", "Pending Local Confirmations (Strict Mode)")}${pendingConfirmations.length ? ` <span class="ln-badge">${pendingConfirmations.length}</span>` : ""}</h4>
            <button type="button" id="ln-refresh-confirmations" class="btn" ${dis}>${tr("刷新待确认", "Refresh")}</button>
          </div>
          ${pendingConfirmations.length ? `
            <div class="ln-worker-list">
              ${pendingConfirmations.map((pc) => `
                <div class="ln-worker-item" style="flex-direction:column;align-items:stretch" data-confirmation-key="${esc(pc.confirmation_key)}">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
                    <div>
                      <strong>${esc(pc.worker_key)}</strong>
                      <span class="ln-badge">${esc(accessLabel(pc.access_level))}</span>
                      <span class="ln-badge">${esc(pc.workspace)}</span>
                      <span class="ln-muted"> · ${esc(pc.task_id)}</span>
                    </div>
                    <div class="ln-actions">
                      <button type="button" class="btn primary ln-confirm-approve" data-key="${esc(pc.confirmation_key)}" ${grantDisabled}>${tr("确认本次执行", "Approve Once")}</button>
                      <button type="button" class="btn danger ln-confirm-reject" data-key="${esc(pc.confirmation_key)}" ${grantDisabled}>${tr("拒绝执行", "Reject")}</button>
                    </div>
                  </div>
                  ${pc.title ? `<div style="margin-top:4px"><strong>${esc(pc.title)}</strong></div>` : ""}
                  ${pc.input_preview ? `<div class="ln-code">${esc(pc.input_preview)}</div>` : ""}
                </div>
              `).join("")}
            </div>
          ` : `<p class="ln-muted">${tr("当前无等待本机确认的任务轮次。", "No task rounds awaiting local confirmation.")}</p>`}
          ${recentConfirmations.length ? `
            <div class="ln-muted" style="margin-top:8px">
              ${tr("最近本机确认记录：", "Recent decisions: ")}
              ${recentConfirmations.slice(0, 5).map((r) => `${esc(r.worker_key)}/${esc(r.task_id)}=${esc(r.decision)}${r.used_at ? tr("(已消费)", "(used)") : ""}`).join(" · ")}
            </div>
          ` : ""}
        </div>
        <div class="ln-card" data-paired-grants-workers="1">
          <div class="ln-head-row">
            <h4>${tr("本机工具与隔离目录授权", "Local Tool & Isolated Directory Grants")}</h4>
            <button type="button" id="ln-scan-workers" class="btn" ${grantDisabled}>${tr("扫描本机 CLI（默认禁用）", "Scan Local CLIs (Disabled by Default)")}</button>
          </div>
          <p class="ln-muted">${tr(
            "只有本机显式授权的工具与隔离目录才会上报给中台并允许执行；授权模式或目录变更后旧热进程与会话会立即失效；目录被删除、改为符号链接或真实路径变动时，执行端会在启动前直接拒绝。",
            "Only locally granted tools and isolated directories are advertised and executable. Changing mode, access level, or revoking immediately invalidates warm processes and sessions; execution is refused before launch if a directory is deleted, replaced with a symlink, or its real path changes."
          )}</p>
          ${grantedKeys.length ? `
            <div class="ln-worker-list">
              ${grantedKeys.map((wk) => {
                const entry = grantsMap[wk] || {};
                const wsEntries = Object.values(entry.workspaces || {});
                return `
                  <div class="ln-worker-item" style="flex-direction:column;align-items:stretch" data-grant-worker="${esc(wk)}" data-grant-mode="${esc(entry.mode || "restricted")}" data-grant-access="${esc(entry.access_level || "read-only")}">
                    <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
                      <div>
                        <strong>${esc(wk)}</strong>
                        <span class="ln-badge">${esc(modeLabel(entry.mode || "restricted"))}</span>
                        <span class="ln-badge">${esc(entry.mode === "trusted" ? tr("沿用工具原有权限", "Original tool permissions") : accessLabel(entry.access_level || "read-only"))}</span>
                        ${entry.sandbox_enforced ? `<span class="ln-badge">${tr("沙箱已生效", "Sandbox enforced")}</span>` : ""}
                      </div>
                      <button type="button" class="btn danger ln-revoke-grant-worker" data-key="${esc(wk)}" ${dis}>${tr("撤销全部目录", "Revoke All")}</button>
                    </div>
                    <div class="ln-worker-list" style="margin-top:6px">
                      ${wsEntries.map((ws) => `
                        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:4px 0">
                          <div>
                            <strong>${esc(ws.name)}</strong>
                            <div class="ln-code">${esc(ws.path)}</div>
                          </div>
                          <button type="button" class="btn ln-revoke-grant-ws" data-key="${esc(wk)}" data-ws="${esc(ws.name)}" ${dis}>${tr("移除目录", "Remove Dir")}</button>
                        </div>
                      `).join("")}
                    </div>
                  </div>
                `;
              }).join("")}
            </div>
          ` : `<p class="ln-muted">${tr("当前尚未授权任何工具与目录（零工具起步）。", "No tools or directories authorized yet (zero-tool default).")}</p>`}
        </div>
        ${state.workers.length ? `
          <div class="ln-card">
            <h4>${tr("已发现本机工具（按能力选择授权档位，默认禁用）", "Discovered Local Tools (Capability-Aware Presets, Disabled by Default)")}</h4>
            <div class="ln-worker-list">
              ${state.workers.map((w) => {
                const caps = w.grant_capabilities || {};
                const capSummary = isEn() ? (caps.summary_en || "") : (caps.summary_zh || "");
                const strictSupported = caps.strict_supported !== false && (caps.supported_modes || []).includes("strict");
                const isScript = w.kind === "script" || w.type === "script";
                return `
                <div class="ln-worker-item" style="flex-direction:column;align-items:stretch" data-local-worker-key="${esc(w.key)}">
                  <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap">
                    <div style="min-width:0;flex:1">
                      <strong>${esc(w.key)}</strong>
                      ${isScript ? `<span class="ln-badge">script · ${esc(w.approval_policy || "never")}</span>` : ""}
                      ${w.grant_authorized ? `<span class="ln-badge">${tr("已授权", "Authorized")} · ${esc(w.grant_mode || "restricted")}/${esc(w.grant_access_level || "read-only")}</span>` : `<span class="ln-badge">${tr("未授权", "Not authorized")}</span>`}
                      ${caps.sandbox_supported ? `<span class="ln-badge">${tr("支持受限沙箱", "Sandbox supported")}</span>` : strictSupported ? `<span class="ln-badge">${tr("无受限沙箱（仅严格/信任）", "No CLI sandbox (Strict/Trusted)")}</span>` : `<span class="ln-badge">${tr("仅显式信任模式可用", "Explicit Trusted mode only")}</span>`}
                      ${w.grant_reconfirm_required ? `<span class="ln-badge" data-grant-reconfirm="${esc(w.key)}" style="background:rgba(245,158,11,0.22);color:#f59e0b">${tr("命令已变更 · 需重新确认", "Command changed · reconfirm required")}</span>` : ""}
                      ${w.grant_command_blocked_reason ? `<span class="ln-badge">${esc(w.grant_command_blocked_reason)}</span>` : ""}
                      ${capSummary ? `<div class="ln-muted" style="margin-top:3px">${esc(capSummary)}</div>` : ""}
                      <div class="ln-code">${esc(w.command || tr("（未开放受限/严格命令）", "(no restricted/strict command)"))}</div>
                      ${w.grant_reconfirm_required && w.grant_pending_command ? `<div class="ln-muted" style="margin-top:3px">${tr("检测到新命令（未自动授权）：", "New command detected (not auto-granted): ")}<code>${esc(w.grant_pending_command)}</code></div>` : ""}
                    </div>
                    ${localHub && isScript ? `<button type="button" class="btn danger ln-del-worker" data-key="${esc(w.key)}" ${dis}>${tr("删除脚本", "Delete Script")}</button>` : ""}
                  </div>
                </div>
              `;
              }).join("")}
            </div>
          </div>
        ` : ""}
        <div class="ln-card">
          <h4>${tr("新增 / 更新本机工具授权与模式", "Grant / Update Tool Mode & Isolated Directory")}</h4>
          <form id="ln-grant-form" class="ln-form">
            <div class="ln-row">
              <label>${tr("本机工具", "Local tool")}
                <select name="worker_key" required ${grantDisabled}>
                  <option value="">${tr("请选择工具", "Choose a tool")}</option>
                  ${state.workers.map((w) => `<option value="${esc(w.key)}">${esc(w.key)}</option>`).join("")}
                </select>
              </label>
              <label>${tr("工作区别名", "Workspace Name")}
                <input name="workspace_name" type="text" placeholder="${tr("例如 my-repo", "e.g. my-repo")}" ${grantDisabled}>
              </label>
            </div>
            <div class="ln-row">
              <label>${tr("授权模式（每工具独立）", "Grant Mode (Per Tool)")}
                <select name="mode" required ${grantDisabled}>
                  <option value="">${tr("请选择模式", "Choose a mode")}</option>
                  <option value="restricted">${tr("受限（restricted，推荐：普通只读自动、写入/高危机主审批）", "Restricted (recommended: auto read-only, owner approval for write/risk)")}</option>
                  <option value="strict">${tr("严格（strict：每轮本机确认，写入/高危另加机主审批）", "Strict (local confirmation every round + owner approval when needed)")}</option>
                  <option value="trusted">${tr("信任（trusted：沿用本机模板与原审批/脚本规则）", "Trusted (keep local template & original approval/script rules)")}</option>
                </select>
              </label>
              <label>${tr("权限级别", "Access Level")}
                <select name="access_level" ${grantDisabled}>
                  <option value="read-only">${tr("只读（read-only）", "read-only")}</option>
                  <option value="workspace-write">${tr("目录写入（workspace-write，受限/严格须机主审批）", "workspace-write (requires owner approval in restricted/strict)")}</option>
                </select>
              </label>
            </div>
            <p class="ln-muted" data-grant-mode-hint="1"></p>
            <label class="ln-checkbox" data-grant-reconfirm-row="1" hidden>
              <input name="confirm_command_change" type="checkbox" ${grantDisabled}>
              <span data-grant-reconfirm-text="1">${tr("确认切换为新检测到的命令（将使旧会话与确认失效）", "Confirm switching to the newly detected command (invalidates prior sessions and confirmations)")}</span>
            </label>
            <p class="ln-muted" data-trusted-notice="1">${esc(trustedNotice)}</p>
            <label>${tr("隔离目录绝对路径（禁止符号链接、根目录、主目录与敏感目录）", "Isolated Directory Path (no symlinks, root, home, or sensitive dirs)")}
              <input name="path" type="text" required placeholder="${tr("例如 ~/Projects/my-repo 或 /path/to/repo", "e.g. ~/Projects/my-repo or /path/to/repo")}" ${grantDisabled}>
            </label>
            <div class="ln-actions">
              <button type="submit" class="btn primary" ${grantDisabled}>${tr("授权该工具与目录", "Grant Tool & Directory")}</button>
            </div>
          </form>
        </div>
        ${localHub ? `
          <div class="ln-card" data-local-hub-script-card="1">
            <h4>${tr("本机快捷脚本管理（仅限中台本机，需显式信任授权）", "Local Script Shortcuts (Hub Host Only, Explicit Trusted Grant Required)")}</h4>
            <p class="ln-muted">${tr(
              "保存的脚本默认禁用，必须在上方的授权表单中显式选择「信任模式」并绑定隔离目录后才能执行；修改命令、目录、参数结构或审批策略会要求重新授权。脚本始终遵守二元审批策略（never / always）。",
              "Saved scripts start disabled and require an explicit Trusted-mode grant with an isolated directory above before execution. Changing command, cwd, schema, or approval policy requires re-authorization. Scripts strictly enforce binary approval (never / always)."
            )}</p>
            <form id="ln-script-form" class="ln-form">
              <div class="ln-row">
                <label>Key
                  <input name="key" type="text" required placeholder="${tr("例如 my-script", "e.g. my-script")}" ${dis}>
                </label>
                <label>${tr("审批策略", "Approval Policy")}
                  <select name="approval_policy" ${dis}>
                    <option value="always">${tr("always（每次执行前机主确认）", "always (owner approval every run)")}</option>
                    <option value="never">${tr("never（直接执行）", "never (run directly)")}</option>
                  </select>
                </label>
              </div>
              <label>${tr("启动命令（禁止 Shell 管道与重定向）", "Command (no shell pipes or redirects)")}
                <input name="command" type="text" required placeholder="${tr("例如 node ~/.a2a-hub/scripts/job.mjs", "e.g. node ~/.a2a-hub/scripts/job.mjs")}" ${dis}>
              </label>
              <div class="ln-row">
                <label>${tr("工作目录（可选）", "Working Directory (optional)")}
                  <input name="cwd" type="text" placeholder="~" ${dis}>
                </label>
                <label>${tr("输出模式", "Output Mode")}
                  <select name="output_mode" ${dis}>
                    <option value="json">json</option>
                    <option value="text">text</option>
                  </select>
                </label>
              </div>
              <label>${tr("描述（可选）", "Description (optional)")}
                <input name="description" type="text" placeholder="${tr("简述该脚本用途", "Briefly describe what this script does")}" ${dis}>
              </label>
              <label class="ln-checkbox">
                <input name="dry_test" type="checkbox" ${dis}>
                ${tr("保存前试跑校验（失败不落盘）", "Dry-run check before saving (unsaved on failure)")}
              </label>
              <div class="ln-actions">
                <button type="submit" class="btn primary" ${dis}>${tr("保存快捷脚本", "Save Script")}</button>
              </div>
            </form>
          </div>
        ` : ""}
      `;
    }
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
    const dis = effectiveReadOnly ? "disabled" : "";
    const en = isEn();
    const isDarwin = (state.session?.platform || state.connection?.platform) === "darwin";
    const remotePaired = isRemotePairedMode();
    const im = state.connection?.imessage || { supported: isDarwin && !remotePaired, enabled: false, targets: [] };
    return `
      <div class="ln-card" data-t3-auth-card="1">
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
      ${isDarwin && !remotePaired ? `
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
          .ln-panel [hidden] { display: none !important; }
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
        ${state.flash ? `<div class="ln-callout ${esc(state.flash.kind)}">${esc(state.flash.text)}</div>` : ""}
        <div class="ln-tabs">
          <button type="button" class="ln-tab ${tab === "connection" ? "active" : ""}" data-tab="connection">${tr("① 连接与重连", "① Connection")}</button>
          <button type="button" class="ln-tab ${tab === "doctor" ? "active" : ""}" data-tab="doctor">${tr("② 离线体检与日志", "② Doctor & Logs")}</button>
          <button type="button" class="ln-tab ${tab === "workers" ? "active" : ""}" data-tab="workers">${isGrantControlledMode() ? tr("③ 本机授权与工具", "③ Local Grants") : tr("③ 本机 Workers", "③ Local Workers")}</button>
          <button type="button" class="ln-tab ${tab === "auth" ? "active" : ""}" data-tab="auth">${isRemotePairedMode() ? tr("④ T3 授权", "④ T3 Auth") : tr("④ T3 / Mac 授权", "④ T3 / Mac Auth")}</button>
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
          if (res.grants) state.grants = res.grants;
          setFlash("ok", isEn()
            ? `Scan complete: ${(res.added || []).length} added, ${(res.updated || []).length} updated, ${(res.repaired || []).length} repaired`
            : `扫描完成：新增 ${(res.added || []).length} 个，更新 ${(res.updated || []).length} 个，修复 ${(res.repaired || []).length} 个`);
          if (typeof onChanged === "function") onChanged("workers");
        } catch (err) {
          setFlash("err", err.message || tr("扫描失败", "Scan failed"));
        }
      });
    }

    const grantDisableBtn = container.querySelector("#ln-grant-disable");
    if (grantDisableBtn) {
      grantDisableBtn.addEventListener("click", async () => {
        if (effectiveReadOnly) return;
        try {
          const res = await reqJson("/grants/disable", { method: "POST", body: { reason: "disabled_by_user" } });
          state.grants = res.grants || state.grants;
          state.connection = res.connection || state.connection;
          setFlash("ok", tr("已在本机离线暂停，可随时恢复启用。", "Paused locally offline. You can resume anytime."));
          if (typeof onChanged === "function") onChanged("grants");
        } catch (err) {
          setFlash("err", err.message || tr("离线暂停失败", "Failed to pause offline"));
        }
      });
    }

    const grantEnableBtn = container.querySelector("#ln-grant-enable");
    if (grantEnableBtn) {
      grantEnableBtn.addEventListener("click", async () => {
        if (effectiveReadOnly) return;
        try {
          const res = await reqJson("/grants/enable", { method: "POST", body: {} });
          state.grants = res.grants || state.grants;
          state.connection = res.connection || state.connection;
          setFlash("ok", tr("已恢复本机受控连接。", "Local device connection resumed."));
          if (typeof onChanged === "function") onChanged("grants");
        } catch (err) {
          setFlash("err", err.message || tr("恢复启用失败", "Failed to resume"));
        }
      });
    }

    const grantRevokeBtn = container.querySelector("#ln-grant-revoke");
    if (grantRevokeBtn) {
      grantRevokeBtn.addEventListener("click", async () => {
        if (effectiveReadOnly) return;
        try {
          const res = await reqJson("/grants/revoke", { method: "POST", body: { reason: "revoked_locally" } });
          state.grants = res.grants || state.grants;
          state.connection = res.connection || state.connection;
          state.workers = res.workers || state.workers;
          setFlash("ok", tr("已永久撤权并清除本机凭据与会话；如需重连请重新配对并重新授权。", "Revoked permanently and wiped credentials & sessions. Re-pair and re-authorize to reconnect."));
          if (typeof onChanged === "function") onChanged("grants");
        } catch (err) {
          setFlash("err", err.message || tr("永久撤权失败", "Failed to revoke"));
        }
      });
    }

    const refreshConfirmBtn = container.querySelector("#ln-refresh-confirmations");
    if (refreshConfirmBtn) {
      refreshConfirmBtn.addEventListener("click", async () => {
        if (effectiveReadOnly) return;
        try {
          const res = await reqJson("/grants");
          state.grants = res.grants || state.grants;
          render();
        } catch (err) {
          setFlash("err", err.message || tr("刷新待确认失败", "Failed to refresh confirmations"));
        }
      });
    }

    const bindConfirmDecision = (selector, decision) => {
      container.querySelectorAll(selector).forEach((btn) => {
        btn.addEventListener("click", async () => {
          if (effectiveReadOnly) return;
          const key = btn.dataset.key;
          try {
            const res = await reqJson(`/grants/confirmations/${encodeURIComponent(key)}/decide`, {
              method: "POST",
              body: { decision },
            });
            state.grants = res.grants || state.grants;
            setFlash(
              "ok",
              decision === "approved"
                ? tr("已在本机确认该轮执行（单次有效）。", "Confirmed this execution round locally (single-use).")
                : tr("已在本机拒绝该轮执行。", "Rejected this execution round locally.")
            );
            if (typeof onChanged === "function") onChanged("grants");
          } catch (err) {
            setFlash("err", err.message || tr("处理本机确认失败", "Failed to decide local confirmation"));
          }
        });
      });
    };
    bindConfirmDecision(".ln-confirm-approve", "approved");
    bindConfirmDecision(".ln-confirm-reject", "rejected");

    const grantForm = container.querySelector("#ln-grant-form");
    if (grantForm) {
      const workerSelect = grantForm.elements.worker_key;
      const modeSelect = grantForm.elements.mode;
      const accessSelect = grantForm.elements.access_level;
      const modeHintEl = grantForm.querySelector?.("[data-grant-mode-hint]");
      const reconfirmRow = grantForm.querySelector?.("[data-grant-reconfirm-row]");
      const reconfirmText = grantForm.querySelector?.("[data-grant-reconfirm-text]");
      const reconfirmInput = grantForm.elements?.confirm_command_change;
      const refreshGrantChoices = () => {
        const worker = state.workers.find((w) => w.key === workerSelect.value);
        const caps = worker?.grant_capabilities || {};
        const modes = caps.supported_modes || [];
        for (const option of modeSelect.options) {
          if (option.value) {
            option.disabled = !modes.includes(option.value);
            option.hidden = false;
          }
        }
        // 不可用模式保持禁用且不自动退到 trusted。
        if (!modes.includes(modeSelect.value)) modeSelect.value = "";
        if (modeHintEl) {
          const hint = worker ? (isEn() ? (caps.summary_en || "") : (caps.summary_zh || "")) : "";
          modeHintEl.textContent = hint;
        }
        if (reconfirmRow) {
          const needsReconfirm = Boolean(worker?.grant_reconfirm_required && worker?.grant_pending_command);
          reconfirmRow.hidden = !needsReconfirm;
          if (reconfirmInput && !needsReconfirm) reconfirmInput.checked = false;
          if (reconfirmText && needsReconfirm) {
            reconfirmText.textContent = isEn()
              ? `Confirm switching to newly detected command (invalidates prior sessions and confirmations): ${worker.grant_pending_command}`
              : `确认切换为新检测到的命令（将使旧会话与确认失效）：${worker.grant_pending_command}`;
          }
        }
        const levels = modeSelect.value === "trusted" || (modeSelect.value === "strict" && !caps.sandbox_supported)
          ? ["workspace-write"] : (caps.supported_access_levels || []);
        for (const option of accessSelect.options) option.hidden = option.disabled = !levels.includes(option.value);
        if (!levels.includes(accessSelect.value)) accessSelect.value = levels[0] || "";
        const writeOption = [...accessSelect.options].find((option) => option.value === "workspace-write");
        if (writeOption) writeOption.textContent = modeSelect.value === "trusted"
          ? tr("沿用工具原有权限（不保证目录隔离）", "Original tool permissions (no directory sandbox guarantee)")
          : tr("目录写入（受限/严格须机主审批）", "Workspace write (owner approval required)");
        accessSelect.disabled = !modeSelect.value || levels.length === 0;
      };
      workerSelect.addEventListener("change", refreshGrantChoices);
      modeSelect.addEventListener("change", refreshGrantChoices);
      refreshGrantChoices();
      grantForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (effectiveReadOnly) return;
        const fd = new FormData(grantForm);
        const workerKey = String(fd.get("worker_key") || "").trim();
        const rawPath = String(fd.get("path") || "").trim();
        const workspaceName = String(fd.get("workspace_name") || "").trim() || rawPath.replace(/[\\/]+$/, "").split(/[\\/]/).pop();
        const mode = String(fd.get("mode") || "").trim();
        const accessLevel = String(fd.get("access_level") || "").trim();
        const confirmCommandChange = fd.get("confirm_command_change") === "on";
        const selectedWorker = state.workers.find((w) => w.key === workerKey);
        const hadPendingCommandChange = Boolean(
          selectedWorker?.grant_reconfirm_required && selectedWorker?.grant_pending_command
        );
        try {
          const res = await reqJson("/grants/worker", {
            method: "POST",
            body: {
              workerKey,
              workspaceName,
              path: rawPath,
              ...(mode ? { mode } : {}),
              ...(accessLevel ? { accessLevel } : {}),
              ...(confirmCommandChange ? { confirmCommandChange: true } : {}),
            },
          });
          state.grants = res.grants || state.grants;
          state.workers = res.workers || state.workers;
          if (hadPendingCommandChange && !confirmCommandChange) {
            setFlash("warn", isEn()
              ? `Updated grant for "${workerKey}" (${mode || "restricted"}/${accessLevel || "read-only"}) on "${workspaceName}", but kept the existing command because the new command change was not confirmed.`
              : `已更新「${workerKey}」（${mode || "restricted"}/${accessLevel || "read-only"}）对隔离目录「${workspaceName}」的授权，但未勾选确认新命令，当前仍沿用原命令。`);
          } else {
            setFlash("ok", isEn()
              ? `Granted "${workerKey}" (${mode || "restricted"}/${accessLevel || "read-only"}) access to "${workspaceName}"`
              : `已本机授权「${workerKey}」（${mode || "restricted"}/${accessLevel || "read-only"}）访问隔离目录「${workspaceName}」`);
          }
          if (typeof onChanged === "function") onChanged("grants");
        } catch (err) {
          setFlash("err", err.message || tr("本机授权失败", "Failed to grant tool"));
        }
      });
    }

    const scriptForm = container.querySelector("#ln-script-form");
    if (scriptForm) {
      scriptForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (effectiveReadOnly) return;
        const fd = new FormData(scriptForm);
        const key = String(fd.get("key") || "").trim();
        try {
          const res = await reqJson(`/workers/${encodeURIComponent(key)}`, {
            method: "PUT",
            body: {
              kind: "script",
              command: String(fd.get("command") || "").trim(),
              cwd: String(fd.get("cwd") || "").trim(),
              output_mode: String(fd.get("output_mode") || "json").trim(),
              approval_policy: String(fd.get("approval_policy") || "always").trim(),
              description: String(fd.get("description") || "").trim(),
              dry_test: fd.get("dry_test") === "on",
            },
          });
          state.workers = res.workers || state.workers;
          state.grants = res.grants || state.grants;
          setFlash(
            "ok",
            res.regrant_required
              ? (isEn()
                  ? `Script "${key}" updated; prior grant revoked — re-authorize under Trusted mode above.`
                  : `脚本「${key}」已更新；因关键配置变更已撤销旧授权，请在上方以信任模式重新授权。`)
              : (isEn()
                  ? `Script "${key}" saved (disabled until explicitly granted under Trusted mode above).`
                  : `脚本「${key}」已保存（默认禁用，请在上方以信任模式显式授权后运行）。`)
          );
          if (typeof onChanged === "function") onChanged("workers");
        } catch (err) {
          setFlash("err", err.message || tr("保存快捷脚本失败", "Failed to save script"));
        }
      });
    }

    container.querySelectorAll(".ln-revoke-grant-worker").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (effectiveReadOnly) return;
        const key = btn.dataset.key;
        try {
          const res = await reqJson(`/grants/workers/${encodeURIComponent(key)}`, { method: "DELETE" });
          state.grants = res.grants || state.grants;
          state.workers = res.workers || state.workers;
          setFlash("ok", isEn() ? `Revoked grants for "${key}"` : `已撤销「${key}」的全部目录授权`);
          if (typeof onChanged === "function") onChanged("grants");
        } catch (err) {
          setFlash("err", err.message || tr("撤销授权失败", "Failed to revoke grant"));
        }
      });
    });

    container.querySelectorAll(".ln-revoke-grant-ws").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (effectiveReadOnly) return;
        const key = btn.dataset.key;
        const ws = btn.dataset.ws;
        try {
          const res = await reqJson(`/grants/workers/${encodeURIComponent(key)}?workspace=${encodeURIComponent(ws)}`, {
            method: "DELETE",
          });
          state.grants = res.grants || state.grants;
          state.workers = res.workers || state.workers;
          setFlash("ok", isEn()
            ? `Removed directory "${ws}" from "${key}"`
            : `已移除「${key}」对目录「${ws}」的授权`);
          if (typeof onChanged === "function") onChanged("grants");
        } catch (err) {
          setFlash("err", err.message || tr("移除目录授权失败", "Failed to remove directory grant"));
        }
      });
    });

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
          if (isGrantControlledMode()) {
            const gRes = await reqJson("/grants");
            state.grants = gRes.grants || state.grants;
          }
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
