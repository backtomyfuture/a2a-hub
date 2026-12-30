// 独立精简版 ah ui 前端入口：拉取一次性会话 CSRF 令牌并挂载共享 local-node-panel.js。

import { mountLocalNodePanel } from "/components/local-node-panel.js";
import { getLocale, initLocale, isEn, onLocaleChange, toggleLocale, tr, translateErrorMessage } from "/i18n.js";

const root = document.getElementById("node-ui-root");
const subtitle = document.getElementById("node-ui-subtitle");
const heading = document.querySelector(".node-ui-header h1");
const langToggleBtn = document.getElementById("node-ui-lang-toggle");

const bootState = {
  status: "loading",
  session: null,
  error: null,
};
let panelHandle = null;

function applyStaticTexts() {
  const en = isEn();
  document.title = tr("a2a-hub · 本机节点管理 (ah ui)", "a2a-hub · Local Node Management (ah ui)");
  if (heading) {
    heading.textContent = tr("a2a-hub · 本机节点管理", "a2a-hub · Local Node Management");
  }
  if (subtitle) {
    const s = bootState.session;
    if (s && s.config_dir) {
      const modeLabel = s.hosted
        ? (en ? "hosted-restricted" : "托管受限模式")
        : (s.mode || "device");
      subtitle.textContent = en
        ? `Mode: ${modeLabel} · Config dir: ${s.config_dir} · Loopback only`
        : `模式: ${modeLabel} · 配置目录: ${s.config_dir} · 仅本机回环`;
    } else {
      subtitle.textContent = tr(
        "仅限本机回环访问 · 覆盖连接、体检/日志、本机 Workers 与 T3/Mac 授权",
        "Loopback only · Connection, Doctor/Logs, Local Workers & T3/Mac Auth"
      );
    }
  }
  if (langToggleBtn) {
    langToggleBtn.textContent = en ? "中文" : "EN";
    langToggleBtn.title = en ? "Switch to Simplified Chinese" : "Switch to English";
    langToggleBtn.setAttribute("aria-label", en ? "Switch language to Chinese" : "Switch language to English");
  }
}

function renderBootView() {
  if (!root) return;
  if (bootState.status === "loading") {
    root.textContent = tr("正在初始化本机管理会话…", "Initializing local management session…");
    return;
  }
  if (bootState.status === "unauth") {
    root.innerHTML = `
      <div style="padding:16px;border:1px solid #f59e0b;border-radius:10px;background:rgba(245,158,11,0.1)">
        <strong>${tr("尚未建立本机管理会话", "Local management session not established")}</strong>
        <p style="margin:8px 0 0 0;font-size:13px;">${tr(
          "请在终端执行 <code>ah ui</code> 并通过终端打印的一次性登录链接进入本页面。",
          "Run <code>ah ui</code> in your terminal and open the one-time login link printed there."
        )}</p>
      </div>
    `;
    return;
  }
  if (bootState.status === "error") {
    const errText = isEn()
      ? translateErrorMessage(bootState.error)
      : (bootState.error?.message || bootState.error);
    root.textContent = isEn()
      ? `Unable to connect to local management service: ${errText}`
      : `无法连接本机管理服务：${errText}`;
    return;
  }
  if (bootState.status === "ready" && bootState.session) {
    if (panelHandle) {
      panelHandle.destroy();
      panelHandle = null;
    }
    const session = bootState.session;
    panelHandle = mountLocalNodePanel(root, {
      apiBase: "/local-api/v1",
      getCsrfToken: () => session.csrf_token || "",
      mode: session.mode || "device",
    });
  }
}

initLocale();
applyStaticTexts();
renderBootView();

langToggleBtn?.addEventListener("click", () => {
  toggleLocale();
});

onLocaleChange(() => {
  applyStaticTexts();
  renderBootView();
});

async function boot() {
  try {
    const resp = await fetch("/local-api/v1/session", {
      credentials: "same-origin",
      headers: {
        Accept: "application/json",
        "X-AH-Locale": getLocale(),
      },
    });
    if (!resp.ok) {
      bootState.status = "unauth";
      renderBootView();
      return;
    }
    const session = await resp.json();
    bootState.session = session;
    bootState.status = "ready";
    applyStaticTexts();
    renderBootView();
  } catch (err) {
    bootState.error = err;
    bootState.status = "error";
    renderBootView();
  }
}

void boot();
