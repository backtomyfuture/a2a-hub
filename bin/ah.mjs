#!/usr/bin/env node
// a2a-hub 统一 CLI 入口（ah）。
// 支持代理环境变量自动重拉起（Node >= 24 的 fetch 仅在进程启动时读取 NODE_USE_ENV_PROXY=1）。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  CLIENT_REQUEST_COMMANDS,
  OFFLINE_COMMANDS,
  parseSimpleFlags,
  shouldReexecWithProxy,
} from "../src/cli/flags.mjs";
import { isEnLocale, resolveCliLocale } from "../src/core/i18n.mjs";

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let _cachedVersion = "";

function readPackageVersion() {
  if (_cachedVersion) return _cachedVersion;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(APP_DIR, "package.json"), "utf8"));
    _cachedVersion = String(pkg?.version || "2.0.0");
  } catch {
    _cachedVersion = "2.0.0";
  }
  return _cachedVersion;
}

function formatTelemetryDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return "-";
  if (n < 1000) return `${Math.round(n)}ms`;
  const sec = n / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${min}m${rem}s`;
}

// 与真实客户端共用 readLiveHubUrl 解析目标地址，确保绝不会因多源分歧误跳远端 Hub 的代理重拉起。
async function resolveTargetHubUrlForProxy(configDir, flags = {}) {
  if (typeof flags.hub === "string" && flags.hub.trim()) {
    return flags.hub.trim();
  }
  try {
    const { readLiveHubUrl } = await import("../src/core/config.mjs");
    return String(readLiveHubUrl(configDir) || "").trim();
  } catch {
    return "";
  }
}

// 若环境配置了 HTTP(S)_PROXY 且尚未启用 NODE_USE_ENV_PROXY=1，自动原地重启使内置 fetch 生效。
// 仅对需要走代理/启动守护进程的子命令触发，避免离线命令与本地回环客户端请求双进程冷启动。
async function maybeReexecWithProxy({ cmd, flags, configDir } = {}) {
  // 无代理环境或已重拉起时零额外导入立即返回
  if (!shouldReexecWithProxy({ cmd, hubUrl: "", env: process.env })) return;
  if (CLIENT_REQUEST_COMMANDS.has(cmd)) {
    const hubUrl = await resolveTargetHubUrlForProxy(configDir, flags);
    if (!shouldReexecWithProxy({ cmd, hubUrl, env: process.env })) return;
  }
  const res = spawnSync(process.execPath, process.argv.slice(1), {
    stdio: "inherit",
    windowsHide: true,
    env: { ...process.env, NODE_USE_ENV_PROXY: "1", __AH_PROXY_REEXEC: "1" },
  });
  process.exit(res.status ?? 1);
}

async function parseDispatchOptions(flags, { locale = "zh-CN" } = {}) {
  const en = isEnLocale(locale);
  const out = {};
  if (flags.timeout !== undefined) {
    const n = flags.timeout === true || flags.timeout === "" ? NaN : Number(flags.timeout);
    if (!Number.isFinite(n) || n <= 0) {
      throw new Error(en ? "--timeout must be a number greater than 0" : "--timeout 必须是大于 0 的数字");
    }
    out.timeout_sec = n;
  }
  if (flags["max-retries"] !== undefined) {
    const n = flags["max-retries"] === true || flags["max-retries"] === "" ? NaN : Number(flags["max-retries"]);
    if (!Number.isFinite(n) || n < 0 || n > 5) {
      throw new Error(en ? "--max-retries must be a number between 0 and 5" : "--max-retries 必须是 0 到 5 之间的数字");
    }
    out.max_retries = Math.trunc(n);
  }
  if (flags.thinking !== undefined || flags.model !== undefined) {
    const { isValidModelInput, normalizeThinkingLevel } = await import("../src/core/thinking.mjs");
    if (flags.thinking !== undefined) {
      if (flags.thinking === true) {
        throw new Error(
          en
            ? "--thinking requires a level (off/low/medium/high/max or empty)"
            : "--thinking 需要指定思考等级 (off/low/medium/high/max 或留空)"
        );
      }
      out.thinking_level = normalizeThinkingLevel(flags.thinking, { strict: true });
    }
    if (flags.model !== undefined && flags.model !== true && !isValidModelInput(flags.model)) {
      throw new Error(
        en
          ? `Invalid model parameter: ${String(flags.model).slice(0, 40)}`
          : `非法模型参数: ${String(flags.model).slice(0, 40)}`
      );
    }
  }
  if (flags.workspace !== undefined) {
    const { validateWorkspaceName } = await import("../src/core/workspace.mjs");
    if (flags.workspace === true) {
      throw new Error(en ? "--workspace requires a workspace directory name" : "--workspace 需要指定工作区目录名");
    }
    out.workspace = validateWorkspaceName(String(flags.workspace));
  }
  if (flags.isolation !== undefined || flags["base-ref"] !== undefined) {
    const { validateGitBaseRef, validateWorkspaceIsolation } = await import("../src/core/workspace.mjs");
    if (flags.isolation !== undefined) {
      if (flags.isolation === true) {
        throw new Error(
          en ? "--isolation requires a mode (shared/worktree)" : "--isolation 需要指定隔离策略 (shared/worktree)"
        );
      }
      out.isolation = validateWorkspaceIsolation(String(flags.isolation));
    }
    if (flags["base-ref"] !== undefined) {
      if (flags["base-ref"] === true) {
        throw new Error(
          en
            ? "--base-ref requires a Git ref (branch name, tag, or commit)"
            : "--base-ref 需要指定 Git 基准引用（分支名、标签或 commit）"
        );
      }
      out.base_ref = validateGitBaseRef(String(flags["base-ref"]));
    }
  }
  return out;
}

async function parseSummarizeWorkspaceFlag(flags, { summarizeBy = "", locale = "zh-CN" } = {}) {
  if (flags["summarize-workspace"] === undefined) return "";
  const en = isEnLocale(locale);
  if (flags["summarize-workspace"] === true) {
    throw new Error(
      en
        ? "--summarize-workspace requires a workspace directory name"
        : "--summarize-workspace 需要指定收尾汇总工作区目录名"
    );
  }
  const { validateWorkspaceName } = await import("../src/core/workspace.mjs");
  const ws = validateWorkspaceName(String(flags["summarize-workspace"]));
  if (ws && !summarizeBy) {
    throw new Error(
      en
        ? "--summarize-workspace requires --summarize-by <agent_id>"
        : "--summarize-workspace 需要同时指定 --summarize-by <agent_id>"
    );
  }
  return ws;
}

function enrichTaskWorkspaceError(err, { locale = "zh-CN", hasSummarizeBy = false } = {}) {
  const code = String(err?.code || "").trim();
  if (!["workspace_required", "invalid_workspace", "workspace_unavailable", "workspace_not_found", "grant_unavailable"].includes(code)) {
    return err;
  }
  const en = isEnLocale(locale);
  const rawMsg = String(err?.message || err);
  const isSummaryTarget = hasSummarizeBy && /(收尾|汇总|summary)/i.test(rawMsg);
  const flagName = isSummaryTarget ? "--summarize-workspace" : "--workspace";
  const available = Array.isArray(err?.payload?.available_workspaces) ? err.payload.available_workspaces : [];
  let hint = "";
  if (code === "workspace_required") {
    const preview = available.slice(0, 12).join(en ? ", " : "、");
    const extra = available.length > 12 ? (en ? ` (+${available.length - 12} more)` : ` 等共 ${available.length} 个`) : "";
    hint = preview
      ? (en
          ? `Pass ${flagName} <name>. Available folders: ${preview}${extra}`
          : `请传入 ${flagName} <目录名>。可选授权目录：${preview}${extra}`)
      : (en ? `Pass ${flagName} <name> to select an authorized folder.` : `请传入 ${flagName} <目录名> 指定授权目录。`);
  } else if (code === "invalid_workspace") {
    hint = available.length
      ? (en
          ? `Check ${flagName} <name>; available folders: ${available.slice(0, 12).join(", ")}${available.length > 12 ? ` (+${available.length - 12} more)` : ""}`
          : `请检查 ${flagName} <目录名>；可选目录：${available.slice(0, 12).join("、")}${available.length > 12 ? ` 等共 ${available.length} 个` : ""}`)
      : (en
          ? `Pass a valid single-level folder name via ${flagName} <name>, or authorize/check workspaces on the target computer.`
          : `请通过 ${flagName} <目录名> 传入合法的一级子目录名，或在目标电脑确认已开启/授权工作区。`);
  } else if (code === "workspace_unavailable" || code === "workspace_not_found") {
    hint = en
      ? `Authorize or confirm the folder exists on the target computer, then retry with ${flagName} <name>.`
      : `请先在目标电脑授权或确认该目录存在，再使用 ${flagName} <目录名> 重试。`;
  } else if (code === "grant_unavailable") {
    hint = en
      ? "Re-authorize the workspace grant on the target computer before dispatching."
      : "请先在目标电脑重新完成本机工作区授权后再派发任务。";
  }
  if (!hint) return err;
  const wrapped = new Error(`${rawMsg}\n${en ? "Tip" : "提示"}: ${hint}`);
  wrapped.code = err.code;
  wrapped.status = err.status;
  wrapped.payload = err.payload;
  return wrapped;
}

const HELP_COMMANDS = {
  up: `  ah up [--listen 0.0.0.0:8787] [--no-device] [--service] [--skip-skill] [--config <dir>]
      一键初始化并在本机启动独立中台 Hub（含 Web 控制台 + SQLite + 可选本机 CLI 并发执行池）`,
  join: `  ah join <http://host:port> [--device <name>] [--service] [--config <dir>]
      通过短码配对接入已有 Hub，默认零工具
  ah join <http://host:port> --agent [--agent-role worker|leader] --node <id> --token-file <path> [--no-daemon] [--config <dir>]
      将当前环境作为独立 Agent 接入已有 Hub（支持仅保存凭据文件、搭配 ah service --ensure 保活）`,
  setup: `  ah setup [--mode hub|device|agent] [--config <dir>]
      运行配置向导`,
  daemon: `  ah daemon [--config <dir>]
      按 config.json 启动守护进程（Hub / Device / Agent）`,
  expose: `  ah expose [tailscale | cf <url> | status | off] [--auto-token] [--config <dir>]
      公网 HTTPS 一键暴露与 Cloudflare Bot 拦截探针`,
  service: `  ah service [--remove | --ensure | --system | --user] [--config <dir>]
      安装、检查或卸载开机自启后台服务`,
  doctor: `  ah doctor [--config <dir>]
      只读自检配置、权限、本地 CLI 与 Hub 连通性`,
  ui: `  ah ui [--port <port>] [--no-open] [--config <dir>]
      打开本机节点管理界面（Hub 同机在线时直达控制台 /#local-node；纯节点或离线时启动 127.0.0.1 精简回环服务）`,
  agents: `  ah agents [list [--json] [--enabled] [--online] [--category <coding|research|review|browser|quick|general>] | pause <id> | resume <id>]
      说明：--category 仅切换文本输出中优先展示的类别遥测统计，不过滤 Agent 列表`,
  workers: `  ah workers <list | scan [--probe-models] | upgrade [<key>] [--dry-run] [--json] | add | remove | auth t3 [--worker <key>] [--access <full-access|auto|approval-required>] [--browser | --no-browser] [--status | --revoke]> [...]
      管理本机 workers.json 可执行 Worker 列表（支持 --kind script [--output-mode json|text] [--args-schema <json|@file>] [--approval never|always] [--test [--test-inputs <json|@file>]]）；upgrade 按单个助手预览（--dry-run）并安全升级 claude/codex 内置模板，跳过任何手改并保留个性化设置；auth t3 默认纯本机免浏览器一键配对 T3 MCP（失败自动回退浏览器），也支持查看/撤销`,
  task: `  ah task <create | relay | list | show | reply | steer | cancel | stop | retry | resolve | delete> [...]
      创建/接力任务支持 [--inputs <json|@file>] [--parent <task_id>] [--coordinator] [--max-rounds <2-20>] [--max-subtasks <1-50>] [--allowed-agents <a,b>] [--model <m>] [--thinking <level>] [--workspace <name>] [--summarize-by <agent>] [--summarize-prompt <text>] [--summarize-workspace <name>] [--isolation shared|worktree] [--base-ref <ref>] [--receipt-schema <json|@file>] [--idempotency-key <key>] [--timeout <sec>] [--max-retries <0-5>]；retry <task_id> [--confirm-replay]；steer <task_id> --text <纠偏指令> [--idempotency-key <key>]；reply 支持 [--request-id <qreq_id>] [--idempotency-key <key>]；stop <context_id> [--root <root_task_id>] [--reason <说明>] 停止负责人异步协作`,
  workflow: `  ah workflow <start | list | show | confirm | revise | retry | skip | cancel> [...]
      显式传入 --steps 发起多步协作、查看进度、按 review_ref 确认或提交当前步修改（别名 ah flow；--step 为零基序号；retry <run_id> [--confirm-replay]）`,
  schedule: `  ah schedule <register <id> --name <名称> [--every 1d | --cron <expr>] [--disabled] [--agent <id>] | pause <id> | resume <id> | delete <id> | run <id> [--every 6d] -- <cmd...> | ok <id> [摘要] | fail <id> [原因] | noop <id> | list | hook <create|token|rotate|fire|cancel> <id>>`,
  file: `  ah file <upload <filepath> | download <file_id|uri> [--out <filepath>]>`,
  export: `  ah export --config <源目录> --out <archive.tar.gz>\n      停止中台后导出业务数据`,
  restore: `  ah restore --config <新目录> --from <archive.tar.gz>\n      校验并恢复到空目录`,
  "verify-export": `  ah verify-export --from <archive.tar.gz>\n      校验迁移归档`,
  report: `  ah report [--finding] [--dedupe <key>] [--ack <instruction_id>...] <text>
      在任务执行中通过本机代理上报一条工作动态并确认收到的指示（仅在受控任务环境生效，失败不阻断主任务）`,
  present: `  ah present [list | approve <id> | deny <id> | reply <id> <text>]`,
  inbox: `  ah inbox <check | list | pop | show | claim | heartbeat | complete | done | fail | ask | auth | updates> [...]`,
  update: `  ah update [--check] [--skip-skill]`,
};

const DAILY_HELP_KEYS = ["up", "join", "update", "doctor", "service"];

const HELP_GROUPS = [
  { title: "日常运维", keys: ["up", "join", "update", "doctor", "service", "ui", "setup", "daemon", "expose"] },
  { title: "任务与协作", keys: ["task", "workflow", "report", "present", "inbox", "agents", "workers"] },
  { title: "定时与文件", keys: ["schedule", "file", "export", "restore", "verify-export"] },
];

const HELP_COMMANDS_ALL = {
  up: `  ah up [--listen 0.0.0.0:8787] [--no-device] [--max-concurrent <1-32>] [--service] [--skip-skill] [--config <dir>]
      一键初始化并在本机启动独立中台 Hub（含 Web 控制台 + SQLite + 可选本机 CLI 并发执行池）`,
  join: `  ah join <http://host:port> [--device <name>] [--max-concurrent <1-32>] [--service] [--config <dir>]
      通过短码配对接入已有 Hub，默认零工具
  ah join <http://host:port> [--pair] --device <id> [--name <名称>] [--no-daemon] [--config <dir>]
      通过短码配对将当前电脑接入已有 Hub（独立配置目录、默认零工具，机主核对确认后单次兑换凭据）
  ah join <http://host:port> --agent [--agent-role worker|leader] --node <id> --token-file <path> [--no-daemon] [--config <dir>]
      将当前环境作为独立 Agent 接入已有 Hub（支持仅保存凭据文件、搭配 ah service --ensure 保活）`,
  setup: `  ah setup [--mode hub|device|agent] [--max-concurrent <1-32>] [--config <dir>]
      运行配置向导`,
};

const HELP_COMMANDS_EN = {
  up: `  ah up [--listen 0.0.0.0:8787] [--no-device] [--service] [--skip-skill] [--lang en|zh] [--config <dir>]
      Initialize and start a self-hosted Hub locally (Web Console + SQLite + optional local CLI worker pool)`,
  join: `  ah join <http://host:port> [--device <name>] [--service] [--config <dir>]
      Pair this computer with a short code; zero tools enabled by default
  ah join <http://host:port> --agent [--agent-role worker|leader] --node <id> --token-file <path> [--no-daemon] [--config <dir>]
      Connect this environment as a standalone agent (supports credential file + ah service --ensure)`,
  setup: `  ah setup [--mode hub|device|agent] [--lang en|zh] [--config <dir>]
      Run the interactive setup wizard`,
  daemon: `  ah daemon [--config <dir>]
      Start the daemon defined by config.json (Hub / Device / Agent)`,
  expose: `  ah expose [tailscale | cf <url> | status | off] [--auto-token] [--config <dir>]
      Expose the Hub over public HTTPS (Tailscale Funnel / Cloudflare probe)`,
  service: `  ah service [--remove | --ensure | --system | --user] [--config <dir>]
      Install, verify, or uninstall the auto-start background service`,
  doctor: `  ah doctor [--config <dir>]
      Read-only diagnostics for config, permissions, local CLIs, and Hub connectivity`,
  ui: `  ah ui [--port <port>] [--no-open] [--config <dir>]
      Open local node management UI (reuses Hub /#local-node when running locally; otherwise starts a 127.0.0.1 loopback server)`,
  agents: `  ah agents [list [--json] [--enabled] [--online] [--category <coding|research|review|browser|quick|general>] | pause <id> | resume <id>]
      List or pause/resume agents (--category selects preferred telemetry category in text view)`,
  workers: `  ah workers <list | scan [--probe-models] | upgrade [<key>] [--dry-run] [--json] | add | remove | auth t3 [--worker <key>] [--access <full-access|auto|approval-required>] [--browser | --no-browser] [--status | --revoke]> [...]
      Manage local workers.json (upgrade previews/applies safe per-assistant claude/codex template upgrades while preserving custom settings; supports --kind script with --args-schema, --approval never|always, --test; auth t3 pairs local T3 MCP)`,
  task: `  ah task <create | relay | list | show | reply | steer | cancel | stop | retry | resolve | delete> [...]
      Dispatch, relay, steer, cancel, or inspect tasks (supports --model, --thinking, --workspace, --summarize-by, --summarize-prompt, --summarize-workspace, --isolation, --coordinator, --inputs; retry <task_id> [--confirm-replay])`,
  workflow: `  ah workflow <start | list | show | confirm | revise | retry | skip | cancel> [...]
      Start multi-step workflows with explicit --steps, inspect runs, confirm or revise the current step with --review-ref (alias: ah flow; --step is 0-based; retry <run_id> [--confirm-replay])`,
  schedule: `  ah schedule <register <id> --name <name> [--every 1d | --cron <expr>] [--disabled] [--agent <id>] | pause <id> | resume <id> | delete <id> | run <id> [--every 6d] -- <cmd...> | ok <id> [summary] | fail <id> [reason] | noop <id> | list | hook <create|token|rotate|fire|cancel> <id>>`,
  file: `  ah file <upload <filepath> | download <file_id|uri> [--out <filepath>]>`,
  export: `  ah export --config <source-dir> --out <archive.tar.gz>\n      Export business data after stopping the Hub`,
  restore: `  ah restore --config <new-dir> --from <archive.tar.gz>\n      Verify and restore into an empty directory`,
  "verify-export": `  ah verify-export --from <archive.tar.gz>\n      Verify a migration archive`,
  report: `  ah report [--finding] [--dedupe <key>] [--ack <instruction_id>...] <text>
      Report mid-run progress or key findings via the local proxy inside a managed task`,
  present: `  ah present [list | approve <id> | deny <id> | reply <id> <text>]`,
  inbox: `  ah inbox <check | list | pop | show | claim | heartbeat | complete | done | fail | ask | auth | updates> [...]`,
  update: `  ah update [--check] [--skip-skill]`,
};

const HELP_GROUPS_EN = [
  { title: "Operations", keys: ["up", "join", "update", "doctor", "service", "ui", "setup", "daemon", "expose"] },
  { title: "Tasks & Orchestration", keys: ["task", "workflow", "report", "present", "inbox", "agents", "workers"] },
  { title: "Schedules & Files", keys: ["schedule", "file", "export", "restore", "verify-export"] },
];

const HELP_COMMANDS_ALL_EN = {
  up: `  ah up [--listen 0.0.0.0:8787] [--no-device] [--max-concurrent <1-32>] [--service] [--skip-skill] [--lang en|zh] [--config <dir>]
      Initialize and start a self-hosted Hub locally (Web Console + SQLite + optional local CLI worker pool)`,
  join: `  ah join <http://host:port> [--device <name>] [--max-concurrent <1-32>] [--service] [--config <dir>]
      Pair this computer with a short code; zero tools enabled by default
  ah join <http://host:port> [--pair] --device <id> [--name <label>] [--no-daemon] [--config <dir>]
      Pair this computer with a short code (isolated config dir, zero tools by default, single-use exchange after owner confirmation)
  ah join <http://host:port> --agent [--agent-role worker|leader] --node <id> --token-file <path> [--no-daemon] [--config <dir>]
      Connect this environment as a standalone agent (supports credential file + ah service --ensure)`,
  setup: `  ah setup [--mode hub|device|agent] [--max-concurrent <1-32>] [--lang en|zh] [--config <dir>]
      Run the interactive setup wizard`,
};

function helpText({ all = false, locale = "zh-CN" } = {}) {
  const en = isEnLocale(locale);
  if (en) {
    const header = `a2a-hub v${readPackageVersion()} — Personal Multi-Agent Orchestration Hub CLI

Usage:`;
    if (!all) {
      return `${header}
${DAILY_HELP_KEYS.map((key) => HELP_COMMANDS_EN[key]).join("\n")}

Run \`ah --help --all\` to view all commands (local UI, tasks, workflows, schedules, files, migration).
`;
    }
    const groups = HELP_GROUPS_EN.map(
      (group) => `\n${group.title}:\n${group.keys.map((key) => HELP_COMMANDS_ALL_EN[key] || HELP_COMMANDS_EN[key]).join("\n")}`
    ).join("\n");
    return `${header}
${groups}
`;
  }
  const header = `a2a-hub v${readPackageVersion()} — 个人多 Agent 编排中台 CLI

用法:`;
  if (!all) {
    return `${header}
${DAILY_HELP_KEYS.map((key) => HELP_COMMANDS[key]).join("\n")}

查看全部命令（含本机节点管理、任务、协作流、定时、文件与迁移），请运行 \`ah --help --all\`。
`;
  }
  const groups = HELP_GROUPS.map(
    (group) => `\n${group.title}:\n${group.keys.map((key) => HELP_COMMANDS_ALL[key] || HELP_COMMANDS[key]).join("\n")}`
  ).join("\n");
  return `${header}
${groups}
`;
}

const DAEMON_LOG_TS_RE = /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\]/;

function formatDaemonLogArgs(args) {
  // 避免重复拼接已有 ISO 时间戳前缀的日志行，确保后台服务日志每行都有时间与 PID 定位。
  const prefix = `[${new Date().toISOString()}] [pid=${process.pid}]`;
  if (args.length > 0 && typeof args[0] === "string" && DAEMON_LOG_TS_RE.test(args[0])) {
    return args;
  }
  if (args.length > 0 && typeof args[0] === "string") {
    return [`${prefix} ${args[0]}`, ...args.slice(1)];
  }
  return [prefix, ...args];
}

function createDaemonLogger(base = console) {
  return {
    log: (...args) => (base.log || console.log)(...formatDaemonLogArgs(args)),
    info: (...args) => (base.info || base.log || console.log)(...formatDaemonLogArgs(args)),
    warn: (...args) => (base.warn || base.error || console.warn)(...formatDaemonLogArgs(args)),
    error: (...args) => (base.error || console.error)(...formatDaemonLogArgs(args)),
    debug: (...args) => (base.debug || base.log || console.log)(...formatDaemonLogArgs(args)),
  };
}

async function runDaemon({ configDir, flags = {} }) {
  const {
    DAEMON_VERSION,
    loadAppEnv,
    loadConfigJson,
    loadOwnerToken,
    resolveClientToken,
    resolveNoDeviceSetting,
    sanitizeSlug,
  } = await import("../src/core/config.mjs");
  const { acquireDaemonLock } = await import("../src/core/daemon-lock.mjs");
  const cfg = loadConfigJson(configDir);
  const mode = cfg.mode || "hub";
  const releaseLock = acquireDaemonLock(configDir);
  const logger = createDaemonLogger();

  const daemonEn = isEnLocale(resolveCliLocale({ flags, env: process.env, configDir }));
  let cleanupFn = null;
  let shuttingDown = false;
  const onSignal = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const sigName = String(signal || "SIGNAL");
    logger.info(
      daemonEn
        ? `Received signal ${sigName}, stopping daemon (mode=${mode})...`
        : `收到退出信号 ${sigName}，正在停止守护进程 (mode=${mode})...`
    );
    // 强兜底超时（小于 Windows 5s 关机强杀阈值），防止在途请求拖慢关机或遗留 daemon.lock。
    const forceExitTimer = setTimeout(() => {
      logger.warn(
        daemonEn
          ? `Daemon shutdown timed out, forcing exit (mode=${mode}, signal=${sigName})`
          : `守护进程停止超时，强制退出 (mode=${mode}, signal=${sigName})`
      );
      releaseLock();
      process.exit(0);
    }, 4000);
    if (typeof forceExitTimer.unref === "function") forceExitTimer.unref();
    try {
      if (cleanupFn) await cleanupFn();
    } catch (err) {
      /* 退出清理异常不影响立即收口 */
      logger.warn(
        daemonEn
          ? `Daemon shutdown cleanup error: ${err?.message || err}`
          : `守护进程停止清理异常: ${err?.message || err}`
      );
    } finally {
      clearTimeout(forceExitTimer);
      releaseLock();
      logger.info(
        daemonEn
          ? `Daemon exited (mode=${mode}, signal=${sigName})`
          : `守护进程已退出 (mode=${mode}, signal=${sigName})`
      );
      process.exit(0);
    }
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  // Windows 控制台关闭/中断事件分别映射为 SIGHUP / SIGBREAK
  process.once("SIGHUP", onSignal);
  process.once("SIGBREAK", onSignal);

  try {
    if (mode === "hub") {
      const { startHubRuntime } = await import("../src/core/hub-runtime.mjs");
      const appEnv = { ...loadAppEnv(configDir), ...process.env };
      const noDevice = resolveNoDeviceSetting({ flags, env: appEnv, cfg });
      const rt = await startHubRuntime({
        configDir,
        listen: flags.listen || "",
        withDeviceDaemon: !noDevice,
        logger,
      });
      const en = isEnLocale(resolveCliLocale({ flags, env: process.env, configDir }));
      cleanupFn = rt.stop;
      logger.info(en ? `✓ a2a-hub v${DAEMON_VERSION} started` : `✓ a2a-hub v${DAEMON_VERSION} 已启动`);
      console.log(en ? `  Local URL: ${rt.url}` : `  本地地址: ${rt.url}`);
      const tok = loadOwnerToken(configDir);
      console.log(
        en
          ? `  Web Console: ${String(rt.publicUrl || rt.url).replace(/\/+$/, "")}/`
          : `  Web 控制台: ${String(rt.publicUrl || rt.url).replace(/\/+$/, "")}/`
      );
      if (tok && typeof rt.issueLoopbackLoginCode === "function") {
        const issued = rt.issueLoopbackLoginCode();
        const loginUrl = `${String(rt.url).replace(/\/+$/, "")}/?login=${encodeURIComponent(issued.code)}`;
        const minutes = Math.max(1, Math.round(issued.ttlMs / 60_000));
        console.log(
          en
            ? `  One-time local sign-in link (valid ${minutes}m, single use, do not share): ${loginUrl}`
            : `  本机一次性登录（${minutes} 分钟内有效，用完即废，勿分享）: ${loginUrl}`
        );
      }
      await new Promise(() => {}); // 阻塞保活直到收到退出信号
    } else if (mode === "device") {
      const en = isEnLocale(resolveCliLocale({ flags, env: process.env, configDir }));
      if (cfg.paired !== true) {
        throw new Error(en ? "Re-pair this computer with ah join <hub-url> --device <id>." : "请运行 ah join <中台地址> --device <原设备ID> 重新配对这台电脑。");
      }
      const { DeviceDaemon } = await import("../src/client/device-daemon.mjs");
      const daemon = new DeviceDaemon({
        configDir,
        deviceId: cfg.deviceId || sanitizeSlug(os.hostname()),
        hubUrl: cfg.hubUrl,
        token: resolveClientToken(configDir, { prefer: "device" }),
        maxConcurrent: cfg.maxConcurrent || 4,
        logger,
      });
      cleanupFn = () => daemon.stop();
      logger.info(
        en
          ? `Starting device node ${daemon.deviceId} (v${DAEMON_VERSION}) -> ${daemon.hubUrl}`
          : `正在启动设备节点 ${daemon.deviceId} (v${DAEMON_VERSION}) -> ${daemon.hubUrl}`
      );
      await daemon.start();
      logger.info(
        en
          ? `Device node ${daemon.deviceId} daemon loop exited`
          : `设备节点 ${daemon.deviceId} 守护循环已退出`
      );
    } else if (mode === "agent") {
      const en = isEnLocale(resolveCliLocale({ flags, env: process.env, configDir }));
      const { AgentDaemon } = await import("../src/client/agent-daemon.mjs");
      const daemon = new AgentDaemon({
        configDir,
        agentId: cfg.agentId,
        hubUrl: cfg.hubUrl,
        token: resolveClientToken(configDir, { prefer: "agent" }),
        command: cfg.command,
        cwd: cfg.cwd,
        logger,
      });
      cleanupFn = () => daemon.stop();
      logger.info(
        en
          ? `Starting agent node ${daemon.agentId} (v${DAEMON_VERSION}) -> ${daemon.hubUrl}`
          : `正在启动 Agent 节点 ${daemon.agentId} (v${DAEMON_VERSION}) -> ${daemon.hubUrl}`
      );
      await daemon.start();
      logger.info(
        en
          ? `Agent node ${daemon.agentId} daemon loop exited`
          : `Agent 节点 ${daemon.agentId} 守护循环已退出`
      );
    } else {
      const en = isEnLocale(resolveCliLocale({ flags, env: process.env, configDir }));
      throw new Error(en ? `Unknown runtime mode: ${mode}` : `未知运行模式 mode=${mode}`);
    }
  } catch (err) {
    logger.error(`守护进程异常退出 (mode=${mode}): ${err?.message || err}`);
    releaseLock();
    throw err;
  }
}

const VALID_CLI_CATEGORIES = new Set(["coding", "research", "review", "browser", "quick", "general"]);

async function main() {
  const argv = process.argv.slice(2);
  const flags = parseSimpleFlags(argv);
  const cmd = String(flags._[0] || "").trim();
  const restArgs = argv.slice(argv.indexOf(cmd) + 1);

  const configDir = flags.config
    ? path.resolve(String(flags.config))
    : (process.env.AH_HOME && process.env.AH_HOME.trim()
        ? path.resolve(process.env.AH_HOME.trim())
        : path.join(os.homedir(), ".a2a-hub"));
  const cliLocale = resolveCliLocale({ flags, env: process.env, configDir });

  if (flags.version || cmd === "--version" || cmd === "-v" || cmd === "version") {
    console.log(readPackageVersion());
    return 0;
  }
  if (!cmd || flags.help || flags.h || cmd === "help") {
    console.log(helpText({ all: Boolean(flags.all), locale: cliLocale }));
    return 0;
  }

  if (["export", "restore", "verify-export"].includes(cmd)) {
    const en = isEnLocale(cliLocale);
    const required = (value, flag) => {
      if (typeof value !== "string" || !value.trim()) throw new Error(en ? `Missing ${flag} path` : `缺少 ${flag} 路径`);
      return value;
    };
    const { exportHubToArchive, restoreExportArchiveToDir, verifyExportArchive } = await import("../src/core/export.mjs");
    let result;
    if (cmd === "export") {
      required(flags.config, "--config");
      result = await exportHubToArchive({ configDir, outputPath: required(flags.out, "--out"), locale: cliLocale });
    } else if (cmd === "restore") {
      required(flags.config, "--config");
      result = await restoreExportArchiveToDir(required(flags.from, "--from"), configDir, { locale: cliLocale });
    } else {
      result = await verifyExportArchive(required(flags.from, "--from"), { locale: cliLocale });
    }
    console.log(en ? `Completed: ${result.archivePath || result.targetDir}` : `完成：${result.archivePath || result.targetDir}`);
    return 0;
  }

  if (!OFFLINE_COMMANDS.has(cmd)) {
    await maybeReexecWithProxy({ cmd, flags, configDir });
  }
  const appDir = APP_DIR;

  if (cmd === "up") {
    const [{ resolveNoDeviceSetting }, { parseMaxConcurrent, runHubSetup }] = await Promise.all([
      import("../src/core/config.mjs"),
      import("../src/cli/setup.mjs"),
    ]);
    const maxConcurrent = parseMaxConcurrent(flags["max-concurrent"], { locale: cliLocale });
    const explicitNoDevice = flags["no-device"] !== undefined
      ? resolveNoDeviceSetting({ flags })
      : (flags.device || flags.node)
        ? false
        : undefined;
    await runHubSetup({
      configDir,
      listen: flags.listen || (flags.port ? `0.0.0.0:${flags.port}` : "0.0.0.0:8787"),
      deviceId: flags.device || flags.node || "",
      apiToken: flags.token || "",
      force: Boolean(flags.force),
      skipSkill: Boolean(flags["skip-skill"]),
      noDevice: explicitNoDevice,
      maxConcurrent,
      locale: flags.lang ? String(flags.lang) : "",
    });
    if (flags.service) {
      const { service } = await import("../src/cli/service.mjs");
      return await service(
        configDir,
        { scope: flags.system ? "system" : flags.user ? "user" : "auto" },
        appDir
      );
    }
    if (flags["init-only"]) return 0;
    return await runDaemon({ configDir, flags: { ...flags, role: "hub" } });
  }

  if (cmd === "join") {
    const en = isEnLocale(cliLocale);
    const agentArgUrl = typeof flags.agent === "string" && /^https?:\/\//i.test(flags.agent) ? flags.agent : "";
    const pairArgUrl = typeof flags.pair === "string" && /^https?:\/\//i.test(flags.pair) ? flags.pair : "";
    const joinUrl = flags._[1] || flags.hub || agentArgUrl || pairArgUrl;
    if (!joinUrl) {
      throw new Error(
        en
          ? "Usage: ah join http://<hub-host>:8787 [--device <name>] [--service]  |  ah join http://<hub-host>:8787 --device <id>"
          : "用法: ah join http://<hub-host>:8787 [--device <name>] [--service]  或  ah join http://<hub-host>:8787 --device <id>"
      );
    }
    const explicitLocale = flags.lang ? String(flags.lang) : "";
    let effectiveConfigDir = configDir;
    if (Boolean(flags.pair) || !(Boolean(flags.agent) || flags.kind === "agent")) {
      if (Boolean(flags.agent) || flags.kind === "agent") {
        throw new Error(
          en
            ? "--pair currently supports computer device pairing (--device <id>) only"
            : "--pair 当前仅支持电脑设备（--device <id>）短码配对"
        );
      }
      const { runDevicePairJoin } = await import("../src/cli/pair.mjs");
      const explicitConfigDir = Boolean(flags.config || (process.env.AH_HOME && process.env.AH_HOME.trim()));
      const pairRes = await runDevicePairJoin({
        configDir,
        explicitConfigDir,
        joinUrl,
        deviceId: flags.device || flags.node || "",
        name: typeof flags.name === "string" ? flags.name : "",
        summary: typeof flags.summary === "string" ? flags.summary : "",
        token: flags.token || "",
        tokenFile: flags["token-file"] || "",
        skipSkill: Boolean(flags["skip-skill"]),
        maxConcurrent: flags["max-concurrent"],
        locale: explicitLocale,
      });
      effectiveConfigDir = pairRes.configDir;
    } else {
      const { runAgentSetup } = await import("../src/cli/setup.mjs");
      if (flags["max-concurrent"] !== undefined) {
        throw new Error(
          en
            ? "--max-concurrent is only supported for device mode, not standalone agent mode"
            : "--max-concurrent 仅适用于电脑设备模式，独立 Agent 模式不支持"
        );
      }
      const explicitAgentId =
        typeof flags.agent === "string" && !/^https?:\/\//i.test(flags.agent) ? flags.agent : "";
      await runAgentSetup({
        configDir,
        joinUrl,
        agentId: explicitAgentId || flags.node || flags.device || "",
        token: flags.token || "",
        tokenFile: flags["token-file"] || "",
        agentRole: flags["agent-role"] || "worker",
        command: flags.command || "",
        skipSkill: Boolean(flags["skip-skill"]),
        locale: explicitLocale,
      });
    }
    if (flags.service) {
      const { service } = await import("../src/cli/service.mjs");
      return await service(
        effectiveConfigDir,
        { scope: flags.system ? "system" : flags.user ? "user" : "auto" },
        appDir
      );
    }
    if (flags["no-daemon"] || flags["setup-only"]) return 0;
    return await runDaemon({ configDir: effectiveConfigDir, flags });
  }

  if (cmd === "setup") {
    const { runInteractiveSetup } = await import("../src/cli/setup.mjs");
    await runInteractiveSetup({ configDir, flags });
    if (flags.service) {
      const { service } = await import("../src/cli/service.mjs");
      return await service(
        configDir,
        { scope: flags.system ? "system" : flags.user ? "user" : "auto" },
        appDir
      );
    }
    return 0;
  }

  if (cmd === "daemon") {
    return await runDaemon({ configDir, flags });
  }

  if (cmd === "service") {
    const { service } = await import("../src/cli/service.mjs");
    return await service(
      configDir,
      {
        scope: flags.system ? "system" : flags.user ? "user" : "auto",
        name: flags.name || "",
        ensure: Boolean(flags.ensure),
        remove: Boolean(flags.remove),
        uninstall: Boolean(flags.uninstall),
      },
      appDir
    );
  }

  if (cmd === "expose") {
    const { runExpose } = await import("../src/cli/expose.mjs");
    return await runExpose(configDir, restArgs);
  }

  if (cmd === "doctor") {
    const { runDoctor } = await import("../src/cli/doctor.mjs");
    return await runDoctor({ configDir, locale: cliLocale });
  }

  if (cmd === "ui") {
    const { runLocalUi } = await import("../src/cli/ui.mjs");
    await runLocalUi({ configDir, flags });
    return 0;
  }

  if (cmd === "update") {
    const { update } = await import("../src/cli/update.mjs");
    return await update(appDir, {
      check: Boolean(flags.check),
      skipSkill: Boolean(flags["skip-skill"]),
      configDir,
    });
  }

  const en = isEnLocale(cliLocale);
  const t = (zh, enText) => (en ? enText : zh);

  if (cmd === "present") {
    const { runPresentCommand } = await import("../src/client/inbox.mjs");
    return await runPresentCommand(restArgs, { configDir, locale: cliLocale });
  }

  if (cmd === "inbox") {
    const { runInboxCommand } = await import("../src/client/inbox.mjs");
    return await runInboxCommand(restArgs, { configDir, locale: cliLocale });
  }

  if (cmd === "schedule") {
    const { runScheduleCommand } = await import("../src/client/inbox.mjs");
    return await runScheduleCommand(restArgs, { configDir, locale: cliLocale });
  }

  if (cmd === "agents") {
    const [{ readLiveHubUrl, resolveClientToken }, { GatewayClient }, { formatAgentCliLines }] = await Promise.all([
      import("../src/core/config.mjs"),
      import("../src/client/gateway-client.mjs"),
      import("../src/cli/workers.mjs"),
    ]);
    const sub = flags._[1] || "list";
    const client = new GatewayClient(flags.hub || readLiveHubUrl(configDir), {
      token: resolveClientToken(configDir, { explicitToken: flags.token, prefer: "auto" }),
    });
    if (sub === "list") {
      let category = "";
      if (flags.category !== undefined) {
        if (flags.category === true || !String(flags.category).trim()) {
          throw new Error(
            t(
              "--category 需要指定类别 (coding/research/review/browser/quick/general)",
              "--category requires a value (coding/research/review/browser/quick/general)"
            )
          );
        }
        category = String(flags.category).trim().toLowerCase();
        if (!VALID_CLI_CATEGORIES.has(category)) {
          throw new Error(
            t(
              `未知 --category "${flags.category}"（可选: coding/research/review/browser/quick/general）`,
              `Unknown --category "${flags.category}" (allowed: coding/research/review/browser/quick/general)`
            )
          );
        }
      }
      const r = await client.listAgents({
        enabled: Boolean(flags.enabled),
        online: Boolean(flags.online),
      });
      const agents = Array.isArray(r?.agents) ? r.agents : [];
      if (flags.json) {
        console.log(JSON.stringify({ ok: true, count: agents.length, agents }, null, 2));
        return 0;
      }
      for (const a of agents) {
        for (const line of formatAgentCliLines(a, { category, formatDuration: formatTelemetryDuration })) {
          console.log(line);
        }
      }
      return 0;
    }
    if (sub === "pause" || sub === "resume") {
      const id = flags._[2];
      if (!id) throw new Error(t(`用法: ah agents ${sub} <agent_id>`, `Usage: ah agents ${sub} <agent_id>`));
      const enabled = sub === "resume";
      await client.patch(`/api/v1/agents/${encodeURIComponent(id)}`, { enabled });
      console.log(
        t(
          `✓ 已${enabled ? "恢复" : "暂停"} Agent: ${id}`,
          `✓ ${enabled ? "Resumed" : "Paused"} agent: ${id}`
        )
      );
      return 0;
    }
    throw new Error(t(`未知 agents 子命令: ${sub}`, `Unknown agents subcommand: ${sub}`));
  }

  if (cmd === "workers") {
    const [cfgMod, workerCliMod] = await Promise.all([
      import("../src/core/config.mjs"),
      import("../src/cli/workers.mjs"),
    ]);
    const {
      discoverLocalWorkers,
      loadWorkersJson,
      resolveWorkerCliSpec,
      probeCliModelCatalog,
    } = cfgMod;
    const {
      applyScannedWorkers,
      findReferencedScriptsUnderConfigDir,
      formatWorkerListLine,
      formatWorkerUpgradePlanLines,
      prepareAddWorkerEntry,
      removeWorkerEntry,
      runScriptWorkerDryTest,
      runT3WorkersAuth,
      runWorkerTemplateUpgrade,
      upsertWorkerEntry,
    } = workerCliMod;
    const sub = flags._[1] || "list";
    if (sub === "upgrade") {
      const targetKey = String(flags.key || flags._[2] || "").trim();
      const dryRun = Boolean(flags["dry-run"]);
      const expectedFingerprint =
        typeof flags["expected-fingerprint"] === "string" ? flags["expected-fingerprint"].trim() : "";
      if (!targetKey && !dryRun) {
        throw new Error(
          t(
            "用法: ah workers upgrade <key> [--dry-run] [--json] [--expected-fingerprint <sha256>]（或 ah workers upgrade --dry-run 预览可升级项）",
            "Usage: ah workers upgrade <key> [--dry-run] [--json] [--expected-fingerprint <sha256>] (or ah workers upgrade --dry-run to preview all upgradable assistants)"
          )
        );
      }
      const out = runWorkerTemplateUpgrade({
        configDir,
        workerKey: targetKey,
        dryRun,
        expectedFingerprint,
      });
      if (flags.json) {
        console.log(JSON.stringify(out, null, 2));
        return out.ok === false ? 1 : 0;
      }
      if (Array.isArray(out.plans)) {
        if (out.plans.length === 0) {
          console.log(
            t(
              "未检测到可预览升级的内置 Claude / Codex 助手。",
              "No built-in Claude / Codex assistants found to preview for upgrade."
            )
          );
          return 0;
        }
        for (const p of out.plans) {
          for (const line of formatWorkerUpgradePlanLines(p, { locale: cliLocale })) {
            console.log(line);
          }
        }
        return 0;
      }
      for (const line of formatWorkerUpgradePlanLines(out, { locale: cliLocale })) {
        console.log(line);
      }
      if (out.status === "upgraded") {
        console.log(
          t(
            "  ✓ 已原子写入 workers.json 并记录迁移快照；守护进程将在下次同步/任务时使用新模板。",
            "  ✓ Atomically updated workers.json and recorded migration snapshot; the daemon will use the new template on the next sync/task."
          )
        );
      }
      return out.ok === false ? 1 : 0;
    }
    if (sub === "list") {
      const workers = loadWorkersJson(configDir);
      if (!workers.length) {
        console.log(t("workers.json 暂无已配置的本机 Worker。", "No local workers configured in workers.json yet."));
        return 0;
      }
      for (const w of workers) {
        console.log(formatWorkerListLine(w));
      }
      return 0;
    }
    if (sub === "scan") {
      const discovered = discoverLocalWorkers();
      const probeModels = Boolean(flags["probe-models"]);
      const probedMap = new Map();
      if (probeModels && discovered.length > 0) {
        await Promise.all(
          discovered.map(async (w) => {
            const spec = resolveWorkerCliSpec(w);
            if (!spec?.modelsCommand?.length) return;
            const probeRes = await probeCliModelCatalog(spec);
            if (probeRes.authoritative && probeRes.models.length > 0) {
              probedMap.set(w.key, probeRes);
              w.models = [...probeRes.models];
              if (!w.detected_model && probeRes.detected_model) {
                w.detected_model = probeRes.detected_model;
              }
            }
          })
        );
      }
      const force = Boolean(flags.force);
      const { merged, modelsUpdated } = applyScannedWorkers(configDir, discovered, {
        force,
        probeModels,
        probedMap,
      });
      if (!discovered.length) {
        console.log(
          t(
            "未在本机 PATH 或常见安装目录中检测到已受支持的 CLI Agent。",
            "No supported CLI agents detected on local PATH or common install locations."
          )
        );
        return 0;
      }
      const addedKeys = merged.added.map((w) => w.key).join(", ");
      const updatedKeys = merged.updated.map((w) => w.key).join(", ");
      const repairedKeys = merged.repaired.map((w) => w.key).join(", ");
      console.log(
        t(
          `✓ 本机共探测到 ${discovered.length} 个 CLI Agent: ${discovered.map((w) => w.key).join(", ")}`,
          `✓ Detected ${discovered.length} local CLI agent(s): ${discovered.map((w) => w.key).join(", ")}`
        )
      );
      if (merged.added.length) console.log(t(`  新增写入 (${merged.added.length}): ${addedKeys}`, `  Added (${merged.added.length}): ${addedKeys}`));
      if (merged.repaired.length) {
        console.log(
          t(
            `  自动修复不可执行命令 (${merged.repaired.length}): ${repairedKeys}`,
            `  Auto-repaired non-executable commands (${merged.repaired.length}): ${repairedKeys}`
          )
        );
      }
      if (merged.updated.length) console.log(t(`  强制覆盖 (${merged.updated.length}): ${updatedKeys}`, `  Overwritten (${merged.updated.length}): ${updatedKeys}`));
      if (modelsUpdated) {
        console.log(
          t(
            `  模型列表已探测更新: ${[...probedMap.keys()].join(", ")}`,
            `  Model catalogs probed and updated: ${[...probedMap.keys()].join(", ")}`
          )
        );
      }
      if (!merged.added.length && !merged.updated.length && !merged.repaired.length && !modelsUpdated) {
        console.log(
          t(
            "  全部均已在 workers.json 中配置，未重复写入。",
            "  All detected workers are already in workers.json; no duplicates written."
          )
        );
      } else {
        console.log(
          t(
            "  守护进程将在下次轮询自动同步到 Hub。",
            "  The daemon will sync changes to the Hub on the next poll."
          )
        );
      }
      return 0;
    }
    if (sub === "add") {
      const prepared = prepareAddWorkerEntry(flags, { cwd: process.cwd() });
      const { entry, kind, runTest, testInputs, explicitCwd, requestedModel, requestedThinking } = prepared;
      if (kind === "script" && runTest) {
        const testRes = await runScriptWorkerDryTest(entry, testInputs, { explicitCwd });
        console.log(
          t(
            `✓ 试跑校验通过 (${entry.output_mode}): ${testRes.parsed.summary || "(OK)"}`,
            `✓ Dry-run test passed (${entry.output_mode}): ${testRes.parsed.summary || "(OK)"}`
          )
        );
      }
      upsertWorkerEntry(configDir, entry, { kind });
      const label = kind === "script" ? t("快捷命令 (script)", "quick command (script)") : t("本机 Worker", "local worker");
      console.log(
        t(
          `✓ 已写入${label}: ${entry.key}（守护进程将在下次轮询自动同步）`,
          `✓ Saved ${label}: ${entry.key} (daemon will sync on next poll)`
        )
      );
      if (requestedModel || requestedThinking) {
        console.warn(
          t(
            "提示：默认模型与思考等级已统一由中台管理，不再写入本地 workers.json；该 Worker 上线后请在 Web 控制台对应 Agent 详情中设置。",
            "Note: default model and thinking level are now managed centrally on the Hub rather than local workers.json; configure them in the Web Console after this worker connects."
          )
        );
      }
      return 0;
    }
    if (sub === "auth") {
      const target = String(flags._[2] || "").trim().toLowerCase();
      if (target !== "t3") {
        throw new Error(
          t(
            "用法: ah workers auth t3 [--worker <key>] [--access <full-access|auto|approval-required>] [--browser | --no-browser] [--status | --revoke]",
            "Usage: ah workers auth t3 [--worker <key>] [--access <full-access|auto|approval-required>] [--browser | --no-browser] [--status | --revoke]"
          )
        );
      }
      return await runT3WorkersAuth({ configDir, flags });
    }
    if (sub === "remove" || sub === "rm" || sub === "delete") {
      const key = String(flags.key || flags._[2] || "").trim();
      if (!key) throw new Error(t("用法: ah workers remove <key>", "Usage: ah workers remove <key>"));
      const { removed } = removeWorkerEntry(configDir, key);
      console.log(t(`✓ 已从 workers.json 移除: ${key}`, `✓ Removed from workers.json: ${key}`));
      const scriptRefs = [...new Set(removed.flatMap((w) => findReferencedScriptsUnderConfigDir(w, configDir)))];
      if (scriptRefs.length > 0) {
        console.log(
          t(
            "提示：该快捷命令关联了脚本目录中的文件（未自动删除，如需彻底清理请按需手工删除）：",
            "Note: this quick command references script file(s) under the scripts directory (not auto-deleted; remove manually if no longer needed):"
          )
        );
        for (const refPath of scriptRefs) {
          console.log(`  ${refPath}`);
        }
      }
      return 0;
    }
    throw new Error(t(`未知 workers 子命令: ${sub}`, `Unknown workers subcommand: ${sub}`));
  }

  if (cmd === "task") {
    const [{ readLiveHubUrl, resolveClientToken }, { GatewayClient }, { uploadLocalAttachments }] = await Promise.all([
      import("../src/core/config.mjs"),
      import("../src/client/gateway-client.mjs"),
      import("../src/client/inbox.mjs"),
    ]);
    const sub = flags._[1] || "list";
    const client = new GatewayClient(flags.hub || readLiveHubUrl(configDir), {
      token: resolveClientToken(configDir, { explicitToken: flags.token, prefer: "auto" }),
    });
    if (sub === "list") {
      const r = await client.listTasks({ state: flags.state || "", agent: flags.agent || "", summary: 1 });
      if (flags.json) {
        console.log(JSON.stringify(r.tasks || [], null, 2));
        return 0;
      }
      for (const t of r.tasks || []) {
        console.log(`${t.id}  [${t.state.padEnd(14)}]  ${t.context_id || "-"}  -> ${t.to_agent_id}  | ${t.title}`);
      }
      return 0;
    }
    if (sub === "show") {
      const id = flags._[2];
      if (!id) throw new Error(t("用法: ah task show <task_id>", "Usage: ah task show <task_id>"));
      const r = await client.getTask(id);
      console.log(JSON.stringify(r.task, null, 2));
      return 0;
    }
    if (sub === "create") {
      const toRaw = String(flags.to || flags._[2] || "");
      const targets = toRaw.split(",").map((s) => s.trim()).filter(Boolean);
      const rawTextFlag = flags.text ?? flags.prompt ?? flags.input;
      const posText = flags._.slice(3).join(" ");
      const inputText = String(rawTextFlag !== undefined && rawTextFlag !== true ? rawTextFlag : posText || "");
      const hasInputsFlag = flags.inputs !== undefined;
      if (!targets.length || (!inputText && !hasInputsFlag)) {
        throw new Error(
          t(
            "用法: ah task create --to <agent1,agent2> [--text <任务描述> | --inputs <json|@file>] [--title ...] [--context <ctx>] [--parent <task_id>] [--coordinator [--max-rounds <2-20>] [--max-subtasks <1-50>] [--allowed-agents <a,b>]] [--model <m>] [--thinking <level>] [--workspace <name>] [--summarize-by <agent>] [--summarize-prompt <text>] [--summarize-workspace <name>] [--isolation shared|worktree] [--base-ref <ref>] [--receipt-schema <json|@file>] [--idempotency-key <key>] [--timeout <sec>] [--max-retries <0-5>] [--attach <file|hub://files/id>]",
            "Usage: ah task create --to <agent1,agent2> [--text <prompt> | --inputs <json|@file>] [--title ...] [--context <ctx>] [--parent <task_id>] [--coordinator [--max-rounds <2-20>] [--max-subtasks <1-50>] [--allowed-agents <a,b>]] [--model <m>] [--thinking <level>] [--workspace <name>] [--summarize-by <agent>] [--summarize-prompt <text>] [--summarize-workspace <name>] [--isolation shared|worktree] [--base-ref <ref>] [--receipt-schema <json|@file>] [--idempotency-key <key>] [--timeout <sec>] [--max-retries <0-5>] [--attach <file|hub://files/id>]"
          )
        );
      }
      let scriptInputs;
      if (hasInputsFlag) {
        const { readJsonObjectFlag } = await import("../src/cli/workers.mjs");
        scriptInputs = readJsonObjectFlag(flags.inputs, "--inputs");
      }
      const dispatchOpts = await parseDispatchOptions(flags, { locale: cliLocale });
      let receiptSchema;
      if (flags["receipt-schema"] !== undefined) {
        if (flags["receipt-schema"] === true || !String(flags["receipt-schema"]).trim()) {
          throw new Error(
            t(
              "--receipt-schema 需要指定 JSON 字符串或 @文件路径",
              "--receipt-schema requires a JSON string or @filepath"
            )
          );
        }
        const rawSchemaSpec = String(flags["receipt-schema"]).trim();
        let rawSchemaText = rawSchemaSpec;
        if (rawSchemaSpec.startsWith("@")) {
          const schemaPath = path.resolve(rawSchemaSpec.slice(1).trim());
          if (!fs.existsSync(schemaPath) || !fs.statSync(schemaPath).isFile()) {
            throw new Error(
              t(
                `--receipt-schema 文件不存在: ${rawSchemaSpec.slice(1)}`,
                `--receipt-schema file does not exist: ${rawSchemaSpec.slice(1)}`
              )
            );
          }
          rawSchemaText = fs.readFileSync(schemaPath, "utf8");
        }
        try {
          receiptSchema = JSON.parse(rawSchemaText);
        } catch (err) {
          throw new Error(
            t(
              `--receipt-schema 不是合法 JSON: ${err.message}`,
              `--receipt-schema is not valid JSON: ${err.message}`
            )
          );
        }
      }
      let idempotencyKey = "";
      if (flags["idempotency-key"] !== undefined) {
        if (flags["idempotency-key"] === true || !String(flags["idempotency-key"]).trim()) {
          throw new Error(t("--idempotency-key 需要指定幂等键", "--idempotency-key requires a non-empty key"));
        }
        idempotencyKey = String(flags["idempotency-key"]).trim();
      }
      let coordinator;
      const hasCoordFlag =
        Boolean(flags.coordinator) ||
        flags["max-rounds"] !== undefined ||
        flags["max-subtasks"] !== undefined ||
        flags["allowed-agents"] !== undefined;
      if (hasCoordFlag && flags.coordinator !== false) {
        coordinator = { enabled: true };
        if (flags["max-rounds"] !== undefined) {
          const mr = Number(flags["max-rounds"]);
          if (!Number.isInteger(mr) || mr < 2 || mr > 20) {
            throw new Error(
              t("--max-rounds 必须是 2 到 20 之间的整数", "--max-rounds must be an integer between 2 and 20")
            );
          }
          coordinator.max_rounds = mr;
        }
        if (flags["max-subtasks"] !== undefined) {
          const ms = Number(flags["max-subtasks"]);
          if (!Number.isInteger(ms) || ms < 1 || ms > 50) {
            throw new Error(
              t("--max-subtasks 必须是 1 到 50 之间的整数", "--max-subtasks must be an integer between 1 and 50")
            );
          }
          coordinator.max_subtasks = ms;
        }
        if (flags["allowed-agents"] !== undefined && flags["allowed-agents"] !== true) {
          coordinator.allowed_agents = String(flags["allowed-agents"])
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
        }
      }
      const summarizeBy = flags["summarize-by"] && flags["summarize-by"] !== true ? String(flags["summarize-by"]).trim() : "";
      const summarizeWorkspace = await parseSummarizeWorkspaceFlag(flags, { summarizeBy, locale: cliLocale });
      const parentTaskId = flags.parent && flags.parent !== true ? String(flags.parent).trim() : "";
      const attachments = await uploadLocalAttachments(client, flags.attach, { locale: cliLocale });
      let r;
      try {
        r = await client.dispatchTask({
          to: targets,
          title: flags.title || "",
          input_text: inputText,
          ...(scriptInputs !== undefined ? { inputs: scriptInputs } : {}),
          context_id: flags.context || "",
          ...(parentTaskId ? { parent_task_id: parentTaskId } : {}),
          ...(coordinator ? { coordinator } : {}),
          ...(receiptSchema !== undefined ? { receipt_schema: receiptSchema } : {}),
          model: flags.model && flags.model !== true ? String(flags.model).trim() : "",
          priority: flags.priority ? Number(flags.priority) : 5,
          ...dispatchOpts,
          ...(summarizeBy ? { summarize_by: summarizeBy } : {}),
          ...(flags["summarize-prompt"] ? { summarize_prompt: String(flags["summarize-prompt"]) } : {}),
          ...(summarizeBy && summarizeWorkspace ? { summarize_workspace: summarizeWorkspace } : {}),
          ...(attachments.length ? { attachments } : {}),
        }, idempotencyKey);
      } catch (err) {
        throw enrichTaskWorkspaceError(err, { locale: cliLocale, hasSummarizeBy: Boolean(summarizeBy) });
      }
      console.log(JSON.stringify(r, null, 2));
      return 0;
    }
    if (sub === "relay") {
      const taskId = flags._[2];
      const toRaw = String(flags.to || "");
      const targets = toRaw.split(",").map((s) => s.trim()).filter(Boolean);
      if (!taskId || !targets.length) {
        throw new Error(
          t(
            "用法: ah task relay <task_id> --to <agent1[,agent2]> [--text <接力要求>] [--model <m>] [--thinking <level>] [--workspace <name>] [--timeout <sec>] [--max-retries <0-5>] [--summarize-by <agent>] [--summarize-prompt <text>] [--summarize-workspace <name>] [--attach <file|hub://files/id>]",
            "Usage: ah task relay <task_id> --to <agent1[,agent2]> [--text <instruction>] [--model <m>] [--thinking <level>] [--workspace <name>] [--timeout <sec>] [--max-retries <0-5>] [--summarize-by <agent>] [--summarize-prompt <text>] [--summarize-workspace <name>] [--attach <file|hub://files/id>]"
          )
        );
      }
      const dispatchOpts = await parseDispatchOptions(flags, { locale: cliLocale });
      const summarizeBy = flags["summarize-by"] && flags["summarize-by"] !== true ? String(flags["summarize-by"]).trim() : "";
      const summarizeWorkspace = await parseSummarizeWorkspaceFlag(flags, { summarizeBy, locale: cliLocale });
      const attachments = await uploadLocalAttachments(client, flags.attach, { taskId, locale: cliLocale });
      let r;
      try {
        r = await client.relayTask(taskId, {
          to: targets,
          title: flags.title || "",
          instruction: flags.text || flags.prompt || flags.instruction || "",
          ...(flags.model && flags.model !== true ? { model: String(flags.model).trim() } : {}),
          ...dispatchOpts,
          ...(summarizeBy ? { summarize_by: summarizeBy } : {}),
          ...(flags["summarize-prompt"] ? { summarize_prompt: String(flags["summarize-prompt"]) } : {}),
          ...(summarizeBy && summarizeWorkspace ? { summarize_workspace: summarizeWorkspace } : {}),
          ...(attachments.length ? { attachments } : {}),
        });
      } catch (err) {
        throw enrichTaskWorkspaceError(err, { locale: cliLocale, hasSummarizeBy: Boolean(summarizeBy) });
      }
      console.log(JSON.stringify(r, null, 2));
      return 0;
    }
    if (sub === "reply") {
      const requestId = flags["request-id"] && flags["request-id"] !== true ? String(flags["request-id"]).trim() : "";
      const idempotencyKey = flags["idempotency-key"] && flags["idempotency-key"] !== true ? String(flags["idempotency-key"]).trim() : "";
      const rawPos2 = String(flags._[2] || "").trim();
      // 支持 `ah task reply --request-id <qreq_id> <回复文本>` 位置参数写法，避免把回复文本误当 task_id
      const isPos2TaskId = Boolean(rawPos2) && (!requestId || rawPos2.startsWith("tsk_"));
      const id = isPos2TaskId ? rawPos2 : "";
      const flagText = flags.text && flags.text !== true ? String(flags.text) : "";
      const flagBody = flags.body && flags.body !== true ? String(flags.body) : "";
      const posBody = isPos2TaskId ? flags._.slice(3).join(" ") : flags._.slice(2).join(" ");
      const body = String(flagText || flagBody || posBody || "").trim();
      if (!id && requestId) {
        const attachments = await uploadLocalAttachments(client, flags.attach, { locale: cliLocale });
        if (!body && !attachments.length) {
          throw new Error(
            t(
              "用法: ah task reply --request-id <qreq_id> --text <回复文本> [--idempotency-key <key>] [--attach <file>]",
              "Usage: ah task reply --request-id <qreq_id> --text <reply> [--idempotency-key <key>] [--attach <file>]"
            )
          );
        }
        const r = await client.replyPendingRequest(requestId, { body: body || "", attachments, idempotencyKey });
        console.log(
          t(
            `✓ 已按 request_id(${requestId}) 回复任务 ${r.task?.id || "-"} -> ${r.task?.state || "submitted"}`,
            `✓ Replied via request_id(${requestId}) to task ${r.task?.id || "-"} -> ${r.task?.state || "submitted"}`
          )
        );
        return 0;
      }
      const attachments = await uploadLocalAttachments(client, flags.attach, { taskId: id, locale: cliLocale });
      if (!id || (!body && !attachments.length)) {
        throw new Error(
          t(
            "用法: ah task reply <task_id> <回复文本> [--request-id <qreq_id>] [--idempotency-key <key>] [--attach <file>]",
            "Usage: ah task reply <task_id> <reply> [--request-id <qreq_id>] [--idempotency-key <key>] [--attach <file>]"
          )
        );
      }
      const r = await client.replyTask(id, { body: body || "", attachments, requestId, idempotencyKey });
      console.log(t(`✓ 已回复任务 ${id} -> ${r.task.state}`, `✓ Replied to task ${id} -> ${r.task.state}`));
      return 0;
    }
    if (sub === "steer") {
      const id = flags._[2];
      const flagText = flags.text && flags.text !== true ? String(flags.text) : "";
      const flagNote = flags.note && flags.note !== true ? String(flags.note) : "";
      const flagBody = flags.body && flags.body !== true ? String(flags.body) : "";
      const text = String(flagText || flagNote || flagBody || flags._.slice(3).join(" ") || "").trim();
      const idempotencyKey = flags["idempotency-key"] && flags["idempotency-key"] !== true ? String(flags["idempotency-key"]).trim() : "";
      if (!id || !text) {
        throw new Error(
          t(
            "用法: ah task steer <task_id> --text <纠偏指令> [--idempotency-key <key>]",
            "Usage: ah task steer <task_id> --text <instruction> [--idempotency-key <key>]"
          )
        );
      }
      const r = await client.steerTask(id, { text, idempotencyKey });
      if (flags.json) {
        console.log(JSON.stringify(r, null, 2));
        return 0;
      }
      console.log(
        t(
          `✓ 已向运行中任务 ${id} 发送纠偏 (${r.steer_mode || "native"}): ${r.steer?.steer_id || "-"}`,
          `✓ Sent steer instruction to running task ${id} (${r.steer_mode || "native"}): ${r.steer?.steer_id || "-"}`
        )
      );
      return 0;
    }
    if (sub === "cancel") {
      const id = flags._[2];
      if (!id) throw new Error(t("用法: ah task cancel <task_id>", "Usage: ah task cancel <task_id>"));
      const r = await client.cancelTask(id, flags.reason || "cli cancel");
      console.log(t(`✓ 已取消任务 ${id} -> ${r.task.state}`, `✓ Canceled task ${id} -> ${r.task.state}`));
      return 0;
    }
    if (sub === "stop") {
      const contextId = String(flags.context || flags._[2] || "").trim();
      if (!contextId) {
        throw new Error(
          t(
            "用法: ah task stop <context_id> [--root <root_task_id>] [--reason <说明>]",
            "Usage: ah task stop <context_id> [--root <root_task_id>] [--reason <reason>]"
          )
        );
      }
      const rootTaskId = flags.root && flags.root !== true ? String(flags.root).trim() : "";
      const reason = flags.reason && flags.reason !== true ? String(flags.reason).trim() : "";
      const r = await client.stopCoordinator(contextId, { rootTaskId, reason });
      if (flags.json) {
        console.log(JSON.stringify(r, null, 2));
        return 0;
      }
      const cnt = Array.isArray(r.canceled_task_ids) ? r.canceled_task_ids.length : 0;
      console.log(
        r.already_stopped
          ? t(
              `✓ 协作链 ${r.root_task_id || contextId} 已处于停止状态`,
              `✓ Coordinator chain ${r.root_task_id || contextId} is already stopped`
            )
          : t(
              `✓ 已停止负责人协作 ${r.root_task_id || contextId}（取消在途任务 ${cnt} 项）`,
              `✓ Stopped coordinator chain ${r.root_task_id || contextId} (canceled ${cnt} in-flight task(s))`
            )
      );
      return 0;
    }
    if (sub === "resolve") {
      const id = flags._[2];
      if (id === "--all" || flags.all) {
        const r = await client.resolveAllFailed(flags.context || "");
        console.log(
          t(
            `✓ 已将 ${r.resolved_count} 条失败任务标为已处理`,
            `✓ Marked ${r.resolved_count} failed task(s) as resolved`
          )
        );
        return 0;
      }
      if (!id) {
        throw new Error(
          t(
            "用法: ah task resolve <task_id> 或 ah task resolve --all",
            "Usage: ah task resolve <task_id> or ah task resolve --all"
          )
        );
      }
      await client.resolveTask(id);
      console.log(t(`✓ 已将任务 ${id} 标为已处理`, `✓ Marked task ${id} as resolved`));
      return 0;
    }
    if (sub === "retry") {
      const id = flags._[2];
      if (!id) throw new Error(t("用法: ah task retry <task_id> [--confirm-replay]", "Usage: ah task retry <task_id> [--confirm-replay]"));
      const confirmReplay = flags["confirm-replay"] === true || flags["confirm-replay"] === "true";
      const r = await client.retryTask(id, confirmReplay ? { confirm_replay: true } : {});
      console.log(
        t(
          `✓ 已重试任务 ${id} -> 新任务 ${r.task?.id || "-"}`,
          `✓ Retried task ${id} -> new task ${r.task?.id || "-"}`
        )
      );
      if (Number(r.dropped_attachments || 0) > 0) {
        const names = Array.isArray(r.dropped_attachment_names) && r.dropped_attachment_names.length
          ? ` (${r.dropped_attachment_names.join(", ")})`
          : "";
        console.log(
          t(
            `! 注意：原任务中有 ${r.dropped_attachments} 个临时附件已过期，本次重试未携带${names}`,
            `! Note: ${r.dropped_attachments} expired temporary attachment(s) from the original task were omitted${names}`
          )
        );
      }
      return 0;
    }
    if (sub === "delete" || sub === "rm") {
      const id = flags._[2];
      if (!id) throw new Error(t("用法: ah task delete <task_id>", "Usage: ah task delete <task_id>"));
      await client.deleteTask(id);
      console.log(t(`✓ 已删除任务 ${id}`, `✓ Deleted task ${id}`));
      return 0;
    }
    throw new Error(t(`未知 task 子命令: ${sub}`, `Unknown task subcommand: ${sub}`));
  }

  if (cmd === "workflow" || cmd === "flow") {
    const [{ readLiveHubUrl, resolveClientToken }, { GatewayClient }, { parseJsonOrFileFlag, uploadLocalAttachments }] = await Promise.all([
      import("../src/core/config.mjs"),
      import("../src/client/gateway-client.mjs"),
      import("../src/client/inbox.mjs"),
    ]);
    const sub = flags._[1] || "list";
    const en = isEnLocale(cliLocale);
    const startExample = `ah workflow start --goal "<goal>" --steps '[{"key":"draft","name":"起草","agents":["writer"],"instruction":"只生成草稿","confirm_after":true}]'`;
    const legacyStartFlags = [
      "playbook",
      "playbook_id",
      "playbook-id",
      "step-agents",
      "step_agents",
      "skip",
      "skip-steps",
      "skip_steps",
      "instruction-overrides",
      "instruction_overrides",
      "confirm-overrides",
      "confirm_overrides",
      "skip-confirm",
      "skip_confirm",
    ];
    const legacyCheckpointFlags = ["target_step_index", "target-step-index", "agents", "force"];
    const parseStrictStepIndex = () => {
      const raw = flags.step !== undefined && flags.step !== true ? String(flags.step).trim() : "";
      if (!raw) {
        throw new Error(
          t(
            "缺少 --step <0-based序号>（CLI 与 HTTP 均使用零基序号）",
            "Missing --step <0-based-index> (both CLI and HTTP use 0-based indices)"
          )
        );
      }
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
        throw new Error(
          t(
            `--step 必须是非负十进制整数（零基序号，收到 ${flags.step}）`,
            `--step must be a non-negative decimal 0-based integer (got ${flags.step})`
          )
        );
      }
      return Number(raw);
    };
    const parseStrictReviewRef = () => {
      const raw = flags["review-ref"];
      if (raw === undefined || raw === true || !String(raw).trim()) {
        throw new Error(
          t(
            "缺少 --review-ref <交付标识>（请先运行 ah workflow show <run_id> 获取当前版本标识，已禁止无版本校验操作）",
            "Missing --review-ref <ref> (run `ah workflow show <run_id>` first to get the current delivery ref; unversioned operations are disabled)"
          )
        );
      }
      return String(raw).trim();
    };
    const assertNoLegacyCheckpointFlags = (actionName) => {
      const hits = legacyCheckpointFlags.filter((k) => Object.prototype.hasOwnProperty.call(flags, k));
      if (hits.length > 0) {
        throw new Error(
          t(
            `ah workflow ${actionName} 已不再支持旧覆盖参数: ${hits.map((k) => `--${k}`).join(", ")}；请改用 --step <0-based序号> --review-ref <ref>`,
            `ah workflow ${actionName} no longer accepts legacy override flag(s): ${hits.map((k) => `--${k}`).join(", ")}; use --step <0-based-index> --review-ref <ref>`
          )
        );
      }
    };
    const parseCheckpointArgs = (actionName, usageMsg) => {
      assertNoLegacyCheckpointFlags(actionName);
      const id = flags._[2];
      if (!id) throw new Error(usageMsg);
      return { id, stepIndex: parseStrictStepIndex(), reviewRef: parseStrictReviewRef() };
    };

    if (sub === "playbooks" || sub === "templates") {
      throw new Error(
        t(
          `子命令 "ah workflow ${sub}" 已下线（协作场景模板已移除）。请改用显式 --steps 发起多步协作，示例：\n  ${startExample}`,
          `Subcommand "ah workflow ${sub}" has been retired (playbooks were removed). Start workflows with explicit --steps instead, e.g.:\n  ${startExample}`
        )
      );
    }
    if (sub === "send-back") {
      throw new Error(
        t(
          '子命令 "ah workflow send-back" 已下线（不再支持任意步退回）。请先运行 ah workflow show <run_id> 查看当前交付版本，再用:\n  ah workflow revise <run_id> --step <0-based序号> --review-ref <ref> --feedback "<修改意见>"',
          'Subcommand "ah workflow send-back" has been retired (arbitrary send-back was removed). Run `ah workflow show <run_id>` first, then use:\n  ah workflow revise <run_id> --step <0-based-index> --review-ref <ref> --feedback "<feedback>"'
        )
      );
    }

    const client = new GatewayClient(flags.hub || readLiveHubUrl(configDir), {
      token: resolveClientToken(configDir, { explicitToken: flags.token, prefer: "auto" }),
    });
    if (sub === "start") {
      // 先校验旧选项、位置参数、目标、steps 与通用派单参数，全部通过后再上传附件，确保拒绝路径零网络写入。
      const legacyHits = legacyStartFlags.filter((k) => Object.prototype.hasOwnProperty.call(flags, k));
      if (legacyHits.length > 0) {
        throw new Error(
          t(
            `已废除的旧协作模板参数: ${legacyHits.map((k) => `--${k}`).join(", ")}。请改用显式 --steps 提交，示例：\n  ${startExample}`,
            `Deprecated workflow playbook flag(s): ${legacyHits.map((k) => `--${k}`).join(", ")}. Pass explicit --steps instead, e.g.:\n  ${startExample}`
          )
        );
      }
      if (flags._[2] !== undefined) {
        throw new Error(
          t(
            `不再支持旧位置参数 "${flags._[2]}"（协作场景模板已下线）。请改用显式 --steps 提交，示例：\n  ${startExample}`,
            `Positional playbook ID "${flags._[2]}" is no longer supported (playbooks were removed). Pass explicit --steps instead, e.g.:\n  ${startExample}`
          )
        );
      }
      const rawGoal = flags.goal ?? flags.text ?? flags.prompt;
      const goalText = rawGoal !== undefined && rawGoal !== true ? String(rawGoal).trim() : "";
      if (!goalText) {
        throw new Error(
          t(
            `用法: ah workflow start --goal <任务目标> --steps '<JSON数组>|@文件路径' [--title ...] [--context <ctx>] [--thinking <level>] [--workspace <name>] [--timeout <sec>] [--max-retries <0-5>] [--attach <file>]\n示例: ${startExample}`,
            `Usage: ah workflow start --goal <goal> --steps '<JSON array>|@filepath' [--title ...] [--context <ctx>] [--thinking <level>] [--workspace <name>] [--timeout <sec>] [--max-retries <0-5>] [--attach <file>]\nExample: ${startExample}`
          )
        );
      }
      if (flags.steps === undefined) {
        throw new Error(
          t(
            `缺少必填参数 --steps（需为非空 JSON 数组或 @文件路径），示例：\n  ${startExample}`,
            `Missing required --steps (non-empty JSON array or @filepath), e.g.:\n  ${startExample}`
          )
        );
      }
      const steps = parseJsonOrFileFlag(flags, "steps", en);
      if (!Array.isArray(steps) || steps.length === 0) {
        throw new Error(
          t(
            "--steps 必须是非空 JSON 数组",
            "--steps must be a non-empty JSON array"
          )
        );
      }
      for (let i = 0; i < steps.length; i++) {
        const st = steps[i];
        if (!st || typeof st !== "object" || Array.isArray(st)) {
          throw new Error(
            t(
              `--steps[${i}] 必须是 JSON 对象`,
              `--steps[${i}] must be a JSON object`
            )
          );
        }
      }
      const dispatchOpts = await parseDispatchOptions(flags, { locale: cliLocale });
      const attachments = await uploadLocalAttachments(client, flags.attach, { locale: cliLocale });
      const r = await client.startWorkflow({
        title: flags.title && flags.title !== true ? String(flags.title) : "",
        goal_text: goalText,
        steps,
        context_id: flags.context && flags.context !== true ? String(flags.context) : "",
        ...dispatchOpts,
        ...(attachments.length ? { attachments } : {}),
      });
      console.log(JSON.stringify(r, null, 2));
      return 0;
    }
    if (sub === "list") {
      const r = await client.listWorkflows({ status: flags.state || flags.status || "" });
      if (flags.json) {
        console.log(JSON.stringify(r.runs || [], null, 2));
        return 0;
      }
      for (const w of r.runs || []) {
        const stepNo = `${Number(w.current_step_index || 0) + 1}/${(w.steps || []).length}`;
        console.log(`${w.id}  [${w.status.padEnd(15)}]  ${t("步骤", "Step")} ${stepNo}  ${w.context_id} | ${w.title}`);
      }
      return 0;
    }
    if (sub === "show") {
      const id = flags._[2];
      if (!id) throw new Error(t("用法: ah workflow show <run_id>", "Usage: ah workflow show <run_id>"));
      const r = await client.getWorkflow(id);
      const run = r?.run || r?.workflow_run;
      if (flags.json || !run) {
        console.log(JSON.stringify(r, null, 2));
        return 0;
      }
      console.log(`${run.id}  [${run.status}]  ${run.title || "-"}`);
      console.log(`context_id: ${run.context_id || "-"}  from: ${run.from_node || "-"}`);
      if (run.playbook_name || run.playbook_id) {
        console.log(`${t("历史模板", "legacy playbook")}: ${run.playbook_name || run.playbook_id}`);
      }
      const stepCount = Math.max(Array.isArray(run.steps) ? run.steps.length : 0, Array.isArray(run.step_states) ? run.step_states.length : 0);
      if (stepCount > 0) {
        console.log(
          t(
            "说明：步骤展示序号从 1 开始；CLI (--step) 与 HTTP (step_index) 均使用零基序号。",
            "Note: display step numbers start at 1; CLI (--step) and HTTP (step_index) use 0-based indices."
          )
        );
      }
      for (let i = 0; i < stepCount; i++) {
        const stDef = run.steps?.[i] || {};
        const st = run.step_states?.[i] || {};
        const label = stDef.name || stDef.key || `step-${i}`;
        const status = st.status || "pending";
        const round = st.round ?? 1;
        console.log(
          `  ${i + 1}. [step=${i}] ${label}  status=${status}  round=${round}${stDef.confirm_after ? "  confirm_after=true" : ""}`
        );
        if (status === "waiting_confirm") {
          const ref = typeof st.review_ref === "string" ? st.review_ref.trim() : "";
          if (!ref) {
            console.log(
              `     ! ${t(
                "未返回 review_ref：若 Hub 为旧版本请先升级 Hub；否则请刷新或检查该步任务完整性（已禁止无版本校验确认）。",
                "No review_ref returned: upgrade Hub if it is outdated, or refresh/check task integrity for this step (unversioned confirm is blocked)."
              )}`
            );
          } else {
            console.log(`     review_ref: ${ref}`);
            console.log(`     confirm: ah workflow confirm ${run.id} --step ${i} --review-ref ${ref}`);
            if (st.can_revise === true) {
              console.log(
                `     revise:  ah workflow revise ${run.id} --step ${i} --review-ref ${ref} --feedback "${t("<修改意见>", "<feedback>")}"`
              );
            } else {
              const reason = typeof st.revise_block_reason === "string" ? st.revise_block_reason.trim() : "";
              console.log(
                reason
                  ? `     revise:  ${t(`不可用（${reason}）`, `unavailable (${reason})`)}`
                  : `     revise:  ${t(
                      "不可用（当前步不支持一键修改，可确认继续或终止协作）",
                      "unavailable (this step cannot be revised in place; confirm or cancel instead)"
                    )}`
              );
            }
          }
        }
      }
      return 0;
    }
    if (sub === "confirm") {
      const { id, stepIndex, reviewRef } = parseCheckpointArgs(
        "confirm",
        t(
          "用法: ah workflow confirm <run_id> --step <0-based序号> --review-ref <ref> [--note ...]",
          "Usage: ah workflow confirm <run_id> --step <0-based-index> --review-ref <ref> [--note ...]"
        )
      );
      if (flags.note === true) {
        throw new Error(t("--note 需要指定文本内容", "--note requires a text value"));
      }
      const note = flags.note !== undefined ? String(flags.note) : "";
      const r = await client.confirmWorkflow(id, {
        step_index: stepIndex,
        review_ref: reviewRef,
        note,
      });
      if (flags.json) {
        console.log(JSON.stringify(r, null, 2));
        return 0;
      }
      const nextStatus = r?.workflow_run?.status || r?.run?.status || "-";
      console.log(
        t(
          `✓ 已确认通过 ${id} (step=${stepIndex}) -> 当前状态 ${nextStatus}`,
          `✓ Confirmed workflow ${id} (step=${stepIndex}) -> status ${nextStatus}`
        )
      );
      return 0;
    }
    if (sub === "revise") {
      const { id, stepIndex, reviewRef } = parseCheckpointArgs(
        "revise",
        t(
          '用法: ah workflow revise <run_id> --step <0-based序号> --review-ref <ref> --feedback "<修改意见>"',
          'Usage: ah workflow revise <run_id> --step <0-based-index> --review-ref <ref> --feedback "<feedback>"'
        )
      );
      const rawFeedback = flags.feedback;
      const feedback = rawFeedback !== undefined && rawFeedback !== true ? String(rawFeedback).trim() : "";
      if (!feedback) {
        throw new Error(
          t(
            "缺少非空 --feedback <修改意见>",
            "Missing non-empty --feedback <feedback>"
          )
        );
      }
      const r = await client.reviseWorkflow(id, {
        step_index: stepIndex,
        review_ref: reviewRef,
        feedback,
      });
      if (flags.json) {
        console.log(JSON.stringify(r, null, 2));
        return 0;
      }
      const nextRun = r?.workflow_run || r?.run;
      const nextStatus = nextRun?.status || "-";
      const nextRound = nextRun?.step_states?.[stepIndex]?.round ?? "-";
      console.log(
        t(
          `✓ 已提交当前步修改 ${id} (step=${stepIndex}, round=${nextRound}) -> 当前状态 ${nextStatus}`,
          `✓ Submitted current-step revision for ${id} (step=${stepIndex}, round=${nextRound}) -> status ${nextStatus}`
        )
      );
      return 0;
    }
    if (sub === "retry") {
      const id = flags._[2];
      if (!id) throw new Error(t("用法: ah workflow retry <run_id> [--confirm-replay]", "Usage: ah workflow retry <run_id> [--confirm-replay]"));
      const confirmReplay = flags["confirm-replay"] === true || flags["confirm-replay"] === "true";
      const r = await client.retryWorkflow(id, confirmReplay ? { confirm_replay: true } : {});
      console.log(
        t(
          `✓ 已重试失败步骤 ${id} -> 状态 ${r.workflow_run?.status}`,
          `✓ Retried failed step for ${id} -> status ${r.workflow_run?.status}`
        )
      );
      return 0;
    }
    if (sub === "skip") {
      const id = flags._[2];
      if (!id) {
        throw new Error(t("用法: ah workflow skip <run_id> [--note ...]", "Usage: ah workflow skip <run_id> [--note ...]"));
      }
      const r = await client.skipWorkflow(id, flags.note || "");
      const nextStatus = r?.workflow_run?.status || r?.run?.status || "-";
      console.log(
        nextStatus === "waiting_confirm"
          ? t(
              `✓ 已解除异常，待确认交付后继续 ${id} -> 状态 ${nextStatus}`,
              `✓ Issue cleared; awaiting delivery confirmation for ${id} -> status ${nextStatus}`
            )
          : nextStatus === "completed"
            ? t(
                `✓ 已跳过失败，协作已完成 ${id} -> 状态 ${nextStatus}`,
                `✓ Skipped failed step; workflow completed for ${id} -> status ${nextStatus}`
              )
            : t(
                `✓ 已跳过失败并继续 ${id} -> 状态 ${nextStatus}`,
                `✓ Skipped failed step and continued ${id} -> status ${nextStatus}`
              )
      );
      return 0;
    }
    if (sub === "cancel") {
      const id = flags._[2];
      if (!id) {
        throw new Error(t("用法: ah workflow cancel <run_id> [--reason ...]", "Usage: ah workflow cancel <run_id> [--reason ...]"));
      }
      const r = await client.cancelWorkflow(id, flags.reason || "");
      console.log(t(`✓ 已终止协作 ${id}`, `✓ Canceled workflow ${id}`));
      return 0;
    }
    throw new Error(t(`未知 workflow 子命令: ${sub}`, `Unknown workflow subcommand: ${sub}`));
  }

  if (cmd === "file") {
    const [{ readLiveHubUrl, resolveClientToken }, { GatewayClient }, { FILE_ID_RE, extractHubFileId, guessMimeByFilename }] =
      await Promise.all([
        import("../src/core/config.mjs"),
        import("../src/client/gateway-client.mjs"),
        import("../src/store/files.mjs"),
      ]);
    const sub = flags._[1] || "";
    const client = new GatewayClient(flags.hub || readLiveHubUrl(configDir), {
      token: resolveClientToken(configDir, { explicitToken: flags.token, prefer: "auto" }),
    });
    if (sub === "upload") {
      const filePath = flags._[2] || flags.file;
      if (!filePath) {
        throw new Error(t("用法: ah file upload <filepath> [--task <task_id>]", "Usage: ah file upload <filepath> [--task <task_id>]"));
      }
      const absPath = path.resolve(String(filePath));
      if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
        throw new Error(t(`文件不存在或不可读取: ${filePath}`, `File does not exist or is unreadable: ${filePath}`));
      }
      const name = path.basename(absPath);
      const r = await client.uploadFile({
        buffer: fs.readFileSync(absPath),
        name,
        mime: guessMimeByFilename(name),
        taskId: flags.task || null,
      });
      console.log(JSON.stringify(r, null, 2));
      return 0;
    }
    if (sub === "download") {
      const target = String(flags._[2] || flags.id || flags.uri || "").trim();
      const fileId = FILE_ID_RE.test(target) ? target : extractHubFileId(target);
      if (!fileId) {
        throw new Error(
          t(
            "用法: ah file download <file_id|hub://files/...> [--out <filepath>]",
            "Usage: ah file download <file_id|hub://files/...> [--out <filepath>]"
          )
        );
      }
      const metaRes = await client.get(`/api/v1/files/${encodeURIComponent(fileId)}/meta`);
      const buf = await client.downloadFile(fileId);
      const outPath = flags.out
        ? path.resolve(String(flags.out))
        : path.resolve(path.basename(metaRes?.file?.name || `${fileId}.bin`) || `${fileId}.bin`);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, buf);
      console.log(
        t(
          `✓ 已下载文件至: ${outPath} (${buf.byteLength} bytes)`,
          `✓ Downloaded file to: ${outPath} (${buf.byteLength} bytes)`
        )
      );
      return 0;
    }
    throw new Error(
      t(
        "用法: ah file <upload <filepath> | download <file_id|uri> [--out <filepath>]>",
        "Usage: ah file <upload <filepath> | download <file_id|uri> [--out <filepath>]>"
      )
    );
  }

  if (cmd === "report") {
    const reportUrl = String(process.env.AH_REPORT_URL || "").trim();
    const reportToken = String(process.env.AH_REPORT_TOKEN || "").trim();
    const rawAckFlag = flags.ack;
    const ackIds = (
      Array.isArray(rawAckFlag)
        ? rawAckFlag
        : rawAckFlag && rawAckFlag !== true
          ? [rawAckFlag]
          : []
    )
      .flatMap((v) => String(v).split(","))
      .map((v) => v.trim())
      .filter(Boolean);
    let rawText = [flags.text, flags.body, ...flags._.slice(1)]
      .map((item) => String(item ?? "").trim())
      .filter(Boolean)
      .join(" ")
      .trim();
    if (!rawText && ackIds.length > 0) {
      rawText = t("已确认收到指示", "Acknowledged instruction");
    }

    if (!reportUrl || !reportToken) {
      console.error(
        t(
          "ah report 警告: 当前未处于受控任务上报环境（缺少 AH_REPORT_URL / AH_REPORT_TOKEN），已跳过上报。",
          "ah report warning: not inside a managed task reporting environment (missing AH_REPORT_URL / AH_REPORT_TOKEN); skipped."
        )
      );
      return 0;
    }
    if (!rawText) {
      console.error(
        t(
          "ah report 警告: 动态内容不能为空，已跳过上报。",
          "ah report warning: activity text cannot be empty; skipped."
        )
      );
      return 0;
    }
    if (rawText.length > 2000) {
      console.error(
        t(
          `ah report 警告: 动态内容超过 2000 字上限（当前 ${rawText.length} 字），已跳过上报。`,
          `ah report warning: activity text exceeds the 2000-character limit (${rawText.length} chars); skipped.`
        )
      );
      return 0;
    }

    // 客户端发包前复用统一密钥脱敏，避免误把凭据写入共享工作动态。
    const { redactSensitiveText } = await import("../src/core/receipt.mjs");

    const payload = {
      kind: flags.finding ? "finding" : "progress",
      body: redactSensitiveText(rawText),
      ...(flags.dedupe ? { dedupe_key: String(flags.dedupe).trim() } : {}),
      ...(ackIds.length > 0 ? { ack_instruction_ids: ackIds } : {}),
    };

    try {
      const resp = await fetch(reportUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${reportToken}`,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(4000),
      });
      if (!resp.ok) {
        const errData = await resp.json().catch(() => ({}));
        console.error(
          t(
            `ah report 警告: 上报未成功 (${resp.status}${errData?.message ? ` ${errData.message}` : ""})，不阻断主任务。`,
            `ah report warning: report failed (${resp.status}${errData?.message ? ` ${errData.message}` : ""}); continuing main task.`
          )
        );
        return 0;
      }
      const data = await resp.json().catch(() => ({}));
      if (flags.json) {
        console.log(JSON.stringify(data, null, 2));
      } else {
        if (data?.deduplicated || data?.deduped) {
          console.log(t("✓ 工作动态已幂等命中", "✓ Activity report deduplicated"));
        } else {
          console.log(t(`✓ 已上报工作动态 (${payload.kind})`, `✓ Reported activity (${payload.kind})`));
        }
        const pending = Array.isArray(data?.pending_instructions) ? data.pending_instructions : [];
        if (pending.length > 0) {
          console.log(
            t(
              `[待确认指示 (${pending.length} 条)] 请阅读并在下次执行 ah report --ack <instruction_id> "<进展>" 确认：`,
              `[Pending instructions (${pending.length})] Read and acknowledge on your next report via \`ah report --ack <instruction_id> "<progress>"\`:`
            )
          );
          for (const item of pending) {
            const iid = String(item?.instruction_id || "").trim();
            const txt = String(item?.text || "").trim();
            console.log(`  [${iid}] ${txt}`);
          }
        }
      }
    } catch (err) {
      const msg = err?.name === "TimeoutError" ? t("请求超时", "request timed out") : (err?.message || String(err));
      console.error(
        t(
          `ah report 警告: 上报失败 (${msg})，不阻断主任务。`,
          `ah report warning: report failed (${msg}); continuing main task.`
        )
      );
    }
    return 0;
  }

  if (cmd === "mcp") {
    // v2.0 已取消 stdio 桥接，直接给出 Streamable HTTP + OAuth 2.1 迁移指引而非通用未知命令报错。
    const { readLiveHubUrl } = await import("../src/core/config.mjs");
    const hubAddr = flags.hub || readLiveHubUrl(configDir) || "http://127.0.0.1:8787";
    const mcpUrl = `${String(hubAddr).replace(/\/+$/, "")}/api/v1/mcp`;
    console.error(
      isEnLocale(cliLocale)
        ? `ah mcp stdio bridge has been retired; add ${mcpUrl} directly in your MCP client and sign in with OAuth 2.1.`
        : `ah mcp stdio 桥接已下线；请直接将 ${mcpUrl} 填入 MCP 客户端并通过 OAuth 2.1 登录授权。`
    );
    return 1;
  }

  console.error(isEnLocale(cliLocale) ? `Unknown command: ${cmd}\n` : `未知命令: ${cmd}\n`);
  console.log(helpText({ locale: cliLocale }));
  return 2;
}

main()
  .then((code) => process.exit(Number(code) || 0))
  .catch((err) => {
    console.error(`✗ ${err?.message || err}`);
    process.exit(1);
  });
