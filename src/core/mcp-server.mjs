// 零外部依赖原生 MCP (Model Context Protocol) 服务端与 Stdio 桥接器（JSON-RPC 2.0）。
// 同时支撑：
// 1. 网关 Streamable HTTP 入口：`POST /api/v1/mcp`（由 Bearer Token 自动绑定 Agent 身份与角色，对大模型上下文零暴露凭据）
// 2. 本机 Stdio 子命令入口：`ah mcp`（从环境变量 AH_URL/AH_TOKEN 或本地 configDir 读取凭据转发至 Hub）
//
// 实现已按职责拆到 src/core/mcp/：tools（声明式注册表）、present（只读脱敏视图）、
// handlers（工具执行）、rpc（JSON-RPC 分发）。本文件保持既有导出不变。

import crypto from "node:crypto";
import readline from "node:readline";
import { loadConfigJson, loadOwnerToken, readLiveHubUrl } from "./config.mjs";
import { GatewayClient } from "../client/gateway-client.mjs";
import { parseSimpleFlags } from "../client/inbox.mjs";

export { MCP_PROTOCOL_VERSION, MAX_MCP_WAIT_SEC, getMcpToolsForRole } from "./mcp/tools.mjs";
export { presentThreadForReader } from "./mcp/present.mjs";
export { handleMcpRpcMessage } from "./mcp/rpc.mjs";

export function resolveMcpActorContext(actor, store, { requestedAgentId = "", requestedRole = "" } = {}) {
  const reqId = String(requestedAgentId || "").trim();
  const reqRole = String(requestedRole || "").trim().toLowerCase();

  if (actor.kind === "agent") {
    if (reqId && reqId !== actor.id) {
      const err = new Error(`禁止冒充其他 Agent (${reqId})`);
      err.statusCode = 403;
      err.code = "impersonation_forbidden";
      throw err;
    }
    return {
      actorKind: "agent",
      agentId: actor.id,
      role: actor.role || "worker",
      agent: actor.agent,
      rawActor: actor,
    };
  }

  if (actor.kind === "controller") {
    if (reqId && reqId !== actor.id) {
      const err = new Error(`禁止冒充其他身份 (${reqId})`);
      err.statusCode = 403;
      err.code = "impersonation_forbidden";
      throw err;
    }
    return {
      actorKind: "controller",
      agentId: actor.id,
      role: "controller",
      agent: null,
      controller: actor.controller,
      rawActor: actor,
    };
  }

  if (actor.kind === "owner") {
    if (reqId && reqId !== "owner") {
      const ag = store.getAgent(reqId);
      const effectiveRole = ["leader", "worker", "all"].includes(reqRole)
        ? reqRole
        : ag?.role || "all";
      return {
        actorKind: "owner",
        agentId: reqId,
        role: effectiveRole,
        agent: ag || null,
        rawActor: actor,
      };
    }
    return {
      actorKind: "owner",
      agentId: "owner",
      role: ["leader", "worker", "all"].includes(reqRole) ? reqRole : "all",
      agent: null,
      rawActor: actor,
    };
  }

  if (actor.kind === "device") {
    // 设备凭据仅允许绑定归属本设备的 Agent；传入其他设备或独立 Agent ID 时一律忽略，防止冒充心跳或跨设备认领。
    const ownAgent = reqId ? store.getAgent(reqId) : null;
    const validOwnAgent = ownAgent && ownAgent.device_id === actor.id ? ownAgent : null;
    return {
      actorKind: "device",
      agentId: validOwnAgent ? validOwnAgent.id : "",
      role: "worker",
      agent: validOwnAgent,
      rawActor: actor,
    };
  }

  return {
    actorKind: actor.kind,
    agentId: "",
    role: "worker",
    agent: null,
    rawActor: actor,
  };
}

// 本机 Stdio MCP 入口（`ah mcp`）：通过标准输入输出接收 JSON-RPC 2.0，携带本地或环境变量凭据转发给 Hub `/api/v1/mcp`。
export async function runMcpStdioCommand(
  args = [],
  { configDir, stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, env = process.env, signals = process } = {}
) {
  const flags = parseSimpleFlags(args);
  const cfg = loadConfigJson(configDir);

  const hubUrl = String(
    flags.hub ||
      env.AH_URL ||
      env.AH_HUB_URL ||
      readLiveHubUrl(configDir) ||
      cfg.hubUrl ||
      "http://127.0.0.1:8787"
  ).replace(/\/+$/, "");

  const explicitToken = String(flags.token || env.AH_TOKEN || "").trim();
  const ownerFallback = explicitToken ? "" : String(loadOwnerToken(configDir, env) || "").trim();
  const token = (explicitToken || ownerFallback || String(cfg.agentToken || cfg.deviceToken || "").trim()).trim();
  const isScopedToken = /^(ah_ctl_|ah_ag_|ah_dev_|ah_oa_)/.test(token);
  if (!explicitToken && ownerFallback && !isScopedToken) {
    // 仅在真正回退为机主口令时向 stderr 输出提示，绝不污染 stdout JSON-RPC 帧
    stderr?.write?.(
      "[a2a-hub] 提示：当前 ah mcp 未指定控制端凭证，已回退使用机主口令（多窗口共用会抢同一条已读水位）。建议在控制台「设置」签发专属控制端 Token 并用 ah mcp --token ah_ctl_... 连接。\n"
    );
  }

  const isControllerToken = token.startsWith("ah_ctl_");
  const explicitAgent = String(flags.agent || "").trim();
  if (isControllerToken && explicitAgent) {
    throw new Error("控制端凭证不需要 --agent；请去掉该参数后重试，以免把旧的助手身份带进请求头。");
  }
  const agentId = isControllerToken
    ? ""
    : String(flags.agent || env.AH_AGENT || env.AH_AGENT_ID || cfg.agentId || "").trim();
  const role = String(flags.role || env.AH_ROLE || "").trim();

  const client = new GatewayClient(hubUrl, {
    token,
    defaultTimeoutMs: 45_000,
  });

  const extraHeaders = {
    "X-A2A-Mcp-Transport": "stdio",
    "X-A2A-Mcp-Session": crypto.randomUUID(),
  };
  if (agentId) extraHeaders["X-A2A-Node"] = agentId;
  if (role) extraHeaders["X-A2A-Role"] = role;

  const rl = readline.createInterface({
    input: stdin,
    terminal: false,
  });

  const writeLine = (obj) => {
    if (!obj) return;
    stdout.write(JSON.stringify(obj) + "\n");
  };

  const sessionAc = new AbortController();
  let departPromise = null;
  const departOnce = (timeoutMs) => {
    if (!departPromise) {
      departPromise = client.del("/api/v1/mcp", { headers: extraHeaders, timeoutMs }).catch(() => {});
    }
    return departPromise;
  };

  const onSignal = () => {
    if (sessionAc.signal.aborted) return;
    sessionAc.abort();
    void departOnce(1_500).finally(() => {
      try { rl.close(); } catch {}
    });
  };
  signals?.on?.("SIGINT", onSignal);
  signals?.on?.("SIGTERM", onSignal);

  try {
    for await (const rawLine of rl) {
      if (sessionAc.signal.aborted) break;
      const line = String(rawLine || "").trim();
      if (!line) continue;

      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        writeLine({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        });
        continue;
      }

      const isNotification =
        !Array.isArray(parsed) &&
        (parsed.id === undefined || parsed.id === null) &&
        String(parsed.method || "").startsWith("notifications/");

      try {
        const resp = await client.post("/api/v1/mcp", parsed, {
          headers: extraHeaders,
          timeoutMs: 45_000,
          signal: sessionAc.signal,
        });
        if (!isNotification && resp && typeof resp === "object" && (resp.jsonrpc === "2.0" || Array.isArray(resp))) {
          writeLine(resp);
        }
      } catch (err) {
        if (sessionAc.signal.aborted) break;
        if (isNotification) continue;
        writeLine({
          jsonrpc: "2.0",
          id: parsed?.id ?? null,
          error: {
            code: err?.status === 401 || err?.status === 403 ? -32001 : -32603,
            message: err?.message || "Hub MCP 请求失败",
          },
        });
      }
    }
  } finally {
    signals?.off?.("SIGINT", onSignal);
    signals?.off?.("SIGTERM", onSignal);
    await departOnce(5_000);
  }

  return 0;
}
