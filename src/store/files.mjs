// 文件中转存储与过期清理（共享 HubStore 的 hub.db files 表，Blob 落盘 <configDir>/files/blobs）。
// 支持托管硬限（{ hosted: true, quota }）：单文件 10 MiB、单户 100 MiB、默认保留 3 天、1.5 GiB 主机磁盘底线、
// 租户/全站并发预留、流式逐块检查、断流与事务回滚自动释放、重启孤儿清理。

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { makeHttpError } from "../core/errors.mjs";
import {
  HOSTED_DEFAULT_FILE_TTL_MS,
  HOSTED_DEFAULT_MAX_FILE_BYTES,
  HOSTED_DEFAULT_MIN_DISK_FREE_BYTES,
  HOSTED_DEFAULT_SOFT_DISK_MARGIN_BYTES,
  HOSTED_DEFAULT_SOFT_LIMIT_RATIO,
  HOSTED_DEFAULT_TENANT_QUOTA_BYTES,
  HostedStorageQuotaCoordinator,
  readDiskFreeBytes,
  resolveHostedQuotaConfig,
} from "./hosted-quota.mjs";

export {
  HOSTED_DEFAULT_FILE_TTL_MS,
  HOSTED_DEFAULT_MAX_FILE_BYTES,
  HOSTED_DEFAULT_MIN_DISK_FREE_BYTES,
  HOSTED_DEFAULT_SOFT_DISK_MARGIN_BYTES,
  HOSTED_DEFAULT_SOFT_LIMIT_RATIO,
  HOSTED_DEFAULT_TENANT_QUOTA_BYTES,
  HostedStorageQuotaCoordinator,
  readDiskFreeBytes,
  resolveHostedQuotaConfig,
};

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
  constructor(
    store,
    configDir,
    { maxFileBytes = DEFAULT_MAX_FILE_BYTES, defaultTtlMs = DEFAULT_FILE_TTL_MS, hosted = false, quota = null } = {}
  ) {
    this.store = store;
    this.configDir = configDir;
    this.blobsDir = path.join(configDir, "files", "blobs");
    this.hosted = Boolean(hosted);
    this._activeTempPaths = new Set();
    this._activeStagedIds = new Set();
    this._pendingTxCommits = new Set();
    fs.mkdirSync(this.blobsDir, { recursive: true });

    if (this.hosted) {
      // 托管模式强制忽略环境变量（AH_FILE_MAX_BYTES / AH_FILE_TTL_MS）与外部放宽参数，
      // 即使省略 quota 也仍按默认托管硬限（10 MiB / 100 MiB / 3 天 / 1.5 GiB 底线）执行。
      const isDirectCoord = quota instanceof HostedStorageQuotaCoordinator;
      const quotaObj = !isDirectCoord && quota && typeof quota === "object" ? quota : {};
      const sharedCoord = isDirectCoord
        ? quota
        : quotaObj.coordinator instanceof HostedStorageQuotaCoordinator
          ? quotaObj.coordinator
          : null;
      const cfg = resolveHostedQuotaConfig(quotaObj, { configDir });
      this.tenantId = cfg.tenantId;

      if (sharedCoord) {
        this._quotaCoordinator = sharedCoord;
        this._ownsQuotaCoordinator = false;
        const hasExplicitFileMax = quotaObj.maxFileBytes !== undefined && quotaObj.maxFileBytes !== null && quotaObj.maxFileBytes !== "";
        const hasExplicitMaxTtl = quotaObj.maxTtlMs !== undefined && quotaObj.maxTtlMs !== null && quotaObj.maxTtlMs !== "";
        const hasExplicitDefaultTtl = quotaObj.defaultTtlMs !== undefined && quotaObj.defaultTtlMs !== null && quotaObj.defaultTtlMs !== "";
        this.maxFileBytes = hasExplicitFileMax
          ? Math.min(cfg.maxFileBytes, sharedCoord.maxFileBytes)
          : sharedCoord.maxFileBytes;
        this.maxTtlMs = hasExplicitMaxTtl
          ? Math.min(cfg.maxTtlMs, sharedCoord.maxTtlMs)
          : sharedCoord.maxTtlMs;
        this.defaultTtlMs = hasExplicitDefaultTtl
          ? Math.min(cfg.defaultTtlMs, this.maxTtlMs)
          : Math.min(sharedCoord.defaultTtlMs, this.maxTtlMs);
      } else {
        this._quotaCoordinator = new HostedStorageQuotaCoordinator({
          ...cfg,
          diskPath: this.blobsDir,
        });
        this._ownsQuotaCoordinator = true;
        this.maxFileBytes = cfg.maxFileBytes;
        this.defaultTtlMs = cfg.defaultTtlMs;
        this.maxTtlMs = cfg.maxTtlMs;
      }

      // 启动时先清理残留临时文件与未入库孤儿 Blob，再向配额协调器登记当前持久化用量。
      this.cleanupOrphans();
      const hasExplicitTenantMax =
        !isDirectCoord && quotaObj.maxTenantBytes !== undefined && quotaObj.maxTenantBytes !== null && quotaObj.maxTenantBytes !== "";
      const hasExplicitSoftTenant =
        !isDirectCoord && quotaObj.softTenantBytes !== undefined && quotaObj.softTenantBytes !== null && quotaObj.softTenantBytes !== "";
      this._quotaCoordinator.registerTenant(this.tenantId, {
        maxTenantBytes: sharedCoord && !hasExplicitTenantMax ? null : cfg.maxTenantBytes,
        softTenantBytes: sharedCoord && !hasExplicitSoftTenant ? null : cfg.softTenantBytes,
        usedBytes: this.getPersistedUsedBytes(),
        getUsedBytes: () => this.getPersistedUsedBytes(),
        diskPath: this.blobsDir,
        uploadsDisabled: cfg.uploadsDisabled,
        uploadsDisabledReason: cfg.uploadsDisabledReason,
      });
    } else {
      this.tenantId = "self-hosted";
      this._quotaCoordinator = null;
      this._ownsQuotaCoordinator = false;
      this.maxFileBytes = Number(process.env.AH_FILE_MAX_BYTES || maxFileBytes) || DEFAULT_MAX_FILE_BYTES;
      this.defaultTtlMs = Number(process.env.AH_FILE_TTL_MS || defaultTtlMs) || DEFAULT_FILE_TTL_MS;
      this.maxTtlMs = null;
    }
  }

  _stmt(sql) {
    return typeof this.store.stmt === "function" ? this.store.stmt(sql) : this.store.db.prepare(sql);
  }

  _blobPath(id) {
    if (!FILE_ID_RE.test(String(id || ""))) {
      throw makeHttpError("非法 file_id", 400, "invalid_file_id");
    }
    return path.join(this.blobsDir, id.slice(0, 2), id);
  }

  _resolveEffectiveTtl(ttlMs) {
    const requested = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Number(ttlMs) : this.defaultTtlMs;
    if (this.hosted && this.maxTtlMs) {
      return Math.min(requested, this.maxTtlMs);
    }
    return requested;
  }

  _resolveEffectiveMaxBytes(maxBytes) {
    const hasCaller = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0;
    const requested = hasCaller ? Math.trunc(Number(maxBytes)) : this.maxFileBytes;
    // 调用者不得放宽 FileStore 的单文件硬上限（仅允许收紧）。
    return Math.min(requested, this.maxFileBytes);
  }

  _hasFileRow(id) {
    try {
      const row = this._stmt("SELECT 1 AS ok FROM files WHERE id = ?").get(String(id));
      return Boolean(row);
    } catch {
      return false;
    }
  }

  // 统计当前租户库内全部已落盘附件字节数（含活跃协作流保护的过期文件）。
  getPersistedUsedBytes() {
    try {
      const row = this._stmt("SELECT COALESCE(SUM(size), 0) AS total_bytes FROM files").get();
      const n = Number(row?.total_bytes || 0);
      return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
    } catch {
      return 0;
    }
  }

  _syncPersistedUsage() {
    if (!this._quotaCoordinator) return;
    this._quotaCoordinator.syncTenantUsedBytes(this.tenantId, this.getPersistedUsedBytes());
  }

  // 核销嵌套/外层事务回滚后残留的待提交预留与磁盘孤儿 Blob。
  _reconcilePendingTxCommits() {
    if (!this._pendingTxCommits || this._pendingTxCommits.size === 0) return;
    for (const entry of [...this._pendingTxCommits]) {
      if (entry.settled) {
        this._pendingTxCommits.delete(entry);
        continue;
      }
      if (!this._hasFileRow(entry.id)) {
        entry.settled = true;
        this._pendingTxCommits.delete(entry);
        this._activeStagedIds.delete(entry.id);
        try {
          entry.reservation?.release?.();
        } catch {}
        if (entry.dest) {
          try {
            fs.unlinkSync(entry.dest);
          } catch {}
        }
      }
    }
  }

  getQuotaStatus() {
    this._reconcilePendingTxCommits();
    if (!this._quotaCoordinator) {
      return {
        hosted: false,
        level: "ok",
        softLimited: false,
        hardLimited: false,
        tenant: {
          id: this.tenantId,
          usedBytes: this.getPersistedUsedBytes(),
          reservedBytes: 0,
          effectiveBytes: this.getPersistedUsedBytes(),
          maxBytes: null,
          softBytes: null,
          remainingBytes: null,
          uploadsDisabled: false,
          uploadsDisabledReason: "",
        },
        site: null,
        disk: null,
        policy: {
          maxFileBytes: this.maxFileBytes,
          defaultTtlMs: this.defaultTtlMs,
          maxTtlMs: this.maxTtlMs,
        },
      };
    }
    if (Number(this.store?._txDepth || 0) === 0) {
      this._syncPersistedUsage();
    }
    return this._quotaCoordinator.getStatus(this.tenantId, { diskPath: this.blobsDir });
  }

  checkAdmission({ kind = "attachment", bytes = 0 } = {}) {
    this._reconcilePendingTxCommits();
    if (!this._quotaCoordinator) {
      const reqBytes = Math.max(0, Math.trunc(Number(bytes) || 0));
      if (reqBytes > this.maxFileBytes) {
        return {
          allowed: false,
          kind,
          level: "hard",
          statusCode: 413,
          code: "payload_too_large",
          message: `文件超出大小限制 (${this.maxFileBytes} bytes)`,
        };
      }
      return { allowed: true, kind, level: "ok" };
    }
    if (Number(this.store?._txDepth || 0) === 0) {
      this._syncPersistedUsage();
    }
    return this._quotaCoordinator.checkAdmission({
      tenantId: this.tenantId,
      kind,
      bytes,
      diskPath: this.blobsDir,
    });
  }

  setUploadsEnabled(enabled, reason = "") {
    if (!this._quotaCoordinator) return { tenantId: this.tenantId, uploadsDisabled: false, reason: "" };
    return this._quotaCoordinator.setTenantUploadsEnabled(this.tenantId, Boolean(enabled), reason);
  }

  // 清理重启/崩溃遗留的 *.tmp.* 临时文件与 SQLite files 表中不存在的孤儿 Blob。
  cleanupOrphans() {
    this._reconcilePendingTxCommits();
    let removedTmp = 0;
    let removedBlobs = 0;
    let freedBytes = 0;

    const inspectDir = (dirPath, isRoot) => {
      let entries;
      try {
        entries = fs.readdirSync(dirPath, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        const full = path.join(dirPath, ent.name);
        if (ent.isDirectory()) {
          if (isRoot && /^[a-f0-9]{2}$/.test(ent.name)) {
            inspectDir(full, false);
          }
          continue;
        }
        if (!ent.isFile()) continue;
        if (ent.name.includes(".tmp.")) {
          if (this._activeTempPaths.has(full)) continue;
          try {
            const st = fs.statSync(full);
            fs.unlinkSync(full);
            removedTmp += 1;
            freedBytes += Number(st.size || 0);
          } catch {}
          continue;
        }
        if (!isRoot && FILE_ID_RE.test(ent.name)) {
          if (this._activeStagedIds.has(ent.name)) continue;
          if (this._hasFileRow(ent.name)) continue;
          try {
            const st = fs.statSync(full);
            fs.unlinkSync(full);
            removedBlobs += 1;
            freedBytes += Number(st.size || 0);
          } catch {}
        }
      }
    };

    inspectDir(this.blobsDir, true);
    return { removedTmp, removedBlobs, freedBytes };
  }

  // 卸载租户运行时释放本户预留并从共享配额协调器注销。
  close() {
    this._reconcilePendingTxCommits();
    for (const entry of [...this._pendingTxCommits]) {
      entry.settled = true;
      try {
        entry.reservation?.release?.();
      } catch {}
      this._pendingTxCommits.delete(entry);
    }
    this._activeStagedIds.clear();
    if (this._quotaCoordinator && !this._ownsQuotaCoordinator) {
      this._quotaCoordinator.unregisterTenant(this.tenantId);
    }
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
  stageBlob({ buffer, name = "file.bin", mime = "application/octet-stream", ownerNode = "", ttlMs, admissionKind = "attachment" } = {}) {
    this._reconcilePendingTxCommits();
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || "");
    if (buf.byteLength > this.maxFileBytes) {
      throw makeHttpError(`文件超出大小限制 (${this.maxFileBytes} bytes)`, 413, "payload_too_large");
    }

    let reservation = null;
    if (this._quotaCoordinator) {
      if (Number(this.store?._txDepth || 0) === 0) {
        this._syncPersistedUsage();
      }
      reservation = this._quotaCoordinator.reserve({
        tenantId: this.tenantId,
        initialBytes: buf.byteLength,
        maxFileBytes: this.maxFileBytes,
        admissionKind,
        diskPath: this.blobsDir,
      });
    }

    const id = crypto.randomBytes(16).toString("hex");
    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    const now = Date.now();
    const effectiveTtl = this._resolveEffectiveTtl(ttlMs);
    const expiresAt = now + effectiveTtl;
    const safeName = path.basename(String(name || "file.bin")).slice(0, 200) || "file.bin";
    const safeMime = String(mime || "application/octet-stream").slice(0, 120);
    const dest = this._blobPath(id);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}`;
    this._activeTempPaths.add(tmp);
    try {
      fs.writeFileSync(tmp, buf, { mode: 0o600 });
      fs.renameSync(tmp, dest);
      this._activeTempPaths.delete(tmp);
      this._activeStagedIds.add(id);
      try {
        fs.chmodSync(dest, 0o600);
      } catch {}
    } catch (err) {
      this._activeTempPaths.delete(tmp);
      try {
        fs.unlinkSync(tmp);
      } catch {}
      try {
        reservation?.release?.();
      } catch {}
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
      _reservation: reservation,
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

  _finalizeCommittedReservation({ id, dest, size, reservation, staged = null }) {
    const inOuterTx = Number(this.store?._txDepth || 0) > 0 && typeof this.store?.afterCommit === "function";
    if (inOuterTx) {
      const entry = {
        id,
        dest,
        size,
        reservation: reservation || null,
        settled: false,
      };
      this._pendingTxCommits.add(entry);
      if (staged) staged._pendingTxEntry = entry;
      this.store.afterCommit(() => {
        if (entry.settled) return;
        entry.settled = true;
        this._pendingTxCommits.delete(entry);
        this._activeStagedIds.delete(id);
        if (entry.reservation) {
          entry.reservation.commit(size, { persistedTotalBytes: this.getPersistedUsedBytes() });
        } else {
          this._syncPersistedUsage();
        }
      });
      // 若外层同步事务抛错回滚且调用方未显式 discardStagedBlob，微任务兜底释放预留并清理孤儿 Blob。
      queueMicrotask(() => this._reconcilePendingTxCommits());
      return;
    }

    this._activeStagedIds.delete(id);
    if (reservation) {
      reservation.commit(size, { persistedTotalBytes: this.getPersistedUsedBytes() });
    } else {
      this._syncPersistedUsage();
    }
  }

  // 锁内仅执行轻量 SQLite 元数据落库；若落库失败则清理已落盘的 staged Blob 并释放预留。
  commitStagedBlob(staged, { taskId = null, contextId = null } = {}) {
    if (!staged || !staged.id) {
      throw new Error("无效的 staged Blob");
    }
    try {
      const meta =
        typeof this.store.createFileRecord === "function"
          ? this.store.createFileRecord({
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
            })
          : this._insertFileFallback({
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
      this._finalizeCommittedReservation({
        id: staged.id,
        dest: staged.dest,
        size: staged.size,
        reservation: staged._reservation || null,
        staged,
      });
      return meta;
    } catch (err) {
      this.discardStagedBlob(staged);
      throw err;
    }
  }

  discardStagedBlob(staged) {
    if (!staged) return;
    if (staged._pendingTxEntry) {
      staged._pendingTxEntry.settled = true;
      this._pendingTxCommits.delete(staged._pendingTxEntry);
    }
    if (staged.id) this._activeStagedIds.delete(staged.id);
    try {
      staged._reservation?.release?.();
    } catch {}
    if (!staged.dest) return;
    try {
      fs.unlinkSync(staged.dest);
    } catch {}
  }

  put({
    buffer,
    name = "file.bin",
    mime = "application/octet-stream",
    ownerNode = "",
    taskId = null,
    contextId = null,
    ttlMs,
    admissionKind = "attachment",
  } = {}) {
    const staged = this.stageBlob({ buffer, name, mime, ownerNode, ttlMs, admissionKind });
    return this.commitStagedBlob(staged, { taskId, contextId });
  }

  // 流式上传：写前预留租户与全站空间，逐块持续校验单文件/配额/磁盘底线，断流与落库失败自动清理临时文件并释放预留。
  async putFromStream(
    readableStream,
    {
      name = "file.bin",
      mime = "application/octet-stream",
      ownerNode = "",
      taskId = null,
      contextId = null,
      ttlMs,
      maxBytes,
      expectedBytes = null,
      admissionKind = "attachment",
    } = {}
  ) {
    this._reconcilePendingTxCommits();
    const isEventStream = Boolean(readableStream && typeof readableStream.on === "function");
    const isAsyncIterable = Boolean(readableStream && typeof readableStream[Symbol.asyncIterator] === "function");
    if (!isEventStream && !isAsyncIterable) {
      throw makeHttpError("无效的可读流", 400, "invalid_stream");
    }

    const limit = this._resolveEffectiveMaxBytes(maxBytes);
    const parsedExpected =
      expectedBytes !== null && expectedBytes !== undefined && expectedBytes !== ""
        ? Number(expectedBytes)
        : 0;
    const initialBytes = Number.isFinite(parsedExpected) && parsedExpected > 0 ? Math.trunc(parsedExpected) : 0;
    if (initialBytes > limit) {
      throw makeHttpError(`文件超出大小限制 (${limit} bytes)`, 413, "payload_too_large");
    }

    let reservation = null;
    if (this._quotaCoordinator) {
      if (Number(this.store?._txDepth || 0) === 0) {
        this._syncPersistedUsage();
      }
      reservation = this._quotaCoordinator.reserve({
        tenantId: this.tenantId,
        initialBytes,
        maxFileBytes: limit,
        admissionKind,
        diskPath: this.blobsDir,
      });
    }

    const id = crypto.randomBytes(16).toString("hex");
    const safeName = path.basename(String(name || "file.bin")).slice(0, 200) || "file.bin";
    const safeMime = String(mime || "application/octet-stream").slice(0, 120);
    const dest = this._blobPath(id);
    const tmp = `${dest}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}`;

    let ws = null;
    let tmpCreated = false;
    const hash = crypto.createHash("sha256");
    let size = 0;
    const noop = () => {};

    const releaseReservation = () => {
      try {
        reservation?.release?.();
      } catch {}
    };

    const closeWriteStream = (stream) =>
      new Promise((resolve) => {
        if (!stream || stream.closed) {
          resolve();
          return;
        }
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          resolve();
        };
        stream.on("error", noop);
        stream.once("close", finish);
        try {
          if (!stream.destroyed) stream.destroy();
        } catch {
          finish();
        }
      });

    const cleanupTmp = async () => {
      const stream = ws;
      ws = null;
      if (stream) {
        await closeWriteStream(stream);
      }
      if (tmpCreated) {
        try {
          await fs.promises.unlink(tmp);
        } catch {}
      }
      this._activeTempPaths.delete(tmp);
    };

    const ensureWriteStream = () => {
      if (ws) return ws;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      this._activeTempPaths.add(tmp);
      tmpCreated = true;
      ws = fs.createWriteStream(tmp, { mode: 0o600 });
      return ws;
    };

    try {
      const accountChunk = (rawChunk) => {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        size += chunk.byteLength;
        if (size > limit) {
          throw makeHttpError(`文件超出大小限制 (${limit} bytes)`, 413, "payload_too_large");
        }
        if (reservation && size > reservation.reservedBytes) {
          reservation.grow(size);
        }
        hash.update(chunk);
        return chunk;
      };

      if (isEventStream) {
        await new Promise((resolve, reject) => {
          let settled = false;
          let ended = false;
          let pausedForDrain = false;
          let wsAttached = false;

          const detach = () => {
            readableStream.off("data", onData);
            readableStream.off("end", onEnd);
            readableStream.off("error", onReadErr);
            readableStream.off("aborted", onAborted);
            readableStream.off("close", onClose);
            if (ws && wsAttached) {
              ws.off("drain", onDrain);
              ws.off("error", onWriteErr);
              ws.off("finish", onFinish);
              wsAttached = false;
            }
          };

          const fail = (err, { pauseSource = false } = {}) => {
            if (settled) return;
            settled = true;
            if (ws) ws.on("error", noop);
            detach();
            // 同步释放失败方的配额预留，避免并发上传在异步清理期间误判 413
            releaseReservation();
            if (pauseSource && typeof readableStream.pause === "function") {
              try {
                readableStream.pause();
              } catch {}
            }
            reject(err);
          };

          const onDrain = () => {
            if (settled) return;
            pausedForDrain = false;
            if (typeof readableStream.resume === "function") {
              readableStream.resume();
            }
          };

          const onData = (rawChunk) => {
            if (settled) return;
            let chunk;
            try {
              chunk = accountChunk(rawChunk);
            } catch (err) {
              fail(err, { pauseSource: true });
              return;
            }
            if (chunk.byteLength === 0) return;
            let stream;
            try {
              stream = ensureWriteStream();
              if (!wsAttached) {
                stream.on("drain", onDrain);
                stream.on("error", onWriteErr);
                stream.once("finish", onFinish);
                wsAttached = true;
              }
            } catch (err) {
              fail(err, { pauseSource: true });
              return;
            }
            if (!stream.write(chunk) && typeof readableStream.pause === "function") {
              pausedForDrain = true;
              readableStream.pause();
            }
          };

          const onEnd = () => {
            if (settled) return;
            ended = true;
            if (!ws) {
              settled = true;
              detach();
              resolve();
              return;
            }
            ws.end();
          };

          const onFinish = () => {
            if (settled) return;
            settled = true;
            detach();
            resolve();
          };

          const onReadErr = (err) => fail(err);
          const onWriteErr = (err) => fail(err, { pauseSource: true });
          const onAborted = () => {
            if (!ended) fail(makeHttpError("上传流已中断", 499, "upload_aborted"));
          };
          const onClose = () => {
            if (!settled && !ended && !readableStream.readableEnded) {
              fail(makeHttpError("上传流提前关闭", 499, "upload_aborted"));
            }
          };

          readableStream.on("data", onData);
          readableStream.once("end", onEnd);
          readableStream.once("error", onReadErr);
          readableStream.once("aborted", onAborted);
          readableStream.once("close", onClose);

          if (readableStream.destroyed && !readableStream.readableEnded) {
            onClose();
            return;
          }
          if (!pausedForDrain && typeof readableStream.resume === "function") {
            readableStream.resume();
          }
        });
      } else {
        let writeErr = null;
        const onAsyncWriteErr = (e) => {
          if (!writeErr) writeErr = e;
        };
        for await (const rawChunk of readableStream) {
          if (writeErr) throw writeErr;
          const chunk = accountChunk(rawChunk);
          if (chunk.byteLength === 0) continue;
          const needAttach = !ws;
          const stream = ensureWriteStream();
          if (needAttach) stream.on("error", onAsyncWriteErr);
          if (writeErr) throw writeErr;
          if (!stream.write(chunk)) {
            await new Promise((resolve, reject) => {
              if (writeErr) {
                reject(writeErr);
                return;
              }
              const onDrain = () => {
                stream.off("error", onErr);
                resolve();
              };
              const onErr = (e) => {
                stream.off("drain", onDrain);
                reject(e);
              };
              stream.once("drain", onDrain);
              stream.once("error", onErr);
            });
          }
        }
        if (writeErr) throw writeErr;
        if (ws) {
          const stream = ws;
          await new Promise((resolve, reject) => {
            if (writeErr) {
              reject(writeErr);
              return;
            }
            const onErr = (e) => reject(e);
            stream.once("error", onErr);
            stream.end(() => {
              stream.off("error", onErr);
              resolve();
            });
          });
        }
      }

      if (!ws) {
        await fs.promises.mkdir(path.dirname(dest), { recursive: true });
        this._activeTempPaths.add(tmp);
        tmpCreated = true;
        await fs.promises.writeFile(tmp, Buffer.alloc(0), { mode: 0o600 });
      }

      await fs.promises.rename(tmp, dest);
      this._activeTempPaths.delete(tmp);
      this._activeStagedIds.add(id);
      try {
        await fs.promises.chmod(dest, 0o600);
      } catch {}
    } catch (err) {
      releaseReservation();
      await cleanupTmp();
      throw err;
    }

    const sha256 = hash.digest("hex");
    const now = Date.now();
    const effectiveTtl = this._resolveEffectiveTtl(ttlMs);
    const expiresAt = now + effectiveTtl;

    try {
      const meta =
        typeof this.store.createFileRecord === "function"
          ? this.store.createFileRecord({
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
            })
          : this._insertFileFallback({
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
      this._finalizeCommittedReservation({ id, dest, size, reservation });
      return meta;
    } catch (err) {
      this._activeStagedIds.delete(id);
      releaseReservation();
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
    if (res.changes > 0) {
      this._syncPersistedUsage();
    }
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
