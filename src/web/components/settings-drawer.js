import { api } from "../api.js";
import { setState, store } from "../state.js";
import { bindBackdropClose, copyText, escapeHtml, formatRelativeTime, showToast } from "../utils.js";

let loadedSettings = null;
let loadingSettings = false;
let loadedControllers = null;

export function resetSettingsCache() {
  loadedSettings = null;
  loadedControllers = null;
}

function defaultMcpUrl(state) {
  const base = String(loadedControllers?.mcp_url || loadedSettings?.hub_url || state?.hub_url || "").replace(/\/+$/, "");
  if (!base) return "";
  return base.endsWith("/api/v1/mcp") ? base : `${base}/api/v1/mcp`;
}

// 合并有效凭证与活跃会话为统一的「已授权的客户端」视图，避免工程术语与分栏割裂。
function buildAuthorizedClients(creds = [], sessions = []) {
  const revokedIds = new Set();
  const validCreds = [];
  for (const cred of creds) {
    if (!cred || !cred.id) continue;
    if (cred.revoked) {
      revokedIds.add(cred.id);
      continue;
    }
    validCreds.push(cred);
  }

  const sessionByCtl = new Map();
  for (const sess of sessions) {
    if (!sess || !sess.controller_id) continue;
    const prev = sessionByCtl.get(sess.controller_id);
    if (!prev || Number(sess.last_active_at || 0) > Number(prev.last_active_at || 0)) {
      sessionByCtl.set(sess.controller_id, sess);
    }
  }

  const validCredIds = new Set();
  const items = [];
  for (const cred of validCreds) {
    validCredIds.add(cred.id);
    const session = sessionByCtl.get(cred.id) || null;
    items.push({
      id: cred.id,
      name: cred.name || session?.name || cred.id,
      cred,
      session,
      isEphemeral: false,
    });
  }

  for (const [ctlId, sess] of sessionByCtl.entries()) {
    // 已撤销凭证不再以游离会话兜底展示，避免撤销后仍出现在列表中。
    if (validCredIds.has(ctlId) || revokedIds.has(ctlId)) continue;
    items.push({
      id: ctlId,
      name: sess.name || ctlId,
      cred: null,
      session: sess,
      isEphemeral: true,
    });
  }

  items.sort((a, b) => {
    const aOnline = Boolean(a.session);
    const bOnline = Boolean(b.session);
    if (aOnline !== bOnline) return aOnline ? -1 : 1;
    if (aOnline && bOnline) {
      return Number(b.session.last_active_at || 0) - Number(a.session.last_active_at || 0);
    }
    return Number(b.cred?.created_at || 0) - Number(a.cred?.created_at || 0);
  });

  return items;
}

function renderClientRow(item) {
  const { cred, session: sess, isEphemeral } = item;
  const badges = [
    sess ? `<span class="pill pill-success">使用中</span>` : "",
  ]
    .filter(Boolean)
    .join("");

  let metaText = "";
  if (sess) {
    const via = sess.client_label || "HTTP";
    metaText = `${via} · ${formatRelativeTime(sess.last_active_at)}活跃`;
  } else {
    metaText = `授权于 ${formatRelativeTime(cred?.created_at)}`;
  }

  // MCP HTTP 按需请求无后台心跳，列表中的有效授权统一亮绿灯表示随时可用，实时调用由「使用中」徽标区分。
  return `
    <li class="mcp-ctl-row">
      <div class="row" style="min-width:0;flex:1;gap:10px">
        <span class="dot dot-online"></span>
        <div class="mcp-ctl-main">
          <div class="mcp-ctl-name"><span class="truncate">${escapeHtml(item.name)}</span>${badges}</div>
          <div class="mcp-ctl-meta">${escapeHtml(metaText)}</div>
        </div>
      </div>
      ${
        isEphemeral
          ? ""
          : `<button type="button" class="btn btn-ghost btn-sm" data-revoke-controller="${escapeHtml(item.id)}" data-revoke-name="${escapeHtml(item.name)}" style="flex-shrink:0">撤销</button>`
      }
    </li>`;
}

function renderMcpOutletSection(state) {
  const mcpUrl = defaultMcpUrl(state);
  const items = buildAuthorizedClients(
    loadedControllers?.credentials || [],
    loadedControllers?.sessions || []
  );
  const activeCount = items.filter((item) => Boolean(item.session)).length;
  const leadText =
    "把下方地址粘贴到 Claude、Cursor、Antigravity 等客户端的 MCP 设置中，点击连接并在浏览器确认授权即可指挥中台。";

  return `
        <section class="card" style="background:var(--bg);margin-bottom:16px">
          <div class="row-between" style="margin-bottom:6px">
            <h3 class="section-title" style="font-size:14px;margin:0">MCP 接入</h3>
            <span class="pill pill-primary">OAuth 授权</span>
          </div>
          <p class="muted" style="margin:0 0 10px;font-size:12px">${escapeHtml(leadText)}</p>
          <div class="mcp-url-bar">
            <span class="mcp-url-text" title="${escapeHtml(mcpUrl)}">${escapeHtml(mcpUrl || "（打开设置后自动显示）")}</span>
            <button type="button" class="btn btn-primary btn-sm" id="btn-copy-mcp-url">复制地址</button>
          </div>
          <div class="mcp-divider"></div>
          <div class="mcp-list-head">
            <span>已授权的客户端</span>
            ${activeCount > 0 ? `<span class="pill pill-success">${activeCount} 活跃</span>` : ""}
          </div>
          ${
            items.length
              ? `<ul class="mcp-ctl-list">${items.map(renderClientRow).join("")}</ul>`
              : `<div class="mcp-empty-box">还没有已授权的客户端。复制上方地址到 Claude、Cursor 等客户端完成授权后会出现在这里。</div>`
          }
        </section>
  `;
}

export function renderSettingsDrawer(root, refreshFn = null) {
  if (!store.showSettingsDrawer) {
    return;
  }
  const s = store.state;
  if (!s) return;

  if (!loadedSettings && !loadingSettings) {
    loadingSettings = true;
    void Promise.all([
      api.getSettings().catch(() => ({ hub_url: s.hub_url, notifier: {} })),
      api.listControllers().catch(() => ({ credentials: [], sessions: [], mcp_url: "" })),
    ])
      .then(([settingsRes, controllersRes]) => {
        loadedSettings = settingsRes;
        loadedControllers = controllersRes;
      })
      .finally(() => {
        loadingSettings = false;
        if (store.showSettingsDrawer) renderSettingsDrawer(root, refreshFn);
      });
  }

  const n = loadedSettings?.notifier || {};
  const channels = [
    { label: "飞书群机器人", on: Boolean(n.feishu_webhook || s.notifier?.feishu) },
    { label: "Bark", on: Boolean(n.bark_url || s.notifier?.bark) },
    { label: "Telegram", on: Boolean(n.telegram_bot_token_set || s.notifier?.telegram) },
    { label: "Webhook", on: Boolean(n.notify_webhook || s.notifier?.webhook) },
  ];

  const ap = loadedSettings?.approval || {};
  const fa = loadedSettings?.feishu_app || {};
  const FEISHU_STATE_TEXT = {
    connected: "已连接",
    connecting: "连接中",
    reconnecting: "重连中",
    disabled: "未配置",
    idle: "未运行",
    error: "异常",
  };
  const feishuState = fa.status?.configured ? fa.status?.state || "idle" : "disabled";
  const feishuStateText = FEISHU_STATE_TEXT[feishuState] || feishuState;
  const feishuOn = feishuState === "connected";

  root.innerHTML = `
    <div class="drawer-backdrop" data-settings-backdrop>
      <aside class="drawer-panel">
        <div class="row-between" style="margin-bottom:14px">
          <div>
            <h2 style="margin:0;font-size:18px">通知与安全设置</h2>
            <div class="muted" style="font-size:12px">配置告警推送与审批偏好，保存在本机安全配置文件中</div>
          </div>
          <button class="btn btn-ghost btn-sm" id="settings-drawer-close" type="button">关闭</button>
        </div>

        <div class="chip-row" style="margin-bottom:16px">
          ${channels
            .map((c) => `<span class="pill ${c.on ? "pill-success" : ""}">${c.label}${c.on ? " · 已配置" : " · 未配"}</span>`)
            .join("")}
        </div>


        ${renderMcpOutletSection(s)}

        <section class="card" style="background:var(--bg);margin-bottom:16px">
          <div class="row-between" style="gap:10px">
            <div>
              <h3 class="section-title" style="font-size:14px;margin:0 0 4px">本机节点管理（ah ui）</h3>
              <p class="muted" style="margin:0;font-size:12px">配置本机连接、离线 Doctor/日志、本机 Workers 与 T3/iMessage 授权（仅本机回环可写）。</p>
            </div>
            <button type="button" class="btn btn-secondary btn-sm" id="btn-open-local-node" style="flex-shrink:0">打开本机面板</button>
          </div>
        </section>

        <form id="settings-form">
        <section class="card" style="background:var(--bg);margin-bottom:16px">
          <h3 class="section-title" style="font-size:14px;margin-bottom:6px">手机 / 飞书实时提醒</h3>
          <p class="muted" style="margin:0 0 12px;font-size:12px">当有协作步骤等你确认、Agent 提问或出错时，实时把直达链接推送到手机或飞书。</p>

          <div class="stack-md">
            <label class="field">
              <span>外部访问网址（通知里的直达链接用）</span>
              <input type="url" name="public_url" value="${escapeHtml(loadedSettings?.hub_url || s.hub_url || "")}" placeholder="https://hub.example.com" />
            </label>
            <label class="field">
              <span>触发条件</span>
              <select name="notify_on">
                <option value="action" ${n.notify_on !== "all" && !n.notify_muted ? "selected" : ""}>仅在需要介入或失败时提醒（推荐）</option>
                <option value="all" ${n.notify_on === "all" ? "selected" : ""}>任务完成时也发送提醒</option>
                <option value="off" ${n.notify_muted ? "selected" : ""}>全局静音（off，暂不自动推送）</option>
              </select>
              ${
                n.notify_on_invalid
                  ? `<div class="schedule-snippet is-err" style="font-size:11px;margin-top:4px;white-space:normal">⚠ 检测到无法识别的 AH_NOTIFY_ON=${escapeHtml(n.notify_on_raw || "")}（已自动回落为 action，请核对配置或重新保存）。</div>`
                  : n.notify_muted
                    ? `<div class="schedule-snippet is-err" style="font-size:11px;margin-top:4px;white-space:normal">⚠ 当前全局通知已静音（AH_NOTIFY_ON=${escapeHtml(n.notify_on || "off")}${n.notify_on_source === "process_env" ? "，由进程环境变量覆盖" : ""}），所有自动推送均已关闭。</div>`
                    : n.notify_on_source === "process_env"
                      ? `<div class="muted" style="font-size:11px;margin-top:4px">注：当前由进程环境变量 AH_NOTIFY_ON=${escapeHtml(n.notify_on || "action")} 覆盖生效。</div>`
                      : ""
              }
            </label>
            <label class="field">
              <span>飞书群机器人 Webhook</span>
              <input type="url" name="feishu_webhook" value="${escapeHtml(n.feishu_webhook || "")}" placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..." />
            </label>
            <label class="field">
              <span>Bark 推送地址</span>
              <input type="url" name="bark_url" value="${escapeHtml(n.bark_url || "")}" placeholder="https://api.day.app/<key>/" />
            </label>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
              <label class="field">
                <span>Telegram Bot Token</span>
                <input type="password" name="telegram_bot_token" placeholder="${n.telegram_bot_token_set ? "已配置（留空不改）" : "123456:ABC..."}" />
              </label>
              <label class="field">
                <span>Telegram Chat ID</span>
                <input type="text" name="telegram_chat_id" value="${escapeHtml(n.telegram_chat_id || "")}" />
              </label>
            </div>
            <label class="field">
              <span>通用 JSON Webhook</span>
              <input type="url" name="notify_webhook" value="${escapeHtml(n.notify_webhook || "")}" placeholder="https://..." />
            </label>
            <div class="row-between">
              <button type="button" class="btn btn-secondary btn-sm" id="btn-test-notifier">发送测试告警</button>
              <button type="submit" class="btn btn-primary btn-sm">保存设置</button>
            </div>
          </div>
        </section>

        <section class="card" style="background:var(--bg);margin-bottom:16px">
          <h3 class="section-title" style="font-size:14px;margin-bottom:6px">快捷确认方式</h3>
          <p class="muted" style="margin:0 0 12px;font-size:12px">除了在本控制台点确认外，还可以直接在推送链接或飞书卡片里确认放行。</p>
          <div class="chip-row" style="margin-bottom:12px">
            <span class="pill ${ap.links_enabled ? "pill-success" : ""}">一次性确认链接 · ${ap.links_enabled ? "已开启" : "未开启"}</span>
            <span class="pill ${feishuOn ? "pill-success" : ""}">飞书应用 · ${escapeHtml(feishuStateText)}</span>
          </div>
          <div class="stack-md">
            <label class="field" style="flex-direction:row;align-items:center;gap:8px">
              <input type="checkbox" name="approval_links" ${ap.links_enabled ? "checked" : ""} />
              <span>在通知里附带一次性确认链接（打开后需再点一次确认）</span>
            </label>
            <p class="muted" style="margin:0;font-size:12px">拿到链接的人都能确认。飞书群这类多人可见的地方请谨慎开启。</p>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
              <label class="field">
                <span>链接有效期（分钟）</span>
                <input type="number" min="1" max="1440" name="approval_link_ttl_min" value="${escapeHtml(String(ap.link_ttl_min ?? 30))}" />
              </label>
              <label class="field">
                <span>超时未确认自动取消（分钟，0 关闭）</span>
                <input type="number" min="0" max="43200" name="approval_timeout_min" value="${escapeHtml(String(ap.timeout_min ?? 1440))}" />
              </label>
            </div>
            <details class="adv-details" ${fa.status?.last_error || fa.status?.last_send?.error ? "open" : ""}>
              <summary>高级企业集成：飞书自建应用审批（${escapeHtml(feishuStateText)}，无需公网回调）</summary>
              <div class="stack-md" style="margin-top:10px">
                <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
                  <label class="field">
                    <span>App ID</span>
                    <input type="text" name="feishu_app_id" value="${escapeHtml(fa.app_id || "")}" placeholder="cli_xxxxxxxxxxxxxxxx" />
                  </label>
                  <label class="field">
                    <span>App Secret</span>
                    <input type="password" name="feishu_app_secret" placeholder="${fa.app_secret_set ? "已配置（留空不改）" : ""}" />
                  </label>
                </div>
                <label class="field">
                  <span>允许谁确认（邮箱 / 手机号 / 应用 open_id，逗号分隔；只有他们点击有效，并会收到私聊卡片）</span>
                  <input type="text" name="feishu_approvers" value="${escapeHtml(fa.approvers || "")}" placeholder="you@company.com, 13800000000" />
                </label>
                <label class="field">
                  <span>同时发一份到群（chat_id，可选）</span>
                  <input type="text" name="feishu_chat_id" value="${escapeHtml(fa.chat_id || "")}" placeholder="oc_xxx" />
                </label>
                ${fa.status?.last_send?.error ? `<div class="muted" style="font-size:12px;color:var(--danger)">最近一次发卡片失败：${escapeHtml(fa.status.last_send.error)}</div>` : ""}
                ${fa.status?.last_error ? `<div class="muted" style="font-size:12px;color:var(--danger)">最近错误：${escapeHtml(fa.status.last_error)}</div>` : ""}
              </div>
            </details>
            <div class="row-between">
              <span></span>
              <button type="submit" class="btn btn-primary btn-sm">保存确认设置</button>
            </div>
          </div>
        </section>
        </form>
      </aside>
    </div>
  `;

  bindBackdropClose(root.querySelector("[data-settings-backdrop]"), () => {
    setState({ showSettingsDrawer: false });
  });
  root.querySelector("#settings-drawer-close")?.addEventListener("click", () => {
    setState({ showSettingsDrawer: false });
  });
  root.querySelector("#btn-open-local-node")?.addEventListener("click", () => {
    setState({ showSettingsDrawer: false, showLocalNodeDrawer: true });
  });

  root.querySelector("#btn-test-notifier")?.addEventListener("click", async () => {
    try {
      const r = await api.testNotifier();
      if (r.result?.total === 0) showToast("尚未配置任何通知渠道", true);
      else if (r.warning) showToast(`测试已发出 (${r.result?.sent || 0}/${r.result?.total || 0})，但当前全局静音`);
      else showToast(`测试消息已发送（成功 ${r.result?.sent || 0}/${r.result?.total || 0}）`);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // 统一表单提交，防止仅保存某一组设置时丢弃另一组尚未保存的编辑并保持 refreshFn 传入。
  root.querySelector("#settings-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api.saveSettings({
        public_url: String(fd.get("public_url") || "").trim(),
        notify_on: String(fd.get("notify_on") || "action"),
        feishu_webhook: String(fd.get("feishu_webhook") || "").trim(),
        bark_url: String(fd.get("bark_url") || "").trim(),
        telegram_bot_token: String(fd.get("telegram_bot_token") || "").trim(),
        telegram_chat_id: String(fd.get("telegram_chat_id") || "").trim(),
        notify_webhook: String(fd.get("notify_webhook") || "").trim(),
        approval_links: fd.get("approval_links") === "on",
        approval_link_ttl_min: String(fd.get("approval_link_ttl_min") || "30"),
        approval_timeout_min: String(fd.get("approval_timeout_min") ?? "1440"),
        feishu_app_id: String(fd.get("feishu_app_id") || "").trim(),
        feishu_app_secret: String(fd.get("feishu_app_secret") || "").trim(),
        feishu_approvers: String(fd.get("feishu_approvers") || "").trim(),
        feishu_chat_id: String(fd.get("feishu_chat_id") || "").trim(),
      });
      loadedSettings = await api.getSettings();
      if (typeof refreshFn === "function") await refreshFn();
      showToast("设置已保存到 app.env");
      renderSettingsDrawer(root, refreshFn);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  const refreshControllers = async () => {
    loadedControllers = await api.listControllers();
    renderSettingsDrawer(root, refreshFn);
  };

  root.querySelector("#btn-copy-mcp-url")?.addEventListener("click", () => {
    copyText(defaultMcpUrl(s), "已复制 MCP 地址");
  });
  root.querySelectorAll("[data-revoke-controller]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-revoke-controller");
      const name = btn.getAttribute("data-revoke-name") || id;
      if (
        typeof globalThis.confirm === "function" &&
        !globalThis.confirm(`确定撤销「${name}」的 MCP 授权吗？撤销后该客户端将无法继续连接中台。`)
      ) {
        return;
      }
      try {
        await api.revokeController(id);
        showToast("已撤销该客户端授权");
        if (typeof refreshFn === "function") await refreshFn();
        await refreshControllers();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });
}
