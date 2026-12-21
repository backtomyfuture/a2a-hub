// 独立精简版 ah ui 前端入口：拉取一次性会话 CSRF 令牌并挂载共享 local-node-panel.js。

import { mountLocalNodePanel } from "/components/local-node-panel.js";

const root = document.getElementById("node-ui-root");
const subtitle = document.getElementById("node-ui-subtitle");

async function boot() {
  try {
    const resp = await fetch("/local-api/v1/session", {
      credentials: "same-origin",
      headers: { Accept: "application/json" },
    });
    if (!resp.ok) {
      root.innerHTML = `
        <div style="padding:16px;border:1px solid #f59e0b;border-radius:10px;background:rgba(245,158,11,0.1)">
          <strong>尚未建立本机管理会话</strong>
          <p style="margin:8px 0 0 0;font-size:13px;">请在终端执行 <code>ah ui</code> 并通过终端打印的一次性登录链接进入本页面。</p>
        </div>
      `;
      return;
    }
    const session = await resp.json();
    if (subtitle && session.config_dir) {
      subtitle.textContent = `模式: ${session.mode || "device"} · 配置目录: ${session.config_dir} · 仅本机回环`;
    }
    mountLocalNodePanel(root, {
      apiBase: "/local-api/v1",
      getCsrfToken: () => session.csrf_token || "",
      mode: session.mode || "device",
    });
  } catch (err) {
    root.textContent = `无法连接本机管理服务：${err?.message || err}`;
  }
}

void boot();
