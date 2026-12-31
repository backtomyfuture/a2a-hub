// 托管云免长期口令配对客户端（PR09 Muse VM / PR13 受控电脑）。
// 机器本地生成 256-bit 私有随机值并仅发送 SHA-256 摘要，向用户展示短码与固定核对地址；
// 机主在已登录本户网页核对确认后，原机器原子单次兑换凭据并直接写入 0600 私有配置目录。

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RESERVED_AGENT_IDS, isValidAgentId } from "../core/access.mjs";
import {
  BROWSER_USER_AGENT,
  DAEMON_VERSION,
  loadConfigJson,
  sanitizeSlug,
  saveConfigJson,
} from "../core/config.mjs";
import { isEnLocale, normalizeLocale, resolveCliLocale } from "../core/i18n.mjs";
import { parseMaxConcurrent, runAgentSetup, runDeviceJoin } from "./setup.mjs";

const DEFAULT_POLL_TIMEOUT_MS = 10 * 60_000;

function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest("hex");
}

function writeSecretFileAtomic0600(filePath, secretText) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (fs.existsSync(filePath)) {
    const lst = fs.lstatSync(filePath);
    if (lst.isSymbolicLink()) {
      throw new Error(`Refusing to write credentials to symlink: ${filePath}`);
    }
  }
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  const fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  try {
    fs.writeFileSync(fd, `${String(secretText).trim()}\n`, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try { fs.chmodSync(tmpPath, 0o600); } catch {}
  fs.renameSync(tmpPath, filePath);
  try { fs.chmodSync(filePath, 0o600); } catch {}
}

export function validatePairJoinUrl(rawUrl, { locale = "" } = {}) {
  const en = isEnLocale(locale);
  const s = String(rawUrl || "").trim();
  if (!s) {
    throw new Error(en ? "Hub URL cannot be empty" : "Hub 地址不能为空");
  }
  let u;
  try {
    u = new URL(s.includes("://") ? s : `https://${s}`);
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
        : "--pair 不能与 URL 内嵌令牌同时使用，请移除网址中的 token@"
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
    hostSlug: sanitizeSlug(u.host.replace(/:/g, "-"), "hosted"),
  };
}

export function resolvePairConfigDir({
  baseUrl,
  nodeId,
  kind = "agent",
  homeDir = os.homedir(),
} = {}) {
  let hostSlug = "hosted";
  try {
    const u = new URL(String(baseUrl || ""));
    hostSlug = sanitizeSlug(u.host.replace(/:/g, "-"), "hosted");
  } catch {}
  const nodeSlug = sanitizeSlug(nodeId || (kind === "agent" ? "muse" : "device"), kind === "agent" ? "muse" : "device");
  return path.join(homeDir, ".a2a-hub-hosted", `${hostSlug}--${kind}-${nodeSlug}`);
}

export function assertSafePairConfigDir(
  configDir,
  { baseUrl, kind = "agent", nodeId = "", locale = "" } = {}
) {
  const en = isEnLocale(locale);
  const absDir = path.resolve(String(configDir || ""));
  if (!absDir) {
    throw new Error(en ? "Config directory cannot be empty" : "配置目录不能为空");
  }
  const hubDbPath = path.join(absDir, "hub.db");
  if (fs.existsSync(hubDbPath)) {
    throw new Error(
      en
        ? `Refusing to overwrite existing self-hosted Hub directory (${absDir} contains hub.db). Pass a separate --config <dir>.`
        : `拒绝覆盖既有自托管 Hub 配置目录（${absDir} 包含 hub.db），请使用独立的 --config <dir>。`
    );
  }
  const cfgPath = path.join(absDir, "config.json");
  if (!fs.existsSync(cfgPath)) return;

  const existing = loadConfigJson(absDir);
  if (!existing || typeof existing !== "object" || Object.keys(existing).length === 0) return;

  if (existing.mode === "hub") {
    throw new Error(
      en
        ? `Refusing to overwrite existing self-hosted Hub config in ${absDir}. Pass a separate --config <dir>.`
        : `拒绝覆盖既有自托管 Hub 配置（${absDir}），请使用独立的 --config <dir>。`
    );
  }
  const normBase = String(baseUrl || "").replace(/\/+$/, "");
  const existingHub = String(existing.hubUrl || "").replace(/\/+$/, "");
  const existingNode = existing.mode === "agent" ? existing.agentId : existing.deviceId;
  const sameHostedTarget =
    existing.hosted === true &&
    existing.mode === kind &&
    existingHub === normBase &&
    (!nodeId || !existingNode || existingNode === nodeId);

  if (!sameHostedTarget) {
    throw new Error(
      en
        ? `Refusing to overwrite existing ${existing.hosted ? "hosted" : "self-hosted"} config in ${absDir} (mode=${existing.mode || "unknown"}, hub=${existingHub || "local"}). Use a separate --config <dir>.`
        : `拒绝覆盖 ${absDir} 中的既有${existing.hosted ? "托管" : "自托管"}配置（mode=${existing.mode || "unknown"}，hub=${existingHub || "本机"}）；请指定独立 --config <dir>。`
    );
  }
}

export async function runPairJoin({
  configDir = "",
  explicitConfigDir = false,
  joinUrl,
  kind = "agent",
  nodeId = "",
  name = "",
  agentRole = "leader",
  platform = "",
  summary = "",
  token = "",
  tokenFile = "",
  command = "",
  cwd = os.homedir(),
  force = false,
  skipSkill = false,
  maxConcurrent = undefined,
  env = process.env,
  locale = "",
  homeDir = os.homedir(),
  fetchFn = globalThis.fetch,
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
  nowFn = () => Date.now(),
  pollTimeoutMs = DEFAULT_POLL_TIMEOUT_MS,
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
        "--pair 与 --token / --token-file 互斥，配对模式无需手动传入长期口令",
        "--pair cannot be combined with --token or --token-file"
      )
    );
  }

  const normalizedKind = kind === "device" ? "device" : "agent";
  const { baseUrl } = validatePairJoinUrl(joinUrl, { locale: effectiveLocale });

  let resolvedNodeId = "";
  let resolvedRole = "leader";
  let resolvedPlatform = "";
  let parsedMaxConcurrent;
  if (normalizedKind === "agent") {
    if (maxConcurrent !== undefined) {
      throw new Error(
        t(
          "--max-concurrent 仅适用于电脑设备模式，独立 Agent 模式不支持",
          "--max-concurrent is only supported for device mode, not standalone agent mode"
        )
      );
    }
    resolvedPlatform = String(platform || "muse").trim().toLowerCase();
    resolvedNodeId = sanitizeSlug(nodeId || "muse", "");
    if (!resolvedNodeId || RESERVED_AGENT_IDS.has(resolvedNodeId) || !isValidAgentId(resolvedNodeId)) {
      throw new Error(t("请指定合法的 --node <id>（不能使用系统保留标识）", "Please specify a valid --node <id>"));
    }
    const rawRole = String(agentRole || "leader").trim().toLowerCase();
    if (rawRole !== "leader" && rawRole !== "worker") {
      throw new Error(t("--agent-role 仅支持 leader 或 worker", "--agent-role must be leader or worker"));
    }
    resolvedRole = rawRole;
  } else {
    parsedMaxConcurrent = parseMaxConcurrent(maxConcurrent, { locale: effectiveLocale });
    resolvedNodeId = sanitizeSlug(nodeId || os.hostname(), "");
    if (!resolvedNodeId || RESERVED_AGENT_IDS.has(resolvedNodeId) || !isValidAgentId(resolvedNodeId)) {
      throw new Error(t("请指定合法的 --device <id>", "Please specify a valid --device <id>"));
    }
    resolvedRole = "device";
    resolvedPlatform = process.platform;
  }

  const targetConfigDir = explicitConfigDir && configDir
    ? path.resolve(String(configDir))
    : resolvePairConfigDir({ baseUrl, nodeId: resolvedNodeId, kind: normalizedKind, homeDir });

  // 先做本地配置隔离校验，避免覆盖自托管配置或他户配置
  assertSafePairConfigDir(targetConfigDir, {
    baseUrl,
    kind: normalizedKind,
    nodeId: resolvedNodeId,
    locale: effectiveLocale,
  });

  // 机器本地生成 256-bit 私有随机值，只将 SHA-256 摘要发往 /start
  const machineSecret = crypto.randomBytes(32).toString("base64url");
  const secretHash = sha256Hex(machineSecret);

  const startBody = {
    kind: normalizedKind,
    node_id: resolvedNodeId,
    name: String(name || (normalizedKind === "agent" && resolvedPlatform === "muse" && resolvedNodeId === "muse" ? "Muse" : resolvedNodeId)).trim(),
    ...(normalizedKind === "agent"
      ? { role: resolvedRole, platform: resolvedPlatform }
      : {
          device_id: resolvedNodeId,
          platform: process.platform,
          os_info: `${os.type()} ${os.release()} (${os.arch()})`,
        }),
    ...(summary ? { summary: String(summary).trim() } : {}),
    secret_hash: secretHash,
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

  const startResp = await fetchFn(`${baseUrl}/_cloud/pair/start`, {
    method: "POST",
    headers: commonHeaders,
    body: JSON.stringify(startBody),
  });
  const startData = await startResp.json().catch(() => ({}));
  if (!startResp.ok || startData?.ok === false) {
    const code = String(startData?.error || "");
    if (code === "devices_disabled") {
      throw new Error(
        t(
          "该托管云尚未开启电脑配对（须由管理员设置 AH_CLOUD_ENABLE_DEVICES=1 后开放）",
          "Device pairing is disabled on this hosted hub (requires administrator AH_CLOUD_ENABLE_DEVICES=1)"
        )
      );
    }
    throw new Error(startData?.message || t(`发起配对失败 (HTTP ${startResp.status})`, `Failed to start pairing (HTTP ${startResp.status})`));
  }

  const pairId = String(startData.pair_id || "").trim();
  const userCode = String(startData.user_code || "").trim();
  const verificationUrl = String(startData.verification_url || `${baseUrl}/_cloud/pair`).trim();
  const expiresAt = Number(startData.expires_at || (nowFn() + pollTimeoutMs));
  const pollIntervalMs = Math.max(100, Math.min(30_000, Number(startData.poll_interval_sec || 3) * 1000));

  if (!pairId || !userCode) {
    throw new Error(t("服务端返回的配对信息不完整", "Incomplete pairing response from server"));
  }

  if (en) {
    io.log(`Pairing initiated for ${normalizedKind} "${resolvedNodeId}" (${resolvedRole})`);
    io.log(`  Verification URL: ${verificationUrl}`);
    io.log(`  Pairing Code:     ${userCode}`);
    io.log("  Sign in to your hub in the browser, open the verification URL, check the details, and confirm.");
    io.log("  Waiting for confirmation (no secret is displayed or sent to the browser)...");
  } else {
    io.log(`已发起${normalizedKind === "device" ? "电脑" : "助手"}配对：${resolvedNodeId}（角色: ${resolvedRole}）`);
    io.log(`  核对地址: ${verificationUrl}`);
    io.log(`  配对短码: ${userCode}`);
    io.log("  请在已登录本户的浏览器打开上述核对地址，核对中台、节点与角色后点击确认。");
    io.log("  正在等待确认（私有密钥仅保存在本机，不会显示在网页）...");
  }

  if (typeof onPending === "function") {
    await onPending({
      pairId,
      userCode,
      verificationUrl,
      expiresAt,
      kind: normalizedKind,
      nodeId: resolvedNodeId,
      role: resolvedRole,
      configDir: targetConfigDir,
    });
  }

  const deadline = Math.min(expiresAt, nowFn() + pollTimeoutMs);
  let exchangeData = null;
  let nextWaitMs = pollIntervalMs;

  while (nowFn() < deadline) {
    const exResp = await fetchFn(`${baseUrl}/_cloud/pair/exchange`, {
      method: "POST",
      headers: commonHeaders,
      body: JSON.stringify({
        pair_id: pairId,
        machine_secret: machineSecret,
      }),
    });
    const body = await exResp.json().catch(() => ({}));

    if (exResp.status === 200 && body?.ok && body?.status === "exchanged" && body?.token) {
      exchangeData = body;
      break;
    }
    if (exResp.status === 202 && body?.status === "pending") {
      const serverInterval = Number(body.poll_interval_sec || 0);
      nextWaitMs = serverInterval > 0 ? Math.min(30_000, serverInterval * 1000) : pollIntervalMs;
      await sleepFn(nextWaitMs);
      continue;
    }
    if (exResp.status === 429) {
      const retryAfterSec = Number(exResp.headers?.get?.("retry-after") || body?.retry_after || 3);
      await sleepFn(Math.max(500, Math.min(30_000, retryAfterSec * 1000)));
      continue;
    }
    const errCode = String(body?.error || "");
    if (exResp.status === 410 || errCode === "pair_expired") {
      throw new Error(body?.message || t("配对已过期或已取消，请重新发起", "Pairing expired or was canceled; please start again"));
    }
    throw new Error(body?.message || t(`配对兑换失败 (HTTP ${exResp.status})`, `Pairing exchange failed (HTTP ${exResp.status})`));
  }

  if (!exchangeData) {
    throw new Error(t("等待机主确认超时，请重新发起配对", "Timed out waiting for owner confirmation; please start pairing again"));
  }

  const finalHubUrl = String(exchangeData.hub_url || baseUrl).replace(/\/+$/, "");
  const exchangedToken = String(exchangeData.token || "").trim();
  if (!exchangedToken) {
    throw new Error(t("兑换成功但未收到有效凭据", "Exchange succeeded but returned no credential"));
  }

  let setupResult;
  if (normalizedKind === "agent") {
    const finalAgentId = sanitizeSlug(exchangeData.agent_id || exchangeData.node_id || resolvedNodeId, resolvedNodeId);
    const finalRole = exchangeData.agent_role === "worker" ? "worker" : "leader";
    fs.mkdirSync(targetConfigDir, { recursive: true, mode: 0o700 });
    const tokenPath = path.join(targetConfigDir, "agent.token");
    writeSecretFileAtomic0600(tokenPath, exchangedToken);
    setupResult = await runAgentSetup({
      configDir: targetConfigDir,
      joinUrl: finalHubUrl,
      agentId: finalAgentId,
      tokenFile: tokenPath,
      agentRole: finalRole,
      command,
      cwd,
      skipSkill,
      env,
      locale: normExplicitLocale,
      fetchFn,
      io,
    });
    const savedCfg = loadConfigJson(targetConfigDir);
    saveConfigJson(targetConfigDir, {
      ...savedCfg,
      hosted: true,
      ...(exchangeData.tenant_id ? { tenantId: String(exchangeData.tenant_id) } : {}),
      ...(exchangeData.tenant_slug ? { tenantSlug: String(exchangeData.tenant_slug) } : {}),
    });
  } else {
    const finalDeviceId = sanitizeSlug(exchangeData.device_id || exchangeData.node_id || resolvedNodeId, resolvedNodeId);
    setupResult = await runDeviceJoin({
      configDir: targetConfigDir,
      joinUrl: finalHubUrl,
      deviceId: finalDeviceId,
      token: exchangedToken,
      hosted: true,
      force,
      skipSkill,
      maxConcurrent: parsedMaxConcurrent,
      env,
      locale: normExplicitLocale,
      fetchFn,
      io,
    });
    const savedCfg = loadConfigJson(targetConfigDir);
    if (savedCfg.hosted !== true) {
      saveConfigJson(targetConfigDir, {
        ...savedCfg,
        hosted: true,
        ...(exchangeData.tenant_id ? { tenantId: String(exchangeData.tenant_id) } : {}),
        ...(exchangeData.tenant_slug ? { tenantSlug: String(exchangeData.tenant_slug) } : {}),
      });
    }
  }

  const finalCfg = loadConfigJson(targetConfigDir);
  if (en) {
    io.log(`✓ Pairing complete. Saved private credentials under ${targetConfigDir}`);
  } else {
    io.log(`✓ 配对成功，私有凭据已安全写入 ${targetConfigDir}`);
  }

  return {
    configDir: targetConfigDir,
    config: finalCfg,
    kind: normalizedKind,
    nodeId: normalizedKind === "agent" ? finalCfg.agentId : finalCfg.deviceId,
    role: normalizedKind === "agent" ? finalCfg.agentRole : "device",
    pairId,
    setupResult,
  };
}
