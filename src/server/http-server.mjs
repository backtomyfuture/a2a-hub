// Hub 统一 HTTP 网关（REST + Longpoll + Web 控制台静态资源）。
// 所有业务状态写入都经由 TaskService / HubStore 单事务落库，并在提交后唤醒挂起的长轮询连接。
// 路由按域拆到 src/server/routes/，本文件负责鉴权注入、CORS/Accept 矩阵、MCP 挂载、静态资源与分发。

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import {
  DAEMON_VERSION,
} from "../core/config.mjs";
import {
  MCP_PROTOCOL_VERSION,
  handleMcpRpcMessage,
} from "../core/mcp-server.mjs";
import {
  buildMcpProbeEntry,
  emitMcpProbeLog,
  isMcpEventsProbeEnabled,
} from "../core/mcp/events.mjs";
import { MAX_MCP_SSE_WAIT_SEC } from "../core/mcp/tools.mjs";
import {
  ControllerPresence,
  readMcpSessionId,
  readMcpTransportHint,
} from "../core/controller-presence.mjs";
import { OAuthService, resolveOAuthOrigin } from "../core/oauth.mjs";
import {
  buildProtectedResourceMetadataUrl,
  isOAuthPath,
  parseMcpEndpointPath,
  parseRawMcpRoute,
} from "../core/mcp-path.mjs";
import {
  SESSION_COOKIE_NAME,
  buildSetSessionCookieHeader,
  checkSpoofedHeader,
  createSessionCookieValue,
  parseCookies,
  resolveRequestActor,
} from "./auth.mjs";
import { handleApprovalLinkRequest } from "./approval-page.mjs";
import {
  enrichStateSnapshot as enrichStateSnapshotView,
  formatAgentsPublicList as formatAgentsPublicListView,
} from "./state-views.mjs";
import {
  MAX_JSON_BODY_BYTES,
  REPO_ROOT,
  WEB_ROOT,
  readRawBody,
  sendError,
  sendJson,
  serveStaticFile,
} from "./routes/helpers.mjs";
import { handlePublicAuthRoutes } from "./routes/public-auth.mjs";
import { handleAuthAdminRoutes } from "./routes/auth-admin.mjs";
import { handleControllerRoutes } from "./routes/controllers.mjs";
import { handleWorkflowRoutes } from "./routes/workflows.mjs";
import { handleScheduleRoutes } from "./routes/schedules.mjs";
import { handleDeviceRoutes } from "./routes/devices.mjs";
import { handleAgentRoutes } from "./routes/agents.mjs";
import { handleTaskRoutes } from "./routes/tasks.mjs";
import { handleFileRoutes } from "./routes/files.mjs";
import { createHookRouteHandler } from "./routes/hooks.mjs";
import { handleOAuthRoutes } from "./routes/oauth.mjs";
import { handleLocalNodeRoutes } from "./routes/local-node.mjs";
import { handleOwnerJoinCodeRoutes, handlePublicJoinRoutes } from "./routes/join-codes.mjs";
import { handleMigrationRoutes } from "./routes/migration.mjs";
import { JoinCodeService } from "../core/join-codes.mjs";
import {
  LOOPBACK_LOGIN_QUERY,
  checkStrictLocalControlRequest,
  createLoopbackLoginIssuer,
  deriveLocalCsrfToken,
  verifySameOriginCsrf,
} from "./loopback-login.mjs";

const LOCAL_NODE_WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const ALLOWED_LOGIN_NEXT = new Map([["local-node", "/#local-node"]]);

function checkCookieWriteCsrf(req, getHubUrl) {
  const rawOrigin = req?.headers?.origin !== undefined ? String(req.headers.origin).trim() : "";
  const rawSecFetchSite = req?.headers?.["sec-fetch-site"] !== undefined
    ? String(req.headers["sec-fetch-site"]).trim().toLowerCase()
    : "";

  if (rawSecFetchSite && rawSecFetchSite !== "same-origin" && rawSecFetchSite !== "none") {
    return { ok: false, error: "拒绝跨站写请求（Sec-Fetch-Site 不允许）" };
  }

  if (rawOrigin) {
    let parsedOrigin;
    try {
      parsedOrigin = new URL(rawOrigin);
    } catch {
      return { ok: false, error: "拒绝非法 Origin 的写请求" };
    }
    if (parsedOrigin.origin === "null") {
      return { ok: false, error: "拒绝 null Origin 的写请求" };
    }
    const allowedOrigins = new Set();
    const host = String(req?.headers?.host || "").trim();
    if (host) {
      const fwdProto = String(req?.headers?.["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
      const proto = req?.socket?.encrypted || fwdProto === "https" ? "https" : "http";
      try {
        allowedOrigins.add(new URL(`${proto}://${host}`).origin.toLowerCase());
      } catch {}
      // 反代终止 TLS 但未透传 X-Forwarded-Proto 时，浏览器同源写请求会带 Sec-Fetch-Site: same-origin
      // 且 Origin 为 https://<Host>；该头为浏览器禁止脚本伪造头，仅允许精确 Host 匹配。
      if (rawSecFetchSite === "same-origin" && parsedOrigin.protocol === "https:") {
        try {
          allowedOrigins.add(new URL(`https://${host}`).origin.toLowerCase());
        } catch {}
      }
    }
    const hubUrl = typeof getHubUrl === "function" ? String(getHubUrl() || "").trim() : "";
    if (hubUrl) {
      try {
        allowedOrigins.add(new URL(hubUrl).origin.toLowerCase());
      } catch {}
    }
    if (!allowedOrigins.has(parsedOrigin.origin.toLowerCase())) {
      return { ok: false, error: "拒绝跨源写请求（Origin 与当前服务不匹配）" };
    }
  }
  return { ok: true };
}

function isJsonRpcProtocolError(rpcRes) {
  if (!rpcRes || typeof rpcRes !== "object" || Array.isArray(rpcRes)) return false;
  const code = rpcRes.error?.code;
  return code === -32700 || code === -32600 || code === -32601 || code === -32602;
}

function sendMcpUnauthorized(req, res, getHubUrl, { invalidToken = false, agentId = "" } = {}) {
  const origin = resolveOAuthOrigin(req, getHubUrl);
  const resourceMetaUrl = buildProtectedResourceMetadataUrl(origin, agentId);
  const wwwAuth = invalidToken
    ? `Bearer realm="a2a-hub", resource_metadata="${resourceMetaUrl}", error="invalid_token"`
    : `Bearer realm="a2a-hub", resource_metadata="${resourceMetaUrl}"`;
  return sendJson(
    res,
    401,
    {
      ok: false,
      error: "unauthorized",
      message: invalidToken ? "无效的 OAuth 访问令牌" : "未登录或缺少 OAuth 2.1 Bearer Token",
    },
    { "WWW-Authenticate": wwwAuth }
  );
}

export function createHubRequestHandler({
  configDir,
  hubDeviceId = "",
  store,
  taskService,
  workflowService = null,
  broker,
  fileStore,
  webhooks,
  wakeChannels = null,
  mcpEvents = null,
  notifier,
  schedules,
  approvalLinks = null,
  feishuApproval = null,
  serverSecret = "",
  ownerToken = "",
  listen = "0.0.0.0:8787",
  hubUrlResolver = null,
  controllerPresence = null,
  oauthService = null,
  joinCodeService = null,
  migrationControl = null,
  telemetry = null,
  env = process.env,
  processEnv = process.env,
  envResolver = null,
  refreshLocalCapabilities = null,
  localNodeOpts = null,
  logger = console,
  listeningPort = null,
} = {}) {
  const getOwnerToken = () => (typeof ownerToken === "function" ? ownerToken() : String(ownerToken || ""));
  const presence = controllerPresence || new ControllerPresence();
  const oaService = oauthService || new OAuthService({
    store,
    controllerPresence: presence,
    serverSecret,
  });
  const activeJoinCodeService = joinCodeService || new JoinCodeService({
    hubDeviceId,
    serverSecret,
    store,
    broker,
    env: env || processEnv,
    envResolver,
  });
  const loopbackLogin = createLoopbackLoginIssuer();
  const handleHookRoutes = createHookRouteHandler();
  const getListeningPort = () => {
    const port = typeof listeningPort === "function" ? listeningPort() : listeningPort;
    if (Number.isInteger(port) && port > 0) return port;
    const m = /:(\d+)$/.exec(String(listen || ""));
    return m ? Number(m[1]) : 8787;
  };
  const getHubUrl = () => {
    if (typeof hubUrlResolver === "function") return String(hubUrlResolver() || "");
    return `http://127.0.0.1:${getListeningPort()}`;
  };
  const maybeLogMcpProbe = ({ req, rpcPayload = null, rpcRes = null, httpStatus = 200, startedAt = 0, mcpCtx = null }) => {
    const activeEnv = typeof envResolver === "function" ? (envResolver() || env || processEnv) : (env || processEnv);
    if (!isMcpEventsProbeEnabled(activeEnv)) return;
    const entry = buildMcpProbeEntry({
      req,
      rpcPayload,
      rpcRes,
      httpStatus,
      durationMs: startedAt > 0 ? Date.now() - startedAt : 0,
      mcpCtx,
    });
    emitMcpProbeLog(entry, logger);
  };


  const viewDeps = {
    store,
    broker,
    wakeChannels,
    mcpEvents,
    configDir,
    hubDeviceId,
    taskService,
    schedules,
    getHubUrl,
    getOwnerToken,
    notifier,
    telemetry,
    processEnv,
  };
  const enrichStateSnapshot = (now, resolvedOwnerToken) =>
    enrichStateSnapshotView(
      resolvedOwnerToken !== undefined ? { ...viewDeps, getOwnerToken: () => resolvedOwnerToken } : viewDeps,
      now
    );
  // /api/v1/state 短 TTL (500ms) 预序列化缓存：绝不以 seq 作为长缓存键；
  // DB 提交、presence 变更、broker 能力/状态变更、本机 workers.json 变化与任何写路由均立即失效，
  // 缓存仅保存不可变 UTF-8 JSON Buffer 与弱 ETag，既防可变引用污染又避免重复 JSON.stringify。
  const STATE_CACHE_TTL_MS = 500;
  const localWorkersPath = configDir ? path.join(configDir, "workers.json") : "";
  const readLocalWorkersSig = () => {
    if (!localWorkersPath) return "none";
    try {
      const st = fs.statSync(localWorkersPath);
      return `${Math.trunc(st.mtimeMs)}:${st.size}`;
    } catch (err) {
      return err?.code === "ENOENT" ? "missing" : `err:${err?.code || "unknown"}`;
    }
  };
  let stateCacheEntry = null;
  let stateCacheVersion = 0;
  const invalidateStateCache = () => {
    stateCacheVersion += 1;
    stateCacheEntry = null;
  };
  const stateCacheStats = { computes: 0, hits: 0 };
  const getCachedStatePayload = (resolvedOwnerToken) => {
    const authEnabled = Boolean(resolvedOwnerToken);
    const now = Date.now();
    const workersSig = readLocalWorkersSig();
    if (
      stateCacheEntry &&
      stateCacheEntry.version === stateCacheVersion &&
      stateCacheEntry.authEnabled === authEnabled &&
      stateCacheEntry.workersSig === workersSig &&
      now < stateCacheEntry.expiresAt
    ) {
      stateCacheStats.hits += 1;
      return stateCacheEntry;
    }
    const startVer = stateCacheVersion;
    stateCacheStats.computes += 1;
    const snap = enrichStateSnapshot(now, resolvedOwnerToken);
    const payload = { ok: true, ...snap };
    const jsonBuf = Buffer.from(JSON.stringify(payload), "utf8");
    // 基于真实响应内容摘要生成弱 ETag（排除逐毫秒递增的 now/server_time/overdue_ms/duration_ms），
    // 既能命中 304 省流，又能即时感知仅依赖时间或内存 presence 的在线状态/定时健康变化。
    const canonical = JSON.stringify(payload, (k, v) =>
      k === "now" || k === "server_time" || k === "overdue_ms" || k === "duration_ms" ? undefined : v
    );
    const digest = crypto.createHash("sha1").update(canonical).digest("hex").slice(0, 16);
    const etag = `W/"state-${snap.seq}-${digest}"`;
    const entry = {
      version: startVer,
      authEnabled,
      workersSig,
      jsonBuf,
      etag,
      expiresAt: Date.now() + STATE_CACHE_TTL_MS,
    };
    if (stateCacheVersion === startVer) {
      stateCacheEntry = entry;
    }
    return entry;
  };
  const unsubStateBroker = typeof broker?.addStateInvalidationListener === "function"
    ? broker.addStateInvalidationListener(invalidateStateCache)
    : () => {};
  const unsubStateCommit = typeof store?.addCommitListener === "function" ? store.addCommitListener(invalidateStateCache) : () => {};
  const formatAgentsPublicList = (actor, optsOrNow) => formatAgentsPublicListView(viewDeps, actor, optsOrNow);

  async function handleApi(req, res, url, preResolvedOwnerToken = undefined) {
    const method = req.method || "GET";
    const pathname = url.pathname;
    const curOwnerToken = preResolvedOwnerToken !== undefined ? preResolvedOwnerToken : getOwnerToken();

    const ctxBase = {
      req,
      res,
      url,
      method,
      pathname,
      store,
      taskService,
      workflowService,
      broker,
      fileStore,
      webhooks,
      wakeChannels,
      mcpEvents,
      notifier,
      schedules,
      serverSecret,
      feishuApproval,
      configDir,
      hubDeviceId,
      getOwnerToken: () => curOwnerToken,
      getHubUrl,
      curOwnerToken,
      enrichStateSnapshot: (now) => enrichStateSnapshot(now, curOwnerToken),
      getCachedStatePayload: () => getCachedStatePayload(curOwnerToken),
      invalidateStateCache,
      stateCacheStats,
      formatAgentsPublicList,
      controllerPresence: presence,
      oauthService: oaService,
      joinCodeService: activeJoinCodeService,
      migrationControl,
      env,
      processEnv,
      envResolver,
      refreshLocalCapabilities,
      issueLoopbackLoginCode: loopbackLogin.issue,
      getListeningPort,
    };

    const mcpRoute = parseMcpEndpointPath(pathname);
    if (mcpRoute) {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Expose-Headers", "WWW-Authenticate, Mcp-Session-Id");
      if (method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Mcp-Method, Mcp-Name, X-A2A-Node, X-A2A-Mcp-Transport, X-A2A-Mcp-Session",
          "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
          "Access-Control-Max-Age": "600",
          "Cache-Control": "no-store",
        });
        res.end();
        return;
      }
    }

    if (await handlePublicAuthRoutes(ctxBase)) return;
    if (await handlePublicJoinRoutes(ctxBase)) {
      if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") invalidateStateCache();
      return;
    }
    if (await handleHookRoutes(ctxBase)) return;

    // ---- 2. 全局鉴权与防冒充校验 ----
    const actor = resolveRequestActor(req, {
      ownerToken: curOwnerToken,
      store,
      serverSecret,
      now: oaService.now(),
      // 专属地址核对身份后才记录最近使用时间，避免错配的客户端看起来已连通。
      recordOAuthUsage: !mcpRoute?.agentId,
    });
    if (!actor.authenticated) {
      if (mcpRoute) {
        return sendMcpUnauthorized(req, res, getHubUrl, {
          invalidToken: Boolean(actor.invalidToken),
          agentId: mcpRoute.agentId,
        });
      }
      return sendError(res, 401, actor.invalidToken ? "无效的访问令牌" : "未登录或缺少 Bearer Token", "unauthorized");
    }
    if (mcpRoute && (!actor.viaOAuth || (actor.kind !== "agent" && actor.kind !== "controller"))) {
      return sendMcpUnauthorized(req, res, getHubUrl, {
        invalidToken: Boolean(req.headers.authorization),
        agentId: mcpRoute.agentId,
      });
    }
    if (mcpRoute?.kind === "agent" && (actor.kind !== "agent" || actor.id !== mcpRoute.agentId)) {
      return sendError(res, 403, "当前 OAuth 令牌与专属 MCP 路径身份不匹配", "mcp_agent_mismatch");
    }

    const spoofErr = checkSpoofedHeader(req, actor);
    if (spoofErr) {
      return sendError(res, 403, spoofErr, "impersonation_forbidden");
    }

    // 纵深隔离：OAuth Access Token 仅放行 /api/v1/mcp、合法专属 /api/v1/mcp/agents/:id 与 /api/v1/files*。
    if (actor.viaOAuth) {
      const oauthAllowed =
        Boolean(mcpRoute) ||
        pathname === "/api/v1/files" ||
        /^\/api\/v1\/files\/[a-f0-9]{16,64}(?:\/meta)?$/.test(pathname);
      if (!oauthAllowed) {
        return sendError(res, 403, "OAuth 令牌仅允许访问 MCP 与附件接口", "oauth_scope_forbidden");
      }
    }

    if (mcpRoute?.agentId) store.recordOAuthUsage(actor, oaService.now());

    const ctx = { ...ctxBase, actor };

    // ---- 2.5 原生 Streamable HTTP MCP 网关入口 (JSON-RPC 2.0，纯 OAuth 2.1) ----
    if (mcpRoute) {
      const mcpCtx = actor.kind === "controller"
        ? {
            actorKind: "controller",
            agentId: actor.id,
            role: "controller",
            agent: null,
            controller: actor.controller,
            rawActor: actor,
            telemetry: telemetry ?? null,
          }
        : {
            actorKind: "agent",
            agentId: actor.id,
            role: actor.role ?? "",
            agent: actor.agent,
            rawActor: actor,
            telemetry: telemetry ?? null,
          };
      const touchControllerPresence = (clientLabel = "") => {
        if (mcpCtx.actorKind !== "controller") return;
        const controller = mcpCtx.controller || store.getController(mcpCtx.agentId);
        presence.touch({
          controllerId: mcpCtx.agentId,
          name: controller?.name || "",
          transport: readMcpTransportHint(req),
          sessionId: readMcpSessionId(req),
          clientLabel,
        });
      };

      if (method === "GET") {
        const startedAt = Date.now();
        const accept = String(req.headers.accept || "").toLowerCase();
        // 无状态网关不提供下行 SSE。仅当 Accept 只要 text/event-stream、不含
        // application/json 时返回 405，避免纯 SSE 客户端重连。
        // Accept 含 application/json（含 `application/json, text/event-stream`）、
        // 纯 application/json 或空 Accept 时返回协议探测 JSON。
        if (accept.includes("text/event-stream") && !accept.includes("application/json")) {
          maybeLogMcpProbe({ req, httpStatus: 405, startedAt, mcpCtx });
          res.writeHead(405, {
            Allow: "POST, DELETE",
            "Cache-Control": "no-store",
          });
          res.end();
          return;
        }
        touchControllerPresence();
        maybeLogMcpProbe({ req, httpStatus: 200, startedAt, mcpCtx });
        return sendJson(res, 200, {
          ok: true,
          protocol: "mcp",
          protocolVersion: MCP_PROTOCOL_VERSION,
          serverInfo: { name: "a2a-hub", version: DAEMON_VERSION },
          actor: {
            kind: mcpCtx.actorKind,
            agent_id: mcpCtx.agentId,
            role: mcpCtx.role,
          },
        });
      }

      if (method === "DELETE") {
        const startedAt = Date.now();
        if (mcpCtx.actorKind === "controller") {
          presence.end({
            controllerId: mcpCtx.agentId,
            sessionId: readMcpSessionId(req),
            transport: readMcpTransportHint(req),
          });
        }
        maybeLogMcpProbe({ req, httpStatus: 200, startedAt, mcpCtx });
        return sendJson(res, 200, { ok: true });
      }

      if (method !== "POST") {
        res.writeHead(405, {
          Allow: "GET, POST, DELETE",
          "Cache-Control": "no-store",
        });
        res.end();
        return;
      }

      if (method === "POST") {
        const startedAt = Date.now();
        const buf = await readRawBody(req, MAX_JSON_BODY_BYTES);
        const raw = buf.toString("utf8").trim();
        let rpcPayload;
        try {
          rpcPayload = raw ? JSON.parse(raw) : null;
        } catch {
          const parseErrRes = {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" },
          };
          maybeLogMcpProbe({ req, rpcRes: parseErrRes, httpStatus: 200, startedAt, mcpCtx });
          return sendJson(res, 200, parseErrRes);
        }
        const acceptHeader = String(req.headers.accept || "").toLowerCase();
        const isSingleToolsCall =
          rpcPayload &&
          typeof rpcPayload === "object" &&
          !Array.isArray(rpcPayload) &&
          rpcPayload.method === "tools/call";
        const rawProgressToken = rpcPayload?.params?._meta?.progressToken;
        const waitSecArg = Number(rpcPayload?.params?.arguments?.wait_sec || 0);
        const wantsStreamingWait =
          acceptHeader.includes("text/event-stream") &&
          isSingleToolsCall &&
          (rawProgressToken !== undefined || (Number.isFinite(waitSecArg) && waitSecArg > 25));

        if (wantsStreamingWait) {
          req.setTimeout?.(0);
          res.setTimeout?.(0);
          req.socket?.setTimeout?.(0);
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
          });
          if (typeof res.flushHeaders === "function") res.flushHeaders();

          const ac = new AbortController();
          const onAbort = () => {
            if (!res.writableEnded) ac.abort();
          };
          req.once("close", onAbort);
          res.once("close", onAbort);

          const validProgressToken =
            typeof rawProgressToken === "string" || (typeof rawProgressToken === "number" && Number.isFinite(rawProgressToken))
              ? rawProgressToken
              : null;
          let progressSeq = 0;
          let lastProgressState = { total: undefined, message: "waiting" };
          const writeSseFrame = (obj) => {
            if (ac.signal.aborted || res.destroyed || res.writableEnded) return;
            res.write(`event: message\ndata: ${JSON.stringify(obj)}\n\n`);
          };
          const emitProgress = (ev = {}) => {
            if (ac.signal.aborted || res.destroyed || res.writableEnded) return;
            if (validProgressToken === null) {
              // 客户端未传合法 progressToken 时发送标准 SSE 注释保活，不伪造非法 progressToken
              res.write(": keepalive\n\n");
              return;
            }
            const reqProg = Number(ev.progress);
            // 严格遵守 MCP 规范：同一 progressToken 的 progress 值单调递增
            progressSeq = Number.isFinite(reqProg) && reqProg > progressSeq ? reqProg : progressSeq + 1;
            const total = Number.isFinite(Number(ev.total)) ? Number(ev.total) : lastProgressState.total;
            const message = ev.message !== undefined ? String(ev.message) : lastProgressState.message;
            lastProgressState = { total, message };
            writeSseFrame({
              jsonrpc: "2.0",
              method: "notifications/progress",
              params: {
                progressToken: validProgressToken,
                progress: progressSeq,
                ...(total !== undefined ? { total } : {}),
                ...(message ? { message } : {}),
              },
            });
          };
          const keepaliveTimer = setInterval(() => {
            emitProgress({ message: lastProgressState.message });
          }, 10_000);
          if (typeof keepaliveTimer.unref === "function") keepaliveTimer.unref();

          let rpcRes;
          let clientLabel = "";
          try {
            rpcRes = await handleMcpRpcMessage(rpcPayload, {
              ...mcpCtx,
              store,
              taskService,
              workflowService,
              broker,
              wakeChannels,
              mcpEvents,
              fileStore,
              schedules,
              notifier,
              configDir,
              processEnv,
              logger,
              hubUrlResolver: getHubUrl,
              formatAgentsPublicList,
              maxWaitSec: MAX_MCP_SSE_WAIT_SEC,
              onProgress: emitProgress,
              onClientInfo: (label) => {
                if (label) clientLabel = label;
              },
              signal: ac.signal,
            });
            if (!isJsonRpcProtocolError(rpcRes)) {
              touchControllerPresence(clientLabel);
            }
            maybeLogMcpProbe({ req, rpcPayload, rpcRes, httpStatus: 200, startedAt, mcpCtx });
            if (!ac.signal.aborted && !res.destroyed && !res.writableEnded) {
              if (rpcRes !== null) writeSseFrame(rpcRes);
              res.end();
            }
          } catch (err) {
            if (!ac.signal.aborted && !res.destroyed && !res.writableEnded) {
              writeSseFrame({
                jsonrpc: "2.0",
                id: rpcPayload?.id ?? null,
                error: { code: -32603, message: err?.message || "Internal error" },
              });
              res.end();
            }
          } finally {
            clearInterval(keepaliveTimer);
            req.off("close", onAbort);
            res.off("close", onAbort);
          }
          return;
        }

        const ac = new AbortController();
        const onAbort = () => ac.abort();
        req.once("close", onAbort);
        let rpcRes;
        let clientLabel = "";
        try {
          rpcRes = await handleMcpRpcMessage(rpcPayload, {
            ...mcpCtx,
            store,
            taskService,
            workflowService,
            broker,
            wakeChannels,
            mcpEvents,
            fileStore,
            schedules,
            notifier,
            configDir,
            processEnv,
            logger,
            hubUrlResolver: getHubUrl,
            formatAgentsPublicList,
            onClientInfo: (label) => {
              if (label) clientLabel = label;
            },
            signal: ac.signal,
          });
          // 只对合法 MCP 请求续租；顶层 JSON-RPC 协议错误与 401 / 解析失败一样不续。
          if (!isJsonRpcProtocolError(rpcRes)) {
            touchControllerPresence(clientLabel);
          }
        } finally {
          req.off("close", onAbort);
        }
        if (ac.signal.aborted || res.destroyed || res.writableEnded) return;
        if (rpcRes === null) {
          maybeLogMcpProbe({ req, rpcPayload, rpcRes: null, httpStatus: 202, startedAt, mcpCtx });
          res.writeHead(202, { "Cache-Control": "no-store" });
          res.end();
          return;
        }
        maybeLogMcpProbe({ req, rpcPayload, rpcRes, httpStatus: 200, startedAt, mcpCtx });
        return sendJson(res, 200, rpcRes);
      }
    }


    if (pathname === "/api/v1/local-node" || pathname.startsWith("/api/v1/local-node/")) {
      if (actor.kind !== "owner") {
        return sendError(res, 403, "仅机主可访问本机节点管理接口", "owner_only");
      }
      const localCheck = checkStrictLocalControlRequest(req, getListeningPort());
      if (!localCheck.ok) {
        return sendError(res, 403, localCheck.error, localCheck.reason || "local_control_forbidden");
      }
      const cookies = parseCookies(req);
      const sessionKey = cookies[SESSION_COOKIE_NAME] || curOwnerToken || "owner";
      const csrfToken = deriveLocalCsrfToken(serverSecret || curOwnerToken || "ah-local", sessionKey);
      if (LOCAL_NODE_WRITE_METHODS.has(method)) {
        const csrfCheck = verifySameOriginCsrf(req, {
          expectedOrigin: localCheck.origin,
          expectedCsrfToken: csrfToken,
        });
        if (!csrfCheck.ok) {
          return sendError(res, 403, csrfCheck.error, csrfCheck.reason || "csrf_forbidden");
        }
      }
      if (await handleLocalNodeRoutes(ctx, {
        prefix: "/api/v1/local-node",
        mode: "hub",
        getCsrfToken: () => csrfToken,
        ...(localNodeOpts || {}),
      })) {
        if (LOCAL_NODE_WRITE_METHODS.has(method)) invalidateStateCache();
        return;
      }
    }

    if (
      pathname.startsWith("/api/v1/") &&
      LOCAL_NODE_WRITE_METHODS.has(method) &&
      actor.viaCookie &&
      !req.headers.authorization &&
      !req.headers["x-a2a-token"]
    ) {
      const csrfCheck = checkCookieWriteCsrf(req, getHubUrl);
      if (!csrfCheck.ok) {
        return sendError(res, 403, csrfCheck.error, "csrf_origin_mismatch");
      }
    }

    const isWriteMethod = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
    const finalize = () => {
      if (isWriteMethod) invalidateStateCache();
    };
    if (await handleAuthAdminRoutes(ctx)) { finalize(); return; }
    if (await handleControllerRoutes(ctx)) { finalize(); return; }
    if (await handleWorkflowRoutes(ctx)) { finalize(); return; }
    if (await handleScheduleRoutes(ctx)) { finalize(); return; }
    if (await handleOwnerJoinCodeRoutes(ctx)) { finalize(); return; }
    if (await handleMigrationRoutes(ctx)) { finalize(); return; }
    if (await handleDeviceRoutes(ctx)) { finalize(); return; }
    if (await handleAgentRoutes(ctx)) { finalize(); return; }
    if (await handleTaskRoutes(ctx)) { finalize(); return; }
    if (await handleFileRoutes(ctx)) { finalize(); return; }

    return sendError(res, 404, `未知接口: ${method} ${pathname}`, "not_found");
  }

  // 嵌入模式共享 HTTP 监听器，实例关闭只能结束自己持有的响应。
  const inFlight = new Set();
  const handleRequest = async (req, res) => {
    if (disposed) return sendError(res, 503, "中台实例已关闭", "instance_closed");
    inFlight.add(res);
    res.once("close", () => inFlight.delete(res));
    res._acceptEncoding = String(req.headers["accept-encoding"] || "");
    try {
      const rawUrl = req.url || "/";
      const url = new URL(rawUrl, "http://127.0.0.1");
      const pathname = url.pathname;
      const check = parseRawMcpRoute(rawUrl, pathname);
      if (!check.ok) return sendError(res, check.status, check.message, check.code);

      // 本机一次性登录码（?login=）：核验后种入 HttpOnly 会话 Cookie，302 到干净的 /（白名单 next 仅放行 local-node）。
      if ((req.method || "GET") === "GET" && pathname === "/") {
        const loginCode = url.searchParams.get(LOOPBACK_LOGIN_QUERY);
        if (loginCode) {
          const curOwnerToken = getOwnerToken();
          if (curOwnerToken) {
            const consumed = loopbackLogin.consume(loginCode, req);
            if (consumed.ok) {
              const cookieVal = createSessionCookieValue(curOwnerToken, serverSecret);
              const nextRaw = String(url.searchParams.get("next") || "").trim();
              const targetLocation = ALLOWED_LOGIN_NEXT.get(nextRaw) || "/";
              res.writeHead(302, {
                Location: targetLocation,
                "Set-Cookie": buildSetSessionCookieHeader(req, cookieVal),
                "Cache-Control": "no-store",
              });
              res.end();
              return;
            }
          }
          // 失败、过期、非法 Host 或尚无机主口令：302 到干净的 /，剥离 ?login=。
          // 不种 Cookie，也不向远端泄露码的具体失败原因。
          res.writeHead(302, {
            Location: "/",
            "Cache-Control": "no-store",
          });
          res.end();
          return;
        }
        return serveStaticFile(res, WEB_ROOT, "index.html", req);
      }

      // 同源一键安装脚本托管（仅精确白名单匹配，无路径穿越）
      if ((req.method || "GET") === "GET" && (pathname === "/install.sh" || pathname === "/install.ps1")) {
        const scriptName = pathname === "/install.sh" ? "install.sh" : "install.ps1";
        const scriptPath = path.join(REPO_ROOT, scriptName);
        try {
          const content = fs.readFileSync(scriptPath);
          res.writeHead(200, {
            "Content-Type": "text/plain; charset=utf-8",
            "Content-Length": content.byteLength,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          });
          res.end(content);
        } catch {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not Found");
        }
        return;
      }

      // 一次性审批链接：令牌本身就是凭据，不走机主鉴权
      const approveMatch = /^\/approve\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(pathname);
      if (approveMatch) {
        await handleApprovalLinkRequest(req, res, approveMatch[1], {
          approvalLinks,
          taskService,
          store,
          url,
          configDir,
          env,
          processEnv,
        });
        return;
      }

      if (isOAuthPath(pathname)) {
        const curOwnerToken = getOwnerToken();
        if (await handleOAuthRoutes({
          req,
          res,
          url,
          method: req.method || "GET",
          pathname,
          store,
          oauthService: oaService,
          controllerPresence: presence,
          getHubUrl,
          getOwnerToken: () => curOwnerToken,
          curOwnerToken,
          serverSecret,
          configDir,
          env,
          processEnv,
        })) {
          return;
        }
      }

      if (pathname.startsWith("/api/") || pathname === "/.well-known/agent.json") {
        await handleApi(req, res, url);
        return;
      }

      if ((req.method || "GET") === "GET") {
        // 部分浏览器固定请求 /favicon.ico，不跟随 <link rel="icon">，复用 PNG 避免 404
        if (pathname === "/favicon.ico") return serveStaticFile(res, WEB_ROOT, "favicon-32.png", req);
        return serveStaticFile(res, WEB_ROOT, pathname, req);
      }

      sendError(res, 404, "Not Found", "not_found");
    } catch (err) {
      const status = Number(err?.statusCode) || 500;
      const code = err?.code || "internal_error";
      sendError(res, status, err?.message || "服务器内部错误", code, err);
    }
  };

  let disposed = false;
  const dispose = ({ exemptResponses = null } = {}) => {
    if (disposed) return;
    disposed = true;
    for (const res of inFlight) {
      if (exemptResponses && exemptResponses.has(res)) continue;
      if (res.destroyed || res.writableEnded) continue;
      if (!res.headersSent) sendError(res, 503, "中台实例已关闭", "instance_closed");
      else res.end();
    }
    inFlight.clear();
    unsubStateBroker();
    unsubStateCommit();
    stateCacheEntry = null;
  };
  return { handleRequest, dispose, listen, enrichStateSnapshot, issueLoopbackLoginCode: loopbackLogin.issue, controllerPresence: presence, oauthService: oaService, joinCodeService: activeJoinCodeService };
}

export function startHubHttpServer(deps = {}) {
  let server;
  const handler = createHubRequestHandler({ ...deps, listeningPort: () => server?.address()?.port });
  server = http.createServer(handler.handleRequest);
  // 关闭全局 requestTimeout 以允许大/慢迁移包流式上传；常规接口由 readRawBody 90s 超时兜底。
  server.requestTimeout = 0;
  server.keepAliveTimeout = 65_000;
  // headersTimeout 须严格大于 keepAliveTimeout，避免与 Railway/Envoy 等上游代理长连接复用竞态触发 502。
  server.headersTimeout = 66_000;
  server.once("close", handler.dispose);
  return { ...handler, server };
}
