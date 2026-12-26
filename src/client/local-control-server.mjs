// 独立精简版 ah ui 回环控制服务（Issue #205 PR 2）。
// 仅在纯远端 device 节点或本机 Hub 离线时由 `ah ui` 拉起；严禁绑定任何非回环地址。
// 安全边界：
// 1. 硬编码只允许绑定 127.0.0.1 或 ::1；
// 2. 一次性登录码兑换 HttpOnly; SameSite=Strict 内存会话 Cookie，302 Location: / 剥离查询参数；
// 3. 所有 /local-api/v1/* 强制四重守卫（TCP 回环 + 精确 Host/端口 + 零代理转发头 + 写接口 Origin/Sec-Fetch-Site/X-AH-Local-CSRF）；
// 4. 静态资源仅放行精确白名单文件，杜绝路径穿越。

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfigJson } from "../core/config.mjs";
import { parseCookies } from "../server/auth.mjs";
import {
  LOOPBACK_LOGIN_QUERY,
  checkStrictLocalControlRequest,
  createLoopbackLoginIssuer,
  deriveLocalCsrfToken,
  verifySameOriginCsrf,
} from "../server/loopback-login.mjs";
import { sendError } from "../server/routes/helpers.mjs";
import { handleLocalNodeRoutes } from "../server/routes/local-node.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = path.resolve(__dirname, "..");
const NODE_UI_ROOT = path.join(SRC_ROOT, "node-ui");
const WEB_ROOT = path.join(SRC_ROOT, "web");

export const LOCAL_SESSION_COOKIE_NAME = "ah_local_session";
const ALLOWED_BIND_HOSTS = new Set(["127.0.0.1", "::1"]);
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

const STATIC_ALLOWLIST = new Map([
  ["/", { file: path.join(NODE_UI_ROOT, "index.html"), type: "text/html; charset=utf-8" }],
  ["/index.html", { file: path.join(NODE_UI_ROOT, "index.html"), type: "text/html; charset=utf-8" }],
  ["/app.js", { file: path.join(NODE_UI_ROOT, "app.js"), type: "application/javascript; charset=utf-8" }],
  ["/components/local-node-panel.js", { file: path.join(WEB_ROOT, "components", "local-node-panel.js"), type: "application/javascript; charset=utf-8" }],
  ["/styles.css", { file: path.join(WEB_ROOT, "styles.css"), type: "text/css; charset=utf-8" }],
  ["/i18n.js", { file: path.join(WEB_ROOT, "i18n.js"), type: "application/javascript; charset=utf-8" }],
  ["/utils.js", { file: path.join(WEB_ROOT, "utils.js"), type: "application/javascript; charset=utf-8" }],
  ["/favicon.ico", { file: path.join(WEB_ROOT, "favicon-32.png"), type: "image/png" }],
  ["/favicon-32.png", { file: path.join(WEB_ROOT, "favicon-32.png"), type: "image/png" }],
]);

export function assertLoopbackBindHost(host) {
  const normalized = String(host ?? "127.0.0.1").trim().toLowerCase();
  if (!ALLOWED_BIND_HOSTS.has(normalized)) {
    const err = new Error(`ah ui 仅允许绑定本机回环地址（127.0.0.1 或 ::1），已拒绝: ${normalized || "(空)"}`);
    err.code = "non_loopback_bind_forbidden";
    throw err;
  }
  return normalized;
}

function serveAllowlistedStatic(res, pathname) {
  const entry = STATIC_ALLOWLIST.get(pathname);
  if (!entry) {
    return sendError(res, 404, "Not Found", "not_found");
  }
  try {
    const buf = fs.readFileSync(entry.file);
    res.writeHead(200, {
      "Content-Type": entry.type,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
      "X-Frame-Options": "DENY",
    });
    res.end(buf);
  } catch {
    return sendError(res, 404, "Not Found", "not_found");
  }
}

export async function startLocalControlServer({
  configDir,
  host = "127.0.0.1",
  port = 0,
  loginTtlMs = 5 * 60_000,
  processEnv = process.env,
  localNodeOpts = null,
} = {}) {
  const bindHost = assertLoopbackBindHost(host);
  const parsedPort = Number(port ?? 0);
  if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
    const err = new Error(`无效端口: ${port}`);
    err.code = "invalid_port";
    throw err;
  }

  // 每次启动独立生成 256-bit 内存密钥，绝不落盘。
  const serverSecret = crypto.randomBytes(32).toString("hex");
  const loginIssuer = createLoopbackLoginIssuer({ ttlMs: loginTtlMs });
  // sessionId -> { csrfToken, createdAt }
  const sessions = new Map();

  const getListeningPort = () => {
    const addr = server.address();
    return addr && typeof addr === "object" ? addr.port : parsedPort;
  };

  const server = http.createServer(async (req, res) => {
    try {
      const method = req.method || "GET";
      const rawUrl = req.url || "/";
      // 拒绝包含原始路径穿越段的请求，防止规范化前绕过。
      if (rawUrl.includes("..") || /%2e%2e/i.test(rawUrl) || rawUrl.includes("\\")) {
        return sendError(res, 404, "Not Found", "not_found");
      }
      const url = new URL(rawUrl, "http://127.0.0.1");
      const pathname = url.pathname;

      // 1. 一次性登录码兑换：严格回环 + 精确 Host/端口 + 零代理头；成功种 Cookie 并 302 到干净的 /。
      if (method === "GET" && pathname === "/" && url.searchParams.has(LOOPBACK_LOGIN_QUERY)) {
        const loginCode = url.searchParams.get(LOOPBACK_LOGIN_QUERY);
        const strictCheck = checkStrictLocalControlRequest(req, getListeningPort());
        if (strictCheck.ok) {
          const consumed = loginIssuer.consume(loginCode, req);
          if (consumed.ok) {
            const sessionId = `ah_ls_${crypto.randomBytes(24).toString("base64url")}`;
            const csrfToken = deriveLocalCsrfToken(serverSecret, sessionId);
            sessions.set(sessionId, { csrfToken, createdAt: Date.now() });
            res.writeHead(302, {
              Location: "/",
              "Set-Cookie": `${LOCAL_SESSION_COOKIE_NAME}=${sessionId}; HttpOnly; SameSite=Strict; Path=/`,
              "Cache-Control": "no-store",
            });
            res.end();
            return;
          }
        }
        // 失败时不种 Cookie，同样 302 剥离 ?login=。
        res.writeHead(302, {
          Location: "/",
          "Cache-Control": "no-store",
        });
        res.end();
        return;
      }

      // 2. 本机高权管理接口 /local-api/v1/*
      if (pathname === "/local-api/v1" || pathname.startsWith("/local-api/v1/")) {
        const localCheck = checkStrictLocalControlRequest(req, getListeningPort());
        if (!localCheck.ok) {
          return sendError(res, 403, localCheck.error, localCheck.reason || "local_control_forbidden");
        }
        const cookies = parseCookies(req);
        const sessionId = cookies[LOCAL_SESSION_COOKIE_NAME] || "";
        const session = sessionId ? sessions.get(sessionId) : null;
        if (!session) {
          return sendError(res, 401, "未建立本机管理会话，请通过终端运行 ah ui 获取一次性登录链接", "unauthorized");
        }
        if (WRITE_METHODS.has(method)) {
          const csrfCheck = verifySameOriginCsrf(req, {
            expectedOrigin: localCheck.origin,
            expectedCsrfToken: session.csrfToken,
          });
          if (!csrfCheck.ok) {
            return sendError(res, 403, csrfCheck.error, csrfCheck.reason || "csrf_forbidden");
          }
        }
        const cfg = loadConfigJson(configDir) || {};
        const nodeMode = cfg.mode === "hub" ? "hub" : "device";
        await handleLocalNodeRoutes(
          { req, res, url, method, pathname, configDir, processEnv },
          {
            prefix: "/local-api/v1",
            mode: nodeMode,
            getCsrfToken: () => session.csrfToken,
            ...(localNodeOpts || {}),
          }
        );
        return;
      }

      // 3. 静态资源（严格白名单）
      if (method === "GET") {
        const localCheck = checkStrictLocalControlRequest(req, getListeningPort());
        if (!localCheck.ok) {
          return sendError(res, 403, localCheck.error, localCheck.reason || "local_control_forbidden");
        }
        return serveAllowlistedStatic(res, pathname);
      }

      return sendError(res, 404, "Not Found", "not_found");
    } catch (err) {
      const status = Number(err?.statusCode) || 500;
      const code = err?.code || "internal_error";
      return sendError(res, status, err?.message || "本机控制服务内部错误", code, err);
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(parsedPort, bindHost, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const actualPort = getListeningPort();
  const hostForUrl = bindHost.includes(":") ? `[${bindHost}]` : bindHost;
  const baseUrl = `http://${hostForUrl}:${actualPort}`;
  const issueLoginCode = () => loginIssuer.issue();
  const initial = issueLoginCode();
  const loginUrl = `${baseUrl}/?${LOOPBACK_LOGIN_QUERY}=${encodeURIComponent(initial.code)}`;

  const close = () =>
    new Promise((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });

  return {
    server,
    host: bindHost,
    port: actualPort,
    url: baseUrl,
    loginUrl,
    initialLoginCode: initial.code,
    issueLoginCode,
    close,
  };
}
