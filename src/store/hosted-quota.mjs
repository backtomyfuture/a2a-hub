// 托管模式附件存储硬限、并发空间预留、主机磁盘底线与软限准入协调器。
// 零外部依赖，可由单户 FileStore 自动内建，也可由多租户宿主共享一个实例以统一核算全站额度与磁盘底线。

import fs from "node:fs";
import { makeHttpError } from "../core/errors.mjs";

export const HOSTED_DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MiB
export const HOSTED_DEFAULT_TENANT_QUOTA_BYTES = 100 * 1024 * 1024; // 100 MiB
export const HOSTED_DEFAULT_FILE_TTL_MS = 3 * 24 * 3600 * 1000; // 3 days
export const HOSTED_DEFAULT_MIN_DISK_FREE_BYTES = Math.trunc(1.5 * 1024 * 1024 * 1024); // 1.5 GiB
export const HOSTED_DEFAULT_SOFT_LIMIT_RATIO = 0.85;
export const HOSTED_DEFAULT_SOFT_DISK_MARGIN_BYTES = 512 * 1024 * 1024; // 512 MiB

export const HOSTED_SOFT_PRESERVED_OPERATIONS = new Set([
  "heartbeat",
  "cancel",
  "receipt",
  "recovery",
]);

export const HOSTED_SOFT_GATED_OPERATIONS = new Set([
  "large_task",
  "new_large_task",
  "export",
]);

function positiveIntOr(val, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.trunc(n);
}

function nonNegativeIntOr(val, fallback) {
  if (val === undefined || val === null || val === "") return fallback;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.trunc(n);
}

export function readDiskFreeBytes(targetPath) {
  const stat = fs.statfsSync(targetPath);
  const blockSize = Number(stat.bsize || stat.frsize || 4096);
  const availBlocks = Number(stat.bavail);
  if (!Number.isFinite(blockSize) || !Number.isFinite(availBlocks) || blockSize <= 0 || availBlocks < 0) {
    throw new Error("statfs returned invalid disk metrics");
  }
  return Math.floor(availBlocks * blockSize);
}

// 解析托管配额配置：缺省时仍然强制落地 10 MiB / 100 MiB / 3 天 / 1.5 GiB 底线，不受环境变量或旧构造参数放宽。
export function resolveHostedQuotaConfig(quota = null, { configDir = "" } = {}) {
  const q = quota && typeof quota === "object" ? quota : {};
  const maxFileBytes = positiveIntOr(q.maxFileBytes, HOSTED_DEFAULT_MAX_FILE_BYTES);
  const maxTenantBytes = positiveIntOr(q.maxTenantBytes, HOSTED_DEFAULT_TENANT_QUOTA_BYTES);
  const maxTtlMs = positiveIntOr(q.maxTtlMs ?? q.defaultTtlMs, HOSTED_DEFAULT_FILE_TTL_MS);
  const defaultTtlMs = Math.min(positiveIntOr(q.defaultTtlMs, maxTtlMs), maxTtlMs);
  const minDiskFreeBytes = nonNegativeIntOr(q.minDiskFreeBytes, HOSTED_DEFAULT_MIN_DISK_FREE_BYTES);
  const extraHeadroomBytes = nonNegativeIntOr(q.extraHeadroomBytes ?? q.reservedHeadroomBytes, 0);
  const maxSiteBytes =
    q.maxSiteBytes !== undefined && q.maxSiteBytes !== null && q.maxSiteBytes !== ""
      ? positiveIntOr(q.maxSiteBytes, null)
      : null;

  const softRatioRaw = Number(q.softLimitRatio);
  const softRatio =
    Number.isFinite(softRatioRaw) && softRatioRaw > 0 && softRatioRaw <= 1
      ? softRatioRaw
      : HOSTED_DEFAULT_SOFT_LIMIT_RATIO;

  const softTenantBytes =
    q.softTenantBytes !== undefined && q.softTenantBytes !== null && q.softTenantBytes !== ""
      ? Math.min(positiveIntOr(q.softTenantBytes, Math.floor(maxTenantBytes * softRatio)), maxTenantBytes)
      : Math.floor(maxTenantBytes * softRatio);

  const softSiteBytes =
    maxSiteBytes !== null
      ? q.softSiteBytes !== undefined && q.softSiteBytes !== null && q.softSiteBytes !== ""
        ? Math.min(positiveIntOr(q.softSiteBytes, Math.floor(maxSiteBytes * softRatio)), maxSiteBytes)
        : Math.floor(maxSiteBytes * softRatio)
      : null;

  const softDiskMarginBytes = nonNegativeIntOr(q.softDiskMarginBytes, HOSTED_DEFAULT_SOFT_DISK_MARGIN_BYTES);
  const diskFreeBytesFn =
    typeof q.diskFreeBytesFn === "function"
      ? q.diskFreeBytesFn
      : typeof q.getDiskFreeBytes === "function"
        ? q.getDiskFreeBytes
        : null;
  const tenantId = String(q.tenantId || configDir || "default").trim() || "default";

  return {
    tenantId,
    maxFileBytes,
    maxTenantBytes,
    maxSiteBytes,
    defaultTtlMs,
    maxTtlMs,
    minDiskFreeBytes,
    extraHeadroomBytes,
    softTenantBytes,
    softSiteBytes,
    softDiskMarginBytes,
    diskFreeBytesFn,
    uploadsDisabled: Boolean(q.uploadsDisabled),
    uploadsDisabledReason: String(q.uploadsDisabledReason || "").trim(),
  };
}

export class HostedStorageQuotaCoordinator {
  constructor(options = {}) {
    const cfg = resolveHostedQuotaConfig(options);
    this.maxFileBytes = cfg.maxFileBytes;
    this.defaultMaxTenantBytes = cfg.maxTenantBytes;
    this.maxSiteBytes = cfg.maxSiteBytes;
    this.defaultTtlMs = cfg.defaultTtlMs;
    this.maxTtlMs = cfg.maxTtlMs;
    this.minDiskFreeBytes = cfg.minDiskFreeBytes;
    this.extraHeadroomBytes = cfg.extraHeadroomBytes;
    this.defaultSoftTenantBytes = cfg.softTenantBytes;
    this.softSiteBytes = cfg.softSiteBytes;
    this.softDiskMarginBytes = cfg.softDiskMarginBytes;
    this.diskPath = options.diskPath || null;
    this._diskFreeBytesFn = cfg.diskFreeBytesFn;

    // tenantId -> { maxTenantBytes, softTenantBytes, usedBytes, reservedBytes, uploadsDisabled, uploadsDisabledReason, diskPath, getUsedBytes }
    this._tenants = new Map();
    // 独立预留（导出、WAL、迁移、临时文件），与租户附件预留分离核算但共同扣减全站与磁盘余量
    this._auxiliaryReservations = new Map();
    this._auxSeq = 0;
    this._siteReservedBytes = 0;
    this._auxiliaryReservedBytes = 0;
    this._activeReservations = new Set();
  }

  registerTenant(
    tenantId,
    {
      maxTenantBytes = null,
      softTenantBytes = null,
      usedBytes = 0,
      getUsedBytes = null,
      diskPath = null,
      uploadsDisabled = false,
      uploadsDisabledReason = "",
    } = {}
  ) {
    const id = String(tenantId || "default").trim() || "default";
    const effMax = maxTenantBytes ? positiveIntOr(maxTenantBytes, this.defaultMaxTenantBytes) : this.defaultMaxTenantBytes;
    const effSoft =
      softTenantBytes !== null && softTenantBytes !== undefined
        ? Math.min(positiveIntOr(softTenantBytes, Math.floor(effMax * HOSTED_DEFAULT_SOFT_LIMIT_RATIO)), effMax)
        : Math.min(this.defaultSoftTenantBytes, effMax);
    const prev = this._tenants.get(id);
    const initialUsed =
      typeof getUsedBytes === "function"
        ? nonNegativeIntOr(getUsedBytes(), nonNegativeIntOr(usedBytes, 0))
        : nonNegativeIntOr(usedBytes, prev?.usedBytes || 0);
    const entry = {
      id,
      maxTenantBytes: effMax,
      softTenantBytes: effSoft,
      usedBytes: initialUsed,
      reservedBytes: prev?.reservedBytes || 0,
      uploadsDisabled: Boolean(uploadsDisabled),
      uploadsDisabledReason: String(uploadsDisabledReason || "").trim(),
      diskPath: diskPath || prev?.diskPath || this.diskPath || null,
      getUsedBytes: typeof getUsedBytes === "function" ? getUsedBytes : prev?.getUsedBytes || null,
    };
    this._tenants.set(id, entry);
    return entry;
  }

  unregisterTenant(tenantId) {
    const id = String(tenantId || "").trim();
    const entry = this._tenants.get(id);
    if (!entry) return false;
    // 释放该租户名下所有尚未结束的预留，避免租户卸载后长期占住全站额度
    for (const resv of [...this._activeReservations]) {
      if (resv.tenantId === id) {
        resv.release();
      }
    }
    this._tenants.delete(id);
    return true;
  }

  _ensureTenant(tenantId, diskPath = null) {
    const id = String(tenantId || "default").trim() || "default";
    let entry = this._tenants.get(id);
    if (!entry) {
      entry = this.registerTenant(id, { diskPath });
    } else if (diskPath && !entry.diskPath) {
      entry.diskPath = diskPath;
    }
    return entry;
  }

  syncTenantUsedBytes(tenantId, usedBytes) {
    const entry = this._ensureTenant(tenantId);
    entry.usedBytes = nonNegativeIntOr(usedBytes, entry.usedBytes);
    return entry.usedBytes;
  }

  setTenantUploadsEnabled(tenantId, enabled, reason = "") {
    const entry = this._ensureTenant(tenantId);
    entry.uploadsDisabled = !enabled;
    entry.uploadsDisabledReason = enabled ? "" : String(reason || "该租户附件上传已停用").trim();
    return {
      tenantId: entry.id,
      uploadsDisabled: entry.uploadsDisabled,
      reason: entry.uploadsDisabledReason,
    };
  }

  _computeSitePersistedBytes() {
    let total = 0;
    for (const entry of this._tenants.values()) {
      total += entry.usedBytes;
    }
    return total;
  }

  getDiskFreeBytes(diskPath = null) {
    const target = diskPath || this.diskPath || null;
    try {
      if (this._diskFreeBytesFn) {
        const val = Number(this._diskFreeBytesFn(target));
        if (!Number.isFinite(val) || val < 0) {
          throw new Error("invalid disk free bytes from provider");
        }
        return Math.floor(val);
      }
      if (!target) {
        throw new Error("missing disk path for statfs");
      }
      return readDiskFreeBytes(target);
    } catch (err) {
      throw makeHttpError(
        `无法确认宿主机磁盘可用空间，安全起见已拒绝写入: ${err?.message || err}`,
        507,
        "insufficient_storage"
      );
    }
  }

  // 为导出、WAL、迁移、临时文件预留额外空间，防止附件写满磁盘挤压关键运维余量。
  reserveAuxiliary({ bytes, purpose = "auxiliary", diskPath = null } = {}) {
    const amount = nonNegativeIntOr(bytes, 0);
    const freeBytes = this.getDiskFreeBytes(diskPath);
    const requiredFloor = this.minDiskFreeBytes + this.extraHeadroomBytes;
    const projectedFree = freeBytes - this._siteReservedBytes - this._auxiliaryReservedBytes - amount;
    if (projectedFree < requiredFloor) {
      throw makeHttpError(
        `宿主机磁盘可用余量不足，无法为 ${purpose} 预留 ${amount} 字节`,
        507,
        "insufficient_storage",
        {
          details: {
            purpose,
            requested_bytes: amount,
            free_bytes: freeBytes,
            projected_free_bytes: projectedFree,
            min_disk_free_bytes: this.minDiskFreeBytes,
            extra_headroom_bytes: this.extraHeadroomBytes,
          },
        }
      );
    }
    if (this.maxSiteBytes !== null) {
      const siteTotal =
        this._computeSitePersistedBytes() +
        this._siteReservedBytes +
        this._auxiliaryReservedBytes +
        this.extraHeadroomBytes +
        amount;
      if (siteTotal > this.maxSiteBytes) {
        throw makeHttpError(
          `全站存储配额不足，无法为 ${purpose} 预留 ${amount} 字节`,
          507,
          "site_quota_exceeded",
          {
            details: {
              purpose,
              requested_bytes: amount,
              site_max_bytes: this.maxSiteBytes,
            },
          }
        );
      }
    }

    const tokenId = `aux_${++this._auxSeq}`;
    this._auxiliaryReservedBytes += amount;
    this._auxiliaryReservations.set(tokenId, { id: tokenId, purpose, bytes: amount });
    let released = false;
    return {
      id: tokenId,
      purpose,
      bytes: amount,
      release: () => {
        if (released) return;
        released = true;
        this._auxiliaryReservations.delete(tokenId);
        this._auxiliaryReservedBytes = Math.max(0, this._auxiliaryReservedBytes - amount);
      },
    };
  }

  _assertWithinLimits(entry, { totalFileBytes, deltaBytes, maxFileBytes, admissionKind = "attachment", diskPath = null }) {
    const fileLimit = positiveIntOr(maxFileBytes, this.maxFileBytes);
    if (totalFileBytes > fileLimit) {
      throw makeHttpError(`文件超出单文件大小限制 (${fileLimit} bytes)`, 413, "payload_too_large", {
        details: {
          limit_bytes: fileLimit,
          requested_bytes: totalFileBytes,
        },
      });
    }

    if (entry.uploadsDisabled) {
      throw makeHttpError(
        entry.uploadsDisabledReason || "当前租户附件上传已停用",
        503,
        "tenant_uploads_disabled",
        {
          details: { tenant_id: entry.id },
        }
      );
    }

    const tenantEffective = entry.usedBytes + entry.reservedBytes + deltaBytes;
    if (tenantEffective > entry.maxTenantBytes) {
      throw makeHttpError(
        `租户附件存储超出配额上限 (${entry.maxTenantBytes} bytes)`,
        413,
        "tenant_quota_exceeded",
        {
          details: {
            tenant_id: entry.id,
            used_bytes: entry.usedBytes,
            reserved_bytes: entry.reservedBytes,
            requested_bytes: deltaBytes,
            max_tenant_bytes: entry.maxTenantBytes,
          },
        }
      );
    }

    const sitePersisted = this._computeSitePersistedBytes();
    const siteEffective =
      sitePersisted +
      this._siteReservedBytes +
      this._auxiliaryReservedBytes +
      this.extraHeadroomBytes +
      deltaBytes;
    if (this.maxSiteBytes !== null && siteEffective > this.maxSiteBytes) {
      throw makeHttpError(
        `全站存储配额已满 (${this.maxSiteBytes} bytes)`,
        507,
        "site_quota_exceeded",
        {
          details: {
            site_used_bytes: sitePersisted,
            site_reserved_bytes: this._siteReservedBytes,
            auxiliary_reserved_bytes: this._auxiliaryReservedBytes,
            extra_headroom_bytes: this.extraHeadroomBytes,
            max_site_bytes: this.maxSiteBytes,
          },
        }
      );
    }

    const freeBytes = this.getDiskFreeBytes(diskPath || entry.diskPath);
    const requiredFloor = this.minDiskFreeBytes + this.extraHeadroomBytes;
    const projectedFree = freeBytes - this._siteReservedBytes - this._auxiliaryReservedBytes - deltaBytes;
    if (projectedFree < requiredFloor) {
      throw makeHttpError(
        `宿主机磁盘可用空间低于安全底线 (${this.minDiskFreeBytes} bytes)，已拒绝写入新附件`,
        507,
        "insufficient_storage",
        {
          details: {
            free_bytes: freeBytes,
            projected_free_bytes: projectedFree,
            min_disk_free_bytes: this.minDiskFreeBytes,
            extra_headroom_bytes: this.extraHeadroomBytes,
          },
        }
      );
    }

    // 软限门控：仅在明确按 large_task / export 等大任务准入时提前拒绝，保留心跳、取消、回执与恢复。
    if (HOSTED_SOFT_GATED_OPERATIONS.has(admissionKind)) {
      if (tenantEffective > entry.softTenantBytes) {
        throw makeHttpError("租户存储已触及软限，暂停新增大任务", 413, "storage_soft_limit_reached", {
          details: { level: "soft", scope: "tenant", soft_tenant_bytes: entry.softTenantBytes },
        });
      }
      if (this.softSiteBytes !== null && siteEffective > this.softSiteBytes) {
        throw makeHttpError("全站存储已触及软限，暂停新增大任务", 507, "storage_soft_limit_reached", {
          details: { level: "soft", scope: "site", soft_site_bytes: this.softSiteBytes },
        });
      }
      const softDiskFloor = requiredFloor + this.softDiskMarginBytes;
      if (projectedFree < softDiskFloor) {
        throw makeHttpError("宿主机磁盘余量已触及软限，暂停新增大任务", 507, "storage_soft_limit_reached", {
          details: { level: "soft", scope: "disk", soft_disk_free_bytes: softDiskFloor },
        });
      }
    }
  }

  // 原子预留租户与全站空间，支持流式上传逐块 grow()、提交转实耗 commit()、断流/回滚释放 release()。
  reserve({
    tenantId,
    initialBytes = 0,
    maxFileBytes = this.maxFileBytes,
    admissionKind = "attachment",
    diskPath = null,
  } = {}) {
    const entry = this._ensureTenant(tenantId, diskPath);
    const initAmount = nonNegativeIntOr(initialBytes, 0);
    const fileLimit = positiveIntOr(maxFileBytes, this.maxFileBytes);
    const effDiskPath = diskPath || entry.diskPath;

    this._assertWithinLimits(entry, {
      totalFileBytes: initAmount,
      deltaBytes: initAmount,
      maxFileBytes: fileLimit,
      admissionKind,
      diskPath: effDiskPath,
    });

    entry.reservedBytes += initAmount;
    this._siteReservedBytes += initAmount;

    let state = "reserved"; // reserved | committed | released
    let reservedBytes = initAmount;

    const handle = {
      tenantId: entry.id,
      get state() {
        return state;
      },
      get reservedBytes() {
        return reservedBytes;
      },
      grow: (targetTotalBytes) => {
        if (state !== "reserved") {
          throw makeHttpError("存储预留句柄已结束，无法继续扩容", 500, "quota_reservation_closed");
        }
        const target = nonNegativeIntOr(targetTotalBytes, reservedBytes);
        if (target <= reservedBytes) return reservedBytes;
        const delta = target - reservedBytes;
        this._assertWithinLimits(entry, {
          totalFileBytes: target,
          deltaBytes: delta,
          maxFileBytes: fileLimit,
          admissionKind,
          diskPath: effDiskPath,
        });
        entry.reservedBytes += delta;
        this._siteReservedBytes += delta;
        reservedBytes = target;
        return reservedBytes;
      },
      commit: (actualBytes, { persistedTotalBytes = null } = {}) => {
        if (state !== "reserved") return false;
        state = "committed";
        entry.reservedBytes = Math.max(0, entry.reservedBytes - reservedBytes);
        this._siteReservedBytes = Math.max(0, this._siteReservedBytes - reservedBytes);
        const actual = nonNegativeIntOr(actualBytes, reservedBytes);
        if (persistedTotalBytes !== null && persistedTotalBytes !== undefined) {
          entry.usedBytes = nonNegativeIntOr(persistedTotalBytes, entry.usedBytes + actual);
        } else {
          entry.usedBytes += actual;
        }
        reservedBytes = 0;
        this._activeReservations.delete(handle);
        return true;
      },
      release: () => {
        if (state !== "reserved") return false;
        state = "released";
        entry.reservedBytes = Math.max(0, entry.reservedBytes - reservedBytes);
        this._siteReservedBytes = Math.max(0, this._siteReservedBytes - reservedBytes);
        reservedBytes = 0;
        this._activeReservations.delete(handle);
        return true;
      },
    };

    this._activeReservations.add(handle);
    return handle;
  }

  getStatus(tenantId = null, { diskPath = null } = {}) {
    const entry = tenantId ? this._ensureTenant(tenantId, diskPath) : null;
    const sitePersisted = this._computeSitePersistedBytes();
    let freeBytes = null;
    let diskError = "";
    try {
      freeBytes = this.getDiskFreeBytes(diskPath || entry?.diskPath || this.diskPath);
    } catch (err) {
      diskError = err?.message || String(err);
    }
    const requiredFloor = this.minDiskFreeBytes + this.extraHeadroomBytes;
    const softDiskFloor = requiredFloor + this.softDiskMarginBytes;
    const projectedFree =
      freeBytes === null ? null : freeBytes - this._siteReservedBytes - this._auxiliaryReservedBytes;

    const tenantEffective = entry ? entry.usedBytes + entry.reservedBytes : 0;
    const siteEffective =
      sitePersisted + this._siteReservedBytes + this._auxiliaryReservedBytes + this.extraHeadroomBytes;

    const tenantHard = Boolean(entry && tenantEffective >= entry.maxTenantBytes);
    const tenantSoft = Boolean(entry && tenantEffective >= entry.softTenantBytes);
    const siteHard = Boolean(this.maxSiteBytes !== null && siteEffective >= this.maxSiteBytes);
    const siteSoft = Boolean(this.softSiteBytes !== null && siteEffective >= this.softSiteBytes);
    const diskHard = projectedFree === null || projectedFree < requiredFloor;
    const diskSoft = projectedFree === null || projectedFree < softDiskFloor;

    const hardLimited = tenantHard || siteHard || diskHard;
    const softLimited = hardLimited || tenantSoft || siteSoft || diskSoft;
    const level = hardLimited ? "hard" : softLimited ? "soft" : "ok";

    return {
      hosted: true,
      level,
      softLimited,
      hardLimited,
      tenant: entry
        ? {
            id: entry.id,
            usedBytes: entry.usedBytes,
            reservedBytes: entry.reservedBytes,
            effectiveBytes: tenantEffective,
            maxBytes: entry.maxTenantBytes,
            softBytes: entry.softTenantBytes,
            remainingBytes: Math.max(0, entry.maxTenantBytes - tenantEffective),
            uploadsDisabled: entry.uploadsDisabled,
            uploadsDisabledReason: entry.uploadsDisabledReason,
          }
        : null,
      site: {
        usedBytes: sitePersisted,
        reservedBytes: this._siteReservedBytes,
        auxiliaryReservedBytes: this._auxiliaryReservedBytes,
        extraHeadroomBytes: this.extraHeadroomBytes,
        effectiveBytes: siteEffective,
        maxBytes: this.maxSiteBytes,
        softBytes: this.softSiteBytes,
        remainingBytes: this.maxSiteBytes === null ? null : Math.max(0, this.maxSiteBytes - siteEffective),
      },
      disk: {
        freeBytes,
        projectedFreeBytes: projectedFree,
        minFreeBytes: this.minDiskFreeBytes,
        requiredFloorBytes: requiredFloor,
        softFreeBytes: softDiskFloor,
        ...(diskError ? { error: diskError } : {}),
      },
      policy: {
        maxFileBytes: this.maxFileBytes,
        defaultTtlMs: this.defaultTtlMs,
        maxTtlMs: this.maxTtlMs,
      },
    };
  }

  // 软/硬限准入检查：软限先拒新增大任务与导出，始终保留心跳、取消、回执和恢复。
  checkAdmission({ tenantId = null, kind = "attachment", bytes = 0, diskPath = null } = {}) {
    const op = String(kind || "attachment").trim().toLowerCase();
    const status = this.getStatus(tenantId, { diskPath });
    if (HOSTED_SOFT_PRESERVED_OPERATIONS.has(op)) {
      return {
        allowed: true,
        kind: op,
        level: status.level,
        preserved: true,
        status,
      };
    }

    const reqBytes = nonNegativeIntOr(bytes, 0);
    if (HOSTED_SOFT_GATED_OPERATIONS.has(op)) {
      if (status.tenant && status.tenant.effectiveBytes + reqBytes > status.tenant.softBytes) {
        return {
          allowed: false,
          kind: op,
          level: "soft",
          statusCode: 413,
          code: "storage_soft_limit_reached",
          message: "租户存储已触及软限，暂停新增大任务",
          status,
        };
      }
      if (status.site.softBytes !== null && status.site.effectiveBytes + reqBytes > status.site.softBytes) {
        return {
          allowed: false,
          kind: op,
          level: "soft",
          statusCode: 507,
          code: "storage_soft_limit_reached",
          message: "全站存储已触及软限，暂停新增大任务",
          status,
        };
      }
      if (status.disk.projectedFreeBytes === null || status.disk.projectedFreeBytes - reqBytes < status.disk.softFreeBytes) {
        return {
          allowed: false,
          kind: op,
          level: "soft",
          statusCode: 507,
          code: "storage_soft_limit_reached",
          message: "宿主机磁盘余量已触及软限，暂停新增大任务",
          status,
        };
      }
      return { allowed: true, kind: op, level: status.level, status };
    }

    // 附件类操作检查硬限
    if (status.tenant?.uploadsDisabled) {
      return {
        allowed: false,
        kind: op,
        level: "hard",
        statusCode: 503,
        code: "tenant_uploads_disabled",
        message: status.tenant.uploadsDisabledReason || "当前租户附件上传已停用",
        status,
      };
    }
    if (reqBytes > this.maxFileBytes) {
      return {
        allowed: false,
        kind: op,
        level: "hard",
        statusCode: 413,
        code: "payload_too_large",
        message: `文件超出单文件大小限制 (${this.maxFileBytes} bytes)`,
        status,
      };
    }
    if (status.tenant && status.tenant.effectiveBytes + reqBytes > status.tenant.maxBytes) {
      return {
        allowed: false,
        kind: op,
        level: "hard",
        statusCode: 413,
        code: "tenant_quota_exceeded",
        message: `租户附件存储超出配额上限 (${status.tenant.maxBytes} bytes)`,
        status,
      };
    }
    if (status.site.maxBytes !== null && status.site.effectiveBytes + reqBytes > status.site.maxBytes) {
      return {
        allowed: false,
        kind: op,
        level: "hard",
        statusCode: 507,
        code: "site_quota_exceeded",
        message: `全站存储配额已满 (${status.site.maxBytes} bytes)`,
        status,
      };
    }
    if (status.disk.projectedFreeBytes === null || status.disk.projectedFreeBytes - reqBytes < status.disk.requiredFloorBytes) {
      return {
        allowed: false,
        kind: op,
        level: "hard",
        statusCode: 507,
        code: "insufficient_storage",
        message: `宿主机磁盘可用空间低于安全底线 (${this.minDiskFreeBytes} bytes)`,
        status,
      };
    }
    return { allowed: true, kind: op, level: status.level, status };
  }
}
