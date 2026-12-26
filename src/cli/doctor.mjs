// 只读健康自检（ah doctor）。
// 检查配置完整性、密钥文件权限、SQLite 数据库与 Hub 连通性，绝不修改任何状态。

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BROWSER_USER_AGENT,
  isT3Worker,
  loadConfigJson,
  loadOwnerToken,
  loadT3TrustedFolders,
  loadWorkersJson,
  readJsonIfExists,
  readLiveHubUrl,
  resolveNoDeviceSetting,
  resolveT3SettingsPath,
  validateWorkerCommand,
  whichBinary,
} from "../core/config.mjs";
import { inspectT3McpStatus } from "../core/t3-mcp-auth.mjs";
import {
  readNodeAppEnvState,
  resolveImessageWakeEnabled,
  resolveRemoteDeviceSettingsWithSource,
} from "../core/node-config.mjs";
import { inspectInstalledService, resolveStableNodeExec, sameExecPath } from "../core/node-runtime.mjs";
import { buildProcEnv, resolveNodeCmdShim, splitCommandLine } from "../core/proc.mjs";
import { readServerSecret } from "../core/server-secret.mjs";
import { readDaemonLockState } from "../core/daemon-lock.mjs";
import { sanitizeDoctorReport } from "../core/device-settings.mjs";
import { isEnLocale, localizeHubSystemText } from "../core/i18n.mjs";
import { parseImessageWakeTargets } from "../core/wake-channels.mjs";

const T3_VALUE_FLAGS = new Set([
  "--base-dir",
  "--title",
  "--provider",
  "--model",
  "--option",
  "--worktree",
  "--branch",
  "--output-schema",
  "--log-level",
  "--completions",
]);

const T3_TEMPLATE_PLACEHOLDERS = new Set(["{model_args}", "{thinking_args}"]);

function hasConfiguredT3DefaultModel({ homeDir = os.homedir(), env = process.env } = {}) {
  const settingsPath = resolveT3SettingsPath(homeDir, env);
  if (!fs.existsSync(settingsPath)) return null;
  const s = readJsonIfExists(settingsPath, null);
  if (!s || typeof s !== "object") return null;
  if (s.defaultModelSelection && s.defaultModelSelection.model) return true;
  if (s.projectSettingsOverrides && typeof s.projectSettingsOverrides === "object") {
    for (const projCfg of Object.values(s.projectSettingsOverrides)) {
      if (projCfg?.defaultModelSelection?.model) return true;
    }
  }
  return false;
}

function expandDoctorT3Path(raw, { homeDir = os.homedir(), platform = process.platform, env = process.env } = {}) {
  const s = String(raw || "").trim();
  const isWin = platform === "win32";
  const pApi = isWin ? path.win32 : path.posix;
  const t3Home = String(env?.T3CODE_HOME || "").trim();
  if (!s) return t3Home ? pApi.join(t3Home, "scratch") : pApi.join(homeDir, ".t3", "scratch");
  if (s === "~/.t3/scratch" || (isWin && s === "~\\.t3\\scratch")) {
    return t3Home ? pApi.join(t3Home, "scratch") : pApi.join(homeDir, ".t3", "scratch");
  }
  if (s.startsWith("~/") || (isWin && s.startsWith("~\\"))) {
    return pApi.join(homeDir, s.slice(2));
  }
  return s;
}

function extractT3ProbeArgs(worker, { homeDir = os.homedir(), platform = process.platform, env = process.env } = {}) {
  const parts = splitCommandLine(worker?.command || "");
  let baseDir = "";
  let project = "";
  let idx = 1;
  if (parts[idx] === "thread" && parts[idx + 1] === "start") {
    idx += 2;
    while (idx < parts.length) {
      const tok = String(parts[idx] || "");
      if (tok === "--base-dir" && idx + 1 < parts.length) {
        baseDir = String(parts[idx + 1] || "").trim();
        idx += 2;
        continue;
      }
      if (tok.startsWith("--base-dir=")) {
        baseDir = tok.slice("--base-dir=".length).trim();
        idx += 1;
        continue;
      }
      if (T3_VALUE_FLAGS.has(tok)) {
        idx += 2;
        continue;
      }
      if (tok.startsWith("-") || T3_TEMPLATE_PLACEHOLDERS.has(tok)) {
        idx += 1;
        continue;
      }
      project = tok;
      break;
    }
  }
  if (!project || project === "{cwd}") {
    const rawCwd = String(worker?.cwd || "").trim();
    project = rawCwd && rawCwd !== "~" ? rawCwd : "";
  }
  return {
    baseDir: baseDir ? expandDoctorT3Path(baseDir, { homeDir, platform, env }) : "",
    project: expandDoctorT3Path(project, { homeDir, platform, env }),
  };
}

async function defaultProbeT3Worker(binPath, worker, { env = process.env, homeDir = os.homedir(), platform = process.platform } = {}) {
  const { baseDir, project } = extractT3ProbeArgs(worker, { homeDir, platform, env });
  const args = [
    "thread",
    "list",
    ...(baseDir ? ["--base-dir", baseDir] : []),
    "--project",
    project,
    "--json",
  ];
  const isWinBatch = platform === "win32" && /\.(?:cmd|bat)$/i.test(binPath);
  const nodeShim = isWinBatch ? resolveNodeCmdShim(binPath) : null;
  const execTarget = nodeShim ? nodeShim.node : isWinBatch ? (env.ComSpec || "cmd.exe") : binPath;
  const execArgs = nodeShim ? [...nodeShim.args, ...args] : isWinBatch ? ["/d", "/c", binPath, ...args] : args;
  const procEnv = buildProcEnv(env, platform);

  return await new Promise((resolve) => {
    try {
      execFile(
        execTarget,
        execArgs,
        { timeout: 3000, maxBuffer: 512 * 1024, windowsHide: true, env: procEnv },
        (err, stdout, stderr) => {
          if (!err) return resolve({ ok: true, project });
          const detail = String(stderr || stdout || err.message || "").trim();
          resolve({ ok: false, project, error: detail });
        }
      );
    } catch (err) {
      resolve({ ok: false, project, error: err?.message || String(err) });
    }
  });
}

function isMode0600(filePath) {
  try {
    if (process.platform === "win32") return true;
    const mode = fs.statSync(filePath).mode & 0o777;
    return (mode & 0o077) === 0;
  } catch {
    return true;
  }
}

async function collectRawDoctorChecks({
  configDir,
  fetchFn = globalThis.fetch,
  whichFn = whichBinary,
  probeT3Fn = undefined,
  env = process.env,
  homeDir = os.homedir(),
  platform = process.platform,
  fsImpl = fs,
  systemUnitDir = "/etc/systemd/system",
  skipHubProbe = false,
  locale = "",
} = {}) {
  const en = isEnLocale(locale);
  const t = (zhText, enText) => (en ? enText : zhText);
  const checks = [];
  const push = (level, msg) => checks.push({ level, msg });

  const cfgPath = path.join(configDir, "config.json");
  if (!fs.existsSync(cfgPath)) {
    push("FAIL", t(`缺少 ${cfgPath}，请先运行 ah up 或 ah join <url>`, `Missing ${cfgPath}; run \`ah up\` or \`ah join <url>\` first`));
  } else {
    push("OK", t(`已加载配置 ${cfgPath}`, `Loaded config ${cfgPath}`));
  }
  const cfg = loadConfigJson(configDir);
  const mode = cfg.mode || "hub";
  push("INFO", t(`运行模式: ${mode}  设备/节点 ID: ${cfg.deviceId || cfg.agentId || "-"}`, `Mode: ${mode}  Device/Node ID: ${cfg.deviceId || cfg.agentId || "-"}`));

  const envPath = path.join(configDir, "app.env");
  if (fs.existsSync(envPath)) {
    if (isMode0600(envPath)) push("OK", t("app.env 权限符合 0600 安全要求", "app.env permissions meet 0600 security requirement"));
    else push("WARN", t(`app.env 权限过宽，建议执行 chmod 600 ${envPath}`, `app.env permissions are too open; run \`chmod 600 ${envPath}\``));
  }

  const envState = readNodeAppEnvState(configDir, { processEnv: env });
  const mergedEnv = envState.mergedEnv;
  if (envState.overrides.length > 0) {
    // 仅打印被进程环境变量覆写的键名，严禁打印任何明文值或密钥。
    push(
      "INFO",
      t(
        `进程环境变量正在覆写本机配置键（优先于 app.env，修改 app.env 不会覆盖）: ${envState.overrides.join(", ")}`,
        `Process environment variables override local config keys (taking precedence over app.env): ${envState.overrides.join(", ")}`
      )
    );
  }

  const token = loadOwnerToken(configDir, env);
  if (!token) {
    push("WARN", t("未配置 AH_API_TOKEN（启动 Hub 时将自动生成机主口令）", "AH_API_TOKEN is not set (an owner token will be auto-generated when starting the Hub)"));
  } else {
    push("OK", t("已配置访问令牌（app.env / 环境变量）", "Access token configured (app.env / environment)"));
  }

  if (mode === "hub") {
    const secret = readServerSecret(configDir);
    if (secret) push("OK", t("Hub 统一密钥 server.secret 正常", "Hub master secret server.secret is healthy"));
    else push("WARN", t("Hub server.secret 尚未生成（首次启动时会自动创建）", "Hub server.secret not generated yet (auto-created on first start)"));

    const dbPath = path.join(configDir, "hub.db");
    if (fs.existsSync(dbPath)) {
      if (isMode0600(dbPath)) push("OK", t("hub.db 存在且权限安全", "hub.db exists with safe permissions"));
      else push("WARN", t(`建议限制 hub.db 权限为 0600 (${dbPath})`, `Recommend restricting hub.db permissions to 0600 (${dbPath})`));
    } else {
      push("INFO", t("hub.db 尚未创建（将在首次启动 Hub 后初始化）", "hub.db not created yet (initialized on first Hub start)"));
    }
  }

  const hasLocalDevice =
    mode === "device" || (mode === "hub" && !resolveNoDeviceSetting({ env: mergedEnv, cfg }));
  if (hasLocalDevice) {
    const remoteSettings = resolveRemoteDeviceSettingsWithSource(mergedEnv, mode === "hub");
    if (remoteSettings.enabled) {
      const srcDesc = remoteSettings.source === "default"
        ? t("本机 Hub 默认开启", "enabled by default on local Hub")
        : t(`来源: ${remoteSettings.source}`, `source: ${remoteSettings.source}`);
      push("INFO", t(`远程设备设置开关已开启（${srcDesc}）`, `Remote device settings enabled (${srcDesc})`));
    } else {
      const srcDesc =
        remoteSettings.source === "default"
          ? t("远端设备默认关闭，可在 app.env 设置 AH_REMOTE_DEVICE_SETTINGS=1 热开启", "disabled by default on remote devices; set AH_REMOTE_DEVICE_SETTINGS=1 in app.env to enable")
          : t(`来源: ${remoteSettings.source}`, `source: ${remoteSettings.source}`);
      push("INFO", t(`远程设备设置开关未开启（${srcDesc}）`, `Remote device settings disabled (${srcDesc})`));
    }
  }

  if (platform === "darwin" && (mode === "hub" || mode === "device")) {
    const wakeOn = resolveImessageWakeEnabled(mergedEnv, false);
    const targets = parseImessageWakeTargets(mergedEnv.AH_IMESSAGE_WAKE_TARGETS);
    if (!wakeOn) {
      push("INFO", t("本机 iMessage 任务提醒未开启（如需让这台 Mac 代发提醒，可在 ah setup 中打开，或在 app.env 设置 AH_IMESSAGE_WAKE=1）", "Local iMessage task reminders are disabled (enable in `ah setup` or set AH_IMESSAGE_WAKE=1 in app.env)"));
    } else if (targets.length === 0) {
      push("WARN", t("已开启 AH_IMESSAGE_WAKE=1，但 AH_IMESSAGE_WAKE_TARGETS 为空；请填写允许接收提醒的手机号或 Apple ID 邮箱，否则本机不会代发", "AH_IMESSAGE_WAKE=1 is enabled, but AH_IMESSAGE_WAKE_TARGETS is empty; add allowed phone numbers or Apple ID emails"));
    } else {
      push("OK", t(`本机 iMessage 任务提醒已开启，允许接收 ${targets.length} 个联系人`, `Local iMessage task reminders enabled (${targets.length} allowed recipient${targets.length === 1 ? "" : "s"})`));
    }
  }

  if (mode === "hub" || mode === "device") {
    const workers = loadWorkersJson(configDir);
    const enabledWorkers = workers.filter((w) => w && w.enabled !== false);
    push("OK", t(`workers.json 共配置 ${workers.length} 个本地 Agent（启用 ${enabledWorkers.length} 个）`, `workers.json has ${workers.length} local agents configured (${enabledWorkers.length} enabled)`));
    for (const w of enabledWorkers) {
      const label = w.key || w.name || t("(未命名)", "(unnamed)");
      const check = validateWorkerCommand(w, { env, homeDir, platform, fsImpl, whichFn });
      if (check.ok) {
        push("OK", t(`Worker ${label} CLI 可用: ${check.resolved}`, `Worker ${label} CLI available: ${check.resolved}`));
        if (isT3Worker(w)) {
          const effectiveProbeT3 =
            typeof probeT3Fn === "function"
              ? probeT3Fn
              : (probeT3Fn !== null && whichFn === whichBinary && fsImpl === fs ? defaultProbeT3Worker : null);
          if (effectiveProbeT3) {
            const probe = await effectiveProbeT3(check.resolved, w, { env, homeDir, platform });
            if (probe?.ok) {
              push("OK", t(`Worker ${label} 对应的 T3 Code 服务在线且工作区可用`, `T3 Code server for worker ${label} is online and workspace is ready`));
              const hasDefModel = hasConfiguredT3DefaultModel({ homeDir, env });
              if (hasDefModel === false) {
                push(
                  "INFO",
                  t(
                    `Worker ${label} 对应的 T3 Code 尚未设置默认模型（可在 T3 Code 桌面端为项目选定默认模型，或在中台为 t3 配置 <provider>/<model>，否则派单可能提示 Pass modelSelection）`,
                    `T3 Code for worker ${label} has no default model set (choose one in T3 Code or configure <provider>/<model> in the hub)`
                  )
                );
              }
            } else {
              const detail = String(probe?.error || "").trim();
              if (/No running T3 Code server|Could not reach the T3 Code server/i.test(detail)) {
                push(
                  "WARN",
                  t(
                    `Worker ${label} 依赖的 T3 Code 后台服务未运行或不可达（请打开 T3 Code 桌面端，或执行 t3 up / t3 service install 启动）`,
                    `T3 Code server required by worker ${label} is not running or unreachable (open T3 Code desktop or run \`t3 up\`)`
                  )
                );
              } else if (/No T3 Code project matches/i.test(detail)) {
                push(
                  "WARN",
                  t(
                    `Worker ${label} 配置的工作区尚未在 T3 Code 中登记（请在 T3 Code 打开一次默认工作区 ~/.t3/scratch 或执行 t3 project add <目录>）`,
                    `Workspace for worker ${label} is not registered in T3 Code (open ~/.t3/scratch in T3 Code or run \`t3 project add <dir>\`)`
                  )
                );
              } else {
                push(
                  "WARN",
                  t(
                    `Worker ${label} T3 Code 服务探活未通过: ${detail.slice(0, 180) || "未知错误"}`,
                    `T3 Code server probe failed for worker ${label}: ${detail.slice(0, 180) || "unknown error"}`
                  )
                );
              }
            }
          } else {
            push(
              "INFO",
              t(
                `Worker ${label} 依赖本机 T3 Code 桌面端或后台服务在线（离线时派单会报错；可打开 T3 Code 或执行 t3 up / t3 service install 启动）`,
                `Worker ${label} requires local T3 Code desktop or background server to be online`
              )
            );
          }
        }
      } else if (check.code === "not_found" || check.code === "missing_command") {
        push("WARN", t(`Worker ${label} CLI 不可用或缺失: ${check.bin || "(未配置 command)"}`, `Worker ${label} CLI unavailable or missing: ${check.bin || "(command not set)"}`));
      } else {
        push("WARN", t(`Worker ${label} CLI 不可执行: ${check.reason}`, `Worker ${label} CLI not executable: ${check.reason}`));
      }
    }

    const enabledT3Workers = enabledWorkers.filter(isT3Worker);
    if (enabledT3Workers.length > 0) {
      const mcpStatus = inspectT3McpStatus({
        configDir,
        homeDir,
        env,
        worker: enabledT3Workers[0],
        fsImpl,
      });
      if (mcpStatus.ready) {
        const remainMs = Number(mcpStatus.expires_at) - Date.now();
        const remainDays = remainMs / 86_400_000;
        push("OK", t(`T3 原生控制已启用，凭据剩余约 ${Math.max(0, remainDays).toFixed(1)} 天`, `T3 native control enabled (credentials valid for ~${Math.max(0, remainDays).toFixed(1)} days)`));
        if (remainDays < 3) {
          push("WARN", t("T3 MCP 授权将在 3 天内到期，请重新执行 ah workers auth t3 续期", "T3 MCP authorization expires within 3 days; run `ah workers auth t3` to renew"));
        }
      } else if (mcpStatus.reason === "expired" || mcpStatus.expired) {
        push("WARN", t("T3 MCP 授权已过期，请重新运行 ah workers auth t3 以恢复运行中纠偏与中止", "T3 MCP authorization expired; run `ah workers auth t3` to restore live steer and abort"));
      } else if (mcpStatus.reason === "server_offline") {
        push("WARN", t("T3 MCP 已授权但本机 T3 Code 服务当前离线，steer_mode 将保持 none", "T3 MCP is authorized but local T3 Code server is offline (steer_mode stays none)"));
      } else {
        push("INFO", t("当前为 CLI 基础模式，不支持运行中纠偏/中止；执行 ah workers auth t3 可开启原生控制", "Running in basic CLI mode (no live steer/abort); run `ah workers auth t3` to enable native control"));
      }
    }
    if (enabledT3Workers.length > 0) {
      const trustedRes = loadT3TrustedFolders({ homeDir, env, platform, fsImpl });
      if (trustedRes.status === "absent") {
        push(
          "INFO",
          t(
            `T3 可信文件夹清单未配置 (${trustedRes.filePath})，T3 Worker 当前回退 workspace_root 扫描模式`,
            `T3 trusted folders list not configured (${trustedRes.filePath}); falling back to workspace_root scan mode`
          )
        );
      } else if (trustedRes.status === "empty_explicit") {
        push(
          "INFO",
          t(
            `T3 可信文件夹清单已显式配置为空 (${trustedRes.filePath})，T3 工作区暴露已关闭（不回退 workspace_root）`,
            `T3 trusted folders list is explicitly empty (${trustedRes.filePath}); workspace exposure disabled (no fallback to workspace_root)`
          )
        );
      } else if (trustedRes.status === "ok") {
        if (trustedRes.warnings.length === 0) {
          push(
            "OK",
            t(
              `T3 可信文件夹清单正常 (${trustedRes.filePath}): 已加载 ${trustedRes.workspaces.length} 个工作区`,
              `T3 trusted folders list healthy (${trustedRes.filePath}): loaded ${trustedRes.workspaces.length} workspace(s)`
            )
          );
        } else {
          push(
            "OK",
            t(
              `T3 可信文件夹清单生效 (${trustedRes.filePath}): 已加载 ${trustedRes.workspaces.length} 个工作区（跳过 ${trustedRes.warnings.length} 条异常/冲突项）`,
              `T3 trusted folders list active (${trustedRes.filePath}): loaded ${trustedRes.workspaces.length} workspace(s) (${trustedRes.warnings.length} invalid/conflicting skipped)`
            )
          );
          for (const itemWarn of trustedRes.warnings) {
            push(
              "WARN",
              t(
                `T3 可信文件夹项已跳过 [${itemWarn.code}]: ${itemWarn.message}`,
                `Skipped T3 trusted folder entry [${itemWarn.code}]: ${localizeHubSystemText(itemWarn.message, locale)}`
              )
            );
          }
        }
      } else if (trustedRes.status === "all_filtered_empty") {
        push(
          "WARN",
          t(
            `T3 可信文件夹清单异常（fail-closed，已暴露空清单 [] 且不回退 workspace_root）：${trustedRes.filePath} 共 ${trustedRes.rawCount} 项但全部被过滤，请修复后重试`,
            `T3 trusted folders list invalid (fail-closed, exposing [] without fallback): all ${trustedRes.rawCount} entries in ${trustedRes.filePath} were filtered out`
          )
        );
        for (const itemWarn of trustedRes.warnings) {
          push(
            "WARN",
            t(
              `T3 可信文件夹项已跳过 [${itemWarn.code}]: ${itemWarn.message}`,
              `Skipped T3 trusted folder entry [${itemWarn.code}]: ${localizeHubSystemText(itemWarn.message, locale)}`
            )
          );
        }
      } else if (trustedRes.status === "error") {
        push(
          "WARN",
          t(
            `T3 可信文件夹清单异常（fail-closed，已暴露空清单 [] 且不回退 workspace_root）：${trustedRes.errorMessage}`,
            `T3 trusted folders list error (fail-closed, exposing [] without fallback): ${trustedRes.errorMessage}`
          )
        );
      }

      if (trustedRes.active) {
        const overridden = enabledT3Workers.filter(
          (w) =>
            w &&
            Object.prototype.hasOwnProperty.call(w, "workspace_root") &&
            w.workspace_root !== undefined &&
            w.workspace_root !== null
        );
        if (overridden.length > 0) {
          const labels = overridden.map((w) => w.key || w.name || "t3").join(en ? ", " : "、");
          push(
            "INFO",
            t(
              `Worker ${labels} 的 workspace_root 配置已被 T3 可信文件夹清单覆盖忽略（如需恢复 workspace_root 模式请移除 ${trustedRes.filePath}）`,
              `workspace_root for worker ${labels} is overridden by T3 trusted folders list (remove ${trustedRes.filePath} to restore)`
            )
          );
        }
      }
    }
  }

  const lockState = readDaemonLockState(configDir);
  if (lockState.status === "running") {
    push("OK", t(`本地守护进程运行中 (pid=${lockState.pid})`, `Local daemon is running (pid=${lockState.pid})`));
  } else if (lockState.status === "stale") {
    push("WARN", t(`检测到陈旧锁文件 daemon.lock (pid=${lockState.pid ?? "?"})，本机守护进程未运行；请运行 ah service --ensure 恢复`, `Stale daemon.lock detected (pid=${lockState.pid ?? "?"}), daemon not running; run \`ah service --ensure\` to recover`));
  } else {
    push("INFO", t("本地守护进程当前未运行（如需后台常驻，请运行 ah service 或 ah daemon）", "Local daemon is not running (run `ah service` or `ah daemon` to run in background)"));
  }

  // 仅当本配置目录实际安装过自启服务时巡检其 Node 入口，避免未安装自启的用户被刷屏干扰。
  const svcInfo = inspectInstalledService({ configDir, homeDir, platform, fsImpl, systemUnitDir });
  if (svcInfo.installed) {
    if (!svcInfo.nodeExec || !svcInfo.nodeExists) {
      push(
        "WARN",
        t(
          `自启服务（${svcInfo.kind}）指向的 Node 二进制已不存在: ${svcInfo.nodeExec || "(未解析)"}；请运行 ah service --config ${configDir} 刷新`,
          `Autostart service (${svcInfo.kind}) points to missing Node binary: ${svcInfo.nodeExec || "(unresolved)"}; run \`ah service --config ${configDir}\` to refresh`
        )
      );
    } else if (svcInfo.nodeIsVersioned) {
      const resolved = resolveStableNodeExec({
        execPath: svcInfo.nodeExec,
        env,
        homeDir,
        platform,
        fsImpl,
      });
      if (resolved.isStable && !sameExecPath(resolved.execPath, svcInfo.nodeExec, platform)) {
        push(
          "WARN",
          t(
            `自启服务（${svcInfo.kind}）仍使用易失的版本化 Node 路径: ${svcInfo.nodeExec}；升级 Node 后可能无法拉起，建议运行 ah service --config ${configDir} 刷新为稳定路径（${resolved.execPath}）`,
            `Autostart service (${svcInfo.kind}) uses a versioned Node path: ${svcInfo.nodeExec}; run \`ah service --config ${configDir}\` to switch to stable path (${resolved.execPath})`
          )
        );
      } else {
        // 如纯 nvm 环境无稳定入口，刷新后仍为原路径，降级为 INFO 避免产生无法消除的常驻告警。
        push(
          "INFO",
          t(
            `自启服务（${svcInfo.kind}）使用版本管理器 Node 路径: ${svcInfo.nodeExec}（当前未找到稳定软链入口）；切换或清理该 Node 版本后请重新运行 ah service --config ${configDir}`,
            `Autostart service (${svcInfo.kind}) uses a version-manager Node path: ${svcInfo.nodeExec} (no stable symlink found); re-run \`ah service --config ${configDir}\` after switching Node versions`
          )
        );
      }
    } else {
      push("OK", t(`自启服务（${svcInfo.kind}）Node 路径稳定: ${svcInfo.nodeExec}`, `Autostart service (${svcInfo.kind}) Node path is stable: ${svcInfo.nodeExec}`));
    }
  }

  if (!skipHubProbe) {
    const rt = readJsonIfExists(path.join(configDir, "hub_runtime.json"), null);
    const checkUrl = mode === "hub" ? (rt?.url || readLiveHubUrl(configDir)) : cfg.hubUrl;
    if (checkUrl) {
      try {
        const resp = await fetchFn(`${checkUrl.replace(/\/+$/, "")}/api/v1/health`, {
          headers: { "User-Agent": BROWSER_USER_AGENT, Accept: "application/json" },
        });
        if (resp.ok) {
          const data = await resp.json();
          push("OK", t(`Hub 健康探针可达: ${checkUrl} (v${data.version || "?"}, seq=${data.seq ?? "?"})`, `Hub health probe reachable: ${checkUrl} (v${data.version || "?"}, seq=${data.seq ?? "?"})`));
        } else {
          push("WARN", t(`Hub 探针返回 HTTP ${resp.status}: ${checkUrl}`, `Hub probe returned HTTP ${resp.status}: ${checkUrl}`));
        }
      } catch (err) {
        push("WARN", t(`Hub 暂不可达 (${checkUrl}): ${err?.message || err}`, `Hub currently unreachable (${checkUrl}): ${err?.message || err}`));
      }
    }
  }

  return checks;
}

// 供设备守护进程上报的结构化只读自检报告：上报前先做一次凭据脱敏与条数/长度截断，
// Hub 入内存前还会再次脱敏（双层脱敏防任何意外泄漏）。
export async function collectDoctorReport({
  configDir,
  fetchFn = globalThis.fetch,
  whichFn = whichBinary,
  probeT3Fn = undefined,
  env = process.env,
  homeDir = os.homedir(),
  platform = process.platform,
  fsImpl = fs,
  systemUnitDir = "/etc/systemd/system",
  skipHubProbe = false,
  requestId = "",
  now = Date.now(),
  locale = "",
} = {}) {
  const rawChecks = await collectRawDoctorChecks({
    configDir,
    fetchFn,
    whichFn,
    probeT3Fn,
    env,
    homeDir,
    platform,
    fsImpl,
    systemUnitDir,
    skipHubProbe,
    locale,
  });
  const sanitized = sanitizeDoctorReport(
    {
      checked_at: now,
      platform,
      request_id: requestId,
      checks: rawChecks.map((c) => ({ level: c.level, message: c.msg })),
    },
    { requestId, now }
  );
  return {
    ok: sanitized.summary.fail === 0,
    ...sanitized,
  };
}

export async function runDoctor({
  configDir,
  fetchFn = globalThis.fetch,
  whichFn = whichBinary,
  probeT3Fn = undefined,
  io = console,
  env = process.env,
  homeDir = os.homedir(),
  platform = process.platform,
  fsImpl = fs,
  systemUnitDir = "/etc/systemd/system",
  locale = "",
} = {}) {
  const checks = await collectRawDoctorChecks({
    configDir,
    fetchFn,
    whichFn,
    probeT3Fn,
    env,
    homeDir,
    platform,
    fsImpl,
    systemUnitDir,
    skipHubProbe: false,
    locale,
  });
  let hasFail = false;
  for (const c of checks) {
    if (c.level === "FAIL") hasFail = true;
    io.log(`[${c.level}] ${c.msg}`);
  }
  return hasFail ? 1 : 0;
}
