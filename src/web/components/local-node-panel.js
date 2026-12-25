// 共享本机节点管理面板（零构建原生 ESM，Issue #205 PR 2）。
// 同时供 Hub 控制台 /#local-node 抽屉与独立 ah ui 使用，严格克制在本机独占 4 项。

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
    presets: [],
    t3Items: [],
    doctor: null,
    logs: null,
    activeTab: "connection",
    busy: false,
    flash: null,
    t3Fallback: null,
  };

  async function reqJson(subPath, { method = "GET", body = null } = {}) {
    const headers = { Accept: "application/json" };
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
      const err = new Error(json.message || json.error || `HTTP ${resp.status}`);
      err.status = resp.status;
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
      state.presets = workersRes.presets || [];
      state.t3Items = t3Res.items || [];
    } catch (err) {
      if (err.status === 403 && err.payload?.error) {
        effectiveReadOnly = true;
      }
      state.flash = { kind: "err", text: err.message || "加载本机节点状态失败" };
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
    const lockText = lock.status === "running"
      ? `运行中 (PID ${esc(lock.pid)})`
      : lock.status === "stale"
        ? "已停止（残留锁）"
        : "未运行";
    const svcDetail = svc.label || svc.unit || "";
    const svcText = svc.installed
      ? (svc.kind ? `${esc(svc.kind)}${svcDetail ? ` (${esc(svcDetail)})` : ""}` : esc(svcDetail || "已安装"))
      : "未安装";
    return `
      <div class="ln-card">
        <h4>节点连接与重连</h4>
        <div class="ln-meta-grid">
          <div><span class="ln-label">节点模式</span><strong>${esc(c.mode || mode)}</strong></div>
          <div><span class="ln-label">凭据状态</span><strong>${c.has_token ? "已配置（0600 app.env）" : "未配置"}</strong></div>
          <div><span class="ln-label">Daemon 锁</span><strong>${lockText}</strong></div>
          <div><span class="ln-label">自启动服务</span><strong>${svcText}</strong></div>
        </div>
        <form id="ln-conn-form" class="ln-form">
          <label>Hub 地址（支持粘贴 <code>http://&lt;token&gt;@host:port</code>）
            <input name="hub_url" type="text" value="${esc(c.hub_url || "")}" placeholder="http://127.0.0.1:8787" ${dis}>
          </label>
          <label>设备 / 机主 Token（留空保持不变，绝不回显）
            <input name="token" type="password" value="" autocomplete="off" placeholder="••••••••" ${dis}>
          </label>
          <div class="ln-row">
            <label>Device ID
              <input name="device_id" type="text" value="${esc(c.device_id || "")}" ${dis}>
            </label>
            <label>最大并发 (1~32)
              <input name="max_concurrent" type="number" min="1" max="32" value="${esc(c.max_concurrent || 4)}" ${dis}>
            </label>
          </div>
          <div class="ln-actions">
            <button type="submit" class="btn primary" ${dis}>保存连接配置</button>
            <button type="button" id="ln-conn-test" class="btn" ${dis}>测试连通性</button>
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
          <h4>离线 Doctor 体检</h4>
          <button type="button" id="ln-run-doctor" class="btn primary" ${dis}>运行本机 Doctor</button>
        </div>
        ${checks.length ? `
          <ul class="ln-check-list">
            ${checks.map((ck) => {
              const level = String(ck.level || ck.status || "INFO");
              const category = String(ck.category || ck.name || ck.id || "");
              return `
              <li class="ln-check ln-check-${esc(level.toLowerCase())}">
                <strong>[${esc(level)}] ${esc(category)}</strong>
                <span>${esc(ck.message || ck.detail || "")}</span>
              </li>
            `;
            }).join("")}
          </ul>
        ` : `<p class="ln-muted">点击上方按钮在离线或断网状态下执行本机环境体检。</p>`}
      </div>
      <div class="ln-card">
        <div class="ln-head-row">
          <h4>本机脱敏日志（daemon.log）</h4>
          <button type="button" id="ln-load-logs" class="btn" ${dis}>刷新最近 200 行</button>
        </div>
        <pre class="ln-log-box">${esc(state.logs ? (state.logs.exists ? (state.logs.text || "(日志为空)") : "未找到 daemon.log") : "点击「刷新最近 200 行」加载脱敏日志。")}</pre>
      </div>
    `;
  }

  function renderWorkersTab() {
    const dis = effectiveReadOnly ? "disabled" : "";
    return `
      <div class="ln-card">
        <div class="ln-head-row">
          <h4>本机 Workers（workers.json）</h4>
          <button type="button" id="ln-scan-workers" class="btn" ${dis}>一键扫描本机 CLI</button>
        </div>
        ${state.workers.length ? `
          <div class="ln-worker-list">
            ${state.workers.map((w) => {
              const showTranscriptToggle = typeof w.save_transcript_excerpts === "boolean";
              const saveTranscriptOn = w.save_transcript_excerpts === true;
              return `
              <div class="ln-worker-item">
                <div>
                  <strong>${esc(w.key)}</strong>
                  <span class="ln-badge">${esc(w.kind)}</span>
                  ${w.preset ? `<span class="ln-badge">${esc(w.preset)}</span>` : ""}
                  <div class="ln-code">${esc(w.command)}</div>
                  ${showTranscriptToggle ? `
                    <label class="ln-checkbox" style="margin-top:6px;align-items:flex-start">
                      <input type="checkbox" class="ln-toggle-transcript" data-key="${esc(w.key)}" ${saveTranscriptOn ? "checked" : ""} ${dis}>
                      <span>
                        <strong>保存执行过程摘要</strong>（默认开启）<br>
                        <span class="ln-muted">保存执行过程摘要（默认开启）：仅保存 T3 公开阶段进展与结构化里程碑（不含思考过程、工具原文或子任务正文），脱敏上传至 Hub 后对有该任务读权限的角色（含 Leader）可见；可随时关闭。</span>
                      </span>
                    </label>
                  ` : ""}
                </div>
                <button type="button" class="btn danger ln-del-worker" data-key="${esc(w.key)}" ${dis}>删除</button>
              </div>
            `;
            }).join("")}
          </div>
        ` : `<p class="ln-muted">当前本机尚未配置 Worker，可点击「一键扫描本机 CLI」或下方新增。</p>`}
      </div>
      <div class="ln-card">
        <h4>新增 / 更新本机 Worker</h4>
        <form id="ln-worker-form" class="ln-form">
          <div class="ln-row">
            <label>Key
              <input name="key" type="text" required placeholder="例如 claude 或 my-script" ${dis}>
            </label>
            <label>类型
              <select name="kind" ${dis}>
                <option value="agent">agent</option>
                <option value="script">script</option>
              </select>
            </label>
          </div>
          <label>启动命令（禁止 Shell 管道与重定向）
            <input name="command" type="text" required placeholder="例如 claude 或 node scripts/job.mjs" ${dis}>
          </label>
          <div class="ln-row">
            <label>Preset（可选）
              <input name="preset" type="text" placeholder="claude / codex / t3 / ..." ${dis}>
            </label>
            <label>审批策略
              <select name="approval_policy" ${dis}>
                <option value="">默认</option>
                <option value="never">never（直接执行）</option>
                <option value="risk">risk（仅 agent）</option>
                <option value="always">always（每次确认）</option>
              </select>
            </label>
          </div>
          <label>描述（可选）
            <input name="description" type="text" placeholder="简述该 Worker 用途" ${dis}>
          </label>
          <label class="ln-checkbox">
            <input name="dry_test" type="checkbox" ${dis}>
            保存前试跑校验（script 类型适用，失败不落盘）
          </label>
          <div class="ln-actions">
            <button type="submit" class="btn primary" ${dis}>保存 Worker</button>
          </div>
        </form>
      </div>
    `;
  }

  function renderAuthTab() {
    const dis = effectiveReadOnly ? "disabled" : "";
    const isDarwin = (state.session?.platform || state.connection?.platform) === "darwin";
    const im = state.connection?.imessage || { supported: isDarwin, enabled: false, targets: [] };
    return `
      <div class="ln-card">
        <h4>T3 Code 本机原生 MCP 配对</h4>
        ${state.t3Items.map((it) => `
          <div class="ln-worker-item">
            <div>
              <strong>${esc(it.name || it.worker_key)}</strong>
              <span class="ln-badge">${it.ready ? "已授权" : esc(it.reason || "未授权")}</span>
              <div class="ln-muted">目录：<code>${esc(it.base_dir)}</code> · 服务：${it.server_online ? "在线" : "离线"}</div>
            </div>
            <div class="ln-actions">
              <button type="button" class="btn primary ln-t3-pair" data-key="${esc(it.worker_key)}" data-base="${esc(it.base_dir)}" data-mode="headless" ${dis}>无头配对</button>
              <button type="button" class="btn ln-t3-revoke" data-key="${esc(it.worker_key)}" data-base="${esc(it.base_dir)}" ${dis}>撤销</button>
            </div>
          </div>
        `).join("")}
        ${state.t3Fallback ? `
          <div class="ln-callout warn">
            <div><strong>无头配对未完成：</strong>${esc(state.t3Fallback.reason)}</div>
            <div>手动命令：<code>${esc(state.t3Fallback.manual_pairing_cmd)}</code></div>
            ${state.t3Fallback.manual_t3_cli_cmd ? `<div>配对码命令：<code>${esc(state.t3Fallback.manual_t3_cli_cmd)}</code></div>` : ""}
            ${state.t3Fallback.fallback_available ? `
              <button type="button" id="ln-t3-browser-fallback" class="btn" data-key="${esc(state.t3Fallback.worker_key || "")}" data-base="${esc(state.t3Fallback.base_dir)}" ${dis}>使用本机浏览器授权回退</button>
            ` : ""}
          </div>
        ` : ""}
      </div>
      ${isDarwin ? `
        <div class="ln-card">
          <h4>macOS iMessage 本机提醒引导</h4>
          <form id="ln-imessage-form" class="ln-form">
            <label class="ln-checkbox">
              <input name="enabled" type="checkbox" ${im.enabled ? "checked" : ""} ${dis}>
              开启本机 iMessage 唤醒提醒（AH_IMESSAGE_WAKE=1）
            </label>
            <label>允许接收的联系人白名单（手机号或 Apple ID，逗号分隔）
              <input name="targets" type="text" value="${esc((im.targets || []).join(", "))}" placeholder="+8613800138000, you@icloud.com" ${dis}>
            </label>
            <div class="ln-actions">
              <button type="submit" class="btn primary" ${dis}>保存 iMessage 设置</button>
              <button type="button" id="ln-imessage-test" class="btn" ${dis}>测试发送门铃</button>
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
            <strong>只读提示：</strong>当前不是通过本机回环地址访问，已禁用本机高权写操作。请在该主机终端执行 <code>ah ui</code> 打开本机管理面。
          </div>
        ` : ""}
        ${state.flash ? `<div class="ln-callout ${esc(state.flash.kind)}">${esc(state.flash.text)}</div>` : ""}
        <div class="ln-tabs">
          <button type="button" class="ln-tab ${tab === "connection" ? "active" : ""}" data-tab="connection">① 连接与重连</button>
          <button type="button" class="ln-tab ${tab === "doctor" ? "active" : ""}" data-tab="doctor">② 离线体检与日志</button>
          <button type="button" class="ln-tab ${tab === "workers" ? "active" : ""}" data-tab="workers">③ 本机 Workers</button>
          <button type="button" class="ln-tab ${tab === "auth" ? "active" : ""}" data-tab="auth">④ T3 / Mac 授权</button>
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
          setFlash("ok", "连接配置已保存，请重启本机节点服务使变更生效。");
          if (typeof onChanged === "function") onChanged("connection");
        } catch (err) {
          setFlash("err", err.message || "保存失败");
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
            setFlash("ok", `Hub 连通正常（${res.latency_ms}ms，HTTP ${res.status}）`);
          } else {
            setFlash("err", res.error || "Hub 连通性测试失败");
          }
        } catch (err) {
          setFlash("err", err.message || "测试失败");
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
          setFlash("ok", "离线体检完成");
        } catch (err) {
          setFlash("err", err.message || "Doctor 执行失败");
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
          setFlash("err", err.message || "读取日志失败");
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
          setFlash("ok", `扫描完成：新增 ${(res.added || []).length} 个，更新 ${(res.updated || []).length} 个，修复 ${(res.repaired || []).length} 个`);
          if (typeof onChanged === "function") onChanged("workers");
        } catch (err) {
          setFlash("err", err.message || "扫描失败");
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
          setFlash("ok", `Worker "${key}" 已保存`);
          if (typeof onChanged === "function") onChanged("workers");
        } catch (err) {
          setFlash("err", err.message || "保存 Worker 失败");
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
              ? `已为 Worker "${key}" 开启执行过程摘要上传（仅保存助手公开的阶段性回复，重启本机节点或等待配置同步后生效）`
              : `已为 Worker "${key}" 关闭执行过程摘要上传，不再新增历史文字上传（不删除已有记录）`
          );
          if (typeof onChanged === "function") onChanged("workers");
        } catch (err) {
          chk.checked = !nextVal;
          setFlash("err", err.message || "更新过程摘要设置失败");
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
              ? `已移除 Worker "${key}"（未删除脚本文件：${refs.join(", ")}）`
              : `已移除 Worker "${key}"`
          );
          if (typeof onChanged === "function") onChanged("workers");
        } catch (err) {
          setFlash("err", err.message || "删除 Worker 失败");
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
          setFlash("ok", "T3 本机配对成功");
        } catch (err) {
          if (err.payload?.fallback_available || err.payload?.manual_pairing_cmd) {
            state.t3Fallback = err.payload;
          }
          setFlash("err", err.message || "T3 配对失败");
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
          setFlash("ok", "T3 浏览器授权完成");
        } catch (err) {
          setFlash("err", err.message || "T3 浏览器授权失败");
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
          setFlash("ok", "已撤销本机 T3 授权凭据");
        } catch (err) {
          setFlash("err", err.message || "撤销失败");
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
          setFlash("ok", "iMessage 本机提醒配置已保存");
        } catch (err) {
          setFlash("err", err.message || "保存 iMessage 配置失败");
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
            setFlash("ok", `测试门铃已发送至 ${res.target}`);
          } else {
            setFlash("err", res.error || "iMessage 测试发送失败");
          }
        } catch (err) {
          setFlash("err", err.message || "测试发送失败");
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
