// 文件中转存储与过期清理（共享 HubStore 的 hub.db files 表，Blob 落盘 <configDir>/files/blobs）。

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024;
export const DEFAULT_FILE_TTL_MS = 7 * 24 * 3600 * 1000;
export const FILE_ID_RE = /^[a-f0-9]{16,64}$/;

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

  _blobPath(id) {
    if (!FILE_ID_RE.test(String(id || ""))) {
      const err = new Error("非法 file_id");
      err.statusCode = 400;
      throw err;
    }
    return path.join(this.blobsDir, id.slice(0, 2), id);
  }

  put({ buffer, name = "file.bin", mime = "application/octet-stream", ownerNode = "", taskId = null, ttlMs } = {}) {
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
    const tmp = `${dest}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, buf, { mode: 0o600 });
    fs.renameSync(tmp, dest);
    try {
      fs.chmodSync(dest, 0o600);
    } catch {}

    this.store.db.prepare(`
      INSERT INTO files (id, name, mime, size, sha256, owner_node, task_id, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, safeName, safeMime, buf.byteLength, sha256, String(ownerNode || ""), taskId ? String(taskId) : null, now, expiresAt);

    if (taskId && typeof this.store.getTask === "function" && typeof this.store.linkFileToTask === "function") {
      const linkedTask = this.store.getTask(String(taskId));
      if (linkedTask) {
        this.store.linkFileToTask({
          fileId: id,
          taskId: linkedTask.id,
          contextId: linkedTask.context_id,
          createdAt: now,
        });
      }
    }

    return {
      id,
      uri: `hub://files/${id}`,
      name: safeName,
      mime: safeMime,
      size: buf.byteLength,
      sha256,
      owner_node: String(ownerNode || ""),
      task_id: taskId ? String(taskId) : null,
      created_at: now,
      expires_at: expiresAt,
    };
  }

  findBySha256AndTask({ sha256, name, taskId, now = Date.now() } = {}) {
    const hash = String(sha256 || "").trim();
    if (!hash) return null;
    const rows = taskId
      ? this.store.db.prepare(
          "SELECT * FROM files WHERE sha256 = ? AND name = ? AND task_id = ? ORDER BY created_at DESC LIMIT 5"
        ).all(hash, String(name || ""), String(taskId))
      : this.store.db.prepare(
          "SELECT * FROM files WHERE sha256 = ? AND name = ? ORDER BY created_at DESC LIMIT 5"
        ).all(hash, String(name || ""));
    for (const row of rows) {
      if (Number(row.expires_at) <= now && !this.store.hasActiveWorkflowForFile?.(row.id)) continue;
      const p = this._blobPath(row.id);
      if (fs.existsSync(p)) return this.getMeta(row.id, now);
    }
    return null;
  }

  getMeta(id, now = Date.now()) {
    if (!FILE_ID_RE.test(String(id || ""))) return null;
    const row = this.store.db.prepare("SELECT * FROM files WHERE id = ?").get(String(id));
    if (!row) return null;
    if (Number(row.expires_at) <= now) {
      if (!this.store.hasActiveWorkflowForFile?.(row.id)) {
        this.delete(id);
        return null;
      }
    }
    return {
      id: row.id,
      uri: `hub://files/${row.id}`,
      name: row.name,
      mime: row.mime,
      size: Number(row.size),
      sha256: row.sha256,
      owner_node: row.owner_node,
      task_id: row.task_id ?? null,
      created_at: Number(row.created_at),
      expires_at: Number(row.expires_at),
    };
  }

  readBuffer(id) {
    const meta = this.getMeta(id);
    if (!meta) return null;
    const p = this._blobPath(id);
    if (!fs.existsSync(p)) return null;
    return { meta, buffer: fs.readFileSync(p) };
  }

  delete(id) {
    if (!FILE_ID_RE.test(String(id || ""))) return false;
    const res = this.store.db.prepare("DELETE FROM files WHERE id = ?").run(String(id));
    try {
      fs.unlinkSync(this._blobPath(id));
    } catch {}
    return res.changes > 0;
  }

  sweepExpired(now = Date.now()) {
    const rows = this.store.db.prepare("SELECT id FROM files WHERE expires_at <= ?").all(now);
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
