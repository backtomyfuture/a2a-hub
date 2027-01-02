import { api } from "../api.js";
import { isEn, setLocale, tr } from "../i18n.js";
import { registerUiModule, setState, store } from "../state.js";
import { bindBackdropClose, copyText, escapeHtml, formatRelativeTime, showToast } from "../utils.js";

let loadedSettings = null;
let loadingSettings = false;
let loadedControllers = null;
let loadedMigrationStatus = null;
let migrationBusy = "";
let migrationRecoveryNotice = null;

export function resetSettingsCache() {
  loadedSettings = null;
  loadedControllers = null;
  loadedMigrationStatus = null;
  migrationBusy = "";
  migrationRecoveryNotice = null;
}

function formatMigrationBlockers(blockers = {}) {
  const en = isEn();
  const labels = en
    ? [
        ["tasks", "tasks"],
        ["schedules", "schedules"],
        ["workflow_runs", "workflows"],
        ["files", "attachments"],
        ["remote_devices", "remote computers"],
        ["standalone_agents", "standalone agents"],
      ]
    : [
        ["tasks", "任务"],
        ["schedules", "定时任务"],
        ["workflow_runs", "协作流"],
        ["files", "附件"],
        ["remote_devices", "远端电脑"],
        ["standalone_agents", "独立助手"],
      ];
  return labels
    .map(([key, label]) => {
      const cnt = Number(blockers?.[key] || 0);
      return cnt > 0 ? (en ? `${cnt} ${label}` : `${cnt} 个${label}`) : "";
    })
    .filter(Boolean)
    .join(en ? ", " : "、");
}

function renderDataMigrationSection() {
  const en = isEn();
  const status = loadedMigrationStatus;
  const canImport = Boolean(status?.can_import);
  const busyNow = Boolean(migrationBusy || status?.busy);
  const blockerText = status && !canImport ? formatMigrationBlockers(status.blockers) : "";
  const notice = migrationRecoveryNotice;
  const counts = notice?.counts || null;
  const summary = notice?.manifest_summary || null;

  return `
        <section class="card" style="background:var(--bg);margin-bottom:16px" data-migration-settings-card>
          <div class="row-between" style="margin-bottom:6px;gap:8px">
            <h3 class="section-title" style="font-size:14px;margin:0">${tr("数据迁移", "Data Migration")}</h3>
            <span class="pill">${tr("仅业务数据", "Business data only")}</span>
          </div>
          <p class="muted" style="margin:0 0 12px;font-size:12px">${tr(
            "仅迁移业务数据（任务、消息、协作流、定时配置和有效附件），不含任何凭据或密钥，因此用于迁移而非完整备份。",
            "Transfers business data only (tasks, messages, workflows, schedules, and valid attachments). Credentials and secrets are excluded — use for migration, not full backups."
          )}</p>
          ${
            notice
              ? `<div class="card" data-migration-recovery-banner style="padding:10px 12px;margin-bottom:12px;border-color:var(--ok, #16a34a);font-size:12px">
                  <div style="font-weight:600;margin-bottom:4px">${tr("迁移导入完成，运行时已热重载", "Migration imported and runtime reloaded")}</div>
                  <div class="muted">${
                    en
                      ? `Imported ${Number(counts?.tasks || 0)} tasks, ${Number(counts?.messages || 0)} messages, ${Number(counts?.files || 0)} attachments, ${Number(summary?.disabled_schedules ?? counts?.schedules ?? 0)} paused schedules.`
                      : `已导入 ${Number(counts?.tasks || 0)} 条任务、${Number(counts?.messages || 0)} 条消息、${Number(counts?.files || 0)} 个附件、${Number(summary?.disabled_schedules ?? counts?.schedules ?? 0)} 项已暂停定时。`
                  }</div>
                  <div class="muted" style="margin-top:4px">${tr(
                    "请前往「助手与电脑」重新连接电脑/助手，核对后再到「自动化」点击「全部恢复」。",
                    "Next: reconnect computers and re-authorize agents under Agents & Computers, then click Resume All under Automations."
                  )}</div>
                </div>`
              : ""
          }
          <div class="stack-sm">
            <div class="row-between" style="gap:10px;flex-wrap:wrap">
              <div style="min-width:0;flex:1">
                <div style="font-size:13px;font-weight:550">${tr("导出迁移包", "Export Migration Archive")}</div>
                <div class="muted" style="font-size:11px">${tr("在线生成脱敏 .tar.gz（不中断当前服务），导出后请妥善保管。", "Creates a sanitized .tar.gz online without stopping the Hub.")}</div>
              </div>
              <button type="button" class="btn btn-secondary btn-sm" id="btn-migration-export" ${busyNow ? "disabled" : ""}>${
                migrationBusy === "export" ? tr("导出中…", "Exporting…") : tr("导出数据", "Export data")
              }</button>
            </div>
            <div class="mcp-divider"></div>
            <div class="row-between" style="gap:10px;flex-wrap:wrap">
              <div style="min-width:0;flex:1">
                <div style="font-size:13px;font-weight:550">${tr("导入迁移包", "Import Migration Archive")}</div>
                <div class="muted" style="font-size:11px" data-migration-import-hint>${
                  !status
                    ? tr("正在检查当前中台是否为空…", "Checking whether this Hub is empty…")
                    : canImport
                      ? tr("当前中台为空，可选择 .tar.gz 迁移包流式导入并自动热重载（上限 512 MiB）。", "This Hub is empty and ready to import a .tar.gz archive (up to 512 MiB).")
                      : en
                        ? `Import disabled: existing data found (${escapeHtml(blockerText || "non-empty")}). Import is only supported on a fresh empty Hub.`
                        : `当前不可导入：检测到已有业务数据（${escapeHtml(blockerText || "非空")}）。仅支持导入到全新空实例。`
                }</div>
              </div>
              <input type="file" id="migration-import-file" accept=".tar.gz,.tgz,application/gzip" style="display:none" ${canImport && !busyNow ? "" : "disabled"} />
              <button type="button" class="btn btn-primary btn-sm" id="btn-migration-import" ${canImport && !busyNow ? "" : "disabled"}>${
                migrationBusy === "import" ? tr("导入中…", "Importing…") : tr("导入迁移", "Import migration")
              }</button>
            </div>
          </div>
        </section>
  `;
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
  const en = isEn();
  const { cred, session: sess, isEphemeral } = item;
  const badges = [
    sess ? `<span class="pill pill-success">${tr("使用中", "Active")}</span>` : "",
  ]
    .filter(Boolean)
    .join("");

  let metaText = "";
  if (sess) {
    const via = sess.client_label || "HTTP";
    metaText = en ? `${via} · active ${formatRelativeTime(sess.last_active_at)}` : `${via} · ${formatRelativeTime(sess.last_active_at)}活跃`;
  } else {
    metaText = en ? `Authorized ${formatRelativeTime(cred?.created_at)}` : `授权于 ${formatRelativeTime(cred?.created_at)}`;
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
          : `<button type="button" class="btn btn-ghost btn-sm" data-revoke-controller="${escapeHtml(item.id)}" data-revoke-name="${escapeHtml(item.name)}" style="flex-shrink:0">${tr("撤销", "Revoke")}</button>`
      }
    </li>`;
}

function renderMcpOutletSection(state) {
  const en = isEn();
  const mcpUrl = defaultMcpUrl(state);
  const items = buildAuthorizedClients(
    loadedControllers?.credentials || [],
    loadedControllers?.sessions || []
  );
  const activeCount = items.filter((item) => Boolean(item.session)).length;
  const leadText = tr(
    "把下方地址粘贴到 Claude、Cursor、Antigravity 等客户端的 MCP 设置中，点击连接并在浏览器确认授权即可指挥中台。",
    "Paste the URL below into MCP settings in Claude, Cursor, Antigravity, or other clients, then approve in your browser to connect."
  );

  return `
        <section class="card" style="background:var(--bg);margin-bottom:16px">
          <div class="row-between" style="margin-bottom:6px">
            <h3 class="section-title" style="font-size:14px;margin:0">${tr("MCP 接入", "MCP Access")}</h3>
            <span class="pill pill-primary">${tr("OAuth 授权", "OAuth 2.1")}</span>
          </div>
          <p class="muted" style="margin:0 0 10px;font-size:12px">${escapeHtml(leadText)}</p>
          <div class="mcp-url-bar">
            <span class="mcp-url-text" title="${escapeHtml(mcpUrl)}">${escapeHtml(mcpUrl || tr("（打开设置后自动显示）", "(Shown once settings load)"))}</span>
            <button type="button" class="btn btn-primary btn-sm" id="btn-copy-mcp-url">${tr("复制地址", "Copy URL")}</button>
          </div>
          <div class="mcp-divider"></div>
          <div class="mcp-list-head">
            <span>${tr("已授权的客户端", "Authorized Clients")}</span>
            ${activeCount > 0 ? `<span class="pill pill-success">${en ? `${activeCount} active` : `${activeCount} 活跃`}</span>` : ""}
          </div>
          ${
            items.length
              ? `<ul class="mcp-ctl-list">${items.map(renderClientRow).join("")}</ul>`
              : `<div class="mcp-empty-box">${tr("还没有已授权的客户端。复制上方地址到 Claude、Cursor 等客户端完成授权后会出现在这里。", "No authorized clients yet. Copy the URL above into Claude, Cursor, or another MCP client to authorize.")}</div>`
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
  const en = isEn();

  if (!loadedSettings && !loadingSettings) {
    loadingSettings = true;
    void Promise.all([
      api.getSettings().catch(() => ({ hub_url: s.hub_url, notifier: {} })),
      api.listControllers().catch(() => ({ credentials: [], sessions: [], mcp_url: "" })),
      api.getMigrationStatus?.().catch(() => null) ?? Promise.resolve(null),
    ])
      .then(([settingsRes, controllersRes, migrationRes]) => {
        loadedSettings = settingsRes;
        loadedControllers = controllersRes;
        loadedMigrationStatus = migrationRes;
      })
      .finally(() => {
        loadingSettings = false;
        if (store.showSettingsDrawer) renderSettingsDrawer(root, refreshFn);
      });
  }

  const n = loadedSettings?.notifier || {};
  const channels = [
    { label: tr("飞书群机器人", "Feishu Bot"), on: Boolean(n.feishu_webhook || s.notifier?.feishu) },
    { label: "Bark", on: Boolean(n.bark_url || s.notifier?.bark) },
    { label: "Telegram", on: Boolean(n.telegram_bot_token_set || s.notifier?.telegram) },
    { label: "Webhook", on: Boolean(n.notify_webhook || s.notifier?.webhook) },
  ];

  const ap = loadedSettings?.approval || {};
  const fa = loadedSettings?.feishu_app || {};
  const savedLocale = String(loadedSettings?.locale || "").trim();
  const FEISHU_STATE_TEXT = en
    ? {
        connected: "Connected",
        connecting: "Connecting",
        reconnecting: "Reconnecting",
        disabled: "Not configured",
        idle: "Idle",
        error: "Error",
      }
    : {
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
            <h2 style="margin:0;font-size:18px">${tr("通知与安全设置", "Settings")}</h2>
            <div class="muted" style="font-size:12px">${tr("配置语言、告警推送与审批偏好，保存在本机安全配置文件中", "Configure language, alert channels, and approval preferences in your local secure config")}</div>
          </div>
          <button class="btn btn-ghost btn-sm" id="settings-drawer-close" type="button">${tr("关闭", "Close")}</button>
        </div>

        <div class="chip-row" style="margin-bottom:16px">
          ${channels
            .map(
              (c) =>
                `<span class="pill ${c.on ? "pill-success" : ""}">${escapeHtml(c.label)}${
                  c.on ? tr(" · 已配置", " · Active") : tr(" · 未配", " · Off")
                }</span>`
            )
            .join("")}
        </div>


        ${renderMcpOutletSection(s)}

        ${renderDataMigrationSection()}

        ${
          s.has_local_device === true
            ? `<section class="card" style="background:var(--bg);margin-bottom:16px" data-local-node-settings-card>
                <div class="row-between" style="gap:10px">
                  <div>
                    <h3 class="section-title" style="font-size:14px;margin:0 0 4px">${tr("本机节点管理（ah ui）", "Local Node Management (ah ui)")}</h3>
                    <p class="muted" style="margin:0;font-size:12px">${tr("查看连接状态、启停本机服务、管理 T3/iMessage 授权与离线诊断（仅本机回环可写）。", "View connection status, start/stop local service, manage T3/iMessage auth and diagnostics (loopback only).")}</p>
                  </div>
                  <button type="button" class="btn btn-secondary btn-sm" id="btn-open-local-node" style="flex-shrink:0">${tr("打开本机面板", "Open Panel")}</button>
                </div>
              </section>`
            : ""
        }

        <form id="settings-form">
        <section class="card" style="background:var(--bg);margin-bottom:16px">
          <h3 class="section-title" style="font-size:14px;margin-bottom:6px">${tr("系统语言（界面与通知）", "System Language (UI & Alerts)")}</h3>
          <p class="muted" style="margin:0 0 10px;font-size:12px">${tr("设置中台默认语言与推送告警语言；控制台顶部按钮也可随时临时切换界面语言。", "Sets the default Hub language and alert notification language. You can also toggle the console language anytime from the top bar.")}</p>
          <label class="field">
            <span>${tr("默认语言（AH_LOCALE）", "Default language (AH_LOCALE)")}</span>
            <select name="locale" id="settings-locale-select">
              <option value="auto" ${!savedLocale ? "selected" : ""}>${tr("跟随浏览器自动识别（默认）", "Auto-detect from browser (Default)")}</option>
              <option value="zh-CN" ${savedLocale === "zh-CN" ? "selected" : ""}>简体中文 (zh-CN)</option>
              <option value="en" ${savedLocale === "en" ? "selected" : ""}>English (en)</option>
            </select>
          </label>
        </section>

        <section class="card" style="background:var(--bg);margin-bottom:16px">
          <h3 class="section-title" style="font-size:14px;margin-bottom:6px">${tr("手机 / 飞书实时提醒", "Mobile & Chat Alerts")}</h3>
          <p class="muted" style="margin:0 0 12px;font-size:12px">${tr("当有协作步骤等你确认、Agent 提问或出错时，实时把直达链接推送到手机或飞书。", "Get instant deep-link notifications when a step needs confirmation, an agent asks a question, or a task fails.")}</p>

          <div class="stack-md">
            <label class="field">
              <span>${tr("外部访问网址（通知里的直达链接用）", "Public URL (used for deep links in alerts)")}</span>
              <input type="url" name="public_url" value="${escapeHtml(loadedSettings?.hub_url || s.hub_url || "")}" placeholder="https://hub.example.com" />
            </label>
            <label class="field">
              <span>${tr("触发条件", "Notify when")}</span>
              <select name="notify_on">
                <option value="action" ${n.notify_on !== "all" && !n.notify_muted ? "selected" : ""}>${tr("仅在需要介入或失败时提醒（推荐）", "Only when action is needed or a task fails (Recommended)")}</option>
                <option value="all" ${n.notify_on === "all" ? "selected" : ""}>${tr("任务完成时也发送提醒", "Also notify when tasks complete")}</option>
                <option value="off" ${n.notify_muted ? "selected" : ""}>${tr("全局静音（off，暂不自动推送）", "Mute all automatic alerts (off)")}</option>
              </select>
              ${
                n.notify_on_invalid
                  ? `<div class="schedule-snippet is-err" style="font-size:11px;margin-top:4px;white-space:normal">${
                      en
                        ? `⚠ Unrecognized AH_NOTIFY_ON=${escapeHtml(n.notify_on_raw || "")} (fell back to "action"; please review and save again).`
                        : `⚠ 检测到无法识别的 AH_NOTIFY_ON=${escapeHtml(n.notify_on_raw || "")}（已自动回落为 action，请核对配置或重新保存）。`
                    }</div>`
                  : n.notify_muted
                    ? `<div class="schedule-snippet is-err" style="font-size:11px;margin-top:4px;white-space:normal">${
                        en
                          ? `⚠ Global alerts are muted (AH_NOTIFY_ON=${escapeHtml(n.notify_on || "off")}${n.notify_on_source === "process_env" ? ", overridden by process env" : ""}).`
                          : `⚠ 当前全局通知已静音（AH_NOTIFY_ON=${escapeHtml(n.notify_on || "off")}${n.notify_on_source === "process_env" ? "，由进程环境变量覆盖" : ""}），所有自动推送均已关闭。`
                      }</div>`
                    : n.notify_on_source === "process_env"
                      ? `<div class="muted" style="font-size:11px;margin-top:4px">${
                          en
                            ? `Note: currently overridden by process env AH_NOTIFY_ON=${escapeHtml(n.notify_on || "action")}.`
                            : `注：当前由进程环境变量 AH_NOTIFY_ON=${escapeHtml(n.notify_on || "action")} 覆盖生效。`
                        }</div>`
                      : ""
              }
            </label>
            <label class="field">
              <span>${tr("飞书群机器人 Webhook", "Feishu Bot Webhook")}</span>
              <input type="url" name="feishu_webhook" value="${escapeHtml(n.feishu_webhook || "")}" placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..." />
            </label>
            <label class="field">
              <span>${tr("Bark 推送地址", "Bark Push URL")}</span>
              <input type="url" name="bark_url" value="${escapeHtml(n.bark_url || "")}" placeholder="https://api.day.app/<key>/" />
            </label>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
              <label class="field">
                <span>Telegram Bot Token</span>
                <input type="password" name="telegram_bot_token" placeholder="${n.telegram_bot_token_set ? tr("已配置（留空不改）", "Configured (leave blank to keep)") : "123456:ABC..."}" />
              </label>
              <label class="field">
                <span>Telegram Chat ID</span>
                <input type="text" name="telegram_chat_id" value="${escapeHtml(n.telegram_chat_id || "")}" />
              </label>
            </div>
            <label class="field">
              <span>${tr("通用 JSON Webhook", "Generic JSON Webhook")}</span>
              <input type="url" name="notify_webhook" value="${escapeHtml(n.notify_webhook || "")}" placeholder="https://..." />
            </label>
            <div class="row-between">
              <button type="button" class="btn btn-secondary btn-sm" id="btn-test-notifier">${tr("发送测试告警", "Send Test Alert")}</button>
              <button type="submit" class="btn btn-primary btn-sm">${tr("保存设置", "Save Settings")}</button>
            </div>
          </div>
        </section>

        <section class="card" style="background:var(--bg);margin-bottom:16px">
          <h3 class="section-title" style="font-size:14px;margin-bottom:6px">${tr("快捷确认方式", "Quick Approvals")}</h3>
          <p class="muted" style="margin:0 0 12px;font-size:12px">${tr("除了在本控制台点确认外，还可以直接在推送链接或飞书卡片里确认放行。", "In addition to this console, you can approve requests via one-time push links or Feishu interactive cards.")}</p>
          <div class="chip-row" style="margin-bottom:12px">
            <span class="pill ${ap.links_enabled ? "pill-success" : ""}">${tr("一次性确认链接", "One-time approval links")} · ${ap.links_enabled ? tr("已开启", "Enabled") : tr("未开启", "Disabled")}</span>
            <span class="pill ${feishuOn ? "pill-success" : ""}">${tr("飞书应用", "Feishu App")} · ${escapeHtml(feishuStateText)}</span>
          </div>
          <div class="stack-md">
            <label class="field" style="flex-direction:row;align-items:center;gap:8px">
              <input type="checkbox" name="approval_links" ${ap.links_enabled ? "checked" : ""} />
              <span>${tr("在通知里附带一次性确认链接（打开后需再点一次确认）", "Include one-time approval links in notifications (requires a second click to confirm)")}</span>
            </label>
            <p class="muted" style="margin:0;font-size:12px">${tr("拿到链接的人都能确认。飞书群这类多人可见的地方请谨慎开启。", "Anyone with the link can approve. Enable cautiously for shared group chats.")}</p>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
              <label class="field">
                <span>${tr("链接有效期（分钟）", "Link TTL (minutes)")}</span>
                <input type="number" min="1" max="1440" name="approval_link_ttl_min" value="${escapeHtml(String(ap.link_ttl_min ?? 30))}" />
              </label>
              <label class="field">
                <span>${tr("超时未确认自动取消（分钟，0 关闭）", "Auto-reject timeout (min, 0 to disable)")}</span>
                <input type="number" min="0" max="43200" name="approval_timeout_min" value="${escapeHtml(String(ap.timeout_min ?? 1440))}" />
              </label>
            </div>
            <details class="adv-details" ${fa.status?.last_error || fa.status?.last_send?.error ? "open" : ""}>
              <summary>${
                en
                  ? `Advanced: Feishu Self-Built App Approval (${escapeHtml(feishuStateText)}, no public callback needed)`
                  : `高级企业集成：飞书自建应用审批（${escapeHtml(feishuStateText)}，无需公网回调）`
              }</summary>
              <div class="stack-md" style="margin-top:10px">
                <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
                  <label class="field">
                    <span>App ID</span>
                    <input type="text" name="feishu_app_id" value="${escapeHtml(fa.app_id || "")}" placeholder="cli_xxxxxxxxxxxxxxxx" />
                  </label>
                  <label class="field">
                    <span>App Secret</span>
                    <input type="password" name="feishu_app_secret" placeholder="${fa.app_secret_set ? tr("已配置（留空不改）", "Configured (leave blank to keep)") : ""}" />
                  </label>
                </div>
                <label class="field">
                  <span>${tr("允许谁确认（邮箱 / 手机号 / 应用 open_id，逗号分隔；只有他们点击有效，并会收到私聊卡片）", "Allowed approvers (email / phone / open_id, comma-separated; receives private approval cards)")}</span>
                  <input type="text" name="feishu_approvers" value="${escapeHtml(fa.approvers || "")}" placeholder="you@company.com, 13800000000" />
                </label>
                <label class="field">
                  <span>${tr("同时发一份到群（chat_id，可选）", "Also copy to group chat (chat_id, optional)")}</span>
                  <input type="text" name="feishu_chat_id" value="${escapeHtml(fa.chat_id || "")}" placeholder="oc_xxx" />
                </label>
                ${fa.status?.last_send?.error ? `<div class="muted" style="font-size:12px;color:var(--danger)">${tr("最近一次发卡片失败：", "Last card send error: ")}${escapeHtml(fa.status.last_send.error)}</div>` : ""}
                ${fa.status?.last_error ? `<div class="muted" style="font-size:12px;color:var(--danger)">${tr("最近错误：", "Latest error: ")}${escapeHtml(fa.status.last_error)}</div>` : ""}
              </div>
            </details>
            <div class="row-between">
              <span></span>
              <button type="submit" class="btn btn-primary btn-sm">${tr("保存确认设置", "Save Approval Settings")}</button>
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

  root.querySelector("#btn-migration-export")?.addEventListener("click", async () => {
    if (migrationBusy) return;
    migrationBusy = "export";
    renderSettingsDrawer(root, refreshFn);
    try {
      const { blob, filename } = await api.exportMigration();
      if (typeof globalThis.URL?.createObjectURL === "function" && typeof globalThis.document?.createElement === "function") {
        const objUrl = globalThis.URL.createObjectURL(blob);
        const a = globalThis.document.createElement("a");
        a.href = objUrl;
        a.download = filename || "a2a-hub-migration.tar.gz";
        globalThis.document.body?.appendChild?.(a);
        a.click?.();
        a.remove?.();
        setTimeout(() => {
          try { globalThis.URL.revokeObjectURL(objUrl); } catch {}
        }, 1000);
      }
      showToast(tr("迁移包已生成并开始下载", "Migration archive ready and downloading"));
    } catch (err) {
      showToast(err.message || tr("导出迁移包失败", "Failed to export migration archive"), true);
    } finally {
      migrationBusy = "";
      if (store.showSettingsDrawer) renderSettingsDrawer(root, refreshFn);
    }
  });

  const importFileInput = root.querySelector("#migration-import-file");
  root.querySelector("#btn-migration-import")?.addEventListener("click", () => {
    if (migrationBusy || !loadedMigrationStatus?.can_import) return;
    importFileInput?.click?.();
  });
  importFileInput?.addEventListener("change", async () => {
    const file = importFileInput?.files?.[0];
    if (!file || migrationBusy) return;
    const confirmMsg = isEn()
      ? `Import migration archive "${file.name}" into this Hub? The database and attachments will be replaced after verification, and the Hub will hot-reload without logging you out.`
      : `确认导入迁移包「${file.name}」吗？校验通过后将替换当前空库数据库与附件并自动热重载（保留当前登录会话）。`;
    if (typeof globalThis.confirm === "function" && !globalThis.confirm(confirmMsg)) {
      importFileInput.value = "";
      return;
    }
    migrationBusy = "import";
    migrationRecoveryNotice = null;
    renderSettingsDrawer(root, refreshFn);
    try {
      const res = await api.importMigration(file);
      migrationRecoveryNotice = res;
      if (typeof refreshFn === "function") await refreshFn();
      const [settingsRes, controllersRes, migrationRes] = await Promise.all([
        api.getSettings().catch(() => loadedSettings),
        api.listControllers().catch(() => loadedControllers),
        api.getMigrationStatus().catch(() => null),
      ]);
      loadedSettings = settingsRes;
      loadedControllers = controllersRes;
      loadedMigrationStatus = migrationRes;
      showToast(
        isEn()
          ? `Imported ${Number(res?.counts?.tasks || 0)} tasks and ${Number(res?.counts?.files || 0)} attachments. Next: reconnect computers/agents and resume schedules.`
          : `已导入 ${Number(res?.counts?.tasks || 0)} 条任务与 ${Number(res?.counts?.files || 0)} 个附件；请重新连接电脑/助手并恢复定时任务。`
      );
    } catch (err) {
      showToast(err.message || tr("导入迁移包失败", "Failed to import migration archive"), true);
    } finally {
      migrationBusy = "";
      if (store.showSettingsDrawer) renderSettingsDrawer(root, refreshFn);
    }
  });

  root.querySelector("#btn-test-notifier")?.addEventListener("click", async () => {
    try {
      const r = await api.testNotifier();
      if (r.result?.total === 0) showToast(tr("尚未配置任何通知渠道", "No notification channels configured yet"), true);
      else if (r.warning) {
        showToast(
          isEn()
            ? `Test sent (${r.result?.sent || 0}/${r.result?.total || 0}), but global alerts are muted`
            : `测试已发出 (${r.result?.sent || 0}/${r.result?.total || 0})，但当前全局静音`
        );
      } else {
        showToast(
          isEn()
            ? `Test alert sent (${r.result?.sent || 0}/${r.result?.total || 0} succeeded)`
            : `测试消息已发送（成功 ${r.result?.sent || 0}/${r.result?.total || 0}）`
        );
      }
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // 统一表单提交，防止仅保存某一组设置时丢弃另一组尚未保存的编辑并保持 refreshFn 传入。
  root.querySelector("#settings-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const chosenLocale = String(fd.get("locale") || "auto").trim();
    try {
      await api.saveSettings({
        locale: chosenLocale,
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
      if (chosenLocale === "en" || chosenLocale === "zh-CN") {
        setLocale(chosenLocale, { persist: true, notify: true });
      }
      if (typeof refreshFn === "function") await refreshFn();
      showToast(tr("设置已保存到 app.env", "Settings saved to app.env"));
      if (store.showSettingsDrawer) renderSettingsDrawer(root, refreshFn);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  const refreshControllers = async () => {
    loadedControllers = await api.listControllers();
    renderSettingsDrawer(root, refreshFn);
  };

  root.querySelector("#btn-copy-mcp-url")?.addEventListener("click", () => {
    copyText(defaultMcpUrl(s), tr("已复制 MCP 地址", "MCP URL copied"));
  });
  root.querySelectorAll("[data-revoke-controller]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-revoke-controller");
      const name = btn.getAttribute("data-revoke-name") || id;
      const confirmMsg = isEn()
        ? `Revoke MCP authorization for "${name}"? This client will no longer be able to connect.`
        : `确定撤销「${name}」的 MCP 授权吗？撤销后该客户端将无法继续连接中台。`;
      if (typeof globalThis.confirm === "function" && !globalThis.confirm(confirmMsg)) {
        return;
      }
      try {
        await api.revokeController(id);
        showToast(tr("已撤销该客户端授权", "Client authorization revoked"));
        if (typeof refreshFn === "function") await refreshFn();
        await refreshControllers();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });
}

registerUiModule("settings-drawer", { resetCache: resetSettingsCache });
