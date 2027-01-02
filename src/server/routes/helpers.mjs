// 共享的 HTTP 响应、请求体读取、静态资源与路由级权限守卫。
// 权限 helper 只统一判定结构，错误文案仍由调用方按原接口传入，避免行为变化。

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { isLeaderLikeActor } from "../auth.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
export const WEB_ROOT = path.resolve(REPO_ROOT, "src", "web");

export const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
export const DEFAULT_BODY_TIMEOUT_MS = 90_000;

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
const GZIP_MIN_BYTES = 4096;
const STATIC_GZIP_MIN_BYTES = 1024;
const MAX_CACHED_STATIC_BYTES = 2 * 1024 * 1024;
const MAX_STATIC_CACHE_ENTRIES = 128;
const _staticAssetCache = new Map();

function acceptsGzip(res) {
  return /\bgzip\b/i.test(String(res?._acceptEncoding || ""));
}

export function etagMatches(ifNoneMatchHeader, etag) {
  if (!ifNoneMatchHeader || !etag) return false;
  const raw = String(ifNoneMatchHeader).trim();
  if (!raw) return false;
  if (raw === "*") return true;
  const stripWeak = (v) => String(v || "").trim().replace(/^W\//i, "");
  const target = stripWeak(etag);
  for (const part of raw.split(",")) {
    const candidate = stripWeak(part);
    if (candidate && candidate === target) return true;
  }
  return false;
}

function deferSocketCloseUntilRequestDrained(res) {
  // Connection: close 会让 Node 在 writeHead 时把 res._last 置为 true，响应写完即
  // destroySoon。若此时套接字里还有未读的超限正文，macOS/Linux 会以 TCP RST 收场，
  // 客户端 fetch 就会变成 "fetch failed" / ECONNRESET。
  // 先清除 _last 并保持套接字，丢弃残留字节后再关掉（带短超时兜底），确保 413 JSON 完整送达。
  const req = res.req;
  const socket = res.socket;
  if (!req || !socket || req.readableEnded) return;
  res.shouldKeepAlive = true;
  res._last = false;
  let closed = false;
  let timer = null;
  const detach = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    req.off("end", close);
    req.off("aborted", close);
    req.off("error", close);
    socket.off("close", cleanup);
  };
  const close = () => {
    if (closed) return;
    closed = true;
    detach();
    try { socket.end(); } catch {}
  };
  const cleanup = () => {
    if (closed) return;
    closed = true;
    detach();
  };
  timer = setTimeout(close, 2000);
  if (typeof timer.unref === "function") timer.unref();
  req.once("end", close);
  req.once("aborted", close);
  req.once("error", close);
  socket.once("close", cleanup);
  try { req.resume(); } catch {}
}

export function sendJson(res, status, data, extraHeaders = {}, opts = {}) {
  if (res.writableEnded || res.destroyed) return true;
  const req = opts?.req || extraHeaders?.req || res?.req || null;
  const etag = String(opts?.etag || extraHeaders?.etag || extraHeaders?.ETag || "").trim();
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };
  if (extraHeaders && typeof extraHeaders === "object") {
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (k === "req" || k === "etag") continue;
      if (v !== undefined) headers[k] = v;
    }
  }
  if (etag) headers.ETag = etag;
  if (etag && status === 200 && req && etagMatches(req.headers?.["if-none-match"], etag)) {
    res.writeHead(304, {
      ETag: etag,
      "Cache-Control": headers["Cache-Control"] || "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.end();
    return true;
  }
  // 请求体未读完时先排空再关闭连接，避免残留字节污染后续请求或响应被 RST 丢弃。
  const drainBeforeClose = (status === 413 || status === 507 || status === 503) && req && !req.readableEnded;
  if ((drainBeforeClose || status === 408) && !headers.Connection && !headers.connection) {
    headers.Connection = "close";
  }
  const pre = opts?.preSerializedJson;
  const buf = Buffer.isBuffer(pre)
    ? pre
    : typeof pre === "string"
      ? Buffer.from(pre, "utf8")
      : Buffer.from(JSON.stringify(data), "utf8");
  if (buf.byteLength >= GZIP_MIN_BYTES && acceptsGzip(res)) {
    // >= 4 KiB 响应使用 libuv 线程池异步 gzip（level 4），避免阻塞主事件循环
    zlib.gzip(buf, { level: 4 }, (err, gz) => {
      if (res.writableEnded || res.destroyed) return;
      if (err) {
        headers["Content-Length"] = buf.byteLength;
        res.writeHead(status, headers);
        if (drainBeforeClose) deferSocketCloseUntilRequestDrained(res);
        res.end(buf);
        return;
      }
      headers["Content-Encoding"] = "gzip";
      headers["Vary"] = "Accept-Encoding";
      headers["Content-Length"] = gz.byteLength;
      res.writeHead(status, headers);
      if (drainBeforeClose) deferSocketCloseUntilRequestDrained(res);
      res.end(gz);
    });
    return true;
  }
  headers["Content-Length"] = buf.byteLength;
  res.writeHead(status, headers);
  if (drainBeforeClose) deferSocketCloseUntilRequestDrained(res);
  res.end(buf);
  return true;
}

export function sendError(res, status, message, code = "error", extra = null) {
  const payload = { ok: false, error: code, message };
  if (extra && typeof extra === "object") {
    if (Array.isArray(extra.available_models)) payload.available_models = extra.available_models;
    if (extra.requested_model) payload.requested_model = extra.requested_model;
    if (Array.isArray(extra.available_workspaces)) payload.available_workspaces = extra.available_workspaces;
    if (extra.requested_workspace) payload.requested_workspace = extra.requested_workspace;
    if (Array.isArray(extra.constraints)) payload.constraints = extra.constraints;
    if (extra.details && typeof extra.details === "object") payload.details = extra.details;
  }
  sendJson(res, status, payload);
  return true;
}

export function readRawBody(
  req,
  maxBytes = MAX_JSON_BODY_BYTES,
  { timeoutMs = DEFAULT_BODY_TIMEOUT_MS } = {}
) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers?.["content-length"]);
    if (Number.isFinite(declared) && declared > maxBytes) {
      const err = new Error("请求体过大");
      err.statusCode = 413;
      err.code = "payload_too_large";
      try { req.pause(); } catch {}
      reject(err);
      return;
    }
    const chunks = [];
    let total = 0;
    let settled = false;
    let timer = null;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      fn(value);
    };
    const onData = (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error("请求体过大");
        err.statusCode = 413;
        err.code = "payload_too_large";
        // 暂停读取但先不销毁套接字，好让调用方返回完整的 413 JSON。
        try { req.pause(); } catch {}
        done(reject, err);
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => done(resolve, Buffer.concat(chunks));
    const onError = (err) => done(reject, err);
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        const err = new Error("请求体读取超时");
        err.statusCode = 408;
        err.code = "request_timeout";
        try { req.pause(); } catch {}
        done(reject, err);
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
    }
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
  });
}

export async function readJsonBody(req) {
  const buf = await readRawBody(req, MAX_JSON_BODY_BYTES);
  const raw = buf.toString("utf8").trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      const err = new Error("请求体必须是 JSON 对象");
      err.statusCode = 400;
      err.code = "invalid_body";
      throw err;
    }
    return parsed;
  } catch (err) {
    if (err.statusCode) throw err;
    const parseErr = new Error("JSON 解析失败");
    parseErr.statusCode = 400;
    parseErr.code = "invalid_json";
    throw parseErr;
  }
}

export function serveStaticFile(res, rootDir, relPath, req = res?.req) {
  const safeRel = String(relPath || "").replace(/^\/+/, "");
  const fullPath = path.resolve(rootDir, safeRel);
  if (!fullPath.startsWith(rootDir + path.sep) && fullPath !== rootDir) {
    sendError(res, 403, "Forbidden", "forbidden");
    return true;
  }
  let stat;
  try {
    stat = fs.statSync(fullPath);
  } catch {
    _staticAssetCache.delete(fullPath);
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return true;
  }
  if (!stat.isFile()) {
    _staticAssetCache.delete(fullPath);
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return true;
  }
  const ext = path.extname(fullPath).toLowerCase();
  const contentType = MIME_BY_EXT[ext] || "application/octet-stream";

  let cached = _staticAssetCache.get(fullPath);
  if (
    !cached ||
    cached.mtimeMs !== stat.mtimeMs ||
    cached.ctimeMs !== stat.ctimeMs ||
    cached.size !== stat.size ||
    cached.ino !== stat.ino
  ) {
    if (stat.size <= MAX_CACHED_STATIC_BYTES) {
      const rawBuf = fs.readFileSync(fullPath);
      const etag = `"${crypto.createHash("sha1").update(rawBuf).digest("hex").slice(0, 16)}"`;
      const gzipBuf = (COMPRESSIBLE_EXTS.has(ext) && rawBuf.byteLength >= STATIC_GZIP_MIN_BYTES)
        ? zlib.gzipSync(rawBuf, { level: 6 })
        : null;
      cached = {
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        size: stat.size,
        ino: stat.ino,
        etag,
        contentType,
        rawBuf,
        gzipBuf,
      };
      if (_staticAssetCache.size >= MAX_STATIC_CACHE_ENTRIES && !_staticAssetCache.has(fullPath)) {
        const oldest = _staticAssetCache.keys().next().value;
        if (oldest !== undefined) _staticAssetCache.delete(oldest);
      }
      _staticAssetCache.set(fullPath, cached);
    } else {
      _staticAssetCache.delete(fullPath);
      cached = null;
    }
  }

  if (cached) {
    const useGzip = Boolean(cached.gzipBuf && acceptsGzip(res));
    const effectiveEtag = useGzip ? `${cached.etag.slice(0, -1)}-gz"` : cached.etag;
    const varyHeader = cached.gzipBuf ? { Vary: "Accept-Encoding" } : {};
    if (etagMatches(req?.headers?.["if-none-match"], effectiveEtag)) {
      res.writeHead(304, {
        ETag: effectiveEtag,
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
        ...varyHeader,
      });
      res.end();
      return true;
    }
    const headers = {
      "Content-Type": cached.contentType,
      "Cache-Control": "no-cache",
      ETag: effectiveEtag,
      "X-Content-Type-Options": "nosniff",
      ...varyHeader,
    };
    if (useGzip) {
      headers["Content-Encoding"] = "gzip";
      headers["Content-Length"] = cached.gzipBuf.byteLength;
      res.writeHead(200, headers);
      res.end(cached.gzipBuf);
      return true;
    }
    headers["Content-Length"] = cached.rawBuf.byteLength;
    res.writeHead(200, headers);
    res.end(cached.rawBuf);
    return true;
  }

  const etag = `W/"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`;
  if (etagMatches(req?.headers?.["if-none-match"], etag)) {
    res.writeHead(304, {
      ETag: etag,
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
    });
    res.end();
    return true;
  }
  res.writeHead(200, {
    "Content-Type": contentType,
    "Cache-Control": "no-cache",
    ETag: etag,
    "Content-Length": stat.size,
    "X-Content-Type-Options": "nosniff",
  });
  const stream = fs.createReadStream(fullPath);
  const onClose = () => {
    if (!stream.destroyed) stream.destroy();
  };
  res.once("close", onClose);
  stream.once("error", () => {
    res.off("close", onClose);
    if (!res.destroyed) res.destroy();
  });
  stream.once("end", () => {
    res.off("close", onClose);
  });
  stream.pipe(res);
  return true;
}

export function requireOwner(res, actor) {
  if (actor.kind !== "owner") {
    sendError(res, 403, "仅机主可访问此接口", "owner_required");
    return false;
  }
  return true;
}

export function requireOwnerOrLeader(
  res,
  actor,
  message = "仅机主或总管 Agent (Leader) 可访问此接口",
  code = "leader_required"
) {
  if (!isLeaderLikeActor(actor)) {
    sendError(res, 403, message, code);
    return false;
  }
  return true;
}

export function requireLeaderAccess(res, actor, { deviceMessage, leaderMessage }) {
  if (actor.kind === "device") {
    sendError(res, 403, deviceMessage, "forbidden");
    return false;
  }
  if (actor.kind === "agent" && actor.role !== "leader") {
    sendError(res, 403, leaderMessage, "leader_required");
    return false;
  }
  return true;
}

export function requireSelfOrOwner(res, actor, agentId, message) {
  const isSelf = (actor.kind === "agent" || actor.kind === "controller") && actor.id === agentId;
  if (actor.kind !== "owner" && !isSelf) {
    sendError(res, 403, message, "forbidden");
    return false;
  }
  return true;
}

