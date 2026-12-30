// 零依赖安全公网 HTTPS 出站内核（供 http-check 与 mcp-events 共享）。
// 核心保障：
// 1. 仅允许 https://，拒绝内嵌凭据、控制字符、保留主机名、私网/回环/链路本地/CGNAT/多播等非公网 IPv4 & 128-bit IPv6；
// 2. 无代理时通过自定义 lookup 强制绑定已验证公网 IP 直连（agent: false + 保留原域名 TLS SNI 与证书校验），杜绝 DNS Rebinding TOCTOU；
// 3. 代理模式下通过零依赖 HTTP CONNECT 隧道出网，支持 connectHost 绑定已验证公网 IP，禁止所有 HTTP 3xx 重定向并强制超时与响应体上限。

import dns from "node:dns/promises";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { makeHttpError } from "./errors.mjs";

export const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata.goog",
  "169.254.169.254",
  "100.100.100.200",
]);

export const FALLBACK_CONNECT_ERROR_CODES = new Set([
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ECONNREFUSED",
  "EADDRNOTAVAIL",
  "ETIMEDOUT",
]);

export const HOSTED_EGRESS_DEFAULT_TIMEOUT_MS = 8_000;
export const HOSTED_EGRESS_MAX_TIMEOUT_MS = 10_000;
export const HOSTED_EGRESS_DEFAULT_MAX_BODY_BYTES = 32 * 1024;
export const HOSTED_EGRESS_MAX_BODY_BYTES = 64 * 1024;
export const HOSTED_EGRESS_DEFAULT_MAX_CONCURRENT = 4;
export const HOSTED_EGRESS_MAX_CONCURRENT = 8;
export const HOSTED_EGRESS_DEFAULT_MAX_QUEUED = 16;
export const HOSTED_EGRESS_MAX_QUEUED = 32;

// 托管公网出站并发与排队有界限流器（可单实例独立使用，也可按租户在 Webhook / Notifier 间共享）。
export class EgressConcurrencyLimiter {
  constructor({
    maxConcurrent = HOSTED_EGRESS_DEFAULT_MAX_CONCURRENT,
    maxQueued = HOSTED_EGRESS_DEFAULT_MAX_QUEUED,
    hosted = false,
  } = {}) {
    const rawConc = Math.max(1, Math.trunc(Number(maxConcurrent) || HOSTED_EGRESS_DEFAULT_MAX_CONCURRENT));
    const rawQueue = Math.max(0, Math.trunc(Number(maxQueued ?? HOSTED_EGRESS_DEFAULT_MAX_QUEUED)));
    this.maxConcurrent = hosted ? Math.min(rawConc, HOSTED_EGRESS_MAX_CONCURRENT) : rawConc;
    this.maxQueued = hosted ? Math.min(rawQueue, HOSTED_EGRESS_MAX_QUEUED) : rawQueue;
    this._active = 0;
    this._queue = [];
  }

  getStats() {
    return {
      active: this._active,
      queued: this._queue.length,
      maxConcurrent: this.maxConcurrent,
      maxQueued: this.maxQueued,
    };
  }

  acquire(signal = null) {
    if (signal?.aborted) {
      const err = new Error("出站请求已取消");
      err.name = "AbortError";
      err.code = "CANCELLED_BY_CALLER";
      return Promise.reject(err);
    }
    const makeRelease = () => {
      let done = false;
      return () => {
        if (done) return;
        done = true;
        this._active = Math.max(0, this._active - 1);
        this._drainNext();
      };
    };
    if (this._active < this.maxConcurrent) {
      this._active += 1;
      return Promise.resolve(makeRelease());
    }
    if (this._queue.length >= this.maxQueued) {
      return Promise.reject(
        makeHttpError("公网出站并发已达上限，请稍后重试", 429, "egress_concurrency_limited")
      );
    }
    return new Promise((resolve, reject) => {
      const entry = {
        resolve: () => {
          cleanup();
          this._active += 1;
          resolve(makeRelease());
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
      };
      const onAbort = () => {
        const idx = this._queue.indexOf(entry);
        if (idx >= 0) this._queue.splice(idx, 1);
        const err = new Error("出站请求等待并发槽位超时或已取消");
        err.name = "AbortError";
        err.code = "CANCELLED_BY_CALLER";
        entry.reject(err);
      };
      const cleanup = () => {
        if (signal) signal.removeEventListener("abort", onAbort);
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      this._queue.push(entry);
    });
  }

  _drainNext() {
    while (this._active < this.maxConcurrent && this._queue.length > 0) {
      const next = this._queue.shift();
      if (next) next.resolve();
    }
  }

  async run(fn, { signal = null } = {}) {
    const release = await this.acquire(signal);
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export function parseIpv4Octets(ip) {
  const parts = String(ip || "").split(".");
  if (parts.length !== 4) return null;
  const nums = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

export function isFakeIpV4(ip) {
  const o = parseIpv4Octets(ip);
  return Boolean(o && o[0] === 198 && (o[1] === 18 || o[1] === 19));
}

function isForbiddenIpv4(ip, { allowFakeIp = false } = {}) {
  const o = parseIpv4Octets(ip);
  if (!o) return true;
  const [a, b, c] = o;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / 含阿里云元数据 100.100.100.200)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / 云元数据)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 (6to4 Relay)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return !allowFakeIp; // 198.18.0.0/15 (Benchmarking / Clash fake-IP)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // multicast & reserved
  return false;
}

// 将任意合法 IPv6（含非压缩形式、:: 省略、尾部混合 IPv4）规范展开为 8 个 16-bit 整数
function parseIpv6Hextets(raw) {
  let s = String(raw || "").trim().toLowerCase();
  const lastColon = s.lastIndexOf(":");
  if (lastColon >= 0 && s.slice(lastColon + 1).includes(".")) {
    const octets = parseIpv4Octets(s.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    s = `${s.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const parsePart = (part) => {
    if (!part) return [];
    const items = part.split(":");
    const out = [];
    for (const item of items) {
      if (!/^[0-9a-f]{1,4}$/.test(item)) return null;
      out.push(parseInt(item, 16));
    }
    return out;
  };
  const left = parsePart(halves[0]);
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parsePart(halves[1]);
  if (!right) return null;
  const fill = 8 - left.length - right.length;
  if (fill < 1) return null;
  return [...left, ...new Array(fill).fill(0), ...right];
}

function isForbiddenIpv6(raw, { allowFakeIp = false } = {}) {
  const h = parseIpv6Hextets(raw);
  if (!h) return true;
  const [h0, h1, h2, h3, h4, h5, h6, h7] = h;
  // ::/96（涵盖 ::、::1 以及已弃用的 IPv4-compatible ::a.b.c.d）
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return true;
  // ::ffff:0:0/96（IPv4-mapped IPv6，按内嵌 IPv4 校验）
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    const v4 = `${(h6 >> 8) & 0xff}.${h6 & 0xff}.${(h7 >> 8) & 0xff}.${h7 & 0xff}`;
    return isForbiddenIpv4(v4, { allowFakeIp });
  }
  // ::ffff:0:0:0/96（IPv4-translated）
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) return true;
  // 64:ff9b::/96 与 64:ff9b:1::/48（NAT64）
  if (h0 === 0x0064 && h1 === 0xff9b && ((h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) || h2 === 1)) return true;
  // 100::/64（Discard）
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true;
  // 2001::/23（IETF Protocol Assignments，含 Teredo 2001::/32）与 2001:db8::/32（Documentation）
  if (h0 === 0x2001 && ((h1 & 0xfe00) === 0x0000 || h1 === 0x0db8)) return true;
  // 2002::/16（6to4）
  if (h0 === 0x2002) return true;
  // 3fff::/20（RFC 9637 Documentation）
  if (h0 === 0x3fff && (h1 & 0xf000) === 0x0000) return true;
  // fc00::/7（ULA 私网）
  if ((h0 & 0xfe00) === 0xfc00) return true;
  // fe80::/10（Link-Local）与 fec0::/10（已弃用 Site-Local）
  if ((h0 & 0xffc0) === 0xfe80 || (h0 & 0xffc0) === 0xfec0) return true;
  // ff00::/8（Multicast）
  if ((h0 & 0xff00) === 0xff00) return true;
  return false;
}

export function isForbiddenIp(rawIp, { allowFakeIp = false } = {}) {
  const cleaned = String(rawIp || "")
    .trim()
    .replace(/^\[|\]$/g, "")
    .split("%")[0]
    .toLowerCase();
  const ver = net.isIP(cleaned);
  if (ver === 4) return isForbiddenIpv4(cleaned, { allowFakeIp });
  if (ver === 6) return isForbiddenIpv6(cleaned, { allowFakeIp });
  return true;
}

function parseNoProxyEntry(entry) {
  const s = String(entry || "").trim().toLowerCase();
  if (!s) return null;
  if (s === "*") return { wildcard: true, host: "", port: null };
  // 支持 [ipv6]:port、[ipv6]、host:port、.domain.com:port、domain.com 与纯 IPv6 字面量
  if (s.startsWith("[")) {
    const closeIdx = s.indexOf("]");
    if (closeIdx <= 1) return null;
    const host = s.slice(1, closeIdx);
    const rest = s.slice(closeIdx + 1);
    if (!rest) return { wildcard: false, host, port: null };
    if (!rest.startsWith(":")) return null;
    const portStr = rest.slice(1);
    if (!/^\d+$/.test(portStr)) return null;
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { wildcard: false, host, port };
  }
  const firstColon = s.indexOf(":");
  const lastColon = s.lastIndexOf(":");
  if (firstColon !== -1 && firstColon === lastColon) {
    const hostPart = s.slice(0, firstColon).replace(/^\./, "").replace(/\.+$/, "");
    const portStr = s.slice(firstColon + 1);
    if (!hostPart || !/^\d+$/.test(portStr)) return null;
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { wildcard: false, host: hostPart, port };
  }
  // 多个冒号视为无端口纯 IPv6 字面量；无冒号视为普通主机/域名后缀
  const host = s.replace(/^\./, "").replace(/\.+$/, "");
  if (!host) return null;
  return { wildcard: false, host, port: null };
}

function isNoProxyHost(host, noProxyRaw, targetPort = 443) {
  const list = String(noProxyRaw || "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  if (!list.length) return false;
  const target = String(host || "").replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  const effPort = Number(targetPort || 443);
  for (const rawEntry of list) {
    const parsed = parseNoProxyEntry(rawEntry);
    if (!parsed) continue;
    if (parsed.wildcard) return true;
    if (parsed.port !== null && parsed.port !== effPort) continue;
    if (target === parsed.host || target.endsWith(`.${parsed.host}`)) return true;
  }
  return false;
}

function pickFirstNonBlankEnv(env, keys) {
  for (const k of keys) {
    const v = env?.[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

export function inspectHttpsProxySetting(targetHost, env = process.env, targetPort = 443) {
  const raw = pickFirstNonBlankEnv(env, ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]);
  if (!raw) return { state: "none", proxyUrl: null, reason: "" };
  const noProxyRaw = pickFirstNonBlankEnv(env, ["NO_PROXY", "no_proxy"]);
  if (isNoProxyHost(targetHost, noProxyRaw, targetPort)) {
    return { state: "bypassed", proxyUrl: null, reason: "no_proxy" };
  }
  let u;
  try {
    u = new URL(raw);
  } catch {
    return { state: "invalid", proxyUrl: null, reason: "invalid_proxy_url" };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return { state: "invalid", proxyUrl: null, reason: "unsupported_proxy_protocol" };
  }
  if (!u.hostname) {
    return { state: "invalid", proxyUrl: null, reason: "invalid_proxy_url" };
  }
  // 提前校验代理凭据百分号编码，防止在异步 socket connect 回调中抛出未捕获 URIError 导致进程退出
  if (u.username || u.password) {
    try {
      decodeURIComponent(u.username);
      decodeURIComponent(u.password);
    } catch {
      return { state: "invalid", proxyUrl: null, reason: "invalid_proxy_credentials" };
    }
  }
  return { state: "proxy", proxyUrl: u, reason: "" };
}

export function resolveHttpsProxyUrl(targetHost, env = process.env, targetPort = 443) {
  const info = inspectHttpsProxySetting(targetHost, env, targetPort);
  return info.state === "proxy" ? info.proxyUrl : null;
}

export function assertStaticSafeHttpsUrl(
  rawUrl,
  {
    hosted = false,
    allowLoopback = false,
    allowedPorts = null,
    forbidFragment = false,
    urlLabel = "前置检查 URL",
    errorCode = "invalid_check_url",
  } = {}
) {
  // 托管模式硬锁：仅允许 https:// + 443，严禁回环例外与片段标识符，调用方参数不得放宽。
  const effAllowLoopback = hosted ? false : Boolean(allowLoopback);
  const effAllowedPorts = hosted ? new Set([443]) : allowedPorts;
  const effForbidFragment = hosted ? true : Boolean(forbidFragment);
  const s = String(rawUrl || "").trim();
  if (!s) throw makeHttpError(`${urlLabel}不能为空`, 400, errorCode);
  if (/[\r\n\0]/.test(s)) {
    throw makeHttpError(`${urlLabel}包含非法控制字符`, 400, errorCode);
  }
  if (effForbidFragment && s.includes("#")) {
    throw makeHttpError(`${urlLabel}不允许包含片段标识符 #`, 400, errorCode);
  }
  let u;
  try {
    u = new URL(s);
  } catch {
    throw makeHttpError(`${urlLabel}格式无效`, 400, errorCode);
  }
  if (u.protocol !== "https:") {
    throw makeHttpError("安全策略仅允许 https:// 公网目标", 400, "ssrf_blocked");
  }
  if (u.username || u.password) {
    throw makeHttpError(`${urlLabel}不允许内嵌用户名或密码`, 400, errorCode);
  }
  const effectivePort = u.port ? Number(u.port) : 443;
  if (
    !effAllowLoopback &&
    effAllowedPorts &&
    ((effAllowedPorts instanceof Set && !effAllowedPorts.has(effectivePort)) ||
      (Array.isArray(effAllowedPorts) && !effAllowedPorts.includes(effectivePort)))
  ) {
    throw makeHttpError(`安全策略禁止访问非常规端口: ${effectivePort}`, 400, "ssrf_blocked");
  }
  // 剥离 FQDN 尾部点（如 localhost. / metadata.google.internal.）防止静态白名单绕过
  const rawHost = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const host = rawHost.replace(/\.+$/, "");
  if (!host) throw makeHttpError(`${urlLabel}缺少主机名`, 400, errorCode);
  if (!effAllowLoopback) {
    if (
      BLOCKED_HOSTNAMES.has(host) ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal")
    ) {
      throw makeHttpError(`安全策略禁止访问内网或保留主机: ${host}`, 400, "ssrf_blocked");
    }
    if (net.isIP(host) && isForbiddenIp(host)) {
      throw makeHttpError(`安全策略禁止访问私网、回环或保留 IP: ${host}`, 400, "ssrf_blocked");
    }
  }
  return { url: u.toString(), host, port: effectivePort };
}

export async function resolvePublicHttpsTarget(
  rawUrl,
  {
    hosted = false,
    lookupFn = null,
    env = process.env,
    allowFakeIp = null,
    allowLoopback = false,
    allowedPorts = null,
    forbidFragment = false,
    urlLabel = "前置检查 URL",
    errorCode = "invalid_check_url",
    fakeIpErrorMessage = null,
    fakeIpErrorCode = "ssrf_blocked",
    inheritHttpCheckFakeIpEnv = true,
  } = {}
) {
  const effAllowLoopback = hosted ? false : Boolean(allowLoopback);
  const effAllowedPorts = hosted ? new Set([443]) : allowedPorts;
  const effForbidFragment = hosted ? true : Boolean(forbidFragment);
  const { url, host, port } = assertStaticSafeHttpsUrl(rawUrl, {
    hosted,
    allowLoopback: effAllowLoopback,
    allowedPorts: effAllowedPorts,
    forbidFragment: effForbidFragment,
    urlLabel,
    errorCode,
  });
  const literalVer = net.isIP(host);
  if (literalVer) {
    const single = { address: host, family: literalVer };
    return {
      url,
      host,
      port,
      address: single.address,
      family: single.family,
      addresses: [single],
      usedFakeIp: isFakeIpV4(host),
    };
  }
  const resolver = typeof lookupFn === "function" ? lookupFn : (h, opts) => dns.lookup(h, opts);
  let records;
  try {
    records = await resolver(host, { all: true, verbatim: true });
  } catch (err) {
    throw makeHttpError(`DNS 解析失败 (${host}): ${err?.message || err}`, 400, "ssrf_dns_failed");
  }
  const list = Array.isArray(records) ? records : records ? [records] : [];
  if (!list.length) {
    throw makeHttpError(`DNS 未返回有效地址: ${host}`, 400, "ssrf_dns_failed");
  }
  const fakeIpOk = hosted
    ? false
    : typeof allowFakeIp === "boolean"
      ? allowFakeIp
      : inheritHttpCheckFakeIpEnv
        ? ["1", "true", "yes"].includes(String(env?.AH_HTTP_CHECK_ALLOW_FAKE_IP || "").trim().toLowerCase())
        : false;
  const valid = [];
  let usedFakeIp = false;
  for (const rec of list) {
    const addr = typeof rec === "string" ? rec : rec?.address;
    if (!addr) {
      throw makeHttpError(`安全策略拦截：${host} 解析到无效地址`, 400, "ssrf_blocked");
    }
    const isFake = isFakeIpV4(addr);
    if (isFake) usedFakeIp = true;
    if (!effAllowLoopback && isForbiddenIp(addr, { allowFakeIp: fakeIpOk })) {
      if (isFake) {
        throw makeHttpError(
          fakeIpErrorMessage ||
            `安全策略拦截：${host} 解析到 198.18.x.x（常见于 Clash/Surge fake-IP 代理），请配置 HTTPS_PROXY 环境变量或设置 AH_HTTP_CHECK_ALLOW_FAKE_IP=1`,
          400,
          fakeIpErrorCode
        );
      }
      throw makeHttpError(`安全策略拦截：${host} 解析到非公网地址`, 400, "ssrf_blocked");
    }
    valid.push({ address: addr, family: net.isIP(addr) || rec?.family || 4 });
  }
  // 优先选择 IPv4（避免纯 IPv4 网络在 AAAA 优先时 ENETUNREACH），并保留全部合法记录供连接回退
  const addresses = [
    ...valid.filter((r) => r.family === 4),
    ...valid.filter((r) => r.family !== 4),
  ];
  return {
    url,
    host,
    port,
    address: addresses[0].address,
    family: addresses[0].family,
    addresses,
    usedFakeIp,
  };
}

export function executeNodeHttpsRequest(
  reqOptions,
  { body, maxBodyBytes, ignoreBody = false, discardBodyOnNon2xx = false, discardRedirects = false } = {}
) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settleResolve = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const settleReject = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const req = https.request(reqOptions, (res) => {
      const status = Number(res.statusCode || 0);
      const isRedirect = status >= 300 && status < 400;
      const shouldDiscard =
        ignoreBody ||
        (discardRedirects && isRedirect) ||
        (discardBodyOnNon2xx && (status < 200 || status >= 300));
      if (shouldDiscard) {
        res.on("error", () => {});
        settleResolve({ status, text: "", headers: res.headers, bodyTruncated: true });
        res.destroy();
        return;
      }
      const cl = Number(res.headers["content-length"] || 0);
      if (Number.isFinite(cl) && cl > maxBodyBytes) {
        const err = new Error(`响应体超过上限 (${maxBodyBytes} 字节)`);
        err.code = "response_body_too_large";
        err.httpStatus = status;
        res.on("error", () => {});
        settleReject(err);
        res.destroy();
        return;
      }
      const chunks = [];
      let total = 0;
      res.on("data", (chunk) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.byteLength;
        if (total > maxBodyBytes) {
          const err = new Error(`响应体超过上限 (${maxBodyBytes} 字节)`);
          err.code = "response_body_too_large";
          err.httpStatus = status;
          res.on("error", () => {});
          settleReject(err);
          res.destroy();
          return;
        }
        chunks.push(buf);
      });
      res.on("end", () => {
        settleResolve({ status, text: Buffer.concat(chunks).toString("utf8"), headers: res.headers });
      });
      res.on("error", (err) => {
        settleReject(err);
      });
    });
    req.on("error", (err) => {
      settleReject(err);
    });
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

// 绑定已校验公网 IP 直连的 HTTPS 请求（agent: false），消除 DNS Rebinding TOCTOU。
export function pinnedHttpsRequest({
  url,
  address,
  family,
  method,
  headers,
  body,
  signal,
  maxBodyBytes,
  ignoreBody = false,
  discardBodyOnNon2xx = false,
  discardRedirects = false,
  tlsOptions = null,
}) {
  const u = new URL(url);
  const cleanHost = u.hostname.replace(/^\[|\]$/g, "");
  return executeNodeHttpsRequest(
    {
      protocol: "https:",
      hostname: u.hostname,
      port: u.port ? Number(u.port) : 443,
      path: `${u.pathname}${u.search}`,
      method,
      headers,
      agent: false,
      ...(net.isIP(cleanHost) ? {} : { servername: cleanHost }),
      ...(tlsOptions && typeof tlsOptions === "object" ? tlsOptions : {}),
      lookup: (_hostname, opts, cb) => {
        const callback = typeof opts === "function" ? opts : cb;
        if (opts && typeof opts === "object" && opts.all) {
          callback(null, [{ address, family }]);
        } else {
          callback(null, address, family);
        }
      },
      signal,
    },
    { body, maxBodyBytes, ignoreBody, discardBodyOnNon2xx, discardRedirects }
  );
}

// 零依赖 HTTP CONNECT 隧道：支持直连代理或按已验证公网 IP（connectHost）建隧道，同时保留原域名 SNI 与证书校验。
export function openProxyConnectSocket({
  proxyUrl,
  targetHost,
  targetPort,
  signal,
  timeoutMessage = "HTTPS 请求超时",
}) {
  return new Promise((resolve, reject) => {
    const proxyHost = proxyUrl.hostname.replace(/^\[|\]$/g, "");
    const proxyPort = proxyUrl.port ? Number(proxyUrl.port) : (proxyUrl.protocol === "https:" ? 443 : 80);
    const rawSock =
      proxyUrl.protocol === "https:"
        ? tls.connect({ host: proxyHost, port: proxyPort, servername: proxyHost })
        : net.connect({ host: proxyHost, port: proxyPort });

    const connectHostFmt =
      net.isIP(targetHost) === 6 && !String(targetHost).startsWith("[")
        ? `[${targetHost}]`
        : targetHost;

    let settled = false;
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      rawSock.destroy();
      reject(err);
    };
    const onAbort = () => {
      const err = new Error(timeoutMessage);
      err.name = "AbortError";
      finishErr(err);
    };
    let headerBuf = Buffer.alloc(0);
    const onData = (chunk) => {
      if (settled) return;
      headerBuf = Buffer.concat([headerBuf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      const sepIdx = headerBuf.indexOf("\r\n\r\n");
      if (sepIdx === -1) {
        if (headerBuf.length > 16 * 1024) {
          finishErr(new Error("代理 CONNECT 响应头过长"));
        }
        return;
      }
      const headText = headerBuf.subarray(0, sepIdx).toString("latin1");
      const leftover = headerBuf.subarray(sepIdx + 4);
      const statusLine = headText.split("\r\n")[0] || "";
      const m = /^HTTP\/1\.[01]\s+(\d{3})/.exec(statusLine);
      const code = m ? Number(m[1]) : 0;
      if (code !== 200) {
        finishErr(new Error(`代理 CONNECT 隧道建立失败 (${code || statusLine})`));
        return;
      }
      settled = true;
      cleanup();
      rawSock.pause();
      if (leftover.length > 0) rawSock.unshift(leftover);
      resolve(rawSock);
    };
    const cleanup = () => {
      rawSock.removeListener("data", onData);
      rawSock.removeListener("error", finishErr);
      rawSock.removeListener("close", onClose);
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    const onClose = () => {
      if (!settled) finishErr(new Error("代理连接在完成 CONNECT 握手前关闭"));
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    rawSock.on("data", onData);
    rawSock.on("error", finishErr);
    rawSock.on("close", onClose);
    rawSock.once(proxyUrl.protocol === "https:" ? "secureConnect" : "connect", () => {
      if (settled || signal?.aborted) return;
      try {
        const lines = [
          `CONNECT ${connectHostFmt}:${targetPort} HTTP/1.1`,
          `Host: ${connectHostFmt}:${targetPort}`,
        ];
        if (proxyUrl.username || proxyUrl.password) {
          let user;
          let pass;
          try {
            user = decodeURIComponent(proxyUrl.username);
            pass = decodeURIComponent(proxyUrl.password);
          } catch {
            finishErr(makeHttpError("代理凭据 URL 编码无效", 400, "invalid_proxy_config"));
            return;
          }
          const cred = Buffer.from(`${user}:${pass}`).toString("base64");
          lines.push(`Proxy-Authorization: Basic ${cred}`);
        }
        rawSock.write(`${lines.join("\r\n")}\r\n\r\n`);
      } catch (err) {
        finishErr(err);
      }
    });
  });
}

export async function proxiedHttpsRequest({
  url,
  proxyUrl,
  connectHost = null,
  method,
  headers,
  body,
  signal,
  maxBodyBytes,
  ignoreBody = false,
  discardBodyOnNon2xx = false,
  tlsOptions = null,
  timeoutMessage = "HTTPS 请求超时",
}) {
  const u = new URL(url);
  const cleanHost = u.hostname.replace(/^\[|\]$/g, "");
  const targetPort = u.port ? Number(u.port) : 443;
  const tunnelHost = connectHost ? String(connectHost).replace(/^\[|\]$/g, "") : u.hostname;
  const tunnelSock = await openProxyConnectSocket({
    proxyUrl,
    targetHost: tunnelHost,
    targetPort,
    signal,
    timeoutMessage,
  });
  if (signal?.aborted) {
    tunnelSock.destroy();
    const err = new Error(timeoutMessage);
    err.name = "AbortError";
    err.code = "ABORT_ERR";
    throw err;
  }
  return executeNodeHttpsRequest(
    {
      protocol: "https:",
      hostname: u.hostname,
      port: targetPort,
      path: `${u.pathname}${u.search}`,
      method,
      headers,
      agent: false,
      socket: tunnelSock,
      ...(net.isIP(cleanHost) ? {} : { servername: cleanHost }),
      ...(tlsOptions && typeof tlsOptions === "object" ? tlsOptions : {}),
      signal,
    },
    { body, maxBodyBytes, ignoreBody, discardBodyOnNon2xx }
  );
}

function raceWithAbort(promise, signal, makeAbortErr) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(makeAbortErr());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(makeAbortErr());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

// 面向 MCP Events / Webhook / 通知器的严格公网 HTTPS 发送器：
// - 强制 https:// + 443 端口（仅自托管测试允许 loopback 例外），禁止片段/凭据/重定向；
// - 托管模式（hosted: true）下彻底禁用代理环境变量、fake-IP 放行与 loopback 例外，并钳位超时与响应体上限；
// - 从 DNS 解析前开始统一计时，DNS / CONNECT / TLS / 响应读取共享总超时与中止信号；
// - 支持注入 requestFn（模拟绑定 IP 的底层请求器）与 limiter（并发限流器）以便托管限流与无外网单测。
export async function sendStrictPublicHttpsRequest({
  url,
  method = "POST",
  headers = {},
  body = undefined,
  timeoutMs = 10_000,
  maxBodyBytes = 64 * 1024,
  ignoreBody = false,
  discardBodyOnNon2xx = false,
  signal: externalSignal = null,
  env = process.env,
  lookupFn = null,
  requestFn = null,
  limiter = null,
  allowLoopback = false,
  hosted = false,
  outboundEnabled = true,
  urlLabel = "回调 URL",
  errorCode = "invalid_callback_url",
  tlsOptions = null,
} = {}) {
  if (hosted && outboundEnabled === false) {
    throw makeHttpError("托管模式默认关闭未隔离出站", 403, "hosted_outbound_disabled");
  }
  const upperMethod = String(method || "POST").toUpperCase();
  const effBody = body !== undefined ? body : (upperMethod === "GET" || upperMethod === "HEAD" ? undefined : "");
  const effAllowLoopback = hosted ? false : Boolean(allowLoopback);
  const staticTarget = assertStaticSafeHttpsUrl(url, {
    hosted,
    allowLoopback: effAllowLoopback,
    allowedPorts: new Set([443]),
    forbidFragment: true,
    urlLabel,
    errorCode,
  });
  // 托管模式禁止任何租户或环境代理，强制直连已校验公网 IP。
  const proxyInfo = hosted || effAllowLoopback
    ? { state: "none", proxyUrl: null, reason: "" }
    : inspectHttpsProxySetting(staticTarget.host, env, staticTarget.port);
  if (proxyInfo.state === "invalid") {
    throw makeHttpError(
      "代理环境变量配置无效或协议不受支持（仅支持 http:// 与 https:// 代理），已拒绝降级直连",
      400,
      "invalid_proxy_config"
    );
  }
  const proxyUrl = proxyInfo.state === "proxy" ? proxyInfo.proxyUrl : null;
  const allowFakeIpViaProxy =
    !hosted &&
    Boolean(proxyUrl) &&
    ["1", "true", "yes"].includes(String(env?.AH_MCP_EVENTS_ALLOW_FAKE_IP_PROXY || "").trim().toLowerCase());

  const maxAllowedTimeout = hosted ? HOSTED_EGRESS_MAX_TIMEOUT_MS : 30_000;
  const defaultTimeout = hosted ? HOSTED_EGRESS_DEFAULT_TIMEOUT_MS : 10_000;
  const effTimeout = Math.min(Math.max(Number(timeoutMs || defaultTimeout), 100), maxAllowedTimeout);

  const rawMaxBody = Number(maxBodyBytes || (hosted ? HOSTED_EGRESS_DEFAULT_MAX_BODY_BYTES : 64 * 1024));
  const effMaxBodyBytes = hosted
    ? Math.min(Math.max(Number.isFinite(rawMaxBody) ? Math.trunc(rawMaxBody) : HOSTED_EGRESS_DEFAULT_MAX_BODY_BYTES, 1), HOSTED_EGRESS_MAX_BODY_BYTES)
    : Math.max(Number.isFinite(rawMaxBody) ? Math.trunc(rawMaxBody) : 64 * 1024, 1);

  const controller = new AbortController();
  let cancelledByCaller = Boolean(externalSignal?.aborted);
  const makeAbortErr = () => {
    const err = new Error(cancelledByCaller ? "回调请求已取消" : "回调请求超时");
    err.name = "AbortError";
    err.code = cancelledByCaller ? "CANCELLED_BY_CALLER" : "ETIMEDOUT";
    if (cancelledByCaller) err.cancelledByCaller = true;
    return err;
  };
  const onExternalAbort = () => {
    cancelledByCaller = true;
    controller.abort();
  };
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), effTimeout);
  if (typeof timer.unref === "function") timer.unref();

  const validateResponse = (res) => {
    const status = Number(res?.status || 0);
    if (status >= 300 && status < 400) {
      throw makeHttpError(`安全策略拒绝回调 HTTP ${status} 重定向`, 400, "redirect_blocked");
    }
    if (!ignoreBody && !(discardBodyOnNon2xx && (status < 200 || status >= 300))) {
      const text = typeof res?.text === "string" ? res.text : "";
      if (Buffer.byteLength(text, "utf8") > effMaxBodyBytes) {
        const err = new Error(`响应体超过上限 (${effMaxBodyBytes} 字节)`);
        err.code = "response_body_too_large";
        err.httpStatus = status;
        throw err;
      }
    }
    return {
      status,
      text: typeof res?.text === "string" ? res.text : "",
      headers: res?.headers || {},
      ...(res?.bodyTruncated ? { bodyTruncated: true } : {}),
    };
  };

  const executeAttempt = async () => {
    if (controller.signal.aborted) throw makeAbortErr();
    const resolvePromise = resolvePublicHttpsTarget(staticTarget.url, {
      hosted,
      lookupFn,
      env: hosted ? {} : env,
      allowFakeIp: allowFakeIpViaProxy,
      allowLoopback: effAllowLoopback,
      allowedPorts: new Set([443]),
      forbidFragment: true,
      urlLabel,
      errorCode,
      inheritHttpCheckFakeIpEnv: false,
      fakeIpErrorCode: "ssrf_fake_ip_blocked",
      fakeIpErrorMessage: hosted
        ? "托管出站安全策略拦截：域名解析到 198.18.x.x 非公网地址"
        : "回调域名解析到 198.18.x.x（本机 Clash/Surge fake-IP 代理），默认安全策略已拦截；如确需在本机代理环境放行，请在 app.env 显式设置 AH_MCP_EVENTS_ALLOW_FAKE_IP_PROXY=1 并配置 HTTPS_PROXY",
    });
    // 若总超时或主动取消先于 DNS 返回，吞掉晚到的拒绝防止未捕获异常
    resolvePromise.catch(() => {});
    const target = await raceWithAbort(resolvePromise, controller.signal, makeAbortErr);
    if (controller.signal.aborted) throw makeAbortErr();

    if (proxyUrl) {
      // 真实公网 IP 时把已验证 IP 交给代理 CONNECT，禁止代理侧二次 DNS 解析打入内网；
      // 仅当显式开启 AH_MCP_EVENTS_ALLOW_FAKE_IP_PROXY=1 且解析为 fake-IP 时才传原域名给代理。
      const connectHost = target.usedFakeIp ? target.host : target.address;
      const res = await proxiedHttpsRequest({
        url: target.url,
        proxyUrl,
        connectHost,
        method,
        headers,
        body: effBody,
        signal: controller.signal,
        maxBodyBytes: effMaxBodyBytes,
        ignoreBody,
        discardBodyOnNon2xx,
        tlsOptions,
        timeoutMessage: "回调请求超时",
      });
      return validateResponse(res);
    }

    const sender = typeof requestFn === "function" ? requestFn : pinnedHttpsRequest;
    const candidates = target.addresses?.length
      ? target.addresses
      : [{ address: target.address, family: target.family }];
    let lastConnErr = null;
    for (let i = 0; i < candidates.length; i++) {
      if (controller.signal.aborted) throw makeAbortErr();
      const cand = candidates[i];
      try {
        const res = await sender({
          url: target.url,
          host: target.host,
          port: target.port,
          address: cand.address,
          family: cand.family,
          method,
          headers,
          body: effBody,
          signal: controller.signal,
          maxBodyBytes: effMaxBodyBytes,
          ignoreBody,
          discardBodyOnNon2xx,
          discardRedirects: true,
          tlsOptions,
        });
        return validateResponse(res);
      } catch (err) {
        lastConnErr = err;
        if (
          i + 1 < candidates.length &&
          !controller.signal.aborted &&
          FALLBACK_CONNECT_ERROR_CODES.has(String(err?.code || ""))
        ) {
          continue;
        }
        throw err;
      }
    }
    throw lastConnErr || new Error("回调连接失败");
  };

  try {
    if (limiter && typeof limiter.run === "function") {
      return await limiter.run(executeAttempt, { signal: controller.signal });
    }
    return await executeAttempt();
  } catch (err) {
    if (controller.signal.aborted && (err?.name === "AbortError" || err?.code === "ABORT_ERR" || cancelledByCaller)) {
      throw makeAbortErr();
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
  }
}
