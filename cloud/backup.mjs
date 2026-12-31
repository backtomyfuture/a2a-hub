// 云端加密灾备与整机/单户恢复模块（零外部依赖）。
// 核心保障：
// 1) 信封加密（每备份独立 256 位随机 DEK + 分块流式 AES-256-GCM + 外部独立保管 KEK）；
// 2) 在线一致性 SQLite 快照（VACUUM INTO / node:sqlite backup），禁止热拷贝 WAL 原文件；
// 3) 灾备恢复在接流量前强制应用独立墓碑/撤权账本，确保已删用户与已撤会话绝不复活；
// 4) 禁止自动覆盖非空目标目录，校验或恢复失败时中止并清理半成品。

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync, backup as sqliteBackup } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { FILE_ID_RE } from "../src/store/files.mjs";
import {
  applyTenantStateToPlatformDb,
  ensureDataTables,
  readTombstoneLedger,
  recordDataAudit,
  runPlatformTx,
  tableExists,
} from "./data-store.mjs";
import { sanitizeExportDatabase } from "./export.mjs";
import { extractTarGzArchive, sha256File, writeTarGzArchive } from "./tar-gz.mjs";

export const BACKUP_FORMAT_NAME = "a2a-hub-dr-backup-v1";
export const BACKUP_FORMAT_VERSION = 1;
export const DEFAULT_RPO_HOURS = 24;
export const DEFAULT_RTO_HOURS = 4;

const ENC_MAGIC = Buffer.from("AHBKENC1", "ascii");
const DEFAULT_CHUNK_SIZE = 64 * 1024;
const ALLOWED_TENANT_CONTROLLED_FILES = new Set(["server.secret", "config.json", "app.env"]);

function sqlQuoteLiteral(str) {
  return `'${String(str).replace(/'/g, "''")}'`;
}

function removePathSafe(targetPath) {
  if (!targetPath) return;
  try {
    fs.rmSync(targetPath, { recursive: true, force: true });
  } catch {}
}

function assertDirEmptyOrMissing(dirPath, label = "目标目录") {
  const resolved = path.resolve(dirPath);
  if (fs.existsSync(resolved)) {
    const lst = fs.lstatSync(resolved);
    if (!lst.isDirectory() || lst.isSymbolicLink()) {
      const err = new Error(`${label}不是合法目录: ${resolved}`);
      err.code = "invalid_target_dir";
      throw err;
    }
    const entries = fs.readdirSync(resolved);
    if (entries.length > 0) {
      const err = new Error(`${label}非空，禁止自动覆盖: ${resolved}`);
      err.code = "target_not_empty";
      throw err;
    }
  }
  return resolved;
}

export function generateMasterKeyHex() {
  return crypto.randomBytes(32).toString("hex");
}

export function parseMasterKey(rawKey) {
  if (Buffer.isBuffer(rawKey)) {
    if (rawKey.byteLength === 32) return Buffer.from(rawKey);
    throw new Error(`主密钥 Buffer 长度必须为 32 字节，当前为 ${rawKey.byteLength}`);
  }
  if (typeof rawKey === "string") {
    const s = rawKey.trim();
    if (/^[a-f0-9]{64}$/i.test(s)) {
      return Buffer.from(s, "hex");
    }
    const b64 = Buffer.from(s, "base64");
    if (b64.byteLength === 32) return b64;
  }
  throw new Error("主密钥（KEK）必须是 32 字节 Buffer、64 位十六进制或 32 字节 Base64 字符串");
}

function resolveKek({ masterKey = null, keyProvider = null, keyId = "default" }) {
  if (typeof keyProvider === "function") {
    const resolved = keyProvider(keyId);
    return parseMasterKey(resolved);
  }
  if (masterKey !== null && masterKey !== undefined) {
    return parseMasterKey(masterKey);
  }
  const err = new Error("缺少分权保管的灾备主密钥（masterKey 或 keyProvider）");
  err.code = "backup_key_missing";
  throw err;
}

function deriveChunkNonce(baseNonce, chunkIndex) {
  const nonce = Buffer.from(baseNonce);
  const idx = BigInt(chunkIndex);
  for (let i = 0; i < 8; i++) {
    nonce[11 - i] ^= Number((idx >> BigInt(i * 8)) & 0xffn);
  }
  return nonce;
}

function wrapDek({ dek, kek, backupId, keyId }) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", kek, iv);
  cipher.setAAD(Buffer.from(`a2a-hub-dr-dek-v1:${backupId}:${keyId}`, "utf8"));
  const ct = Buffer.concat([cipher.update(dek), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    alg: "aes-256-gcm",
    key_id: String(keyId),
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ct: ct.toString("base64"),
  };
}

function unwrapDek({ wrappedDek, kek, backupId }) {
  if (!wrappedDek || wrappedDek.alg !== "aes-256-gcm" || !wrappedDek.iv || !wrappedDek.tag || !wrappedDek.ct) {
    const err = new Error("无效的 DEK 密钥封装结构");
    err.code = "backup_key_invalid";
    throw err;
  }
  try {
    const iv = Buffer.from(String(wrappedDek.iv), "base64");
    const tag = Buffer.from(String(wrappedDek.tag), "base64");
    const ct = Buffer.from(String(wrappedDek.ct), "base64");
    const decipher = crypto.createDecipheriv("aes-256-gcm", kek, iv);
    decipher.setAAD(Buffer.from(`a2a-hub-dr-dek-v1:${backupId}:${wrappedDek.key_id}`, "utf8"));
    decipher.setAuthTag(tag);
    const dek = Buffer.concat([decipher.update(ct), decipher.final()]);
    if (dek.byteLength !== 32) {
      throw new Error("解封后的 DEK 长度异常");
    }
    return dek;
  } catch {
    const err = new Error("灾备主密钥无法解封 DEK（密钥不匹配或清单已篡改）");
    err.code = "backup_decrypt_failed";
    throw err;
  }
}

function computeManifestMac(dek, manifestWithoutMac) {
  const macKey = crypto.createHash("sha256").update("a2a-hub-dr-manifest-mac-v1:").update(dek).digest();
  return crypto
    .createHmac("sha256", macKey)
    .update(JSON.stringify(manifestWithoutMac), "utf8")
    .digest("hex");
}

function writeExact(fd, buf) {
  let offset = 0;
  while (offset < buf.byteLength) {
    const written = fs.writeSync(fd, buf, offset, buf.byteLength - offset);
    if (written <= 0) throw new Error("加密文件写入中断");
    offset += written;
  }
}

function readExact(fd, length) {
  const out = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const n = fs.readSync(fd, out, offset, length - offset, null);
    if (n === 0) break;
    offset += n;
  }
  return offset === length ? out : out.subarray(0, offset);
}

// 分块流式 AES-256-GCM 加密文件（检测截断、乱序、篡改与跨文件替换）。
export function encryptFileEnvelope(srcPath, destPath, { dek, backupId, artifactName, chunkSize = DEFAULT_CHUNK_SIZE }) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${destPath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}`;
  const baseNonce = crypto.randomBytes(12);
  const plainHash = crypto.createHash("sha256");
  const encHash = crypto.createHash("sha256");
  let plainBytes = 0;
  let encBytes = 0;

  const inFd = fs.openSync(srcPath, "r");
  const outFd = fs.openSync(tmpPath, "w", 0o600);
  const readBuf = Buffer.allocUnsafe(chunkSize);

  const emitEnc = (buf) => {
    encHash.update(buf);
    encBytes += buf.byteLength;
    writeExact(outFd, buf);
  };

  try {
    const hdr = Buffer.alloc(24);
    ENC_MAGIC.copy(hdr, 0);
    hdr.writeUInt32BE(chunkSize, 8);
    baseNonce.copy(hdr, 12);
    emitEnc(hdr);

    const st = fs.fstatSync(inFd);
    const totalPlain = st.size;
    let chunkIndex = 0;

    if (totalPlain === 0) {
      const nonce = deriveChunkNonce(baseNonce, 0);
      const cipher = crypto.createCipheriv("aes-256-gcm", dek, nonce);
      cipher.setAAD(Buffer.from(`${backupId}|${artifactName}|0|1`, "utf8"));
      const ct = cipher.final();
      const tag = cipher.getAuthTag();
      const frameHdr = Buffer.alloc(5);
      frameHdr[0] = 1;
      frameHdr.writeUInt32BE(ct.byteLength, 1);
      emitEnc(frameHdr);
      if (ct.byteLength) emitEnc(ct);
      emitEnc(tag);
    } else {
      let remaining = totalPlain;
      while (remaining > 0) {
        const toRead = Math.min(chunkSize, remaining);
        let filled = 0;
        while (filled < toRead) {
          const n = fs.readSync(inFd, readBuf, filled, toRead - filled, null);
          if (n === 0) throw new Error(`源文件提前结束: ${srcPath}`);
          filled += n;
        }
        remaining -= filled;
        const isFinal = remaining === 0 ? 1 : 0;
        const plainSlice = readBuf.subarray(0, filled);
        plainHash.update(plainSlice);
        plainBytes += filled;

        const nonce = deriveChunkNonce(baseNonce, chunkIndex);
        const cipher = crypto.createCipheriv("aes-256-gcm", dek, nonce);
        cipher.setAAD(Buffer.from(`${backupId}|${artifactName}|${chunkIndex}|${isFinal}`, "utf8"));
        const ct = Buffer.concat([cipher.update(plainSlice), cipher.final()]);
        const tag = cipher.getAuthTag();

        const frameHdr = Buffer.alloc(5);
        frameHdr[0] = isFinal;
        frameHdr.writeUInt32BE(ct.byteLength, 1);
        emitEnc(frameHdr);
        if (ct.byteLength) emitEnc(ct);
        emitEnc(tag);
        chunkIndex += 1;
      }
    }

    fs.fsyncSync(outFd);
  } catch (err) {
    try { fs.closeSync(inFd); } catch {}
    try { fs.closeSync(outFd); } catch {}
    removePathSafe(tmpPath);
    throw err;
  }

  fs.closeSync(inFd);
  fs.closeSync(outFd);
  fs.renameSync(tmpPath, destPath);
  try {
    fs.chmodSync(destPath, 0o600);
  } catch {}

  return {
    plain_size_bytes: plainBytes,
    plain_sha256: plainHash.digest("hex"),
    enc_size_bytes: encBytes,
    enc_sha256: encHash.digest("hex"),
  };
}

// 分块流式解密与校验；destPath 为 null 时仅做完整性与认证校验，不落盘明文。
export function decryptFileEnvelope(srcEncPath, destPath, { dek, backupId, artifactName }) {
  const inFd = fs.openSync(srcEncPath, "r");
  let outFd = null;
  let tmpPath = "";
  const plainHash = crypto.createHash("sha256");
  const encHash = crypto.createHash("sha256");
  let plainBytes = 0;
  let encBytes = 0;

  if (destPath) {
    fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });
    tmpPath = `${destPath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}`;
    outFd = fs.openSync(tmpPath, "w", 0o600);
  }

  const readTracked = (len) => {
    const chunk = readExact(inFd, len);
    if (chunk.byteLength > 0) {
      encHash.update(chunk);
      encBytes += chunk.byteLength;
    }
    return chunk;
  };

  try {
    const hdr = readTracked(24);
    if (hdr.byteLength !== 24 || !hdr.subarray(0, 8).equals(ENC_MAGIC)) {
      const err = new Error(`无效的加密备份文件头: ${artifactName}`);
      err.code = "backup_corrupted";
      throw err;
    }
    const chunkSize = hdr.readUInt32BE(8);
    if (chunkSize < 1024 || chunkSize > 16 * 1024 * 1024) {
      const err = new Error(`加密块大小非法: ${chunkSize}`);
      err.code = "backup_corrupted";
      throw err;
    }
    const baseNonce = hdr.subarray(12, 24);
    let chunkIndex = 0;
    let sawFinal = false;

    while (true) {
      const frameHdr = readTracked(5);
      if (frameHdr.byteLength === 0) break;
      if (frameHdr.byteLength !== 5) {
        const err = new Error(`加密帧头被截断: ${artifactName}`);
        err.code = "backup_corrupted";
        throw err;
      }
      if (sawFinal) {
        const err = new Error(`加密文件尾部出现多余数据: ${artifactName}`);
        err.code = "backup_corrupted";
        throw err;
      }

      const flags = frameHdr[0];
      if (flags !== 0 && flags !== 1) {
        const err = new Error(`无效加密帧标记: ${flags}`);
        err.code = "backup_corrupted";
        throw err;
      }
      const isFinal = flags === 1 ? 1 : 0;
      const ctLen = frameHdr.readUInt32BE(1);
      if (ctLen > chunkSize) {
        const err = new Error(`密文帧超出块上限: ${ctLen}`);
        err.code = "backup_corrupted";
        throw err;
      }

      const ct = ctLen > 0 ? readTracked(ctLen) : Buffer.alloc(0);
      if (ct.byteLength !== ctLen) {
        const err = new Error(`密文帧被截断: ${artifactName}`);
        err.code = "backup_corrupted";
        throw err;
      }
      const tag = readTracked(16);
      if (tag.byteLength !== 16) {
        const err = new Error(`认证标签被截断: ${artifactName}`);
        err.code = "backup_corrupted";
        throw err;
      }

      const nonce = deriveChunkNonce(baseNonce, chunkIndex);
      const decipher = crypto.createDecipheriv("aes-256-gcm", dek, nonce);
      decipher.setAAD(Buffer.from(`${backupId}|${artifactName}|${chunkIndex}|${isFinal}`, "utf8"));
      decipher.setAuthTag(tag);
      let plain;
      try {
        plain = Buffer.concat([decipher.update(ct), decipher.final()]);
      } catch {
        const err = new Error(`密文认证失败（文件已篡改或密钥错误）: ${artifactName}`);
        err.code = "backup_decrypt_failed";
        throw err;
      }

      plainHash.update(plain);
      plainBytes += plain.byteLength;
      if (outFd !== null && plain.byteLength > 0) {
        writeExact(outFd, plain);
      }

      chunkIndex += 1;
      if (isFinal === 1) sawFinal = true;
    }

    if (!sawFinal) {
      const err = new Error(`加密文件缺少结束帧（可能被截断）: ${artifactName}`);
      err.code = "backup_corrupted";
      throw err;
    }

    if (outFd !== null) {
      fs.fsyncSync(outFd);
      fs.closeSync(outFd);
      outFd = null;
      fs.renameSync(tmpPath, destPath);
      try {
        fs.chmodSync(destPath, 0o600);
      } catch {}
    }
  } catch (err) {
    try { fs.closeSync(inFd); } catch {}
    if (outFd !== null) {
      try { fs.closeSync(outFd); } catch {}
    }
    if (tmpPath) removePathSafe(tmpPath);
    throw err;
  }

  fs.closeSync(inFd);
  return {
    plain_size_bytes: plainBytes,
    plain_sha256: plainHash.digest("hex"),
    enc_size_bytes: encBytes,
    enc_sha256: encHash.digest("hex"),
  };
}

async function snapshotSqliteFile(sourceDbPath, destSnapshotPath, { liveDb = null } = {}) {
  removePathSafe(destSnapshotPath);
  fs.mkdirSync(path.dirname(destSnapshotPath), { recursive: true, mode: 0o700 });
  if (liveDb) {
    try {
      liveDb.exec(`VACUUM INTO ${sqlQuoteLiteral(destSnapshotPath)}`);
    } catch {
      await sqliteBackup(liveDb, destSnapshotPath);
    }
    return;
  }
  const db = new DatabaseSync(sourceDbPath);
  try {
    try {
      db.exec(`VACUUM INTO ${sqlQuoteLiteral(destSnapshotPath)}`);
    } catch {
      await sqliteBackup(db, destSnapshotPath);
    }
  } finally {
    try {
      db.close();
    } catch {}
  }
}

async function packageTenantForDisasterBackup({ tenantId, tenantDir, pool = null, tenantRow = null, stagingDir, nowMs }) {
  const lst = fs.lstatSync(tenantDir);
  if (!lst.isDirectory() || lst.isSymbolicLink()) {
    throw new Error(`拒绝备份符号链接或非目录租户路径: ${tenantDir}`);
  }
  const dbSnapshotPath = path.join(stagingDir, `${tenantId}.hub.db`);
  const tarPath = path.join(stagingDir, `${tenantId}.tar.gz`);
  const pinnedBlobsDir = path.join(stagingDir, `${tenantId}-blobs`);

  let lease = null;
  const entries = [];
  let blobCount = 0;

  try {
    if (pool && typeof pool.acquire === "function" && tenantRow) {
      lease = await pool.acquire(tenantRow);
    }
    const liveDb = lease?.runtime?.store?.db || null;
    if (liveDb) {
      try {
        lease.runtime.store?.flushPresence?.();
      } catch {}
      await snapshotSqliteFile(path.join(tenantDir, "hub.db"), dbSnapshotPath, { liveDb });
    } else {
      const hubDbPath = path.join(tenantDir, "hub.db");
      if (!fs.existsSync(hubDbPath)) {
        return null;
      }
      await snapshotSqliteFile(hubDbPath, dbSnapshotPath);
    }

    // 固定在用有效附件，避免备份流式打包期间被后台清理
    const snapDb = new DatabaseSync(dbSnapshotPath, { readOnly: true });
    try {
      const validFiles = snapDb
        .prepare(`
          SELECT f.id, f.created_at
          FROM files f
          WHERE f.sha256 != 'pending'
            AND (
              f.expires_at > ?
              OR EXISTS (
                SELECT 1 FROM workflow_runs w
                JOIN tasks t ON t.run_id = w.id
                JOIN file_links fl ON fl.task_id = t.id
                WHERE w.status IN ('running', 'waiting_confirm', 'paused_error')
                  AND fl.file_id = f.id
              )
            )
          ORDER BY f.id ASC
        `)
        .all(nowMs);

      const srcBlobsDir = path.join(tenantDir, "files", "blobs");
      for (const f of validFiles) {
        const fid = String(f.id || "");
        if (!FILE_ID_RE.test(fid)) continue;
        const srcBlob = path.join(srcBlobsDir, fid.slice(0, 2), fid);
        if (!fs.existsSync(srcBlob)) continue;
        const blobLst = fs.lstatSync(srcBlob);
        if (!blobLst.isFile() || blobLst.isSymbolicLink()) continue;
        const destBlob = path.join(pinnedBlobsDir, fid.slice(0, 2), fid);
        fs.mkdirSync(path.dirname(destBlob), { recursive: true, mode: 0o700 });
        try {
          fs.linkSync(srcBlob, destBlob);
        } catch {
          fs.copyFileSync(srcBlob, destBlob);
        }
        entries.push({
          name: path.posix.join("files", "blobs", fid.slice(0, 2), fid),
          filePath: destBlob,
          mtimeMs: Number(f.created_at) || nowMs,
        });
        blobCount += 1;
      }
    } finally {
      try {
        snapDb.close();
      } catch {}
    }

    // 受控配置文件（含每户独立 server.secret）仅打包常规文件，拒绝符号链接，之后整体走 AES-256-GCM 加密
    for (const fileName of ALLOWED_TENANT_CONTROLLED_FILES) {
      const p = path.join(tenantDir, fileName);
      if (!fs.existsSync(p)) continue;
      const flst = fs.lstatSync(p);
      if (!flst.isFile() || flst.isSymbolicLink()) continue;
      const stagedCopy = path.join(stagingDir, `${tenantId}.${fileName}`);
      fs.copyFileSync(p, stagedCopy);
      entries.push({
        name: fileName,
        filePath: stagedCopy,
        mtimeMs: flst.mtimeMs,
      });
    }
  } finally {
    if (lease && typeof lease.release === "function") {
      await lease.release();
    }
  }

  entries.unshift({
    name: "hub.db",
    filePath: dbSnapshotPath,
    mtimeMs: nowMs,
  });

  const packed = await writeTarGzArchive(tarPath, entries);
  return {
    tarPath: packed.path,
    tarSha256: packed.sha256,
    tarSize: packed.size_bytes,
    blobCount,
  };
}

// 创建独立加密的整机灾备（平台库 + 所有活跃/暂停租户一致性快照、有效附件与独立密钥），主密钥不落盘。
export async function createDisasterBackup({
  platformDbPath,
  platformDb = null,
  tenantsDir,
  outputDir,
  masterKey = null,
  keyProvider = null,
  keyId = "primary-kek-v1",
  pool = null,
  tombstoneLedgerPath = null,
  now = () => Date.now(),
} = {}) {
  const resolvedOut = assertDirEmptyOrMissing(outputDir, "灾备输出目录");
  const kek = resolveKek({ masterKey, keyProvider, keyId });
  const nowMs = Math.trunc(Number(now()) || Date.now());
  const backupId = `bkp_${new Date(nowMs).toISOString().replace(/[-:T.Z]/g, "").slice(0, 14)}_${crypto.randomBytes(6).toString("hex")}`;
  const dek = crypto.randomBytes(32);

  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), `ah-dr-backup-${backupId}-`));
  const createdOutDir = !fs.existsSync(resolvedOut);

  try {
    fs.mkdirSync(resolvedOut, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(resolvedOut, "tenants"), { recursive: true, mode: 0o700 });

    // 1. 平台库一致性快照
    const platformSnapPath = path.join(stagingDir, "platform.db");
    await snapshotSqliteFile(platformDbPath, platformSnapPath, { liveDb: platformDb });

    // 2. 收集已删除租户（平台库 + 独立墓碑账本并集），禁止把已删租户继续打入新备份
    const deletedSet = new Set();
    const tenantRowsById = new Map();
    const snapPlatformDb = new DatabaseSync(platformSnapPath, { readOnly: true });
    try {
      if (tableExists(snapPlatformDb, "deletion_tombstones")) {
        for (const r of snapPlatformDb.prepare("SELECT tenant_id FROM deletion_tombstones").all()) {
          deletedSet.add(String(r.tenant_id));
        }
      }
      if (tableExists(snapPlatformDb, "tenants")) {
        for (const r of snapPlatformDb.prepare("SELECT * FROM tenants").all()) {
          const id = String(r.id);
          tenantRowsById.set(id, r);
          if (r.state === "deleting" || r.state === "deleted") {
            deletedSet.add(id);
          }
        }
      }
    } finally {
      try {
        snapPlatformDb.close();
      } catch {}
    }

    if (tombstoneLedgerPath) {
      const ledgerRecords = readTombstoneLedger(tombstoneLedgerPath, { required: false });
      for (const rec of ledgerRecords) {
        if (rec.type === "tenant_deleted") deletedSet.add(String(rec.tenant_id));
      }
    }

    // 3. 加密平台库快照并立即清除明文暂存
    const platformEncRel = "platform.db.enc";
    const platformEncInfo = encryptFileEnvelope(platformSnapPath, path.join(resolvedOut, platformEncRel), {
      dek,
      backupId,
      artifactName: platformEncRel,
    });
    removePathSafe(platformSnapPath);

    // 4. 逐户生成一致性快照 + 有效附件 tar.gz，并流式 AES-256-GCM 加密
    const tenantManifests = [];
    const tenantInventories = [];
    const skippedDeletedTenants = [];
    const resolvedTenantsDir = path.resolve(tenantsDir);

    if (fs.existsSync(resolvedTenantsDir)) {
      const dirEntries = fs.readdirSync(resolvedTenantsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of dirEntries) {
        if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
        const tenantId = ent.name;
        if (deletedSet.has(tenantId)) {
          skippedDeletedTenants.push(tenantId);
          continue;
        }
        const tDir = path.join(resolvedTenantsDir, tenantId);
        const tenantStaging = path.join(stagingDir, `t-${tenantId}`);
        fs.mkdirSync(tenantStaging, { recursive: true, mode: 0o700 });
        try {
          const packed = await packageTenantForDisasterBackup({
            tenantId,
            tenantDir: tDir,
            pool,
            tenantRow: tenantRowsById.get(tenantId) || null,
            stagingDir: tenantStaging,
            nowMs,
          });
          if (!packed) continue;
          const encRel = path.posix.join("tenants", `${tenantId}.tar.gz.enc`);
          const encInfo = encryptFileEnvelope(packed.tarPath, path.join(resolvedOut, encRel), {
            dek,
            backupId,
            artifactName: encRel,
          });
          tenantManifests.push({
            tenant_id: tenantId,
            enc_path: encRel,
            enc_size_bytes: encInfo.enc_size_bytes,
            enc_sha256: encInfo.enc_sha256,
          });
          tenantInventories.push({
            tenant_id: tenantId,
            slug: String(tenantRowsById.get(tenantId)?.slug || ""),
            state: String(tenantRowsById.get(tenantId)?.state || "active"),
            blob_count: packed.blobCount,
            plain_size_bytes: encInfo.plain_size_bytes,
            plain_sha256: encInfo.plain_sha256,
            enc_path: encRel,
          });
        } finally {
          removePathSafe(tenantStaging);
        }
      }
    }

    // 5. 加密内层清单元数据（保护租户 slug 与内部校验摘要不以明文暴露在备份目录外层）
    const inventoryObj = {
      backup_id: backupId,
      created_at: nowMs,
      created_at_iso: new Date(nowMs).toISOString(),
      platform_db: {
        plain_size_bytes: platformEncInfo.plain_size_bytes,
        plain_sha256: platformEncInfo.plain_sha256,
      },
      tenants: tenantInventories,
      skipped_deleted_tenants: skippedDeletedTenants,
    };
    const invPlainPath = path.join(stagingDir, "inventory.json");
    fs.writeFileSync(invPlainPath, `${JSON.stringify(inventoryObj, null, 2)}\n`, { mode: 0o600 });
    const invEncRel = "inventory.json.enc";
    const invEncInfo = encryptFileEnvelope(invPlainPath, path.join(resolvedOut, invEncRel), {
      dek,
      backupId,
      artifactName: invEncRel,
    });
    removePathSafe(invPlainPath);

    // 6. 写入外层防篡改清单（仅含封装后的 wrapped_dek 与密文校验信息，绝不写入明文 KEK/DEK）
    const wrappedDek = wrapDek({ dek, kek, backupId, keyId });
    const manifestBody = {
      format: BACKUP_FORMAT_NAME,
      format_version: BACKUP_FORMAT_VERSION,
      backup_id: backupId,
      created_at: nowMs,
      created_at_iso: new Date(nowMs).toISOString(),
      rpo_target_hours: DEFAULT_RPO_HOURS,
      rto_target_hours: DEFAULT_RTO_HOURS,
      key_id: String(keyId),
      wrapped_dek: wrappedDek,
      artifacts: {
        inventory: {
          enc_path: invEncRel,
          enc_size_bytes: invEncInfo.enc_size_bytes,
          enc_sha256: invEncInfo.enc_sha256,
        },
        platform_db: {
          enc_path: platformEncRel,
          enc_size_bytes: platformEncInfo.enc_size_bytes,
          enc_sha256: platformEncInfo.enc_sha256,
        },
        tenants: tenantManifests,
      },
    };
    const manifest = {
      ...manifestBody,
      manifest_mac: computeManifestMac(dek, manifestBody),
    };
    const manifestPath = path.join(resolvedOut, "backup-manifest.json");
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });

    return {
      ok: true,
      backup_id: backupId,
      backup_dir: resolvedOut,
      key_id: String(keyId),
      created_at: nowMs,
      tenant_count: tenantManifests.length,
      skipped_deleted_tenants: skippedDeletedTenants,
      manifest,
    };
  } catch (err) {
    if (createdOutDir) removePathSafe(resolvedOut);
    throw err;
  } finally {
    dek.fill(0);
    removePathSafe(stagingDir);
  }
}

function loadAndVerifyBackupManifest(backupDir, { masterKey = null, keyProvider = null } = {}) {
  const resolvedBackup = path.resolve(backupDir);
  const manifestPath = path.join(resolvedBackup, "backup-manifest.json");
  if (!fs.existsSync(manifestPath)) {
    const err = new Error(`缺少备份清单文件: ${manifestPath}`);
    err.code = "backup_manifest_missing";
    throw err;
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (manifest.format !== BACKUP_FORMAT_NAME || Number(manifest.format_version) !== BACKUP_FORMAT_VERSION) {
    const err = new Error(`不支持的灾备格式: ${manifest.format} v${manifest.format_version}`);
    err.code = "backup_unsupported_version";
    throw err;
  }
  const kek = resolveKek({ masterKey, keyProvider, keyId: manifest.key_id });
  const dek = unwrapDek({
    wrappedDek: manifest.wrapped_dek,
    kek,
    backupId: manifest.backup_id,
  });

  const { manifest_mac: givenMac, ...body } = manifest;
  const expectedMac = computeManifestMac(dek, body);
  const a = Buffer.from(String(givenMac || ""), "utf8");
  const b = Buffer.from(expectedMac, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    dek.fill(0);
    const err = new Error("备份清单 MAC 校验失败（清单已被篡改）");
    err.code = "backup_manifest_tampered";
    throw err;
  }
  return { resolvedBackup, manifest, dek };
}

function readEncryptedInventory({ resolvedBackup, manifest, dek }) {
  const invMeta = manifest.artifacts?.inventory;
  if (!invMeta?.enc_path) {
    const err = new Error("备份清单缺少 inventory 描述");
    err.code = "backup_corrupted";
    throw err;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-dr-inv-"));
  const invPlain = path.join(tmpDir, "inventory.json");
  try {
    const res = decryptFileEnvelope(path.join(resolvedBackup, invMeta.enc_path), invPlain, {
      dek,
      backupId: manifest.backup_id,
      artifactName: invMeta.enc_path,
    });
    if (res.enc_sha256 !== invMeta.enc_sha256 || res.enc_size_bytes !== invMeta.enc_size_bytes) {
      const err = new Error("inventory 密文摘要与清单不符");
      err.code = "backup_checksum_mismatch";
      throw err;
    }
    return JSON.parse(fs.readFileSync(invPlain, "utf8"));
  } finally {
    removePathSafe(tmpDir);
  }
}

// 校验加密灾备完整性与密钥可用性（流式验证所有分块 AEAD 标签与哈希，不把数据库明文留在磁盘）。
export function verifyDisasterBackup({ backupDir, masterKey = null, keyProvider = null } = {}) {
  const { resolvedBackup, manifest, dek } = loadAndVerifyBackupManifest(backupDir, { masterKey, keyProvider });
  try {
    const inventory = readEncryptedInventory({ resolvedBackup, manifest, dek });

    const platMeta = manifest.artifacts.platform_db;
    const platCheck = decryptFileEnvelope(path.join(resolvedBackup, platMeta.enc_path), null, {
      dek,
      backupId: manifest.backup_id,
      artifactName: platMeta.enc_path,
    });
    if (
      platCheck.enc_sha256 !== platMeta.enc_sha256 ||
      platCheck.plain_sha256 !== inventory.platform_db.plain_sha256
    ) {
      const err = new Error("平台库备份哈希校验失败");
      err.code = "backup_checksum_mismatch";
      throw err;
    }

    const invById = new Map((inventory.tenants || []).map((t) => [t.tenant_id, t]));
    const verifiedTenants = [];
    for (const tm of manifest.artifacts.tenants || []) {
      const tInv = invById.get(tm.tenant_id);
      if (!tInv) {
        const err = new Error(`内层清单缺少租户记录: ${tm.tenant_id}`);
        err.code = "backup_corrupted";
        throw err;
      }
      const res = decryptFileEnvelope(path.join(resolvedBackup, tm.enc_path), null, {
        dek,
        backupId: manifest.backup_id,
        artifactName: tm.enc_path,
      });
      if (res.enc_sha256 !== tm.enc_sha256 || res.plain_sha256 !== tInv.plain_sha256) {
        const err = new Error(`租户备份哈希校验失败: ${tm.tenant_id}`);
        err.code = "backup_checksum_mismatch";
        throw err;
      }
      verifiedTenants.push({
        tenant_id: tm.tenant_id,
        plain_size_bytes: res.plain_size_bytes,
        enc_size_bytes: res.enc_size_bytes,
      });
    }

    return {
      ok: true,
      backup_id: manifest.backup_id,
      key_id: manifest.key_id,
      created_at: manifest.created_at,
      verified_tenants: verifiedTenants.length,
      tenants: verifiedTenants,
    };
  } finally {
    dek.fill(0);
  }
}

function mergeTombstoneRecords(ledgerRecords) {
  const deletedTenants = new Map(); // tenant_id -> merged deletion record
  const sessionRevocations = new Map(); // tenant_id -> { min_session_epoch, revoked_before, revoke_oauth }

  for (const rec of ledgerRecords) {
    const tid = String(rec.tenant_id || "");
    if (!tid) continue;
    if (rec.type === "tenant_deleted") {
      const prev = deletedTenants.get(tid);
      deletedTenants.set(tid, {
        tenant_id: tid,
        slug: String(rec.slug || prev?.slug || ""),
        owner_user_id: String(rec.owner_user_id || prev?.owner_user_id || ""),
        session_epoch: Math.max(Number(rec.session_epoch || 1), Number(prev?.session_epoch || 1)),
        deleted_at: prev?.deleted_at ? Math.min(prev.deleted_at, Number(rec.deleted_at || rec.recorded_at || Date.now())) : Number(rec.deleted_at || rec.recorded_at || Date.now()),
        revoked_before: Math.max(Number(rec.revoked_before || 0), Number(prev?.revoked_before || 0)),
        reason: String(rec.reason || prev?.reason || "user_requested"),
      });
    } else if (rec.type === "session_revoked" || rec.type === "tenant_revoked") {
      const prev = sessionRevocations.get(tid);
      sessionRevocations.set(tid, {
        tenant_id: tid,
        min_session_epoch: Math.max(Number(rec.session_epoch || 1), Number(prev?.min_session_epoch || 1)),
        revoked_before: Math.max(Number(rec.revoked_before || rec.recorded_at || 0), Number(prev?.revoked_before || 0)),
        revoke_oauth: Boolean(rec.revoke_oauth || prev?.revoke_oauth),
      });
    }
  }
  return { deletedTenants, sessionRevocations };
}

function applyOAuthRevocationToTenantDb(hubDbPath, revokedBeforeMs, nowMs) {
  if (!fs.existsSync(hubDbPath)) return 0;
  const db = new DatabaseSync(hubDbPath);
  try {
    if (!tableExists(db, "oauth_grants")) return 0;
    const res = db
      .prepare(`
        UPDATE oauth_grants
        SET revoked_at = COALESCE(revoked_at, ?),
            updated_at = ?
        WHERE revoked_at IS NULL AND created_at <= ?
      `)
      .run(nowMs, nowMs, revokedBeforeMs);
    return Number(res.changes || 0);
  } finally {
    try {
      db.close();
    } catch {}
  }
}

// 整机灾备恢复：先解密校验，再在开放流量前强制应用独立墓碑与撤权账本，确保已删用户绝不复活。
export async function restoreDisasterBackup({
  backupDir,
  targetDir,
  masterKey = null,
  keyProvider = null,
  tombstoneLedgerPath = null,
  allowEmptyLedger = false,
  now = () => Date.now(),
} = {}) {
  const resolvedTarget = assertDirEmptyOrMissing(targetDir, "恢复目标目录");
  if (!tombstoneLedgerPath && !allowEmptyLedger) {
    const err = new Error("整机恢复必须提供独立删除与撤权账本（tombstoneLedgerPath），除非在无删除记录演练中显式设置 allowEmptyLedger: true");
    err.code = "tombstone_ledger_required";
    throw err;
  }

  const ledgerRecords = tombstoneLedgerPath
    ? readTombstoneLedger(tombstoneLedgerPath, { required: !allowEmptyLedger })
    : [];
  const { deletedTenants, sessionRevocations } = mergeTombstoneRecords(ledgerRecords);

  const { resolvedBackup, manifest, dek } = loadAndVerifyBackupManifest(backupDir, { masterKey, keyProvider });
  const createdTarget = !fs.existsSync(resolvedTarget);
  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-dr-restore-"));
  const nowMs = Math.trunc(Number(now()) || Date.now());

  try {
    const inventory = readEncryptedInventory({ resolvedBackup, manifest, dek });
    fs.mkdirSync(resolvedTarget, { recursive: true, mode: 0o700 });
    const targetTenantsDir = path.join(resolvedTarget, "tenants");
    fs.mkdirSync(targetTenantsDir, { recursive: true, mode: 0o700 });

    // 1. 解密恢复平台库并校验哈希与 SQLite 完整性
    const platMeta = manifest.artifacts.platform_db;
    const restoredPlatformDbPath = path.join(resolvedTarget, "platform.db");
    const platDec = decryptFileEnvelope(path.join(resolvedBackup, platMeta.enc_path), restoredPlatformDbPath, {
      dek,
      backupId: manifest.backup_id,
      artifactName: platMeta.enc_path,
    });
    if (platDec.enc_sha256 !== platMeta.enc_sha256 || platDec.plain_sha256 !== inventory.platform_db.plain_sha256) {
      const err = new Error("平台库解密后校验不匹配");
      err.code = "backup_checksum_mismatch";
      throw err;
    }

    const platformDb = new DatabaseSync(restoredPlatformDbPath);
    const suppressedDeletedTenants = [];
    const restoredTenants = [];
    const appliedRevocations = [];

    try {
      const platCheck = platformDb.prepare("PRAGMA integrity_check").get();
      if (String(platCheck?.integrity_check || "").toLowerCase() !== "ok") {
        throw new Error(`恢复后的平台库完整性校验失败: ${JSON.stringify(platCheck)}`);
      }
      ensureDataTables(platformDb);

      // 合并平台库自身已有墓碑与独立账本（并集优先，绝不丢失任何删除记录）
      for (const row of platformDb.prepare("SELECT * FROM deletion_tombstones").all()) {
        const tid = String(row.tenant_id);
        if (!deletedTenants.has(tid)) {
          deletedTenants.set(tid, {
            tenant_id: tid,
            slug: String(row.slug || ""),
            owner_user_id: String(row.owner_user_id || ""),
            session_epoch: Number(row.session_epoch || 1),
            deleted_at: Number(row.deleted_at || nowMs),
            revoked_before: Number(row.revoked_before || nowMs),
            reason: String(row.reason || "user_requested"),
          });
        }
      }

      // 2. 逐户解密恢复：命中删除墓碑的租户直接跳过，绝不还原其数据目录
      const invById = new Map((inventory.tenants || []).map((t) => [t.tenant_id, t]));
      for (const tm of manifest.artifacts.tenants || []) {
        const tid = String(tm.tenant_id);
        if (deletedTenants.has(tid)) {
          suppressedDeletedTenants.push(tid);
          continue;
        }
        const tInv = invById.get(tid);
        if (!tInv) {
          throw new Error(`内层清单缺少租户信息: ${tid}`);
        }
        const tmpTar = path.join(stagingDir, `${tid}.tar.gz`);
        const decRes = decryptFileEnvelope(path.join(resolvedBackup, tm.enc_path), tmpTar, {
          dek,
          backupId: manifest.backup_id,
          artifactName: tm.enc_path,
        });
        if (decRes.enc_sha256 !== tm.enc_sha256 || decRes.plain_sha256 !== tInv.plain_sha256) {
          throw new Error(`租户归档校验失败: ${tid}`);
        }
        const tenantTargetDir = path.join(targetTenantsDir, tid);
        await extractTarGzArchive(tmpTar, tenantTargetDir);
        removePathSafe(tmpTar);

        // 校验恢复出的单户 hub.db 完整性
        const hubDbPath = path.join(tenantTargetDir, "hub.db");
        const tdb = new DatabaseSync(hubDbPath, { readOnly: true });
        try {
          const chk = tdb.prepare("PRAGMA integrity_check").get();
          if (String(chk?.integrity_check || "").toLowerCase() !== "ok") {
            throw new Error(`租户库 ${tid} 完整性校验失败: ${JSON.stringify(chk)}`);
          }
        } finally {
          try { tdb.close(); } catch {}
        }

        // 若该存活租户有独立撤权记录且要求撤销 OAuth，同步撤销其 hub.db 中的历史授权
        const rev = sessionRevocations.get(tid);
        let revokedGrants = 0;
        if (rev?.revoke_oauth) {
          revokedGrants = applyOAuthRevocationToTenantDb(hubDbPath, rev.revoked_before, nowMs);
        }
        restoredTenants.push({ tenant_id: tid, slug: tInv.slug, revoked_oauth_grants: revokedGrants });
      }

      // 3. 在放通流量前，将全部删除墓碑与会话撤权原子落入恢复后的平台库
      runPlatformTx(platformDb, () => {
        for (const [tid, tomb] of deletedTenants.entries()) {
          // 双保险：确保磁盘上绝无该已删租户目录
          removePathSafe(path.join(targetTenantsDir, tid));

          const nextEpoch = Math.max(1, Number(tomb.session_epoch || 1)) + 1;
          applyTenantStateToPlatformDb(platformDb, {
            tenantId: tid,
            slug: tomb.slug,
            state: "deleted",
            sessionEpoch: nextEpoch,
            clearOwner: true,
            now: nowMs,
          });
          platformDb
            .prepare(`
              INSERT INTO deletion_tombstones (tenant_id, slug, owner_user_id, session_epoch, reason, deleted_at, revoked_before)
              VALUES (?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(tenant_id) DO UPDATE SET
                session_epoch = MAX(deletion_tombstones.session_epoch, excluded.session_epoch),
                deleted_at = MIN(deletion_tombstones.deleted_at, excluded.deleted_at),
                revoked_before = MAX(deletion_tombstones.revoked_before, excluded.revoked_before)
            `)
            .run(tid, tomb.slug || `deleted-${tid}`, "", nextEpoch, tomb.reason, tomb.deleted_at, tomb.revoked_before);

          platformDb
            .prepare(`
              UPDATE export_jobs
              SET status = 'canceled', artifact_path = NULL, staging_dir = NULL, updated_at = ?
              WHERE tenant_id = ? AND status IN ('queued', 'running', 'ready', 'downloading')
            `)
            .run(nowMs, tid);

          recordDataAudit(platformDb, {
            tenantId: tid,
            actorId: "dr-restore",
            action: "dr_tombstone_applied",
            outcome: "suppressed",
            detail: `backup_id=${manifest.backup_id}; slug=${tomb.slug}`,
            now: nowMs,
          });
        }

        for (const [tid, rev] of sessionRevocations.entries()) {
          if (deletedTenants.has(tid)) continue;
          applyTenantStateToPlatformDb(platformDb, {
            tenantId: tid,
            state: "active",
            sessionEpoch: rev.min_session_epoch,
            clearOwner: false,
            now: nowMs,
          });
          if (tableExists(platformDb, "tenant_sessions")) {
            platformDb
              .prepare(
                "UPDATE tenant_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE tenant_id = ? AND revoked_at IS NULL AND created_at <= ?"
              )
              .run(nowMs, tid, rev.revoked_before);
          }
          recordDataAudit(platformDb, {
            tenantId: tid,
            actorId: "dr-restore",
            action: "dr_revocation_applied",
            outcome: "ok",
            detail: `backup_id=${manifest.backup_id}; min_session_epoch=${rev.min_session_epoch}`,
            now: nowMs,
          });
          appliedRevocations.push({ tenant_id: tid, min_session_epoch: rev.min_session_epoch });
        }
      });
    } finally {
      try {
        platformDb.close();
      } catch {}
    }

    return {
      ok: true,
      backup_id: manifest.backup_id,
      target_dir: resolvedTarget,
      platform_db_path: restoredPlatformDbPath,
      tenants_dir: targetTenantsDir,
      restored_tenants: restoredTenants,
      suppressed_deleted_tenants: [...new Set([...suppressedDeletedTenants, ...deletedTenants.keys()])],
      applied_revocations: appliedRevocations,
    };
  } catch (err) {
    if (createdTarget) removePathSafe(resolvedTarget);
    throw err;
  } finally {
    dek.fill(0);
    removePathSafe(stagingDir);
  }
}

// 单户灾备恢复：拒绝恢复已删租户，禁止自动覆盖非空目录；可选执行自托管脱敏清理。
export async function restoreSingleTenantFromBackup({
  backupDir,
  tenantId,
  targetConfigDir,
  masterKey = null,
  keyProvider = null,
  tombstoneLedgerPath = null,
  allowEmptyLedger = false,
  sanitizeForSelfHost = false,
  now = () => Date.now(),
} = {}) {
  const tid = String(tenantId || "").trim();
  if (!tid) throw new Error("缺少 tenantId");
  const resolvedTarget = assertDirEmptyOrMissing(targetConfigDir, "单户恢复目录");
  if (!tombstoneLedgerPath && !allowEmptyLedger) {
    const err = new Error("单户恢复必须核对独立删除与撤权账本（tombstoneLedgerPath）");
    err.code = "tombstone_ledger_required";
    throw err;
  }

  const ledgerRecords = tombstoneLedgerPath
    ? readTombstoneLedger(tombstoneLedgerPath, { required: !allowEmptyLedger })
    : [];
  const { deletedTenants, sessionRevocations } = mergeTombstoneRecords(ledgerRecords);
  if (deletedTenants.has(tid)) {
    const err = new Error(`租户 ${tid} 已在独立删除墓碑账本中登记，严禁复活恢复`);
    err.code = "tenant_deleted_in_tombstone";
    throw err;
  }

  const { resolvedBackup, manifest, dek } = loadAndVerifyBackupManifest(backupDir, { masterKey, keyProvider });
  const createdTarget = !fs.existsSync(resolvedTarget);
  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-dr-single-"));
  const nowMs = Math.trunc(Number(now()) || Date.now());

  try {
    const inventory = readEncryptedInventory({ resolvedBackup, manifest, dek });
    const tm = (manifest.artifacts.tenants || []).find((t) => t.tenant_id === tid);
    const tInv = (inventory.tenants || []).find((t) => t.tenant_id === tid);
    if (!tm || !tInv) {
      const err = new Error(`灾备中未找到租户 ${tid}`);
      err.code = "tenant_not_in_backup";
      throw err;
    }

    const tmpTar = path.join(stagingDir, `${tid}.tar.gz`);
    const decRes = decryptFileEnvelope(path.join(resolvedBackup, tm.enc_path), tmpTar, {
      dek,
      backupId: manifest.backup_id,
      artifactName: tm.enc_path,
    });
    if (decRes.enc_sha256 !== tm.enc_sha256 || decRes.plain_sha256 !== tInv.plain_sha256) {
      const err = new Error(`租户 ${tid} 灾备校验不匹配`);
      err.code = "backup_checksum_mismatch";
      throw err;
    }

    await extractTarGzArchive(tmpTar, resolvedTarget);
    removePathSafe(tmpTar);

    const hubDbPath = path.join(resolvedTarget, "hub.db");
    let sanitizationStats = null;
    if (sanitizeForSelfHost) {
      // 转为独立自托管目录时删除云端 server.secret/app.env/config.json 并执行与用户迁出一致的凭据清理
      for (const secretFile of ALLOWED_TENANT_CONTROLLED_FILES) {
        removePathSafe(path.join(resolvedTarget, secretFile));
      }
      const validBlobIds = new Set();
      const blobsDir = path.join(resolvedTarget, "files", "blobs");
      if (fs.existsSync(blobsDir)) {
        for (const sub of fs.readdirSync(blobsDir)) {
          const subPath = path.join(blobsDir, sub);
          if (!fs.statSync(subPath).isDirectory()) continue;
          for (const fname of fs.readdirSync(subPath)) {
            if (FILE_ID_RE.test(fname)) validBlobIds.add(fname);
          }
        }
      }
      const cleanPath = path.join(stagingDir, "hub.clean.db");
      sanitizationStats = sanitizeExportDatabase(hubDbPath, cleanPath, { cutoffAt: nowMs, validBlobIds });
      fs.renameSync(cleanPath, hubDbPath);
    } else if (sessionRevocations.get(tid)?.revoke_oauth) {
      applyOAuthRevocationToTenantDb(hubDbPath, sessionRevocations.get(tid).revoked_before, nowMs);
    }

    const chkDb = new DatabaseSync(hubDbPath, { readOnly: true });
    try {
      const chk = chkDb.prepare("PRAGMA integrity_check").get();
      if (String(chk?.integrity_check || "").toLowerCase() !== "ok") {
        throw new Error(`单户恢复库完整性校验失败: ${JSON.stringify(chk)}`);
      }
    } finally {
      try { chkDb.close(); } catch {}
    }

    return {
      ok: true,
      backup_id: manifest.backup_id,
      tenant_id: tid,
      target_config_dir: resolvedTarget,
      sanitized_for_self_host: Boolean(sanitizeForSelfHost),
      ...(sanitizationStats ? { sanitization: sanitizationStats } : {}),
    };
  } catch (err) {
    if (createdTarget) removePathSafe(resolvedTarget);
    throw err;
  } finally {
    dek.fill(0);
    removePathSafe(stagingDir);
  }
}

// ---- 独立运维 CLI 入口（供 RESTORE.md 手册直接调用，无外部依赖）----

function parseCliArgs(argv) {
  const cmd = argv[0] || "";
  const flags = {};
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const eq = token.indexOf("=");
    if (eq > 0) {
      flags[token.slice(2, eq)] = token.slice(eq + 1);
    } else {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[token.slice(2)] = next;
        i += 1;
      } else {
        flags[token.slice(2)] = true;
      }
    }
  }
  return { cmd, flags };
}

function readKeyFromFlags(flags) {
  if (flags["key-file"]) {
    return fs.readFileSync(path.resolve(String(flags["key-file"])), "utf8").trim();
  }
  if (process.env.AH_BACKUP_KEK) {
    return String(process.env.AH_BACKUP_KEK).trim();
  }
  throw new Error("请通过 --key-file <独立密钥文件> 或环境变量 AH_BACKUP_KEK 提供 32 字节主密钥");
}

async function runCli(argv) {
  const { cmd, flags } = parseCliArgs(argv);
  if (cmd === "generate-key") {
    console.log(generateMasterKeyHex());
    return;
  }
  if (cmd === "backup") {
    const res = await createDisasterBackup({
      platformDbPath: String(flags["platform-db"] || ""),
      tenantsDir: String(flags["tenants-dir"] || ""),
      outputDir: String(flags.out || ""),
      masterKey: readKeyFromFlags(flags),
      keyId: String(flags["key-id"] || "primary-kek-v1"),
      tombstoneLedgerPath: flags["tombstone-ledger"] ? String(flags["tombstone-ledger"]) : null,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (cmd === "verify") {
    const res = verifyDisasterBackup({
      backupDir: String(flags["backup-dir"] || ""),
      masterKey: readKeyFromFlags(flags),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (cmd === "restore") {
    const res = await restoreDisasterBackup({
      backupDir: String(flags["backup-dir"] || ""),
      targetDir: String(flags["target-dir"] || ""),
      masterKey: readKeyFromFlags(flags),
      tombstoneLedgerPath: flags["tombstone-ledger"] ? String(flags["tombstone-ledger"]) : null,
      allowEmptyLedger: Boolean(flags["allow-empty-ledger"]),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (cmd === "restore-tenant") {
    const res = await restoreSingleTenantFromBackup({
      backupDir: String(flags["backup-dir"] || ""),
      tenantId: String(flags["tenant-id"] || ""),
      targetConfigDir: String(flags["target-dir"] || ""),
      masterKey: readKeyFromFlags(flags),
      tombstoneLedgerPath: flags["tombstone-ledger"] ? String(flags["tombstone-ledger"]) : null,
      allowEmptyLedger: Boolean(flags["allow-empty-ledger"]),
      sanitizeForSelfHost: Boolean(flags.sanitize),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  console.error(
    "用法: node cloud/backup.mjs <generate-key|backup|verify|restore|restore-tenant> [options]"
  );
  process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(`[backup] 失败 (${err?.code || "error"}): ${err?.message || err}`);
    process.exitCode = 1;
  });
}
