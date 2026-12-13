#!/usr/bin/env node
// 只读 CLI 能力探针与运行基线采集脚本（零外部依赖，绝不发送任何 LLM 请求或修改 ~/.a2a-hub）。
// 用法：
//   node scripts/probe-clis.mjs [--json] [--runs-dir <path>] [--no-runs] [--clis droid,agy,amp,grok,t3,pi,claude,codex]

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { findCliSpec, resolveSpecBinary } from "../src/core/cli-catalog.mjs";

export const DEFAULT_PROBE_CLIS = ["droid", "agy", "amp", "grok", "t3", "pi", "claude", "codex"];

// 仅对已知只读子命令白名单允许补充探测，严禁对未知 CLI 盲试位置参数 `version` 或 `-v`（避免被当作 prompt 触发 LLM 调用）。
const VERSION_ARGS_ALLOWLIST = new Map();

export function runReadOnlyCli(binPath, args, { timeoutMs = 3000 } = {}) {
  const res = spawnSync(binPath, args, {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 512 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stdout = String(res.stdout || "");
  const stderr = String(res.stderr || "");
  // 部分 CLI（如 agy --help）退出码为 0 但把帮助文本写到 stderr，必须始终合并 stdout 与 stderr。
  const combined = [stdout, stderr].filter((part) => part.length > 0).join("\n").trim();
  const ok = !res.error && res.status === 0;
  return {
    ok,
    text: combined,
    stdout,
    stderr,
    code: res.status ?? null,
  };
}

function firstNonEmptyLine(text) {
  for (const line of String(text || "").split(/\r?\n/)) {
    const clean = line.trim();
    if (clean) return clean;
  }
  return "";
}

function detectVersion(key, binPath, runCliFn) {
  const extra = VERSION_ARGS_ALLOWLIST.get(key) || [];
  for (const args of [["--version"], ...extra]) {
    const res = runCliFn(binPath, args);
    const line = firstNonEmptyLine(res.text);
    if (res.ok && line) return line.slice(0, 120);
    if (!res.ok && line && /\d+\.\d+/.test(line) && !/unknown|invalid|error/i.test(line)) {
      return line.slice(0, 120);
    }
  }
  return "";
}

function collectHelpText(key, binPath, runCliFn) {
  const chunks = [];
  const mainHelp = runCliFn(binPath, ["--help"]);
  if (mainHelp.text) chunks.push(mainHelp.text);

  // 对子命令承载核心执行 flags 的 CLI 只读补查对应子命令 --help
  const subcommands =
    key === "t3"
      ? [["thread", "--help"], ["thread", "start", "--help"], ["thread", "send", "--help"]]
      : key === "codex"
        ? [["exec", "--help"], ["exec", "resume", "--help"]]
        : key === "droid"
          ? [["exec", "--help"]]
          : key === "amp"
            ? [["threads", "--help"]]
            : [];
  for (const sub of subcommands) {
    const subRes = runCliFn(binPath, sub);
    if (subRes.text) chunks.push(subRes.text);
  }
  return chunks.join("\n");
}

// 基于严格边界正则从 --help 文本中识别流式/结构化/隔离能力，避免 --json-schema / --worktree-dir / 普通 json 产生误报。
export function detectCapabilitiesFromHelp(helpText, spec = null) {
  const text = String(helpText || "");
  const hasExplicitStreamFlag =
    /\bstream-json\b|\bstreaming-json\b|\bstream-jsonrpc\b|--stream-json(?![-\w])/i.test(text);
  const hasModeJsonLine =
    /(?:^|\s)--mode(?:\s+<[^>]+>)?[^\n]*\bjson\b/im.test(text) ||
    /(?:^|\s)--format(?:\s+<[^>]+>)?[^\n]*\b(?:stream-json|jsonl|json)\b/im.test(text);
  const hasJsonlFlag =
    spec?.outputMode === "jsonl" && /(?:^|\s)--json(?:\s|,|$)/m.test(text);

  return {
    stream_json: Boolean(hasExplicitStreamFlag || hasModeJsonLine || hasJsonlFlag),
    input_format: /(?:^|\s)--(?:input-format|stream-json-input)(?:[\s=,<]|$)/im.test(text),
    json_schema: /(?:^|\s)--(?:json-schema|output-schema)(?:[\s=,<]|$)/im.test(text),
    worktree: /(?:^|\s)(?:-w,\s*)?--worktree(?:\s|\[|<|=|$)/im.test(text),
    resume_session: Boolean(
      spec?.resumeCommand ||
      /(?:^|\s)(?:-[a-z],\s*)?--(?:resume|conversation|session-id)(?:[\s=,<[]|$)|\bthreads?\s+(?:continue|send)\b/im.test(text)
    ),
  };
}

export function probeCliCapabilities(
  cliKeys = DEFAULT_PROBE_CLIS,
  { resolveBinaryFn = null, runCliFn = runReadOnlyCli } = {}
) {
  const results = [];
  for (const rawKey of cliKeys) {
    const key = String(rawKey || "").trim().toLowerCase();
    if (!key) continue;
    const spec = findCliSpec(key);
    const binPath = resolveBinaryFn
      ? resolveBinaryFn(spec || { key, bin: key })
      : spec
        ? resolveSpecBinary(spec)
        : resolveSpecBinary({ key, bin: key });

    if (!binPath) {
      results.push({
        key,
        name: spec?.name || key,
        installed: false,
        bin_path: null,
        version: "",
        output_mode: spec?.outputMode || "unknown",
        capabilities: {
          stream_json: false,
          input_format: false,
          json_schema: false,
          worktree: false,
          resume_session: Boolean(spec?.resumeCommand),
        },
      });
      continue;
    }

    const version = detectVersion(key, binPath, runCliFn);
    const helpText = collectHelpText(key, binPath, runCliFn);
    const capabilities = detectCapabilitiesFromHelp(helpText, spec);

    results.push({
      key,
      name: spec?.name || key,
      installed: true,
      bin_path: binPath,
      version,
      output_mode: spec?.outputMode || "unknown",
      capabilities,
    });
  }
  return results;
}

function percentileNearest(sorted, q) {
  if (!sorted.length) return null;
  if (sorted.length === 1) return sorted[0];
  const idx =
    q <= 0.5
      ? Math.floor((sorted.length - 1) * q)
      : Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1));
  return sorted[idx];
}

function safeStat(filePath) {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

export function summarizeRunsDir(runsDir) {
  const cleanDir = String(runsDir || "").trim();
  if (!cleanDir || !fs.existsSync(cleanDir)) {
    return {
      runs_dir: cleanDir,
      exists: false,
      timing_source: "filesystem_timestamps_approx",
      total_runs: 0,
      total_contexts: 0,
      stdout_present_count: 0,
      stdout_empty_count: 0,
      stdout_coverage_rate: 0,
      stdout_empty_among_present_rate: 0,
      stdout_empty_of_total_rate: 0,
      worker_distribution: {},
      context_fs_span_avg_ms: null,
      context_fs_span_p50_ms: null,
      context_fs_span_p95_ms: null,
      contexts: [],
    };
  }

  let entries = [];
  try {
    entries = fs.readdirSync(cleanDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    entries = [];
  }

  const contextMap = new Map();
  const workerCounts = new Map();
  let totalRuns = 0;
  let stdoutPresent = 0;
  let stdoutEmpty = 0;

  for (const ent of entries) {
    const runPath = path.join(cleanDir, ent.name);
    const inputPath = path.join(runPath, "input.json");
    const promptPath = path.join(runPath, "prompt.txt");
    const stdoutPath = path.join(runPath, "stdout.log");
    const stderrPath = path.join(runPath, "stderr.log");

    let input = null;
    try {
      if (fs.existsSync(inputPath)) {
        input = JSON.parse(fs.readFileSync(inputPath, "utf8"));
      }
    } catch {
      input = null;
    }

    const inputStat = safeStat(inputPath);
    const promptStat = safeStat(promptPath);
    const stdoutStat = safeStat(stdoutPath);
    const stderrStat = safeStat(stderrPath);
    const dirStat = safeStat(runPath);

    // 仅统计包含任务输入或运行日志的有效运行目录
    if (!input && !promptStat && !stdoutStat && !stderrStat) continue;

    totalRuns += 1;
    const contextId = String(input?.context_id || "unknown").trim() || "unknown";
    const agentId = String(input?.to_agent_id || "unknown").trim() || "unknown";
    workerCounts.set(agentId, (workerCounts.get(agentId) || 0) + 1);

    const hasStdout = Boolean(stdoutStat && stdoutStat.isFile());
    const isStdoutEmpty = hasStdout && stdoutStat.size === 0;
    if (hasStdout) stdoutPresent += 1;
    if (isStdoutEmpty) stdoutEmpty += 1;

    const times = [
      inputStat?.birthtimeMs,
      inputStat?.mtimeMs,
      promptStat?.birthtimeMs,
      promptStat?.mtimeMs,
      stdoutStat?.mtimeMs,
      stderrStat?.mtimeMs,
      dirStat?.birthtimeMs,
      dirStat?.mtimeMs,
    ].filter((n) => typeof n === "number" && Number.isFinite(n) && n > 0);
    const minTs = times.length ? Math.min(...times) : null;
    const maxTs = times.length ? Math.max(...times) : null;

    let ctx = contextMap.get(contextId);
    if (!ctx) {
      ctx = {
        context_id: contextId,
        task_count: 0,
        stdout_present_count: 0,
        stdout_empty_count: 0,
        start_ms: minTs,
        end_ms: maxTs,
        workers: {},
      };
      contextMap.set(contextId, ctx);
    }
    ctx.task_count += 1;
    if (hasStdout) ctx.stdout_present_count += 1;
    if (isStdoutEmpty) ctx.stdout_empty_count += 1;
    ctx.workers[agentId] = (ctx.workers[agentId] || 0) + 1;
    if (minTs !== null && (ctx.start_ms === null || minTs < ctx.start_ms)) ctx.start_ms = minTs;
    if (maxTs !== null && (ctx.end_ms === null || maxTs > ctx.end_ms)) ctx.end_ms = maxTs;
  }

  const contexts = [];
  const spans = [];
  for (const ctx of contextMap.values()) {
    const fsSpanMs =
      ctx.start_ms !== null && ctx.end_ms !== null ? Math.max(0, Math.round(ctx.end_ms - ctx.start_ms)) : null;
    if (fsSpanMs !== null) spans.push(fsSpanMs);
    contexts.push({
      context_id: ctx.context_id,
      task_count: ctx.task_count,
      fs_span_ms: fsSpanMs,
      stdout_present_count: ctx.stdout_present_count,
      stdout_empty_count: ctx.stdout_empty_count,
      workers: ctx.workers,
    });
  }
  contexts.sort((a, b) => (b.task_count - a.task_count) || String(a.context_id).localeCompare(String(b.context_id)));
  spans.sort((a, b) => a - b);

  const workerDistribution = {};
  for (const [agentId, count] of [...workerCounts.entries()].sort((a, b) => b[1] - a[1])) {
    workerDistribution[agentId] = {
      count,
      share: totalRuns > 0 ? Number((count / totalRuns).toFixed(4)) : 0,
    };
  }

  const avgSpan =
    spans.length > 0 ? Math.round(spans.reduce((sum, d) => sum + d, 0) / spans.length) : null;

  return {
    runs_dir: cleanDir,
    exists: true,
    timing_source: "filesystem_timestamps_approx",
    total_runs: totalRuns,
    total_contexts: contexts.length,
    stdout_present_count: stdoutPresent,
    stdout_empty_count: stdoutEmpty,
    stdout_coverage_rate: totalRuns > 0 ? Number((stdoutPresent / totalRuns).toFixed(4)) : 0,
    stdout_empty_among_present_rate: stdoutPresent > 0 ? Number((stdoutEmpty / stdoutPresent).toFixed(4)) : 0,
    stdout_empty_of_total_rate: totalRuns > 0 ? Number((stdoutEmpty / totalRuns).toFixed(4)) : 0,
    worker_distribution: workerDistribution,
    context_fs_span_avg_ms: avgSpan,
    context_fs_span_p50_ms: percentileNearest(spans, 0.5),
    context_fs_span_p95_ms: percentileNearest(spans, 0.95),
    contexts: contexts.slice(0, 50),
  };
}

function parseArgs(argv) {
  const out = {
    json: false,
    noRuns: false,
    runsDir: path.join(os.homedir(), ".a2a-hub", "runs"),
    clis: DEFAULT_PROBE_CLIS,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") {
      out.json = true;
    } else if (a === "--no-runs") {
      out.noRuns = true;
    } else if (a === "--runs-dir" && i + 1 < argv.length) {
      out.runsDir = path.resolve(argv[++i]);
    } else if (a === "--clis" && i + 1 < argv.length) {
      out.clis = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    }
  }
  return out;
}

function printHumanReport(report) {
  console.log("=== a2a-hub CLI 只读能力探测报告 ===");
  for (const c of report.clis) {
    const caps = Object.entries(c.capabilities)
      .filter(([, v]) => v)
      .map(([k]) => k)
      .join(", ");
    if (c.installed) {
      console.log(`✓ ${c.key.padEnd(7)} | ${c.version || "(unknown version)"} | ${c.bin_path}`);
      console.log(`          mode=${c.output_mode} | caps=[${caps || "none"}]`);
    } else {
      console.log(`- ${c.key.padEnd(7)} | 未安装`);
    }
  }
  if (report.runs_baseline) {
    const b = report.runs_baseline;
    console.log("\n=== 目标级运行基线统计 (只读) ===");
    console.log(`runs_dir: ${b.runs_dir} (exists=${b.exists})`);
    console.log(
      `total_contexts=${b.total_contexts} | total_runs=${b.total_runs} | stdout_coverage=${(b.stdout_coverage_rate * 100).toFixed(1)}% | stdout_empty_among_present=${(b.stdout_empty_among_present_rate * 100).toFixed(1)}% | stdout_empty_of_total=${(b.stdout_empty_of_total_rate * 100).toFixed(1)}%`
    );
    console.log(
      `context_fs_span_ms (approx fs timestamps): avg=${b.context_fs_span_avg_ms ?? "-"} p50=${b.context_fs_span_p50_ms ?? "-"} p95=${b.context_fs_span_p95_ms ?? "-"}`
    );
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isMainModule()) {
  const opts = parseArgs(process.argv.slice(2));
  const report = {
    generated_at: new Date().toISOString(),
    read_only: true,
    clis: probeCliCapabilities(opts.clis),
    runs_baseline: opts.noRuns ? null : summarizeRunsDir(opts.runsDir),
  };
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printHumanReport(report);
  }
}
