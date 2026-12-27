// 路径生成、发现与 resource 校验共享同一套语法。这里不查助手是否存在。
import { isValidAgentId } from "./access.mjs";

export const MCP_BASE_PATH = "/api/v1/mcp";
const AGENTS = `${MCP_BASE_PATH}/agents/`;
const PRM = "/.well-known/oauth-protected-resource";
const AS = "/.well-known/oauth-authorization-server";

export function buildAgentMcpPath(agentId) {
  if (!isValidAgentId(agentId)) throw new Error("非法 Agent ID");
  return AGENTS + agentId;
}

export function buildAgentMcpUrl(origin, agentId) {
  return origin.replace(/\/+$/, "") + buildAgentMcpPath(agentId);
}

export function buildProtectedResourceMetadataUrl(origin, agentId = "") {
  return origin.replace(/\/+$/, "") + PRM + (agentId ? buildAgentMcpPath(agentId) : MCP_BASE_PATH);
}

export function isOAuthPath(pathname) {
  return pathname.startsWith("/.well-known/oauth-") || pathname.startsWith("/oauth/");
}

export function parseMcpEndpointPath(path) {
  if (path === MCP_BASE_PATH) return { kind: "generic", agentId: "" };
  if (!path.startsWith(AGENTS)) return null;
  const agentId = path.slice(AGENTS.length);
  return isValidAgentId(agentId) ? { kind: "agent", agentId } : null;
}

export function parseOAuthDiscoveryPath(path) {
  const prefix = path.startsWith(PRM) ? PRM : path.startsWith(AS) ? AS : "";
  if (!prefix) return null;
  const route = parseMcpEndpointPath(path.slice(prefix.length) || MCP_BASE_PATH);
  return route && { surface: prefix === PRM ? "prm" : "as", ...route };
}

function isMcpPath(path) {
  return path === MCP_BASE_PATH || path === MCP_BASE_PATH + "/" ||
    path === MCP_BASE_PATH + "/agents" || path.startsWith(AGENTS) ||
    path.startsWith(PRM) || path.startsWith(AS);
}

// 对照 HTTP 原始路径与网关实际分发的 pathname，避免 URL 自动折叠点段或反斜杠后串到另一助手。
// 仅将异常分隔符用于识别需要拒绝的请求，绝不用修正后的路径路由。
export function parseRawMcpRoute(raw, pathname = new URL(raw, "http://127.0.0.1").pathname) {
  const path = raw.split(/[?#]/, 1)[0].replace(/^https?:\/\/[^/\\]+/i, "");
  if (!isMcpPath(pathname) && !isMcpPath(path)) {
    if (!/[%\\]|\/\//.test(path) || !isMcpPath(path.replace(/%2f|%5c|\\/gi, "/").replace(/\/+/g, "/"))) {
      return { handled: false, ok: true };
    }
  }
  const route = parseMcpEndpointPath(path) || parseOAuthDiscoveryPath(path);
  if (route && path === pathname && !raw.includes("#") && !(route.agentId && raw.includes("?"))) {
    return { handled: true, ok: true };
  }
  return { handled: true, ok: false, status: 400, code: "invalid_mcp_path", message: "非法的 MCP 或 OAuth 发现路径" };
}

// 先核对原文，防止 URL 解析器丢弃空 userinfo、空 query、片段或路径点段。
function parseResourceUrl(raw) {
  if (typeof raw !== "string" || /[\s\\\x00-\x1f\x7f?#%@]/.test(raw)) return null;
  const match = /^https?:\/\/[^/]+(\/.*)?$/i.exec(raw);
  if (!match) return null;
  try {
    const url = new URL(raw);
    return url.pathname === (match[1] || "/") ? url : null;
  } catch {
    return null;
  }
}

export function normalizeOAuthOrigin(raw) {
  const url = parseResourceUrl(raw);
  return url?.pathname === "/" ? url.origin : "";
}

export function parseOAuthResource(resource, origin = "") {
  const expected = origin ? normalizeOAuthOrigin(origin) : "";
  const invalid = { ok: false, error: "invalid_target" };
  if (origin && !expected) return invalid;
  if (resource === undefined || resource === "") {
    return { ok: true, empty: true, kind: "none", agentId: "", resource: "", origin: expected };
  }
  const url = parseResourceUrl(resource);
  if (!url || (expected && url.origin !== expected)) return invalid;
  // 兼容现有客户端传根地址或带尾斜杠的通用 resource。专属地址只认一种写法。
  let path = url.pathname;
  if (path === "/") path = "";
  if (path === MCP_BASE_PATH + "/") path = MCP_BASE_PATH;
  const route = parseMcpEndpointPath(path || MCP_BASE_PATH);
  if (!route) return invalid;
  return { ok: true, empty: false, ...route, resource: url.origin + path, origin: url.origin };
}
