// 一键初始化向导与安装辅助（v2.0）：支持独立 Hub（up）、接入已有 Hub（join）与交互 setup。

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { loadOrCreateServerSecret } from "../core/server-secret.mjs";
import { isEnLocale, normalizeLocale, resolveCliLocale } from "../core/i18n.mjs";
import {
  BROWSER_USER_AGENT,
  DAEMON_VERSION,
  discoverLocalWorkers,
  loadConfigJson,
  loadOwnerToken,
  loadWorkersJson,
  mergeDiscoveredWorkers,
  resolveListenAddr,
  resolveNoDeviceSetting,
  sanitizeSlug,
  saveConfigJson,
  saveWorkersJson,
  writeLockedAppEnvVars,
} from "../core/config.mjs";
import {
  assertNotSelfHostedConfigDir,
  buildHostedDiscoveredWorkers,
  clearHostedSessionsDir,
  deriveHostedDeviceConfigDir,
  initHostedDevicePolicy,
  loadHostedPolicy,
  normalizeHostedHubUrl,
} from "../core/hosted-device-policy.mjs";
import { normalizeImessageWakeTargetsInput, patchNodeAppEnv } from "../core/node-config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const APP_ROOT = path.resolve(__dirname, "..", "..");

export function resolveSkillsForHost({ mode = "hub", role = "", kind = "", agentRole = "worker" } = {}) {
  const effectiveMode = mode || (role === "hub" ? "hub" : kind === "inbox" ? "agent" : "device");
  if (effectiveMode === "agent") {
    return agentRole === "leader" ? ["ah-inbox", "ah"] : ["ah-inbox"];
  }
  return ["ah"];
}

export function installLocalSkills(
  skillsList,
  { appDir = APP_ROOT, skillsRoot = path.join(os.homedir(), ".agents", "skills"), skip = false } = {}
) {
  if (skip) return [];
  const installed = [];
  for (const name of skillsList) {
    const src = path.join(appDir, "skills", name, "SKILL.md");
    if (!fs.existsSync(src)) continue;
    const destDir = path.join(skillsRoot, name);
    fs.mkdirSync(destDir, { recursive: true });
    const dest = path.join(destDir, "SKILL.md");
    fs.copyFileSync(src, dest);
    installed.push(dest);
  }
  return installed;
}

export function parseJoinHubUrl(rawUrl, { locale = "" } = {}) {
  const en = isEnLocale(locale);
  const s = String(rawUrl || "").trim();
  if (!s) throw new Error(en ? "Hub URL cannot be empty" : "Hub 地址不能为空");
  let u;
  try {
    u = new URL(s.includes("://") ? s : `http://${s}`);
  } catch (err) {
    throw new Error(en ? `Invalid Hub URL format: ${err.message}` : `Hub URL 格式不合法: ${err.message}`);
  }
  const token = u.username ? decodeURIComponent(u.username) : "";
  u.username = "";
  u.password = "";
  const baseUrl = u.toString().replace(/\/+$/, "");
  return { baseUrl, token };
}

export function parseMaxConcurrent(raw, { locale = "" } = {}) {
  if (raw === undefined) return undefined;
  const en = isEnLocale(locale);
  if (raw === true || raw === false || raw === null) {
    throw new Error(
      en
        ? "--max-concurrent must be a positive integer between 1 and 32"
        : "--max-concurrent 需要指定 1 到 32 之间的正整数（不能缺值或为负数）"
    );
  }
  const s = String(raw).trim();
  // 严格只接受十进制正整数，拒绝 1e1 / 0x10 / 4.0 / 04 等怪异写法
  if (!/^[1-9]\d*$/.test(s)) {
    throw new Error(
      en
        ? `--max-concurrent must be an integer between 1 and 32 (got: ${s || "empty"})`
        : `--max-concurrent 必须是 1 到 32 之间的正整数（收到: ${s || "空值"}）`
    );
  }
  const n = Number(s);
  if (n < 1 || n > 32) {
    throw new Error(
      en
        ? `--max-concurrent must be an integer between 1 and 32 (got: ${s})`
        : `--max-concurrent 必须是 1 到 32 之间的正整数（收到: ${s}）`
    );
  }
  return n;
}

function refreshWorkersOnSetup(configDir, { force = false } = {}) {
  const workersPath = path.join(configDir, "workers.json");
  const exists = fs.existsSync(workersPath);
  if (exists && !force) return [];
  const discovered = discoverLocalWorkers();
  // force 重跑时保留用户自定义的本机 worker，仅刷新内置 CLI 模板与能力元数据
  const workers = exists
    ? mergeDiscoveredWorkers(loadWorkersJson(configDir), discovered, { force: true }).workers
    : discovered;
  saveWorkersJson(configDir, workers);
  return workers;
}

export async function runHubSetup({
  configDir,
  listen = "0.0.0.0:8787",
  deviceId = "",
  apiToken = "",
  force = false,
  skipSkill = false,
  noDevice = undefined,
  env = process.env,
  maxConcurrent = undefined,
  locale = "",
  io = console,
} = {}) {
  fs.mkdirSync(configDir, { recursive: true });
  const normExplicitLocale = normalizeLocale(locale);
  const effectiveLocale = normExplicitLocale || resolveCliLocale({ env, configDir });
  const prevCfg = loadConfigJson(configDir);
  const explicitMaxConcurrent = parseMaxConcurrent(maxConcurrent, { locale: effectiveLocale });
  const effectiveNoDevice = noDevice !== undefined
    ? Boolean(noDevice)
    : resolveNoDeviceSetting({ env, cfg: prevCfg });
  const existingToken = loadOwnerToken(configDir, env);
  let finalToken = String(apiToken || "").trim() || existingToken;
  if (!finalToken) {
    finalToken = `ah_owner_${crypto.randomBytes(18).toString("base64url")}`;
  }
  const envPatch = { AH_API_TOKEN: finalToken };
  if (normExplicitLocale) envPatch.AH_LOCALE = normExplicitLocale;
  writeLockedAppEnvVars(configDir, envPatch);
  const en = isEnLocale(effectiveLocale);

  const addr = resolveListenAddr(listen || prevCfg.listen || "0.0.0.0:8787");
  loadOrCreateServerSecret(configDir);
  const resolvedDeviceId = sanitizeSlug(deviceId || prevCfg.deviceId || os.hostname(), "hub-local");

  const nextCfg = {
    ...prevCfg,
    mode: "hub",
    version: DAEMON_VERSION,
    deviceId: resolvedDeviceId,
    deviceName: prevCfg.deviceName || os.hostname(),
    listen: addr.listen,
    // 仅在显式传入 --max-concurrent 时覆写；未传则延续既有配置或默认 4
    maxConcurrent: explicitMaxConcurrent ?? (Number(prevCfg.maxConcurrent || 4) || 4),
  };
  delete nextCfg.hubPublicKey;
  if (noDevice !== undefined) {
    if (noDevice) nextCfg.noDevice = true;
    else delete nextCfg.noDevice;
  }
  saveConfigJson(configDir, nextCfg);

  let workers = [];
  if (!effectiveNoDevice) {
    workers = refreshWorkersOnSetup(configDir, { force });
  }

  const skills = installLocalSkills(resolveSkillsForHost({ mode: "hub" }), { skip: skipSkill });

  if (en) {
    io.log(`✓ Hub initialized (config dir: ${configDir})`);
    io.log(`  Listen: ${addr.listen}  (Console: ${addr.url}/)`);
    if (effectiveNoDevice) {
      io.log("  Local device worker pool: disabled (--no-device / AH_NO_DEVICE=1)");
    } else {
      const discoveredSummary = workers.length ? `: ${workers.map((w) => w.key).join(", ")}` : "";
      io.log(`  Local device ID: ${resolvedDeviceId} (${workers.length} local CLI agents discovered${discoveredSummary})`);
    }
    if (finalToken) {
      io.log(`  Owner token (saved to 0600 app.env; do not bookmark or embed in URLs): ${finalToken}`);
      io.log("  A one-time local sign-in link will be printed on startup, or enter the owner token on the login screen.");
    }
    if (skills.length) io.log(`  Installed controller skills: ${skills.join(", ")}`);
  } else {
    io.log(`✓ Hub 初始化完成（配置目录: ${configDir}）`);
    io.log(`  监听地址: ${addr.listen}  （控制台: ${addr.url}/）`);
    if (effectiveNoDevice) {
      io.log("  本机设备执行池: 已禁用 (--no-device / AH_NO_DEVICE=1)");
    } else {
      const discoveredSummary = workers.length ? `: ${workers.map((w) => w.key).join(", ")}` : "";
      io.log(`  本机设备 ID: ${resolvedDeviceId}（已发现 ${workers.length} 个本地 CLI Agent${discoveredSummary}）`);
    }
    if (finalToken) {
      io.log(`  机主 Token（已写入 0600 app.env，请勿把长期口令写进网址或书签）: ${finalToken}`);
      io.log("  启动后会打印一次性本机登录链接；也可在控制台登录页输入机主 Token。");
    }
    if (skills.length) io.log(`  已安装控制端 Skill: ${skills.join(", ")}`);
  }

  return { configDir, config: nextCfg, token: finalToken, workers };
}

export async function runDeviceJoin({
  configDir,
  joinUrl,
  deviceId = "",
  token = "",
  hosted = false,
  force = false,
  skipSkill = false,
  maxConcurrent = undefined,
  env = process.env,
  locale = "",
  homeDir = os.homedir(),
  platform = process.platform,
  fsImpl = fs,
  discoverWorkersFn = discoverLocalWorkers,
  fetchFn = globalThis.fetch,
  io = console,
} = {}) {
  const normExplicitLocale = normalizeLocale(locale);
  const parsed = parseJoinHubUrl(joinUrl, { locale: normExplicitLocale || resolveCliLocale({ env }) });
  const isHosted = Boolean(hosted);

  if (isHosted) {
    const effectiveLocale = normExplicitLocale || resolveCliLocale({ env, configDir });
    const en = isEnLocale(effectiveLocale);
    if (parsed.token) {
      const err = new Error(
        en
          ? "Hosted mode forbids embedding long-lived tokens in the Hub URL; use pairing exchange instead"
          : "托管受限模式禁止在 Hub 地址中嵌入长期凭据，请使用配对协议兑换本机凭据"
      );
      err.code = "hosted_url_token_forbidden";
      throw err;
    }

    const explicitMaxConcurrent = parseMaxConcurrent(maxConcurrent, { locale: effectiveLocale });
    const resolvedDeviceId = sanitizeSlug(deviceId || os.hostname(), "device");
    const targetConfigDir = configDir
      ? path.resolve(String(configDir))
      : deriveHostedDeviceConfigDir({ hubUrl: parsed.baseUrl, deviceId: resolvedDeviceId, homeDir, env });

    // 严禁托管连接复用或覆盖任何既有自托管配置目录
    assertNotSelfHostedConfigDir(targetConfigDir, { homeDir, fsImpl });
    fsImpl.mkdirSync(targetConfigDir, { recursive: true, mode: 0o700 });

    const prevCfg = loadConfigJson(targetConfigDir);
    const prevPolicy = loadHostedPolicy(targetConfigDir, { fsImpl });
    const finalDeviceId = sanitizeSlug(deviceId || prevCfg.deviceId || os.hostname(), "device");
    const hubChanged = Boolean(
      prevCfg.hubUrl && normalizeHostedHubUrl(prevCfg.hubUrl) !== normalizeHostedHubUrl(parsed.baseUrl)
    );
    const wasRevoked = Boolean(prevPolicy?.revoked);
    if (hubChanged || wasRevoked) {
      clearHostedSessionsDir(targetConfigDir, { fsImpl });
    }

    const finalToken = String(token || "").trim();
    const nextCfg = {
      ...prevCfg,
      mode: "device",
      hosted: true,
      version: DAEMON_VERSION,
      deviceId: finalDeviceId,
      deviceName: prevCfg.deviceName || os.hostname(),
      hubUrl: parsed.baseUrl,
      maxConcurrent: explicitMaxConcurrent ?? (Number(prevCfg.maxConcurrent || 4) || 4),
    };
    delete nextCfg.hubPublicKey;
    delete nextCfg.deviceToken;
    saveConfigJson(targetConfigDir, nextCfg);

    const envPatch = {};
    if (finalToken) envPatch.AH_API_TOKEN = finalToken;
    if (normExplicitLocale) envPatch.AH_LOCALE = normExplicitLocale;
    if (Object.keys(envPatch).length) {
      writeLockedAppEnvVars(targetConfigDir, envPatch, { fsImpl });
    }

    // 仅作本机发现清单展示：全部默认禁用、使用受限沙箱模板、绝不自动启用、绝不沿用全权限命令、不开放脚本
    const discoveredRaw = await discoverWorkersFn({ platform, homeDir, env });
    const { workers, discoveredTools } = buildHostedDiscoveredWorkers(discoveredRaw);
    saveWorkersJson(targetConfigDir, workers);

    const policy = initHostedDevicePolicy(targetConfigDir, {
      hubUrl: parsed.baseUrl,
      deviceId: finalDeviceId,
      discoveredTools,
      resetPermissions: true,
      rotateSecret: hubChanged || wasRevoked,
      fsImpl,
    });

    const skills = installLocalSkills(resolveSkillsForHost({ mode: "device" }), { skip: skipSkill });
    const sandboxReadyTools = discoveredTools.filter((t) => t.sandbox_supported).map((t) => t.key);
    const unsupportedTools = discoveredTools.filter((t) => !t.sandbox_supported).map((t) => t.key);

    if (en) {
      io.log(`✓ Configured hosted restricted device connection: ${parsed.baseUrl}`);
      io.log(`  Config dir (isolated): ${targetConfigDir}`);
      io.log(`  Local device ID: ${finalDeviceId}`);
      io.log("  Permissions: empty by default (0 enabled workers, 0 authorized directories; remote settings & transcripts locked off)");
      io.log(
        `  Locally discovered tools (all disabled): ${
          discoveredTools.length
            ? `sandbox-capable [${sandboxReadyTools.join(", ") || "none"}], unsupported/disabled [${unsupportedTools.join(", ") || "none"}]`
            : "none"
        }`
      );
      io.log(`  Next step: run ah ui --config "${targetConfigDir}" on this computer to authorize isolated directories and sandboxed tools.`);
      if (skills.length) io.log(`  Installed controller skills: ${skills.join(", ")}`);
    } else {
      io.log(`✓ 已配置托管受限模式电脑接入: ${parsed.baseUrl}`);
      io.log(`  独立配置目录: ${targetConfigDir}`);
      io.log(`  本机设备 ID: ${finalDeviceId}`);
      io.log("  初始权限: 空权限起步（已启用 Worker 0 个、已授权目录 0 个；已锁定禁止远程设置与过程摘录）");
      io.log(
        `  本机发现工具（均默认关闭）: ${
          discoveredTools.length
            ? `支持受限沙箱 [${sandboxReadyTools.join(", ") || "无"}]，无法保证沙箱保持关闭 [${unsupportedTools.join(", ") || "无"}]`
            : "无"
        }`
      );
      io.log(`  下一步：请在本机运行 ah ui --config "${targetConfigDir}" 显式授权隔离目录与受限工具。`);
      if (skills.length) io.log(`  已安装控制端 Skill: ${skills.join(", ")}`);
    }

    return {
      configDir: targetConfigDir,
      config: nextCfg,
      token: finalToken,
      workers,
      hosted: true,
      policy,
      discoveredTools,
    };
  }

  fs.mkdirSync(configDir, { recursive: true });
  const effectiveLocale = normExplicitLocale || resolveCliLocale({ env, configDir });
  const finalToken = String(token || parsed.token || "").trim();
  const prevCfg = loadConfigJson(configDir);
  const explicitMaxConcurrent = parseMaxConcurrent(maxConcurrent, { locale: effectiveLocale });
  const resolvedDeviceId = sanitizeSlug(deviceId || prevCfg.deviceId || os.hostname(), "device");

  const nextCfg = {
    ...prevCfg,
    mode: "device",
    version: DAEMON_VERSION,
    deviceId: resolvedDeviceId,
    deviceName: prevCfg.deviceName || os.hostname(),
    hubUrl: parsed.baseUrl,
    // 仅在显式传入 --max-concurrent 时覆写；未传则延续既有配置或默认 4
    maxConcurrent: explicitMaxConcurrent ?? (Number(prevCfg.maxConcurrent || 4) || 4),
  };
  delete nextCfg.hubPublicKey;
  saveConfigJson(configDir, nextCfg);
  const envPatch = {};
  if (finalToken) envPatch.AH_API_TOKEN = finalToken;
  if (normExplicitLocale) envPatch.AH_LOCALE = normExplicitLocale;
  if (Object.keys(envPatch).length) {
    writeLockedAppEnvVars(configDir, envPatch);
  }

  const workers = refreshWorkersOnSetup(configDir, { force });

  const skills = installLocalSkills(resolveSkillsForHost({ mode: "device" }), { skip: skipSkill });
  const en = isEnLocale(effectiveLocale);
  const discoveredSummary = workers.length ? `: ${workers.map((w) => w.key).join(", ")}` : "";
  if (en) {
    io.log(`✓ Configured device join to Hub: ${parsed.baseUrl}`);
    io.log(`  Local device ID: ${resolvedDeviceId} (${workers.length} local CLI agents discovered${discoveredSummary})`);
    if (skills.length) io.log(`  Installed controller skills: ${skills.join(", ")}`);
  } else {
    io.log(`✓ 已配置接入 Hub: ${parsed.baseUrl}`);
    io.log(`  本机设备 ID: ${resolvedDeviceId}（已发现 ${workers.length} 个本地 CLI Agent${discoveredSummary}）`);
    if (skills.length) io.log(`  已安装控制端 Skill: ${skills.join(", ")}`);
  }

  return { configDir, config: nextCfg, token: finalToken, workers };
}

export async function runAgentSetup({
  configDir,
  joinUrl,
  agentId,
  token = "",
  tokenFile = "",
  agentRole = "worker",
  command = "",
  cwd = os.homedir(),
  skipSkill = false,
  env = process.env,
  locale = "",
  fetchFn = globalThis.fetch,
  io = console,
} = {}) {
  fs.mkdirSync(configDir, { recursive: true });
  const normExplicitLocale = normalizeLocale(locale);
  const effectiveLocale = normExplicitLocale || resolveCliLocale({ env, configDir });
  const en = isEnLocale(effectiveLocale);
  const parsed = parseJoinHubUrl(joinUrl, { locale: effectiveLocale });
  const finalToken = String(token || parsed.token || "").trim();
  const resolvedTokenFile = tokenFile ? path.resolve(String(tokenFile)) : "";
  if (!agentId) {
    throw new Error(
      en
        ? "Agent mode requires --agent <id> or --node <id>"
        : "agent 模式必须指定 --agent <id> 或 --node <id>"
    );
  }

  const nextCfg = {
    mode: "agent",
    version: DAEMON_VERSION,
    agentId: sanitizeSlug(agentId),
    agentRole: agentRole === "leader" ? "leader" : "worker",
    hubUrl: parsed.baseUrl,
    ...(resolvedTokenFile ? { tokenFile: resolvedTokenFile } : {}),
    command,
    cwd,
  };
  saveConfigJson(configDir, nextCfg);

  let effectiveToken = finalToken;
  const envPatch = {};
  if (normExplicitLocale) envPatch.AH_LOCALE = normExplicitLocale;
  if (resolvedTokenFile) {
    if (!effectiveToken && fs.existsSync(resolvedTokenFile)) {
      try {
        effectiveToken = fs.readFileSync(resolvedTokenFile, "utf8").trim();
      } catch {}
    }
  } else if (finalToken) {
    envPatch.AH_API_TOKEN = finalToken;
  }
  if (Object.keys(envPatch).length) {
    writeLockedAppEnvVars(configDir, envPatch);
  }

  if (effectiveToken && parsed.baseUrl && typeof fetchFn === "function") {
    try {
      await fetchFn(`${parsed.baseUrl}/api/v1/agents/register`, {
        method: "POST",
        headers: {
          "User-Agent": BROWSER_USER_AGENT,
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${effectiveToken}`,
        },
        body: JSON.stringify({ id: nextCfg.agentId }),
        signal: AbortSignal.timeout(3000),
      });
    } catch {}
  }

  const skills = installLocalSkills(resolveSkillsForHost({ mode: "agent", agentRole: nextCfg.agentRole }), {
    skip: skipSkill,
  });
  if (en) {
    io.log(`✓ Configured standalone Agent (${nextCfg.agentId}) -> ${parsed.baseUrl}`);
    if (skills.length) io.log(`  Installed skills: ${skills.join(", ")}`);
  } else {
    io.log(`✓ 已配置独立 Agent (${nextCfg.agentId}) -> ${parsed.baseUrl}`);
    if (skills.length) io.log(`  已安装 Skill: ${skills.join(", ")}`);
  }
  return { configDir, config: nextCfg };
}

async function askPrompt(rl, text, defaultVal = "") {
  return new Promise((resolve) => {
    const suffix = defaultVal ? ` [${defaultVal}]` : "";
    rl.question(`${text}${suffix}: `, (ans) => {
      const v = String(ans || "").trim();
      resolve(v || defaultVal);
    });
  });
}

export async function maybeConfigureImessageWake({ configDir, rl, io = console, platform = process.platform, locale = "" } = {}) {
  if (platform !== "darwin") return false;
  const en = isEnLocale(normalizeLocale(locale) || resolveCliLocale({ env: process.env, configDir }));
  const yn = String(
    await askPrompt(
      rl,
      en
        ? "Allow this Mac to relay iMessage task reminders? (y/N)"
        : "是否允许这台 Mac 代发 iMessage 任务提醒？(y/N)",
      "N"
    )
  ).trim().toLowerCase();
  if (yn !== "y" && yn !== "yes") return false;
  let targets = [];
  while (targets.length === 0) {
    const raw = await askPrompt(
      rl,
      en
        ? "Enter allowed recipient contacts (E.164 phone or Apple ID email, comma-separated)"
        : "请输入允许接收提醒的联系人（E.164 手机号或 Apple ID 邮箱，多个用逗号分隔）",
      ""
    );
    const normalized = normalizeImessageWakeTargetsInput(raw);
    if (!normalized.ok) {
      io.log(
        en
          ? `  Invalid contact format; use E.164 phone (e.g. +14155550100) or Apple ID email: ${normalized.invalid.join(", ")}`
          : `  这些联系人格式不对，请改成 +8613800138000 或 name@icloud.com：${normalized.invalid.join(", ")}`
      );
      continue;
    }
    if (normalized.targets.length === 0) {
      io.log(
        en
          ? "  Please enter at least one phone number or Apple ID email."
          : "  至少填写一个允许接收提醒的手机号或 Apple ID 邮箱。"
      );
      continue;
    }
    targets = normalized.targets;
  }
  patchNodeAppEnv(
    configDir,
    {
      AH_IMESSAGE_WAKE: "1",
      AH_IMESSAGE_WAKE_TARGETS: targets.join(","),
    },
    { source: "local" }
  );
  io.log(
    en
      ? "  Enabled local iMessage reminders and saved allowed recipients. macOS may prompt for Messages automation permission on first send—please allow it."
      : "  已开启本机 iMessage 提醒，并写入允许接收的联系人。首次发送时 macOS 可能弹出「信息」自动化授权，请点允许。"
  );
  return true;
}

export async function runInteractiveSetup({ configDir, flags = {}, io = console } = {}) {
  const explicitLocale = flags.lang ? String(flags.lang) : "";
  const resolvedLocale = resolveCliLocale({ flags, env: process.env, configDir });
  const en = isEnLocale(resolvedLocale);
  const modeFlag = flags.mode || (flags.role === "hub" ? "hub" : flags.role === "node" ? "device" : "");
  if (flags.yes || modeFlag) {
    const mode = modeFlag || (flags.join ? "device" : "hub");
    if (mode === "agent") {
      if (flags["max-concurrent"] !== undefined) {
        throw new Error(
          en
            ? "--max-concurrent is only supported for device/hub mode, not standalone agent mode"
            : "--max-concurrent 仅适用于电脑设备模式，独立 Agent 模式不支持"
        );
      }
      return runAgentSetup({
        configDir,
        joinUrl: flags.join || flags.hub,
        agentId: (typeof flags.agent === "string" ? flags.agent : "") || flags.node || "",
        token: flags.token || "",
        tokenFile: flags["token-file"] || "",
        agentRole: flags["agent-role"] || "worker",
        command: flags.command || "",
        skipSkill: Boolean(flags["skip-skill"]),
        locale: explicitLocale,
        io,
      });
    }
    const maxConcurrent = parseMaxConcurrent(flags["max-concurrent"], { locale: resolvedLocale });
    if (mode === "hub") {
      return runHubSetup({
        configDir,
        listen: flags.listen || "0.0.0.0:8787",
        deviceId: flags.device || flags.node || "",
        apiToken: flags.token || "",
        force: Boolean(flags.force),
        skipSkill: Boolean(flags["skip-skill"]),
        noDevice: flags["no-device"] !== undefined
          ? resolveNoDeviceSetting({ flags })
          : (flags.device || flags.node)
            ? false
            : undefined,
        maxConcurrent,
        locale: explicitLocale,
        io,
      });
    }
    if (mode === "device") {
      return runDeviceJoin({
        configDir,
        joinUrl: flags.join || flags.hub,
        deviceId: flags.device || flags.node || "",
        token: flags.token || "",
        hosted: Boolean(flags.hosted),
        force: Boolean(flags.force),
        skipSkill: Boolean(flags["skip-skill"]),
        maxConcurrent,
        locale: explicitLocale,
        io,
      });
    }
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (en) {
      io.log("Welcome to the a2a-hub v2.0 setup wizard:");
      io.log("  1) Run Hub on this machine (Web Console + SQLite + local CLI workers)");
      io.log("  2) Attach this computer as a worker node to an existing Hub");
      io.log("  3) Configure a standalone Agent CLI / HTTP node");
    } else {
      io.log("欢迎使用 a2a-hub v2.0 配置向导：");
      io.log("  1) 在本机运行 Hub 编排中台（含 Web 控制台 + SQLite 存储 + 本机 CLI 执行器）");
      io.log("  2) 把当前电脑作为执行节点挂载到已有 Hub");
      io.log("  3) 仅配置独立 Agent CLI / HTTP 接入");
    }
    const choice = await askPrompt(rl, en ? "Select deployment mode (1/2/3)" : "请选择部署模式 (1/2/3)", "1");
    if (choice === "3") {
      if (flags["max-concurrent"] !== undefined) {
        throw new Error(
          en
            ? "--max-concurrent is only supported for device/hub mode, not standalone agent mode"
            : "--max-concurrent 仅适用于电脑设备模式，独立 Agent 模式不支持"
        );
      }
      const url = await askPrompt(rl, en ? "Hub URL" : "请输入 Hub 地址", "http://127.0.0.1:8787");
      const agentId = await askPrompt(rl, en ? "Agent ID" : "请输入 Agent ID", "");
      const token = await askPrompt(rl, en ? "Agent Token" : "请输入 Agent Token", "");
      return runAgentSetup({ configDir, joinUrl: url, agentId, token, locale: explicitLocale, io });
    }
    const maxConcurrent = parseMaxConcurrent(flags["max-concurrent"], { locale: resolvedLocale });
    if (choice === "2") {
      const url = await askPrompt(
        rl,
        en ? "Hub join URL (may include token, e.g. http://<token>@<ip>:8787)" : "请输入 Hub 挂载地址（可包含 token，如 http://<token>@<ip>:8787）",
        ""
      );
      const devId = await askPrompt(rl, en ? "Device name / ID" : "本机设备名称/ID", sanitizeSlug(os.hostname()));
      const joined = await runDeviceJoin({
        configDir,
        joinUrl: url,
        deviceId: devId,
        maxConcurrent,
        locale: explicitLocale,
        io,
      });
      await maybeConfigureImessageWake({ configDir, rl, io, locale: resolvedLocale });
      return joined;
    }
    const listen = await askPrompt(rl, en ? "Hub HTTP listen address" : "Hub HTTP 监听地址", "0.0.0.0:8787");
    const devId = await askPrompt(rl, en ? "Local device ID" : "本机设备 ID", sanitizeSlug(os.hostname()));
    const hub = await runHubSetup({
      configDir,
      listen,
      deviceId: devId,
      maxConcurrent,
      locale: explicitLocale,
      io,
    });
    await maybeConfigureImessageWake({ configDir, rl, io, locale: resolvedLocale });
    return hub;
  } finally {
    rl.close();
  }
}
