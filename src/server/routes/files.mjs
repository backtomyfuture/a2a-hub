// 中转附件上传、元数据与下载。

import { actorCanAccessFile, actorCanSeeTask } from "../auth.mjs";
import { isPendingFileMeta } from "../../store/files.mjs";
import {
  MAX_UPLOAD_BYTES,
  readJsonBody,
  readRawBody,
  sendError,
  sendJson,
} from "./helpers.mjs";

export async function handleFileRoutes(ctx) {
  const {
    req, res, url, method, pathname, actor,
    store, taskService, workflowService, broker, fileStore, webhooks, notifier, schedules,
    approvalPublicKey, approvalPrivateKey, feishuApproval,
    configDir, hubDeviceId, getOwnerToken, getHubUrl, curOwnerToken,
    enrichStateSnapshot, formatAgentsPublicList, loggedDeprecatedKit,
  } = ctx;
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
    let fileId = String(req.headers["x-file-id"] || url.searchParams.get("file_id") || "").trim();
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
      if (body.file_id) fileId = String(body.file_id).trim();
    } else {
      buf = await readRawBody(req, MAX_UPLOAD_BYTES);
      if (name) {
        try {
          name = decodeURIComponent(name);
        } catch {}
      }
    }
    if (taskId) {
      const targetTask = store.getTask(taskId);
      if (!targetTask) return sendError(res, 404, "关联任务不存在", "task_not_found");
      if (!actorCanSeeTask(actor, targetTask, store)) {
        return sendError(res, 403, "无权向该任务上传附件", "forbidden");
      }
    }
    const explicitMime = mime ? (mime.split(";")[0].trim() || undefined) : undefined;
    const meta = fileId
      ? fileStore.complete(fileId, {
          buffer: buf,
          name,
          mime: explicitMime,
          ownerNode: actor.id,
          taskId,
          actor,
        })
      : fileStore.put({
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
    const meta = fileStore.getMeta(m[1]);
    if (!meta) return sendError(res, 404, "文件不存在或已过期", "not_found");
    if (!actorCanAccessFile(actor, meta, store)) {
      return sendError(res, 403, "无权下载该文件", "forbidden");
    }
    if (isPendingFileMeta(meta)) {
      return sendError(res, 409, "附件尚未完成上传，请先将原始字节 POST 到 /api/v1/files（请求头带 X-File-Id）", "file_upload_pending");
    }
    const read = fileStore.readBuffer(m[1]);
    if (!read) return sendError(res, 404, "文件不存在或已过期", "not_found");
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
    return true;
  }
  return false;
}
