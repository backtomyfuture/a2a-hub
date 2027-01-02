// 一次性接入码电脑入网客户端（Issue #310 Phase 2）。
// 统一使用 ~/.a2a-hub（除非显式指定 --config / AH_HOME）：
// 1. 兑换前先检测本地 config.json 是否为 hub 模式，避免误烧一次性接入码或覆盖 hub.db；
// 2. 生成 32 字节随机 client_nonce，执行 1-RTT POST /api/v1/join/exchange，网络或 5xx 错误自动携带同一 nonce 重试最多 3 次；
// 3. 原地保留现有 workers.json 自定义条目与工作区覆盖，并合并新发现的本机 CLI 工具；
// 4. 绝不在日志中打印接入码或长期设备令牌。

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BROWSER_USER_AGENT,
  DAEMON_VERSION,
  discoverLocalWorkers,
  loadAppEnv,
  loadConfigJson,
  loadWorkersJson,
  mergeDiscoveredWorkers,
  readJsonIfExists,
  saveConfigJson,
  saveWorkersJson,
  writeLockedAppEnvVars,
} from "../core/config.mjs";
import { isEnLocale, normalizeLocale, resolveCliLocale } from "../core/i18n.mjs";
import { resolveEffectiveCliEnv } from "../core/node-config.mjs";
import { ensureDefaultWorkspaceRoot } from "../core/workspace.mjs";
import { installLocalSkills, parseMaxConcurrent, resolveSkillsForHost } from "./setup.mjs";

const MAX_EXCHANGE_RETRIES = 3;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]", "0.0.0.0", "::"]);

export function validateJoinUrl(rawUrl, { locale = "" } = {}) {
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
        ? "Hub URL must not contain embedded credentials"
        : "Hub 地址不能包含内嵌凭据（token@），请使用控制台生成的一次性命令"
    );
  }
  if (u.search || u.hash) {
    throw new Error(
      en
        ? "Hub URL must not contain query parameters or fragments"
        : "Hub 地址不能包含查询参数或锚点"
    );
  }
  return {
    baseUrl: `${u.origin}${u.pathname.replace(/\/+$/, "")}`,
    url: u,
  };
}

function normalizeUrlForCompare(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    const host = LOOPBACK_HOSTS.has(u.hostname.toLowerCase()) ? "127.0.0.1" : u.hostname.toLowerCase();
    const port = u.port || (u.protocol === "https:" ? "443" : "80");
    const pathname = u.pathname.replace(/\/+$/, "");
    return `${u.protocol}//${host}:${port}${pathname}`;
  } catch {
    return "";
  }
}

function normalizeHostname(raw) {
  return String(raw || "").trim().replace(/^\[|\]$/g, "").toLowerCase().split("%")[0];
}

function parseListenAddr(listenRaw) {
  const s = String(listenRaw || "").trim();
  if (!s) return { host: "", port: null };
  const bracketMatch = /^\[([^\]]+)\]:(\d+)$/.exec(s);
  if (bracketMatch) return { host: normalizeHostname(bracketMatch[1]), port: Number(bracketMatch[2]) };
  const lastColon = s.lastIndexOf(":");
  if (lastColon <= 0) return { host: "", port: /^\d+$/.test(s) ? Number(s) : null };
  const host = normalizeHostname(s.slice(0, lastColon));
  const portRaw = s.slice(lastColon + 1);
  if (!/^\d+$/.test(portRaw)) return { host, port: null };
  return { host, port: Number(portRaw) };
}

function collectLocalNonInternalIps() {
  const ips = new Set();
  const ifaces = os.networkInterfaces?.() || {};
  for (const list of Object.values(ifaces)) {
    for (const info of list || []) {
      if (!info || info.internal || !info.address) continue;
      ips.add(normalizeHostname(info.address));
    }
  }
  return ips;
}

function lstatIfExists(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

function assertRegularFileOrMissing(filePath, t) {
  const st = lstatIfExists(filePath);
  if (!st) return null;
  if (st.isSymbolicLink()) {
    throw new Error(
      t(
        `拒绝通过符号链接写入配置文件：${filePath}`,
        `Refusing to write config file through a symlink: ${filePath}`
      )
    );
  }
  if (!st.isFile()) {
    throw new Error(
      t(
        `配置文件路径不是普通文件：${filePath}`,
        `Config file path is not a regular file: ${filePath}`
      )
    );
  }
  return st;
}

function findNearestExistingDir(targetDir) {
  let cur = path.resolve(targetDir);
  while (true) {
    const st = lstatIfExists(cur);
    if (st) return { dir: cur, stat: st };
    const parent = path.dirname(cur);
    if (!parent || parent === cur) return null;
    cur = parent;
  }
}

function probeConfigDirWritable(configDir, dirExists, t) {
  let probeDir = configDir;
  if (!dirExists) {
    const nearest = findNearestExistingDir(configDir);
    if (!nearest) {
      throw new Error(
        t(
          `配置目录的父路径不可用：${configDir}`,
          `Parent directory for config path is unavailable: ${configDir}`
        )
      );
    }
    if (!nearest.stat.isDirectory()) {
      throw new Error(
        t(
          `配置目录的父路径不是目录：${nearest.dir}`,
          `Parent path for config directory is not a directory: ${nearest.dir}`
        )
      );
    }
    probeDir = nearest.dir;
  }
  const probeFile = path.join(probeDir, `.ah-join-probe.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString("hex")}`);
  let created = false;
  try {
    fs.writeFileSync(probeFile, "", { flag: "wx", mode: 0o600 });
    created = true;
  } catch (err) {
    throw new Error(
      t(
        `配置目录不可写（${probeDir}），已中止接入以免浪费接入码：${err?.message || err}`,
        `Config directory is not writable (${probeDir}); aborting join before consuming the code: ${err?.message || err}`
      )
    );
  } finally {
    if (created) {
      try {
        fs.unlinkSync(probeFile);
      } catch {}
    }
  }
}

export function isSameLocalHub({ baseUrl, configDir, cfg, env = process.env } = {}) {
  const targetNorm = normalizeUrlForCompare(baseUrl);
  if (!targetNorm) return false;
  let targetUrl;
  try {
    targetUrl = new URL(baseUrl);
  } catch {
    return false;
  }

  const runtime = readJsonIfExists(path.join(configDir, "hub_runtime.json"), null);
  const appEnv = loadAppEnv(configDir, env);
  const candidates = [
    cfg?.publicUrl,
    appEnv?.AH_PUBLIC_URL,
    runtime?.url,
    runtime?.public_url,
  ].filter(Boolean);
  for (const cand of candidates) {
    if (normalizeUrlForCompare(cand) === targetNorm) return true;
  }

  const targetHost = normalizeHostname(targetUrl.hostname);
  const targetPort = Number(targetUrl.port || (targetUrl.protocol === "https:" ? 443 : 80));
  const { host: listenHost, port: listenPort } = parseListenAddr(runtime?.listen || cfg?.listen);
  if (listenPort && targetPort === listenPort) {
    if (LOOPBACK_HOSTS.has(targetHost)) return true;
    const localIps = collectLocalNonInternalIps();
    const listenMatchesTarget =
      listenHost === "::" ||
      (listenHost === "0.0.0.0" && !targetHost.includes(":")) ||
      listenHost === targetHost;
    if (listenMatchesTarget && localIps.has(targetHost)) return true;
  }
  return false;
}

export async function runDeviceCodeJoin({
  configDir = "",
  joinUrl,
  code = "",
  deviceId = "",
  name = "",
  skipSkill = false,
  maxConcurrent = undefined,
  env = process.env,
  locale = "",
  homeDir = os.homedir(),
  fetchFn = globalThis.fetch,
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
  retryDelayMs = 500,
  io = console,
} = {}) {
  const resolvedConfigDir = configDir
    ? path.resolve(String(configDir))
    : (env?.AH_HOME && String(env.AH_HOME).trim()
        ? path.resolve(String(env.AH_HOME).trim())
        : path.join(homeDir, ".a2a-hub"));
  const normExplicitLocale = normalizeLocale(locale);
  const effectiveLocale = normExplicitLocale || resolveCliLocale({ env, configDir: resolvedConfigDir });
  const en = isEnLocale(effectiveLocale);
  const t = (zh, enTxt) => (en ? enTxt : zh);

  const parsedMaxConcurrent = parseMaxConcurrent(maxConcurrent, { locale: effectiveLocale });
  const cleanCode = String(code || env?.AH_CODE || "").trim();
  if (!cleanCode) {
    throw new Error(
      t(
        "缺少一次性接入码（--code）。请在控制台点击「接入电脑」或「重新连接」生成最新命令。",
        "Missing one-time join code (--code). Open the console and click Connect Computer or Reconnect to generate a command."
      )
    );
  }

  const { baseUrl } = validateJoinUrl(joinUrl, { locale: effectiveLocale });

  // 兑换前先检查配置目录与已有角色文件：避免误烧一次性接入码、覆盖已有中台 hub.db 或独立 Agent 凭据。
  const dirStat = lstatIfExists(resolvedConfigDir);
  if (dirStat) {
    if (dirStat.isSymbolicLink()) {
      throw new Error(
        t(
          `拒绝使用符号链接作为配置目录：${resolvedConfigDir}`,
          `Refusing to use a symlink as config directory: ${resolvedConfigDir}`
        )
      );
    }
    if (!dirStat.isDirectory()) {
      throw new Error(
        t(
          `配置路径不是目录：${resolvedConfigDir}`,
          `Config path is not a directory: ${resolvedConfigDir}`
        )
      );
    }
  }

  const configPath = path.join(resolvedConfigDir, "config.json");
  const appEnvPath = path.join(resolvedConfigDir, "app.env");
  const workersPath = path.join(resolvedConfigDir, "workers.json");
  const hubDbPath = path.join(resolvedConfigDir, "hub.db");

  if (dirStat) {
    assertRegularFileOrMissing(configPath, t);
  }
  const prevCfg = loadConfigJson(resolvedConfigDir);
  const hasHubDb = dirStat ? Boolean(lstatIfExists(hubDbPath)) : false;
  if ((prevCfg && prevCfg.mode === "hub") || hasHubDb) {
    if (isSameLocalHub({ baseUrl, configDir: resolvedConfigDir, cfg: prevCfg, env })) {
      io.log(
        t(
          "这台电脑已是当前中台（自带本机执行池），无需再次接入。",
          "This computer is already this Hub (with its own local worker pool); no need to join again."
        )
      );
      return {
        alreadyLocalHub: true,
        configDir: resolvedConfigDir,
        config: prevCfg,
        deviceId: prevCfg.deviceId || "",
      };
    }
    throw new Error(
      t(
        `检测到配置目录已是中台（${resolvedConfigDir}），若要改连其他中台请先停掉旧中台并清空目录，或用 AH_HOME 指定新目录。`,
        `This config directory is already a Hub (${resolvedConfigDir}). To connect to a different Hub, stop the old Hub and clear the directory, or pass a new directory via AH_HOME.`
      )
    );
  }
  if (prevCfg && prevCfg.mode === "agent") {
    throw new Error(
      t(
        `检测到配置目录已是独立 Agent（${resolvedConfigDir}），拒绝覆盖其配置与令牌（AH_API_TOKEN）。请用 AH_HOME 或 --config 指定新目录。`,
        `This config directory is already a standalone Agent (${resolvedConfigDir}); refusing to overwrite its config and AH_API_TOKEN. Pass a new directory via AH_HOME or --config.`
      )
    );
  }

  if (dirStat) {
    assertRegularFileOrMissing(appEnvPath, t);
    const workersStat = assertRegularFileOrMissing(workersPath, t);
    if (workersStat) {
      let parsedWorkers;
      try {
        parsedWorkers = JSON.parse(fs.readFileSync(workersPath, "utf8"));
      } catch (err) {
        throw new Error(
          t(
            `现有 workers.json 无法解析，已中止接入以免覆盖自定义配置：${err?.message || err}`,
            `Existing workers.json cannot be parsed; aborting join to avoid overwriting custom workers: ${err?.message || err}`
          )
        );
      }
      if (!Array.isArray(parsedWorkers)) {
        throw new Error(
          t(
            "现有 workers.json 必须是 JSON 数组，已中止接入以免覆盖自定义配置。",
            "Existing workers.json must be a JSON array; aborting join to avoid overwriting custom workers."
          )
        );
      }
    }
  }
  probeConfigDirWritable(resolvedConfigDir, Boolean(dirStat), t);

  const clientNonce = crypto.randomBytes(32).toString("base64url");
  const explicitDev = String(deviceId || "").trim();
  const explicitName = typeof name === "string" ? name.trim().slice(0, 80) : "";
  const hostname = os.hostname();
  const exchangeBody = {
    code: cleanCode,
    client_nonce: clientNonce,
    device_id: explicitDev || hostname,
    name: explicitName || hostname,
    platform: process.platform,
    os_info: `${os.type()} ${os.release()} (${os.arch()})`,
    ...(parsedMaxConcurrent !== undefined ? { max_concurrent: parsedMaxConcurrent } : {}),
  };

  const headers = {
    "User-Agent": BROWSER_USER_AGENT,
    "Content-Type": "application/json",
    Accept: "application/json",
    "X-AH-Locale": effectiveLocale,
  };

  let exchangeData = null;
  let lastErr = null;
  for (let attempt = 0; attempt <= MAX_EXCHANGE_RETRIES; attempt += 1) {
    let resp;
    try {
      resp = await fetchFn(`${baseUrl}/api/v1/join/exchange`, {
        method: "POST",
        redirect: "error",
        headers,
        body: JSON.stringify(exchangeBody),
      });
    } catch (netErr) {
      lastErr = netErr;
      if (attempt < MAX_EXCHANGE_RETRIES) {
        await sleepFn(retryDelayMs * (attempt + 1));
        continue;
      }
      throw new Error(
        t(
          `连接中台失败，已重试 ${MAX_EXCHANGE_RETRIES} 次：${netErr?.message || netErr}`,
          `Failed to reach Hub after ${MAX_EXCHANGE_RETRIES} retries: ${netErr?.message || netErr}`
        )
      );
    }

    const body = await resp.json().catch(() => ({}));
    if (resp.status >= 500 && resp.status <= 599) {
      lastErr = new Error(body?.message || `HTTP ${resp.status}`);
      if (attempt < MAX_EXCHANGE_RETRIES) {
        await sleepFn(retryDelayMs * (attempt + 1));
        continue;
      }
      throw new Error(
        t(
          `中台暂时不可用 (HTTP ${resp.status})，已重试 ${MAX_EXCHANGE_RETRIES} 次`,
          `Hub temporarily unavailable (HTTP ${resp.status}) after ${MAX_EXCHANGE_RETRIES} retries`
        )
      );
    }
    if (!resp.ok || body?.ok === false || !body?.token || !body?.device_id) {
      throw new Error(
        body?.message ||
          t(
            `接入码兑换失败 (HTTP ${resp.status})`,
            `Failed to exchange join code (HTTP ${resp.status})`
          )
      );
    }
    exchangeData = body;
    break;
  }

  if (!exchangeData) {
    throw lastErr || new Error(t("接入码兑换失败", "Failed to exchange join code"));
  }

  const finalDeviceId = String(exchangeData.device_id).trim();
  const finalToken = String(exchangeData.token).trim();
  const reconnected = Boolean(exchangeData.reconnected);

  fs.mkdirSync(resolvedConfigDir, { recursive: true, mode: 0o700 });

  // 保留既有 workers.json 中的自定义工具、脚本与 cwd，同时合并新发现的本机 CLI 工具。
  const effectiveCliEnv = resolveEffectiveCliEnv(resolvedConfigDir, env);
  const existingWorkers = loadWorkersJson(resolvedConfigDir);
  const discovered = discoverLocalWorkers({ env: effectiveCliEnv });
  const merged = mergeDiscoveredWorkers(existingWorkers, discovered, {
    force: false,
    repairBroken: true,
  });
  if (merged.workers.length > 0 || !fs.existsSync(workersPath) || merged.added.length > 0 || merged.repaired.length > 0) {
    saveWorkersJson(resolvedConfigDir, merged.workers);
  }

  if (!prevCfg.workspaceRoot) {
    ensureDefaultWorkspaceRoot({ env });
  }

  const resolvedDeviceName =
    explicitName ||
    (reconnected && prevCfg.deviceName ? prevCfg.deviceName : "") ||
    (prevCfg.deviceId === finalDeviceId && prevCfg.deviceName ? prevCfg.deviceName : "") ||
    hostname ||
    finalDeviceId;

  const nextCfg = {
    ...prevCfg,
    mode: "device",
    paired: true,
    pairedAt: Date.now(),
    version: DAEMON_VERSION,
    deviceId: finalDeviceId,
    deviceName: resolvedDeviceName,
    hubUrl: baseUrl,
    maxConcurrent: parsedMaxConcurrent ?? (Number(prevCfg.maxConcurrent || 4) || 4),
  };
  delete nextCfg.hubPublicKey;
  delete nextCfg.deviceToken;
  delete nextCfg.token;
  delete nextCfg.listen;
  delete nextCfg.noDevice;
  saveConfigJson(resolvedConfigDir, nextCfg);

  const envPatch = { AH_API_TOKEN: finalToken };
  if (normExplicitLocale) envPatch.AH_LOCALE = normExplicitLocale;
  writeLockedAppEnvVars(resolvedConfigDir, envPatch);

  const skills = installLocalSkills(resolveSkillsForHost({ mode: "device" }), { skip: skipSkill });
  const toolSummary = merged.workers.length
    ? `: ${merged.workers.map((w) => w.key).join(", ")}`
    : "";

  if (en) {
    io.log(
      reconnected
        ? `✓ Reconnected device "${finalDeviceId}" to ${baseUrl}`
        : `✓ Connected device "${finalDeviceId}" to ${baseUrl}`
    );
    io.log(`  Config dir: ${resolvedConfigDir}`);
    io.log(`  Local tools ready (${merged.workers.length}${toolSummary})`);
    if (skills.length) io.log(`  Installed controller skills: ${skills.join(", ")}`);
  } else {
    io.log(
      reconnected
        ? `✓ 已重新连接电脑「${finalDeviceId}」到中台 ${baseUrl}`
        : `✓ 已接入电脑「${finalDeviceId}」到中台 ${baseUrl}`
    );
    io.log(`  配置目录: ${resolvedConfigDir}`);
    io.log(`  本机工具已就绪（共 ${merged.workers.length} 个${toolSummary}）`);
    if (skills.length) io.log(`  已安装控制端 Skill: ${skills.join(", ")}`);
  }

  return {
    alreadyLocalHub: false,
    configDir: resolvedConfigDir,
    config: nextCfg,
    deviceId: finalDeviceId,
    reconnected,
    workers: merged.workers,
  };
}
