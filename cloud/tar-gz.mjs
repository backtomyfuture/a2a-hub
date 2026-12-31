// 零外部依赖 POSIX USTAR .tar.gz 流式打包与安全解包器。
// 用于单户导出包与加密灾备内层归档，兼容标准 tar -xzf，并在解包时拒绝路径穿越与符号链接。

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const BLOCK_SIZE = 512;
const ZERO_BLOCK = Buffer.alloc(BLOCK_SIZE);
const DEFAULT_MAX_EXTRACT_BYTES = 512 * 1024 * 1024;
const DEFAULT_MAX_EXTRACT_ENTRIES = 50_000;
const MAX_USTAR_FILE_SIZE = 0o77777777777; // ~8 GiB

export function normalizeArchiveEntryPath(rawPath) {
  const s = String(rawPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!s || s.includes("\0")) {
    throw new Error(`非法归档路径: ${String(rawPath || "")}`);
  }
  if (/^[A-Za-z]:/.test(s)) {
    throw new Error(`归档路径禁止包含盘符: ${s}`);
  }
  const parts = s.split("/").filter(Boolean);
  if (parts.length === 0) {
    throw new Error(`归档路径为空: ${String(rawPath || "")}`);
  }
  for (const part of parts) {
    if (part === "." || part === "..") {
      throw new Error(`归档路径禁止包含相对跳转段: ${s}`);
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

// 流式将条目列表写入 .tar.gz，并返回最终压缩包的字节数与 SHA-256。
// entries: Array<{ name: string, filePath?: string, buffer?: Buffer | string, mode?: number, mtimeMs?: number }>
export async function writeTarGzArchive(outputPath, entries, { level = 6, signal = null } = {}) {
  const dir = path.dirname(outputPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${outputPath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}`;

  const gzip = zlib.createGzip({ level });
  const out = fs.createWriteStream(tmpPath, { mode: 0o600 });
  const archiveHash = crypto.createHash("sha256");
  let compressedBytes = 0;

  const pipeDone = new Promise((resolve, reject) => {
    const onErr = (err) => reject(err);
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
    out.on("finish", resolve);
  });

  const checkAbort = () => {
    if (signal?.aborted) {
      const err = new Error("归档写入已取消");
      err.code = "ABORT_ERR";
      throw err;
    }
  };

  try {
    for (const entry of entries) {
      checkAbort();
      const name = normalizeArchiveEntryPath(entry.name);
      const mode = Number.isInteger(entry.mode) ? entry.mode : 0o600;
      let size = 0;
      let mtimeSec = Math.floor((Number(entry.mtimeMs) || Date.now()) / 1000);

      if (entry.filePath) {
        const lst = fs.lstatSync(entry.filePath);
        if (!lst.isFile() || lst.isSymbolicLink()) {
          throw new Error(`拒绝归档非常规文件或符号链接: ${name}`);
        }
        size = lst.size;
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

    fs.renameSync(tmpPath, outputPath);
    try {
      fs.chmodSync(outputPath, 0o600);
    } catch {}
    return {
      path: outputPath,
      size_bytes: compressedBytes,
      sha256: archiveHash.digest("hex"),
    };
  } catch (err) {
    try { gzip.destroy(); } catch {}
    try { out.destroy(); } catch {}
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
  const resolvedTarget = targetDir ? path.resolve(targetDir) : "";
  if (!dryRun && !resolvedTarget) {
    throw new Error("解包目标目录不能为空");
  }
  if (!dryRun) {
    fs.mkdirSync(resolvedTarget, { recursive: true, mode: 0o700 });
  }

  const rs = fs.createReadStream(archivePath);
  const gunzip = zlib.createGunzip();
  rs.pipe(gunzip);

  let state = "header"; // header | file | pad | done
  let buf = Buffer.alloc(0);
  let currentEntry = null;
  let currentRemaining = 0;
  let currentPad = 0;
  let currentWs = null;
  let currentHash = null;
  let totalBytes = 0;
  let entryCount = 0;
  let consecutiveZeroBlocks = 0;
  const extracted = [];

  const closeCurrentWs = () =>
    new Promise((resolve, reject) => {
      if (!currentWs) return resolve();
      const ws = currentWs;
      currentWs = null;
      ws.once("error", reject);
      ws.end(resolve);
    });

  try {
    for await (const rawChunk of gunzip) {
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
            throw new Error(`拒绝解包不受支持的 TAR 条目类型 '${typeflag}': ${fullName}`);
          }

          entryCount += 1;
          if (entryCount > maxEntries) {
            throw new Error(`归档条目数量超出安全上限 (${maxEntries})`);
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

          totalBytes += size;
          if (totalBytes > maxTotalBytes) {
            throw new Error(`归档解压总大小超出安全上限 (${maxTotalBytes} bytes)`);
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
            currentWs = fs.createWriteStream(destPath, { mode: 0o600 });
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

    if (state === "file" || currentRemaining > 0) {
      throw new Error("归档文件意外截断");
    }

    return {
      entries: extracted,
      total_bytes: totalBytes,
    };
  } catch (err) {
    try { currentWs?.destroy(); } catch {}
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
