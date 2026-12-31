// 个人中台托管云配对协议与核对页（PR09 Muse 配对 / PR13 受控电脑配对）。
// 零外部依赖：仅使用 Node >= 24 内置模块与 src/ 共享纯函数。
// 安全红线：
// 1. 平台库只存机器私有随机值的 SHA-256 摘要，绝不落盘或向网页回传长期令牌/私有随机值；
// 2. 所有读写按 tenant_id 严格隔离，绝不跨户暴露短码或确认他户配对；
// 3. 确认/拒绝写接口强制校验已登录本户机主 + 精确 Origin + X-AH-CSRF（或表单 csrf_token）；
// 4. 兑换在平台库原子抢占 confirmed -> exchanging，并在单笔租户库事务内消费幂等键与签发令牌；
// 5. 电脑配对默认关闭，仅在管理员显式启用 AH_CLOUD_ENABLE_DEVICES=1 时开放。

import crypto from "node:crypto";
import { RESERVED_AGENT_IDS, isValidAgentId, timingSafeEqualStr } from "../src/core/access.mjs";
import { EXEC_CONTROL_KEYS, sanitizeSlug } from "../src/core/config.mjs";
import { isEnLocale, resolveRequestLocale } from "../src/core/i18n.mjs";
import { findTemplate, resolveTemplateConnectMode } from "../src/templates/index.mjs";

const USER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 字符，去除 0/O/1/I/L 防抄错
const DEFAULT_PAIR_TTL_MS = 10 * 60_000;
const MIN_PAIR_TTL_MS = 10_000;
const MAX_PAIR_TTL_MS = 15 * 60_000;
const DEFAULT_POLL_INTERVAL_SEC = 3;
const DEFAULT_MIN_POLL_GAP_MS = 1_500;
const MAX_BODY_BYTES = 16 * 1024;
const MAX_FAILED_SECRET_ATTEMPTS = 5;
const MAX_ACTIVE_PENDING_PER_TENANT = 10;

const ALLOWED_AGENT_PAIR_PLATFORMS = new Set(["muse"]);

const SECURITY_HEADERS = Object.freeze({
  "Cache-Control": "no-store",
  Pragma: "no-cache",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
});

const PAIR_PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

const PAIR_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS cloud_pair_sessions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  tenant_slug TEXT NOT NULL DEFAULT '',
  user_code TEXT NOT NULL,
  secret_hash TEXT NOT NULL,
  kind TEXT NOT NULL,
  node_id TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT '',
  os_info TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  capabilities_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending',
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER,
  decided_by TEXT,
  exchanged_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_cloud_pair_tenant_code ON cloud_pair_sessions(tenant_id, user_code);
CREATE INDEX IF NOT EXISTS idx_cloud_pair_tenant_status ON cloud_pair_sessions(tenant_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_cloud_pair_expires ON cloud_pair_sessions(expires_at);
`;

const _initializedDbs = new WeakSet();

export function ensurePairSchema(db) {
  if (!db || typeof db.exec !== "function") {
    throw new Error("cloud/pair requires a platform DatabaseSync instance");
  }
  if (_initializedDbs.has(db)) return;
  db.exec(PAIR_SCHEMA_SQL);
  _initializedDbs.add(db);
}

export function isCloudDevicesEnabled(env = process.env) {
  return String(env?.AH_CLOUD_ENABLE_DEVICES ?? "").trim() === "1";
}

function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest("hex");
}

function generateUserCode() {
  const bytes = crypto.randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i++) {
    out += USER_CODE_ALPHABET[bytes[i] % USER_CODE_ALPHABET.length];
    if (i === 3) out += "-";
  }
  return out;
}

export function normalizeUserCode(raw) {
  const cleaned = String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  if (cleaned.length !== 8) return "";
  for (const ch of cleaned) {
    if (!USER_CODE_ALPHABET.includes(ch)) return "";
  }
  return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function hasForbiddenExecKeys(value, depth = 0) {
  if (depth > 8 || !value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((item) => hasForbiddenExecKeys(item, depth + 1));
  for (const [k, v] of Object.entries(value)) {
    if (EXEC_CONTROL_KEYS.has(k) || k === "__proto__" || k === "prototype" || k === "constructor") {
      return true;
    }
    if (hasForbiddenExecKeys(v, depth + 1)) return true;
  }
  return false;
}

function sanitizeCapabilities(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  const copyStr = (key, maxLen = 80) => {
    if (raw[key] === undefined || raw[key] === null) return;
    const s = String(raw[key]).trim().slice(0, maxLen);
    if (s) out[key] = s;
  };
  copyStr("cli_version", 32);
  copyStr("platform", 32);
  copyStr("arch", 32);
  copyStr("hostname", 64);
  if (Array.isArray(raw.discovered_tools)) {
    out.discovered_tools = raw.discovered_tools
      .map((x) => String(x || "").trim().slice(0, 40))
      .filter(Boolean)
      .slice(0, 16);
  }
  return out;
}

function clientIpFromReq(req) {
  return String(req?.socket?.remoteAddress || "unknown").trim() || "unknown";
}

function resolveTenantOrigin(req, tenant, runtime) {
  const candidates = [
    tenant?.origin,
    tenant?.public_url,
    tenant?.publicUrl,
    runtime?.publicUrl,
    runtime?.url,
  ];
  for (const raw of candidates) {
    const s = String(raw || "").trim();
    if (!s) continue;
    try {
      const u = new URL(s);
      if (u.protocol === "http:" || u.protocol === "https:") return u.origin;
    } catch {}
  }
  const host = String(req?.headers?.host || "").trim();
  if (host) {
    const proto = req?.socket?.encrypted || String(req?.headers?.["x-forwarded-proto"] || "").toLowerCase() === "https"
      ? "https"
      : "http";
    try {
      return new URL(`${proto}://${host}`).origin;
    } catch {}
  }
  return "";
}

function isOriginAllowed(req, expectedOrigin) {
  const rawOrigin = String(req?.headers?.origin || "").trim();
  if (!rawOrigin || !expectedOrigin) return false;
  try {
    return new URL(rawOrigin).origin === new URL(expectedOrigin).origin;
  } catch {
    return false;
  }
}

function readBoundedBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers?.["content-length"]);
    if (Number.isFinite(declared) && declared > maxBytes) {
      const err = new Error("Request body too large");
      err.statusCode = 413;
      err.code = "payload_too_large";
      try { req.pause(); } catch {}
      reject(err);
      return;
    }
    const chunks = [];
    let total = 0;
    let settled = false;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      fn(val);
    };
    const onData = (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error("Request body too large");
        err.statusCode = 413;
        err.code = "payload_too_large";
        try { req.pause(); } catch {}
        done(reject, err);
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => done(resolve, Buffer.concat(chunks).toString("utf8"));
    const onError = (err) => done(reject, err);
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
  });
}

async function readRequestPayload(req) {
  const raw = (await readBoundedBody(req)).trim();
  const ctype = String(req.headers?.["content-type"] || "").toLowerCase();
  if (ctype.includes("application/x-www-form-urlencoded")) {
    const params = new URLSearchParams(raw);
    const out = {};
    for (const [k, v] of params.entries()) out[k] = v;
    return { body: out, isForm: true };
  }
  if (!raw) return { body: {}, isForm: false };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      const err = new Error("Request body must be a JSON object");
      err.statusCode = 400;
      err.code = "invalid_body";
      throw err;
    }
    return { body: parsed, isForm: false };
  } catch (err) {
    if (err.statusCode) throw err;
    const parseErr = new Error("Invalid JSON body");
    parseErr.statusCode = 400;
    parseErr.code = "invalid_json";
    throw parseErr;
  }
}

function sendJson(res, status, data, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return true;
  const buf = Buffer.from(JSON.stringify(data), "utf8");
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": buf.byteLength,
    ...SECURITY_HEADERS,
    ...extraHeaders,
  };
  res.writeHead(status, headers);
  res.end(buf);
  return true;
}

function sendHtml(res, status, html, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return true;
  const buf = Buffer.from(String(html), "utf8");
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": buf.byteLength,
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": PAIR_PAGE_CSP,
    ...SECURITY_HEADERS,
    ...extraHeaders,
  };
  res.writeHead(status, headers);
  res.end(buf);
  return true;
}

function sendErr(res, status, code, message, extra = null, extraHeaders = {}) {
  return sendJson(
    res,
    status,
    {
      ok: false,
      error: code,
      message,
      ...(extra && typeof extra === "object" ? extra : {}),
    },
    extraHeaders
  );
}

function tMsg(locale, zh, en) {
  return isEnLocale(locale) ? en : zh;
}

export function createPairRateLimiter({
  startIpMax = 10,
  startTenantMax = 20,
  lookupMax = 15,
  confirmMax = 20,
  exchangeIpMax = 60,
  windowMs = 60_000,
  minPollGapMs = DEFAULT_MIN_POLL_GAP_MS,
  maxKeys = 4096,
} = {}) {
  const buckets = new Map();
  const lastPollByPair = new Map();

  const pruneIfLarge = (map, ts) => {
    if (map.size < maxKeys) return;
    for (const [k, v] of map.entries()) {
      if (Array.isArray(v)) {
        if (!v.length || ts - v[v.length - 1] > windowMs) map.delete(k);
      } else if (ts - Number(v || 0) > windowMs * 2) {
        map.delete(k);
      }
      if (map.size < maxKeys / 2) break;
    }
  };

  const checkWindow = (key, limit, ts) => {
    pruneIfLarge(buckets, ts);
    const list = (buckets.get(key) || []).filter((t) => ts - t < windowMs);
    if (list.length >= limit) {
      const oldest = list[0];
      const retryAfterSec = Math.max(1, Math.ceil((windowMs - (ts - oldest)) / 1000));
      buckets.set(key, list);
      return { ok: false, retryAfterSec };
    }
    list.push(ts);
    buckets.set(key, list);
    return { ok: true, retryAfterSec: 0 };
  };

  const checkPairPollGap = (pairId, ts, gapMs = minPollGapMs) => {
    if (gapMs <= 0) return { ok: true, retryAfterSec: 0 };
    pruneIfLarge(lastPollByPair, ts);
    const prev = lastPollByPair.get(pairId);
    if (prev !== undefined && ts - prev < gapMs) {
      const retryAfterSec = Math.max(1, Math.ceil((gapMs - (ts - prev)) / 1000));
      return { ok: false, retryAfterSec };
    }
    lastPollByPair.set(pairId, ts);
    return { ok: true, retryAfterSec: 0 };
  };

  return {
    checkStart(ip, tenantId, ts) {
      const r1 = checkWindow(`start:ip:${ip}`, startIpMax, ts);
      if (!r1.ok) return r1;
      return checkWindow(`start:t:${tenantId}`, startTenantMax, ts);
    },
    checkLookup(ip, tenantId, ts) {
      return checkWindow(`lookup:${tenantId}:${ip}`, lookupMax, ts);
    },
    checkConfirm(ip, tenantId, ts) {
      return checkWindow(`confirm:${tenantId}:${ip}`, confirmMax, ts);
    },
    checkExchange(ip, pairId, ts, gapMs) {
      const r1 = checkWindow(`exchange:ip:${ip}`, exchangeIpMax, ts);
      if (!r1.ok) return r1;
      return checkPairPollGap(pairId, ts, gapMs);
    },
    clear() {
      buckets.clear();
      lastPollByPair.clear();
    },
  };
}

const defaultRateLimiter = createPairRateLimiter();

function pruneExpiredSessions(db, tenantId, ts) {
  db.prepare(
    "UPDATE cloud_pair_sessions SET status = 'expired' WHERE tenant_id = ? AND status IN ('pending', 'confirmed') AND expires_at <= ?"
  ).run(tenantId, ts);
  // 清理超过 24 小时的历史终态配对记录，保持平台库精简
  db.prepare("DELETE FROM cloud_pair_sessions WHERE expires_at < ?").run(ts - 24 * 3600_000);
}

function inspectExistingTarget(store, row) {
  if (!store) return { existsAlready: false, existingRole: "", conflictCode: "", conflictMsgZh: "", conflictMsgEn: "" };
  if (row.kind === "agent") {
    const existing = store.getAgent(row.node_id);
    if (!existing) {
      const existingDev = store.getDevice?.(row.node_id);
      if (existingDev) {
        return {
          existsAlready: true,
          existingRole: "device",
          conflictCode: "id_conflict",
          conflictMsgZh: `节点 ID "${row.node_id}" 与已有电脑冲突，请改用其他节点名`,
          conflictMsgEn: `Node ID "${row.node_id}" conflicts with an existing device; choose another node ID`,
        };
      }
      return { existsAlready: false, existingRole: "", conflictCode: "", conflictMsgZh: "", conflictMsgEn: "" };
    }
    if (existing.kind === "controller" || existing.kind === "device-worker") {
      return {
        existsAlready: true,
        existingRole: existing.kind,
        conflictCode: "id_conflict",
        conflictMsgZh: `节点 ID "${row.node_id}" 与已有控制端或本机工具冲突`,
        conflictMsgEn: `Node ID "${row.node_id}" conflicts with an existing controller or local worker`,
      };
    }
    const tpl = findTemplate("", existing.platform);
    if (resolveTemplateConnectMode(tpl) === "mcp") {
      return {
        existsAlready: true,
        existingRole: existing.role,
        conflictCode: "oauth_only_agent",
        conflictMsgZh: `助手 "${row.node_id}" 使用 MCP OAuth 接入，不支持命令行配对`,
        conflictMsgEn: `Agent "${row.node_id}" uses MCP OAuth and cannot be paired via CLI`,
      };
    }
    if (existing.role !== row.role) {
      return {
        existsAlready: true,
        existingRole: existing.role,
        conflictCode: "role_change_forbidden",
        conflictMsgZh: `已有助手 "${row.node_id}" 的角色为 ${existing.role}，配对不允许更改为 ${row.role}`,
        conflictMsgEn: `Existing agent "${row.node_id}" has role "${existing.role}"; pairing cannot change it to "${row.role}"`,
      };
    }
    return { existsAlready: true, existingRole: existing.role, conflictCode: "", conflictMsgZh: "", conflictMsgEn: "" };
  }
  if (row.kind === "device") {
    const existingCtl = store.getController?.(row.node_id);
    const existingAg = store.getAgent?.(row.node_id);
    if (existingCtl || existingAg) {
      return {
        existsAlready: true,
        existingRole: existingCtl ? "controller" : existingAg.role,
        conflictCode: "id_conflict",
        conflictMsgZh: `设备 ID "${row.node_id}" 与已有助手或控制端冲突`,
        conflictMsgEn: `Device ID "${row.node_id}" conflicts with an existing agent or controller`,
      };
    }
    const existingDev = store.getDevice?.(row.node_id);
    return {
      existsAlready: Boolean(existingDev),
      existingRole: existingDev ? "device" : "",
      conflictCode: "",
      conflictMsgZh: "",
      conflictMsgEn: "",
    };
  }
  return { existsAlready: false, existingRole: "", conflictCode: "", conflictMsgZh: "", conflictMsgEn: "" };
}

function serializePairPublic(row, { store, tenant }) {
  let caps = {};
  try {
    caps = JSON.parse(row.capabilities_json || "{}");
  } catch {}
  const target = inspectExistingTarget(store, row);
  return {
    pair_id: row.id,
    user_code: row.user_code,
    kind: row.kind,
    node_id: row.node_id,
    name: row.name,
    role: row.role,
    platform: row.platform,
    os_info: row.os_info,
    summary: row.summary,
    capabilities: caps,
    status: row.status,
    tenant_id: row.tenant_id,
    tenant_slug: row.tenant_slug || tenant?.slug || "",
    exists_already: target.existsAlready,
    existing_role: target.existingRole,
    conflict_code: target.conflictCode || undefined,
    created_at: row.created_at,
    expires_at: row.expires_at,
  };
}

function renderPairVerificationPage({ locale, tenant, tenantOrigin, csrfToken, initialCode = "" }) {
  const en = isEnLocale(locale);
  const t = (zh, enTxt) => (en ? enTxt : zh);
  const tenantSlug = String(tenant?.slug || "").trim();
  const hostDisplay = (() => {
    try {
      return new URL(tenantOrigin).host;
    } catch {
      return tenantSlug || "a2a-hub";
    }
  })();

  const i18nPayload = JSON.stringify({
    en,
    lookupEmpty: t("请输入终端显示的 8 位配对短码（如 ABCD-EFGH）", "Enter the 8-character pairing code shown in your terminal (e.g. ABCD-EFGH)."),
    lookingUp: t("正在核对短码…", "Looking up code…"),
    confirming: t("正在确认配对…", "Confirming pairing…"),
    canceling: t("正在拒绝配对…", "Rejecting pairing…"),
    confirmedTitle: t("已确认配对", "Pairing Confirmed"),
    confirmedBody: t(
      "本页面不会展示任何长期凭据。请回到你的终端或 Muse VM，客户端会在几秒内自动完成兑换并加密落盘。",
      "No long-term credentials are shown on this page. Return to your terminal or Muse VM; the client will exchange and save its credentials automatically within a few seconds."
    ),
    canceledTitle: t("已拒绝本次配对请求", "Pairing Request Rejected"),
    canceledBody: t("原机器将无法兑换凭据。如非本人操作，无需其他处理。", "The requesting machine will not receive any credentials. No further action is required."),
    roleLeader: t("总管（Leader）· 可发现节点、派单与管理中台定时", "Leader · Can discover agents, dispatch tasks, and manage Hub schedules"),
    roleWorker: t("执行助手（Worker）· 仅处理分配给自己的任务", "Worker · Handles tasks assigned to this agent only"),
    roleDevice: t("个人电脑（Device）· 本机工具默认关闭，须在该电脑本地逐项授权", "Computer (Device) · Local tools remain disabled until explicitly authorized on that computer"),
    rePairWarn: t("注意：该节点已存在，确认后将轮换其旧凭据并使旧连接失效。", "Note: This node already exists. Confirming will rotate its credentials and invalidate the old connection."),
    kindAgent: t("云端 / VM 助手", "Cloud / VM Agent"),
    kindDevice: t("个人电脑", "Computer"),
    labelTenant: t("目标中台", "Target Hub"),
    labelKind: t("接入类型", "Type"),
    labelNode: t("节点标识", "Node ID"),
    labelName: t("显示名称", "Display Name"),
    labelRole: t("角色权限", "Role & Scope"),
    labelPlatform: t("平台 / 环境", "Platform / Environment"),
    labelCaps: t("客户端信息", "Client Details"),
    labelExpiry: t("过期时间", "Expires At"),
    btnConfirm: t("确认配对", "Confirm Pairing"),
    btnCancel: t("拒绝", "Reject"),
    errGeneric: t("操作失败，请核对短码或刷新后重试。", "Action failed. Check the code or refresh and try again."),
  });

  return `<!doctype html>
<html lang="${en ? "en" : "zh-CN"}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(t("核对配对请求 · a2a-hub", "Verify Pairing Request · a2a-hub"))}</title>
  <style>
    :root { color-scheme: light dark; --bg: #f6f7fb; --card: #ffffff; --text: #111827; --muted: #6b7280; --border: #e5e7eb; --primary: #4f46e5; --primary-hover: #4338ca; --danger: #dc2626; --warn-bg: #fef3c7; --warn-text: #92400e; --ok-bg: #ecfdf5; --ok-text: #065f46; }
    @media (prefers-color-scheme: dark) {
      :root { --bg: #0f1117; --card: #181b24; --text: #f3f4f6; --muted: #9ca3af; --border: #2a2f3d; --primary: #6366f1; --primary-hover: #818cf8; --danger: #f87171; --warn-bg: #451a03; --warn-text: #fde68a; --ok-bg: #064e3b; --ok-text: #a7f3d0; }
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px; }
    .card { width: 100%; max-width: 520px; background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 24px; box-shadow: 0 10px 30px rgba(0,0,0,.08); }
    h1 { margin: 0 0 6px; font-size: 20px; }
    p { margin: 0 0 14px; color: var(--muted); font-size: 14px; line-height: 1.5; }
    .tenant-pill { display: inline-block; font-size: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; padding: 3px 9px; border-radius: 999px; border: 1px solid var(--border); margin-bottom: 14px; }
    .row { display: flex; gap: 8px; align-items: center; }
    input[type="text"] { flex: 1; padding: 10px 12px; border: 1px solid var(--border); border-radius: 8px; background: transparent; color: var(--text); font-size: 16px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.08em; text-transform: uppercase; }
    button { padding: 10px 16px; border-radius: 8px; border: 1px solid var(--border); cursor: pointer; font-size: 14px; font-weight: 500; background: transparent; color: var(--text); }
    button.primary { background: var(--primary); border-color: var(--primary); color: #fff; }
    button.primary:hover { background: var(--primary-hover); }
    button.danger { color: var(--danger); border-color: var(--danger); }
    button:disabled { opacity: .55; cursor: not-allowed; }
    .msg { margin-top: 14px; padding: 12px; border-radius: 10px; font-size: 13px; line-height: 1.5; display: none; }
    .msg.show { display: block; }
    .msg.err { border: 1px solid var(--danger); color: var(--danger); }
    .msg.warn { background: var(--warn-bg); color: var(--warn-text); }
    .msg.ok { background: var(--ok-bg); color: var(--ok-text); }
    .details { margin-top: 16px; border: 1px solid var(--border); border-radius: 10px; padding: 14px; display: none; }
    .details.show { display: block; }
    dl { margin: 0; display: grid; grid-template-columns: 110px 1fr; row-gap: 8px; column-gap: 10px; font-size: 13px; }
    dt { color: var(--muted); }
    dd { margin: 0; word-break: break-word; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .actions { margin-top: 16px; display: flex; gap: 10px; justify-content: flex-end; }
    .footer-link { margin-top: 16px; font-size: 12px; text-align: center; }
    .footer-link a { color: var(--muted); text-decoration: none; }
    .footer-link a:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <main class="card" data-pair-page="1" data-tenant-id="${escapeHtml(tenant?.id || "")}">
    <div class="tenant-pill">${escapeHtml(hostDisplay)}</div>
    <h1>${escapeHtml(t("核对配对短码", "Verify Pairing Code"))}</h1>
    <p>${escapeHtml(t("请核对下方中台地址、助手/电脑名称与角色权限。确认后仅原机器可单次兑换凭据，本页面不会显示任何密码。", "Verify your hub address, node name, and role below. Only the initiating machine can exchange credentials once; no token is displayed here."))}</p>

    <form id="pair-lookup-form" class="row" autocomplete="off">
      <input type="text" id="pair-code-input" name="code" value="${escapeHtml(initialCode)}" placeholder="ABCD-EFGH" maxlength="12" aria-label="${escapeHtml(t("配对短码", "Pairing code"))}" required />
      <button type="submit" class="primary" id="pair-lookup-btn">${escapeHtml(t("核对", "Look up"))}</button>
    </form>

    <div id="pair-error" class="msg err" role="alert"></div>
    <div id="pair-result" class="msg ok" role="status"></div>

    <section id="pair-details" class="details" aria-live="polite">
      <dl id="pair-dl"></dl>
      <div id="pair-warn" class="msg warn"></div>
      <div class="actions">
        <button type="button" class="danger" id="pair-cancel-btn">${escapeHtml(t("拒绝", "Reject"))}</button>
        <button type="button" class="primary" id="pair-confirm-btn">${escapeHtml(t("确认配对", "Confirm Pairing"))}</button>
      </div>
    </section>

    <div class="footer-link"><a href="/">${escapeHtml(t("返回控制台首页", "Back to Console"))}</a></div>
  </main>

  <script>
  (() => {
    const CSRF = ${JSON.stringify(String(csrfToken || ""))};
    const T = ${i18nPayload};
    const form = document.getElementById("pair-lookup-form");
    const input = document.getElementById("pair-code-input");
    const lookupBtn = document.getElementById("pair-lookup-btn");
    const errEl = document.getElementById("pair-error");
    const resEl = document.getElementById("pair-result");
    const detailsEl = document.getElementById("pair-details");
    const dlEl = document.getElementById("pair-dl");
    const warnEl = document.getElementById("pair-warn");
    const confirmBtn = document.getElementById("pair-confirm-btn");
    const cancelBtn = document.getElementById("pair-cancel-btn");
    let currentPair = null;

    function showErr(msg) {
      errEl.textContent = msg || T.errGeneric;
      errEl.classList.add("show");
      resEl.classList.remove("show");
    }
    function clearMsg() {
      errEl.classList.remove("show");
      resEl.classList.remove("show");
    }
    function addRow(label, value, mono) {
      const dt = document.createElement("dt");
      dt.textContent = label;
      const dd = document.createElement("dd");
      if (mono) dd.className = "mono";
      dd.textContent = value;
      dlEl.appendChild(dt);
      dlEl.appendChild(dd);
    }
    function renderDetails(pair) {
      currentPair = pair;
      dlEl.innerHTML = "";
      addRow(T.labelTenant, location.host + (pair.tenant_slug ? " (" + pair.tenant_slug + ")" : ""), true);
      addRow(T.labelKind, pair.kind === "device" ? T.kindDevice : T.kindAgent, false);
      addRow(T.labelNode, pair.node_id, true);
      addRow(T.labelName, pair.name || pair.node_id, false);
      const roleDesc = pair.kind === "device" ? T.roleDevice : (pair.role === "leader" ? T.roleLeader : T.roleWorker);
      addRow(T.labelRole, roleDesc, false);
      addRow(T.labelPlatform, [pair.platform, pair.os_info].filter(Boolean).join(" · ") || "-", true);
      const caps = pair.capabilities || {};
      const capParts = [caps.cli_version ? "CLI v" + caps.cli_version : "", caps.platform || "", caps.arch || ""].filter(Boolean);
      if (capParts.length) addRow(T.labelCaps, capParts.join(" · "), true);
      if (pair.expires_at) addRow(T.labelExpiry, new Date(pair.expires_at).toLocaleTimeString(), true);
      if (pair.exists_already) {
        warnEl.textContent = T.rePairWarn;
        warnEl.classList.add("show");
      } else {
        warnEl.classList.remove("show");
      }
      detailsEl.classList.add("show");
    }

    async function doLookup(rawCode) {
      const code = String(rawCode || "").trim();
      if (!code) { showErr(T.lookupEmpty); return; }
      clearMsg();
      detailsEl.classList.remove("show");
      currentPair = null;
      lookupBtn.disabled = true;
      try {
        const resp = await fetch("/_cloud/pair/lookup?code=" + encodeURIComponent(code), {
          credentials: "same-origin",
          headers: { Accept: "application/json" }
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.ok) {
          showErr(data.message || T.errGeneric);
          return;
        }
        renderDetails(data.pair);
      } catch {
        showErr(T.errGeneric);
      } finally {
        lookupBtn.disabled = false;
      }
    }

    async function doDecide(action) {
      if (!currentPair) return;
      clearMsg();
      confirmBtn.disabled = true;
      cancelBtn.disabled = true;
      try {
        const resp = await fetch("/_cloud/pair/confirm", {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            "X-AH-CSRF": CSRF
          },
          body: JSON.stringify({
            pair_id: currentPair.pair_id,
            user_code: currentPair.user_code,
            action,
            expected_role: currentPair.role,
            expected_node_id: currentPair.node_id,
            expected_kind: currentPair.kind
          })
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.ok) {
          showErr(data.message || T.errGeneric);
          return;
        }
        detailsEl.classList.remove("show");
        currentPair = null;
        resEl.innerHTML = "";
        const strong = document.createElement("strong");
        strong.textContent = action === "cancel" ? T.canceledTitle : T.confirmedTitle;
        const br = document.createElement("br");
        const span = document.createElement("span");
        span.textContent = action === "cancel" ? T.canceledBody : T.confirmedBody;
        resEl.appendChild(strong);
        resEl.appendChild(br);
        resEl.appendChild(span);
        resEl.classList.add("show");
      } catch {
        showErr(T.errGeneric);
      } finally {
        confirmBtn.disabled = false;
        cancelBtn.disabled = false;
      }
    }

    form.addEventListener("submit", (e) => { e.preventDefault(); void doLookup(input.value); });
    confirmBtn.addEventListener("click", () => void doDecide("approve"));
    cancelBtn.addEventListener("click", () => void doDecide("cancel"));
    if (input.value && input.value.trim()) void doLookup(input.value);
  })();
  </script>
</body>
</html>`;
}

export async function handlePair({
  req,
  res,
  db,
  tenant,
  runtime,
  resolveOwner,
  env = process.env,
  now = () => Date.now(),
  ttlMs = DEFAULT_PAIR_TTL_MS,
  pollIntervalSec = DEFAULT_POLL_INTERVAL_SEC,
  minPollIntervalMs = DEFAULT_MIN_POLL_GAP_MS,
  rateLimiter = defaultRateLimiter,
} = {}) {
  const rawUrl = String(req?.url || "/");
  let url;
  try {
    url = new URL(rawUrl, "http://localhost");
  } catch {
    return false;
  }
  const pathname = url.pathname.replace(/\/+$/, "") || "/";
  if (pathname !== "/_cloud/pair" && !pathname.startsWith("/_cloud/pair/")) {
    return false;
  }

  ensurePairSchema(db);
  const method = String(req.method || "GET").toUpperCase();
  const locale = resolveRequestLocale(req, { url, env });
  const ts = Number(now());
  const tenantId = String(tenant?.id || "").trim();
  const tenantSlug = String(tenant?.slug || "").trim();
  if (!tenantId) {
    return sendErr(res, 400, "missing_tenant", tMsg(locale, "缺少租户上下文", "Missing tenant context"));
  }
  const tenantState = String(tenant?.state || "active").trim().toLowerCase();
  if (tenantState && tenantState !== "active") {
    return sendErr(res, 403, "tenant_unavailable", tMsg(locale, "当前中台不可用", "This hub is currently unavailable"));
  }

  const tenantOrigin = resolveTenantOrigin(req, tenant, runtime);
  const store = runtime?.store || null;
  const ip = clientIpFromReq(req);
  const effectiveTtlMs = Math.min(MAX_PAIR_TTL_MS, Math.max(MIN_PAIR_TTL_MS, Number(ttlMs) || DEFAULT_PAIR_TTL_MS));
  const effectivePollSec = Math.min(30, Math.max(1, Math.trunc(Number(pollIntervalSec) || DEFAULT_POLL_INTERVAL_SEC)));

  // ---- GET /_cloud/pair （机主核对页面） ----
  if (method === "GET" && pathname === "/_cloud/pair") {
    const owner = typeof resolveOwner === "function" ? await resolveOwner(req) : null;
    if (!owner || !owner.authenticated || owner.kind !== "owner") {
      const accept = String(req.headers?.accept || "");
      if (accept.includes("application/json") && !accept.includes("text/html")) {
        return sendErr(res, 401, "unauthorized", tMsg(locale, "请先登录你的中台账号", "Please sign in to your hub account first"));
      }
      res.writeHead(303, {
        Location: "/_cloud/login?next=%2F_cloud%2Fpair",
        ...SECURITY_HEADERS,
      });
      res.end();
      return true;
    }
    const rawCode = url.searchParams.get("code") || "";
    const initialCode = normalizeUserCode(rawCode);
    const html = renderPairVerificationPage({
      locale,
      tenant,
      tenantOrigin,
      csrfToken: owner.csrfToken || "",
      initialCode,
    });
    return sendHtml(res, 200, html);
  }

  // ---- GET /_cloud/pair/lookup?code=XXXX-XXXX （机主查询待核对短码） ----
  if (method === "GET" && pathname === "/_cloud/pair/lookup") {
    const owner = typeof resolveOwner === "function" ? await resolveOwner(req) : null;
    if (!owner || !owner.authenticated || owner.kind !== "owner") {
      return sendErr(res, 401, "unauthorized", tMsg(locale, "请先登录你的中台账号", "Please sign in to your hub account first"));
    }
    const lim = rateLimiter.checkLookup(ip, tenantId, ts);
    if (!lim.ok) {
      return sendErr(
        res,
        429,
        "rate_limited",
        tMsg(locale, "核对过于频繁，请稍后再试", "Too many lookup attempts; please wait and try again"),
        { retry_after: lim.retryAfterSec },
        { "Retry-After": String(lim.retryAfterSec) }
      );
    }
    pruneExpiredSessions(db, tenantId, ts);
    const normCode = normalizeUserCode(url.searchParams.get("code") || "");
    if (!normCode) {
      return sendErr(res, 400, "invalid_pair_code", tMsg(locale, "配对短码格式不正确（应为 8 位，如 ABCD-EFGH）", "Invalid pairing code format (expected 8 characters like ABCD-EFGH)"));
    }
    const row = db
      .prepare("SELECT * FROM cloud_pair_sessions WHERE tenant_id = ? AND user_code = ? ORDER BY created_at DESC LIMIT 1")
      .get(tenantId, normCode);
    if (!row) {
      return sendErr(res, 404, "pair_not_found", tMsg(locale, "未找到该配对短码，请确认地址与短码是否正确", "Pairing code not found on this hub"));
    }
    if (row.status === "expired" || ts >= Number(row.expires_at)) {
      if (row.status === "pending" || row.status === "confirmed") {
        db.prepare("UPDATE cloud_pair_sessions SET status = 'expired' WHERE id = ? AND tenant_id = ?").run(row.id, tenantId);
      }
      return sendErr(res, 410, "pair_expired", tMsg(locale, "该配对短码已过期，请在原机器重新发起", "This pairing code has expired; restart pairing on the machine"));
    }
    if (row.status === "canceled") {
      return sendErr(res, 410, "pair_canceled", tMsg(locale, "该配对请求已取消", "This pairing request was canceled"));
    }
    if (row.status !== "pending") {
      return sendErr(res, 409, "pair_already_processed", tMsg(locale, "该配对请求已被处理", "This pairing request has already been processed"));
    }
    if (row.kind === "device" && !isCloudDevicesEnabled(env)) {
      return sendErr(res, 403, "devices_disabled", tMsg(locale, "当前云端尚未开放个人电脑接入", "Computer pairing is currently disabled on this hosted hub"));
    }
    const target = inspectExistingTarget(store, row);
    if (target.conflictCode) {
      return sendErr(res, 409, target.conflictCode, tMsg(locale, target.conflictMsgZh, target.conflictMsgEn));
    }
    return sendJson(res, 200, { ok: true, pair: serializePairPublic(row, { store, tenant }) });
  }

  // ---- POST /_cloud/pair/start （机器发起配对） ----
  if (method === "POST" && pathname === "/_cloud/pair/start") {
    const lim = rateLimiter.checkStart(ip, tenantId, ts);
    if (!lim.ok) {
      return sendErr(
        res,
        429,
        "rate_limited",
        tMsg(locale, "发起配对过于频繁，请稍后再试", "Too many pairing requests; please retry later"),
        { retry_after: lim.retryAfterSec },
        { "Retry-After": String(lim.retryAfterSec) }
      );
    }
    let payload;
    try {
      payload = (await readRequestPayload(req)).body;
    } catch (err) {
      return sendErr(res, err.statusCode || 400, err.code || "invalid_body", err.message);
    }
    if (hasForbiddenExecKeys(payload)) {
      return sendErr(res, 400, "exec_control_key_forbidden", tMsg(locale, "配对请求不允许携带执行控制字段", "Execution-control keys are not allowed in pairing requests"));
    }

    const kind = String(payload.kind || "agent").trim().toLowerCase();
    if (kind !== "agent" && kind !== "device") {
      return sendErr(res, 400, "invalid_pair_kind", tMsg(locale, "kind 仅支持 agent 或 device", "kind must be agent or device"));
    }
    if (kind === "device" && !isCloudDevicesEnabled(env)) {
      return sendErr(
        res,
        403,
        "devices_disabled",
        tMsg(locale, "当前托管云默认关闭电脑配对，须由管理员启用 AH_CLOUD_ENABLE_DEVICES=1 后开放", "Device pairing is disabled by default; administrator must set AH_CLOUD_ENABLE_DEVICES=1")
      );
    }

    let nodeId = "";
    let role = "leader";
    let platform = "";
    let osInfo = "";
    let name = "";
    const summary = String(payload.summary || "").trim().slice(0, 500);

    if (kind === "agent") {
      platform = String(payload.platform || "muse").trim().toLowerCase();
      if (!ALLOWED_AGENT_PAIR_PLATFORMS.has(platform)) {
        return sendErr(
          res,
          400,
          "unsupported_pair_platform",
          tMsg(locale, `当前仅支持 Muse 走命令行配对（收到: ${platform}）；其他助手请使用 MCP OAuth 接入`, `Only Muse supports CLI pairing currently (got: ${platform}); use MCP OAuth for other assistants`)
        );
      }
      const rawNode = String(payload.node_id || payload.node || payload.agent_id || "muse").trim();
      nodeId = sanitizeSlug(rawNode, "");
      if (!nodeId || RESERVED_AGENT_IDS.has(nodeId) || !isValidAgentId(nodeId)) {
        return sendErr(res, 400, "invalid_agent_id", tMsg(locale, "Agent 节点 ID 格式不合法或为系统保留字", "Invalid or reserved agent node ID"));
      }
      const rawRole = String(payload.role || payload.agent_role || "leader").trim().toLowerCase();
      if (rawRole !== "leader" && rawRole !== "worker") {
        return sendErr(res, 400, "invalid_role", tMsg(locale, "Agent 角色仅支持 leader 或 worker", "Agent role must be leader or worker"));
      }
      role = rawRole;
      name = String(payload.name || (platform === "muse" && nodeId === "muse" ? "Muse" : nodeId)).trim().slice(0, 80);
    } else {
      const rawDev = String(payload.device_id || payload.node_id || payload.node || "").trim();
      nodeId = sanitizeSlug(rawDev, "");
      if (!nodeId || RESERVED_AGENT_IDS.has(nodeId) || !isValidAgentId(nodeId)) {
        return sendErr(res, 400, "invalid_device_id", tMsg(locale, "设备 ID 缺失、格式不合法或为系统保留字", "Missing, invalid, or reserved device ID"));
      }
      role = "device";
      platform = String(payload.platform || "").trim().slice(0, 40);
      osInfo = String(payload.os_info || "").trim().slice(0, 120);
      name = String(payload.name || nodeId).trim().slice(0, 80);
    }

    // 预检目标冲突（如尝试改已有 Agent 角色、撞控制端 ID 或 MCP 专属助手）
    const targetCheck = inspectExistingTarget(store, { kind, node_id: nodeId, role });
    if (targetCheck.conflictCode) {
      return sendErr(res, 409, targetCheck.conflictCode, tMsg(locale, targetCheck.conflictMsgZh, targetCheck.conflictMsgEn));
    }

    pruneExpiredSessions(db, tenantId, ts);
    const activeRow = db
      .prepare("SELECT COUNT(*) AS cnt FROM cloud_pair_sessions WHERE tenant_id = ? AND status = 'pending' AND expires_at > ?")
      .get(tenantId, ts);
    if (Number(activeRow?.cnt || 0) >= MAX_ACTIVE_PENDING_PER_TENANT) {
      return sendErr(
        res,
        429,
        "too_many_pending_pairs",
        tMsg(locale, "当前待确认的配对请求过多，请先在控制台处理或等待过期后再试", "Too many pending pairing requests; confirm or wait for existing ones to expire"),
        { retry_after: 30 },
        { "Retry-After": "30" }
      );
    }

    // 支持客户端 PKCE 风格提交 secret_hash（首选），也兼容未传时由服务端签发一次性 machine_secret
    let secretHash = "";
    let issuedMachineSecret = null;
    if (payload.secret_hash !== undefined && payload.secret_hash !== null && String(payload.secret_hash).trim() !== "") {
      const h = String(payload.secret_hash).trim().toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(h)) {
        return sendErr(res, 400, "invalid_secret_hash", tMsg(locale, "secret_hash 必须是 64 位十六进制 SHA-256 摘要", "secret_hash must be a 64-char hex SHA-256 digest"));
      }
      secretHash = h;
    } else {
      issuedMachineSecret = crypto.randomBytes(32).toString("base64url");
      secretHash = sha256Hex(issuedMachineSecret);
    }

    const pairId = `pair_${crypto.randomBytes(18).toString("base64url")}`;
    let userCode = "";
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate = generateUserCode();
      const dup = db
        .prepare("SELECT 1 FROM cloud_pair_sessions WHERE tenant_id = ? AND user_code = ? AND status IN ('pending', 'confirmed') AND expires_at > ?")
        .get(tenantId, candidate, ts);
      if (!dup) {
        userCode = candidate;
        break;
      }
    }
    if (!userCode) {
      return sendErr(res, 503, "code_generation_failed", tMsg(locale, "生成配对短码失败，请重试", "Failed to generate pairing code; please retry"));
    }

    const expiresAt = ts + effectiveTtlMs;
    const caps = sanitizeCapabilities(payload.capabilities);
    db.prepare(`
      INSERT INTO cloud_pair_sessions (
        id, tenant_id, tenant_slug, user_code, secret_hash, kind, node_id, name, role,
        platform, os_info, summary, capabilities_json, status, failed_attempts, created_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)
    `).run(
      pairId,
      tenantId,
      tenantSlug,
      userCode,
      secretHash,
      kind,
      nodeId,
      name,
      role,
      platform,
      osInfo,
      summary,
      JSON.stringify(caps),
      ts,
      expiresAt
    );

    const verificationUrl = tenantOrigin ? `${tenantOrigin}/_cloud/pair` : "/_cloud/pair";
    return sendJson(res, 201, {
      ok: true,
      pair_id: pairId,
      user_code: userCode,
      verification_url: verificationUrl,
      expires_at: expiresAt,
      expires_in: Math.round(effectiveTtlMs / 1000),
      poll_interval_sec: effectivePollSec,
      kind,
      node_id: nodeId,
      role,
      platform,
      ...(issuedMachineSecret ? { machine_secret: issuedMachineSecret } : {}),
    });
  }

  // ---- POST /_cloud/pair/confirm （本户机主确认或拒绝） ----
  if (method === "POST" && pathname === "/_cloud/pair/confirm") {
    const owner = typeof resolveOwner === "function" ? await resolveOwner(req) : null;
    if (!owner || !owner.authenticated || owner.kind !== "owner") {
      return sendErr(res, 401, "unauthorized", tMsg(locale, "请先登录你的中台账号", "Please sign in to your hub account first"));
    }
    if (!isOriginAllowed(req, tenantOrigin)) {
      return sendErr(res, 403, "invalid_origin", tMsg(locale, "请求来源不匹配，已拒绝操作", "Origin mismatch; request rejected"));
    }
    let parsedReq;
    try {
      parsedReq = await readRequestPayload(req);
    } catch (err) {
      return sendErr(res, err.statusCode || 400, err.code || "invalid_body", err.message);
    }
    const { body, isForm } = parsedReq;
    const expectedCsrf = String(owner.csrfToken || "").trim();
    const headerCsrf = String(req.headers?.["x-ah-csrf"] || "").trim();
    const formCsrf = isForm ? String(body.csrf_token || "").trim() : "";
    const providedCsrf = headerCsrf || formCsrf;
    if (!expectedCsrf || !providedCsrf || !timingSafeEqualStr(providedCsrf, expectedCsrf)) {
      return sendErr(res, 403, "invalid_csrf", tMsg(locale, "安全校验令牌无效，请刷新页面重试", "Invalid CSRF token; refresh and try again"));
    }

    const lim = rateLimiter.checkConfirm(ip, tenantId, ts);
    if (!lim.ok) {
      return sendErr(
        res,
        429,
        "rate_limited",
        tMsg(locale, "确认操作过于频繁，请稍后再试", "Too many confirmation attempts; please wait"),
        { retry_after: lim.retryAfterSec },
        { "Retry-After": String(lim.retryAfterSec) }
      );
    }

    pruneExpiredSessions(db, tenantId, ts);
    const pairId = String(body.pair_id || "").trim();
    const normCode = normalizeUserCode(body.user_code || body.code || "");
    const actionRaw = String(body.action || "approve").trim().toLowerCase();
    const isCancel = actionRaw === "cancel" || actionRaw === "reject" || actionRaw === "deny";
    if (!isCancel && actionRaw !== "approve" && actionRaw !== "confirm") {
      return sendErr(res, 400, "invalid_action", tMsg(locale, "action 仅支持 approve 或 cancel", "action must be approve or cancel"));
    }

    let row = null;
    if (pairId) {
      row = db.prepare("SELECT * FROM cloud_pair_sessions WHERE id = ? AND tenant_id = ?").get(pairId, tenantId);
    } else if (normCode) {
      row = db
        .prepare("SELECT * FROM cloud_pair_sessions WHERE tenant_id = ? AND user_code = ? ORDER BY created_at DESC LIMIT 1")
        .get(tenantId, normCode);
    } else {
      return sendErr(res, 400, "missing_pair_id", tMsg(locale, "缺少 pair_id 或 user_code", "Missing pair_id or user_code"));
    }
    if (!row) {
      return sendErr(res, 404, "pair_not_found", tMsg(locale, "未找到本户对应的配对请求", "Pairing request not found for this hub"));
    }
    if (normCode && row.user_code !== normCode) {
      return sendErr(res, 409, "pair_mismatch", tMsg(locale, "配对短码与请求不匹配", "Pairing code does not match request"));
    }
    if (body.expected_role !== undefined && String(body.expected_role).trim() !== row.role) {
      return sendErr(res, 409, "pair_mismatch", tMsg(locale, "配对角色与核对信息不一致，已拒绝", "Role mismatch; pairing rejected"));
    }
    if (body.expected_node_id !== undefined && String(body.expected_node_id).trim() !== row.node_id) {
      return sendErr(res, 409, "pair_mismatch", tMsg(locale, "节点标识与核对信息不一致，已拒绝", "Node ID mismatch; pairing rejected"));
    }
    if (body.expected_kind !== undefined && String(body.expected_kind).trim() !== row.kind) {
      return sendErr(res, 409, "pair_mismatch", tMsg(locale, "接入类型与核对信息不一致，已拒绝", "Kind mismatch; pairing rejected"));
    }
    // 禁止通过 confirm 改写角色或节点名
    if (body.role !== undefined && String(body.role).trim() !== row.role) {
      return sendErr(res, 409, "role_change_forbidden", tMsg(locale, "确认阶段不允许更改配对角色", "Role cannot be changed during confirmation"));
    }

    if (row.status === "expired" || ts >= Number(row.expires_at)) {
      if (row.status === "pending" || row.status === "confirmed") {
        db.prepare("UPDATE cloud_pair_sessions SET status = 'expired' WHERE id = ? AND tenant_id = ?").run(row.id, tenantId);
      }
      return sendErr(res, 410, "pair_expired", tMsg(locale, "配对请求已过期", "Pairing request has expired"));
    }
    if (row.status === "canceled") {
      return sendErr(res, 410, "pair_canceled", tMsg(locale, "配对请求已取消", "Pairing request was already canceled"));
    }
    if (row.status !== "pending") {
      return sendErr(res, 409, "pair_already_processed", tMsg(locale, "配对请求已被处理", "Pairing request has already been processed"));
    }

    if (isCancel) {
      const upd = db
        .prepare("UPDATE cloud_pair_sessions SET status = 'canceled', decided_at = ?, decided_by = ? WHERE id = ? AND tenant_id = ? AND status = 'pending'")
        .run(ts, String(owner.id || "owner"), row.id, tenantId);
      if (upd.changes !== 1) {
        return sendErr(res, 409, "pair_already_processed", tMsg(locale, "配对状态已变更", "Pairing state already changed"));
      }
      return sendJson(res, 200, { ok: true, status: "canceled", pair_id: row.id });
    }

    if (row.kind === "device" && !isCloudDevicesEnabled(env)) {
      return sendErr(res, 403, "devices_disabled", tMsg(locale, "当前云端未开启电脑配对", "Device pairing is currently disabled"));
    }
    const target = inspectExistingTarget(store, row);
    if (target.conflictCode) {
      return sendErr(res, 409, target.conflictCode, tMsg(locale, target.conflictMsgZh, target.conflictMsgEn));
    }

    const upd = db
      .prepare(
        "UPDATE cloud_pair_sessions SET status = 'confirmed', decided_at = ?, decided_by = ? WHERE id = ? AND tenant_id = ? AND status = 'pending' AND expires_at > ?"
      )
      .run(ts, String(owner.id || "owner"), row.id, tenantId, ts);
    if (upd.changes !== 1) {
      return sendErr(res, 409, "pair_already_processed", tMsg(locale, "配对请求已被处理或已过期", "Pairing request was already processed or expired"));
    }

    return sendJson(res, 200, {
      ok: true,
      status: "confirmed",
      pair_id: row.id,
      kind: row.kind,
      node_id: row.node_id,
      role: row.role,
    });
  }

  // ---- POST /_cloud/pair/cancel （原机器主动取消未完成配对） ----
  if (method === "POST" && pathname === "/_cloud/pair/cancel") {
    let payload;
    try {
      payload = (await readRequestPayload(req)).body;
    } catch (err) {
      return sendErr(res, err.statusCode || 400, err.code || "invalid_body", err.message);
    }
    const pairId = String(payload.pair_id || "").trim();
    const secret = String(payload.machine_secret || "").trim();
    if (!pairId || !secret) {
      return sendErr(res, 400, "missing_pair_credentials", tMsg(locale, "缺少 pair_id 或 machine_secret", "Missing pair_id or machine_secret"));
    }
    const row = db.prepare("SELECT * FROM cloud_pair_sessions WHERE id = ? AND tenant_id = ?").get(pairId, tenantId);
    if (!row) {
      return sendErr(res, 404, "pair_not_found", tMsg(locale, "配对请求不存在", "Pairing request not found"));
    }
    if (!timingSafeEqualStr(sha256Hex(secret), row.secret_hash)) {
      return sendErr(res, 401, "invalid_pair_secret", tMsg(locale, "配对校验密钥不正确", "Invalid pairing secret"));
    }
    db.prepare(
      "UPDATE cloud_pair_sessions SET status = 'canceled', decided_at = ?, decided_by = 'machine' WHERE id = ? AND tenant_id = ? AND status IN ('pending', 'confirmed')"
    ).run(ts, pairId, tenantId);
    return sendJson(res, 200, { ok: true, status: "canceled", pair_id: pairId });
  }

  // ---- POST /_cloud/pair/exchange （原机器凭私有随机值单次兑换令牌） ----
  if (method === "POST" && pathname === "/_cloud/pair/exchange") {
    let payload;
    try {
      payload = (await readRequestPayload(req)).body;
    } catch (err) {
      return sendErr(res, err.statusCode || 400, err.code || "invalid_body", err.message);
    }
    const pairId = String(payload.pair_id || "").trim();
    const machineSecret = String(payload.machine_secret || "").trim();
    if (!pairId || !machineSecret) {
      return sendErr(res, 400, "missing_pair_credentials", tMsg(locale, "缺少 pair_id 或 machine_secret", "Missing pair_id or machine_secret"));
    }

    const lim = rateLimiter.checkExchange(ip, pairId, ts, minPollIntervalMs);
    if (!lim.ok) {
      return sendErr(
        res,
        429,
        "rate_limited",
        tMsg(locale, "轮询过于频繁，请按建议间隔重试", "Polling too frequently; respect poll_interval_sec"),
        { retry_after: lim.retryAfterSec },
        { "Retry-After": String(lim.retryAfterSec) }
      );
    }

    const row = db.prepare("SELECT * FROM cloud_pair_sessions WHERE id = ? AND tenant_id = ?").get(pairId, tenantId);
    if (!row) {
      return sendErr(res, 404, "pair_not_found", tMsg(locale, "配对请求不存在或不属于该中台", "Pairing request not found on this hub"));
    }

    if (!timingSafeEqualStr(sha256Hex(machineSecret), row.secret_hash)) {
      const nextFails = Number(row.failed_attempts || 0) + 1;
      if (nextFails >= MAX_FAILED_SECRET_ATTEMPTS) {
        db.prepare(
          "UPDATE cloud_pair_sessions SET failed_attempts = ?, status = 'canceled', decided_at = ?, decided_by = 'security_lockout' WHERE id = ? AND tenant_id = ? AND status IN ('pending', 'confirmed')"
        ).run(nextFails, ts, pairId, tenantId);
      } else {
        db.prepare("UPDATE cloud_pair_sessions SET failed_attempts = ? WHERE id = ? AND tenant_id = ?").run(
          nextFails,
          pairId,
          tenantId
        );
      }
      return sendErr(res, 401, "invalid_pair_secret", tMsg(locale, "机器配对私有密钥不正确", "Invalid machine pairing secret"));
    }

    if (row.status === "exchanged" || row.status === "exchanging") {
      return sendErr(
        res,
        410,
        "pair_already_exchanged",
        tMsg(locale, "该配对码已兑换并作废；如未收到凭据，请撤销旧凭据后重新发起配对", "This pairing code was already redeemed; revoke old credentials and start a new pairing if needed")
      );
    }
    if (row.status === "canceled") {
      return sendErr(res, 410, "pair_canceled", tMsg(locale, "该配对请求已被取消或拒绝", "This pairing request was canceled or rejected"));
    }
    if (row.status === "expired" || ts >= Number(row.expires_at)) {
      if (row.status === "pending" || row.status === "confirmed") {
        db.prepare("UPDATE cloud_pair_sessions SET status = 'expired' WHERE id = ? AND tenant_id = ?").run(pairId, tenantId);
      }
      return sendErr(res, 410, "pair_expired", tMsg(locale, "配对请求已过期，请重新发起", "Pairing request expired; please start again"));
    }
    if (row.status === "pending") {
      return sendJson(res, 202, {
        ok: true,
        status: "pending",
        pair_id: pairId,
        poll_interval_sec: effectivePollSec,
        expires_at: row.expires_at,
      });
    }
    if (row.status !== "confirmed") {
      return sendErr(res, 410, "pair_canceled", tMsg(locale, "配对请求已失效", "Pairing request is no longer valid"));
    }

    if (row.kind === "device" && !isCloudDevicesEnabled(env)) {
      return sendErr(res, 403, "devices_disabled", tMsg(locale, "当前云端未开启电脑配对", "Device pairing is disabled"));
    }
    if (!store) {
      return sendErr(res, 503, "runtime_unavailable", tMsg(locale, "租户运行时未就绪", "Tenant runtime is not ready"));
    }

    // 平台库原子抢占单次兑换权：并发抢兑只有 1 个请求能获得 changes === 1
    const claim = db
      .prepare(
        "UPDATE cloud_pair_sessions SET status = 'exchanging', exchanged_at = ? WHERE id = ? AND tenant_id = ? AND status = 'confirmed' AND expires_at > ?"
      )
      .run(ts, pairId, tenantId, ts);
    if (claim.changes !== 1) {
      return sendErr(
        res,
        410,
        "pair_already_exchanged",
        tMsg(locale, "配对凭据已被消费，拒绝重复兑换", "Pairing credentials were already redeemed")
      );
    }

    let issued;
    try {
      // 同一租户库事务内消费幂等记录并签发长期令牌（幂等表只写非敏感元数据，绝不落盘明文令牌）
      issued = store.transaction(() => {
        const dup = store.getIdempotency("cloud_pair_exchange", pairId);
        if (dup) {
          const err = new Error(tMsg(locale, "该配对请求已在本户兑换过", "This pairing request was already redeemed in this hub"));
          err.statusCode = 410;
          err.code = "pair_already_exchanged";
          throw err;
        }
        const target = inspectExistingTarget(store, row);
        if (target.conflictCode) {
          const err = new Error(tMsg(locale, target.conflictMsgZh, target.conflictMsgEn));
          err.statusCode = 409;
          err.code = target.conflictCode;
          throw err;
        }

        let token = "";
        let agent = null;
        let device = null;
        if (row.kind === "agent") {
          const existing = store.getAgent(row.node_id);
          if (existing) {
            const rotated = store.rotateAgentToken(row.node_id);
            token = rotated.token;
            const meta = {
              ...(rotated.agent.metadata || {}),
              hosted: true,
              paired_at: ts,
            };
            agent = store.updateAgent(row.node_id, {
              name: row.name || existing.name,
              ...(row.summary ? { summary: row.summary } : {}),
              transport: "longpoll",
              enabled: true,
              metadata: meta,
            });
          } else {
            const tpl = findTemplate("", row.platform || "muse", { locale });
            const created = store.createAgent({
              id: row.node_id,
              kind: "independent",
              name: row.name || row.node_id,
              role: row.role,
              platform: row.platform || "muse",
              summary: row.summary || tpl?.summary_hint || "",
              transport: "longpoll",
              poll_interval_min: 2,
              enabled: true,
              issueToken: true,
              metadata: { hosted: true, paired_at: ts },
            });
            agent = created.agent;
            token = created.token;
          }
          runtime?.oauthService?.clearGraceCacheForActor?.(row.node_id);
        } else {
          const upserted = store.upsertDevice({
            id: row.node_id,
            name: row.name || row.node_id,
            platform: row.platform || "",
            os_info: row.os_info || "",
            transport: "longpoll",
            summary: row.summary || "",
            enabled: true,
            issueToken: true,
          });
          device = upserted.device;
          token = upserted.token;
        }

        store.saveIdempotency(
          "cloud_pair_exchange",
          pairId,
          {
            kind: row.kind,
            node_id: row.node_id,
            role: row.role,
            exchanged_at: ts,
          },
          ts
        );
        return { token, agent, device };
      });
    } catch (err) {
      // 租户事务回滚后作废本次配对，防止反复重试绕过冲突校验
      db.prepare("UPDATE cloud_pair_sessions SET status = 'canceled', decided_at = ? WHERE id = ? AND tenant_id = ?").run(
        ts,
        pairId,
        tenantId
      );
      return sendErr(res, err.statusCode || 500, err.code || "exchange_failed", err.message || "Exchange failed");
    }

    db.prepare(
      "UPDATE cloud_pair_sessions SET status = 'exchanged', exchanged_at = ? WHERE id = ? AND tenant_id = ? AND status = 'exchanging'"
    ).run(ts, pairId, tenantId);

    const hubUrl = String(tenantOrigin || runtime?.publicUrl || runtime?.url || "").replace(/\/+$/, "");
    return sendJson(res, 200, {
      ok: true,
      status: "exchanged",
      kind: row.kind,
      hosted: true,
      hub_url: hubUrl,
      tenant_id: tenantId,
      tenant_slug: tenantSlug,
      node_id: row.node_id,
      ...(row.kind === "agent"
        ? {
            agent_id: row.node_id,
            agent_role: row.role,
            platform: row.platform || "muse",
            agent: issued.agent,
          }
        : {
            device_id: row.node_id,
            device: issued.device,
          }),
      token: issued.token,
    });
  }

  return sendErr(res, 404, "not_found", tMsg(locale, "配对接口不存在", "Pairing endpoint not found"));
}
