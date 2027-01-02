// 控制台在线数据迁移 HTTP 路由（Issue #310 Phase 3，全部强制 owner-only）。
//   GET  /api/v1/migration/status   — 检查空库可导入状态与 6 类阻塞计数
//   POST /api/v1/migration/export   — 在线热导出并流式下载 .tar.gz（不获取 daemon.lock）
//   POST /api/v1/migration/import   — 流式接收 .tar.gz（上限 512 MiB）、校验并热重载运行时

import fs from "node:fs";
import path from "node:path";
import { finished } from "node:stream/promises";
import {
  MAX_ARCHIVE_BYTES,
  exportLiveHubToArchive,
  inspectHubEmptyForImport,
  validateImportArchiveForLiveHub,
} from "../../core/export.mjs";
import { isEnLocale, resolveRequestLocale } from "../../core/i18n.mjs";
import { requireOwner, sendError, sendJson } from "./helpers.mjs";

function formatArchiveTimestamp(ts = Date.now()) {
  return new Date(ts).toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
}

function removeDirSafe(dirPath) {
  if (!dirPath) return;
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {}
}

function createStagingDir(configDir, prefix) {
  const base = path.resolve(configDir);
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, prefix));
  try {
    fs.chmodSync(dir, 0o700);
  } catch {}
  return dir;
}

function sendMigrationBlocker(res, check, locale) {
  const en = isEnLocale(locale);
  const message = en
    ? "Cannot import into a non-empty Hub. Remove existing business data (or start from a fresh instance) first."
    : "当前中台已有业务数据，仅支持导入到全新空实例。";
  return sendJson(res, 409, {
    ok: false,
    error: "hub_not_empty",
    message,
    blockers: check.blockers,
  });
}

const UPLOAD_IDLE_TIMEOUT_MS = 60_000;
const UPLOAD_TOTAL_TIMEOUT_MS = 30 * 60_000;
const EXPORT_IDLE_TIMEOUT_MS = 60_000;

async function streamRequestToFile(
  req,
  destPath,
  {
    maxBytes = MAX_ARCHIVE_BYTES,
    locale = "zh-CN",
    idleTimeoutMs = UPLOAD_IDLE_TIMEOUT_MS,
    totalTimeoutMs = UPLOAD_TOTAL_TIMEOUT_MS,
  } = {}
) {
  const en = isEnLocale(locale);
  const declared = Number(req.headers?.["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) {
    try { req.pause(); } catch {}
    const err = new Error(
      en
        ? `Migration archive exceeds maximum size (${maxBytes} bytes)`
        : `迁移包超过大小上限（最大 ${Math.round(maxBytes / (1024 * 1024))} MiB）`
    );
    err.statusCode = 413;
    err.code = "archive_too_large";
    throw err;
  }

  const ws = fs.createWriteStream(destPath, { flags: "wx", mode: 0o600 });
  const writeDone = finished(ws);
  writeDone.catch(() => {});
  let received = 0;

  const closeWsSafely = async () => {
    if (!ws.closed) {
      await new Promise((resolve) => {
        ws.once("close", resolve);
        ws.destroy();
      });
    }
  };

  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      let waitingDrain = false;
      let ended = false;
      let idleTimer = null;
      let totalTimer = null;

      const clearTimers = () => {
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
        if (totalTimer) {
          clearTimeout(totalTimer);
          totalTimer = null;
        }
      };

      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimers();
        cleanup();
        try { req.pause(); } catch {}
        reject(err);
      };

      const succeed = () => {
        if (settled) return;
        settled = true;
        clearTimers();
        cleanup();
        resolve();
      };

      const resetIdleTimer = () => {
        if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0 || settled) return;
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          const err = new Error(en ? "Upload stalled and timed out" : "上传长时间无数据，已超时中止");
          err.statusCode = 408;
          err.code = "upload_timeout";
          fail(err);
        }, idleTimeoutMs);
        if (typeof idleTimer.unref === "function") idleTimer.unref();
      };

      const onDrain = () => {
        waitingDrain = false;
        if (settled) return;
        if (ended) {
          succeed();
          return;
        }
        resetIdleTimer();
        try { req.resume(); } catch {}
      };

      const onWsError = (err) => fail(err);

      const onData = (rawChunk) => {
        if (settled) return;
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        received += chunk.byteLength;
        if (received > maxBytes) {
          const err = new Error(
            en
              ? `Migration archive exceeds maximum size (${maxBytes} bytes)`
              : `迁移包超过大小上限（最大 ${Math.round(maxBytes / (1024 * 1024))} MiB）`
          );
          err.statusCode = 413;
          err.code = "archive_too_large";
          fail(err);
          return;
        }
        resetIdleTimer();
        if (!ws.write(chunk)) {
          waitingDrain = true;
          try { req.pause(); } catch {}
        }
      };

      const onEnd = () => {
        if (settled) return;
        if (req.aborted) {
          const err = new Error(en ? "Upload aborted" : "上传已中断");
          err.statusCode = 400;
          err.code = "upload_aborted";
          fail(err);
          return;
        }
        ended = true;
        if (!waitingDrain) succeed();
      };

      const onAborted = () => {
        const err = new Error(en ? "Upload aborted" : "上传已中断");
        err.statusCode = 400;
        err.code = "upload_aborted";
        fail(err);
      };

      const onError = (err) => fail(err);

      const onClose = () => {
        if (!settled && !ended) {
          const err = new Error(en ? "Upload aborted" : "上传已中断");
          err.statusCode = 400;
          err.code = "upload_aborted";
          fail(err);
        }
      };

      const cleanup = () => {
        req.off("data", onData);
        req.off("end", onEnd);
        req.off("aborted", onAborted);
        req.off("error", onError);
        req.off("close", onClose);
        ws.off("drain", onDrain);
        ws.off("error", onWsError);
      };

      if (Number.isFinite(totalTimeoutMs) && totalTimeoutMs > 0) {
        totalTimer = setTimeout(() => {
          const err = new Error(en ? "Upload exceeded maximum duration" : "上传超过最长允许时间，已中止");
          err.statusCode = 408;
          err.code = "upload_timeout";
          fail(err);
        }, totalTimeoutMs);
        if (typeof totalTimer.unref === "function") totalTimer.unref();
      }
      resetIdleTimer();

      req.on("data", onData);
      req.once("end", onEnd);
      req.once("aborted", onAborted);
      req.once("error", onError);
      req.once("close", onClose);
      ws.on("drain", onDrain);
      ws.on("error", onWsError);
    });
    ws.end();
    await writeDone;
  } catch (err) {
    await closeWsSafely();
    try { fs.unlinkSync(destPath); } catch {}
    throw err;
  }

  if (received === 0) {
    try { fs.unlinkSync(destPath); } catch {}
    const err = new Error(en ? "Uploaded migration archive is empty" : "上传的迁移包为空");
    err.statusCode = 400;
    err.code = "archive_empty";
    throw err;
  }
  return received;
}

export async function handleMigrationRoutes(ctx) {
  const {
    req,
    res,
    url,
    method,
    pathname,
    actor,
    store,
    fileStore,
    configDir,
    hubDeviceId,
    migrationControl,
    env,
    processEnv,
  } = ctx;

  const isStatus = method === "GET" && pathname === "/api/v1/migration/status";
  const isExport = method === "POST" && pathname === "/api/v1/migration/export";
  const isImport = method === "POST" && pathname === "/api/v1/migration/import";
  if (!isStatus && !isExport && !isImport) return false;

  if (!requireOwner(res, actor)) return true;

  const locale = resolveRequestLocale(req, { url, configDir, env, processEnv });
  const en = isEnLocale(locale);
  const quotaBytes = fileStore?.quotaBytes ?? migrationControl?.getQuotaBytes?.() ?? null;
  const maxArchiveBytes = Number(migrationControl?.getMaxArchiveBytes?.() || MAX_ARCHIVE_BYTES);

  if (isStatus) {
    const check = inspectHubEmptyForImport(store, { hubDeviceId });
    return sendJson(res, 200, {
      ok: true,
      can_import: check.can_import,
      busy: Boolean(migrationControl?.isBusy?.()),
      blockers: check.blockers,
      quota_bytes: quotaBytes,
      max_archive_bytes: maxArchiveBytes,
    });
  }

  if (!migrationControl || typeof migrationControl.tryAcquire !== "function") {
    return sendError(
      res,
      503,
      en ? "Online migration is unavailable on this runtime" : "当前运行时暂不支持在线数据迁移",
      "migration_unavailable"
    );
  }

  if (!migrationControl.tryAcquire()) {
    return sendJson(
      res,
      409,
      {
        ok: false,
        error: "migration_in_progress",
        message: en ? "Another migration operation is already in progress" : "已有迁移操作正在进行中，请稍后重试",
      },
      { "Retry-After": "2" }
    );
  }

  let stagingDir = "";
  try {
    if (isExport) {
      stagingDir = createStagingDir(configDir, ".ah-migration-export-");
      const archivePath = path.join(stagingDir, "export.tar.gz");
      const ac = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) ac.abort();
      };
      req.once("aborted", onClose);
      res.once("close", onClose);
      try {
        const exported = await exportLiveHubToArchive({
          store,
          fileStore,
          configDir,
          outputPath: archivePath,
          stagingRoot: stagingDir,
          signal: ac.signal,
          locale,
        });
        if (ac.signal.aborted || res.destroyed || res.writableEnded) return true;
        const st = fs.statSync(exported.archivePath);
        const filename = `a2a-hub-migration-${formatArchiveTimestamp(exported.exported_at)}.tar.gz`;
        res.writeHead(200, {
          "Content-Type": "application/gzip",
          "Content-Disposition": `attachment; filename="${filename}"`,
          "Content-Length": st.size,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        const rs = fs.createReadStream(exported.archivePath);
        let exportIdleTimer = null;
        const resetExportIdle = () => {
          if (exportIdleTimer) clearTimeout(exportIdleTimer);
          exportIdleTimer = setTimeout(() => {
            if (!rs.destroyed) rs.destroy(new Error("export_stream_timeout"));
            if (!res.destroyed) res.destroy();
          }, EXPORT_IDLE_TIMEOUT_MS);
          if (typeof exportIdleTimer.unref === "function") exportIdleTimer.unref();
        };
        const onResClose = () => {
          if (!rs.destroyed) rs.destroy();
        };
        rs.on("data", resetExportIdle);
        res.on("drain", resetExportIdle);
        res.once("close", onResClose);
        resetExportIdle();
        try {
          await new Promise((resolve, reject) => {
            rs.once("error", reject);
            res.once("error", reject);
            res.once("finish", resolve);
            res.once("close", resolve);
            rs.pipe(res);
          });
        } finally {
          if (exportIdleTimer) clearTimeout(exportIdleTimer);
          rs.off("data", resetExportIdle);
          res.off("drain", resetExportIdle);
          res.off("close", onResClose);
          if (!rs.destroyed) rs.destroy();
        }
        return true;
      } catch (err) {
        if (ac.signal.aborted || res.destroyed || res.writableEnded) return true;
        const status = Number(err?.statusCode) || (err?.code === "archive_too_large" ? 413 : 500);
        return sendError(res, status, err?.message || (en ? "Export failed" : "导出失败"), err?.code || "export_failed");
      } finally {
        req.off("aborted", onClose);
        res.off("close", onClose);
      }
    }

    // ---- POST /api/v1/migration/import ----
    const initialCheck = inspectHubEmptyForImport(store, { hubDeviceId });
    if (!initialCheck.can_import) {
      return sendMigrationBlocker(res, initialCheck, locale);
    }

    stagingDir = createStagingDir(configDir, ".ah-migration-import-");
    const uploadPath = path.join(stagingDir, "upload.tar.gz");
    const extractDir = path.join(stagingDir, "extracted");

    try {
      await streamRequestToFile(req, uploadPath, { maxBytes: maxArchiveBytes, locale });
    } catch (err) {
      if (res.destroyed || res.writableEnded) return true;
      const status = Number(err?.statusCode) || (err?.code === "archive_too_large" ? 413 : 400);
      return sendError(res, status, err?.message || (en ? "Upload failed" : "上传失败"), err?.code || "upload_failed");
    }

    let validated;
    try {
      validated = await validateImportArchiveForLiveHub(uploadPath, {
        stagingDir: extractDir,
        maxTotalBytes: maxArchiveBytes,
        quotaBytes,
        locale,
      });
    } catch (err) {
      const code = String(err?.code || "archive_invalid");
      const status =
        Number(err?.statusCode) ||
        (code === "file_quota_exceeded" || code === "archive_too_large" ? 413 : 400);
      return sendError(
        res,
        status,
        err?.message || (en ? "Invalid migration archive" : "迁移包校验失败"),
        code
      );
    } finally {
      try { fs.unlinkSync(uploadPath); } catch {}
    }

    // 切换前二次复核空库状态，杜绝上传与校验期间并发写入导致的误覆盖。
    const preSwapCheck = inspectHubEmptyForImport(store, { hubDeviceId });
    if (!preSwapCheck.can_import) {
      return sendMigrationBlocker(res, preSwapCheck, locale);
    }

    await migrationControl.swapDatabaseAndReload({
      stagedDbPath: validated.stagedDbPath,
      stagedBlobsDir: validated.stagedBlobsDir,
      exemptRes: res,
    });

    return sendJson(res, 200, {
      ok: true,
      reloaded: true,
      counts: validated.counts,
      manifest_summary: {
        exported_at: validated.manifest.exported_at,
        cutoff_at: validated.manifest.cutoff_at,
        blob_count: Array.isArray(validated.manifest.blobs) ? validated.manifest.blobs.length : 0,
        disabled_schedules: Number(validated.manifest.sanitization?.disabled_schedules || 0),
        paused_tasks: Number(validated.manifest.sanitization?.paused_tasks || 0),
        paused_workflow_runs: Number(validated.manifest.sanitization?.paused_workflow_runs || 0),
      },
    });
  } catch (err) {
    if (res.destroyed || res.writableEnded) return true;
    const status = Number(err?.statusCode) || 500;
    return sendError(
      res,
      status,
      err?.message || (en ? "Migration failed" : "数据迁移失败"),
      err?.code || "migration_failed"
    );
  } finally {
    removeDirSafe(stagingDir);
    migrationControl.release();
  }
}
