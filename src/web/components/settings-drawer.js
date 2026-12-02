import { api } from "../api.js";
import { setState, store } from "../state.js";
import { bindBackdropClose, copyText, escapeHtml, formatRelativeTime, showToast } from "../utils.js";

let loadedSettings = null;
let loadingSettings = false;
let loadedControllers = null;
let latestIssued = null;

export function resetSettingsCache() {
  loadedSettings = null;
  loadedControllers = null;
  latestIssued = null;
}


function defaultMcpUrl(state) {
  const base = String(loadedControllers?.mcp_url || loadedSettings?.hub_url || state?.hub_url || "").replace(/\/+$/, "");
  if (!base) return "";
  return base.endsWith("/api/v1/mcp") ? base : `${base}/api/v1/mcp`;
}

function renderMcpOutletSection(state) {
  const mcpUrl = defaultMcpUrl(state);
  const creds = loadedControllers?.credentials || [];
  const sessions = loadedControllers?.sessions || [];
  const issued = latestIssued;
  const issuedCfg = issued?.mcp_onboarding || {};
  const authHint = state?.auth_required
    ? "支持登录授权的客户端（如 Grok、Cursor、Claude）直接粘贴上面这个地址并点「连接 / Authenticate」，在弹出的中台页面选好身份即可，无需手填密码。不支持自动登录的客户端再从下方手动签发凭证。"
    : "当前未设置登录口令，外部客户端可直接粘贴上方地址连接；如需对外网开放并开启网页授权登录，请先设置机主口令。";
  return `
        <section class="card" style="background:var(--bg);margin-bottom:16px">
          <h3 class="section-title" style="font-size:14px;margin-bottom:6px">允许外部助手指挥中台</h3>
          <p class="muted" style="margin:0 0 12px;font-size:12px">把下面的地址交给 Claude Code、Cursor 等助手后，它们可以帮你向中台派任务。它们不是中台里的员工，连上会显示在「当前控制端」，关掉窗口就会消失，不会被当成离线助手。请为每个地方签发一张独立凭证，不要共用，也不要用机主口令接入（多个客户端共用机主口令会抢同一条已读水位）。</p>
          <div class="field">
            <span>接入地址</span>
            <div class="code-box" style="max-height:70px">${escapeHtml(mcpUrl || "（打开设置后自动显示）")}</div>
          </div>
          <div class="row-between" style="margin:8px 0 6px">
            <button type="button" class="btn btn-secondary btn-sm" id="btn-copy-mcp-url">复制地址</button>
            <span class="muted" style="font-size:12px">令牌不要写进网址；旧客户端如需 <span class="mono">?token=</span>，签发后再单独复制备用地址。</span>
          </div>
          <p class="muted" style="margin:0 0 12px;font-size:12px">${escapeHtml(authHint)}</p>
          <form id="controller-issue-form" class="stack-md" style="margin-bottom:12px">
            <label class="field">
              <span>给这个助手起个名字</span>
              <input type="text" name="name" maxlength="80" placeholder="例如：书房的 Claude Code" />
            </label>
            <button type="submit" class="btn btn-primary btn-sm">为这个助手签发凭证</button>
          </form>
          ${
            issued
              ? `<div class="card stack-sm" style="padding:10px;background:var(--bg);margin-bottom:12px">
                  <div class="pill pill-warning">新凭证（只显示这一次）：<span class="mono">${escapeHtml(issued.token || "")}</span></div>
                  <p class="muted" style="margin:0;font-size:12px">一个地方一张凭证。下面三种接法可直接复制；本机 <span class="mono">ah mcp</span> 必须带上该控制端 Token，不要无参数裸跑（会读到机主口令并共用水位）。</p>
                  <div class="row-between"><span style="font-weight:600;font-size:12px">Claude Code</span><button type="button" class="btn btn-sm btn-secondary" data-copy-issued="claude">复制命令</button></div>
                  <div class="code-box" style="max-height:90px">${escapeHtml(issuedCfg.cli_commands?.claude || "")}</div>
                  <div class="row-between"><span style="font-weight:600;font-size:12px">Streamable HTTP</span><button type="button" class="btn btn-sm btn-secondary" data-copy-issued="http">复制配置</button></div>
                  <div class="code-box" style="max-height:120px">${escapeHtml(issuedCfg.http_json || "")}</div>
                  <div class="row-between"><span style="font-weight:600;font-size:12px">本机 ah mcp</span><button type="button" class="btn btn-sm btn-secondary" data-copy-issued="stdio">复制命令</button></div>
                  <div class="code-box" style="max-height:70px">${escapeHtml(issuedCfg.cli_commands?.ah_mcp || "")}</div>
                  <p class="muted" style="margin:0;font-size:12px">不支持自定义请求头的旧客户端可用备用地址（令牌会出现在网址里，更容易进入日志）：</p>
                  <div class="code-box" style="max-height:70px">${escapeHtml(issuedCfg.mcp_url_with_token || "")}</div>
                </div>`
              : ""
          }
          <h4 style="margin:0 0 6px;font-size:13px">当前控制端</h4>
          ${
            sessions.length
              ? `<ul class="stack-sm" style="list-style:none;padding:0;margin:0 0 12px">${sessions.map((sess) => {
                  const clientInfoText = sess.client_label ? ` · ${sess.client_label}` : "";
                  const transportText = sess.transport === "stdio" ? "本机 ah mcp" : "HTTP";
                  return `
                  <li class="row-between" style="gap:8px">
                    <span>${escapeHtml(sess.name || sess.controller_id)}${escapeHtml(clientInfoText)} (${escapeHtml(transportText)}) · ${escapeHtml(sess.status || "刚刚在用")}</span>
                    <span class="muted" style="font-size:12px">${escapeHtml(formatRelativeTime(sess.last_active_at))}</span>
                  </li>`;
                }).join("")}</ul>`
              : `<p class="muted" style="margin:0 0 12px;font-size:12px">现在没有已连接的控制端。连上后会出现在这里，断开或超过 3 分钟没有请求就会消失，不会显示成「离线助手」。</p>`
          }
          ${
            (loadedControllers?.convertible_leaders || []).length
              ? `<div class="card stack-sm" style="padding:10px;background:var(--surface);margin-bottom:12px;border-style:dashed">
                  <div style="font-weight:600;font-size:12px">发现可迁移的旧总管账号</div>
                  <p class="muted" style="margin:0;font-size:12px">以下总管（Leader）原本建在助手列表里，关掉窗口后会显示成离线助手。转为控制出口凭证后，会保留原有任务历史与已读水位，并从离线助手告警中移除。</p>
                  <ul class="stack-sm" style="list-style:none;padding:0;margin:0">${loadedControllers.convertible_leaders.map((ag) => `
                    <li class="row-between" style="gap:8px;padding-top:4px">
                      <span class="truncate">${escapeHtml(ag.name || ag.id)} <span class="muted mono" style="font-size:11px">(${escapeHtml(ag.id)})</span></span>
                      <button type="button" class="btn btn-secondary btn-sm" data-convert-leader="${escapeHtml(ag.id)}" data-convert-leader-name="${escapeHtml(ag.name || ag.id)}">转为控制出口凭证</button>
                    </li>`).join("")}</ul>
                </div>`
              : ""
          }
          <h4 style="margin:0 0 6px;font-size:13px">已签发凭证</h4>
          ${
            creds.length
              ? `<ul class="stack-sm" style="list-style:none;padding:0;margin:0 0 12px">${creds.map((cred) => {
                  const canRotate = cred.has_token !== undefined ? Boolean(cred.has_token) : !cred.via_oauth;
                  const prefixText = cred.token_prefix || (cred.via_oauth ? "网页授权连接" : "");
                  return `
                  <li class="stack-sm" style="padding:8px 0;border-bottom:1px solid var(--border)">
                    <div class="row-between">
                      <span>${escapeHtml(cred.name)}${cred.via_oauth ? ` <span class="pill pill-primary">OAuth</span>` : ""}${cred.revoked ? ` <span class="pill">已撤销</span>` : ""}</span>
                      <span class="muted ${cred.token_prefix ? "mono" : ""}" style="font-size:12px">${escapeHtml(prefixText)}</span>
                    </div>
                    <div class="muted" style="font-size:12px">签发于 ${escapeHtml(formatRelativeTime(cred.created_at))}</div>
                    ${
                      cred.revoked
                        ? ""
                        : `<div class="row-between" style="justify-content:flex-end;gap:8px">
                            ${canRotate ? `<button type="button" class="btn btn-secondary btn-sm" data-rotate-controller="${escapeHtml(cred.id)}">轮换 Token</button>` : ""}
                            <button type="button" class="btn btn-ghost btn-sm" data-revoke-controller="${escapeHtml(cred.id)}">撤销</button>
                          </div>`
                    }
                  </li>`;
                }).join("")}</ul>`
              : `<p class="muted" style="margin:0 0 12px;font-size:12px">还没有控制端凭证。签发后即可接入，不必先创建一个总管。</p>`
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
      api.getSettings().catch(() => ({ hub_url: s.hub_url, public_key: s.public_key, notifier: {} })),
      api.listControllers().catch(() => ({ credentials: [], sessions: [], mcp_url: "", convertible_leaders: [] })),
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
          <h3 class="section-title" style="font-size:14px;margin-bottom:6px">手机 / 飞书实时提醒</h3>
          <p class="muted" style="margin:0 0 12px;font-size:12px">当有协作步骤等你确认、Agent 提问或出错时，实时把直达链接推送到手机或飞书。</p>

          <form id="settings-notifier-form" class="stack-md">
            <label class="field">
              <span>外部访问网址（通知里的直达链接用）</span>
              <input type="url" name="public_url" value="${escapeHtml(loadedSettings?.hub_url || s.hub_url || "")}" placeholder="https://hub.example.com" />
            </label>
            <label class="field">
              <span>触发条件</span>
              <select name="notify_on">
                <option value="action" ${n.notify_on !== "all" ? "selected" : ""}>仅在需要介入或失败时提醒（推荐）</option>
                <option value="all" ${n.notify_on === "all" ? "selected" : ""}>任务完成时也发送提醒</option>
              </select>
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
          </form>
        </section>

        <section class="card" style="background:var(--bg);margin-bottom:16px">
          <h3 class="section-title" style="font-size:14px;margin-bottom:6px">快捷确认方式</h3>
          <p class="muted" style="margin:0 0 12px;font-size:12px">除了在本控制台点确认外，还可以直接在推送链接或飞书卡片里确认放行。</p>
          <div class="chip-row" style="margin-bottom:12px">
            <span class="pill ${ap.links_enabled ? "pill-success" : ""}">一次性确认链接 · ${ap.links_enabled ? "已开启" : "未开启"}</span>
            <span class="pill ${feishuOn ? "pill-success" : ""}">飞书应用 · ${escapeHtml(feishuStateText)}</span>
          </div>
          <form id="settings-approval-form" class="stack-md">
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
          </form>
        </section>

        <details class="adv-details card" style="background:var(--bg)">
          <summary style="font-weight:600">高级安全信息（接入地址与防篡改公钥）</summary>
          <div class="stack-sm" style="margin-top:10px">
            <div class="muted" style="font-size:12px">中台地址：<span class="mono">${escapeHtml(s.hub_url || "-")}</span></div>
            <div class="muted" style="font-size:12px">登录口令保护：${s.auth_required ? "已开启 ✓" : "未设置（仅本机开放模式）"}</div>
            <div class="field" style="margin-top:6px">
              <span>防篡改验签公钥（只读，分发给电脑端校验）</span>
              <div class="code-box" style="max-height:110px">${escapeHtml(s.public_key || "")}</div>
            </div>
            <button type="button" class="btn btn-secondary btn-sm" id="btn-copy-pubkey" style="align-self:flex-start">复制公钥</button>
          </div>
        </details>
      </aside>
    </div>
  `;

  bindBackdropClose(root.querySelector("[data-settings-backdrop]"), () => {
    setState({ showSettingsDrawer: false });
  });
  root.querySelector("#settings-drawer-close")?.addEventListener("click", () => {
    setState({ showSettingsDrawer: false });
  });

  root.querySelector("#btn-copy-pubkey")?.addEventListener("click", () => {
    copyText(s.public_key || "", "已复制 Hub 审批公钥");
  });

  root.querySelector("#btn-test-notifier")?.addEventListener("click", async () => {
    try {
      const r = await api.testNotifier();
      if (r.result?.total === 0) showToast("尚未配置任何通知渠道", true);
      else showToast(`测试消息已发送（成功 ${r.result?.sent || 0}/${r.result?.total || 0}）`);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  root.querySelector("#settings-approval-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api.saveSettings({
        approval_links: fd.get("approval_links") === "on",
        approval_link_ttl_min: String(fd.get("approval_link_ttl_min") || "30"),
        approval_timeout_min: String(fd.get("approval_timeout_min") ?? "1440"),
        feishu_app_id: String(fd.get("feishu_app_id") || "").trim(),
        feishu_app_secret: String(fd.get("feishu_app_secret") || "").trim(),
        feishu_approvers: String(fd.get("feishu_approvers") || "").trim(),
        feishu_chat_id: String(fd.get("feishu_chat_id") || "").trim(),
      });
      loadedSettings = await api.getSettings();
      showToast("审批设置已保存到 app.env");
      renderSettingsDrawer(root);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  root.querySelector("#settings-notifier-form")?.addEventListener("submit", async (e) => {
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
      });
      loadedSettings = await api.getSettings();
      showToast("通知配置已保存到 app.env");
      renderSettingsDrawer(root);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  const refreshControllers = async () => {
    loadedControllers = await api.listControllers();
    renderSettingsDrawer(root, refreshFn);
  };

  root.querySelector("#btn-copy-mcp-url")?.addEventListener("click", () => {
    copyText(defaultMcpUrl(s), "已复制接入地址");
  });
  root.querySelector("#controller-issue-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      const res = await api.createController({ name: String(fd.get("name") || "").trim() });
      latestIssued = res;
      showToast("已签发控制端凭证，请立即复制，只显示这一次");
      await refreshControllers();
    } catch (err) {
      showToast(err.message, true);
    }
  });
  root.querySelectorAll("[data-copy-issued]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const kind = btn.getAttribute("data-copy-issued");
      const cfg = latestIssued?.mcp_onboarding || {};
      const textMap = {
        claude: cfg.cli_commands?.claude || "",
        http: cfg.http_json || "",
        stdio: cfg.cli_commands?.ah_mcp || "",
      };
      copyText(textMap[kind] || "", "已复制接入配置");
    });
  });
  root.querySelectorAll("[data-rotate-controller]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-rotate-controller");
      try {
        const res = await api.rotateController(id);
        latestIssued = res;
        showToast("已轮换 Token，请立即复制新的凭证");
        await refreshControllers();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });
  root.querySelectorAll("[data-revoke-controller]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-revoke-controller");
      try {
        await api.revokeController(id);
        if (latestIssued?.controller?.id === id) latestIssued = null;
        showToast("已撤销该控制端凭证");
        await refreshControllers();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });
  root.querySelectorAll("[data-convert-leader]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-convert-leader");
      const name = btn.getAttribute("data-convert-leader-name") || id;
      if (!confirm(`确认将总管「${name} (${id})」转为控制出口凭证吗？原旧助手 Token 将停止使用，历史任务与已读水位会完整保留。`)) {
        return;
      }
      try {
        const res = await api.convertLeaderToController(id);
        latestIssued = res;
        showToast("已转为控制出口凭证，请立即复制新的 ah_ctl_ 凭证");
        if (typeof refreshFn === "function") await refreshFn();
        await refreshControllers();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });
}
