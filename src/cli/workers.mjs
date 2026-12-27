// CLI Worker 管理与展示纯/异步辅助（供 bin/ah.mjs 复用与单测直接验证）。
// 将 script 快捷命令的干跑试跑校验、agents/workers 列表格式化与脚本清理提醒与主入口解耦，保持可测试性与单一来源。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyWorkerTemplateUpgrade,
  detectDefaultModel,
  detectDefaultThinking,
  expandWorkerCwdPath,
  isT3Worker,
  loadWorkersJson,
  mergeDiscoveredWorkers,
  planWorkerTemplateUpgrade,
  resolveWorkerCliSpec,
  sanitizeSlug,
} from "../core/config.mjs";
import { mutateWorkersJson } from "../core/node-config.mjs";
import { runDetachedArgv, splitCommandLine } from "../core/proc.mjs";
import {
  expandHomePath,
  isScriptWorker,
  normalizeArgsSchema,
  normalizeScriptApprovalPolicy,
  normalizeScriptOutputMode,
  parseScriptBaseCommand,
  parseScriptOutput,
  resolveScriptCommandSpec,
} from "../core/script-worker.mjs";
import { isValidModelInput, normalizeThinkingLevel } from "../core/thinking.mjs";
import {
  authorizeT3Mcp,
  inspectT3McpStatus,
  normalizeT3McpAccess,
  revokeT3Mcp,
} from "../core/t3-mcp-auth.mjs";

export function readJsonObjectFlag(rawVal, flagName, { homeDir = os.homedir(), platform = process.platform } = {}) {
  if (rawVal === true || !String(rawVal ?? "").trim()) {
    throw new Error(`${flagName} 需要指定 JSON 对象字符串或 @文件路径`);
  }
  const rawSpec = String(rawVal).trim();
  let rawText = rawSpec;
  if (rawSpec.startsWith("@")) {
    const rawFile = rawSpec.slice(1).trim();
    if (!rawFile) {
      throw new Error(`${flagName} 需要指定有效 @文件路径`);
    }
    const filePath = path.resolve(expandHomePath(rawFile, { homeDir, platform }));
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      throw new Error(`${flagName} 文件不存在: ${rawFile}`);
    }
    rawText = fs.readFileSync(filePath, "utf8");
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`${flagName} 不是合法 JSON: ${err.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${flagName} 必须是 JSON 对象（键值对）`);
  }
  return parsed;
}

export function formatArgsSchemaCliSummary(argsSchema) {
  if (!argsSchema || typeof argsSchema !== "object" || Array.isArray(argsSchema)) {
    return "无";
  }
  const entries = Object.entries(argsSchema);
  if (!entries.length) return "无";
  return entries
    .map(([name, spec]) => {
      const s = spec && typeof spec === "object" && !Array.isArray(spec) ? spec : {};
      const type = String(s.type || "string").trim() || "string";
      const reqLabel = s.required ? "必填" : "可选";
      const enumVals = Array.isArray(s.enum) && s.enum.length > 0 ? `, 枚举=${s.enum.map((v) => String(v)).join("|")}` : "";
      return `${name}(${type}, ${reqLabel}${enumVals})`;
    })
    .join(", ");
}

export function formatAgentCliLines(a, { category = "", formatDuration = null } = {}) {
  const status = !a.enabled ? "PAUSED" : a.command_error ? "ERROR" : a.online ? "ONLINE" : "OFFLINE";
  const errSuffix = a.command_error ? `  [异常: ${a.command_error}]` : "";
  const isScript = isScriptWorker(a);
  const namePrefix = isScript ? "[快捷命令] " : "";
  const lines = [
    `${String(a.id || "").padEnd(28)} ${status.padEnd(8)} ${String(a.role || "").padEnd(7)} ${namePrefix}${a.name} — ${a.summary || ""}${errSuffix}`,
  ];

  const details = [];
  if (isScript) {
    const outMode = normalizeScriptOutputMode(a.output_mode ?? a.metadata?.output_mode);
    const approval = normalizeScriptApprovalPolicy(a.approval_policy ?? a.metadata?.approval_policy);
    const schema = a.args_schema ?? a.metadata?.args_schema;
    details.push(`输出: ${outMode}`);
    details.push(`审批: ${approval === "always" ? "always(每次确认)" : "never(直接执行)"}`);
    details.push(`参数: ${formatArgsSchemaCliSummary(schema)}`);
  } else {
    const modelStr = a.default_model || (a.detected_model ? `${a.detected_model}(终端默认)` : "终端默认");
    details.push(`模型: ${modelStr}`);
    const thinkLevels = Array.isArray(a.thinking_levels) ? a.thinking_levels.filter(Boolean) : [];
    if (thinkLevels.length || a.default_thinking) {
      const thinkDesc = [a.default_thinking ? `默认=${a.default_thinking}` : "", thinkLevels.join("/")]
        .filter(Boolean)
        .join(" ");
      details.push(`思考: ${thinkDesc}`);
    }
  }

  const ws = Array.isArray(a.workspaces) ? a.workspaces.filter(Boolean) : [];
  if (ws.length) {
    const shownWs = ws.slice(0, 6).join(", ");
    const moreWs = ws.length > 6 ? ` 等共${ws.length}个` : ` (共${ws.length}个)`;
    details.push(`工作区: ${shownWs}${moreWs}`);
  }
  const qDepth = Number(a.queue_depth || 0);
  const dl = a.device_load;
  if (dl && typeof dl === "object") {
    details.push(`队列: ${qDepth} (设备并发 ${Number(dl.active || 0)}/${Number(dl.max_concurrent || 0)})`);
  } else if (qDepth > 0) {
    details.push(`队列: ${qDepth}`);
  }
  const catTel = category ? a.telemetry?.by_category?.[category] : null;
  const useCatTel = Boolean(catTel && catTel.sample_count > 0);
  const activeTel = useCatTel ? catTel : a.telemetry;
  if (activeTel && activeTel.sample_count > 0) {
    const scopeTag = useCatTel ? `实测[${category}]` : "实测";
    const ratePct = Math.round(Number(activeTel.success_rate ?? 1) * 100);
    const p50Str = activeTel.exec_p50_ms != null
      ? (typeof formatDuration === "function" ? formatDuration(activeTel.exec_p50_ms) : `${Math.round(activeTel.exec_p50_ms)}ms`)
      : "-";
    const degStr = activeTel.health_status === "degraded" ? " ⚠️ degraded" : "";
    details.push(`${scopeTag}: 成功率${ratePct}%/p50=${p50Str} (n=${activeTel.sample_count})${degStr}`);
  }
  const blocking = Array.isArray(a.constraints)
    ? a.constraints.filter((c) => c && c.severity === "blocking").map((c) => c.message || c.code).filter(Boolean)
    : [];
  if (blocking.length) {
    details.push(`⚠️ 阻断约束: ${blocking.join("；")}`);
  }
  const cooldowns = Array.isArray(a.provider_cooldowns) ? a.provider_cooldowns : [];
  if (cooldowns.length) {
    const cdTexts = cooldowns
      .map((cd) => cd?.reason || (cd?.provider ? `${cd.provider} 冷却中` : ""))
      .filter(Boolean);
    if (cdTexts.length) {
      details.push(`⏳ 冷却: ${cdTexts.join("；")}`);
    }
  }
  if (details.length) {
    lines.push(`  ${details.join(" | ")}`);
  }
  return lines;
}

export function formatWorkerListLine(w) {
  if (!w || typeof w !== "object") return "";
  if (isScriptWorker(w)) {
    const outMode = normalizeScriptOutputMode(w.output_mode ?? w.metadata?.output_mode);
    const schema = w.args_schema && typeof w.args_schema === "object" && !Array.isArray(w.args_schema) ? w.args_schema : {};
    const paramCount = Object.keys(schema).length;
    const tag = `[script · ${outMode} · 参数${paramCount}个] `;
    return `${String(w.key || "").padEnd(18)} ${String(w.name || "").padEnd(18)} ${tag}${w.command || ""}`;
  }
  return `${String(w.key || "").padEnd(18)} ${String(w.name || "").padEnd(18)} ${w.command || ""}`;
}

export function prepareAddWorkerEntry(flags, { cwd = process.cwd(), homeDir = os.homedir(), platform = process.platform } = {}) {
  let kind = "agent";
  if (flags.kind !== undefined) {
    if (flags.kind === true || !String(flags.kind).trim()) {
      throw new Error("--kind 需要指定类型: agent 或 script");
    }
    const rawKind = String(flags.kind).trim().toLowerCase();
    if (rawKind !== "agent" && rawKind !== "script") {
      throw new Error(`--kind 仅支持 agent 或 script（收到: ${rawKind}）`);
    }
    kind = rawKind;
  }

  const name = String(flags.name || flags.key || "").trim();
  const command = String(flags.command || "").trim();
  const key = sanitizeSlug(flags.key || name, "");

  if (kind === "script") {
    if (!key || !name || !command) {
      throw new Error(
        "用法: ah workers add --kind script --key <id> --name <名称> --command <执行命令> [--output-mode json|text] [--args-schema <json|@file>] [--approval never|always] [--timeout <10-3600>] [--cwd <dir>] [--summary <说明>] [--test [--test-inputs <json|@file>]]"
      );
    }
    if (flags.role !== undefined && flags.role !== true && String(flags.role).trim() && String(flags.role).trim() !== "worker") {
      throw new Error("快捷命令（--kind script）仅支持 --role worker");
    }
    if (flags.cwd === true) {
      throw new Error("--cwd 需要指定工作目录路径");
    }
    // 写入前即校验固定命令语法与零 shell 元字符约束
    parseScriptBaseCommand(command, { homeDir, platform });

    let outputMode = "json";
    if (flags["output-mode"] !== undefined) {
      if (flags["output-mode"] === true || !String(flags["output-mode"]).trim()) {
        throw new Error("--output-mode 需要指定 json 或 text");
      }
      const rawOut = String(flags["output-mode"]).trim().toLowerCase();
      if (rawOut !== "json" && rawOut !== "text") {
        throw new Error(`--output-mode 仅支持 json 或 text（收到: ${rawOut}）`);
      }
      outputMode = normalizeScriptOutputMode(rawOut);
    }

    let argsSchema = {};
    if (flags["args-schema"] !== undefined) {
      const rawSchema = readJsonObjectFlag(flags["args-schema"], "--args-schema", { homeDir, platform });
      argsSchema = normalizeArgsSchema(rawSchema);
    }

    let approvalPolicy = "never";
    if (flags.approval !== undefined) {
      if (flags.approval === true) {
        throw new Error("--approval 需要指定策略: never（直接执行）或 always（每次执行前确认）");
      }
      approvalPolicy = normalizeScriptApprovalPolicy(flags.approval, { strict: true, allowEmpty: false });
    }

    let timeoutSec = 120;
    if (flags.timeout !== undefined) {
      const n = flags.timeout === true || flags.timeout === "" ? NaN : Number(flags.timeout);
      if (!Number.isFinite(n) || n < 10 || n > 3600) {
        throw new Error("快捷命令 --timeout 必须是 10 到 3600 之间的数字（秒）");
      }
      timeoutSec = Math.round(n);
    }

    const testInputs = flags["test-inputs"] !== undefined
      ? readJsonObjectFlag(flags["test-inputs"], "--test-inputs", { homeDir, platform })
      : {};

    return {
      kind: "script",
      runTest: Boolean(flags.test),
      testInputs,
      explicitCwd: flags.cwd !== undefined,
      requestedModel: "",
      requestedThinking: "",
      entry: {
        key,
        kind: "script",
        name,
        role: "worker",
        platform: "script",
        summary: String(flags.summary || "").trim(),
        command,
        cwd: String(flags.cwd || "~").trim() || "~",
        output_mode: outputMode,
        ...(Object.keys(argsSchema).length > 0 ? { args_schema: argsSchema } : {}),
        approval_policy: approvalPolicy,
        timeout_sec: timeoutSec,
        enabled: true,
      },
    };
  }

  // kind === "agent"
  if (flags["output-mode"] !== undefined || flags["args-schema"] !== undefined || flags.test || flags["test-inputs"] !== undefined) {
    throw new Error("--output-mode / --args-schema / --test / --test-inputs 仅支持与 --kind script 配合使用");
  }
  if (!key || !name || !command) {
    throw new Error("用法: ah workers add --key <id> --name <名称> --command <执行命令> [--cwd <dir>] [--summary <定位>]");
  }
  if (flags.thinking === true) {
    throw new Error("--thinking 需要指定思考等级 (off/low/medium/high/max)");
  }
  const requestedThinking = flags.thinking !== undefined
    ? normalizeThinkingLevel(flags.thinking, { strict: true })
    : "";
  const requestedModel = flags.model !== undefined && flags.model !== true ? String(flags.model).trim() : "";
  if (!isValidModelInput(requestedModel)) {
    throw new Error(`非法模型参数: ${requestedModel.slice(0, 40)}`);
  }
  const platformName = String(flags.platform || "cli");
  const spec = resolveWorkerCliSpec({ key, platform: platformName });
  const detectedModel = spec ? detectDefaultModel(spec.key) : "";
  const detectedThinking = spec ? detectDefaultThinking(spec.key) : "";
  const cleanModels = [
    ...new Set(
      [detectedModel, ...(spec?.defaultModels || [])]
        .map((m) => String(m || "").trim())
        .filter(Boolean)
    ),
  ];
  return {
    kind: "agent",
    runTest: false,
    testInputs: {},
    explicitCwd: flags.cwd !== undefined,
    requestedModel,
    requestedThinking,
    entry: {
      key,
      name,
      role: flags.role === "leader" ? "leader" : "worker",
      platform: platformName,
      summary: String(flags.summary || ""),
      tools: [],
      models: cleanModels,
      default_model: "",
      detected_model: detectedModel,
      default_thinking: "",
      detected_thinking: detectedThinking,
      thinking_levels: Array.isArray(spec?.thinking?.levels) ? [...spec.thinking.levels] : [],
      model_flag: String(flags["model-flag"] || ""),
      command,
      resume_command: String(flags.resume || ""),
      cwd: String(flags.cwd || cwd),
      timeout_sec: Number(flags.timeout || 600) || 600,
      approval_policy: ["never", "always", "risk"].includes(flags.approval) ? flags.approval : "never",
      enabled: true,
    },
  };
}

export async function runScriptWorkerDryTest(
  worker,
  testInputs = {},
  {
    homeDir = os.homedir(),
    platform = process.platform,
    explicitCwd = false,
    argvRunner = runDetachedArgv,
  } = {}
) {
  const cmdSpec = resolveScriptCommandSpec(worker, testInputs, { homeDir, platform });
  const expandedCwd = worker.cwd ? expandWorkerCwdPath(worker.cwd, { homeDir, platform, specKey: "" }) : homeDir;
  if (explicitCwd && expandedCwd && !fs.existsSync(expandedCwd)) {
    throw new Error(`试跑失败（未写入 workers.json）: --cwd 目录不存在 (${expandedCwd})`);
  }
  const execCwd = expandedCwd && fs.existsSync(expandedCwd) ? expandedCwd : homeDir;
  const testTimeoutSec = Math.min(Math.max(Number(worker.timeout_sec || 120), 1), 30);
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-script-test-"));
  try {
    try {
      fs.writeFileSync(
        path.join(runDir, "input.json"),
        JSON.stringify(
          {
            id: "dry_test",
            context_id: "dry_test",
            worker_key: worker.key,
            worker_kind: "script",
            inputs: cmdSpec.normalizedInputs,
            timeout_sec: testTimeoutSec,
          },
          null,
          2
        ),
        { mode: 0o600 }
      );
    } catch {
      /* 写干跑临时元数据失败不影响命令本体 */
    }
    const taskEnv = {
      AH_WORKER_KEY: worker.key,
      AH_TASK_ID: "dry_test",
      AH_CONTEXT_ID: "dry_test",
      AH_RUN_DIR: runDir,
    };
    const res = await argvRunner(cmdSpec.file, cmdSpec.args, null, testTimeoutSec, execCwd, taskEnv);
    if (res.timedOut) {
      throw new Error(`试跑超时（${testTimeoutSec}s），未写入 workers.json`);
    }
    const outputMode = normalizeScriptOutputMode(worker.output_mode);
    const parsed = parseScriptOutput(res.stdout, res.stderr, res.code, { outputMode });
    if (parsed.isError) {
      throw new Error(`试跑校验失败（未写入 workers.json）: ${parsed.errorMessage}`);
    }
    return { cmdSpec, parsed, res };
  } finally {
    try {
      fs.rmSync(runDir, { recursive: true, force: true });
    } catch {
      /* 忽略临时目录清理异常 */
    }
  }
}

// 统一经由 node-config.mjs 的 mutateWorkersJson 原子更新 workers.json（供 ah workers scan / add / remove 复用）。
export function applyScannedWorkers(
  configDir,
  discovered,
  { force = false, probeModels = false, probedMap = null, fsImpl = fs } = {}
) {
  let merged = null;
  let modelsUpdated = false;
  mutateWorkersJson(
    configDir,
    (workers) => {
      merged = mergeDiscoveredWorkers(workers, discovered, { force, repairBroken: true });
      modelsUpdated = false;
      if (probeModels && probedMap && probedMap.size > 0) {
        for (const w of merged.workers) {
          const probeRes = probedMap.get(w.key);
          if (!probeRes) continue;
          const nextModels = [...probeRes.models];
          const prevModels = Array.isArray(w.models) ? w.models : [];
          if (nextModels.length !== prevModels.length || nextModels.some((m, i) => m !== prevModels[i])) {
            w.models = nextModels;
            modelsUpdated = true;
          }
          if (!w.detected_model && probeRes.detected_model) {
            w.detected_model = probeRes.detected_model;
          }
        }
      }
      const needsWrite =
        merged.added.length > 0 ||
        merged.updated.length > 0 ||
        merged.repaired.length > 0 ||
        modelsUpdated ||
        !fsImpl.existsSync(path.join(configDir, "workers.json"));
      if (!needsWrite) {
        return { abort: true };
      }
      return { workers: merged.workers, forceWrite: true };
    },
    { fsImpl }
  );
  return { merged, modelsUpdated };
}

export function upsertWorkerEntry(configDir, entry, { kind = "agent", fsImpl = fs } = {}) {
  return mutateWorkersJson(
    configDir,
    (workers) => {
      const idx = workers.findIndex((w) => w && w.key === entry.key);
      if (idx >= 0) {
        // 切换/更新为快捷命令时彻底替换旧 AI 字段；反向从快捷命令切回普通 AI Worker 时同样剥离旧脚本字段
        if (kind === "script") {
          workers[idx] = entry;
        } else {
          const {
            kind: _oldKind,
            output_mode: _oldOutputMode,
            args_schema: _oldArgsSchema,
            ...restPrev
          } = workers[idx] || {};
          workers[idx] = { ...restPrev, ...entry };
        }
      } else {
        workers.push(entry);
      }
      return workers;
    },
    { fsImpl }
  );
}

export function removeWorkerEntry(configDir, key, { fsImpl = fs } = {}) {
  let removed = [];
  mutateWorkersJson(
    configDir,
    (workers) => {
      removed = workers.filter((w) => w && w.key === key);
      if (removed.length === 0) {
        return { abort: true };
      }
      return workers.filter((w) => w && w.key !== key);
    },
    { fsImpl }
  );
  return { removed };
}

export function findReferencedScriptsUnderConfigDir(
  worker,
  configDir,
  { homeDir = os.homedir(), platform = process.platform } = {}
) {
  if (!worker || !isScriptWorker(worker) || !configDir) return [];
  const scriptsRootRaw = path.resolve(configDir, "scripts");
  let scriptsRootReal = scriptsRootRaw;
  try {
    if (fs.existsSync(scriptsRootRaw)) {
      scriptsRootReal = fs.realpathSync(scriptsRootRaw);
    }
  } catch {
    scriptsRootReal = scriptsRootRaw;
  }

  const tokens = splitCommandLine(String(worker.command || ""));
  const expandedCwd = worker.cwd ? expandWorkerCwdPath(worker.cwd, { homeDir, platform, specKey: "" }) : configDir;
  const found = [];
  const seen = new Set();

  for (const tok of tokens) {
    if (!tok || tok.startsWith("-")) continue;
    const expanded = expandHomePath(tok, { homeDir, platform });
    const candidates = path.isAbsolute(expanded)
      ? [path.resolve(expanded)]
      : [path.resolve(expandedCwd || configDir, expanded), path.resolve(configDir, expanded)];

    for (const candidate of candidates) {
      const relRaw = path.relative(scriptsRootRaw, candidate);
      const relCanonical = path.relative(scriptsRootReal, candidate);
      let inside = Boolean(
        (relRaw && !relRaw.startsWith("..") && !path.isAbsolute(relRaw)) ||
          (relCanonical && !relCanonical.startsWith("..") && !path.isAbsolute(relCanonical))
      );
      let displayPath = candidate;
      if (!inside) {
        try {
          if (fs.existsSync(candidate)) {
            const realCand = fs.realpathSync(candidate);
            const relReal = path.relative(scriptsRootReal, realCand);
            if (relReal && !relReal.startsWith("..") && !path.isAbsolute(relReal)) {
              inside = true;
              displayPath = realCand;
            }
          }
        } catch {
          /* 忽略无法解析的软链 */
        }
      }
      if (inside && !seen.has(displayPath)) {
        seen.add(displayPath);
        found.push(displayPath);
      }
    }
  }
  return found;
}

function formatExpiry(expiresAt) {
  const n = Number(expiresAt);
  if (!Number.isFinite(n) || n <= 0) return "-";
  try {
    return new Date(n).toISOString();
  } catch {
    return String(n);
  }
}

const T3_WORKERS_AUTH_USAGE =
  "用法: ah workers auth t3 [--worker <key>] [--access <full-access|auto|approval-required>] [--browser | --no-browser] [--status | --revoke]";

function formatManualPairingHint(baseDir) {
  const rawDir = String(baseDir || "").trim() || "~/.t3";
  const quotedDir = /\s/.test(rawDir) ? `"${rawDir}"` : rawDir;
  return (
    `若页面要求配对码，可在本机执行：\n` +
    `  t3 auth pairing create --base-dir ${quotedDir} --ttl 5m --label a2a-hub --json\n` +
    `（仅本机 127.0.0.1 回环生效，无需开启 Tailscale 或 T3 Connect）`
  );
}

export async function runT3WorkersAuth({
  configDir,
  flags = {},
  homeDir = os.homedir(),
  env = process.env,
  fetchImpl = globalThis.fetch,
  openBrowser = true,
  timeoutMs = 300_000,
  io = console,
  onAuthUrl = null,
  mintPairingCodeFn = null,
  revokePairingCodeFn = null,
} = {}) {
  const target = String(flags._?.[2] || flags._?.[3] || "").trim().toLowerCase();
  if (target && target !== "t3") {
    throw new Error(T3_WORKERS_AUTH_USAGE);
  }
  const forceBrowser = Boolean(flags.browser);
  const noBrowser = Boolean(flags["no-browser"]);
  if (forceBrowser && noBrowser) {
    throw new Error("--browser 与 --no-browser 不能同时使用");
  }
  if (flags.access === true) {
    throw new Error("--access 需要指定权限档位（可选: full-access | auto | approval-required）");
  }
  const access = normalizeT3McpAccess(flags.access);
  const authMode = forceBrowser ? "browser" : noBrowser ? "headless" : "auto";

  // 与 daemon/doctor 同源：按 workers.json 里 T3 Worker 的命令（含自定义 --base-dir）定位实例。
  let workers = [];
  try {
    workers = loadWorkersJson(configDir);
  } catch {
    workers = [];
  }
  const t3Workers = (Array.isArray(workers) ? workers : []).filter((w) => w && isT3Worker(w));
  const wantKey = typeof flags.worker === "string" ? flags.worker.trim() : "";
  const worker = wantKey
    ? t3Workers.find((w) => w.key === wantKey) || null
    : t3Workers.find((w) => w.enabled !== false) || t3Workers[0] || null;
  if (wantKey && !worker) {
    throw new Error(`workers.json 中没有名为 ${wantKey} 的 T3 Worker`);
  }
  const status = inspectT3McpStatus({ configDir, homeDir, env, worker });
  if (flags.status) {
    io.log(`T3 MCP 授权状态: ${status.ready ? "已启用原生控制" : "未就绪"}`);
    io.log(`  原因: ${status.reason || "-"}`);
    io.log(`  凭据: ${status.has_credential ? "已保存" : "无"}`);
    io.log(`  到期: ${formatExpiry(status.expires_at)}`);
    io.log(`  T3 Server: ${status.server_online ? `在线 (${status.origin || "-"})` : "离线"}`);
    io.log(`  baseDir: ${status.base_dir}`);
    return status.ready ? 0 : 1;
  }
  if (flags.revoke) {
    await revokeT3Mcp({ configDir, homeDir, env, worker, fetchImpl });
    io.log("✓ 已撤销本机 T3 MCP 授权并删除本地凭据");
    return 0;
  }
  if (authMode === "browser") {
    io.log("即将打开浏览器，请在 T3 授权页批准 a2a-hub 访问本机 MCP。");
    io.log(formatManualPairingHint(status.base_dir));
  } else if (authMode === "headless") {
    io.log(`正在执行本机免浏览器自动配对 T3 MCP（权限档位: ${access}，仅走 127.0.0.1 回环）...`);
  } else {
    io.log(`正在尝试本机免浏览器自动配对 T3 MCP（权限档位: ${access}，仅走 127.0.0.1 回环）...`);
  }
  const result = await authorizeT3Mcp({
    configDir,
    homeDir,
    env,
    worker,
    fetchImpl,
    openBrowser,
    timeoutMs,
    authMode,
    access,
    mintPairingCodeFn,
    revokePairingCodeFn,
    onFallback: (reason) => {
      io.log(`! 本机自动配对未完成（${reason}），已回退到浏览器授权。`);
      io.log(formatManualPairingHint(status.base_dir));
    },
    onAuthUrl: (url) => {
      io.log(`请在浏览器完成授权:\n  ${url}`);
      if (typeof onAuthUrl === "function") onAuthUrl(url);
    },
  });
  const modeDesc = result.method === "headless" ? `免浏览器自动配对，权限=${result.access || access}` : "浏览器授权";
  io.log(`✓ T3 MCP 授权成功（${modeDesc}），到期时间 ${formatExpiry(result.expires_at)}`);
  io.log("  运行中的守护进程将在数秒内自动同步 steer_mode=native，无需重启。");
  return 0;
}

const UPGRADE_REASON_ZH = {
  legacy_template_matched: "匹配旧版内置模板，可安全升级（保留开关、工作区、审批、模型、环境、热池与原二进制路径）",
  missing_output_mode: "命令已为新模板，建议补齐 output_mode=jsonl",
  already_upgraded: "已是新版内置模板，无需升级",
  hand_edited: "检测到命令或续聊模板已被手工修改，已跳过",
  binary_mismatch: "命令与续聊模板二进制路径不一致或不匹配内置 CLI，已跳过",
  output_mode_conflict: "显式设置的 output_mode 与新模板冲突，已跳过",
  concurrent_modification: "写前检测到 workers.json 已被并发修改，已跳过（请重新预览）",
  new_templates_disabled: "当前已启用 AH_LEGACY_CLI_TEMPLATES=1 回退开关，已暂停模板升级",
  not_upgradable_builtin: "非可升级内置模板（仅支持 claude / codex），已跳过",
  worker_not_found: "未在 workers.json 中找到该 Worker",
};

const UPGRADE_REASON_EN = {
  legacy_template_matched: "Matches legacy built-in template; safe to upgrade (preserves enabled, workspace, approval, model, env, warm pool, and binary path)",
  missing_output_mode: "Command already uses the new template; output_mode=jsonl can be added",
  already_upgraded: "Already on the new built-in template",
  hand_edited: "Manual edit detected in command or resume_command; skipped",
  binary_mismatch: "Binary path mismatch or unrecognized CLI binary; skipped",
  output_mode_conflict: "Explicit output_mode conflicts with the new template; skipped",
  concurrent_modification: "workers.json changed concurrently before write; skipped (preview again)",
  new_templates_disabled: "AH_LEGACY_CLI_TEMPLATES=1 rollback switch is active; template upgrade disabled",
  not_upgradable_builtin: "Not an upgradable built-in template (only claude / codex); skipped",
  worker_not_found: "Worker not found in workers.json",
};

export function describeTemplateUpgradeReason(reason, { locale = "zh-CN" } = {}) {
  const map = String(locale || "").toLowerCase().startsWith("en") ? UPGRADE_REASON_EN : UPGRADE_REASON_ZH;
  return map[reason] || String(reason || "");
}

export function formatWorkerUpgradePlanLines(plan, { locale = "zh-CN" } = {}) {
  const en = String(locale || "").toLowerCase().startsWith("en");
  const lines = [];
  const statusLabel = {
    upgrade_available: en ? "UPGRADEABLE" : "可升级",
    upgraded: en ? "UPGRADED" : "已升级",
    already_upgraded: en ? "UP_TO_DATE" : "已最新",
    skipped: en ? "SKIPPED" : "已跳过",
  }[plan?.status] || String(plan?.status || "UNKNOWN");
  lines.push(`${String(plan?.key || "-")}  [${statusLabel}]  ${describeTemplateUpgradeReason(plan?.reason, { locale })}`);
  if (plan?.current && Array.isArray(plan?.changed_fields) && plan.changed_fields.length > 0 && plan.next) {
    lines.push(en ? `  Changed fields: ${plan.changed_fields.join(", ")}` : `  将更新字段: ${plan.changed_fields.join(", ")}`);
    for (const field of plan.changed_fields) {
      const before = plan.current[field] === null || plan.current[field] === undefined ? "(unset)" : String(plan.current[field]);
      const after = plan.next[field] === null || plan.next[field] === undefined ? "(unset)" : String(plan.next[field]);
      lines.push(`    ${field}: ${before}  ->  ${after}`);
    }
    if (plan.expected_fingerprint) {
      lines.push(en ? `  fingerprint: ${plan.expected_fingerprint}` : `  指纹: ${plan.expected_fingerprint}`);
    }
  }
  return lines;
}

export function runWorkerTemplateUpgrade({
  configDir,
  workerKey = "",
  dryRun = false,
  expectedFingerprint = "",
  env = process.env,
  platform = process.platform,
  fsImpl = fs,
} = {}) {
  const key = String(workerKey || "").trim();
  if (!key) {
    if (!dryRun) {
      throw new Error("请指定要升级的单个助手 key（例如: ah workers upgrade claude --dry-run）");
    }
    let workers = [];
    try {
      const parsed = JSON.parse(fsImpl.readFileSync(path.resolve(configDir, "workers.json"), "utf8"));
      workers = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.workers) ? parsed.workers : [];
    } catch {
      workers = [];
    }
    const plans = workers
      .filter((w) => w && w.key)
      .map((w) => planWorkerTemplateUpgrade(w, { env, platform }))
      .filter((p) => p.reason !== "not_upgradable_builtin");
    return { ok: true, dry_run: true, plans };
  }
  return applyWorkerTemplateUpgrade(configDir, key, { expectedFingerprint, dryRun, env, platform, fsImpl });
}
