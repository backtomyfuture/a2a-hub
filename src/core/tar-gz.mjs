// 零外部依赖 POSIX USTAR .tar.gz 流式打包与安全解包器。
// 兼容标准 tar -xzf，并在解包时拒绝路径穿越、绝对路径、符号链接、重复条目与截断归档。

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const BLOCK_SIZE = 512;
const ZERO_BLOCK = Buffer.alloc(BLOCK_SIZE);
const DEFAULT_MAX_EXTRACT_BYTES = 512 * 1024 * 1024;
const DEFAULT_MAX_EXTRACT_ENTRIES = 50_000;
const MAX_TRAILING_AFTER_EOF_BYTES = 64 * 1024;
const MAX_USTAR_FILE_SIZE = 0o77777777777; // ~8 GiB

function pathExistsNoFollow(targetPath) {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return false;
    throw err;
  }
}

export function normalizeArchiveEntryPath(rawPath) {
  const raw = String(rawPath || "");
  if (!raw || raw.includes("\0")) {
    throw new Error(`非法归档路径: ${raw}`);
  }
  const normalizedSlashes = raw.replace(/\\/g, "/");
  if (normalizedSlashes.startsWith("/")) {
    throw new Error(`归档路径禁止为绝对路径: ${raw}`);
  }
  if (/^[A-Za-z]:/.test(normalizedSlashes)) {
    throw new Error(`归档路径禁止包含盘符: ${raw}`);
  }
  const parts = normalizedSlashes.split("/").filter(Boolean);
  if (parts.length === 0) {
    throw new Error(`归档路径为空: ${raw}`);
  }
  for (const part of parts) {
    if (part === "." || part === "..") {
      throw new Error(`归档路径禁止包含相对跳转段: ${raw}`);
    }
  }
  return parts.join("/");
}

function splitUstarName(entryName) {
  const bytes = Buffer.from(entryName, "utf8");
  if (bytes.byteLength <= 100) {
    return { name: entryName, prefix: "" };
  }
  // 在 '/' 边界拆分 prefix(<=155) 与 name(<=100)
  for (let i = entryName.length - 1; i > 0; i--) {
    if (entryName[i] !== "/") continue;
    const prefix = entryName.slice(0, i);
    const name = entryName.slice(i + 1);
    if (
      Buffer.byteLength(prefix, "utf8") <= 155 &&
      Buffer.byteLength(name, "utf8") <= 100 &&
      name.length > 0
    ) {
      return { name, prefix };
    }
  }
  throw new Error(`归档路径过长，超出 POSIX USTAR 限制: ${entryName}`);
}

function writeOctal(buf, offset, length, value) {
  const num = Math.max(0, Math.floor(Number(value) || 0));
  const oct = num.toString(8).padStart(length - 1, "0");
  if (oct.length > length - 1) {
    throw new Error(`USTAR 八进制字段溢出: ${value} (len=${length})`);
  }
  buf.write(oct, offset, length - 1, "ascii");
  buf[offset + length - 1] = 0;
}

function buildUstarHeader({ name, size = 0, mtimeSec = Math.floor(Date.now() / 1000), mode = 0o600, typeflag = "0" }) {
  const cleanName = normalizeArchiveEntryPath(name);
  const finalName = typeflag === "5" && !cleanName.endsWith("/") ? `${cleanName}/` : cleanName;
  const { name: shortName, prefix } = splitUstarName(finalName);
  if (size < 0 || size > MAX_USTAR_FILE_SIZE) {
    throw new Error(`单文件超出 USTAR 大小上限: ${size}`);
  }

  const header = Buffer.alloc(BLOCK_SIZE);
  header.write(shortName, 0, 100, "utf8");
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0); // uid
  writeOctal(header, 116, 8, 0); // gid
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, mtimeSec);
  // 校验和字段先填 8 个空格
  header.fill(0x20, 148, 156);
  header.write(typeflag, 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  header.write("a2ahub", 265, 32, "ascii");
  header.write("a2ahub", 297, 32, "ascii");
  writeOctal(header, 329, 8, 0);
  writeOctal(header, 337, 8, 0);
  if (prefix) {
    header.write(prefix, 345, 155, "utf8");
  }

  let chksum = 0;
  for (let i = 0; i < BLOCK_SIZE; i++) chksum += header[i];
  const chkStr = chksum.toString(8).padStart(6, "0");
  header.write(chkStr, 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function writeChunkWithBackpressure(stream, chunk) {
  if (stream.write(chunk)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onDrain = () => {
      stream.off("error", onError);
      resolve();
    };
    const onError = (err) => {
      stream.off("drain", onDrain);
      reject(err);
    };
    stream.once("drain", onDrain);
    stream.once("error", onError);
  });
}

const UNSUPPORTED_LINK_CODES = new Set([
  "ENOSYS",
  "ENOTSUP",
  "EOPNOTSUPP",
  "EXDEV",
  "EINVAL",
  "EMLINK",
  "EPERM",
]);

function copyFileExclusive(srcPath, destPath) {
  let outFd = null;
  let inFd = null;
  let created = false;
  try {
    // 无硬链接介质退回 O_CREAT|O_EXCL 独占创建，仍保证绝不覆盖既有目标文件；异常时清理已创建的半成品。
    outFd = fs.openSync(destPath, "wx", 0o600);
    created = true;
    inFd = fs.openSync(srcPath, "r");
    const buf = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const read = fs.readSync(inFd, buf, 0, buf.length, null);
      if (read <= 0) break;
      let offset = 0;
      while (offset < read) {
        const written = fs.writeSync(outFd, buf, offset, read - offset);
        if (written <= 0) throw new Error("写入归档文件时返回 0 字节");
        offset += written;
      }
    }
  } catch (err) {
    if (inFd !== null) { try { fs.closeSync(inFd); } catch {} inFd = null; }
    if (outFd !== null) { try { fs.closeSync(outFd); } catch {} outFd = null; }
    if (created) { try { fs.unlinkSync(destPath); } catch {} }
    if (err?.code === "EEXIST") {
      const wrapped = new Error(`归档输出文件已存在，拒绝覆盖: ${destPath}`);
      wrapped.code = "output_already_exists";
      throw wrapped;
    }
    const wrapped = new Error(
      `当前文件系统不支持硬链接，无覆盖写入失败 (${err?.message || err})；请先导出到本地目录，再复制到目标盘或 NAS: ${destPath}`
    );
    wrapped.code = err?.code || "no_overwrite_write_failed";
    wrapped.cause = err;
    throw wrapped;
  } finally {
    if (inFd !== null) { try { fs.closeSync(inFd); } catch {} }
    if (outFd !== null) { try { fs.closeSync(outFd); } catch {} }
  }
}

// 流式将条目列表写入 .tar.gz，并返回最终压缩包的字节数与 SHA-256。
// entries: Array<{ name: string, filePath?: string, buffer?: Buffer | string, mode?: number, mtimeMs?: number }>
export async function writeTarGzArchive(
  outputPath,
  entries,
  { level = 6, signal = null, noOverwrite = false, maxTotalBytes = DEFAULT_MAX_EXTRACT_BYTES, maxEntries = DEFAULT_MAX_EXTRACT_ENTRIES } = {}
) {
  const resolvedOut = path.resolve(String(outputPath || ""));
  if (!outputPath || !resolvedOut) {
    const err = new Error("归档输出路径不能为空");
    err.code = "invalid_output_path";
    throw err;
  }

  // 打包与默认解包共用上限，避免产生本程序无法校验或恢复的归档。
  if (entries.length > maxEntries) {
    const err = new Error(`归档条目数量超出安全上限 (${maxEntries})`);
    err.code = "archive_too_many_entries";
    throw err;
  }
  let totalBytes = 0;
  for (const entry of entries) {
    totalBytes += entry.filePath ? fs.statSync(entry.filePath).size : Buffer.byteLength(entry.buffer ?? "");
    if (totalBytes > maxTotalBytes) {
      const err = new Error(`归档解压总大小超出安全上限 (${maxTotalBytes} bytes)`);
      err.code = "archive_too_large";
      throw err;
    }
  }

  if (pathExistsNoFollow(resolvedOut)) {
    const lst = fs.lstatSync(resolvedOut);
    if (lst.isSymbolicLink() || lst.isDirectory()) {
      const err = new Error(`归档输出路径不能是符号链接或目录: ${resolvedOut}`);
      err.code = "unsafe_output_path";
      throw err;
    }
    if (noOverwrite) {
      const err = new Error(`归档输出文件已存在，拒绝覆盖: ${resolvedOut}`);
      err.code = "output_already_exists";
      throw err;
    }
  }

  const dir = path.dirname(resolvedOut);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(resolvedOut)}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}`
  );

  const gzip = zlib.createGzip({ level });
  const out = fs.createWriteStream(tmpPath, { mode: 0o600, flags: "wx" });
  const archiveHash = crypto.createHash("sha256");
  let compressedBytes = 0;

  const pipeDone = new Promise((resolve, reject) => {
    let settled = false;
    let outFinished = false;
    const onErr = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    gzip.on("error", onErr);
    out.on("error", onErr);
    gzip.on("data", (chunk) => {
      compressedBytes += chunk.byteLength;
      archiveHash.update(chunk);
      if (!out.write(chunk)) {
        gzip.pause();
        out.once("drain", () => gzip.resume());
      }
    });
    gzip.on("end", () => {
      out.end();
    });
    out.once("finish", () => {
      outFinished = true;
    });
    // 等待 close 而非仅 finish，确保 Windows 上底层文件句柄彻底关闭后再做 link/rename/unlink。
    out.once("close", () => {
      if (settled) return;
      settled = true;
      if (outFinished) resolve();
      else reject(new Error("归档输出流提前关闭"));
    });
  });
  // 防止提前中断时 pipeDone 触发未处理 Rejection
  pipeDone.catch(() => {});

  const checkAbort = () => {
    if (signal?.aborted) {
      const err = new Error("归档写入已取消");
      err.code = "ABORT_ERR";
      throw err;
    }
  };

  try {
    const seenNames = new Set();
    let actualTotalBytes = 0;
    const checkSize = (size) => {
      actualTotalBytes += size;
      if (actualTotalBytes > maxTotalBytes) throw Object.assign(new Error(`归档解压总大小超出安全上限 (${maxTotalBytes} bytes)`), { code: "archive_too_large" });
    };
    for (const entry of entries) {
      checkAbort();
      const name = normalizeArchiveEntryPath(entry.name);
      if (seenNames.has(name)) {
        throw new Error(`归档包含重复条目: ${name}`);
      }
      seenNames.add(name);
      const mode = Number.isInteger(entry.mode) ? entry.mode : 0o600;
      let size = 0;
      let mtimeSec = Math.floor((Number(entry.mtimeMs) || Date.now()) / 1000);

      if (entry.filePath) {
        const lst = fs.lstatSync(entry.filePath);
        if (!lst.isFile() || lst.isSymbolicLink()) {
          throw new Error(`拒绝归档非常规文件或符号链接: ${name}`);
        }
        size = lst.size;
        checkSize(size);
        if (!entry.mtimeMs) mtimeSec = Math.floor(lst.mtimeMs / 1000);
        const header = buildUstarHeader({ name, size, mtimeSec, mode, typeflag: "0" });
        await writeChunkWithBackpressure(gzip, header);

        let written = 0;
        const rs = fs.createReadStream(entry.filePath);
        try {
          for await (const chunk of rs) {
            checkAbort();
            written += chunk.byteLength;
            await writeChunkWithBackpressure(gzip, chunk);
          }
        } finally {
          rs.destroy();
        }
        if (written !== size) {
          throw new Error(`文件在归档期间发生大小变化: ${name} (${written} != ${size})`);
        }
      } else {
        const buf = Buffer.isBuffer(entry.buffer) ? entry.buffer : Buffer.from(String(entry.buffer ?? ""), "utf8");
        size = buf.byteLength;
        checkSize(size);
        const header = buildUstarHeader({ name, size, mtimeSec, mode, typeflag: "0" });
        await writeChunkWithBackpressure(gzip, header);
        if (size > 0) {
          await writeChunkWithBackpressure(gzip, buf);
        }
      }

      const rem = size % BLOCK_SIZE;
      if (rem !== 0) {
        await writeChunkWithBackpressure(gzip, ZERO_BLOCK.subarray(0, BLOCK_SIZE - rem));
      }
    }

    // 两个 512 字节全零块标记归档结束
    await writeChunkWithBackpressure(gzip, ZERO_BLOCK);
    await writeChunkWithBackpressure(gzip, ZERO_BLOCK);
    gzip.end();
    await pipeDone;
    checkAbort();

    if (noOverwrite) {
      // 优先用 linkSync 原子无覆盖落位；不支持硬链接的介质退回 O_CREAT|O_EXCL 独占创建拷贝，绝不覆盖旧文件。
      try {
        fs.linkSync(tmpPath, resolvedOut);
        try {
          fs.unlinkSync(tmpPath);
        } catch {}
      } catch (linkErr) {
        if (linkErr?.code === "EEXIST") {
          const err = new Error(`归档输出文件已存在，拒绝覆盖: ${resolvedOut}`);
          err.code = "output_already_exists";
          throw err;
        }
        if (UNSUPPORTED_LINK_CODES.has(String(linkErr?.code || ""))) {
          copyFileExclusive(tmpPath, resolvedOut);
          try {
            fs.unlinkSync(tmpPath);
          } catch {}
        } else {
          throw linkErr;
        }
      }
    } else {
      fs.renameSync(tmpPath, resolvedOut);
    }

    try {
      fs.chmodSync(resolvedOut, 0o600);
    } catch {}
    return {
      path: resolvedOut,
      size_bytes: compressedBytes,
      sha256: archiveHash.digest("hex"),
    };
  } catch (err) {
    try { gzip.destroy(); } catch {}
    if (!out.closed) {
      await new Promise((resolve) => {
        out.once("close", resolve);
        try { out.destroy(); } catch { resolve(); }
      });
    }
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

function readNullTerminated(buf, start, end) {
  let stop = start;
  while (stop < end && buf[stop] !== 0) stop++;
  return buf.subarray(start, stop).toString("utf8");
}

function parseOctalField(buf, start, end) {
  const raw = readNullTerminated(buf, start, end).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new Error(`无效的 TAR 八进制字段: ${raw}`);
  }
  return parseInt(raw, 8);
}

function isZeroBlock(buf) {
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] !== 0) return false;
  }
  return true;
}

function verifyHeaderChecksum(header) {
  const expected = parseOctalField(header, 148, 156);
  let actual = 0;
  for (let i = 0; i < BLOCK_SIZE; i++) {
    actual += i >= 148 && i < 156 ? 0x20 : header[i];
  }
  if (actual !== expected) {
    throw new Error(`TAR 头校验和失败 (expected=${expected}, actual=${actual})`);
  }
}

// 安全解包 .tar.gz 到目标目录（可选 dryRun 仅遍历校验与计算哈希，不落盘）。
export async function extractTarGzArchive(
  archivePath,
  targetDir,
  {
    dryRun = false,
    maxTotalBytes = DEFAULT_MAX_EXTRACT_BYTES,
    maxEntries = DEFAULT_MAX_EXTRACT_ENTRIES,
  } = {}
) {
  const resolvedArchive = path.resolve(String(archivePath || ""));
  let archiveStat;
  try {
    archiveStat = fs.statSync(resolvedArchive);
  } catch (err) {
    const wrapped = new Error(`归档文件不存在或不可读取: ${resolvedArchive}`);
    wrapped.code = "archive_not_found";
    wrapped.cause = err;
    throw wrapped;
  }
  if (!archiveStat.isFile()) {
    const err = new Error(`归档路径不是常规文件: ${resolvedArchive}`);
    err.code = "archive_invalid";
    throw err;
  }

  const resolvedTarget = targetDir ? path.resolve(targetDir) : "";
  if (!dryRun && !resolvedTarget) {
    throw new Error("解包目标目录不能为空");
  }
  if (!dryRun) {
    fs.mkdirSync(resolvedTarget, { recursive: true, mode: 0o700 });
  }

  const rs = fs.createReadStream(resolvedArchive);
  const gunzip = zlib.createGunzip();
  rs.on("error", (err) => {
    gunzip.destroy(err);
  });
  rs.pipe(gunzip);

  let state = "header"; // header | file | pad | done
  let buf = Buffer.alloc(0);
  let currentEntry = null;
  let currentRemaining = 0;
  let currentPad = 0;
  let currentWs = null;
  let currentWsErr = null;
  let currentHash = null;
  let totalBytes = 0;
  let totalDecompressedBytes = 0;
  let trailingAfterEofBytes = 0;
  const maxDecompressedBytes = maxTotalBytes + Math.max(MAX_TRAILING_AFTER_EOF_BYTES, Math.min(maxTotalBytes, 16 * 1024 * 1024));
  let entryCount = 0;
  let consecutiveZeroBlocks = 0;
  const extracted = [];
  const seenFiles = new Set();

  const closeCurrentWs = () =>
    new Promise((resolve, reject) => {
      if (!currentWs) return resolve();
      const ws = currentWs;
      currentWs = null;
      if (currentWsErr) {
        const err = currentWsErr;
        currentWsErr = null;
        if (!ws.closed) {
          ws.once("close", () => reject(err));
          try { ws.destroy(); } catch { reject(err); }
          return;
        }
        return reject(err);
      }
      if (ws.closed) return resolve();
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        ws.off("error", onErr);
        ws.off("close", onClose);
        const finalErr = err || currentWsErr;
        currentWsErr = null;
        if (finalErr) reject(finalErr);
        else resolve();
      };
      const onErr = (e) => {
        if (ws.closed) done(e);
        else {
          currentWsErr = currentWsErr || e;
          try { ws.destroy(); } catch { done(e); }
        }
      };
      const onClose = () => done(null);
      // 等待 close 而非 ws.end() 的 finish 回调，确保 Windows 上解包文件 FD 完全释放后再重命名目录。
      ws.once("error", onErr);
      ws.once("close", onClose);
      ws.end();
    });

  try {
    for await (const rawChunk of gunzip) {
      totalDecompressedBytes += rawChunk.byteLength;
      if (totalDecompressedBytes > maxDecompressedBytes) {
        const err = new Error(`归档解压总数据量超出安全上限 (${maxDecompressedBytes} bytes)`);
        err.code = "archive_too_large";
        err.statusCode = 413;
        throw err;
      }
      if (state === "done") {
        trailingAfterEofBytes += rawChunk.byteLength;
        if (trailingAfterEofBytes > MAX_TRAILING_AFTER_EOF_BYTES) {
          const err = new Error(`归档结束块后存在过多冗余解压数据 (>${MAX_TRAILING_AFTER_EOF_BYTES} bytes)`);
          err.code = "archive_too_large";
          err.statusCode = 413;
          throw err;
        }
        continue;
      }
      buf = buf.length ? Buffer.concat([buf, rawChunk]) : rawChunk;

      while (true) {
        if (state === "done") {
          buf = Buffer.alloc(0);
          break;
        }
        if (state === "header") {
          if (buf.length < BLOCK_SIZE) break;
          const header = buf.subarray(0, BLOCK_SIZE);
          buf = buf.subarray(BLOCK_SIZE);

          if (isZeroBlock(header)) {
            consecutiveZeroBlocks += 1;
            if (consecutiveZeroBlocks >= 2) {
              state = "done";
              trailingAfterEofBytes += buf.byteLength;
              buf = Buffer.alloc(0);
              if (trailingAfterEofBytes > MAX_TRAILING_AFTER_EOF_BYTES) {
                const err = new Error(`归档结束块后存在过多冗余解压数据 (>${MAX_TRAILING_AFTER_EOF_BYTES} bytes)`);
                err.code = "archive_too_large";
                err.statusCode = 413;
                throw err;
              }
              break;
            }
            continue;
          }
          consecutiveZeroBlocks = 0;
          verifyHeaderChecksum(header);

          const rawName = readNullTerminated(header, 0, 100);
          const prefix = readNullTerminated(header, 345, 500);
          const fullName = prefix ? `${prefix}/${rawName}` : rawName;
          const typeflag = String.fromCharCode(header[156] || 48);
          const size = parseOctalField(header, 124, 136);

          if (typeflag !== "0" && typeflag !== "\0" && typeflag !== "5") {
            const err = new Error(`拒绝解包不受支持的 TAR 条目类型 '${typeflag}': ${fullName}`);
            err.code = "archive_unsupported_entry";
            throw err;
          }

          entryCount += 1;
          if (entryCount > maxEntries) {
            const err = new Error(`归档条目数量超出安全上限 (${maxEntries})`);
            err.code = "archive_too_many_entries";
            throw err;
          }

          const cleanRel = normalizeArchiveEntryPath(fullName);
          if (typeflag === "5") {
            if (!dryRun) {
              const destDir = path.resolve(resolvedTarget, cleanRel);
              if (destDir !== resolvedTarget && !destDir.startsWith(`${resolvedTarget}${path.sep}`)) {
                throw new Error(`目录路径逃逸目标目录: ${cleanRel}`);
              }
              fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
            }
            continue;
          }

          if (seenFiles.has(cleanRel)) {
            const err = new Error(`归档包含重复文件条目: ${cleanRel}`);
            err.code = "archive_duplicate_entry";
            throw err;
          }
          seenFiles.add(cleanRel);

          totalBytes += size;
          if (totalBytes > maxTotalBytes) {
            const err = new Error(`归档解压总大小超出安全上限 (${maxTotalBytes} bytes)`);
            err.code = "archive_too_large";
            throw err;
          }

          currentEntry = { name: cleanRel, size };
          currentRemaining = size;
          currentPad = size % BLOCK_SIZE === 0 ? 0 : BLOCK_SIZE - (size % BLOCK_SIZE);
          currentHash = crypto.createHash("sha256");

          if (!dryRun) {
            const destPath = path.resolve(resolvedTarget, cleanRel);
            if (!destPath.startsWith(`${resolvedTarget}${path.sep}`)) {
              throw new Error(`文件路径逃逸目标目录: ${cleanRel}`);
            }
            fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });
            currentWsErr = null;
            currentWs = fs.createWriteStream(destPath, { mode: 0o600, flags: "wx" });
            currentWs.on("error", (wsErr) => {
              if (!currentWsErr) currentWsErr = wsErr;
            });
          }

          if (currentRemaining === 0) {
            await closeCurrentWs();
            extracted.push({
              name: currentEntry.name,
              size: 0,
              sha256: currentHash.digest("hex"),
            });
            currentEntry = null;
            currentHash = null;
            state = "header";
          } else {
            state = "file";
          }
          continue;
        }

        if (state === "file") {
          if (buf.length === 0) break;
          const take = Math.min(buf.length, currentRemaining);
          const slice = buf.subarray(0, take);
          buf = buf.subarray(take);
          currentRemaining -= take;
          currentHash.update(slice);
          if (currentWs) {
            if (currentWsErr) throw currentWsErr;
            await writeChunkWithBackpressure(currentWs, slice);
          }
          if (currentRemaining === 0) {
            await closeCurrentWs();
            extracted.push({
              name: currentEntry.name,
              size: currentEntry.size,
              sha256: currentHash.digest("hex"),
            });
            currentEntry = null;
            currentHash = null;
            state = currentPad > 0 ? "pad" : "header";
          }
          continue;
        }

        if (state === "pad") {
          if (buf.length < currentPad) break;
          buf = buf.subarray(currentPad);
          currentPad = 0;
          state = "header";
        }
      }
    }

    if (state !== "done" || currentRemaining > 0) {
      const err = new Error("归档文件意外截断");
      err.code = "archive_truncated";
      throw err;
    }

    return {
      entries: extracted,
      total_bytes: totalBytes,
    };
  } catch (err) {
    if (currentWs) {
      const ws = currentWs;
      currentWs = null;
      currentWsErr = null;
      if (!ws.closed) {
        await new Promise((resolve) => {
          ws.once("close", resolve);
          try { ws.destroy(); } catch { resolve(); }
        });
      }
    }
    try { rs.destroy(); } catch {}
    try { gunzip.destroy(); } catch {}
    throw err;
  }
}

export async function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const rs = fs.createReadStream(filePath);
  let size = 0;
  for await (const chunk of rs) {
    size += chunk.byteLength;
    hash.update(chunk);
  }
  return { sha256: hash.digest("hex"), size_bytes: size };
}
