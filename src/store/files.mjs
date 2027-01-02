// 文件中转存储与过期清理（共享 HubStore 的 hub.db files 表，Blob 落盘 <configDir>/files/blobs）。

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { finished } from "node:stream/promises";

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

const reservations = new WeakMap();
const liveWrites = new Map();

function resolvePositiveSetting(explicitVal, envVal, fallback) {
  for (const candidate of [explicitVal, envVal]) {
    if (candidate === undefined || candidate === null || String(candidate).trim() === "") continue;
    const n = Number(candidate);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return fallback;
}

export class FileStore {
  constructor(store, configDir, { maxFileBytes = undefined, defaultTtlMs = undefined, quotaBytes = null, env = process.env } = {}) {
    this.store = store;
    if (quotaBytes !== null && (!Number.isSafeInteger(Number(quotaBytes)) || Number(quotaBytes) <= 0 || !/^\d+$/.test(String(quotaBytes)))) throw new Error("AH_FILE_QUOTA_BYTES 必须是正整数");
    this.quotaBytes = quotaBytes === null ? null : Number(quotaBytes);
    if (!reservations.has(store)) reservations.set(store, { entries: new Map(), aborted: new Set(), streams: new Set(), limit: null, used: 0, dirty: true });
    const quotaState = reservations.get(store);
    if (this.quotaBytes !== null) quotaState.limit = quotaState.limit === null ? this.quotaBytes : Math.min(quotaState.limit, this.quotaBytes);
    this._quotaState = quotaState;
    this._reservations = quotaState.entries;
    this._exportHoldCount = 0;
    this._deferredUnlinks = new Map();
    this.configDir = configDir;
    this.blobsDir = path.join(configDir, "files", "blobs");
    this.maxFileBytes = resolvePositiveSetting(maxFileBytes, env?.AH_FILE_MAX_BYTES, DEFAULT_MAX_FILE_BYTES);
    this.defaultTtlMs = resolvePositiveSetting(defaultTtlMs, env?.AH_FILE_TTL_MS, DEFAULT_FILE_TTL_MS);
    fs.mkdirSync(this.blobsDir, { recursive: true });
    if (!fs.lstatSync(path.join(configDir, "files")).isDirectory() || !fs.lstatSync(this.blobsDir).isDirectory()) throw new Error("非法附件存储目录");
    this.markersDir = path.join(configDir, "files", "pending-writes");
    fs.mkdirSync(this.markersDir, { recursive: true });
    if (!fs.lstatSync(this.markersDir).isDirectory()) throw new Error("非法附件暂存目录");
    this._recoverWrites();
  }

  _marker(id) { return path.join(this.markersDir, `${process.pid}-${id}`); }

  _beginWrite(id) {
    const marker = this._marker(id);
    fs.writeFileSync(marker, "a2a-hub-file-write-v1", { flag: "wx", mode: 0o600 });
    liveWrites.set(marker, this.store);
    return marker;
  }

  _endWrite(id) {
    const marker = this._marker(id);
    liveWrites.delete(marker);
    this._quotaState.aborted.delete(id);
    this._quotaState.streams.delete(id);
    try { fs.unlinkSync(marker); } catch {}
  }

  _recoverWrites() {
    for (const entry of fs.readdirSync(this.markersDir, { withFileTypes: true })) {
      const match = /^(\d+)-([a-f0-9]{32})$/.exec(entry.name);
      if (!match || !entry.isFile()) continue;
      const marker = path.join(this.markersDir, entry.name);
      try { if (fs.readFileSync(marker, "utf8") !== "a2a-hub-file-write-v1") continue; } catch { continue; }
      const owner = liveWrites.get(marker);
      if (owner && owner.db?.isOpen !== false) continue;
      const pid = Number(match[1]);
      if (pid !== process.pid) {
        try { process.kill(pid, 0); continue; } catch (err) { if (err.code !== "ESRCH") continue; }
      } else if (!owner) continue;
      const id = match[2];
      const dir = path.dirname(this._blobPath(id));
      try {
        if (!fs.lstatSync(dir).isDirectory()) continue;
        if (!this._stmt("SELECT 1 FROM files WHERE id = ?").get(id)) {
          for (const file of [this._blobPath(id), `${this._blobPath(id)}.tmp`]) {
            try { if (fs.lstatSync(file).isFile()) fs.unlinkSync(file); } catch (err) { if (err.code !== "ENOENT") throw err; }
          }
        }
        fs.unlinkSync(marker);
        liveWrites.delete(marker);
      } catch (err) { if (err.code === "ENOENT") { try { fs.unlinkSync(marker); } catch {} } }
    }
  }

  _markQuotaDirty() {
    this._quotaState.dirty = true;
  }

  _fileRecordState(id) {
    try {
      return this._stmt("SELECT 1 FROM files WHERE id = ?").get(String(id)) ? "exists" : "missing";
    } catch {
      return "unknown";
    }
  }

  _syncQuotaUsed() {
    if (this._quotaState.limit === null) return 0;
    const total = Number(this._stmt("SELECT COALESCE(SUM(size), 0) AS total FROM files").get().total);
    this._quotaState.used = total;
    this._quotaState.dirty = false;
    return total;
  }

  _reserve(id, size) {
    const limit = this._quotaState.limit;
    if (limit === null) return;
    const rejected = () => {
      const err = new Error(`附件总大小超出配额 (${limit} bytes)`);
      err.statusCode = 413;
      err.code = "file_quota_exceeded";
      return err;
    };
    if (this._quotaState.aborted.has(id)) throw rejected();
    if (!this._reservations.has(id) || this._quotaState.dirty) this._syncQuotaUsed();
    const calcReserved = () => {
      let total = 0;
      for (const [key, value] of this._reservations) if (key !== id) total += value;
      return total;
    };
    let reserved = calcReserved();
    if (this._quotaState.used + reserved + size > limit) {
      // 取消其他流或报超额前复查数据库实际用量，避免删文件/回滚后因缓存过期误判。
      this._syncQuotaUsed();
      reserved = calcReserved();
    }
    const used = this._quotaState.used;
    if (used + reserved + size > limit && this._reservations.has(id)) {
      const entries = [...this._reservations];
      const index = entries.findIndex(([key]) => key === id);
      for (const [key, value] of entries.slice(index + 1).reverse()) {
        if (!this._quotaState.streams.has(key)) continue;
        this._reservations.delete(key);
        this._quotaState.aborted.add(key);
        reserved -= value;
        if (used + reserved + size <= limit) break;
      }
    }
    if (used + reserved + size > limit) throw rejected();
    this._reservations.set(id, size);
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
    this._reserve(id, buf.byteLength);
    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    const now = Date.now();
    const effectiveTtl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Number(ttlMs) : this.defaultTtlMs;
    const expiresAt = now + effectiveTtl;
    const safeName = path.basename(String(name || "file.bin")).slice(0, 200) || "file.bin";
    const safeMime = String(mime || "application/octet-stream").slice(0, 120);
    const dest = this._blobPath(id);
    const tmp = `${dest}.tmp`;
    try {
      this._beginWrite(id);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(tmp, buf, { mode: 0o600 });
      fs.renameSync(tmp, dest);
      try {
        fs.chmodSync(dest, 0o600);
      } catch {}
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch {}
      this._reservations.delete(id);
      this._endWrite(id);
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

  // 兼容未实现 createFileRecord 的自定义 store 兜底落库路径。
  _insertFileFallback({ id, name, mime, size, sha256, ownerNode, taskId, contextId, createdAt, expiresAt }) {
    const cleanOwner = String(ownerNode || "");
    this._stmt(`
      INSERT INTO files (id, name, mime, size, sha256, owner_node, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, name, mime, size, sha256, cleanOwner, createdAt, expiresAt);

    if (taskId && typeof this.store.getTask === "function" && typeof this.store.linkFileToTask === "function") {
      const linkedTask = this.store.getTask(String(taskId));
      if (linkedTask) {
        this.store.linkFileToTask({
          fileId: id,
          taskId: linkedTask.id,
          contextId: contextId || linkedTask.context_id,
          createdAt,
        });
      }
    }

    return {
      id,
      uri: `hub://files/${id}`,
      name,
      mime,
      size,
      sha256,
      owner_node: cleanOwner,
      created_at: createdAt,
      expires_at: expiresAt,
    };
  }

  // 锁内仅执行轻量 SQLite 元数据落库；若落库失败则清理已落盘的 staged Blob。
  commitStagedBlob(staged, { taskId = null, contextId = null } = {}) {
    if (!staged || !staged.id) {
      throw new Error("无效的 staged Blob");
    }
    try {
      if (typeof this.store.createFileRecord === "function") {
        const result = this.store.createFileRecord({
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
        this._finishWrite(staged.id);
        return result;
      }
      const result = this._insertFileFallback({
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
      this._finishWrite(staged.id);
      return result;
    } catch (err) {
      this.discardStagedBlob(staged);
      throw err;
    }
  }

  _finishWrite(id) {
    this._reservations.delete(id);
    this._markQuotaDirty();
    if (typeof this.store.afterCommit === "function") {
      this.store.afterCommit(() => {
        this._markQuotaDirty();
        this._endWrite(id);
      });
    } else {
      this._endWrite(id);
    }
    if (typeof this.store.afterRollback === "function") {
      this.store.afterRollback(() => {
        this._reservations.delete(id);
        // 仅在确认数据库无已提交记录时才删 Blob 与标记；查询异常时保守保留防误删。
        if (this._fileRecordState(id) === "missing") {
          try { fs.unlinkSync(this._blobPath(id)); } catch {}
          this._endWrite(id);
        }
        this._markQuotaDirty();
      });
    }
  }

  discardStagedBlob(staged) {
    if (!staged?.dest) return;
    this._reservations.delete(staged.id);
    try {
      fs.unlinkSync(staged.dest);
    } catch {}
    this._endWrite(staged.id);
    this._markQuotaDirty();
  }

  put({ buffer, name = "file.bin", mime = "application/octet-stream", ownerNode = "", taskId = null, contextId = null, ttlMs } = {}) {
    const staged = this.stageBlob({ buffer, name, mime, ownerNode, ttlMs });
    return this.commitStagedBlob(staged, { taskId, contextId });
  }

  // 流式上传：先增量计算 SHA-256 并落盘临时文件，仅在最终重命名完成后申请一次极短 SQLite 元数据写入锁。
  async putFromStream(readableStream, options = {}) {
    return this._putFromStream(readableStream, options);
  }

  async _putFromStream(
    readableStream,
    { name = "file.bin", mime = "application/octet-stream", ownerNode = "", taskId = null, contextId = null, ttlMs, maxBytes } = {}
  ) {
    if (!readableStream || typeof readableStream[Symbol.asyncIterator] !== "function") {
      const err = new Error("无效的可读流");
      err.statusCode = 400;
      throw err;
    }
    const limit = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Math.min(Number(maxBytes), this.maxFileBytes) : this.maxFileBytes;
    const id = crypto.randomBytes(16).toString("hex");
    const safeName = path.basename(String(name || "file.bin")).slice(0, 200) || "file.bin";
    const safeMime = String(mime || "application/octet-stream").slice(0, 120);
    const dest = this._blobPath(id);
    this._beginWrite(id);
    this._quotaState.streams.add(id);
    try { await fs.promises.mkdir(path.dirname(dest), { recursive: true }); } catch (err) { this._endWrite(id); throw err; }
    const tmp = `${dest}.tmp`;

    const hash = crypto.createHash("sha256");
    const ws = fs.createWriteStream(tmp, { mode: 0o600 });
    // 清理期间异步 open/write 仍可能报错，等待 close 后再删临时文件。
    const writeDone = finished(ws);
    writeDone.catch(() => {});
    let size = 0;

    const cleanupTmp = async () => {
      if (!ws.closed) {
        await new Promise((resolve) => {
          ws.once("close", resolve);
          ws.destroy();
        });
      }
      try {
        await fs.promises.unlink(tmp);
      } catch {}
    };

    try {
      const iterator = readableStream[Symbol.asyncIterator]();
      const writeFailure = writeDone.then(() => new Promise(() => {}));
      for (;;) {
        const next = await Promise.race([iterator.next(), writeFailure]);
        if (next.done) break;
        const rawChunk = next.value;
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        size += chunk.byteLength;
        if (size > limit) {
          const err = new Error(`文件超出大小限制 (${limit} bytes)`);
          err.statusCode = 413;
          err.code = "payload_too_large";
          throw err;
        }
        this._reserve(id, size);
        hash.update(chunk);
        if (!ws.write(chunk)) {
          await Promise.race([writeDone, new Promise((resolve, reject) => {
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
          })]);
        }
      }
      ws.end();
      await writeDone;
      this._reserve(id, size);
      await fs.promises.rename(tmp, dest);
      this._reserve(id, size);
      try {
        await fs.promises.chmod(dest, 0o600);
      } catch {}
    } catch (err) {
      await cleanupTmp();
      try { await fs.promises.unlink(dest); } catch {}
      this._reservations.delete(id);
      this._endWrite(id);
      throw err;
    }

    try { this._reserve(id, size); } catch (err) {
      try { await fs.promises.unlink(dest); } catch {}
      this._reservations.delete(id);
      this._endWrite(id);
      throw err;
    }
    const sha256 = hash.digest("hex");
    const now = Date.now();
    const effectiveTtl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Number(ttlMs) : this.defaultTtlMs;
    const expiresAt = now + effectiveTtl;

    try {
      if (typeof this.store.createFileRecord === "function") {
        const result = this.store.createFileRecord({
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
        this._finishWrite(id);
        return result;
      }
      const result = this._insertFileFallback({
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
      this._finishWrite(id);
      return result;
    } catch (err) {
      this._reservations.delete(id);
      try {
        await fs.promises.unlink(dest);
      } catch {}
      this._endWrite(id);
      this._markQuotaDirty();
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

  enterExportHold() {
    this._exportHoldCount += 1;
  }

  isExportHeld() {
    return this._exportHoldCount > 0;
  }

  leaveExportHold() {
    if (this._exportHoldCount <= 0) return;
    this._exportHoldCount -= 1;
    if (this._exportHoldCount === 0 && this._deferredUnlinks.size > 0) {
      const pending = [...this._deferredUnlinks.entries()];
      this._deferredUnlinks.clear();
      for (const [id, blobPath] of pending) {
        // 仅在记录仍确实不存在时才物理删盘，防回滚或重写入误删。
        if (this._fileRecordState(id) === "missing") {
          try {
            fs.unlinkSync(blobPath);
          } catch {}
        }
      }
      this._markQuotaDirty();
    }
  }

  delete(id) {
    if (!FILE_ID_RE.test(String(id || ""))) return false;
    const blobPath = this._blobPath(id);
    const res = this._stmt("DELETE FROM files WHERE id = ?").run(String(id));
    this._markQuotaDirty();
    const unlinkIfMissing = () => {
      if (this.isExportHeld()) {
        // 在线导出持有快照期间延迟删盘，避免刚拍完快照的附件在 hardlink/拷贝前丢失。
        this._deferredUnlinks.set(String(id), blobPath);
        return;
      }
      if (this._fileRecordState(id) === "missing") {
        try {
          fs.unlinkSync(blobPath);
        } catch {}
      }
    };
    // 事务内删除推迟到顶层 COMMIT 后再删磁盘 Blob，避免回滚后元数据仍在但文件内容丢失。
    if (typeof this.store.afterCommit === "function") {
      this.store.afterCommit(() => {
        unlinkIfMissing();
        this._markQuotaDirty();
      });
    } else {
      unlinkIfMissing();
    }
    if (typeof this.store.afterRollback === "function") {
      this.store.afterRollback(() => {
        this._markQuotaDirty();
      });
    }
    return res.changes > 0;
  }

  sweepExpired(now = Date.now()) {
    if (this.isExportHeld()) return 0;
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
