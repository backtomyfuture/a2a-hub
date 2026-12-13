// 文件中转存储与过期清理（共享 HubStore 的 hub.db files 表，Blob 落盘 <configDir>/files/blobs）。

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024;
export const DEFAULT_FILE_TTL_MS = 7 * 24 * 3600 * 1000;
export const FILE_ID_RE = /^[a-f0-9]{16,64}$/;
// MCP JSON-RPC 内联上传上限（512KB）。超过此值请直接走 POST /api/v1/files（上限 50MB）。
export const MCP_INLINE_MAX_BYTES = 512 * 1024;

export function inlineUploadTooLargeMessage(size, limit = MCP_INLINE_MAX_BYTES) {
  const n = Number(size) || 0;
  return (
    `内联上传仅支持 ${Math.round(limit / 1024)}KB（${limit} 字节）以内的文件，当前为 ${n} 字节。` +
    "请拆分/压缩后重试，或直接将原始字节 POST 到 /api/v1/files（上限 50MB），不要把大文件内容放进 MCP JSON-RPC。"
  );
}

const MIME_BY_EXT = {
  ".txt": "text/plain; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".yaml": "text/yaml; charset=utf-8",
  ".yml": "text/yaml; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".ts": "text/typescript; charset=utf-8",
  ".mts": "text/typescript; charset=utf-8",
  ".py": "text/x-python; charset=utf-8",
  ".sh": "text/x-shellscript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
};

export function guessMimeByFilename(name) {
  const ext = path.extname(String(name || "").trim()).toLowerCase();
  return MIME_BY_EXT[ext] || "application/octet-stream";
}

export function parseHubFileUri(uri) {
  const m = /^hub:\/\/files\/([a-f0-9]{16,64})$/.exec(String(uri || "").trim());
  return m ? m[1] : null;
}

export function extractHubFileId(att) {
  if (!att) return null;
  if (typeof att === "string") {
    const raw = att.trim();
    const byHub = parseHubFileUri(raw);
    if (byHub) return byHub;
    const m = /(?:^|\/)api\/v1\/files\/([a-f0-9]{16,64})(?:[/?#]|$)/.exec(raw);
    return m ? m[1] : null;
  }
  if (typeof att === "object") {
    for (const candidate of [att.uri, att.url, att.download_path]) {
      const hit = extractHubFileId(candidate);
      if (hit) return hit;
    }
    for (const rawId of [att.file_id, att.id]) {
      const s = String(rawId || "").trim();
      if (FILE_ID_RE.test(s)) return s;
    }
  }
  return null;
}

export class FileStore {
  constructor(store, configDir, { maxFileBytes = DEFAULT_MAX_FILE_BYTES, defaultTtlMs = DEFAULT_FILE_TTL_MS } = {}) {
    this.store = store;
    this.configDir = configDir;
    this.blobsDir = path.join(configDir, "files", "blobs");
    this.maxFileBytes = Number(process.env.AH_FILE_MAX_BYTES || maxFileBytes) || DEFAULT_MAX_FILE_BYTES;
    this.defaultTtlMs = Number(process.env.AH_FILE_TTL_MS || defaultTtlMs) || DEFAULT_FILE_TTL_MS;
    fs.mkdirSync(this.blobsDir, { recursive: true });
  }

  _stmt(sql) {
    return typeof this.store.stmt === "function" ? this.store.stmt(sql) : this.store.db.prepare(sql);
  }

  _blobPath(id) {
    if (!FILE_ID_RE.test(String(id || ""))) {
      const err = new Error("非法 file_id");
      err.statusCode = 400;
      throw err;
    }
    return path.join(this.blobsDir, id.slice(0, 2), id);
  }

  // 零拷贝本地文件绝对路径查询（供 InProcessTransport 直接访问，不将整文件读入内存）。
  getBlobPath(id, now = Date.now()) {
    const meta = this.store.getFileMeta(id, now);
    if (!meta) return null;
    const p = this._blobPath(id);
    if (!fs.existsSync(p)) return null;
    return p;
  }

  // 返回流式读取句柄（供 HTTP 下载流式回传，避免大文件 readFileSync 阻塞事件循环）。
  createReadStream(id, now = Date.now()) {
    const meta = this.store.getFileMeta(id, now);
    if (!meta) return null;
    const filePath = this._blobPath(id);
    if (!fs.existsSync(filePath)) return null;
    return {
      meta,
      filePath,
      stream: fs.createReadStream(filePath),
    };
  }

  // 锁外写入磁盘 Blob 与计算 SHA-256，供长交接在 SQLite BEGIN IMMEDIATE 事务外落盘，不阻塞其他事务。
  stageBlob({ buffer, name = "file.bin", mime = "application/octet-stream", ownerNode = "", ttlMs } = {}) {
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || "");
    if (buf.byteLength > this.maxFileBytes) {
      const err = new Error(`文件超出大小限制 (${this.maxFileBytes} bytes)`);
      err.statusCode = 413;
      throw err;
    }
    const id = crypto.randomBytes(16).toString("hex");
    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    const now = Date.now();
    const effectiveTtl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Number(ttlMs) : this.defaultTtlMs;
    const expiresAt = now + effectiveTtl;
    const safeName = path.basename(String(name || "file.bin")).slice(0, 200) || "file.bin";
    const safeMime = String(mime || "application/octet-stream").slice(0, 120);
    const dest = this._blobPath(id);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}`;
    try {
      fs.writeFileSync(tmp, buf, { mode: 0o600 });
      fs.renameSync(tmp, dest);
      try {
        fs.chmodSync(dest, 0o600);
      } catch {}
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch {}
      throw err;
    }
    return {
      id,
      uri: `hub://files/${id}`,
      name: safeName,
      mime: safeMime,
      size: buf.byteLength,
      sha256,
      ownerNode: String(ownerNode || ""),
      createdAt: now,
      expiresAt,
      dest,
    };
  }

  // 锁内仅执行轻量 SQLite 元数据落库；若落库失败则清理已落盘的 staged Blob。
  commitStagedBlob(staged, { taskId = null, contextId = null } = {}) {
    if (!staged || !staged.id) {
      throw new Error("无效的 staged Blob");
    }
    try {
      if (typeof this.store.createFileRecord === "function") {
        return this.store.createFileRecord({
          id: staged.id,
          name: staged.name,
          mime: staged.mime,
          size: staged.size,
          sha256: staged.sha256,
          ownerNode: staged.ownerNode,
          taskId,
          contextId,
          createdAt: staged.createdAt,
          expiresAt: staged.expiresAt,
        });
      }

      this._stmt(`
        INSERT INTO files (id, name, mime, size, sha256, owner_node, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(staged.id, staged.name, staged.mime, staged.size, staged.sha256, String(staged.ownerNode || ""), staged.createdAt, staged.expiresAt);

      if (taskId && typeof this.store.getTask === "function" && typeof this.store.linkFileToTask === "function") {
        const linkedTask = this.store.getTask(String(taskId));
        if (linkedTask) {
          this.store.linkFileToTask({
            fileId: staged.id,
            taskId: linkedTask.id,
            contextId: contextId || linkedTask.context_id,
            createdAt: staged.createdAt,
          });
        }
      }

      return {
        id: staged.id,
        uri: `hub://files/${staged.id}`,
        name: staged.name,
        mime: staged.mime,
        size: staged.size,
        sha256: staged.sha256,
        owner_node: String(staged.ownerNode || ""),
        created_at: staged.createdAt,
        expires_at: staged.expiresAt,
      };
    } catch (err) {
      this.discardStagedBlob(staged);
      throw err;
    }
  }

  discardStagedBlob(staged) {
    if (!staged?.dest) return;
    try {
      fs.unlinkSync(staged.dest);
    } catch {}
  }

  put({ buffer, name = "file.bin", mime = "application/octet-stream", ownerNode = "", taskId = null, contextId = null, ttlMs } = {}) {
    const staged = this.stageBlob({ buffer, name, mime, ownerNode, ttlMs });
    return this.commitStagedBlob(staged, { taskId, contextId });
  }

  // 流式上传：先增量计算 SHA-256 并落盘临时文件，仅在最终重命名完成后申请一次极短 SQLite 元数据写入锁。
  async putFromStream(
    readableStream,
    { name = "file.bin", mime = "application/octet-stream", ownerNode = "", taskId = null, contextId = null, ttlMs, maxBytes } = {}
  ) {
    if (!readableStream || typeof readableStream[Symbol.asyncIterator] !== "function") {
      const err = new Error("无效的可读流");
      err.statusCode = 400;
      throw err;
    }
    const limit = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Number(maxBytes) : this.maxFileBytes;
    const id = crypto.randomBytes(16).toString("hex");
    const safeName = path.basename(String(name || "file.bin")).slice(0, 200) || "file.bin";
    const safeMime = String(mime || "application/octet-stream").slice(0, 120);
    const dest = this._blobPath(id);
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}`;

    const hash = crypto.createHash("sha256");
    const ws = fs.createWriteStream(tmp, { mode: 0o600 });
    let size = 0;

    const cleanupTmp = async () => {
      try {
        ws.destroy();
      } catch {}
      try {
        await fs.promises.unlink(tmp);
      } catch {}
    };

    try {
      for await (const rawChunk of readableStream) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        size += chunk.byteLength;
        if (size > limit) {
          const err = new Error(`文件超出大小限制 (${limit} bytes)`);
          err.statusCode = 413;
          err.code = "payload_too_large";
          throw err;
        }
        hash.update(chunk);
        if (!ws.write(chunk)) {
          await new Promise((resolve, reject) => {
            const onDrain = () => {
              ws.off("error", onErr);
              resolve();
            };
            const onErr = (e) => {
              ws.off("drain", onDrain);
              reject(e);
            };
            ws.once("drain", onDrain);
            ws.once("error", onErr);
          });
        }
      }
      await new Promise((resolve, reject) => {
        ws.once("error", reject);
        ws.end(resolve);
      });
      await fs.promises.rename(tmp, dest);
      try {
        await fs.promises.chmod(dest, 0o600);
      } catch {}
    } catch (err) {
      await cleanupTmp();
      throw err;
    }

    const sha256 = hash.digest("hex");
    const now = Date.now();
    const effectiveTtl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Number(ttlMs) : this.defaultTtlMs;
    const expiresAt = now + effectiveTtl;

    try {
      if (typeof this.store.createFileRecord === "function") {
        return this.store.createFileRecord({
          id,
          name: safeName,
          mime: safeMime,
          size,
          sha256,
          ownerNode,
          taskId,
          contextId,
          createdAt: now,
          expiresAt,
        });
      }
      this._stmt(`
        INSERT INTO files (id, name, mime, size, sha256, owner_node, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, safeName, safeMime, size, sha256, String(ownerNode || ""), now, expiresAt);
      if (taskId && typeof this.store.getTask === "function" && typeof this.store.linkFileToTask === "function") {
        const linkedTask = this.store.getTask(String(taskId));
        if (linkedTask) {
          this.store.linkFileToTask({
            fileId: id,
            taskId: linkedTask.id,
            contextId: contextId || linkedTask.context_id,
            createdAt: now,
          });
        }
      }
      return {
        id,
        uri: `hub://files/${id}`,
        name: safeName,
        mime: safeMime,
        size,
        sha256,
        owner_node: String(ownerNode || ""),
        created_at: now,
        expires_at: expiresAt,
      };
    } catch (err) {
      try {
        await fs.promises.unlink(dest);
      } catch {}
      throw err;
    }
  }

  findBySha256AndTask({ sha256, name, taskId, now = Date.now() } = {}) {
    const hash = String(sha256 || "").trim();
    if (!hash) return null;
    const rows = taskId
      ? this._stmt(
          `SELECT f.* FROM files f
           JOIN file_links fl ON fl.file_id = f.id
           WHERE f.sha256 = ? AND f.name = ? AND fl.task_id = ?
           ORDER BY f.created_at DESC LIMIT 5`
        ).all(hash, String(name || ""), String(taskId))
      : this._stmt(
          "SELECT * FROM files WHERE sha256 = ? AND name = ? ORDER BY created_at DESC LIMIT 5"
        ).all(hash, String(name || ""));
    for (const row of rows) {
      if (Number(row.expires_at) <= now && !this.store.hasActiveWorkflowForFile?.(row.id)) continue;
      const p = this._blobPath(row.id);
      if (fs.existsSync(p)) return this.store.getFileMeta(row.id, now);
    }
    return null;
  }

  readBuffer(id) {
    const meta = this.store.getFileMeta(id);
    if (!meta) return null;
    const p = this._blobPath(id);
    if (!fs.existsSync(p)) return null;
    return { meta, buffer: fs.readFileSync(p) };
  }

  delete(id) {
    if (!FILE_ID_RE.test(String(id || ""))) return false;
    const res = this._stmt("DELETE FROM files WHERE id = ?").run(String(id));
    try {
      fs.unlinkSync(this._blobPath(id));
    } catch {}
    return res.changes > 0;
  }

  sweepExpired(now = Date.now()) {
    const rows = this._stmt("SELECT id FROM files WHERE expires_at <= ?").all(now);
    let removed = 0;
    for (const r of rows) {
      if (this.store.hasActiveWorkflowForFile?.(r.id)) continue;
      if (this.delete(r.id)) removed++;
    }
    return removed;
  }
}

export class FileRetentionService {
  constructor(fileStore, { intervalMs = 3600 * 1000 } = {}) {
    this.fileStore = fileStore;
    this.intervalMs = intervalMs;
    this._timer = null;
  }

  start() {
    if (this._timer) return;
    this._timer = setInterval(() => {
      try {
        this.fileStore.sweepExpired();
      } catch {}
    }, this.intervalMs);
    if (typeof this._timer.unref === "function") this._timer.unref();
  }

  stop() {
    if (!this._timer) return;
    clearInterval(this._timer);
    this._timer = null;
  }
}
