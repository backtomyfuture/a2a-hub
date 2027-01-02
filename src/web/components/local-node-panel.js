// 共享本机节点管理面板（单页卡片布局，复用主控制台样式）。
// 同时供 Hub 控制台 /#local-node 抽屉与独立 ah ui 使用。
// 包含 4 张卡片：①连接状态（含物理启停与断开） ②本机授权（T3 / Mac iMessage） ③诊断（默认折叠） ④高级（默认折叠，自定义工具与快捷脚本）。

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
    workers: [],
    t3Items: [],
    doctor: null,
    logs: null,
    busy: false,
    flash: null,
    t3Fallback: null,
    upgradePreview: null,
    diagnosticsOpen: false,
    advancedOpen: false,
    disconnectedHint: false,
  };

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
      const [connRes, workersRes, t3Res] = await Promise.all([
        reqJson("/connection"),
        reqJson("/workers"),
        reqJson("/t3-auth"),
      ]);
      state.connection = connRes.connection || null;
      state.workers = workersRes.workers || [];
      state.t3Items = t3Res.items || [];
      state.disconnectedHint = Boolean(state.connection && state.connection.mode === "device" && !state.connection.connected);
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

  function upgradeReasonText(reason) {
    const map = isEn()
      ? {
          legacy_template_matched: "Matches legacy built-in template; safe to upgrade.",
          missing_output_mode: "Can add output_mode=jsonl.",
          already_upgraded: "Already on the new built-in template.",
          hand_edited: "Skipped because command was manually edited.",
          binary_mismatch: "Skipped because binary path differs.",
          output_mode_conflict: "Skipped because output_mode conflicts.",
          concurrent_modification: "Skipped because workers.json changed; preview again.",
          new_templates_disabled: "Skipped because AH_LEGACY_CLI_TEMPLATES=1 is active.",
        }
      : {
          legacy_template_matched: "匹配旧版内置模板，可安全升级。",
          missing_output_mode: "可补齐 output_mode=jsonl。",
          already_upgraded: "已是新版内置模板。",
          hand_edited: "命令已被手工修改，已跳过。",
          binary_mismatch: "二进制路径不匹配，已跳过。",
          output_mode_conflict: "output_mode 与新模板冲突，已跳过。",
          concurrent_modification: "workers.json 已被并发修改，请重新预览。",
          new_templates_disabled: "当前启用了回退开关，已暂停升级。",
        };
    return map[reason] || String(reason || "");
  }

  function renderConnectionCard() {
    const c = state.connection || {};
    const lock = c.daemon_lock || {};
    const svc = c.service || {};
    const dis = effectiveReadOnly ? "disabled" : "";
    const en = isEn();
    const isRunning = lock.status === "running";
    const lockText = isRunning
      ? (en ? `Running (PID ${esc(lock.pid)})` : `运行中 (PID ${esc(lock.pid)})`)
      : lock.status === "stale"
        ? tr("已停止（残留锁）", "Stopped (stale lock)")
        : tr("未运行", "Not running");
    const svcDetail = svc.label || svc.unit || svc.taskName || "";
    const svcText = svc.installed
      ? `${esc(svc.kind || tr("已安装", "Installed"))}${svcDetail ? ` (${esc(svcDetail)})` : ""}`
      : tr("未安装", "Not installed");

    return `
      <section class="card stack-sm" data-ln-card="connection">
        <div class="row-between" style="gap:8px;flex-wrap:wrap">
          <h3 class="section-title" style="margin:0;font-size:15px">${tr("连接状态", "Connection Status")}</h3>
          <span class="pill ${isRunning ? "pill-success" : (state.disconnectedHint ? "pill-warning" : "")}">
            ${isRunning ? tr("在线运行中", "Running") : state.disconnectedHint ? tr("已断开连接", "Disconnected") : tr("未运行", "Stopped")}
          </span>
        </div>

        <div class="ln-kv-grid">
          <div>
            <span class="ln-kv-label">${tr("运行模式", "Mode")}</span>
            <strong>${esc(c.mode || mode)}</strong>
          </div>
          <div>
            <span class="ln-kv-label">${tr("守护进程", "Daemon")}</span>
            <strong>${lockText}</strong>
          </div>
          <div>
            <span class="ln-kv-label">${tr("系统自启服务", "Auto-start Service")}</span>
            <strong>${svcText}</strong>
          </div>
          <div>
            <span class="ln-kv-label">${c.mode === "hub" ? tr("监听地址", "Listen") : tr("绑定中台", "Hub")}</span>
            <strong class="mono">${esc(c.mode === "hub" ? (c.listen || "-") : (c.hub_url || tr("未连接", "Not connected")))}</strong>
          </div>
        </div>

        ${
          state.disconnectedHint
            ? `<div class="muted" style="font-size:12px;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg)" data-ln-reconnect-hint>
                ${tr(
                  "已断开连接（本机 workers.json 已保留）。如需重新接入中台，请从控制台获取接入命令并在终端运行：",
                  "Disconnected (local workers.json preserved). To reconnect, copy the join command from the console and run:"
                )}
                <code style="display:block;margin-top:4px">ah join &lt;hub-url&gt; --device &lt;id&gt;</code>
              </div>`
            : ""
        }

        <div class="row" style="gap:8px;flex-wrap:wrap">
          ${
            svc.installed
              ? `<button type="button" id="ln-service-start" class="btn btn-secondary btn-sm" ${dis}>${tr("启动服务", "Start service")}</button>
                 <button type="button" id="ln-service-stop" class="btn btn-secondary btn-sm" ${dis}>${tr("停止服务", "Stop service")}</button>`
              : `<span class="muted" style="font-size:12px" title="${tr("在终端运行 ah service 安装系统自启服务", "Run ah service in terminal to install auto-start service")}">${tr("未安装自启服务", "No auto-start service")}</span>`
          }
          ${
            c.hub_url
              ? `<button type="button" id="ln-conn-test" class="btn btn-secondary btn-sm" ${dis}>${tr("测试连通性", "Test connection")}</button>`
              : ""
          }
          ${
            c.mode !== "hub"
              ? `<button type="button" id="ln-conn-disconnect" class="btn btn-danger btn-sm" ${dis} title="${tr("停止本机服务并清除中台地址与凭据，保留 workers.json", "Stops the local service and clears Hub URL & credentials while keeping workers.json")}">${tr("断开连接", "Disconnect")}</button>`
              : ""
          }
        </div>
      </section>
    `;
  }

  function renderAuthCard() {
    const dis = effectiveReadOnly ? "disabled" : "";
    const en = isEn();
    const isDarwin = (state.session?.platform || state.connection?.platform) === "darwin";
    const im = state.connection?.imessage || { supported: isDarwin, enabled: false, targets: [] };

    return `
      <section class="card stack-sm" data-ln-card="auth" data-t3-auth-card="1">
        <h3 class="section-title" style="margin:0;font-size:15px">${tr("本机授权", "Local Authorization")}</h3>

        <div class="stack-sm">
          <div class="row-between" style="gap:8px;flex-wrap:wrap">
            <strong style="font-size:13px">${tr("T3 Code 原生 MCP", "T3 Code Native MCP")}</strong>
          </div>
          ${state.t3Items.map((it) => `
            <div class="row-between" style="gap:8px;flex-wrap:wrap;padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg)">
              <div style="min-width:0">
                <div class="row" style="gap:6px;flex-wrap:wrap">
                  <strong style="font-size:13px">${esc(it.name || it.worker_key)}</strong>
                  <span class="pill ${it.ready ? "pill-success" : ""}">${it.ready ? tr("已授权", "Authorized") : tr("未授权", "Not authorized")}</span>
                </div>
                <div class="muted mono truncate" style="font-size:11px" title="${esc(it.base_dir)}">${en
                  ? `${esc(it.base_dir)} · ${it.server_online ? "Online" : "Offline"}`
                  : `${esc(it.base_dir)} · ${it.server_online ? "在线" : "离线"}`}</div>
              </div>
              <div class="row" style="gap:6px;flex-shrink:0">
                <button type="button" class="btn btn-primary btn-sm ln-t3-pair" data-key="${esc(it.worker_key)}" data-base="${esc(it.base_dir)}" data-mode="headless" ${dis}>${tr("配对", "Pair")}</button>
                <button type="button" class="btn btn-secondary btn-sm ln-t3-revoke" data-key="${esc(it.worker_key)}" data-base="${esc(it.base_dir)}" ${dis}>${tr("撤销", "Revoke")}</button>
              </div>
            </div>
          `).join("")}
          ${
            state.t3Fallback
              ? `<div class="stack-sm" style="padding:8px 10px;border:1px solid var(--warning, #d97706);border-radius:6px;font-size:12px">
                  <div><strong>${tr("配对未完成：", "Pairing incomplete: ")}</strong>${esc(state.t3Fallback.reason)}</div>
                  <div class="mono" style="font-size:11px">${esc(state.t3Fallback.manual_pairing_cmd)}</div>
                  ${state.t3Fallback.fallback_available ? `<button type="button" id="ln-t3-browser-fallback" class="btn btn-secondary btn-sm" data-key="${esc(state.t3Fallback.worker_key || "")}" data-base="${esc(state.t3Fallback.base_dir)}" ${dis}>${tr("使用浏览器授权", "Use browser auth")}</button>` : ""}
                </div>`
              : ""
          }
        </div>

        ${
          isDarwin
            ? `<form id="ln-imessage-form" class="stack-sm" style="padding-top:10px;border-top:1px dashed var(--border)">
                <div class="row-between">
                  <strong style="font-size:13px">${tr("macOS iMessage 提醒", "macOS iMessage Wake")}</strong>
                  <span class="pill ${im.enabled ? "pill-success" : ""}">${im.enabled ? tr("已开启", "On") : tr("关闭", "Off")}</span>
                </div>
                <label class="row" style="gap:6px;font-size:12px;cursor:pointer">
                  <input name="enabled" type="checkbox" ${im.enabled ? "checked" : ""} ${dis}>
                  <span>${tr("允许通过本机 Messages 发送唤醒提醒", "Allow local Messages wake pings")}</span>
                </label>
                <input name="targets" type="text" value="${esc((im.targets || []).join(", "))}" placeholder="${tr("白名单：+8613800138000, you@icloud.com", "Allowlist: +14155550123, you@icloud.com")}" ${dis}>
                <div class="row" style="gap:8px;flex-wrap:wrap">
                  <button type="submit" class="btn btn-primary btn-sm" ${dis}>${tr("保存", "Save")}</button>
                  <button type="button" id="ln-imessage-test" class="btn btn-secondary btn-sm" ${dis}>${tr("测试发送", "Send test")}</button>
                </div>
              </form>`
            : ""
        }
      </section>
    `;
  }

  function renderDiagnosticsCard() {
    const checks = state.doctor?.checks || [];
    const dis = effectiveReadOnly ? "disabled" : "";
    return `
      <details class="ln-details" data-ln-card="diagnostics" ${state.diagnosticsOpen ? "open" : ""}>
        <summary>
          <span>${tr("诊断", "Diagnostics")}</span>
          <span class="muted" style="font-size:12px;font-weight:400">${tr("Doctor 自检与脱敏日志", "Doctor & redacted logs")}</span>
        </summary>
        <div class="ln-details-body stack-md" style="padding-top:12px">
          <div class="stack-sm">
            <div class="row-between">
              <strong style="font-size:13px">${tr("离线 Doctor 自检", "Offline Doctor Check")}</strong>
              <button type="button" id="ln-run-doctor" class="btn btn-primary btn-sm" ${dis}>${tr("运行自检", "Run Doctor")}</button>
            </div>
            ${checks.length
              ? `<div class="stack-sm">
                  ${checks.map((ck) => {
                    const level = String(ck.level || ck.status || "INFO").toUpperCase();
                    const cls = level === "OK" ? "pill-success" : level === "WARN" ? "pill-warning" : (level === "FAIL" || level === "ERROR") ? "pill-danger" : "";
                    return `<div class="row" style="gap:8px;align-items:flex-start;font-size:12px">
                      <span class="pill ${cls}" style="flex-shrink:0">${esc(level)}</span>
                      <span style="word-break:break-word">${esc(localizeHubSystemText(ck.message || ck.detail || ""))}</span>
                    </div>`;
                  }).join("")}
                </div>`
              : `<div class="muted" style="font-size:12px">${tr("点击「运行自检」离线检查本机环境。", "Click Run Doctor to check local setup offline.")}</div>`
            }
          </div>

          <div class="stack-sm" style="padding-top:10px;border-top:1px dashed var(--border)">
            <div class="row-between">
              <strong style="font-size:13px">${tr("本机脱敏日志（daemon.log）", "Redacted Logs (daemon.log)")}</strong>
              <button type="button" id="ln-load-logs" class="btn btn-secondary btn-sm" ${dis}>${tr("加载最近 200 行", "Load last 200 lines")}</button>
            </div>
            <pre class="ln-log-box">${esc(state.logs ? (state.logs.exists ? (state.logs.text || tr("(日志为空)", "(Log is empty)")) : tr("未找到 daemon.log", "daemon.log not found")) : tr("点击上方按钮加载脱敏日志。", "Click the button above to load redacted logs."))}</pre>
          </div>
        </div>
      </details>
    `;
  }

  function renderAdvancedCard() {
    const dis = effectiveReadOnly ? "disabled" : "";
    const preview = state.upgradePreview;
    return `
      <details class="ln-details" data-ln-card="advanced" ${state.advancedOpen ? "open" : ""}>
        <summary>
          <span>${tr("高级", "Advanced")}</span>
          <span class="muted" style="font-size:12px;font-weight:400">${tr("自定义工具与快捷命令", "Custom tools & script shortcuts")}</span>
        </summary>
        <div class="ln-details-body stack-md" style="padding-top:12px">
          <div class="stack-sm">
            <div class="row-between" style="gap:8px;flex-wrap:wrap">
              <strong style="font-size:13px">${tr("本机工具（workers.json）", "Local Workers (workers.json)")}</strong>
              <button type="button" id="ln-scan-workers" class="btn btn-secondary btn-sm" ${dis}>${tr("扫描本机 CLI", "Scan local CLIs")}</button>
            </div>
            ${state.workers.length ? `
              <div class="stack-sm">
                ${state.workers.map((w) => {
                  const showTranscriptToggle = typeof w.save_transcript_excerpts === "boolean";
                  const saveTranscriptOn = w.save_transcript_excerpts === true;
                  const up = w.template_upgrade || null;
                  const showUpgradeBadge = Boolean(up && up.status === "upgrade_available");
                  const isPreviewOpen = preview && preview.key === w.key;
                  return `
                    <div class="stack-sm" style="padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg)">
                      <div class="row-between" style="gap:8px;flex-wrap:wrap">
                        <div style="min-width:0;flex:1">
                          <div class="row" style="gap:6px;flex-wrap:wrap">
                            <strong style="font-size:13px">${esc(w.key)}</strong>
                            <span class="pill">${esc(w.kind)}</span>
                            ${showUpgradeBadge ? `<span class="pill pill-warning">${tr("可升级模板", "Upgrade available")}</span>` : ""}
                          </div>
                          <div class="muted mono truncate" style="font-size:11px" title="${esc(w.command)}">${esc(w.command)}</div>
                        </div>
                        <div class="row" style="gap:6px;flex-shrink:0">
                          ${showUpgradeBadge ? `<button type="button" class="btn btn-secondary btn-sm ln-preview-upgrade" data-key="${esc(w.key)}" ${dis}>${tr("预览升级", "Preview")}</button>` : ""}
                          <button type="button" class="btn btn-danger btn-sm ln-del-worker" data-key="${esc(w.key)}" ${dis}>${tr("删除", "Delete")}</button>
                        </div>
                      </div>
                      ${showTranscriptToggle ? `
                        <label class="row" style="gap:6px;font-size:12px;cursor:pointer" title="${tr("仅保存脱敏阶段文字与里程碑，不含思考过程或工具原文", "Saves redacted phase notes and milestones only")}">
                          <input type="checkbox" class="ln-toggle-transcript" data-key="${esc(w.key)}" ${saveTranscriptOn ? "checked" : ""} ${dis}>
                          <span>${tr("保存执行过程摘要", "Save execution summary excerpts")}</span>
                        </label>
                      ` : ""}
                      ${isPreviewOpen ? `
                        <div class="stack-sm" style="padding:8px;border:1px solid var(--border);border-radius:6px;font-size:12px" data-upgrade-preview="${esc(w.key)}">
                          <div class="muted">${esc(upgradeReasonText(preview.reason))}</div>
                          <div class="row" style="gap:6px">
                            <button type="button" class="btn btn-primary btn-sm ln-confirm-upgrade" data-key="${esc(w.key)}" data-fp="${esc(preview.expected_fingerprint || "")}" ${dis}>${tr("确认升级", "Confirm")}</button>
                            <button type="button" class="btn btn-ghost btn-sm ln-cancel-upgrade">${tr("取消", "Cancel")}</button>
                          </div>
                        </div>
                      ` : ""}
                    </div>
                  `;
                }).join("")}
              </div>
            ` : `<div class="muted" style="font-size:12px">${tr("暂无已配置工具。", "No workers configured yet.")}</div>`}
          </div>

          <form id="ln-worker-form" class="stack-sm" style="padding-top:10px;border-top:1px dashed var(--border)">
            <strong style="font-size:13px">${tr("新增 / 更新本机工具或快捷命令", "Add / Update Worker or Script")}</strong>
            <div class="row" style="gap:8px;flex-wrap:wrap">
              <label class="field" style="flex:1;min-width:140px">
                <span>Key</span>
                <input name="key" type="text" required placeholder="${tr("例如 my-script", "e.g. my-script")}" ${dis}>
              </label>
              <label class="field" style="flex:1;min-width:120px">
                <span>${tr("类型", "Kind")}</span>
                <select name="kind" ${dis}>
                  <option value="agent">agent</option>
                  <option value="script">script</option>
                </select>
              </label>
            </div>
            <label class="field">
              <span>${tr("启动命令（禁止管道与重定向）", "Command (no pipes or redirects)")}</span>
              <input name="command" type="text" required placeholder="${tr("例如 node scripts/job.mjs", "e.g. node scripts/job.mjs")}" ${dis}>
            </label>
            <div class="row" style="gap:8px;flex-wrap:wrap">
              <label class="field" style="flex:1;min-width:120px">
                <span>Preset</span>
                <input name="preset" type="text" placeholder="claude / codex / t3" ${dis}>
              </label>
              <label class="field" data-ln-script-approval-field style="flex:1;min-width:120px;display:none">
                <span>${tr("脚本审批策略（执行前问我）", "Script approval (ask first)")}</span>
                <select name="approval_policy" ${dis}>
                  <option value="">${tr("默认（直接执行）", "Default (run directly)")}</option>
                  <option value="never">${tr("直接执行（never）", "Run directly (never)")}</option>
                  <option value="always">${tr("每次执行前问我（always）", "Ask before every run (always)")}</option>
                </select>
              </label>
            </div>
            <label class="field">
              <span>${tr("描述（可选）", "Description (optional)")}</span>
              <input name="description" type="text" ${dis}>
            </label>
            <label class="row" style="gap:6px;font-size:12px;cursor:pointer">
              <input name="dry_test" type="checkbox" ${dis}>
              <span>${tr("保存前试跑校验（script 适用）", "Dry-run check before saving (scripts)")}</span>
            </label>
            <div class="row">
              <button type="submit" class="btn btn-primary btn-sm" ${dis}>${tr("保存工具", "Save worker")}</button>
            </div>
          </form>
        </div>
      </details>
    `;
  }

  function render() {
    if (destroyed) return;
    container.innerHTML = `
      <div class="stack-md" data-local-node-panel>
        ${effectiveReadOnly ? `<div class="card" style="font-size:12px">${tr("仅限本机回环访问时可修改本机配置，当前为只读模式。", "Local configuration changes require loopback access; currently read-only.")}</div>` : ""}
        ${state.flash ? `<div class="card" style="font-size:12px;border-color:${state.flash.kind === "err" ? "var(--danger)" : "var(--success, var(--primary))"}" data-ln-flash="${esc(state.flash.kind)}">${esc(state.flash.text)}</div>` : ""}
        ${state.busy && !state.connection ? `<div class="muted" style="font-size:13px">${tr("正在加载本机节点状态…", "Loading local node status…")}</div>` : ""}
        ${renderConnectionCard()}
        ${renderAuthCard()}
        ${renderDiagnosticsCard()}
        ${renderAdvancedCard()}
      </div>
    `;

    bindEvents();
  }

  function bindEvents() {
    const diagEl = container.querySelector('[data-ln-card="diagnostics"]');
    if (diagEl) diagEl.addEventListener("toggle", () => { state.diagnosticsOpen = diagEl.open; });
    const advEl = container.querySelector('[data-ln-card="advanced"]');
    if (advEl) advEl.addEventListener("toggle", () => { state.advancedOpen = advEl.open; });

    container.querySelector("#ln-service-start")?.addEventListener("click", async () => {
      if (effectiveReadOnly) return;
      try {
        const res = await reqJson("/service/start", { method: "POST", body: {} });
        state.connection = res.connection || state.connection;
        setFlash("ok", tr("已启动本机服务。", "Local service started."));
        if (typeof onChanged === "function") onChanged("service");
      } catch (err) {
        setFlash("err", err.message || tr("启动服务失败", "Failed to start service"));
      }
    });

    container.querySelector("#ln-service-stop")?.addEventListener("click", async () => {
      if (effectiveReadOnly) return;
      try {
        const res = await reqJson("/service/stop", { method: "POST", body: {} });
        state.connection = res.connection || state.connection;
        setFlash("ok", tr("已停止本机服务。", "Local service stopped."));
        if (typeof onChanged === "function") onChanged("service");
      } catch (err) {
        setFlash("err", err.message || tr("停止服务失败", "Failed to stop service"));
      }
    });

    container.querySelector("#ln-conn-test")?.addEventListener("click", async () => {
      if (effectiveReadOnly) return;
      try {
        const res = await reqJson("/connection/test", { method: "POST", body: {} });
        if (res.ok) {
          setFlash("ok", isEn() ? `Hub reachable (${res.latency_ms}ms, HTTP ${res.status})` : `Hub 连通正常（${res.latency_ms}ms，HTTP ${res.status}）`);
        } else {
          setFlash("err", res.error ? (isEn() ? translateErrorMessage(res.error) : res.error) : tr("连通性测试失败", "Connectivity test failed"));
        }
      } catch (err) {
        setFlash("err", err.message || tr("测试失败", "Test failed"));
      }
    });

    container.querySelector("#ln-conn-disconnect")?.addEventListener("click", async () => {
      if (effectiveReadOnly) return;
      if (!confirm(tr("确认停止本机服务并断开与中台的连接？本机 workers.json 会保留。", "Stop local service and disconnect from Hub? Local workers.json will be kept."))) return;
      try {
        const res = await reqJson("/connection/disconnect", { method: "POST", body: {} });
        state.connection = res.connection || state.connection;
        state.disconnectedHint = true;
        setFlash("ok", tr("已断开连接并清除凭据；workers.json 已保留。", "Disconnected and cleared credentials; workers.json preserved."));
        if (typeof onChanged === "function") onChanged("disconnect");
      } catch (err) {
        setFlash("err", err.message || tr("断开连接失败", "Failed to disconnect"));
      }
    });

    container.querySelector("#ln-run-doctor")?.addEventListener("click", async () => {
      if (effectiveReadOnly) return;
      state.diagnosticsOpen = true;
      try {
        const res = await reqJson("/doctor");
        state.doctor = res.report || null;
        setFlash("ok", tr("离线自检完成", "Offline diagnostics complete"));
      } catch (err) {
        setFlash("err", err.message || tr("Doctor 执行失败", "Doctor check failed"));
      }
    });

    container.querySelector("#ln-load-logs")?.addEventListener("click", async () => {
      if (effectiveReadOnly) return;
      state.diagnosticsOpen = true;
      try {
        state.logs = await reqJson("/logs?tail=200");
        render();
      } catch (err) {
        setFlash("err", err.message || tr("读取日志失败", "Failed to load logs"));
      }
    });

    container.querySelector("#ln-scan-workers")?.addEventListener("click", async () => {
      if (effectiveReadOnly) return;
      state.advancedOpen = true;
      try {
        const res = await reqJson("/workers/scan", { method: "POST", body: {} });
        state.workers = res.workers || [];
        setFlash("ok", isEn()
          ? `Scan complete: ${(res.added || []).length} added, ${(res.updated || []).length} updated`
          : `扫描完成：新增 ${(res.added || []).length} 个，更新 ${(res.updated || []).length} 个`);
        if (typeof onChanged === "function") onChanged("workers");
      } catch (err) {
        setFlash("err", err.message || tr("扫描失败", "Scan failed"));
      }
    });

    const workerForm = container.querySelector("#ln-worker-form");
    if (workerForm) {
      const kindSel = workerForm.querySelector?.('select[name="kind"]');
      const approvalField = workerForm.querySelector?.("[data-ln-script-approval-field]");
      const syncScriptApprovalVisibility = () => {
        if (!approvalField?.style) return;
        const isScriptKind = String(kindSel?.value || "agent") === "script";
        approvalField.style.display = isScriptKind ? "" : "none";
      };
      syncScriptApprovalVisibility();
      kindSel?.addEventListener?.("change", syncScriptApprovalVisibility);

      workerForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (effectiveReadOnly) return;
        state.advancedOpen = true;
        const fd = new FormData(workerForm);
        const key = String(fd.get("key") || "").trim();
        const kind = String(fd.get("kind") || "agent");
        try {
          const res = await reqJson(`/workers/${encodeURIComponent(key)}`, {
            method: "PUT",
            body: {
              kind,
              command: String(fd.get("command") || "").trim(),
              preset: String(fd.get("preset") || "").trim(),
              ...(kind === "script" ? { approval_policy: String(fd.get("approval_policy") || "").trim() } : {}),
              description: String(fd.get("description") || "").trim(),
              dry_test: fd.get("dry_test") === "on",
            },
          });
          state.workers = res.workers || state.workers;
          setFlash("ok", isEn() ? `Worker "${key}" saved` : `Worker「${key}」已保存`);
          if (typeof onChanged === "function") onChanged("workers");
        } catch (err) {
          setFlash("err", err.message || tr("保存工具失败", "Failed to save worker"));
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
            body: { save_transcript_excerpts: nextVal },
          });
          target.save_transcript_excerpts = nextVal;
          setFlash("ok", nextVal ? tr("已开启过程摘要", "Execution excerpts enabled") : tr("已关闭过程摘要", "Execution excerpts disabled"));
          if (typeof onChanged === "function") onChanged("workers");
        } catch (err) {
          chk.checked = !nextVal;
          setFlash("err", err.message || tr("更新失败", "Update failed"));
        }
      });
    });

    container.querySelectorAll(".ln-preview-upgrade").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (effectiveReadOnly) return;
        state.advancedOpen = true;
        try {
          const res = await reqJson(`/workers/${encodeURIComponent(btn.dataset.key)}/upgrade`, {
            method: "POST",
            body: { dry_run: true },
          });
          state.workers = res.workers || state.workers;
          state.upgradePreview = res.result?.status === "upgrade_available" ? res.result : null;
          if (!state.upgradePreview) state.flash = { kind: "warn", text: upgradeReasonText(res.result?.reason) };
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
        try {
          const res = await reqJson(`/workers/${encodeURIComponent(btn.dataset.key)}/upgrade`, {
            method: "POST",
            body: { dry_run: false, expected_fingerprint: btn.dataset.fp || "" },
          });
          state.workers = res.workers || state.workers;
          state.upgradePreview = null;
          setFlash("ok", tr("已升级内置模板。", "Built-in template upgraded."));
          if (typeof onChanged === "function") onChanged("workers");
        } catch (err) {
          setFlash("err", err.message || tr("升级失败", "Upgrade failed"));
        }
      });
    });

    container.querySelectorAll(".ln-del-worker").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (effectiveReadOnly) return;
        const key = btn.dataset.key;
        try {
          await reqJson(`/workers/${encodeURIComponent(key)}`, { method: "DELETE" });
          const wRes = await reqJson("/workers");
          state.workers = wRes.workers || [];
          setFlash("ok", isEn() ? `Removed "${key}"` : `已移除「${key}」`);
          if (typeof onChanged === "function") onChanged("workers");
        } catch (err) {
          setFlash("err", err.message || tr("删除失败", "Delete failed"));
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
          setFlash("ok", tr("T3 配对成功", "T3 pairing succeeded"));
        } catch (err) {
          if (err.payload?.fallback_available || err.payload?.manual_pairing_cmd) {
            state.t3Fallback = err.payload;
          }
          setFlash("err", err.message || tr("T3 配对失败", "T3 pairing failed"));
        }
      });
    });

    container.querySelector("#ln-t3-browser-fallback")?.addEventListener("click", async (e) => {
      if (effectiveReadOnly) return;
      const btn = e.currentTarget;
      try {
        await reqJson("/t3-auth/pair", {
          method: "POST",
          body: {
            worker_key: btn.dataset.key || "",
            base_dir: btn.dataset.base || "",
            mode: "browser",
          },
        });
        state.t3Fallback = null;
        const t3Res = await reqJson("/t3-auth");
        state.t3Items = t3Res.items || [];
        setFlash("ok", tr("T3 浏览器授权完成", "T3 browser auth complete"));
      } catch (err) {
        setFlash("err", err.message || tr("T3 浏览器授权失败", "T3 browser auth failed"));
      }
    });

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
          setFlash("ok", tr("已撤销 T3 授权", "T3 authorization revoked"));
        } catch (err) {
          setFlash("err", err.message || tr("撤销失败", "Revoke failed"));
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
          setFlash("ok", tr("iMessage 设置已保存", "iMessage settings saved"));
        } catch (err) {
          setFlash("err", err.message || tr("保存失败", "Save failed"));
        }
      });
    }

    container.querySelector("#ln-imessage-test")?.addEventListener("click", async () => {
      if (effectiveReadOnly || !imForm) return;
      const fd = new FormData(imForm);
      const firstTarget = String(fd.get("targets") || "").split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean)[0] || "";
      try {
        const res = await reqJson("/imessage/test", {
          method: "POST",
          body: { target: firstTarget },
        });
        if (res.ok) setFlash("ok", isEn() ? `Test ping sent to ${res.target}` : `测试门铃已发送至 ${res.target}`);
        else setFlash("err", res.error || tr("测试发送失败", "Test failed"));
      } catch (err) {
        setFlash("err", err.message || tr("测试发送失败", "Test failed"));
      }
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
