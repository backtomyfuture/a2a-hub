// `ah ui` 本机节点管理入口（Issue #205 PR 2）。
// 1. 显式拒绝 `--host` 参数（non_loopback_bind_forbidden）；
// 2. Hub 宿主机且本机回环 Hub 在线时，通过 POST /api/v1/auth/loopback-login-code 合流到 /#local-node，不另起第二端口；
// 3. 纯 device 节点或 Hub 离线时，启动仅绑定 127.0.0.1 的精简版 local-control-server。

import { spawn } from "node:child_process";
import { loadConfigJson, loadOwnerToken, readLiveHubUrl } from "../core/config.mjs";
import { isEnLocale, resolveCliLocale } from "../core/i18n.mjs";
import { isLoopbackHubUrl } from "./flags.mjs";
import { startLocalControlServer } from "../client/local-control-server.mjs";

function isHeadlessOrSsh(env = process.env, platform = process.platform) {
  if (env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT) return true;
  if (platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY) return true;
  return false;
}

function defaultOpenBrowser(url, platform = process.platform) {
  try {
    if (platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else if (platform === "win32") {
      spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
    return true;
  } catch {
    return false;
  }
}

function resolveLocalHubProbeUrl(configDir, cfg) {
  const live = String(readLiveHubUrl(configDir) || "").trim().replace(/\/+$/, "");
  if (live && isLoopbackHubUrl(live)) return live;
  const listen = String(cfg?.listen || "").trim();
  const m = /:(\d+)$/.exec(listen);
  const port = m ? Number(m[1]) : 8787;
  return `http://127.0.0.1:${port}`;
}

export async function runLocalUi({
  configDir,
  flags = {},
  env = process.env,
  platform = process.platform,
  fetchImpl = globalThis.fetch,
  openBrowserFn = null,
  log = console.log,
  startServerFn = startLocalControlServer,
  waitForSignal = true,
} = {}) {
  const en = isEnLocale(resolveCliLocale({ flags, env, configDir }));
  if (flags.host !== undefined) {
    const err = new Error(
      en
        ? "ah ui does not accept --host; only local loopback 127.0.0.1 is allowed (non_loopback_bind_forbidden)"
        : "ah ui 不接受 --host 参数，仅允许绑定本机回环地址 127.0.0.1（non_loopback_bind_forbidden）"
    );
    err.code = "non_loopback_bind_forbidden";
    throw err;
  }

  let port = 0;
  if (flags.port !== undefined) {
    const n = Number(flags.port);
    if (!Number.isInteger(n) || n < 0 || n > 65535) {
      const err = new Error(en ? `Invalid --port value: ${flags.port}` : `无效 --port 参数: ${flags.port}`);
      err.code = "invalid_port";
      throw err;
    }
    port = n;
  }

  const noOpen = Boolean(flags["no-open"]);
  const headless = isHeadlessOrSsh(env, platform);
  const opener = typeof openBrowserFn === "function" ? openBrowserFn : (u) => defaultOpenBrowser(u, platform);

  // Hub 宿主机同机合流：探测本机回环 Hub 在线则直达 /#local-node，绝不另起第二个本地端口。
  const cfg = loadConfigJson(configDir) || {};
  if (cfg.mode === "hub" && typeof fetchImpl === "function") {
    const localHubUrl = resolveLocalHubProbeUrl(configDir, cfg);
    const ownerToken = loadOwnerToken(configDir, env);
    if (localHubUrl && isLoopbackHubUrl(localHubUrl) && ownerToken) {
      try {
        const health = await fetchImpl(`${localHubUrl}/api/v1/health`, {
          method: "GET",
          signal: AbortSignal.timeout(1500),
        });
        if (health.ok) {
          const codeResp = await fetchImpl(`${localHubUrl}/api/v1/auth/loopback-login-code`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${ownerToken}`,
              Accept: "application/json",
            },
            signal: AbortSignal.timeout(1500),
          });
          if (codeResp.ok) {
            const codeData = await codeResp.json().catch(() => null);
            if (codeData?.code) {
              const targetUrl = `${localHubUrl}/?login=${encodeURIComponent(codeData.code)}&next=local-node`;
              const minutes = Math.max(1, Math.round(Number(codeData.ttl_ms || 300_000) / 60_000));
              log(
                en
                  ? '✓ Local Hub is running; opening "Local Node Management" inside the Hub console (same host, no extra port)'
                  : "✓ 检测到本机 Hub 运行中，已复用 Hub 控制台打开「本机节点管理」（同机合流，不额外占用端口）"
              );
              log(
                en
                  ? `  One-time direct link (valid ${minutes}m, single use, do not share): ${targetUrl}`
                  : `  一次性直达链接（${minutes} 分钟内有效，用完即废，勿分享）: ${targetUrl}`
              );
              if (headless) {
                const hubPort = new URL(localHubUrl).port || "8787";
                log(
                  en
                    ? `  Remote SSH tunnel tip: ssh -L ${hubPort}:127.0.0.1:${hubPort} <user>@<host>`
                    : `  远程 SSH 隧道提示: ssh -L ${hubPort}:127.0.0.1:${hubPort} <user>@<host>`
                );
              } else if (!noOpen) {
                opener(targetUrl);
              }
              return {
                mode: "hub-converged",
                hubUrl: localHubUrl,
                url: targetUrl,
                code: codeData.code,
              };
            }
          }
        }
      } catch {
        // Hub 离线或不可达，回退拉起独立精简版 127.0.0.1 服务。
      }
    }
  }

  const rt = await startServerFn({
    configDir,
    host: "127.0.0.1",
    port,
    processEnv: env,
  });

  log(
    en
      ? `✓ Local node management UI started (loopback only: 127.0.0.1:${rt.port})`
      : `✓ 本机节点管理服务已启动（仅限回环 127.0.0.1:${rt.port}）`
  );
  log(
    en
      ? `  One-time sign-in link (valid 5m, single use, do not share): ${rt.loginUrl}`
      : `  一次性登录链接（5 分钟内有效，用完即废，勿分享）: ${rt.loginUrl}`
  );
  if (headless) {
    log(
      en
        ? `  Remote SSH tunnel tip: ssh -L ${rt.port}:127.0.0.1:${rt.port} <user>@<host>`
        : `  远程 SSH 隧道提示: ssh -L ${rt.port}:127.0.0.1:${rt.port} <user>@<host>`
    );
  } else if (!noOpen) {
    opener(rt.loginUrl);
  }
  log(en ? "  Press Ctrl+C to stop the local management UI." : "  按 Ctrl+C 停止本机节点管理服务。");

  if (waitForSignal) {
    await new Promise((resolve) => {
      let closing = false;
      const done = async () => {
        if (closing) return;
        closing = true;
        process.off("SIGINT", done);
        process.off("SIGTERM", done);
        await rt.close();
        resolve();
      };
      process.once("SIGINT", done);
      process.once("SIGTERM", done);
    });
  }

  return {
    mode: "standalone",
    url: rt.url,
    loginUrl: rt.loginUrl,
    port: rt.port,
    close: rt.close,
  };
}
