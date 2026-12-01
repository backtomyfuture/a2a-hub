// Hub 统一 HTTP 网关（REST + Longpoll + Web 控制台静态资源）。
// 所有业务状态写入都经由 TaskService / HubStore 单事务落库，并在提交后唤醒挂起的长轮询连接。

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import {
  DAEMON_VERSION,
  KNOWN_CLIS,
  controlKeysIn,
  detectDefaultModel,
  discoverLocalWorkers,
  loadAppEnv,
  loadWorkersJson,
  mergeDiscoveredWorkers,
  resolveSpecBinary,
  sanitizeSlug,
  saveWorkersJson,
  writeLockedAppEnvVars,
} from "../core/config.mjs";
import { resolveApprovalSettings } from "../core/approval-links.mjs";
import { DEFAULT_TIMEZONE } from "../core/cron.mjs";
import { normalizePlaybookSteps, resetBuiltinPlaybook, suggestAgentsForPlaybook } from "../core/playbooks.mjs";
import { buildDispatchWarnings, buildHubBrief, getAgentQueueDepthMap } from "../core/hub-health.mjs";
import { shellQuote } from "../core/receipt.mjs";
import { randomId } from "../store/db.mjs";
import {
  MCP_PROTOCOL_VERSION,
  handleMcpRpcMessage,
  presentThreadForReader,
  resolveMcpActorContext,
} from "../core/mcp-server.mjs";
import {
  buildAgentMcpOnboarding,
  buildAgentOnboardingPrompt,
  buildDeviceJoinCommands,
  findTemplate,
  loadAgentTemplates,
} from "../core/templates.mjs";
import { validateWebhookUrl } from "../core/webhooks.mjs";
import {
  actorCanAccessFile,
  actorCanControlTaskAsSender,
  actorCanOperateTaskAsWorker,
  actorCanReadTask,
  actorCanSeeTask,
  buildSetSessionCookieHeader,
  checkSpoofedHeader,
  createSessionCookieValue,
  deviceOwnsAgent,
  resolveRequestActor,
  timingSafeEqualStr,
} from "./auth.mjs";
import { handleApprovalLinkRequest } from "./approval-page.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const WEB_ROOT = path.resolve(REPO_ROOT, "src", "web");
const SKILLS_ROOT = path.resolve(REPO_ROOT, "skills");

const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

const MIME_BY_EXT = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const COMPRESSIBLE_EXTS = new Set([".html", ".css", ".js", ".mjs", ".json", ".svg"]);
const GZIP_MIN_BYTES = 1024;

function acceptsGzip(res) {
  return /\bgzip\b/i.test(String(res?._acceptEncoding || ""));
}

function sendJson(res, status, data, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(data);
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  };
  if (body.length >= GZIP_MIN_BYTES && acceptsGzip(res)) {
    const gz = zlib.gzipSync(Buffer.from(body, "utf8"), { level: 6 });
    headers["Content-Encoding"] = "gzip";
    headers["Vary"] = "Accept-Encoding";
    headers["Content-Length"] = gz.byteLength;
    res.writeHead(status, headers);
    res.end(gz);
    return;
  }
  res.writeHead(status, headers);
  res.end(body);
}

function sendError(res, status, message, code = "error") {
  sendJson(res, status, { ok: false, error: code, message });
}

function readRawBody(req, maxBytes = MAX_JSON_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error("请求体过大");
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJsonBody(req) {
  const buf = await readRawBody(req, MAX_JSON_BODY_BYTES);
  const raw = buf.toString("utf8").trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      const err = new Error("请求体必须是 JSON 对象");
      err.statusCode = 400;
      throw err;
    }
    return parsed;
  } catch (err) {
    if (err.statusCode) throw err;
    const parseErr = new Error("JSON 解析失败");
    parseErr.statusCode = 400;
    throw parseErr;
  }
}

function serveStaticFile(res, rootDir, relPath) {
  const safeRel = String(relPath || "").replace(/^\/+/, "");
  const fullPath = path.resolve(rootDir, safeRel);
  if (!fullPath.startsWith(rootDir + path.sep) && fullPath !== rootDir) {
    sendError(res, 403, "Forbidden", "forbidden");
    return;
  }
  let stat;
  try {
    stat = fs.statSync(fullPath);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return;
  }
  if (!stat.isFile()) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return;
  }
  const ext = path.extname(fullPath).toLowerCase();
  const contentType = MIME_BY_EXT[ext] || "application/octet-stream";
  const headers = {
    "Content-Type": contentType,
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
  };
  if (COMPRESSIBLE_EXTS.has(ext) && stat.size >= GZIP_MIN_BYTES && acceptsGzip(res)) {
    const gz = zlib.gzipSync(fs.readFileSync(fullPath), { level: 6 });
    headers["Content-Encoding"] = "gzip";
    headers["Vary"] = "Accept-Encoding";
    headers["Content-Length"] = gz.byteLength;
    res.writeHead(200, headers);
    res.end(gz);
    return;
  }
  res.writeHead(200, headers);
  fs.createReadStream(fullPath).pipe(res);
}

export function startHubHttpServer({
  configDir,
  hubDeviceId = "",
  store,
  taskService,
  workflowService = null,
  broker,
  fileStore,
  webhooks,
  notifier,
  schedules,
  approvalLinks = null,
  feishuApproval = null,
  approvalPublicKey = "",
  approvalPrivateKey = null,
  ownerToken = "",
  listen = "0.0.0.0:8787",
  hubUrlResolver = null,
} = {}) {
  const getOwnerToken = () => (typeof ownerToken === "function" ? ownerToken() : String(ownerToken || ""));
  const loggedDeprecatedKit = new Set();
  const getHubUrl = () => {
    if (typeof hubUrlResolver === "function") return String(hubUrlResolver() || "");
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 8787;
    return `http://127.0.0.1:${port}`;
  };

  function enrichStateSnapshot(now = Date.now()) {
    const devicesRaw = store.listDevices();
    const agentsRaw = store.listAgents();
    const devMap = new Map(devicesRaw.map((d) => [d.id, d]));
    const localWorkerMap = new Map(
      (loadWorkersJson(configDir) || []).filter((w) => w && w.key).map((w) => [String(w.key), w])
    );

    const devices = devicesRaw.map((d) => {
      const devAgents = agentsRaw.filter((a) => a.device_id === d.id);
      return {
        ...d,
        is_local: Boolean(hubDeviceId && d.id === hubDeviceId),
        online: broker.isDeviceOnline(d, now),
        connected: broker.isDeviceConnected(d.id),
        worker_count: devAgents.length,
        active_count: devAgents.filter((a) => Boolean(a.active_task_id)).length,
      };
    });

    const agents = agentsRaw.map((a) => {
      const dev = a.device_id ? devMap.get(a.device_id) : null;
      const isLocalWorker = Boolean(hubDeviceId && a.kind === "device-worker" && a.device_id === hubDeviceId);
      const localCfg = isLocalWorker ? localWorkerMap.get(a.worker_key) : null;
      return {
        ...a,
        device_name: dev?.name || "",
        is_local_worker: isLocalWorker,
        ...(localCfg
          ? {
              worker_config: {
                command: localCfg.command || "",
                resume_command: localCfg.resume_command || "",
                cwd: localCfg.cwd || "",
                model_flag: localCfg.model_flag || "",
                timeout_sec: Number(localCfg.timeout_sec || 600),
              },
            }
          : {}),
        online: broker.isAgentOnline(a, devMap, now),
        connected: a.kind === "device-worker" && a.device_id ? broker.isDeviceConnected(a.device_id) : broker.isAgentConnected(a.id),
      };
    });

    const tasks = store.listTasks({ limit: 300, summaryOnly: true });
    const threads = taskService.listThreads({ limit: 200, includeTasks: false });
    const pendingActions = tasks.filter((t) => t.state === "auth-required" || t.state === "input-required").map((t) => {
      const full = store.getTask(t.id);
      return {
        ...t,
        attachments: full?.attachments || [],
        messages: store.listMessages(t.id),
      };
    });
    const scheduleList = schedules ? schedules.listWithStatus(null, now) : [];
    const playbooks =
      typeof store.listPlaybooks === "function"
        ? store.listPlaybooks().map((p) => ({
            ...p,
            suggested_agents: suggestAgentsForPlaybook(p, agents),
          }))
        : [];
    const rawWorkflowRuns = typeof store.listWorkflowRuns === "function" ? store.listWorkflowRuns({ limit: 60 }) : [];
    const workflowRuns = rawWorkflowRuns.map((r) => {
      const curIdx = Number(r.current_step_index ?? 0);
      const steps = Array.isArray(r.steps) ? r.steps : [];
      return {
        id: r.id,
        context_id: r.context_id,
        playbook_id: r.playbook_id ?? null,
        playbook_name: r.playbook_name || "",
        title: r.title,
        status: r.status,
        current_step_index: curIdx,
        total_steps: steps.length,
        current_step_name: steps[curIdx]?.name || "",
        created_at: r.created_at,
        updated_at: r.updated_at,
      };
    });

    // 独立按待确认/受阻状态查询，避免最近已完成的大量历史 run 把待处理卡片挤出前 60 条窗口
    const confirmRuns =
      typeof store.listWorkflowRuns === "function"
        ? store.listWorkflowRuns({ states: ["waiting_confirm", "paused_error"], limit: 60 })
        : [];
    const confirmTaskIds = [
      ...new Set(
        confirmRuns.flatMap((r) => {
          const curState = r.step_states?.[r.current_step_index];
          return Array.isArray(curState?.task_ids) ? curState.task_ids : [];
        })
      ),
    ];
    const confirmTaskMap = new Map();
    if (confirmTaskIds.length) {
      const ph = confirmTaskIds.map(() => "?").join(",");
      const rows = store.db.prepare(`SELECT * FROM tasks WHERE id IN (${ph})`).all(...confirmTaskIds);
      for (const row of rows) {
        const parsedReceipt = (() => {
          try {
            return row.receipt_json ? JSON.parse(row.receipt_json) : null;
          } catch {
            return null;
          }
        })();
        const parsedAtts = (() => {
          try {
            return JSON.parse(row.attachments_json || "[]");
          } catch {
            return [];
          }
        })();
        confirmTaskMap.set(row.id, {
          id: row.id,
          to_agent_id: row.to_agent_id,
          state: row.state,
          receipt: parsedReceipt,
          error_message: row.error_message || null,
          attachments: Array.isArray(parsedAtts) ? parsedAtts : [],
        });
      }
    }

    const pendingConfirms = confirmRuns.map((r) => {
      const curIdx = Number(r.current_step_index ?? 0);
      const curState = r.step_states?.[curIdx] || null;
      const stepTasks = (curState?.task_ids || [])
        .map((id) => confirmTaskMap.get(id))
        .filter(Boolean)
        .map((t) => {
          const rawText = String(t.receipt?.text || "");
          const truncatedText = rawText.length > 2400 ? rawText.slice(0, 2400) : rawText;
          return {
            id: t.id,
            to_agent_id: t.to_agent_id,
            state: t.state,
            receipt: t.receipt
              ? {
                  summary: String(t.receipt.summary || "").slice(0, 600),
                  text: truncatedText,
                  ...(rawText.length > 2400 ? { text_truncated: true } : {}),
                  attachments: t.receipt.attachments || [],
                }
              : null,
            error_message: t.error_message || null,
            attachments: t.attachments || [],
          };
        });
      return {
        id: r.id,
        context_id: r.context_id,
        playbook_id: r.playbook_id ?? null,
        playbook_name: r.playbook_name || "",
        title: r.title,
        status: r.status,
        current_step_index: curIdx,
        error_message: r.error_message || null,
        updated_at: r.updated_at,
        created_at: r.created_at,
        steps: (r.steps || []).map((s) => ({ key: s.key, name: s.name, mode: s.mode, agents: s.agents })),
        step_states: (r.step_states || []).map((ss, idx) => ({
          index: ss.index ?? idx,
          key: ss.key,
          name: ss.name,
          status: ss.status,
          round: ss.round || 0,
          task_ids: ss.task_ids || [],
          error: ss.error || "",
          ...(idx === curIdx && ss.summary ? { summary: String(ss.summary).slice(0, 2400) } : {}),
        })),
        step_tasks: stepTasks,
      };
    });

    return {
      seq: broker.currentSeq(),
      version: DAEMON_VERSION,
      hub_url: getHubUrl(),
      hub_device_id: hubDeviceId,
      hub_timezone: schedules ? schedules.defaultTimezone() : DEFAULT_TIMEZONE,
      public_key: approvalPublicKey,
      auth_required: Boolean(getOwnerToken()),
      notifier: notifier ? notifier.configuredChannels() : {},
      devices,
      agents,
      tasks,
      threads,
      pending_actions: pendingActions,
      playbooks,
      workflow_runs: workflowRuns,
      pending_confirms: pendingConfirms,
      schedules: scheduleList,
    };
  }

  function formatAgentsPublicList(actor, optsOrNow = Date.now()) {
    const opts = typeof optsOrNow === "object" && optsOrNow !== null ? optsOrNow : { now: optsOrNow };
    const now = Number(opts.now || Date.now());
    const devicesRaw = store.listDevices();
    const devMap = new Map(devicesRaw.map((d) => [d.id, d]));
    const queueMap = getAgentQueueDepthMap(store);
    const list = store.listAgents().map((a) => {
      const dev = a.device_id ? devMap.get(a.device_id) : null;
      const online = broker.isAgentOnline(a, devMap, now);
      const queue_depth = Number(queueMap.get(a.id) || 0);
      const base = {
        id: a.id,
        kind: a.kind,
        device_id: a.device_id,
        device_name: dev?.name || "",
        worker_key: a.worker_key,
        name: a.name,
        role: a.role,
        platform: a.platform,
        summary: a.summary,
        skills: a.skills,
        tools: a.tools,
        models: a.models,
        default_model: a.default_model,
        transport: a.transport,
        enabled: a.enabled,
        online,
        queue_depth,
        active_task_id: a.active_task_id,
        last_seen_at: a.last_seen_at,
      };
      if (actor.kind === "owner") {
        return {
          ...a,
          device_name: dev?.name || "",
          online,
          queue_depth,
        };
      }
      return base;
    });
    return list.filter((a) => {
      if (opts.onlyEnabled && !a.enabled) return false;
      if (opts.onlyOnline && !a.online) return false;
      return true;
    });
  }

  async function handleApi(req, res, url) {
    const method = req.method || "GET";
    const pathname = url.pathname;
    const curOwnerToken = getOwnerToken();

    // ---- 1. 免鉴权探针与会话状态检查 ----
    if (method === "GET" && pathname === "/api/v1/health") {
      return sendJson(res, 200, {
        ok: true,
        version: DAEMON_VERSION,
        seq: broker.currentSeq(),
        auth_required: Boolean(curOwnerToken),
      });
    }

    if (method === "GET" && pathname === "/.well-known/agent.json") {
      return sendJson(res, 200, {
        name: "a2a-hub",
        version: DAEMON_VERSION,
        protocol: "a2a-hub-v2",
        approval_public_key: approvalPublicKey,
        auth_required: Boolean(curOwnerToken),
      });
    }

    if (method === "GET" && pathname === "/api/v1/auth/session") {
      const actor = resolveRequestActor(req, {
        ownerToken: curOwnerToken,
        store,
        approvalPrivateKey,
      });
      return sendJson(res, 200, {
        ok: true,
        authenticated: actor.authenticated && actor.kind === "owner",
        auth_required: Boolean(curOwnerToken),
        actor_kind: actor.kind,
      });
    }

    if (method === "POST" && pathname === "/api/v1/auth/login") {
      if (!curOwnerToken) {
        return sendJson(res, 200, { ok: true, authenticated: true, open: true });
      }
      const body = await readJsonBody(req);
      const token = String(body.token || "").trim();
      if (!token || !timingSafeEqualStr(token, curOwnerToken)) {
        return sendError(res, 401, "机主密钥不正确", "invalid_credentials");
      }
      const cookieVal = createSessionCookieValue(curOwnerToken, approvalPrivateKey);
      return sendJson(
        res,
        200,
        { ok: true, authenticated: true },
        { "Set-Cookie": buildSetSessionCookieHeader(req, cookieVal) }
      );
    }

    if (method === "POST" && pathname === "/api/v1/auth/logout") {
      return sendJson(
        res,
        200,
        { ok: true },
        { "Set-Cookie": buildSetSessionCookieHeader(req, "", { clear: true }) }
      );
    }

    // ---- 2. 全局鉴权与防冒充校验 ----
    const actor = resolveRequestActor(req, {
      ownerToken: curOwnerToken,
      store,
      approvalPrivateKey,
      allowQueryToken: pathname === "/api/v1/mcp",
    });
    if (!actor.authenticated) {
      return sendError(res, 401, actor.invalidToken ? "无效的访问令牌" : "未登录或缺少 Bearer Token", "unauthorized");
    }
    const spoofErr = checkSpoofedHeader(req, actor);
    if (spoofErr) {
      return sendError(res, 403, spoofErr, "impersonation_forbidden");
    }

    const requireOwner = () => {
      if (actor.kind !== "owner") {
        sendError(res, 403, "仅机主可访问此接口", "owner_required");
        return false;
      }
      return true;
    };

    // ---- 2.5 原生 Streamable HTTP MCP 网关入口 (JSON-RPC 2.0) ----
    if (pathname === "/api/v1/mcp") {
      const requestedAgentId = req.headers["x-a2a-node"] || url.searchParams.get("agent") || "";
      const requestedRole = req.headers["x-a2a-role"] || url.searchParams.get("role") || "";
      const mcpCtx = resolveMcpActorContext(actor, store, {
        requestedAgentId,
        requestedRole,
      });

      if (method === "GET") {
        const accept = String(req.headers.accept || "").toLowerCase();
        // 无状态网关不提供下行 SSE。仅当 Accept 只要 text/event-stream、不含
        // application/json 时返回 405，避免纯 SSE 客户端重连。
        // Accept 含 application/json（含 `application/json, text/event-stream`）、
        // 纯 application/json 或空 Accept 时返回协议探测 JSON。
        if (accept.includes("text/event-stream") && !accept.includes("application/json")) {
          res.writeHead(405, {
            Allow: "POST, DELETE",
            "Cache-Control": "no-store",
          });
          res.end();
          return;
        }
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
        const buf = await readRawBody(req, MAX_JSON_BODY_BYTES);
        const raw = buf.toString("utf8").trim();
        let rpcPayload;
        try {
          rpcPayload = raw ? JSON.parse(raw) : null;
        } catch {
          return sendJson(res, 200, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" },
          });
        }
        const ac = new AbortController();
        const onAbort = () => ac.abort();
        req.once("close", onAbort);
        let rpcRes;
        try {
          rpcRes = await handleMcpRpcMessage(rpcPayload, {
            ...mcpCtx,
            store,
            taskService,
            workflowService,
            broker,
            fileStore,
            schedules,
            hubUrlResolver: getHubUrl,
            formatAgentsPublicList,
            signal: ac.signal,
          });
        } finally {
          req.off("close", onAbort);
        }
        if (ac.signal.aborted || res.destroyed || res.writableEnded) return;
        if (rpcRes === null) {
          res.writeHead(202, { "Cache-Control": "no-store" });
          res.end();
          return;
        }
        return sendJson(res, 200, rpcRes);
      }
    }

    // ---- 3. Web 控制台状态与长轮询 ----
    if (method === "GET" && pathname === "/api/v1/status/brief") {
      if (actor.kind !== "owner" && (actor.kind !== "agent" || actor.role !== "leader")) {
        return sendError(res, 403, "仅机主或 Leader Agent 可查看中台健康简报", "leader_required");
      }
      if (actor.kind === "agent") store.touchAgentSeen(actor.id);
      return sendJson(res, 200, buildHubBrief({ store, broker, schedules, hubUrlResolver: getHubUrl }));
    }

    if (method === "GET" && pathname === "/api/v1/state") {
      if (!requireOwner()) return;
      return sendJson(res, 200, { ok: true, ...enrichStateSnapshot() });
    }

    if (method === "GET" && pathname === "/api/v1/poll") {
      if (!requireOwner()) return;
      const since = Number(url.searchParams.get("since") || 0);
      const timeout = Number(url.searchParams.get("timeout") || 30);
      const ac = new AbortController();
      const onAbort = () => ac.abort();
      req.once("close", onAbort);
      let resWait;
      try {
        resWait = await broker.waitForChange({
          scope: "web",
          sinceSeq: since,
          timeoutSec: timeout,
          signal: ac.signal,
        });
      } finally {
        req.off("close", onAbort);
      }
      if (resWait.aborted || ac.signal.aborted || res.destroyed || res.writableEnded) return;
      return sendJson(res, 200, { ok: true, ...resWait });
    }

    // ---- 4. Skills 与脚本套件 ----
    if (method === "GET" && pathname === "/api/v1/skills") {
      const names = ["ah", "ah-inbox", "a2a-leader", "a2a-worker"].filter((n) =>
        fs.existsSync(path.join(SKILLS_ROOT, n, "SKILL.md"))
      );
      return sendJson(res, 200, { ok: true, skills: names });
    }

    let m = /^\/api\/v1\/skills\/([A-Za-z0-9._-]+)$/.exec(pathname);
    if (method === "GET" && m) {
      const skillFile = path.resolve(SKILLS_ROOT, m[1], "SKILL.md");
      if (!skillFile.startsWith(SKILLS_ROOT + path.sep) || !fs.existsSync(skillFile)) {
        return sendError(res, 404, "Skill 不存在", "not_found");
      }
      const md = fs.readFileSync(skillFile, "utf8");
      res.writeHead(200, {
        "Content-Type": "text/markdown; charset=utf-8",
        "Cache-Control": "no-cache",
      });
      res.end(md);
      return;
    }

    m = /^\/api\/v1\/kit\/(a2a_check\.(?:py|sh))$/.exec(pathname);
    if (method === "GET" && m) {
      const kitPath = path.resolve(SKILLS_ROOT, "a2a-check", m[1]);
      if (!kitPath.startsWith(SKILLS_ROOT + path.sep) || !fs.existsSync(kitPath)) {
        return sendError(res, 404, "脚本不存在", "not_found");
      }
      // 保留老节点兼容并记录弃用观测日志（按文件+调用方去重限频，避免旧轮询节点刷屏），确认存量无访问后再下线
      const kitWarnKey = `${m[1]}:${actor.kind}:${actor.id || "-"}`;
      if (!loggedDeprecatedKit.has(kitWarnKey)) {
        loggedDeprecatedKit.add(kitWarnKey);
        console.warn?.(`[a2a-hub] deprecated /api/v1/kit/${m[1]} accessed by ${actor.kind}:${actor.id || "-"}`);
      }
      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-cache",
        Deprecation: "true",
      });
      res.end(fs.readFileSync(kitPath, "utf8"));
      return;
    }

    // ---- 5. Templates & Settings & Notifier（仅机主） ----
    if (method === "GET" && pathname === "/api/v1/templates") {
      if (!requireOwner()) return;
      return sendJson(res, 200, { ok: true, templates: loadAgentTemplates(configDir) });
    }

    // ---- 5.5 Playbooks（场景协作模板）与 WorkflowRuns（横纵协作流） ----
    if (method === "GET" && pathname === "/api/v1/playbooks") {
      if (actor.kind === "device") return sendError(res, 403, "电脑宿主凭据不可读取协作模板", "forbidden");
      if (actor.kind === "agent" && actor.role !== "leader") {
        return sendError(res, 403, "仅总管 Agent (Leader) 或机主可查看场景协作模板", "leader_required");
      }
      const allAgents = formatAgentsPublicList(actor);
      const list = store.listPlaybooks().map((p) => ({
        ...p,
        suggested_agents: suggestAgentsForPlaybook(p, allAgents),
      }));
      return sendJson(res, 200, { ok: true, playbooks: list });
    }

    if (method === "POST" && pathname === "/api/v1/playbooks") {
      if (!requireOwner()) return;
      const body = await readJsonBody(req);
      const name = String(body.name || "").trim();
      if (!name) return sendError(res, 400, "请填写模板名称 name", "missing_name");
      const steps = normalizePlaybookSteps(body.steps);
      let id = sanitizeSlug(body.id || name, "playbook");
      if (body.id && store.getPlaybook(id)) {
        return sendError(res, 409, `模板 ID 已存在: ${id}`, "already_exists");
      }
      if (!body.id && store.getPlaybook(id)) {
        id = `${id}-${randomId().slice(0, 6)}`;
      }
      const playbook = store.upsertPlaybook({
        id,
        name,
        icon: String(body.icon || "✨").trim().slice(0, 16),
        category: String(body.category || "custom").trim().slice(0, 40),
        description: String(body.description || "").trim(),
        builtin: false,
        steps,
      });
      return sendJson(res, 201, { ok: true, playbook });
    }

    m = /^\/api\/v1\/playbooks\/([A-Za-z0-9._-]+)\/reset$/.exec(pathname);
    if (method === "POST" && m) {
      if (!requireOwner()) return;
      const playbook = resetBuiltinPlaybook(store, m[1]);
      if (!playbook) return sendError(res, 404, "仅内置场景模板支持恢复默认", "not_found");
      return sendJson(res, 200, { ok: true, playbook });
    }

    m = /^\/api\/v1\/playbooks\/([A-Za-z0-9._-]+)$/.exec(pathname);
    if (m) {
      const playbookId = m[1];
      if (method === "PUT") {
        if (!requireOwner()) return;
        const existing = store.getPlaybook(playbookId);
        if (!existing) return sendError(res, 404, "模板不存在", "not_found");
        const body = await readJsonBody(req);
        const steps = body.steps !== undefined ? normalizePlaybookSteps(body.steps) : existing.steps;
        const playbook = store.upsertPlaybook({
          id: existing.id,
          name: body.name !== undefined ? String(body.name).trim() || existing.name : existing.name,
          icon: body.icon !== undefined ? String(body.icon).trim().slice(0, 16) : existing.icon,
          category: body.category !== undefined ? String(body.category).trim().slice(0, 40) : existing.category,
          description: body.description !== undefined ? String(body.description).trim() : existing.description,
          builtin: existing.builtin,
          steps,
        });
        return sendJson(res, 200, { ok: true, playbook });
      }
      if (method === "DELETE") {
        if (!requireOwner()) return;
        const ok = store.deletePlaybook(playbookId);
        if (!ok) return sendError(res, 404, "模板不存在", "not_found");
        return sendJson(res, 200, { ok: true });
      }
    }

    if (pathname === "/api/v1/workflows/runs") {
      if (actor.kind === "device") return sendError(res, 403, "电脑宿主凭据不可访问协作流", "forbidden");
      if (method === "GET") {
        const runs = store.listWorkflowRuns({
          status: url.searchParams.get("status") || undefined,
          context_id: url.searchParams.get("context_id") || undefined,
          from_node: actor.kind === "agent" ? actor.id : undefined,
          limit: Number(url.searchParams.get("limit") || 60),
        });
        return sendJson(res, 200, { ok: true, runs });
      }
      if (method === "POST") {
        if (actor.kind === "agent" && actor.role !== "leader") {
          return sendError(res, 403, "仅总管 Agent (Leader) 或机主可发起协作流程", "leader_required");
        }
        if (!workflowService) return sendError(res, 500, "WorkflowService 未就绪", "no_workflow_service");
        const body = await readJsonBody(req);
        const requestedFrom = String(body.from_node || body.from || "").trim();
        if (actor.kind === "agent" && requestedFrom && requestedFrom !== actor.id) {
          return sendError(res, 403, `禁止伪造任务发起方 (${requestedFrom})`, "impersonation_forbidden");
        }
        const fromNode = actor.kind === "agent" ? actor.id : requestedFrom || "owner";
        const resRun = workflowService.startRun({
          fromNode,
          playbookId: body.playbook_id || null,
          title: body.title || "",
          goalText: body.goal_text ?? body.goal ?? body.input_text ?? body.prompt ?? "",
          steps: Array.isArray(body.steps) ? body.steps : null,
          stepAgents: body.step_agents && typeof body.step_agents === "object" ? body.step_agents : {},
          skipSteps: Array.isArray(body.skip_steps) ? body.skip_steps : [],
          attachments: Array.isArray(body.attachments) ? body.attachments : [],
          actor,
          contextId: body.context_id || "",
          priority: body.priority,
        });
        return sendJson(res, 201, { ok: true, ...resRun });
      }
    }

    m = /^\/api\/v1\/workflows\/runs\/([A-Za-z0-9._-]+)$/.exec(pathname);
    if (method === "GET" && m) {
      if (actor.kind === "device") return sendError(res, 403, "电脑宿主凭据不可访问协作流", "forbidden");
      const run = store.getWorkflowRun(m[1]);
      if (!run) return sendError(res, 404, "协作流程不存在", "not_found");
      if (actor.kind === "agent" && run.from_node !== actor.id) {
        return sendError(res, 403, "无权查看其他发起方的协作流程", "forbidden");
      }
      const tasks = store.listTasks({ run_id: run.id, order: "asc", limit: 200 });
      return sendJson(res, 200, { ok: true, run, workflow_run: run, tasks });
    }

    m = /^\/api\/v1\/workflows\/runs\/([A-Za-z0-9._-]+)\/(confirm|send-back|retry|skip|cancel)$/.exec(pathname);
    if (method === "POST" && m) {
      if (!workflowService) return sendError(res, 500, "WorkflowService 未就绪", "no_workflow_service");
      const [, runId, action] = m;
      const body = await readJsonBody(req);
      if (action === "cancel") {
        const existing = store.getWorkflowRun(runId);
        if (!existing) return sendError(res, 404, "协作流程不存在", "not_found");
        if (actor.kind !== "owner" && (actor.kind !== "agent" || existing.from_node !== actor.id)) {
          return sendError(res, 403, "仅机主或协作发起方可终止流程", "forbidden");
        }
        const resCancel = workflowService.cancelRun(runId, { fromNode: actor.id, reason: body.reason || "" });
        return sendJson(res, 200, { ok: true, ...resCancel });
      }
      if (!requireOwner()) return;
      if (action === "confirm") {
        const resConfirm = workflowService.confirmStep(runId, { note: body.note || "" });
        return sendJson(res, 200, { ok: true, ...resConfirm });
      }
      if (action === "send-back") {
        const resBack = workflowService.sendBackStep(runId, {
          targetStepIndex: body.target_step_index ?? body.step_index ?? 0,
          feedback: body.feedback ?? body.note ?? "",
          agentsOverride: Array.isArray(body.agents) ? body.agents : null,
          force: Boolean(body.force),
        });
        return sendJson(res, 200, { ok: true, ...resBack });
      }
      if (action === "retry") {
        const resRetry = workflowService.retryStep(runId);
        return sendJson(res, 200, { ok: true, ...resRetry });
      }
      if (action === "skip") {
        const resSkip = workflowService.skipFailedAndContinue(runId, {
          note: body.note || "",
          force: Boolean(body.force),
        });
        return sendJson(res, 200, { ok: true, ...resSkip });
      }
    }

    if (method === "GET" && pathname === "/api/v1/schedules") {
      if (!requireOwner()) return;
      return sendJson(res, 200, { ok: true, schedules: schedules ? schedules.listWithStatus() : [] });
    }

    // 极简短路径打卡入口：持专属 Agent Token 时自动识别身份，默认返回精简回包省 Token（传 full=1 返回完整详情）。
    m = /^\/api\/v1\/schedules\/([A-Za-z0-9._-]+)\/runs$/.exec(pathname);
    if (method === "POST" && m) {
      const scheduleId = m[1];
      const body = await readJsonBody(req);
      let targetAgentId = "";
      if (actor.kind === "agent") {
        const requested = String(body.agent_id || "").trim();
        if (requested && requested !== actor.id) {
          return sendError(res, 403, "无权上报其他 Agent 的定时运行状态", "forbidden");
        }
        targetAgentId = actor.id;
      } else if (actor.kind === "owner") {
        targetAgentId = String(body.agent_id || url.searchParams.get("agent") || "").trim();
        if (!targetAgentId) {
          return sendError(res, 400, "使用机主 Token 调用短路径时请指定 agent_id", "missing_agent_id");
        }
      } else {
        return sendError(res, 403, "仅独立 Agent 或机主可上报定时状态", "forbidden");
      }
      const idempotencyKey =
        body.window_key ||
        body.idempotency_key ||
        body.client_token ||
        req.headers["idempotency-key"] ||
        "";
      const runRes = schedules.recordEdgeRun(targetAgentId, scheduleId, body, {
        actor,
        idempotencyKey,
      });
      if (url.searchParams.get("full") === "1" || body.full) {
        return sendJson(res, 200, { ok: true, ...runRes });
      }
      return sendJson(res, 200, {
        ok: true,
        outcome: runRes.outcome,
        ...(runRes.task?.id ? { task_id: runRes.task.id } : {}),
        ...(runRes.muted ? { muted: true } : {}),
      });
    }

    if (method === "GET" && pathname === "/api/v1/admin/settings") {
      if (!requireOwner()) return;
      const appEnv = loadAppEnv(configDir);
      return sendJson(res, 200, {
        ok: true,
        hub_url: getHubUrl(),
        public_key: approvalPublicKey,
        auth_required: Boolean(curOwnerToken),
        notifier: {
          feishu_webhook: appEnv.AH_FEISHU_WEBHOOK || "",
          bark_url: appEnv.AH_BARK_URL || "",
          telegram_bot_token_set: Boolean(appEnv.AH_TELEGRAM_BOT_TOKEN),
          telegram_chat_id: appEnv.AH_TELEGRAM_CHAT_ID || "",
          notify_webhook: appEnv.AH_NOTIFY_WEBHOOK || "",
          notify_on: appEnv.AH_NOTIFY_ON || "action",
        },
        approval: (() => {
          const a = resolveApprovalSettings(appEnv);
          return {
            links_enabled: a.linksEnabled,
            link_ttl_min: a.linkTtlMin,
            timeout_min: a.timeoutMin,
          };
        })(),
        feishu_app: {
          app_id: appEnv.AH_FEISHU_APP_ID || "",
          app_secret_set: Boolean(appEnv.AH_FEISHU_APP_SECRET),
          approvers: appEnv.AH_FEISHU_APPROVERS || "",
          chat_id: appEnv.AH_FEISHU_CHAT_ID || "",
          status: feishuApproval ? feishuApproval.status() : { configured: false, state: "disabled" },
        },
      });
    }

    if (method === "POST" && pathname === "/api/v1/admin/settings") {
      if (!requireOwner()) return;
      const body = await readJsonBody(req);
      const updates = {};
      if (body.feishu_webhook !== undefined) updates.AH_FEISHU_WEBHOOK = String(body.feishu_webhook || "").trim();
      if (body.bark_url !== undefined) updates.AH_BARK_URL = String(body.bark_url || "").trim();
      if (body.telegram_bot_token !== undefined && body.telegram_bot_token !== "") {
        updates.AH_TELEGRAM_BOT_TOKEN = String(body.telegram_bot_token).trim();
      }
      if (body.telegram_chat_id !== undefined) updates.AH_TELEGRAM_CHAT_ID = String(body.telegram_chat_id || "").trim();
      if (body.notify_webhook !== undefined) updates.AH_NOTIFY_WEBHOOK = String(body.notify_webhook || "").trim();
      if (body.notify_on !== undefined) updates.AH_NOTIFY_ON = body.notify_on === "all" ? "all" : "action";
      if (body.public_url !== undefined) updates.AH_PUBLIC_URL = String(body.public_url || "").trim().replace(/\/+$/, "");
      if (body.approval_links !== undefined) updates.AH_APPROVAL_LINKS = body.approval_links ? "1" : "0";
      if (body.approval_link_ttl_min !== undefined) {
        updates.AH_APPROVAL_LINK_TTL_MIN = String(resolveApprovalSettings({ AH_APPROVAL_LINK_TTL_MIN: body.approval_link_ttl_min }).linkTtlMin);
      }
      if (body.approval_timeout_min !== undefined) {
        updates.AH_APPROVAL_TIMEOUT_MIN = String(resolveApprovalSettings({ AH_APPROVAL_TIMEOUT_MIN: body.approval_timeout_min }).timeoutMin);
      }
      const feishuKeys = [];
      if (body.feishu_app_id !== undefined) feishuKeys.push(["AH_FEISHU_APP_ID", String(body.feishu_app_id || "").trim()]);
      if (body.feishu_app_secret !== undefined && body.feishu_app_secret !== "") {
        feishuKeys.push(["AH_FEISHU_APP_SECRET", String(body.feishu_app_secret).trim()]);
      }
      if (body.feishu_approvers !== undefined) feishuKeys.push(["AH_FEISHU_APPROVERS", String(body.feishu_approvers || "").trim()]);
      if (body.feishu_chat_id !== undefined) feishuKeys.push(["AH_FEISHU_CHAT_ID", String(body.feishu_chat_id || "").trim()]);
      for (const [k, v] of feishuKeys) updates[k] = v;

      for (const k of ["AH_FEISHU_WEBHOOK", "AH_BARK_URL", "AH_NOTIFY_WEBHOOK", "AH_PUBLIC_URL"]) {
        if (updates[k]) {
          const chk = validateWebhookUrl(updates[k]);
          if (!chk.ok) return sendError(res, 400, `${k}: ${chk.error}`, "invalid_url");
        }
      }

      writeLockedAppEnvVars(configDir, updates);
      if (notifier) notifier.updateEnv(updates);
      if (feishuApproval && feishuKeys.length) await feishuApproval.reload();
      return sendJson(res, 200, { ok: true, notifier: notifier ? notifier.configuredChannels() : {} });
    }

    if (method === "POST" && pathname === "/api/v1/admin/notifier-test") {
      if (!requireOwner()) return;
      if (!notifier) return sendError(res, 400, "Notifier 未初始化", "no_notifier");
      const r = await notifier.sendAlert({
        title: "a2a-hub · 通知测试",
        body: "如果你收到这条消息，说明机主推送通道配置成功。",
        link: getHubUrl(),
      });
      return sendJson(res, 200, { ok: true, result: r });
    }

    // ---- 6. 电脑设备 Device 接口 ----
    if (method === "GET" && pathname === "/api/v1/devices") {
      if (!requireOwner()) return;
      const now = Date.now();
      const devices = store.listDevices().map((d) => ({
        ...d,
        online: broker.isDeviceOnline(d, now),
        connected: broker.isDeviceConnected(d.id),
      }));
      return sendJson(res, 200, { ok: true, devices });
    }

    if (method === "POST" && pathname === "/api/v1/devices") {
      if (!requireOwner()) return;
      const body = await readJsonBody(req);
      const name = String(body.name || body.id || "").trim();
      if (!name) return sendError(res, 400, "请填写设备名称 name", "missing_name");
      const id = sanitizeSlug(body.id || name, "device");
      const { device, token } = store.upsertDevice({
        id,
        name,
        platform: String(body.platform || ""),
        os_info: String(body.os_info || ""),
        transport: body.transport === "poll" ? "poll" : "longpoll",
        poll_interval_min: Number(body.poll_interval_min || 5),
        max_concurrent: Number(body.max_concurrent || 4),
        summary: String(body.summary || ""),
        note: String(body.note || ""),
        enabled: true,
        issueToken: true,
      });
      const join_commands = buildDeviceJoinCommands({
        hubUrl: getHubUrl(),
        deviceToken: token,
        deviceId: device.id,
      });
      return sendJson(res, 201, {
        ok: true,
        device,
        token,
        hub_url: getHubUrl(),
        join_command: join_commands.unix,
        join_commands,
      });
    }

    m = /^\/api\/v1\/devices\/([A-Za-z0-9._-]+)$/.exec(pathname);
    if (m) {
      if (!requireOwner()) return;
      const devId = m[1];
      if (method === "PATCH") {
        const body = await readJsonBody(req);
        const updated = store.updateDevice(devId, body);
        if (!updated) return sendError(res, 404, "设备不存在", "not_found");
        return sendJson(res, 200, { ok: true, device: updated });
      }
      if (method === "DELETE") {
        const ok = store.deleteDevice(devId);
        if (!ok) return sendError(res, 404, "设备不存在", "not_found");
        return sendJson(res, 200, { ok: true });
      }
    }

    m = /^\/api\/v1\/devices\/([A-Za-z0-9._-]+)\/rotate-token$/.exec(pathname);
    if (method === "POST" && m) {
      if (!requireOwner()) return;
      const rotated = store.rotateDeviceToken(m[1]);
      if (!rotated) return sendError(res, 404, "设备不存在", "not_found");
      const join_commands = buildDeviceJoinCommands({
        hubUrl: getHubUrl(),
        deviceToken: rotated.token,
        deviceId: rotated.device.id,
      });
      return sendJson(res, 200, { ok: true, ...rotated, join_command: join_commands.unix, join_commands });
    }

    if (method === "GET" && pathname === "/api/v1/worker-presets") {
      if (!requireOwner()) return;
      const presets = KNOWN_CLIS.map((spec) => {
        const binPath = resolveSpecBinary(spec) || "";
        const detected = detectDefaultModel(spec.key);
        const binExpr = binPath || spec.bin;
        return {
          key: spec.key,
          name: spec.name,
          platform: spec.platform,
          summary: spec.summary,
          skills: spec.skills,
          tools: spec.tools,
          models: spec.defaultModels,
          default_model: detected || spec.defaultModels?.[0] || "",
          model_flag: spec.modelFlag,
          command: spec.command.replace(/\{bin\}/g, binExpr),
          resume_command: spec.resumeCommand ? spec.resumeCommand.replace(/\{bin\}/g, binExpr) : "",
          timeout_sec: spec.timeoutSec,
          approval_policy: spec.approvalPolicy,
          installed: Boolean(binPath),
        };
      }).sort((a, b) => Number(b.installed) - Number(a.installed));
      return sendJson(res, 200, { ok: true, presets });
    }

    m = /^\/api\/v1\/devices\/([A-Za-z0-9._-]+)\/workers\/scan$/.exec(pathname);
    if (method === "POST" && m) {
      if (!requireOwner()) return;
      const devId = m[1];
      const dev = store.getDevice(devId);
      if (!dev) return sendError(res, 404, "设备不存在", "not_found");

      const body = await readJsonBody(req);
      if (hubDeviceId && devId === hubDeviceId) {
        const discovered = discoverLocalWorkers();
        const existing = loadWorkersJson(configDir);
        const merged = mergeDiscoveredWorkers(existing, discovered, { force: Boolean(body.force) });
        if (merged.added.length || merged.updated.length || !fs.existsSync(path.join(configDir, "workers.json"))) {
          saveWorkersJson(configDir, merged.workers);
        }
        const synced = store.syncDeviceWorkers(devId, merged.workers, {});
        return sendJson(res, 200, {
          ok: true,
          local: true,
          discovered_count: discovered.length,
          added: merged.added.map((w) => w.key),
          updated: merged.updated.map((w) => w.key),
          total: merged.workers.length,
          ...synced,
        });
      }

      return sendJson(res, 200, {
        ok: true,
        local: false,
        cli_command: "ah workers scan",
      });
    }

    m = /^\/api\/v1\/devices\/([A-Za-z0-9._-]+)\/workers$/.exec(pathname);
    if (method === "POST" && m) {
      if (!requireOwner()) return;
      const devId = m[1];
      const dev = store.getDevice(devId);
      if (!dev) return sendError(res, 404, "设备不存在", "not_found");

      const body = await readJsonBody(req);
      const name = String(body.name || body.key || "").trim();
      const command = String(body.command || "").trim();
      const key = sanitizeSlug(body.key || name, "");
      if (!key) return sendError(res, 400, "请填写有效的 Worker Key（英文标识）", "missing_key");
      if (!name) return sendError(res, 400, "请填写 Worker 名称", "missing_name");
      if (!command) return sendError(res, 400, "请填写可执行命令 command", "missing_command");

      const skills = Array.isArray(body.skills)
        ? body.skills.map((s) => String(s).trim()).filter(Boolean)
        : String(body.skills || "")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
      const workerObj = {
        key,
        name,
        role: body.role === "leader" ? "leader" : "worker",
        platform: String(body.platform || "cli").trim() || "cli",
        summary: String(body.summary || "").trim(),
        skills,
        tools: Array.isArray(body.tools) ? body.tools.map((s) => String(s).trim()).filter(Boolean) : [],
        models: Array.isArray(body.models) ? body.models.map((s) => String(s).trim()).filter(Boolean) : [],
        default_model: String(body.default_model || "").trim(),
        model_flag: String(body.model_flag || "").trim(),
        command,
        resume_command: String(body.resume_command || "").trim(),
        cwd: String(body.cwd || "").trim() || "~",
        timeout_sec: Math.min(Math.max(Number(body.timeout_sec || 600) || 600, 10), 3600),
        approval_policy: ["never", "always", "risk"].includes(body.approval_policy) ? body.approval_policy : "never",
        enabled: true,
      };

      if (hubDeviceId && devId === hubDeviceId) {
        const workers = loadWorkersJson(configDir);
        const idx = workers.findIndex((w) => w && w.key === key);
        if (idx >= 0) workers[idx] = { ...workers[idx], ...workerObj };
        else workers.push(workerObj);
        saveWorkersJson(configDir, workers);
        const synced = store.syncDeviceWorkers(devId, workers, {});
        return sendJson(res, 201, {
          ok: true,
          local: true,
          worker: workerObj,
          ...synced,
        });
      }

      const cliParts = [
        "ah workers add",
        `--key ${shellQuote(workerObj.key)}`,
        `--name ${shellQuote(workerObj.name)}`,
        `--command ${shellQuote(workerObj.command)}`,
      ];
      if (workerObj.resume_command) cliParts.push(`--resume ${shellQuote(workerObj.resume_command)}`);
      if (workerObj.cwd && workerObj.cwd !== "~") cliParts.push(`--cwd ${shellQuote(workerObj.cwd)}`);
      if (workerObj.summary) cliParts.push(`--summary ${shellQuote(workerObj.summary)}`);
      if (workerObj.default_model) cliParts.push(`--model ${shellQuote(workerObj.default_model)}`);
      if (workerObj.model_flag) cliParts.push(`--model-flag ${shellQuote(workerObj.model_flag)}`);
      if (workerObj.skills.length) cliParts.push(`--skills ${shellQuote(workerObj.skills.join(","))}`);
      if (workerObj.approval_policy !== "never") cliParts.push(`--approval ${shellQuote(workerObj.approval_policy)}`);

      return sendJson(res, 200, {
        ok: true,
        local: false,
        worker: workerObj,
        cli_command: cliParts.join(" "),
      });
    }

    m = /^\/api\/v1\/devices\/([A-Za-z0-9._-]+)\/sync$/.exec(pathname);
    if (method === "POST" && m) {
      const devId = m[1];
      if (actor.kind !== "owner" && (actor.kind !== "device" || actor.id !== devId)) {
        return sendError(res, 403, "无权同步其他设备", "forbidden");
      }
      const body = await readJsonBody(req);
      const isLocalHubDevice = Boolean(hubDeviceId && devId === hubDeviceId && fs.existsSync(path.join(configDir, "workers.json")));
      const workers = isLocalHubDevice
        ? loadWorkersJson(configDir)
        : Array.isArray(body.workers)
          ? body.workers
          : [];
      const synced = store.syncDeviceWorkers(devId, workers, {
        platform: body.platform,
        os_info: body.os_info,
        transport: body.transport || "longpoll",
        max_concurrent: body.max_concurrent,
      });
      if (!synced) return sendError(res, 404, "设备不存在", "not_found");
      return sendJson(res, 200, {
        ok: true,
        ...synced,
        approval_public_key: approvalPublicKey,
      });
    }

    m = /^\/api\/v1\/devices\/([A-Za-z0-9._-]+)\/poll$/.exec(pathname);
    if (method === "GET" && m) {
      const devId = m[1];
      if (actor.kind !== "owner" && (actor.kind !== "device" || actor.id !== devId)) {
        return sendError(res, 403, "无权轮询其他设备", "forbidden");
      }
      const dev = store.getDevice(devId);
      if (!dev) return sendError(res, 404, "设备不存在", "not_found");
      store.touchDeviceSeen(devId);
      const since = Number(url.searchParams.get("since") || 0);
      const timeout = Number(url.searchParams.get("timeout") || 30);
      if (!dev.enabled) {
        return sendJson(res, 200, {
          ok: true,
          seq: broker.currentSeq(),
          woke: false,
          paused: true,
          pending_count: 0,
          tasks: [],
        });
      }
      const devAgents = store.listAgents({ device_id: devId });
      const enabledIds = devAgents.filter((a) => a.enabled).map((a) => a.id);
      const allIds = devAgents.map((a) => a.id);

      const pendingNow = enabledIds.length
        ? store.listTasks({ to_agent_ids: enabledIds, state: "submitted", order: "asc", limit: 50 })
        : [];
      if (pendingNow.length > 0 || timeout <= 0) {
        return sendJson(res, 200, {
          ok: true,
          seq: broker.currentSeq(),
          woke: pendingNow.length > 0,
          pending_count: pendingNow.length,
          tasks: pendingNow,
        });
      }

      const ac = new AbortController();
      const onAbort = () => ac.abort();
      req.once("close", onAbort);
      let waitRes;
      try {
        waitRes = await broker.waitForChange({
          scope: "device",
          sinceSeq: since,
          timeoutSec: timeout,
          deviceId: devId,
          agentIds: allIds,
          signal: ac.signal,
        });
      } finally {
        req.off("close", onAbort);
      }
      if (waitRes.aborted || ac.signal.aborted || res.destroyed || res.writableEnded) return;
      store.touchDeviceSeen(devId);
      const devAgentsAfter = store.listAgents({ device_id: devId });
      const enabledAfter = devAgentsAfter.filter((a) => a.enabled).map((a) => a.id);
      const tasksAfter = enabledAfter.length
        ? store.listTasks({ to_agent_ids: enabledAfter, state: "submitted", order: "asc", limit: 50 })
        : [];
      return sendJson(res, 200, {
        ok: true,
        ...waitRes,
        pending_count: tasksAfter.length,
        tasks: tasksAfter,
      });
    }

    // ---- 7. Agent 管理与协议接口 ----
    if (method === "GET" && pathname === "/api/v1/agents") {
      const onlyEnabled = url.searchParams.get("enabled") === "1" || url.searchParams.get("enabled") === "true";
      const onlyOnline = url.searchParams.get("online") === "1" || url.searchParams.get("online") === "true";
      return sendJson(res, 200, {
        ok: true,
        agents: formatAgentsPublicList(actor, { onlyEnabled, onlyOnline }),
      });
    }

    if (method === "POST" && pathname === "/api/v1/agents") {
      if (!requireOwner()) return;
      const body = await readJsonBody(req);
      const name = String(body.name || body.id || "").trim();
      if (!name) return sendError(res, 400, "请填写 Agent 名称 name", "missing_name");
      const platform = String(body.platform || "generic-poll").trim();
      const tpl = findTemplate(configDir, platform);
      const id = sanitizeSlug(body.id || name, "agent");
      const webhookUrl = String(body.webhook_url || "").trim();
      if (webhookUrl) {
        const chk = validateWebhookUrl(webhookUrl);
        if (!chk.ok) return sendError(res, 400, chk.error, "invalid_webhook_url");
      }

      const { agent, token } = store.createAgent({
        id,
        kind: body.kind === "independent" ? "independent" : "cloud",
        name,
        role: body.role || tpl.role || "worker",
        platform: tpl.id,
        summary: String(body.summary || tpl.summary_hint || ""),
        note: String(body.note || ""),
        skills: Array.isArray(body.skills) ? body.skills : [],
        tools: Array.isArray(body.tools) ? body.tools : [],
        models: Array.isArray(body.models) ? body.models : [],
        default_model: String(body.default_model || ""),
        approval_policy: ["never", "always", "risk"].includes(body.approval_policy) ? body.approval_policy : "never",
        transport: body.transport || tpl.transport || "poll",
        poll_interval_min: Number(body.poll_interval_min || tpl.poll_interval_min || 5),
        webhook_url: webhookUrl,
        webhook_secret: String(body.webhook_secret || ""),
        webhook_header: String(body.webhook_header || tpl.webhook_header || "X-A2A-Signature"),
        enabled: body.enabled !== undefined ? Boolean(body.enabled) : true,
        issueToken: true,
      });

      const onboarding_prompt = buildAgentOnboardingPrompt({
        hubUrl: getHubUrl(),
        agent,
        token,
        template: tpl,
      });
      const mcp_onboarding = buildAgentMcpOnboarding({
        hubUrl: getHubUrl(),
        agent,
        token,
        template: tpl,
      });

      return sendJson(res, 201, {
        ok: true,
        agent,
        token,
        hub_url: getHubUrl(),
        onboarding_prompt,
        mcp_onboarding,
      });
    }

    if (method === "POST" && pathname === "/api/v1/agents/register") {
      if (actor.kind !== "agent" && actor.kind !== "owner") {
        return sendError(res, 403, "仅独立 Agent 或机主可调用 register", "forbidden");
      }
      const body = await readJsonBody(req);
      const requestedId = String(body.id || body.node || "").trim();
      if (actor.kind === "agent" && requestedId && requestedId !== actor.id) {
        return sendError(res, 403, `禁止冒充其他 Agent (${requestedId})`, "impersonation_forbidden");
      }
      const targetId = actor.kind === "agent" ? actor.id : requestedId;
      if (!targetId) return sendError(res, 400, "缺少 agent id", "missing_id");
      const existing = store.getAgent(targetId);
      if (!existing) return sendError(res, 404, "Agent 尚未在 Hub 创建，请先在控制台添加", "not_found");

      const patch = {};
      if (body.name) patch.name = String(body.name);
      if (body.summary !== undefined) patch.summary = String(body.summary);
      if (Array.isArray(body.skills)) patch.skills = body.skills;
      if (Array.isArray(body.tools)) patch.tools = body.tools;
      if (Array.isArray(body.models)) patch.models = body.models;
      if (body.default_model !== undefined) patch.default_model = String(body.default_model);
      if (body.metadata && typeof body.metadata === "object") {
        patch.metadata = { ...(existing.metadata || {}), ...body.metadata };
      }
      const wasOnline = broker.isAgentOnline(existing);
      const updated = store.updateAgent(targetId, patch);
      store.touchAgentSeen(targetId, Date.now(), 0);
      const mutedSchedules = store.listMutedScheduleIds(targetId);
      if (!wasOnline && updated.updated_at === existing.updated_at) {
        const seq = store.nextSeq();
        store.emitChange({ type: "agent.updated", seq, agentId: targetId, deviceId: existing.device_id });
      }
      return sendJson(res, 200, {
        ok: true,
        agent: store.getAgent(updated.id),
        approval_public_key: approvalPublicKey,
        muted_schedules: mutedSchedules,
      });
    }

    m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)$/.exec(pathname);
    if (m) {
      const agentId = m[1];
      if (method === "GET") {
        if (actor.kind !== "owner" && (actor.kind !== "agent" || actor.id !== agentId)) {
          return sendError(res, 403, "无权查看该 Agent 详情", "forbidden");
        }
        const ag = store.getAgent(agentId);
        if (!ag) return sendError(res, 404, "Agent 不存在", "not_found");
        return sendJson(res, 200, { ok: true, agent: ag });
      }
      if (method === "PATCH") {
        if (!requireOwner()) return;
        const body = await readJsonBody(req);
        if (body.webhook_url) {
          const chk = validateWebhookUrl(body.webhook_url);
          if (!chk.ok) return sendError(res, 400, chk.error, "invalid_webhook_url");
        }
        const existing = store.getAgent(agentId);
        if (!existing) return sendError(res, 404, "Agent 不存在", "not_found");
        const updated = store.updateAgent(agentId, body);
        if (hubDeviceId && existing.kind === "device-worker" && existing.device_id === hubDeviceId) {
          const workers = loadWorkersJson(configDir);
          const idx = workers.findIndex((w) => w && w.key === existing.worker_key);
          if (idx >= 0) {
            const cur = workers[idx];
            if (body.name !== undefined) cur.name = String(body.name);
            if (body.summary !== undefined) cur.summary = String(body.summary);
            if (body.role !== undefined) cur.role = String(body.role);
            if (Array.isArray(body.skills)) cur.skills = body.skills;
            if (body.default_model !== undefined) cur.default_model = String(body.default_model);
            if (body.approval_policy !== undefined) cur.approval_policy = String(body.approval_policy);
            if (body.enabled !== undefined) cur.enabled = Boolean(body.enabled);
            if (body.command !== undefined && String(body.command).trim()) cur.command = String(body.command).trim();
            if (body.resume_command !== undefined) cur.resume_command = String(body.resume_command).trim();
            if (body.cwd !== undefined && String(body.cwd).trim()) cur.cwd = String(body.cwd).trim();
            if (body.model_flag !== undefined) cur.model_flag = String(body.model_flag).trim();
            if (body.timeout_sec !== undefined && Number(body.timeout_sec) > 0) cur.timeout_sec = Number(body.timeout_sec);
            saveWorkersJson(configDir, workers);
          }
        }
        return sendJson(res, 200, { ok: true, agent: updated });
      }
      if (method === "DELETE") {
        if (!requireOwner()) return;
        const existing = store.getAgent(agentId);
        const ok = store.deleteAgent(agentId);
        if (!ok) return sendError(res, 404, "Agent 不存在", "not_found");
        if (hubDeviceId && existing?.kind === "device-worker" && existing.device_id === hubDeviceId) {
          const workers = loadWorkersJson(configDir).filter((w) => w && w.key !== existing.worker_key);
          saveWorkersJson(configDir, workers);
        }
        return sendJson(res, 200, { ok: true });
      }
    }

    m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)\/rotate-token$/.exec(pathname);
    if (method === "POST" && m) {
      if (!requireOwner()) return;
      const rotated = store.rotateAgentToken(m[1]);
      if (!rotated) return sendError(res, 404, "Agent 不存在", "not_found");
      const tpl = findTemplate(configDir, rotated.agent.platform);
      const onboarding_prompt = buildAgentOnboardingPrompt({
        hubUrl: getHubUrl(),
        agent: rotated.agent,
        token: rotated.token,
        template: tpl,
      });
      const mcp_onboarding = buildAgentMcpOnboarding({
        hubUrl: getHubUrl(),
        agent: rotated.agent,
        token: rotated.token,
        template: tpl,
      });
      return sendJson(res, 200, { ok: true, ...rotated, onboarding_prompt, mcp_onboarding });
    }

    m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)\/onboarding$/.exec(pathname);
    if (method === "GET" && m) {
      if (!requireOwner()) return;
      const ag = store.getAgent(m[1]);
      if (!ag) return sendError(res, 404, "Agent 不存在", "not_found");
      const tpl = findTemplate(configDir, ag.platform);
      const placeholderTok = `<使用已有 Token(${ag.token_prefix})；若遗忘请点击「重新生成 Token」>`;
      const onboarding_prompt = buildAgentOnboardingPrompt({
        hubUrl: getHubUrl(),
        agent: ag,
        token: placeholderTok,
        template: tpl,
      });
      const mcp_onboarding = buildAgentMcpOnboarding({
        hubUrl: getHubUrl(),
        agent: ag,
        token: placeholderTok,
        template: tpl,
      });
      return sendJson(res, 200, { ok: true, agent: ag, onboarding_prompt, mcp_onboarding });
    }

    m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)\/webhook-test$/.exec(pathname);
    if (method === "POST" && m) {
      if (!requireOwner()) return;
      const resTest = await webhooks.testAgentWebhook(m[1]);
      return sendJson(res, resTest.ok ? 200 : 400, { ok: resTest.ok, result: resTest });
    }

    m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)\/check$/.exec(pathname);
    if (method === "GET" && m) {
      const agentId = m[1];
      if (actor.kind !== "owner" && (actor.kind !== "agent" || actor.id !== agentId)) {
        return sendError(res, 403, "无权检查其他 Agent 的收件箱", "forbidden");
      }
      const checked = taskService.checkAgentInbox(agentId);
      if (!checked) return sendError(res, 404, "Agent 不存在", "not_found");
      store.touchAgentSeen(agentId);
      return sendJson(res, 200, checked);
    }

    m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)\/poll$/.exec(pathname);
    if ((method === "GET" || method === "POST") && m) {
      const agentId = m[1];
      if (actor.kind !== "owner" && (actor.kind !== "agent" || actor.id !== agentId)) {
        return sendError(res, 403, "无权轮询其他 Agent", "forbidden");
      }
      const ag = store.getAgent(agentId);
      if (!ag) return sendError(res, 404, "Agent 不存在", "not_found");
      store.touchAgentSeen(agentId);
      const since = Number(url.searchParams.get("since") || 0);
      const timeout = Number(url.searchParams.get("timeout") || 30);

      const pendingNow = ag.enabled ? store.listTasks({ to_agent_id: agentId, state: "submitted", order: "asc", limit: 30 }) : [];
      if (pendingNow.length > 0 || timeout <= 0) {
        return sendJson(res, 200, {
          ok: true,
          seq: broker.currentSeq(),
          woke: pendingNow.length > 0,
          paused: !ag.enabled,
          tasks: pendingNow,
        });
      }

      const ac = new AbortController();
      const onAbort = () => ac.abort();
      req.once("close", onAbort);
      let waitRes;
      try {
        waitRes = await broker.waitForChange({
          scope: "agent",
          sinceSeq: since,
          timeoutSec: timeout,
          agentId,
          signal: ac.signal,
        });
      } finally {
        req.off("close", onAbort);
      }
      if (waitRes.aborted || ac.signal.aborted || res.destroyed || res.writableEnded) return;
      store.touchAgentSeen(agentId);
      const refreshed = store.getAgent(agentId);
      const tasksAfter = refreshed?.enabled
        ? store.listTasks({ to_agent_id: agentId, state: "submitted", order: "asc", limit: 30 })
        : [];
      return sendJson(res, 200, {
        ok: true,
        ...waitRes,
        paused: !refreshed?.enabled,
        tasks: tasksAfter,
      });
    }

    m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)\/inbox$/.exec(pathname);
    if (method === "GET" && m) {
      const agentId = m[1];
      if (actor.kind !== "owner" && (actor.kind !== "agent" || actor.id !== agentId)) {
        return sendError(res, 403, "无权读取其他 Agent 的收件箱", "forbidden");
      }
      const ag = store.getAgent(agentId);
      if (!ag) return sendError(res, 404, "Agent 不存在", "not_found");
      store.touchAgentSeen(agentId);
      const tasks = store.listTasks({ to_agent_id: agentId, limit: 100 });
      return sendJson(res, 200, { ok: true, agent: ag, tasks });
    }

    m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)\/updates$/.exec(pathname);
    if (method === "GET" && m) {
      const agentId = m[1];
      if (actor.kind !== "owner") {
        if (actor.kind !== "agent" || actor.id !== agentId) {
          return sendError(res, 403, "无权读取其他 Leader 的增量更新", "forbidden");
        }
        if (actor.role !== "leader") {
          return sendError(res, 403, "仅 Leader 角色可使用 updates 水位增量拉取", "leader_required");
        }
      }
      const since = url.searchParams.get("since");
      const ack = url.searchParams.get("ack");
      const advance = url.searchParams.get("new") === "1" || url.searchParams.get("advance") === "1";
      const full = url.searchParams.get("full") === "1" || url.searchParams.get("full") === "true";
      const includeWorking = url.searchParams.get("include_working") === "1" || url.searchParams.get("include_working") === "true";
      store.touchAgentSeen(agentId);
      const resUpd = taskService.getLeaderUpdates(agentId, {
        sinceSeq: since,
        ackSeq: ack,
        advance,
        full,
        includeWorking,
      });
      return sendJson(res, 200, { ok: true, ...resUpd });
    }

    m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)\/schedules$/.exec(pathname);
    if (method === "GET" && m) {
      const agentId = m[1];
      if (actor.kind !== "owner" && (actor.kind !== "agent" || actor.id !== agentId)) {
        return sendError(res, 403, "无权查看其他 Agent 的定时条目", "forbidden");
      }
      const list = schedules ? schedules.listWithStatus(agentId) : [];
      const mutedSchedules = list.filter((s) => !s.enabled).map((s) => s.id);
      return sendJson(res, 200, { ok: true, schedules: list, muted_schedules: mutedSchedules });
    }

    m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)\/schedules\/([A-Za-z0-9._-]+)\/runs$/.exec(pathname);
    if (method === "POST" && m) {
      const [, agentId, scheduleId] = m;
      if (actor.kind !== "owner" && (actor.kind !== "agent" || actor.id !== agentId)) {
        return sendError(res, 403, "无权上报其他 Agent 的定时运行回执", "forbidden");
      }
      const body = await readJsonBody(req);
      const idempotencyKey =
        body.window_key ||
        body.idempotency_key ||
        body.client_token ||
        req.headers["idempotency-key"] ||
        "";
      const runRes = schedules.recordEdgeRun(agentId, scheduleId, body, {
        actor,
        idempotencyKey,
      });
      if (url.searchParams.get("full") === "1" || body.full) {
        return sendJson(res, 200, { ok: true, ...runRes });
      }
      return sendJson(res, 200, {
        ok: true,
        outcome: runRes.outcome,
        ...(runRes.task?.id ? { task_id: runRes.task.id } : {}),
        ...(runRes.muted ? { muted: true } : {}),
      });
    }

    m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)\/schedules\/([A-Za-z0-9._-]+)\/trigger$/.exec(pathname);
    if (method === "POST" && m) {
      if (!requireOwner()) return;
      const [, agentId, scheduleId] = m;
      const body = await readJsonBody(req);
      const trigRes = schedules.triggerNow(agentId, scheduleId, {
        fromNode: "owner",
        source: "manual",
        title: body.title || "",
        inputText: body.input_text || "",
        contextId: body.context_id || "",
        actor,
      });
      return sendJson(res, 200, { ok: true, ...trigRes });
    }

    m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)\/schedules\/([A-Za-z0-9._-]+)\/ack$/.exec(pathname);
    if (method === "POST" && m) {
      if (!requireOwner()) return;
      const [, agentId, scheduleId] = m;
      const ackRes = schedules.acknowledge(agentId, scheduleId);
      return sendJson(res, 200, { ok: true, ...ackRes });
    }

    m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)\/schedules\/([A-Za-z0-9._-]+)$/.exec(pathname);
    if (m) {
      const [, agentId, scheduleId] = m;
      if (actor.kind !== "owner" && (actor.kind !== "agent" || actor.id !== agentId)) {
        return sendError(res, 403, "无权修改其他 Agent 的定时条目", "forbidden");
      }
      if (method === "PUT") {
        const body = await readJsonBody(req);
        const resSch = schedules.upsertForAgent(agentId, scheduleId, body, { actor });
        return sendJson(res, 200, { ok: true, ...resSch });
      }
      if (method === "DELETE") {
        const ok = schedules.deleteForAgent(agentId, scheduleId, { actor });
        if (!ok) return sendError(res, 404, "定时条目不存在", "not_found");
        return sendJson(res, 200, { ok: true });
      }
    }

    // ---- 8. Tasks 与 Thread 协作协议 ----
    if (method === "GET" && pathname === "/api/v1/tasks") {
      const filter = {
        state: url.searchParams.get("state") || undefined,
        to_agent_id: url.searchParams.get("agent") || url.searchParams.get("to") || undefined,
        context_id: url.searchParams.get("context_id") || undefined,
        summaryOnly: url.searchParams.get("summary") === "1",
        limit: Number(url.searchParams.get("limit") || 150),
      };
      if (actor.kind === "agent") {
        filter.visible_to = actor.id;
      } else if (actor.kind === "device") {
        const devAgents = store.listAgents({ device_id: actor.id }).map((a) => a.id);
        const tasks = store.listTasks(filter).filter((t) => devAgents.includes(t.to_agent_id) || devAgents.includes(t.from_node));
        return sendJson(res, 200, { ok: true, tasks });
      }
      return sendJson(res, 200, { ok: true, tasks: store.listTasks(filter) });
    }

    if (method === "POST" && pathname === "/api/v1/tasks") {
      if (actor.kind === "device") {
        return sendError(res, 403, "电脑宿主凭据不可发起派单", "forbidden");
      }
      if (actor.kind === "agent" && actor.role !== "leader") {
        return sendError(res, 403, "仅 Leader Agent 或机主可发起派单", "leader_required");
      }
      const body = await readJsonBody(req);
      const requestedFrom = String(body.from_node || body.from || "").trim();
      if (actor.kind === "agent" && requestedFrom && requestedFrom !== actor.id) {
        return sendError(res, 403, `禁止伪造任务发起方 (${requestedFrom})`, "impersonation_forbidden");
      }
      const fromNode = actor.kind === "agent" ? actor.id : requestedFrom || "owner";
      const rawTo = body.to || body.to_agent_id || body.agent_id;
      const toList = [...new Set((Array.isArray(rawTo) ? rawTo : rawTo ? [rawTo] : []).map((x) => String(x || "").trim()).filter(Boolean))];
      const summarizeBy = String(body.summarize_by || "").trim();
      if (summarizeBy && toList.length < 2) {
        return sendError(res, 400, "指定 summarize_by 自动汇总时，请至少选择 2 位执行 Agent", "summarize_requires_multiple_targets");
      }
      if (workflowService && summarizeBy && toList.length >= 2) {
        const forbidden = controlKeysIn(body.params || {});
        if (forbidden.length) {
          return sendError(res, 400, `任务参数严禁包含执行控制字段: ${forbidden.join(", ")}`, "exec_control_key_forbidden");
        }
        const wfRes = workflowService.startParallelSummarize({
          fromNode,
          to: toList,
          summarizeBy,
          summarizePrompt: body.summarize_prompt || "",
          title: body.title || "",
          inputText: body.input_text ?? body.prompt ?? body.input ?? "",
          params: body.params || {},
          attachments: body.attachments || [],
          actor,
          contextId: body.context_id || "",
          priority: body.priority,
          model: body.model || "",
        });
        return sendJson(res, 201, { ok: true, ...wfRes });
      }
      const result = taskService.dispatchTasks({
        fromNode,
        to: rawTo,
        title: body.title || "",
        inputText: body.input_text ?? body.prompt ?? body.input ?? "",
        params: body.params || {},
        attachments: body.attachments || [],
        actor,
        model: body.model || "",
        priority: body.priority,
        contextId: body.context_id || "",
        parentTaskId: body.parent_task_id || null,
        source: body.source || "direct",
        scheduleId: body.schedule_id || null,
        idempotencyKey: body.client_token || body.idempotency_key || req.headers["idempotency-key"] || "",
        timeoutSec: body.timeout_sec,
        maxRetries: body.max_retries,
      });
      const warnings = buildDispatchWarnings({ tasks: result.tasks, store, broker });
      return sendJson(res, 201, {
        ok: true,
        ...result,
        ...(warnings.length ? { warnings } : {}),
      });
    }

    if (method === "POST" && pathname === "/api/v1/tasks/claim") {
      if (actor.kind === "anonymous") return sendError(res, 401, "未认证", "unauthorized");
      const body = await readJsonBody(req);
      let candidateIds = [];
      if (actor.kind === "agent") {
        candidateIds = [actor.id];
      } else if (actor.kind === "device") {
        const devIds = store.listAgents({ device_id: actor.id }).filter((a) => a.enabled).map((a) => a.id);
        if (Array.isArray(body.agent_ids) && body.agent_ids.length) {
          candidateIds = body.agent_ids.filter((id) => devIds.includes(id));
        } else {
          candidateIds = devIds;
        }
      } else if (actor.kind === "owner") {
        candidateIds = Array.isArray(body.agent_ids) ? body.agent_ids : store.listAgents({ enabled: true }).map((a) => a.id);
      }
      const task = taskService.claimNext({
        agentIds: candidateIds,
        claimant: actor.id,
        leaseSec: body.lease_sec,
      });
      return sendJson(res, 200, { ok: true, task });
    }

    if (method === "POST" && pathname === "/api/v1/tasks/resolve-all") {
      if (!requireOwner()) return;
      const body = await readJsonBody(req);
      const result = taskService.resolveAllFailed({
        contextId: body.context_id || null,
        sinceMs: body.since_ms ?? null,
      });
      return sendJson(res, 200, { ok: true, ...result });
    }

    m = /^\/api\/v1\/tasks\/([A-Za-z0-9._-]+)$/.exec(pathname);
    if (m) {
      if (method === "GET") {
        const detail = taskService.getTaskDetail(m[1], { includeContextHistory: true });
        if (!detail) return sendError(res, 404, "任务不存在", "not_found");
        if (!actorCanReadTask(actor, detail, store)) {
          return sendError(res, 403, "无权查看该任务", "forbidden");
        }
        return sendJson(res, 200, { ok: true, task: detail });
      }
      if (method === "DELETE") {
        if (!requireOwner()) return;
        const result = taskService.deleteTask(m[1]);
        return sendJson(res, 200, { ok: true, ...result });
      }
    }

    m = /^\/api\/v1\/tasks\/([A-Za-z0-9._-]+)\/relay$/.exec(pathname);
    if (method === "POST" && m) {
      if (actor.kind === "device") {
        return sendError(res, 403, "电脑宿主凭据不可发起接力派单", "forbidden");
      }
      if (actor.kind === "agent" && actor.role !== "leader") {
        return sendError(res, 403, "仅总管 Agent (Leader) 或机主可发起接力派单", "leader_required");
      }
      if (!workflowService) return sendError(res, 500, "WorkflowService 未就绪", "no_workflow_service");
      const body = await readJsonBody(req);
      const fromNode = actor.kind === "agent" ? actor.id : "owner";
      const resRelay = workflowService.relayFromTask(m[1], {
        fromNode,
        to: body.to || body.to_agent_id || body.agent_id,
        title: body.title || "",
        instruction: body.instruction ?? body.input_text ?? body.text ?? body.prompt ?? "",
        summarizeBy: body.summarize_by || "",
        summarizePrompt: body.summarize_prompt || "",
        attachments: body.attachments || [],
        actor,
        priority: body.priority,
        model: body.model || "",
      });
      return sendJson(res, 201, { ok: true, ...resRelay });
    }

    m = /^\/api\/v1\/tasks\/([A-Za-z0-9._-]+)\/(resolve|retry)$/.exec(pathname);
    if (method === "POST" && m) {
      if (!requireOwner()) return;
      const [, taskId, action] = m;
      if (action === "resolve") {
        const result = taskService.resolveTask(taskId);
        return sendJson(res, 200, { ok: true, ...result });
      }
      const body = await readJsonBody(req);
      const result = taskService.retryTask(taskId, {
        fromNode: "owner",
        actor,
        inputText: body.input_text !== undefined ? body.input_text : undefined,
        to: body.to !== undefined ? body.to : undefined,
        model: body.model !== undefined ? body.model : undefined,
      });
      return sendJson(res, 201, { ok: true, ...result });
    }

    m = /^\/api\/v1\/tasks\/([A-Za-z0-9._-]+)\/(claim|heartbeat|complete|fail|ask|auth|reply|cancel)$/.exec(pathname);
    if (method === "POST" && m) {
      const [, taskId, action] = m;
      const existing = store.getTask(taskId);
      if (!existing) return sendError(res, 404, "任务不存在", "not_found");
      const body = await readJsonBody(req);

      if (["claim", "heartbeat", "complete", "fail", "ask", "auth"].includes(action)) {
        if (!actorCanOperateTaskAsWorker(actor, existing, store)) {
          return sendError(res, 403, "无权以执行方操作此任务", "forbidden");
        }
        const actorId = actor.kind === "device" ? existing.to_agent_id : actor.id;
        if (action === "claim") {
          const allowed = actor.kind === "owner" ? null : actor.kind === "agent" ? [actor.id] : store.listAgents({ device_id: actor.id }).map((a) => a.id);
          const task = taskService.claimTaskById(taskId, { claimant: actorId, allowedAgentIds: allowed, leaseSec: body.lease_sec });
          return sendJson(res, 200, { ok: true, task });
        }
        if (action === "heartbeat") {
          const task = taskService.heartbeat(taskId, { actorId, progress: body.progress || {}, leaseSec: body.lease_sec });
          return sendJson(res, 200, { ok: true, task });
        }
        if (action === "complete") {
          const task = taskService.complete(taskId, {
            actorId,
            summary: body.summary || "",
            text: body.text || body.output || "",
            artifacts: body.artifacts || [],
            data: body.data || {},
            usage: body.usage || null,
            attachments: body.attachments || [],
            actor,
          });
          return sendJson(res, 200, { ok: true, task });
        }
        if (action === "fail") {
          const task = taskService.fail(taskId, {
            actorId,
            error: body.error || body.message || "execution_failed",
            retryable: Boolean(body.retryable),
            data: body.data || {},
          });
          return sendJson(res, 200, { ok: true, task });
        }
        if (action === "ask") {
          const task = taskService.ask(taskId, {
            actorId,
            prompt: body.prompt || body.question || "",
            choices: body.choices || [],
            data: body.data || {},
          });
          return sendJson(res, 200, { ok: true, task });
        }
        if (action === "auth") {
          const task = taskService.requestAuth(taskId, {
            actorId,
            reason: body.reason || "",
            commandPreview: body.command_preview || "",
            riskLevel: body.risk_level || "high",
            data: body.data || {},
          });
          return sendJson(res, 200, { ok: true, task });
        }
      }

      if (action === "reply") {
        if (!actorCanControlTaskAsSender(actor, existing)) {
          return sendError(res, 403, "仅机主或任务发起方可补充回复", "forbidden");
        }
        const task = taskService.reply(taskId, {
          fromNode: actor.id,
          body: body.body ?? body.text ?? body.answer ?? "",
          data: body.data || {},
          attachments: body.attachments || [],
          actor,
        });
        return sendJson(res, 200, { ok: true, task });
      }

      if (action === "cancel") {
        if (!actorCanControlTaskAsSender(actor, existing)) {
          return sendError(res, 403, "仅机主或任务发起方可取消任务", "forbidden");
        }
        const task = taskService.cancel(taskId, { fromNode: actor.id, reason: body.reason || "" });
        return sendJson(res, 200, { ok: true, task });
      }
    }

    m = /^\/api\/v1\/approvals\/([A-Za-z0-9._-]+)\/decide$/.exec(pathname);
    if (method === "POST" && m) {
      if (!requireOwner()) return;
      const body = await readJsonBody(req);
      const task = taskService.decideApproval(m[1], {
        fromNode: "owner",
        decision: body.decision,
        note: body.note || "",
        requestId: body.request_id || "",
        channel: body.channel === "cli" ? "cli" : "console",
      });
      return sendJson(res, 200, { ok: true, task });
    }

    if (method === "GET" && pathname === "/api/v1/threads") {
      if (actor.kind === "device") return sendError(res, 403, "forbidden", "forbidden");
      const leaderReadsAll = actor.kind === "owner" || (actor.kind === "agent" && actor.role === "leader");
      const threads = taskService.listThreads({
        limit: Number(url.searchParams.get("limit") || 60),
        agentId: url.searchParams.get("agent") || null,
        visibleTo: leaderReadsAll ? null : actor.kind === "agent" ? actor.id : null,
      });
      return sendJson(res, 200, { ok: true, threads });
    }

    m = /^\/api\/v1\/threads\/([A-Za-z0-9._-]+)$/.exec(pathname);
    if (m) {
      if (method === "GET") {
        const thread = taskService.getThread(m[1]);
        if (!thread) return sendError(res, 404, "Thread 不存在", "not_found");
        if (actor.kind !== "owner") {
          const visible = thread.tasks.some((t) => actorCanReadTask(actor, t, store));
          if (!visible) return sendError(res, 403, "无权查看该 Thread", "forbidden");
        }
        return sendJson(res, 200, { ok: true, thread: presentThreadForReader(thread, actor) });
      }
      if (method === "DELETE") {
        if (!requireOwner()) return;
        const result = taskService.deleteThread(m[1]);
        return sendJson(res, 200, { ok: true, ...result });
      }
    }

    // ---- 9. 文件中转存储 ----
    if (method === "POST" && pathname === "/api/v1/files") {
      if (!fileStore) return sendError(res, 500, "FileStore 未就绪", "no_file_store");
      const ct = String(req.headers["content-type"] || "").toLowerCase();
      let buf;
      let name = String(req.headers["x-file-name"] || "file.bin");
      let mime = String(req.headers["x-file-mime"] || ct || "application/octet-stream");
      let taskId = req.headers["x-task-id"] ? String(req.headers["x-task-id"]) : null;
      if (ct.includes("application/json")) {
        const body = await readJsonBody(req);
        if (!body.content_base64 && body.content === undefined) {
          return sendError(res, 400, "缺少 content_base64 或 content", "missing_content");
        }
        buf = body.content_base64
          ? Buffer.from(String(body.content_base64), "base64")
          : Buffer.from(String(body.content), "utf8");
        if (body.name) name = String(body.name);
        if (body.mime) mime = String(body.mime);
        if (body.task_id) taskId = String(body.task_id);
      } else {
        buf = await readRawBody(req, MAX_UPLOAD_BYTES);
        try {
          name = decodeURIComponent(name);
        } catch {}
      }
      if (taskId) {
        const targetTask = store.getTask(taskId);
        if (!targetTask) return sendError(res, 404, "关联任务不存在", "task_not_found");
        if (!actorCanSeeTask(actor, targetTask, store)) {
          return sendError(res, 403, "无权向该任务上传附件", "forbidden");
        }
      }
      const meta = fileStore.put({
        buffer: buf,
        name,
        mime: mime.split(";")[0].trim() || "application/octet-stream",
        ownerNode: actor.id,
        taskId,
      });
      const downloadPath = `/api/v1/files/${meta.id}`;
      return sendJson(res, 201, {
        ok: true,
        file: {
          ...meta,
          download_path: downloadPath,
          download_url: `${getHubUrl()}${downloadPath}`,
        },
      });
    }

    m = /^\/api\/v1\/files\/([a-f0-9]{16,64})\/meta$/.exec(pathname);
    if (method === "GET" && m) {
      if (!fileStore) return sendError(res, 500, "FileStore 未就绪", "no_file_store");
      const meta = fileStore.getMeta(m[1]);
      if (!meta) return sendError(res, 404, "文件不存在或已过期", "not_found");
      if (!actorCanAccessFile(actor, meta, store)) {
        return sendError(res, 403, "无权访问该文件元数据", "forbidden");
      }
      const downloadPath = `/api/v1/files/${meta.id}`;
      return sendJson(res, 200, {
        ok: true,
        file: {
          ...meta,
          download_path: downloadPath,
          download_url: `${getHubUrl()}${downloadPath}`,
        },
      });
    }

    m = /^\/api\/v1\/files\/([a-f0-9]{16,64})$/.exec(pathname);
    if (method === "GET" && m) {
      if (!fileStore) return sendError(res, 500, "FileStore 未就绪", "no_file_store");
      const read = fileStore.readBuffer(m[1]);
      if (!read) return sendError(res, 404, "文件不存在或已过期", "not_found");
      if (!actorCanAccessFile(actor, read.meta, store)) {
        return sendError(res, 403, "无权下载该文件", "forbidden");
      }
      const SAFE_INLINE_MIMES = new Set([
        "text/plain",
        "text/markdown",
        "text/csv",
        "application/json",
        "image/png",
        "image/jpeg",
        "image/gif",
        "image/webp",
        "application/pdf",
      ]);
      const baseMime = String(read.meta.mime || "application/octet-stream").split(";")[0].trim().toLowerCase();
      const allowInline = url.searchParams.get("inline") === "1" && SAFE_INLINE_MIMES.has(baseMime);
      const dispType = allowInline ? "inline" : "attachment";
      const asciiName = read.meta.name.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_") || "file.bin";
      res.writeHead(200, {
        "Content-Type": read.meta.mime || "application/octet-stream",
        "Content-Length": read.buffer.byteLength,
        "Content-Disposition": `${dispType}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(read.meta.name)}`,
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(read.buffer);
      return;
    }

    return sendError(res, 404, `未知接口: ${method} ${pathname}`, "not_found");
  }

  const server = http.createServer(async (req, res) => {
    res._acceptEncoding = String(req.headers["accept-encoding"] || "");
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = url.pathname;

      // 根路径携带 ?token= 时核验机主 Token 并种入 HttpOnly 会话 Cookie，302 剥离 URL 敏感参数。
      if ((req.method || "GET") === "GET" && pathname === "/") {
        const qToken = url.searchParams.get("token");
        const curOwnerToken = getOwnerToken();
        if (qToken && curOwnerToken && timingSafeEqualStr(qToken, curOwnerToken)) {
          const cookieVal = createSessionCookieValue(curOwnerToken, approvalPrivateKey);
          res.writeHead(302, {
            Location: "/",
            "Set-Cookie": buildSetSessionCookieHeader(req, cookieVal),
            "Cache-Control": "no-store",
          });
          res.end();
          return;
        }
        return serveStaticFile(res, WEB_ROOT, "index.html");
      }

      // 一次性审批链接：令牌本身就是凭据，不走机主鉴权
      const approveMatch = /^\/approve\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(pathname);
      if (approveMatch) {
        await handleApprovalLinkRequest(req, res, approveMatch[1], { approvalLinks, taskService, store });
        return;
      }

      if (pathname.startsWith("/api/") || pathname === "/.well-known/agent.json") {
        await handleApi(req, res, url);
        return;
      }

      if ((req.method || "GET") === "GET") {
        // 部分浏览器固定请求 /favicon.ico，不跟随 <link rel="icon">，复用 PNG 避免 404
        if (pathname === "/favicon.ico") return serveStaticFile(res, WEB_ROOT, "favicon-32.png");
        return serveStaticFile(res, WEB_ROOT, pathname);
      }

      sendError(res, 404, "Not Found", "not_found");
    } catch (err) {
      const status = Number(err?.statusCode) || 500;
      const code = err?.code || "internal_error";
      sendError(res, status, err?.message || "服务器内部错误", code);
    }
  });

  // 长轮询hold最高 40s，Node HTTP requestTimeout 设充裕但不过长。
  server.requestTimeout = 90_000;
  server.keepAliveTimeout = 65_000;

  return { server, listen, enrichStateSnapshot };
}
