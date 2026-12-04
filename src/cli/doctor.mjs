// 只读健康自检（ah doctor）。
// 检查配置完整性、密钥文件权限、SQLite 数据库与 Hub 连通性，绝不修改任何状态。

import fs from "node:fs";
import path from "node:path";
import {
  BROWSER_USER_AGENT,
  findCliSpec,
  loadConfigJson,
  loadOwnerToken,
  loadWorkersJson,
  readJsonIfExists,
  readLiveHubUrl,
  resolveSpecBinary,
  whichBinary,
} from "../core/config.mjs";
import { splitCommandLine } from "../core/proc.mjs";
import { readServerSecret } from "../core/server-secret.mjs";
import { readDaemonLockState } from "../core/daemon-lock.mjs";

function isMode0600(filePath) {
  try {
    if (process.platform === "win32") return true;
    const mode = fs.statSync(filePath).mode & 0o777;
    return (mode & 0o077) === 0;
  } catch {
    return true;
  }
}

export async function runDoctor({ configDir, fetchFn = globalThis.fetch, whichFn = whichBinary, io = console } = {}) {
  const checks = [];
  const push = (level, msg) => checks.push({ level, msg });

  const cfgPath = path.join(configDir, "config.json");
  if (!fs.existsSync(cfgPath)) {
    push("FAIL", `缺少 ${cfgPath}，请先运行 ah up 或 ah join <url>`);
  } else {
    push("OK", `已加载配置 ${cfgPath}`);
  }
  const cfg = loadConfigJson(configDir);
  const mode = cfg.mode || "hub";
  push("INFO", `运行模式: ${mode}  设备/节点 ID: ${cfg.deviceId || cfg.agentId || "-"}`);

  const envPath = path.join(configDir, "app.env");
  if (fs.existsSync(envPath)) {
    if (isMode0600(envPath)) push("OK", "app.env 权限符合 0600 安全要求");
    else push("WARN", `app.env 权限过宽，建议执行 chmod 600 ${envPath}`);
  }

  const token = loadOwnerToken(configDir);
  if (!token) {
    push("WARN", "未配置 AH_API_TOKEN（启动 Hub 时将自动生成机主口令）");
  } else {
    push("OK", "已配置访问令牌（app.env / 环境变量）");
  }

  if (mode === "hub") {
    const secret = readServerSecret(configDir);
    if (secret) push("OK", "Hub 统一密钥 server.secret 正常");
    else push("WARN", "Hub server.secret 尚未生成（首次启动时会自动创建）");

    const dbPath = path.join(configDir, "hub.db");
    if (fs.existsSync(dbPath)) {
      if (isMode0600(dbPath)) push("OK", "hub.db 存在且权限安全");
      else push("WARN", `建议限制 hub.db 权限为 0600 (${dbPath})`);
    } else {
      push("INFO", "hub.db 尚未创建（将在首次启动 Hub 后初始化）");
    }
  }

  if (mode === "hub" || mode === "device") {
    const workers = loadWorkersJson(configDir);
    const enabledWorkers = workers.filter((w) => w && w.enabled !== false);
    push("OK", `workers.json 共配置 ${workers.length} 个本地 Agent（启用 ${enabledWorkers.length} 个）`);
    for (const w of enabledWorkers) {
      const parts = splitCommandLine(w.command || "");
      const cmdHead = String(parts[0] || "").trim();
      const spec =
        findCliSpec(w.platform || w.key) ||
        (cmdHead && cmdHead !== "{bin}" ? findCliSpec(path.basename(cmdHead)) : null);
      let resolvedBin = null;
      let expectedCmd = cmdHead;
      if (cmdHead && cmdHead !== "{bin}") {
        resolvedBin = whichFn(cmdHead);
      } else if (spec) {
        resolvedBin = resolveSpecBinary(spec, whichFn);
        expectedCmd = spec.bin || "";
      }
      const label = w.key || w.name || "(未命名)";
      if (resolvedBin) {
        push("OK", `Worker ${label} CLI 可用: ${resolvedBin}`);
      } else {
        push("WARN", `Worker ${label} CLI 不可用或缺失: ${expectedCmd || "(未配置 command)"}`);
      }
    }
  }

  const lockState = readDaemonLockState(configDir);
  if (lockState.status === "running") {
    push("OK", `本地守护进程运行中 (pid=${lockState.pid})`);
  } else if (lockState.status === "stale") {
    push("WARN", `检测到陈旧锁文件 daemon.lock (pid=${lockState.pid ?? "?"})，本机守护进程未运行；请运行 ah service --ensure 恢复`);
  } else {
    push("INFO", "本地守护进程当前未运行（如需后台常驻，请运行 ah service 或 ah daemon）");
  }

  const rt = readJsonIfExists(path.join(configDir, "hub_runtime.json"), null);
  const checkUrl = mode === "hub" ? (rt?.url || readLiveHubUrl(configDir)) : cfg.hubUrl;
  if (checkUrl) {
    try {
      const resp = await fetchFn(`${checkUrl.replace(/\/+$/, "")}/api/v1/health`, {
        headers: { "User-Agent": BROWSER_USER_AGENT, Accept: "application/json" },
      });
      if (resp.ok) {
        const data = await resp.json();
        push("OK", `Hub 健康探针可达: ${checkUrl} (v${data.version || "?"}, seq=${data.seq ?? "?"})`);
      } else {
        push("WARN", `Hub 探针返回 HTTP ${resp.status}: ${checkUrl}`);
      }
    } catch (err) {
      push("WARN", `Hub 暂不可达 (${checkUrl}): ${err?.message || err}`);
    }
  }

  let hasFail = false;
  for (const c of checks) {
    if (c.level === "FAIL") hasFail = true;
    io.log(`[${c.level}] ${c.msg}`);
  }
  return hasFail ? 1 : 0;
}
