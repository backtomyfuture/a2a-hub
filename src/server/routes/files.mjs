// 中转附件上传、元数据与下载。

import { actorCanAccessFile, actorCanSeeTask } from "../auth.mjs";
import {
  MAX_UPLOAD_BYTES,
  etagMatches,
  readJsonBody,
  readRawBody,
  sendError,
  sendJson,
} from "./helpers.mjs";

export async function handleFileRoutes(ctx) {
  const { req, res, url, method, pathname, actor, store, fileStore, getHubUrl } = ctx;
  let m;
  if (method === "POST" && pathname === "/api/v1/files") {
    if (!fileStore) return sendError(res, 500, "FileStore 未就绪", "no_file_store");
    const ct = String(req.headers["content-type"] || "").toLowerCase();
    const headerName = req.headers["x-file-name"];
    const headerMime = req.headers["x-file-mime"];
    let buf;
    let name = headerName != null && String(headerName).trim() !== "" ? String(headerName) : undefined;
    let mime = headerMime != null && String(headerMime).trim() !== "" ? String(headerMime) : undefined;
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
      if (taskId) {
        const targetTask = store.getTask(taskId);
        if (!targetTask) return sendError(res, 404, "关联任务不存在", "task_not_found");
        if (!actorCanSeeTask(actor, targetTask, store)) {
          return sendError(res, 403, "无权向该任务上传附件", "forbidden");
        }
      }
      const explicitMime = mime ? (mime.split(";")[0].trim() || undefined) : undefined;
      const meta = fileStore.put({
        buffer: buf,
        name: name || "file.bin",
        mime: explicitMime || ct.split(";")[0].trim() || "application/octet-stream",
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

    if (name) {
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
    const explicitMime = mime ? (mime.split(";")[0].trim() || undefined) : undefined;
    const finalMime = explicitMime || ct.split(";")[0].trim() || "application/octet-stream";
    const storeMaxBytes = Number(fileStore.maxFileBytes);
    const effectiveMaxBytes =
      Number.isFinite(storeMaxBytes) && storeMaxBytes > 0
        ? Math.min(MAX_UPLOAD_BYTES, Math.trunc(storeMaxBytes))
        : MAX_UPLOAD_BYTES;
    const rawContentLength = req.headers["content-length"];
    const declaredLength =
      rawContentLength !== undefined && rawContentLength !== null && String(rawContentLength).trim() !== ""
        ? Number(rawContentLength)
        : null;
    if (declaredLength !== null && Number.isFinite(declaredLength) && declaredLength > effectiveMaxBytes) {
      try {
        req.pause();
      } catch {}
      return sendError(res, 413, `文件超出大小限制 (${effectiveMaxBytes} bytes)`, "payload_too_large");
    }

    let meta;
    try {
      if (typeof fileStore.putFromStream === "function") {
        // 优先流式落盘 + 增量 SHA-256，并在托管模式下由 FileStore 统一执行硬限、预留与磁盘底线
        meta = await fileStore.putFromStream(req, {
          name: name || "file.bin",
          mime: finalMime,
          ownerNode: actor.id,
          taskId,
          maxBytes: effectiveMaxBytes,
          ...(declaredLength !== null && Number.isFinite(declaredLength) && declaredLength >= 0
            ? { expectedBytes: Math.trunc(declaredLength) }
            : {}),
        });
      } else {
        buf = await readRawBody(req, effectiveMaxBytes);
        meta = fileStore.put({
          buffer: buf,
          name: name || "file.bin",
          mime: finalMime,
          ownerNode: actor.id,
          taskId,
        });
      }
    } catch (err) {
      const status = Number(err?.statusCode) || 500;
      if ((status === 413 || status === 507 || status === 503) && !req.readableEnded) {
        try {
          req.pause();
        } catch {}
        if (status !== 413 && !res.headersSent) {
          res.setHeader("Connection", "close");
        }
      }
      throw err;
    }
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
    const meta = store.getFileMeta(m[1]);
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
    const meta = store.getFileMeta(m[1]);
    if (!meta) return sendError(res, 404, "文件不存在或已过期", "not_found");
    if (!actorCanAccessFile(actor, meta, store)) {
      return sendError(res, 403, "无权下载该文件", "forbidden");
    }
    const etag = `"file-${meta.id}"`;
    const cacheControl = "private, max-age=86400, immutable";
    if (etagMatches(req.headers?.["if-none-match"], etag)) {
      res.writeHead(304, {
        ETag: etag,
        "Cache-Control": cacheControl,
        "X-Content-Type-Options": "nosniff",
      });
      res.end();
      return true;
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
    const buildHeaders = (fileMeta, byteLength) => {
      const baseMime = String(fileMeta.mime || "application/octet-stream").split(";")[0].trim().toLowerCase();
      const allowInline = url.searchParams.get("inline") === "1" && SAFE_INLINE_MIMES.has(baseMime);
      const dispType = allowInline ? "inline" : "attachment";
      const asciiName = fileMeta.name.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_") || "file.bin";
      return {
        "Content-Type": fileMeta.mime || "application/octet-stream",
        "Content-Length": byteLength,
        "Content-Disposition": `${dispType}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(fileMeta.name)}`,
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "X-Content-Type-Options": "nosniff",
        ETag: etag,
        "Cache-Control": cacheControl,
      };
    };

    if (typeof fileStore.createReadStream === "function") {
      const opened = fileStore.createReadStream(m[1]);
      if (!opened || !opened.stream) {
        return sendError(res, 404, "文件不存在或已过期", "not_found");
      }
      const fileMeta = opened.meta || meta;
      const stream = opened.stream;
      res.writeHead(200, buildHeaders(fileMeta, Number(fileMeta.size || 0)));
      const onClose = () => {
        if (!stream.destroyed) stream.destroy();
      };
      res.once("close", onClose);
      stream.once("error", () => {
        res.off("close", onClose);
        if (!res.headersSent) {
          sendError(res, 404, "文件不存在或已过期", "not_found");
        } else if (!res.destroyed) {
          res.destroy();
        }
      });
      stream.once("end", () => {
        res.off("close", onClose);
      });
      stream.pipe(res);
      return true;
    }

    const read = fileStore.readBuffer(m[1]);
    if (!read) return sendError(res, 404, "文件不存在或已过期", "not_found");
    res.writeHead(200, buildHeaders(read.meta, read.buffer.byteLength));
    res.end(read.buffer);
    return true;
  }
  return false;
}
