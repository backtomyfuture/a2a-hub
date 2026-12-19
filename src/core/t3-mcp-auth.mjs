// 本机 T3 Code MCP 运行时发现、OAuth 2.1 + PKCE 授权与 0600 凭据管理。
// access_token 只落本机，绝不上报 Hub、不写 workers.json、不进日志或回执。

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { splitCommandLine } from "./proc.mjs";

export const T3_MCP_AUTH_FILENAME = "t3-mcp-auth.json";
export const T3_MCP_AUTH_VERSION = 2;
export const T3_MCP_TOKEN_SKEW_MS = 60_000;
export const T3_MCP_DEFAULT_EXPIRES_IN_SEC = 2_592_000;
const AUTH_FILE_MODE = 0o600;

function expandHomePath(raw, homeDir) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (s === "~") return homeDir;
  if (s.startsWith("~/") || s.startsWith("~\\")) return path.join(homeDir, s.slice(2));
  return s;
}

function readJsonFile(filePath, fsImpl) {
  try {
    return JSON.parse(fsImpl.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function atomicWriteSecretJson(filePath, data, fsImpl) {
  const dir = path.dirname(filePath);
  fsImpl.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const body = `${JSON.stringify(data, null, 2)}\n`;
  fsImpl.writeFileSync(tmp, body, { mode: AUTH_FILE_MODE });
  try {
    fsImpl.chmodSync(tmp, AUTH_FILE_MODE);
  } catch {}
  fsImpl.renameSync(tmp, filePath);
  try {
    fsImpl.chmodSync(filePath, AUTH_FILE_MODE);
  } catch {}
}

export function t3McpAuthPath(configDir) {
  return path.join(String(configDir || ""), T3_MCP_AUTH_FILENAME);
}

export function extractT3BaseDirFromCommand(command, { homeDir = os.homedir() } = {}) {
  const parts = splitCommandLine(command || "");
  for (let i = 0; i < parts.length; i += 1) {
    const tok = String(parts[i] || "");
    if (tok === "--base-dir" && i + 1 < parts.length) {
      return expandHomePath(parts[i + 1], homeDir);
    }
    if (tok.startsWith("--base-dir=")) {
      return expandHomePath(tok.slice("--base-dir=".length), homeDir);
    }
  }
  return "";
}

// baseDir 优先级：命令 --base-dir > T3CODE_HOME > ~/.t3。
export function resolveT3BaseDir({
  worker = null,
  command = "",
  baseDir = "",
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const explicit = expandHomePath(baseDir, homeDir);
  if (explicit) return path.resolve(explicit);
  const fromCmd = extractT3BaseDirFromCommand(command || worker?.command || "", { homeDir });
  if (fromCmd) return path.resolve(fromCmd);
  const t3Home = expandHomePath(env?.T3CODE_HOME, homeDir);
  if (t3Home) return path.resolve(t3Home);
  return path.resolve(path.join(homeDir, ".t3"));
}

export function t3ServerRuntimePath(baseDir) {
  return path.join(String(baseDir || ""), "userdata", "server-runtime.json");
}

export function isProcessAlive(pid, { killFn = process.kill } = {}) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    killFn(n, 0);
    return true;
  } catch (err) {
    // EPERM 表示进程存在但当前用户无信号权限，仍视为存活。
    return err?.code === "EPERM";
  }
}

const LOOPBACK_V4_RE = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

export function isLoopbackHostname(hostname) {
  const h = String(hostname || "").trim().toLowerCase();
  return h === "localhost" || h === "[::1]" || h === "::1" || LOOPBACK_V4_RE.test(h);
}

// server-runtime.json 是本机文件，可能被篡改；Bearer 与 OAuth 流量只允许发往本机回环地址。
function normalizeOrigin(raw) {
  const s = String(raw || "").trim().replace(/\/+$/, "");
  if (!s) return "";
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    if (u.username || u.password) return "";
    if (!isLoopbackHostname(u.hostname)) return "";
    return u.origin;
  } catch {
    return "";
  }
}

export function readLiveT3RuntimeState({
  baseDir,
  homeDir = os.homedir(),
  env = process.env,
  fsImpl = fs,
  isAliveFn = isProcessAlive,
  worker = null,
  command = "",
} = {}) {
  const resolvedBase = resolveT3BaseDir({ worker, command, baseDir, homeDir, env });
  const runtimePath = t3ServerRuntimePath(resolvedBase);
  const raw = readJsonFile(runtimePath, fsImpl);
  if (!raw || typeof raw !== "object") return null;
  const origin = normalizeOrigin(raw.origin);
  const pid = Number(raw.pid);
  if (!origin || !isAliveFn(pid)) return null;
  return {
    version: Number(raw.version) || 1,
    pid,
    origin,
    port: Number(raw.port) || 0,
    serverVersion: String(raw.serverVersion || "").trim(),
    base_dir: resolvedBase,
    runtime_path: runtimePath,
  };
}

export function readT3McpCredentialFile(configDir, { fsImpl = fs } = {}) {
  const authPath = t3McpAuthPath(configDir);
  const raw = readJsonFile(authPath, fsImpl);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw;
}

function safeResolve(p) {
  try {
    const s = String(p || "").trim();
    return s ? path.resolve(s) : "";
  } catch {
    return "";
  }
}

// 每个 T3 实例（base_dir）各存一份凭据，多个 T3 Worker 授权互不覆盖；兼容 v1 单条格式。
function readCredentialEntries(configDir, fsImpl) {
  const raw = readT3McpCredentialFile(configDir, { fsImpl });
  if (!raw) return [];
  if (raw.credentials && typeof raw.credentials === "object" && !Array.isArray(raw.credentials)) {
    return Object.values(raw.credentials).filter((c) => c && typeof c === "object" && !Array.isArray(c));
  }
  return [raw];
}

function credentialLooksValid(cred) {
  if (!cred || typeof cred !== "object") return false;
  if (typeof cred.access_token !== "string") return false;
  const token = cred.access_token.trim();
  const baseDir = typeof cred.base_dir === "string" ? cred.base_dir.trim() : "";
  const expiresAt = Number(cred.expires_at);
  return Boolean(token && baseDir && Number.isFinite(expiresAt));
}

function findCredentialForBase(entries, baseDir) {
  const want = safeResolve(baseDir);
  return entries.find((c) => credentialLooksValid(c) && safeResolve(c.base_dir) === want) || null;
}

export function getValidT3McpCredential(
  configDir,
  {
    baseDir = "",
    homeDir = os.homedir(),
    env = process.env,
    worker = null,
    command = "",
    now = Date.now(),
    fsImpl = fs,
  } = {}
) {
  const expectedBase = resolveT3BaseDir({ worker, command, baseDir, homeDir, env });
  const cred = findCredentialForBase(readCredentialEntries(configDir, fsImpl), expectedBase);
  if (!cred) return null;
  const token = cred.access_token.trim();
  const credBase = safeResolve(cred.base_dir);
  if (!(Number(cred.expires_at) > Number(now) + T3_MCP_TOKEN_SKEW_MS)) return null;
  return {
    version: Number(cred.version) || 1,
    base_dir: credBase,
    access_token: token,
    token_type: String(cred.token_type || "Bearer"),
    scope: String(cred.scope || ""),
    client_id: String(cred.client_id || ""),
    issued_at: Number(cred.issued_at) || 0,
    expires_at: Number(cred.expires_at),
  };
}

export function inspectT3McpStatus({
  configDir,
  baseDir = "",
  homeDir = os.homedir(),
  env = process.env,
  worker = null,
  command = "",
  now = Date.now(),
  fsImpl = fs,
  isAliveFn = isProcessAlive,
} = {}) {
  const resolvedBase = resolveT3BaseDir({ worker, command, baseDir, homeDir, env });
  const authPath = t3McpAuthPath(configDir);
  const runtime = readLiveT3RuntimeState({
    baseDir: resolvedBase,
    homeDir,
    env,
    fsImpl,
    isAliveFn,
  });
  const entries = readCredentialEntries(configDir, fsImpl).filter(credentialLooksValid);
  const matched = findCredentialForBase(entries, resolvedBase);
  const cred = matched || entries[0] || null;
  const hasCredential = Boolean(cred);
  const expiresAt = hasCredential ? Number(cred.expires_at) : 0;
  const expired = Boolean(hasCredential && !(expiresAt > Number(now) + T3_MCP_TOKEN_SKEW_MS));
  const baseMismatch = Boolean(hasCredential && !matched);
  const tokenOk = hasCredential;
  const serverOnline = Boolean(runtime);
  let reason = "";
  if (!hasCredential || !tokenOk) reason = "not_authorized";
  else if (baseMismatch) reason = "base_dir_mismatch";
  else if (expired) reason = "expired";
  else if (!serverOnline) reason = "server_offline";
  else if (String(cred.token_type || "Bearer") !== "Bearer") reason = "invalid_credential";
  const ready = !reason;
  return {
    ready,
    reason: ready ? "" : reason,
    has_credential: hasCredential,
    expired,
    expires_at: hasCredential ? expiresAt : null,
    server_online: serverOnline,
    origin: runtime?.origin || "",
    server_version: runtime?.serverVersion || "",
    base_dir: resolvedBase,
    auth_path: authPath,
  };
}

function writeCredentialEntries(configDir, entries, fsImpl) {
  const credentials = {};
  for (const c of entries) credentials[safeResolve(c.base_dir)] = c;
  atomicWriteSecretJson(t3McpAuthPath(configDir), { version: T3_MCP_AUTH_VERSION, credentials }, fsImpl);
}

function normalizeCredentialEntry(cred) {
  return {
    base_dir: safeResolve(cred.base_dir),
    access_token: String(cred.access_token || ""),
    token_type: "Bearer",
    scope: String(cred.scope || ""),
    client_id: String(cred.client_id || ""),
    issued_at: Number(cred.issued_at) || Date.now(),
    expires_at: Number(cred.expires_at) || 0,
  };
}

export function writeT3McpCredential(configDir, cred, { fsImpl = fs } = {}) {
  const entry = normalizeCredentialEntry(cred);
  const others = readCredentialEntries(configDir, fsImpl).filter(
    (c) => credentialLooksValid(c) && safeResolve(c.base_dir) !== entry.base_dir
  );
  writeCredentialEntries(configDir, [...others.map(normalizeCredentialEntry), entry], fsImpl);
  return { version: T3_MCP_AUTH_VERSION, ...entry };
}

// 401 后把到期时间提前，保留文件供 doctor 提示续授，同时让 getValid 立即失败。
// 不传 baseDir 时作废全部实例（无法判断是哪个实例被拒时宁可全部降级）。
export function invalidateT3McpCredential(configDir, { fsImpl = fs, now = Date.now(), baseDir = "" } = {}) {
  const entries = readCredentialEntries(configDir, fsImpl).filter(credentialLooksValid);
  const want = baseDir ? safeResolve(baseDir) : "";
  let changed = false;
  const next = entries.map((c) => {
    if (want && safeResolve(c.base_dir) !== want) return normalizeCredentialEntry(c);
    changed = true;
    return normalizeCredentialEntry({ ...c, expires_at: Number(now) });
  });
  if (!changed) return false;
  writeCredentialEntries(configDir, next, fsImpl);
  return true;
}

export function clearT3McpCredential(configDir, { fsImpl = fs, baseDir = "" } = {}) {
  const authPath = t3McpAuthPath(configDir);
  if (baseDir) {
    const want = safeResolve(baseDir);
    const entries = readCredentialEntries(configDir, fsImpl).filter(credentialLooksValid);
    const rest = entries.filter((c) => safeResolve(c.base_dir) !== want);
    if (rest.length > 0) {
      if (rest.length === entries.length) return false;
      writeCredentialEntries(configDir, rest.map(normalizeCredentialEntry), fsImpl);
      return true;
    }
  }
  try {
    fsImpl.unlinkSync(authPath);
    return true;
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    throw err;
  }
}

function base64Url(buf) {
  return Buffer.from(buf).toString("base64url");
}

function randomBase64Url(bytes = 32) {
  return base64Url(crypto.randomBytes(bytes));
}

function sha256Base64Url(text) {
  return base64Url(crypto.createHash("sha256").update(String(text)).digest());
}

async function readResponseBody(resp) {
  const text = await resp.text();
  if (!text) return { text: "", json: null };
  try {
    return { text, json: JSON.parse(text) };
  } catch {
    return { text, json: null };
  }
}

async function fetchJson(fetchImpl, url, opts = {}) {
  const resp = await fetchImpl(url, opts);
  const body = await readResponseBody(resp);
  return { resp, ...body };
}

function escapeHtmlText(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function htmlPage(title, body) {
  title = escapeHtmlText(title);
  body = escapeHtmlText(body);
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title>
<style>body{font-family:sans-serif;max-width:40rem;margin:3rem auto;line-height:1.6;color:#222}h1{font-size:1.25rem}</style>
</head><body><h1>${title}</h1><p>${body}</p></body></html>`;
}

function defaultOpenBrowser(url) {
  const platform = process.platform;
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

function listenLoopback() {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      resolve({ server, port });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server) return resolve();
    try {
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

export async function authorizeT3Mcp({
  configDir,
  baseDir = "",
  homeDir = os.homedir(),
  env = process.env,
  worker = null,
  command = "",
  fetchImpl = globalThis.fetch,
  openBrowser = true,
  onAuthUrl = null,
  timeoutMs = 300_000,
  fsImpl = fs,
  isAliveFn = isProcessAlive,
} = {}) {
  if (typeof fetchImpl !== "function") {
    throw new Error("当前环境缺少 fetch，无法发起 T3 MCP 授权");
  }
  const runtime = readLiveT3RuntimeState({
    baseDir,
    homeDir,
    env,
    worker,
    command,
    fsImpl,
    isAliveFn,
  });
  if (!runtime) {
    throw new Error("未发现正在运行的 T3 Code 服务（请先打开 T3 Code 桌面端或执行 t3 up）");
  }
  const origin = runtime.origin;
  const resource = `${origin}/mcp`;

  const pr = await fetchJson(fetchImpl, `${origin}/.well-known/oauth-protected-resource/mcp`, {
    headers: { Accept: "application/json" },
  });
  if (!pr.resp.ok) {
    throw new Error(`读取 T3 MCP 受保护资源元数据失败（HTTP ${pr.resp.status}）`);
  }
  const advertisedResource = String(pr.json?.resource || "").trim() || resource;

  const as = await fetchJson(fetchImpl, `${origin}/.well-known/oauth-authorization-server`, {
    headers: { Accept: "application/json" },
  });
  if (!as.resp.ok || !as.json) {
    throw new Error(`读取 T3 OAuth 授权服务器元数据失败（HTTP ${as.resp.status}）`);
  }
  const registrationEndpoint = String(as.json.registration_endpoint || "").trim();
  const authorizationEndpoint = String(as.json.authorization_endpoint || "").trim();
  const tokenEndpoint = String(as.json.token_endpoint || "").trim();
  if (!registrationEndpoint || !authorizationEndpoint || !tokenEndpoint) {
    throw new Error("T3 OAuth 元数据缺少 registration/authorization/token 端点");
  }
  // 元数据来自本机服务但不可盲信：授权码与 PKCE verifier 只能发回同源，浏览器只打开回环 http(s) 页面。
  const sameOrigin = (raw) => {
    try {
      return new URL(raw).origin === origin;
    } catch {
      return false;
    }
  };
  const loopbackHttp = (raw) => {
    try {
      const u = new URL(raw);
      return (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password && isLoopbackHostname(u.hostname);
    } catch {
      return false;
    }
  };
  if (!sameOrigin(registrationEndpoint) || !sameOrigin(tokenEndpoint)) {
    throw new Error("T3 OAuth 元数据的 registration/token 端点不属于本机 T3 服务，已拒绝");
  }
  if (!loopbackHttp(authorizationEndpoint)) {
    throw new Error("T3 OAuth 元数据的 authorization 端点不是本机 http(s) 地址，已拒绝");
  }

  const { server, port } = await listenLoopback();
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  let timeoutTimer = null;
  try {
    const reg = await fetchJson(fetchImpl, registrationEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        client_name: "a2a-hub",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
      }),
    });
    const clientId = String(reg.json?.client_id || "").trim();
    if (!clientId || (reg.resp.status !== 201 && reg.resp.status !== 200)) {
      throw new Error(`T3 动态客户端注册失败（HTTP ${reg.resp.status}）`);
    }

    const state = randomBase64Url(32);
    const codeVerifier = randomBase64Url(32);
    const codeChallenge = sha256Base64Url(codeVerifier);
    const authUrl = new URL(authorizationEndpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("resource", advertisedResource);

    const callback = await new Promise((resolve, reject) => {
      timeoutTimer = setTimeout(() => {
        reject(new Error("等待 T3 授权超时，请重新执行 ah workers auth t3"));
      }, Math.max(5_000, Number(timeoutMs) || 300_000));
      if (typeof timeoutTimer.unref === "function") timeoutTimer.unref();

      server.on("request", (req, res) => {
        try {
          const reqUrl = new URL(req.url || "/", redirectUri);
          if (reqUrl.pathname !== "/callback") {
            res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Not Found");
            return;
          }
          const err = String(reqUrl.searchParams.get("error") || "").trim();
          const errDesc = String(reqUrl.searchParams.get("error_description") || "").trim();
          const gotState = String(reqUrl.searchParams.get("state") || "");
          const code = String(reqUrl.searchParams.get("code") || "").trim();
          // 先校验 state：任意本机网页都能请求回环端口，state 不对的请求只拒绝、不终止本次授权。
          if (gotState !== state) {
            res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
            res.end(htmlPage("授权校验失败", "回调 state 不匹配，已忽略此请求。"));
            return;
          }
          if (err) {
            res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
            res.end(htmlPage("授权未完成", `T3 返回错误：${err}${errDesc ? `（${errDesc}）` : ""}。可关闭此页面后重试。`));
            resolve({ ok: false, error: err, error_description: errDesc });
            return;
          }
          if (!code) {
            res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
            res.end(htmlPage("授权失败", "回调缺少授权码。请关闭页面后重试。"));
            resolve({ ok: false, error: "missing_code" });
            return;
          }
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(htmlPage("授权成功", "a2a-hub 已完成本机 T3 MCP 授权，可以关闭此页面。"));
          resolve({ ok: true, code });
        } catch (e) {
          try {
            res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("callback error");
          } catch {}
          reject(e);
        }
      });

      if (typeof onAuthUrl === "function") onAuthUrl(authUrl.toString());
      if (openBrowser) defaultOpenBrowser(authUrl.toString());
    });

    if (!callback.ok) {
      throw new Error(
        `T3 授权被拒绝：${callback.error.slice(0, 200)}${callback.error_description ? ` (${callback.error_description.slice(0, 200)})` : ""}`
      );
    }

    // T3 token 端点契约要求 form-urlencoded，发 JSON 会失败。
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code: callback.code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: codeVerifier,
      resource: advertisedResource,
    });
    const tok = await fetchJson(fetchImpl, tokenEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
    });
    const accessToken = String(tok.json?.access_token || "").trim();
    if (!tok.resp.ok || !accessToken) {
      throw new Error(`T3 授权码换取令牌失败（HTTP ${tok.resp.status}）`);
    }
    const expiresIn = Number(tok.json?.expires_in);
    const ttlSec = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : T3_MCP_DEFAULT_EXPIRES_IN_SEC;
    const issuedAt = Date.now();
    const saved = writeT3McpCredential(
      configDir,
      {
        base_dir: runtime.base_dir,
        access_token: accessToken,
        scope: String(tok.json?.scope || ""),
        client_id: clientId,
        issued_at: issuedAt,
        expires_at: issuedAt + ttlSec * 1000,
      },
      { fsImpl }
    );
    return {
      ok: true,
      expires_at: saved.expires_at,
      scope: saved.scope,
      origin,
      base_dir: saved.base_dir,
    };
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    await closeServer(server);
  }
}

export async function revokeT3Mcp({
  configDir,
  baseDir = "",
  homeDir = os.homedir(),
  env = process.env,
  worker = null,
  command = "",
  fetchImpl = globalThis.fetch,
  fsImpl = fs,
  isAliveFn = isProcessAlive,
} = {}) {
  const resolvedBase = resolveT3BaseDir({ worker, command, baseDir, homeDir, env });
  const cred = findCredentialForBase(readCredentialEntries(configDir, fsImpl), resolvedBase);
  const token = cred ? cred.access_token.trim() : "";
  const runtime = readLiveT3RuntimeState({
    baseDir: resolvedBase,
    homeDir,
    env,
    worker,
    command,
    fsImpl,
    isAliveFn,
  });
  if (token && runtime && typeof fetchImpl === "function") {
    try {
      const form = new URLSearchParams({
        token,
        token_type_hint: "access_token",
      });
      await fetchImpl(`${runtime.origin}/oauth/mcp/revoke`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: form.toString(),
      });
    } catch {
      // 远端不可达时仍清理本地凭据，避免残留可用 token。
    }
  }
  clearT3McpCredential(configDir, { fsImpl, baseDir: resolvedBase });
  return { ok: true, revoked_remote: Boolean(token && runtime) };
}
