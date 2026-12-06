// 定时任务前置 HTTP 确定性检查（Issue #92）。
// 设计原则：
// 1. 零外部依赖，支持公网 HTTPS GET/POST + 静态 JSON body，一套引擎覆盖 GitHub / Linear / Notion 等任务源；
// 2. 强 SSRF 防护（仅 https、禁重定向、FQDN 尾点规范化、IPv4/IPv6 128-bit 全网段校验、直连绑定已解析 IP 防 DNS Rebinding 与代理绕过）；
// 3. 极简 JSONPath（支持点分、数组下标与引号属性名，不做通用表达式求值）与标量 dedup_key 去重；
// 4. 严格密钥卫生（{secret:params.<key>} 脱敏，不出现在产物、日志、报错与事件流中，隐藏内部 _seen_ids）。

import dns from "node:dns/promises";
import https from "node:https";
import net from "node:net";
import { makeHttpError } from "./errors.mjs";

export const HTTP_CHECK_ALLOWED_METHODS = new Set(["GET", "POST"]);
export const HTTP_CHECK_DEFAULT_TIMEOUT_MS = 15_000;
export const HTTP_CHECK_MAX_TIMEOUT_MS = 30_000;
export const HTTP_CHECK_MAX_BODY_BYTES = 256 * 1024;
export const HTTP_CHECK_MAX_SEEN_IDS = 100;
export const HTTP_CHECK_SECRET_MASK = "***";

const CHECK_ALLOWED_KEYS = new Set([
  "type",
  "preset",
  "method",
  "url",
  "headers",
  "body",
  "pick",
  "dedup_key",
  "inject_fields",
  "timeout_ms",
]);

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata.goog",
  "169.254.169.254",
  "100.100.100.200",
]);

const PLACEHOLDER_RE = /\{([^{}]+)\}/g;
const BODY_PLACEHOLDER_RE = /\{(secret:)?params\.([A-Za-z0-9_.-]+)\}/g;
const PARAM_TOKEN_RE = /^(secret:)?params\.([A-Za-z0-9_.-]+)$/;

function parseIpv4Octets(ip) {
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

function isForbiddenIpv4(ip) {
  const o = parseIpv4Octets(ip);
  if (!o) return true;
  const [a, b] = o;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / 含阿里云元数据 100.100.100.200)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / 云元数据)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && o[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && o[2] === 2) return true; // 192.0.2.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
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

function isForbiddenIpv6(raw) {
  const h = parseIpv6Hextets(raw);
  if (!h) return true;
  const [h0, h1, h2, h3, h4, h5, h6, h7] = h;
  // ::/96（涵盖 ::、::1 以及已弃用的 IPv4-compatible ::a.b.c.d）
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return true;
  // ::ffff:0:0/96（IPv4-mapped IPv6，按内嵌 IPv4 校验）
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    const v4 = `${(h6 >> 8) & 0xff}.${h6 & 0xff}.${(h7 >> 8) & 0xff}.${h7 & 0xff}`;
    return isForbiddenIpv4(v4);
  }
  // ::ffff:0:0:0/96（IPv4-translated）
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) return true;
  // 64:ff9b::/96 与 64:ff9b:1::/48（NAT64）
  if (h0 === 0x0064 && h1 === 0xff9b && ((h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) || h2 === 1)) return true;
  // 100::/64（Discard）
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true;
  // 2001::/32（Teredo）与 2001:db8::/32（Documentation）
  if (h0 === 0x2001 && (h1 === 0x0000 || h1 === 0x0db8)) return true;
  // 2002::/16（6to4）
  if (h0 === 0x2002) return true;
  // fc00::/7（ULA 私网）
  if ((h0 & 0xfe00) === 0xfc00) return true;
  // fe80::/10（Link-Local）与 fec0::/10（已弃用 Site-Local）
  if ((h0 & 0xffc0) === 0xfe80 || (h0 & 0xffc0) === 0xfec0) return true;
  // ff00::/8（Multicast）
  if ((h0 & 0xff00) === 0xff00) return true;
  return false;
}

export function isForbiddenIp(rawIp) {
  const cleaned = String(rawIp || "")
    .trim()
    .replace(/^\[|\]$/g, "")
    .split("%")[0]
    .toLowerCase();
  const ver = net.isIP(cleaned);
  if (ver === 4) return isForbiddenIpv4(cleaned);
  if (ver === 6) return isForbiddenIpv6(cleaned);
  return true;
}

function assertStaticSafeHttpsUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) throw makeHttpError("前置检查 URL 不能为空", 400, "invalid_check_url");
  if (/[\r\n\0]/.test(s)) {
    throw makeHttpError("前置检查 URL 包含非法控制字符", 400, "invalid_check_url");
  }
  let u;
  try {
    u = new URL(s);
  } catch {
    throw makeHttpError("前置检查 URL 格式无效", 400, "invalid_check_url");
  }
  if (u.protocol !== "https:") {
    throw makeHttpError("安全策略仅允许 https:// 公网目标", 400, "ssrf_blocked");
  }
  if (u.username || u.password) {
    throw makeHttpError("前置检查 URL 不允许内嵌用户名或密码", 400, "invalid_check_url");
  }
  // 剥离 FQDN 尾部点（如 localhost. / metadata.google.internal.）防止静态白名单绕过
  const rawHost = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const host = rawHost.replace(/\.+$/, "");
  if (!host) throw makeHttpError("前置检查 URL 缺少主机名", 400, "invalid_check_url");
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
  return { url: u.toString(), host };
}

export async function resolvePublicHttpsTarget(rawUrl, { lookupFn = null } = {}) {
  const { url, host } = assertStaticSafeHttpsUrl(rawUrl);
  const literalVer = net.isIP(host);
  if (literalVer) {
    return { url, host, address: host, family: literalVer };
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
  let chosen = null;
  for (const rec of list) {
    const addr = typeof rec === "string" ? rec : rec?.address;
    if (!addr || isForbiddenIp(addr)) {
      throw makeHttpError(`安全策略拦截：${host} 解析到非公网地址`, 400, "ssrf_blocked");
    }
    if (!chosen) {
      chosen = { address: addr, family: net.isIP(addr) || rec?.family || 4 };
    }
  }
  return { url, host, address: chosen.address, family: chosen.family };
}

export async function assertPublicHttpsUrl(rawUrl, { lookupFn = null } = {}) {
  const resolved = await resolvePublicHttpsTarget(rawUrl, { lookupFn });
  return resolved.url;
}

// 极简 JSONPath 解析：支持根 `$`、点分属性 `.foo`、非负数组下标 `[0]` 与引号属性名 `["中文属性"]`/`['Name']`，
// 严禁任意表达式、过滤器或通配符。
export function parseSimpleJsonPath(rawPath) {
  const s = String(rawPath || "").trim();
  if (!s) throw makeHttpError("JSON 路径不能为空", 400, "invalid_json_path");
  if (s === "$") return [];
  const expr = s.startsWith("$") ? s.slice(1) : s.startsWith(".") || s.startsWith("[") ? s : `.${s}`;
  const tokens = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (ch === ".") {
      i++;
      const start = i;
      while (i < expr.length && /[A-Za-z0-9_-]/.test(expr[i])) i++;
      if (i === start) {
        throw makeHttpError(`不支持的 JSON 路径语法: ${s}`, 400, "invalid_json_path");
      }
      tokens.push({ kind: "prop", key: expr.slice(start, i) });
    } else if (ch === "[") {
      i++;
      const nextCh = expr[i];
      if (nextCh === '"' || nextCh === "'") {
        const quote = nextCh;
        i++;
        let key = "";
        let closed = false;
        while (i < expr.length) {
          if (expr[i] === "\\" && i + 1 < expr.length) {
            key += expr[i + 1];
            i += 2;
            continue;
          }
          if (expr[i] === quote) {
            i++;
            closed = true;
            break;
          }
          key += expr[i];
          i++;
        }
        if (!closed || !key || expr[i] !== "]") {
          throw makeHttpError(`不支持的 JSON 路径引号属性语法: ${s}`, 400, "invalid_json_path");
        }
        i++;
        tokens.push({ kind: "prop", key });
      } else {
        const start = i;
        while (i < expr.length && /\d/.test(expr[i])) i++;
        if (i === start || expr[i] !== "]") {
          throw makeHttpError(`JSON 路径数组下标仅支持非负整数或引号属性名: ${s}`, 400, "invalid_json_path");
        }
        tokens.push({ kind: "index", index: Number(expr.slice(start, i)) });
        i++;
      }
    } else {
      throw makeHttpError(`不支持的 JSON 路径语法: ${s}`, 400, "invalid_json_path");
    }
  }
  return tokens;
}

export function extractJsonPath(data, rawPath) {
  const tokens = parseSimpleJsonPath(rawPath);
  let cur = data;
  for (const tk of tokens) {
    if (cur === null || cur === undefined) return { found: false, value: undefined };
    if (tk.kind === "index") {
      if (!Array.isArray(cur) || tk.index < 0 || tk.index >= cur.length) {
        return { found: false, value: undefined };
      }
      cur = cur[tk.index];
    } else {
      if (typeof cur !== "object" || Array.isArray(cur) || !Object.prototype.hasOwnProperty.call(cur, tk.key)) {
        return { found: false, value: undefined };
      }
      cur = cur[tk.key];
    }
  }
  return { found: true, value: cur };
}

function scanTemplatePlaceholders(str, { onToken = null } = {}) {
  const s = String(str ?? "");
  let m;
  PLACEHOLDER_RE.lastIndex = 0;
  while ((m = PLACEHOLDER_RE.exec(s)) !== null) {
    const inner = m[1].trim();
    const parsed = PARAM_TOKEN_RE.exec(inner);
    if (!parsed) {
      throw makeHttpError(
        `模板仅允许 {params.<key>} 与 {secret:params.<key>} 占位符，非法表达式: {${inner}}`,
        400,
        "invalid_check_template"
      );
    }
    if (typeof onToken === "function") {
      onToken({ isSecret: Boolean(parsed[1]), key: parsed[2], raw: m[0] });
    }
  }
}

function walkBodyStrings(node, visitor, seen = new WeakSet()) {
  if (typeof node === "string") {
    visitor(node);
    return;
  }
  if (!node || typeof node !== "object" || seen.has(node)) return;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) walkBodyStrings(item, visitor, seen);
    return;
  }
  for (const val of Object.values(node)) {
    walkBodyStrings(val, visitor, seen);
  }
}

export function extractSecretParamKeys(check) {
  const keys = new Set();
  if (!check || typeof check !== "object") return keys;
  const collectStrict = (s) => {
    try {
      scanTemplatePlaceholders(s, {
        onToken: ({ isSecret, key }) => {
          if (isSecret) keys.add(key);
        },
      });
    } catch {}
  };
  const collectBody = (s) => {
    let m;
    BODY_PLACEHOLDER_RE.lastIndex = 0;
    while ((m = BODY_PLACEHOLDER_RE.exec(String(s ?? ""))) !== null) {
      if (m[1]) keys.add(m[2]);
    }
  };
  if (typeof check.url === "string") collectStrict(check.url);
  if (check.headers && typeof check.headers === "object") {
    for (const val of Object.values(check.headers)) {
      if (typeof val === "string") collectStrict(val);
    }
  }
  if (check.body !== undefined) {
    walkBodyStrings(check.body, collectBody);
  }
  return keys;
}

export function collectSecretValues(check, params = {}) {
  const secretKeys = extractSecretParamKeys(check);
  const values = [];
  for (const key of secretKeys) {
    const raw = params?.[key];
    if (raw === undefined || raw === null) continue;
    const s = String(raw);
    if (s.length > 0 && s !== HTTP_CHECK_SECRET_MASK) {
      values.push(s);
      try {
        const enc = encodeURIComponent(s);
        if (enc && enc !== s) values.push(enc);
      } catch {}
    }
  }
  return [...new Set(values)].sort((a, b) => b.length - a.length);
}

export function redactSecrets(text, secretValues = []) {
  let out = String(text ?? "");
  if (!out || !Array.isArray(secretValues) || secretValues.length === 0) return out;
  for (const sec of secretValues) {
    if (!sec) continue;
    out = out.split(sec).join("[REDACTED]");
  }
  return out;
}

// 对外只读/回包脱敏：将 {secret:params.<key>} 密钥替换为 ***，并隐藏内部去重集合 _seen_ids，避免编辑表单覆盖去重历史。
export function maskSecretParamsInTemplate(tpl) {
  if (!tpl || typeof tpl !== "object" || !tpl.params || typeof tpl.params !== "object") {
    return tpl;
  }
  const secretKeys = tpl.check ? extractSecretParamKeys(tpl.check) : new Set();
  const hasSeenIds = Object.prototype.hasOwnProperty.call(tpl.params, "_seen_ids");
  if (secretKeys.size === 0 && !hasSeenIds) return tpl;
  const maskedParams = {};
  for (const [k, v] of Object.entries(tpl.params)) {
    if (k === "_seen_ids") continue;
    if (secretKeys.has(k) && v !== undefined && v !== null && String(v) !== "") {
      maskedParams[k] = HTTP_CHECK_SECRET_MASK;
    } else {
      maskedParams[k] = v;
    }
  }
  return { ...tpl, params: maskedParams };
}

function renderTemplateString(str, params = {}) {
  const s = String(str ?? "");
  scanTemplatePlaceholders(s);
  return s.replace(PLACEHOLDER_RE, (_, rawInner) => {
    const parsed = PARAM_TOKEN_RE.exec(String(rawInner || "").trim());
    const key = parsed[2];
    const val = params?.[key];
    if (val === undefined || val === null) {
      throw makeHttpError(`前置检查缺少必需参数: params.${key}`, 400, "missing_check_param");
    }
    const out = String(val);
    if (/[\r\n\0]/.test(out)) {
      throw makeHttpError(`前置检查参数 params.${key} 包含非法换行字符`, 400, "invalid_check_param");
    }
    return out;
  });
}

function renderBodyTemplateString(str, params = {}) {
  const s = String(str ?? "");
  return s.replace(BODY_PLACEHOLDER_RE, (_, _sec, key) => {
    const val = params?.[key];
    if (val === undefined || val === null) {
      throw makeHttpError(`前置检查缺少必需参数: params.${key}`, 400, "missing_check_param");
    }
    return String(val);
  });
}

function renderTemplateValue(node, params = {}) {
  if (typeof node === "string") return renderBodyTemplateString(node, params);
  if (Array.isArray(node)) return node.map((item) => renderTemplateValue(item, params));
  if (node && typeof node === "object") {
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      out[k] = renderTemplateValue(v, params);
    }
    return out;
  }
  return node;
}

export function normalizeHttpCheckConfig(rawCheck, params = {}) {
  const secretValues = collectSecretValues(rawCheck, params);
  try {
    if (!rawCheck || typeof rawCheck !== "object" || Array.isArray(rawCheck)) {
      throw makeHttpError("前置检查配置 (check) 必须是对象", 400, "invalid_check");
    }
    for (const k of Object.keys(rawCheck)) {
      if (!CHECK_ALLOWED_KEYS.has(k)) {
        throw makeHttpError(`前置检查包含不支持的字段: ${k}`, 400, "invalid_check_field");
      }
    }
    const type = String(rawCheck.type || "http").trim().toLowerCase();
    if (type !== "http") {
      throw makeHttpError(`暂不支持的前置检查类型: ${type}（仅支持 http）`, 400, "invalid_check_type");
    }
    const method = String(rawCheck.method || "GET").trim().toUpperCase();
    if (!HTTP_CHECK_ALLOWED_METHODS.has(method)) {
      throw makeHttpError(`前置检查仅支持 GET 或 POST 方法，不支持 ${method}`, 400, "invalid_check_method");
    }
    if (typeof rawCheck.url !== "string" || !rawCheck.url.trim()) {
      throw makeHttpError("前置检查请填写有效的 https:// URL", 400, "invalid_check_url");
    }
    const url = rawCheck.url.trim();
    scanTemplatePlaceholders(url);

    // 保存阶段做静态 SSRF 预检：secret 占位符一律用安全字面量替代，严禁将真实密钥拼入预检 URL 或报错文本
    const probeUrl = url.replace(PLACEHOLDER_RE, (_, inner) => {
      const parsed = PARAM_TOKEN_RE.exec(String(inner || "").trim());
      if (!parsed || parsed[1]) return "placeholder";
      const key = parsed[2];
      const existing = key && params && params[key] !== undefined && params[key] !== null ? String(params[key]) : "";
      return existing && existing !== HTTP_CHECK_SECRET_MASK ? existing : "placeholder";
    });
    assertStaticSafeHttpsUrl(probeUrl);

    let headers = {};
    if (rawCheck.headers !== undefined && rawCheck.headers !== null) {
      if (typeof rawCheck.headers !== "object" || Array.isArray(rawCheck.headers)) {
        throw makeHttpError("前置检查 headers 必须是键值对象", 400, "invalid_check_headers");
      }
      for (const [hk, hv] of Object.entries(rawCheck.headers)) {
        const name = String(hk || "").trim();
        if (!name || /[\r\n:]/.test(name)) {
          throw makeHttpError(`前置检查 Header 名称无效: ${hk}`, 400, "invalid_check_headers");
        }
        if (typeof hv !== "string") {
          throw makeHttpError(`前置检查 Header "${name}" 的值必须是字符串`, 400, "invalid_check_headers");
        }
        scanTemplatePlaceholders(hv);
        headers[name] = hv;
      }
    }

    let body;
    if (rawCheck.body !== undefined && rawCheck.body !== null) {
      if (method !== "POST") {
        throw makeHttpError("仅 method=POST 时允许配置前置检查 body", 400, "invalid_check_body");
      }
      // 仅允许结构化 JSON 对象/数组作为 POST body，经 JSON.stringify 自动转义，防止裸字符串拼接导致 JSON 注入
      if (typeof rawCheck.body !== "object") {
        throw makeHttpError("前置检查 body 必须是 JSON 对象或数组", 400, "invalid_check_body");
      }
      body = rawCheck.body;
    }

    const pick = String(rawCheck.pick || "$").trim() || "$";
    parseSimpleJsonPath(pick);

    let dedupKey = "";
    if (rawCheck.dedup_key !== undefined && rawCheck.dedup_key !== null && String(rawCheck.dedup_key).trim() !== "") {
      dedupKey = String(rawCheck.dedup_key).trim();
      parseSimpleJsonPath(dedupKey);
    }

    let injectFields = [];
    if (rawCheck.inject_fields !== undefined && rawCheck.inject_fields !== null) {
      if (!Array.isArray(rawCheck.inject_fields)) {
        throw makeHttpError("前置检查 inject_fields 必须是字符串数组", 400, "invalid_check_fields");
      }
      injectFields = [
        ...new Set(rawCheck.inject_fields.map((f) => String(f || "").trim()).filter(Boolean)),
      ].slice(0, 20);
      for (const f of injectFields) {
        parseSimpleJsonPath(f);
      }
    }

    let timeoutMs = HTTP_CHECK_DEFAULT_TIMEOUT_MS;
    if (rawCheck.timeout_ms !== undefined && rawCheck.timeout_ms !== null && rawCheck.timeout_ms !== "") {
      const n = Number(rawCheck.timeout_ms);
      if (!Number.isFinite(n) || n < 1000 || n > HTTP_CHECK_MAX_TIMEOUT_MS) {
        throw makeHttpError(
          `前置检查 timeout_ms 必须在 1000~${HTTP_CHECK_MAX_TIMEOUT_MS} 毫秒之间`,
          400,
          "invalid_check_timeout"
        );
      }
      timeoutMs = Math.trunc(n);
    }

    const preset = rawCheck.preset ? String(rawCheck.preset).trim().slice(0, 64) : "";
    return {
      type: "http",
      ...(preset ? { preset } : {}),
      method,
      url,
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(body !== undefined ? { body } : {}),
      pick,
      ...(dedupKey ? { dedup_key: dedupKey } : {}),
      ...(injectFields.length ? { inject_fields: injectFields } : {}),
      ...(timeoutMs !== HTTP_CHECK_DEFAULT_TIMEOUT_MS ? { timeout_ms: timeoutMs } : {}),
    };
  } catch (err) {
    if (err && typeof err.message === "string" && secretValues.length) {
      err.message = redactSecrets(err.message, secretValues);
    }
    throw err;
  }
}

// 绑定已校验公网 IP 直连的 HTTPS 请求（agent: false），彻底消除 DNS Rebinding TOCTOU 与 HTTPS_PROXY 绕过。
function pinnedHttpsRequest({ url, address, family, method, headers, body, signal, maxBodyBytes }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request(
      {
        protocol: "https:",
        hostname: u.hostname,
        port: u.port ? Number(u.port) : 443,
        path: `${u.pathname}${u.search}`,
        method,
        headers,
        agent: false,
        servername: u.hostname,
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
      (res) => {
        const status = Number(res.statusCode || 0);
        const cl = Number(res.headers["content-length"] || 0);
        if (Number.isFinite(cl) && cl > maxBodyBytes) {
          res.destroy();
          reject(new Error(`响应体超过上限 (${maxBodyBytes} 字节)`));
          return;
        }
        const chunks = [];
        let total = 0;
        let settled = false;
        res.on("data", (chunk) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.byteLength;
          if (total > maxBodyBytes) {
            settled = true;
            res.destroy();
            reject(new Error(`响应体超过上限 (${maxBodyBytes} 字节)`));
            return;
          }
          chunks.push(buf);
        });
        res.on("end", () => {
          if (settled) return;
          settled = true;
          resolve({ status, text: Buffer.concat(chunks).toString("utf8") });
        });
        res.on("error", (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        });
      }
    );
    req.on("error", reject);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

async function readResponseTextWithLimit(resp, maxBytes = HTTP_CHECK_MAX_BODY_BYTES) {
  const cl = Number(resp.headers?.get?.("content-length") || 0);
  if (Number.isFinite(cl) && cl > maxBytes) {
    throw new Error(`响应体超过上限 (${maxBytes} 字节)`);
  }
  if (resp.body && typeof resp.body.getReader === "function") {
    const reader = resp.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = value instanceof Uint8Array ? value : Buffer.from(value);
        total += buf.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch {}
          throw new Error(`响应体超过上限 (${maxBytes} 字节)`);
        }
        chunks.push(buf);
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  const text = await resp.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new Error(`响应体超过上限 (${maxBytes} 字节)`);
  }
  return text;
}

export function appendSeenId(seenIds, id, max = HTTP_CHECK_MAX_SEEN_IDS) {
  const list = Array.isArray(seenIds) ? seenIds.map((x) => String(x)).filter(Boolean) : [];
  const clean = String(id ?? "").trim();
  if (!clean) return list.slice(-max);
  const next = list.filter((x) => x !== clean);
  next.push(clean);
  return next.slice(-max);
}

export function formatPickedItemMarkdown(picked, { injectFields = [], secretValues = [] } = {}) {
  let raw = "";
  if (picked && typeof picked === "object" && !Array.isArray(picked)) {
    const fields = Array.isArray(injectFields) && injectFields.length ? injectFields : null;
    if (fields) {
      const metaLines = [];
      const bodyBlocks = [];
      for (const field of fields) {
        const res = extractJsonPath(picked, field);
        if (!res.found) continue;
        const val = res.value;
        if (val === undefined || val === null || val === "") continue;
        const text = typeof val === "object" ? JSON.stringify(val, null, 2) : String(val);
        if (text.includes("\n") || text.length > 160 || field === "body" || field === "description") {
          bodyBlocks.push(`### ${field}\n${text}`);
        } else {
          metaLines.push(`- **${field}**: ${text}`);
        }
      }
      raw = [...metaLines, ...bodyBlocks].join("\n\n").trim();
    }
    if (!raw) {
      raw = "```json\n" + JSON.stringify(picked, null, 2) + "\n```";
    }
  } else {
    raw = typeof picked === "string" ? picked : JSON.stringify(picked, null, 2);
  }
  return redactSecrets(raw, secretValues);
}

export async function runHttpCheck(
  rawCheck,
  params = {},
  {
    fetchFn = null,
    lookupFn = null,
    timeoutMs = null,
    maxBodyBytes = HTTP_CHECK_MAX_BODY_BYTES,
    signal: externalSignal = null,
  } = {}
) {
  const secretValues = collectSecretValues(rawCheck, params);
  try {
    const check = normalizeHttpCheckConfig(rawCheck, params);
    const renderedUrl = renderTemplateString(check.url, params);
    const target = await resolvePublicHttpsTarget(renderedUrl, { lookupFn });

    const headers = {};
    if (check.headers) {
      for (const [k, v] of Object.entries(check.headers)) {
        headers[k] = renderTemplateString(v, params);
      }
    }
    const hasHeader = (lowerName) => Object.keys(headers).some((k) => k.toLowerCase() === lowerName);
    if (!hasHeader("accept")) headers.Accept = "application/json";
    if (!hasHeader("user-agent")) headers["User-Agent"] = "a2a-hub-http-check/1.0";

    let requestBody;
    if (check.method === "POST" && check.body !== undefined) {
      const rendered = renderTemplateValue(check.body, params);
      requestBody = JSON.stringify(rendered);
      if (!hasHeader("content-type")) {
        headers["Content-Type"] = "application/json";
      }
    }

    const effTimeout = Math.min(
      Math.max(Number(timeoutMs || check.timeout_ms || HTTP_CHECK_DEFAULT_TIMEOUT_MS), 1000),
      HTTP_CHECK_MAX_TIMEOUT_MS
    );
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), effTimeout);
    if (typeof timer.unref === "function") timer.unref();

    let status = 0;
    let rawText = "";
    try {
      if (typeof fetchFn === "function" && fetchFn !== globalThis.fetch) {
        const resp = await fetchFn(target.url, {
          method: check.method,
          headers,
          ...(requestBody !== undefined ? { body: requestBody } : {}),
          redirect: "error",
          signal: controller.signal,
        });
        status = Number(resp.status || 0);
        if (status >= 200 && status < 300) {
          rawText = await readResponseTextWithLimit(resp, maxBodyBytes);
        }
      } else {
        const res = await pinnedHttpsRequest({
          url: target.url,
          address: target.address,
          family: target.family,
          method: check.method,
          headers,
          body: requestBody,
          signal: controller.signal,
          maxBodyBytes,
        });
        status = res.status;
        rawText = res.text;
      }
    } finally {
      clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
    }

    if (status >= 300 && status < 400) {
      return { ok: false, error: "安全策略拒绝前置检查 HTTP 重定向" };
    }
    if (status < 200 || status >= 300) {
      return { ok: false, error: `前置检查 HTTP 异常 (${status})` };
    }

    let parsedJson;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      return { ok: false, error: "前置检查返回非有效 JSON" };
    }

    // GraphQL（如 Linear）在认证或语法失败时常返回 HTTP 200 + { errors: [...] }，按 fail-closed 拦截告警
    if (
      parsedJson &&
      typeof parsedJson === "object" &&
      !Array.isArray(parsedJson) &&
      Array.isArray(parsedJson.errors) &&
      parsedJson.errors.length > 0
    ) {
      const firstErr = parsedJson.errors[0];
      const errDetail = typeof firstErr === "string" ? firstErr : firstErr?.message || JSON.stringify(firstErr);
      return {
        ok: false,
        error: redactSecrets(`前置检查接口返回错误: ${String(errDetail || "unknown").slice(0, 160)}`, secretValues),
      };
    }

    const pickedRes = extractJsonPath(parsedJson, check.pick || "$");
    const picked = pickedRes.found ? pickedRes.value : undefined;
    const isEmpty =
      !pickedRes.found ||
      picked === null ||
      picked === undefined ||
      (Array.isArray(picked) && picked.length === 0) ||
      (typeof picked === "string" && picked.trim() === "");
    if (isEmpty) {
      return { ok: true, matched: false, reason: "empty" };
    }

    let dedupId = "";
    if (check.dedup_key) {
      const dkRes = extractJsonPath(picked, check.dedup_key);
      if (!dkRes.found || dkRes.value === null || dkRes.value === undefined) {
        return { ok: false, error: `前置检查去重键路径不存在: ${check.dedup_key}` };
      }
      if (typeof dkRes.value === "object") {
        return { ok: false, error: `前置检查去重键 ${check.dedup_key} 必须指向标量字段（字符串或数字）` };
      }
      dedupId = String(dkRes.value).trim();
      if (!dedupId) {
        return { ok: false, error: `前置检查去重键值为空: ${check.dedup_key}` };
      }
      const seen = Array.isArray(params?._seen_ids) ? params._seen_ids.map((x) => String(x)) : [];
      if (seen.includes(dedupId)) {
        return { ok: true, matched: false, reason: "duplicate", dedup_id: dedupId };
      }
    }

    const injectedText = formatPickedItemMarkdown(picked, {
      injectFields: check.inject_fields || [],
      secretValues,
    });
    const rawTitle =
      picked && typeof picked === "object" && typeof picked.title === "string" ? picked.title.trim() : "";
    const pickedTitle = rawTitle ? redactSecrets(rawTitle, secretValues).slice(0, 120) : "";

    return {
      ok: true,
      matched: true,
      ...(dedupId ? { dedup_id: dedupId } : {}),
      ...(pickedTitle ? { picked_title: pickedTitle } : {}),
      injected_text: injectedText,
    };
  } catch (err) {
    const msg = err?.name === "AbortError" ? "前置检查请求超时" : err?.message || String(err);
    return {
      ok: false,
      error: redactSecrets(msg, secretValues),
    };
  }
}
