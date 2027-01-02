// 通用单 Hub 电脑短码配对客户端（Issue #75 A1）。
// 电脑端本地生成 32 字节随机数 hex 字符串（secret）并仅向 Hub 发送其 SHA-256 hex 摘要（secret_hash）；
// 向用户展示短码与核对地址，机主确认后单次兑换长期设备凭据，并写入独立配置目录（默认零工具，绝不覆盖旧配置）。

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RESERVED_AGENT_IDS, isValidAgentId } from "../core/access.mjs";
import {
  BROWSER_USER_AGENT,
  DAEMON_VERSION,
  loadConfigJson,
  loadWorkersJson,
  sanitizeSlug,
} from "../core/config.mjs";
import { isEnLocale, normalizeLocale, resolveCliLocale } from "../core/i18n.mjs";
import { sha256Hex } from "../core/pair.mjs";
import { parseMaxConcurrent, runDeviceJoin } from "./setup.mjs";

const DEFAULT_POLL_TIMEOUT_MS = 10 * 60_000;
const TRANSIENT_EXCHANGE_STATUSES = new Set([502, 503, 504]);

export function validatePairJoinUrl(rawUrl, { locale = "" } = {}) {
  const en = isEnLocale(locale);
  const s = String(rawUrl || "").trim();
  if (!s) {
    throw new Error(en ? "Hub URL cannot be empty" : "Hub 地址不能为空");
  }
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s);
  let u;
  try {
    const defaultScheme = /^(?:127\.0\.0\.1|localhost|\[::1\]|\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?(?:\/|$)/i.test(s)
      ? "http://"
      : "https://";
    u = new URL(hasScheme ? s : `${defaultScheme}${s}`);
  } catch (err) {
    throw new Error(en ? `Invalid Hub URL format: ${err.message}` : `Hub URL 格式不合法: ${err.message}`);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw new Error(en ? "Hub URL must use https:// or http://" : "Hub 地址必须使用 https:// 或 http://");
  }
  if (u.username || u.password) {
    throw new Error(
      en
        ? "--pair cannot be combined with an embedded URL token"
        : "电脑不再支持旧版 Token 接入，请移除网址中的 token@ 并重新配对"
    );
  }
  if (u.search || u.hash) {
    throw new Error(
      en
        ? "Hub URL for --pair must not contain query parameters or fragments"
        : "--pair 使用的 Hub 地址不能包含查询参数或锚点"
    );
  }
  return {
    baseUrl: `${u.origin}${u.pathname.replace(/\/+$/, "")}`,
    hostSlug: sanitizeSlug(u.host.replace(/:/g, "-"), "hub"),
  };
}

export function resolvePairConfigDir({
  baseUrl,
  deviceId,
  homeDir = os.homedir(),
} = {}) {
  let hostSlug = "hub";
  try {
    const u = new URL(String(baseUrl || ""));
    hostSlug = sanitizeSlug(u.host.replace(/:/g, "-"), "hub");
  } catch {}
  const devSlug = sanitizeSlug(deviceId || "device", "device");
  return path.join(homeDir, ".a2a-hub-paired", `${hostSlug}--device-${devSlug}`);
}

export function assertSafePairConfigDir(
  configDir,
  { baseUrl, deviceId = "", locale = "" } = {}
) {
  const en = isEnLocale(locale);
  const absDir = path.resolve(String(configDir || ""));
  if (!absDir) {
    throw new Error(en ? "Config directory cannot be empty" : "配置目录不能为空");
  }
  if (fs.existsSync(path.join(absDir, "hub.db"))) {
    throw new Error(
      en
        ? `Refusing to overwrite existing Hub directory (${absDir} contains hub.db). Pass a separate --config <dir>.`
        : `拒绝覆盖既有 Hub 配置目录（${absDir} 包含 hub.db），请使用独立的 --config <dir>。`
    );
  }

  const cfgPath = path.join(absDir, "config.json");
  const workersPath = path.join(absDir, "workers.json");
  const envPath = path.join(absDir, "app.env");

  if (!fs.existsSync(cfgPath)) {
    if (fs.existsSync(workersPath)) {
      const existingWorkers = loadWorkersJson(absDir);
      if (Array.isArray(existingWorkers) && existingWorkers.length > 0) {
        throw new Error(
          en
            ? `Refusing to overwrite existing workers.json in ${absDir}. Pass a separate --config <dir>.`
            : `拒绝覆盖 ${absDir} 中已有的 workers.json，请使用独立的 --config <dir>。`
        );
      }
    }
    if (fs.existsSync(envPath)) {
      throw new Error(
        en
          ? `Refusing to overwrite existing app.env in ${absDir}. Pass a separate --config <dir>.`
          : `拒绝覆盖 ${absDir} 中已有的 app.env，请使用独立的 --config <dir>。`
      );
    }
    return;
  }

  const existing = loadConfigJson(absDir);
  if (!existing || typeof existing !== "object" || Object.keys(existing).length === 0) return;

  if (existing.mode === "hub") {
    throw new Error(
      en
        ? `Refusing to overwrite existing Hub config in ${absDir}. Pass a separate --config <dir>.`
        : `拒绝覆盖既有 Hub 配置（${absDir}），请使用独立的 --config <dir>。`
    );
  }

  const normBase = String(baseUrl || "").replace(/\/+$/, "");
  const existingHub = String(existing.hubUrl || "").replace(/\/+$/, "");
  const samePairedTarget =
    existing.mode === "device" &&
    existingHub === normBase &&
    (!deviceId || !existing.deviceId || existing.deviceId === deviceId);

  if (!samePairedTarget) {
    throw new Error(
      en
        ? `Refusing to overwrite existing config in ${absDir} (mode=${existing.mode || "unknown"}, paired=${Boolean(existing.paired)}, hub=${existingHub || "local"}). Use a separate --config <dir>.`
        : `拒绝覆盖 ${absDir} 中的既有配置（mode=${existing.mode || "unknown"}，paired=${Boolean(existing.paired)}，hub=${existingHub || "本机"}）；请指定独立 --config <dir>。`
    );
  }
}

export async function runDevicePairJoin({
  configDir = "",
  explicitConfigDir = false,
  joinUrl,
  deviceId = "",
  name = "",
  summary = "",
  token = "",
  tokenFile = "",
  skipSkill = false,
  maxConcurrent = undefined,
  env = process.env,
  locale = "",
  homeDir = os.homedir(),
  fetchFn = globalThis.fetch,
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
  nowFn = () => Date.now(),
  pollTimeoutMs = DEFAULT_POLL_TIMEOUT_MS,
  pollIntervalMs = undefined,
  onPending = null,
  io = console,
} = {}) {
  const normExplicitLocale = normalizeLocale(locale);
  const effectiveLocale = normExplicitLocale || resolveCliLocale({ env, configDir });
  const en = isEnLocale(effectiveLocale);
  const t = (zh, enTxt) => (en ? enTxt : zh);

  if (String(token || "").trim() || String(tokenFile || "").trim()) {
    throw new Error(
      t(
        "电脑不再支持手填 Token，请移除 --token / --token-file 并重新配对",
        "--pair cannot be combined with --token or --token-file"
      )
    );
  }

  const { baseUrl } = validatePairJoinUrl(joinUrl, { locale: effectiveLocale });
  const parsedMaxConcurrent = parseMaxConcurrent(maxConcurrent, { locale: effectiveLocale });

  const explicitDev = String(deviceId || "").trim();
  const resolvedDeviceId = explicitDev || sanitizeSlug(os.hostname(), "device");
  if (
    !resolvedDeviceId ||
    resolvedDeviceId.length > 64 ||
    RESERVED_AGENT_IDS.has(resolvedDeviceId) ||
    !isValidAgentId(resolvedDeviceId)
  ) {
    throw new Error(
      t(
        "请指定合法的 --device <id>（1~64 位字母、数字、点、下划线或短横线，不可为保留字）",
        "Please specify a valid --device <id> (1-64 chars of [A-Za-z0-9._-], non-reserved)"
      )
    );
  }
  const explicitName = typeof name === "string" ? name.trim().slice(0, 80) : "";
  const explicitSummary = typeof summary === "string" ? summary.trim().slice(0, 500) : "";
  const displayName = explicitName || resolvedDeviceId;

  const targetConfigDir = explicitConfigDir && configDir
    ? path.resolve(String(configDir))
    : resolvePairConfigDir({ baseUrl, deviceId: resolvedDeviceId, homeDir });

  // 发起配对前先做本地配置目录隔离校验，确保绝不覆盖既有自托管或另一台中台配置。
  assertSafePairConfigDir(targetConfigDir, {
    baseUrl,
    deviceId: resolvedDeviceId,
    locale: effectiveLocale,
  });

  // 32 字节随机数 hex 字符串（64 字符），对字符串本身做 SHA-256 hex 摘要。
  const secret = crypto.randomBytes(32).toString("hex");
  const secretHash = sha256Hex(secret);

  const startBody = {
    device_id: resolvedDeviceId,
    ...(explicitName ? { name: explicitName } : {}),
    secret_hash: secretHash,
    platform: process.platform,
    os_info: `${os.type()} ${os.release()} (${os.arch()})`,
    ...(explicitSummary ? { summary: explicitSummary } : {}),
    capabilities: {
      cli_version: DAEMON_VERSION,
      platform: process.platform,
      arch: process.arch,
    },
  };

  const commonHeaders = {
    "User-Agent": BROWSER_USER_AGENT,
    "Content-Type": "application/json",
    Accept: "application/json",
    "X-AH-Locale": effectiveLocale,
  };

  const startResp = await fetchFn(`${baseUrl}/api/v1/pair/start`, {
    method: "POST",
    redirect: "error",
    headers: commonHeaders,
    body: JSON.stringify(startBody),
  });
  const startData = await startResp.json().catch(() => ({}));
  if (!startResp.ok || startData?.ok === false) {
    throw new Error(
      startData?.message || t(`发起配对失败 (HTTP ${startResp.status})`, `Failed to start pairing (HTTP ${startResp.status})`)
    );
  }

  const pairId = String(startData.pair_id || "").trim();
  const userCode = String(startData.user_code || "").trim();
  const verificationUrl = String(startData.verification_url || `${baseUrl}/pair`).trim();
  const expiresAt = Number(startData.expires_at || (nowFn() + pollTimeoutMs));
  const envPollMs = Number(env?.AH_PAIR_POLL_INTERVAL_MS || 0);
  const explicitPollMs = Number(pollIntervalMs || 0) || (Number.isFinite(envPollMs) && envPollMs > 0 ? envPollMs : 0);
  const defaultPollMs = explicitPollMs > 0
    ? Math.max(10, Math.min(30_000, explicitPollMs))
    : Math.max(100, Math.min(30_000, Number(startData.poll_interval_sec || 2) * 1000));

  if (!pairId || !userCode) {
    throw new Error(t("服务端返回的配对信息不完整", "Incomplete pairing response from server"));
  }

  if (en) {
    io.log(`Device pairing initiated for "${resolvedDeviceId}"${explicitName ? ` (${explicitName})` : " (name omitted; preserves existing name on rebind)"}`);
    io.log(`  Verification URL: ${verificationUrl}`);
    io.log(`  Pairing Code:     ${userCode}`);
    io.log("  Open the verification URL as Hub owner, check the device details, and confirm.");
    io.log("  Waiting for owner confirmation (the pairing secret never leaves this computer until exchange)...");
  } else {
    io.log(`已发起电脑配对：${resolvedDeviceId}${explicitName ? `（名称: ${explicitName}）` : "（未指定名称，重配时保留原名称）"}`);
    io.log(`  核对地址: ${verificationUrl}`);
    io.log(`  配对短码: ${userCode}`);
    io.log("  请以机主身份打开上述核对地址，核对设备 ID 与名称后点击确认。");
    io.log("  正在等待机主确认（私有密钥仅保存在本机，不会显示在网页或日志）...");
  }

  if (typeof onPending === "function") {
    await onPending({
      pairId,
      userCode,
      verificationUrl,
      expiresAt,
      deviceId: resolvedDeviceId,
      name: displayName,
      configDir: targetConfigDir,
    });
  }

  const deadline = Math.min(expiresAt, nowFn() + pollTimeoutMs);
  let exchangeData = null;
  let nextWaitMs = defaultPollMs;

  while (nowFn() < deadline) {
    let exResp;
    try {
      exResp = await fetchFn(`${baseUrl}/api/v1/pair/exchange`, {
        method: "POST",
        redirect: "error",
        headers: commonHeaders,
        body: JSON.stringify({
          pair_id: pairId,
          secret,
        }),
      });
    } catch (netErr) {
      if (netErr?.name === "AbortError") throw netErr;
      // 瞬断重试只复查同一 pair_id，绝不重新 /start 导致重复注册。
      await sleepFn(nextWaitMs);
      continue;
    }

    const body = await exResp.json().catch(() => ({}));

    if (exResp.status === 200 && body?.ok && body?.token) {
      exchangeData = body;
      break;
    }
    if (exResp.status === 202 && body?.status === "pending") {
      if (explicitPollMs > 0) {
        nextWaitMs = defaultPollMs;
      } else {
        const serverInterval = Number(body.poll_interval_sec || 0);
        nextWaitMs = serverInterval > 0 ? Math.min(30_000, serverInterval * 1000) : defaultPollMs;
      }
      await sleepFn(nextWaitMs);
      continue;
    }
    if (exResp.status === 429) {
      const retryAfterSec = Number(exResp.headers?.get?.("retry-after") || body?.retry_after || 2);
      const waitMs = explicitPollMs > 0
        ? Math.min(500, Math.max(20, explicitPollMs))
        : Math.max(500, Math.min(30_000, retryAfterSec * 1000));
      await sleepFn(waitMs);
      continue;
    }
    if (TRANSIENT_EXCHANGE_STATUSES.has(exResp.status)) {
      await sleepFn(nextWaitMs);
      continue;
    }
    const errCode = String(body?.error || "");
    if (exResp.status === 410 || errCode === "pair_expired" || errCode === "pair_rejected") {
      throw new Error(body?.message || t("配对已过期、已拒绝或已失效，请重新发起", "Pairing expired, rejected, or invalidated; please start again"));
    }
    throw new Error(body?.message || t(`配对兑换失败 (HTTP ${exResp.status})`, `Pairing exchange failed (HTTP ${exResp.status})`));
  }

  if (!exchangeData) {
    throw new Error(t("等待机主确认超时，请重新发起配对", "Timed out waiting for owner confirmation; please start pairing again"));
  }

  const exchangedToken = String(exchangeData.token || "").trim();
  const finalDeviceId = String(exchangeData.device_id || resolvedDeviceId).trim();
  if (!exchangedToken) {
    throw new Error(t("兑换成功但未收到有效凭据", "Exchange succeeded but returned no credential"));
  }

  // 始终沿用实际连通的规范化 baseUrl 命名目录、落盘 hubUrl 与重配核对，避免被不可达的公网地址覆盖。
  assertSafePairConfigDir(targetConfigDir, {
    baseUrl,
    deviceId: finalDeviceId,
    locale: effectiveLocale,
  });
  const setupResult = await runDeviceJoin({
    configDir: targetConfigDir,
    joinUrl: baseUrl,
    deviceId: finalDeviceId,
    deviceName: explicitName || String(exchangeData.device?.name || "").trim(),
    token: exchangedToken,
    paired: true,
    force: false,
    skipSkill,
    maxConcurrent: parsedMaxConcurrent,
    env,
    locale: normExplicitLocale,
    fetchFn,
    io,
  });

  const finalCfg = loadConfigJson(targetConfigDir);
  const uiCommand = `ah ui --config "${targetConfigDir}"`;
  if (en) {
    io.log(`✓ Pairing complete. Saved private credentials in isolated directory ${targetConfigDir} (0 enabled tools).`);
  } else {
    io.log(`✓ 配对成功，私有凭据已安全写入独立目录 ${targetConfigDir}（默认零工具）。`);
  }

  io.log(en ? `In a second terminal, choose tools and folders: ${uiCommand}` : `请在这台电脑另开终端，运行 ${uiCommand} 选择工具和目录。`);
  return {
    configDir: targetConfigDir,
    config: finalCfg,
    deviceId: finalCfg.deviceId,
    pairId,
    userCode,
    verificationUrl,
    setupResult,
  };
}
