// 本机 CLI Agent 清单（26 种主流编码/终端 CLI）与自动发现/模型探测。
// 从 config.mjs 独立抽离，方便增改单个 CLI 参数而不污染核心配置读写逻辑。

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findWinSibling, getWinSpawnExts, isWinSpawnableExt, resolveNodeCmdShim, splitCommandLine } from "./proc.mjs";
import { isValidModelInput, normalizeThinkingLevel, normalizeThinkingLevelsList } from "./thinking.mjs";

function readJsonIfExists(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

export const KNOWN_CLIS = [
  {
    key: "claude",
    bin: "claude",
    name: "Claude Code",
    platform: "claude-code",
    summary: "本机 Anthropic Claude Code 编程与仓库操作 CLI",
    skills: ["coding", "refactor", "debug", "review", "git"],
    tools: ["bash", "files", "git", "web"],
    modelFlag: "--model",
    command: "{bin} -p --output-format json --dangerously-skip-permissions {model_args} {thinking_args} {prompt}",
    resumeCommand: "{bin} --resume {session} -p --output-format json --dangerously-skip-permissions {model_args} {thinking_args} {prompt}",
    timeoutSec: 900,
    approvalPolicy: "never",
    // 有意对齐 Claude Code 官方稳定别名体系（自动指向最新代模型），避免硬编码旧版本号失效。
    defaultModels: ["sonnet", "opus", "haiku"],
    thinking: {
      mode: "flag",
      flag: "--effort",
      levels: ["low", "medium", "high", "max"],
      map: { off: "low", low: "low", medium: "medium", high: "high", max: "max" },
    },
  },
  {
    key: "codex",
    bin: "codex",
    name: "Codex CLI",
    platform: "codex",
    summary: "本机 OpenAI Codex 非交互代码执行与测试 CLI",
    skills: ["coding", "test", "debug", "review"],
    tools: ["bash", "files", "git"],
    modelFlag: "-m",
    command: "{bin} exec --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {prompt}",
    resumeCommand: "{bin} exec resume --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {session} {prompt}",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: ["gpt-5.3-codex", "o3"],
    thinking: {
      mode: "template",
      template: "-c model_reasoning_effort={level}",
      levels: ["low", "medium", "high", "max"],
      map: { off: "low", low: "low", medium: "medium", high: "high", max: "xhigh" },
    },
  },
  {
    key: "opencode",
    bin: "opencode",
    name: "OpenCode",
    platform: "opencode",
    summary: "本机多模型 OpenCode 编程与任务执行 CLI",
    skills: ["coding", "refactor", "analysis"],
    tools: ["bash", "files", "git"],
    modelFlag: "-m",
    command: "{bin} run --format json {model_args} {thinking_args} {prompt}",
    resumeCommand: "{bin} run -s {session} --format json {model_args} {thinking_args} {prompt}",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    modelsCommand: ["models"],
    thinking: {
      mode: "flag",
      flag: "--variant",
      levels: ["low", "medium", "high", "max"],
      map: { off: "low", low: "low", medium: "medium", high: "high", max: "max" },
    },
  },
  {
    key: "gemini",
    bin: "gemini",
    name: "Gemini CLI",
    platform: "gemini-cli",
    summary: "本机 Google Gemini 终端代理与搜索 CLI",
    skills: ["coding", "research", "analysis"],
    tools: ["bash", "files", "web"],
    modelFlag: "-m",
    command: "{bin} -p {prompt} {model_args} --yolo",
    resumeCommand: "",
    timeoutSec: 600,
    approvalPolicy: "never",
    defaultModels: ["gemini-2.5-pro", "gemini-2.5-flash"],
    thinking: { mode: "none", levels: [] },
  },
  {
    key: "aider",
    bin: "aider",
    name: "Aider",
    platform: "aider",
    summary: "本机 Aider AI Git 结对编程工具",
    skills: ["coding", "git", "patch"],
    tools: ["files", "git"],
    modelFlag: "--model",
    command: "{bin} --yes --no-auto-commits {model_args} {thinking_args} --message {prompt}",
    resumeCommand: "",
    timeoutSec: 600,
    approvalPolicy: "never",
    defaultModels: [],
    thinking: {
      mode: "flag",
      flag: "--reasoning-effort",
      levels: ["low", "medium", "high"],
      map: { off: "low", low: "low", medium: "medium", high: "high", max: "high" },
    },
  },
  {
    key: "goose",
    bin: "goose",
    name: "Goose",
    platform: "goose",
    summary: "本机 Goose 开源自动化工程助手 CLI",
    skills: ["coding", "automation"],
    tools: ["bash", "files"],
    modelFlag: "",
    command: "{bin} run --text {prompt}",
    resumeCommand: "",
    timeoutSec: 600,
    approvalPolicy: "never",
    defaultModels: [],
    thinking: { mode: "none", levels: [] },
  },
  {
    key: "amp",
    bin: "amp",
    name: "Amp CLI",
    platform: "amp",
    summary: "本机 Sourcegraph Amp 自主编程与多步工程 CLI",
    skills: ["coding", "refactor", "debug", "review", "git"],
    tools: ["bash", "files", "git", "web"],
    modelFlag: "--model",
    command: "{bin} --dangerously-allow-all --stream-json {model_args} {thinking_args} -x {prompt}",
    resumeCommand: "{bin} threads continue {session} --dangerously-allow-all --stream-json {thinking_args} -x {prompt}",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    thinking: {
      mode: "flag",
      flag: "--effort",
      levels: ["low", "medium", "high", "max"],
      map: { off: "low", low: "low", medium: "medium", high: "high", max: "max" },
    },
  },
  {
    key: "droid",
    bin: "droid",
    name: "Factory Droid",
    platform: "droid",
    summary: "本机 Factory Droid 工程代理与多步代码执行 CLI",
    skills: ["coding", "refactor", "test", "debug", "git"],
    tools: ["bash", "files", "git", "web"],
    modelFlag: "-m",
    command: "{bin} exec --output-format json --auto high {model_args} {thinking_args} {prompt}",
    resumeCommand: "{bin} exec --output-format json --auto high -s {session} {model_args} {thinking_args} {prompt}",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    thinking: {
      mode: "flag",
      flag: "--reasoning-effort",
      levels: ["off", "low", "medium", "high"],
      map: { off: "off", low: "low", medium: "medium", high: "high", max: "high" },
    },
  },
  {
    key: "agy",
    bin: "agy",
    name: "Antigravity CLI",
    platform: "antigravity",
    summary: "本机 Google Antigravity 终端工程与多模态代理 CLI",
    skills: ["coding", "research", "debug", "review", "git"],
    tools: ["bash", "files", "git", "web"],
    modelFlag: "--model",
    // agy 的 -p/--prompt 为带值参数，须紧邻 {prompt} 放在其他 flag 之后
    command: "{bin} --output-format json --dangerously-skip-permissions {model_args} {thinking_args} -p {prompt}",
    resumeCommand: "{bin} --conversation {session} --output-format json --dangerously-skip-permissions {model_args} {thinking_args} -p {prompt}",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    modelsCommand: ["models"],
    thinking: {
      mode: "flag",
      flag: "--effort",
      levels: ["low", "medium", "high", "max"],
      map: { off: "low", low: "low", medium: "medium", high: "high", max: "max" },
    },
  },
  {
    key: "grok",
    bin: "grok",
    name: "Grok CLI",
    platform: "grok",
    summary: "本机 xAI Grok Build 编程与实时搜索 CLI",
    skills: ["coding", "research", "debug", "web"],
    tools: ["bash", "files", "git", "web"],
    modelFlag: "-m",
    command: "{bin} --output-format json --always-approve {model_args} {thinking_args} -p {prompt}",
    resumeCommand: "{bin} --output-format json --always-approve -r {session} {model_args} {thinking_args} -p {prompt}",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    modelsCommand: ["models"],
    thinking: {
      mode: "flag",
      flag: "--reasoning-effort",
      levels: ["low", "medium", "high", "max"],
      map: { off: "low", low: "low", medium: "medium", high: "high", max: "max" },
    },
  },
  {
    key: "cursor",
    bin: "cursor-agent",
    name: "Cursor Agent",
    platform: "cursor",
    summary: "本机 Cursor Agent CLI 代码编辑与终端执行代理",
    skills: ["coding", "refactor", "debug", "review"],
    tools: ["bash", "files", "git"],
    modelFlag: "--model",
    command: "{bin} -p --output-format json --force {model_args} {prompt}",
    resumeCommand: "{bin} -p --output-format json --force --resume {session} {model_args} {prompt}",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    modelsCommand: ["models"],
    thinking: { mode: "none", levels: [] },
  },
  {
    key: "codebuddy",
    bin: "codebuddy",
    bins: ["codebuddy", "cbc"],
    name: "CodeBuddy Code",
    platform: "codebuddy",
    summary: "本机腾讯 CodeBuddy Code 编程与多模型开发 CLI",
    skills: ["coding", "refactor", "debug", "review"],
    tools: ["bash", "files", "git"],
    modelFlag: "--model",
    command: "{bin} -p --output-format json -y {model_args} {prompt}",
    resumeCommand: "{bin} -p --output-format json -y -r {session} {model_args} {prompt}",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    thinking: { mode: "none", levels: [] },
  },
  {
    key: "copilot",
    bin: "copilot",
    name: "GitHub Copilot CLI",
    platform: "copilot",
    summary: "本机 GitHub Copilot 终端编程与仓库助手 CLI",
    skills: ["coding", "review", "debug", "git"],
    tools: ["bash", "files", "git"],
    modelFlag: "--model",
    command: "{bin} -p {prompt} --allow-all --silent {model_args} {thinking_args}",
    resumeCommand: "",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    thinking: {
      mode: "flag",
      flag: "--effort",
      levels: ["low", "medium", "high", "max"],
      map: { off: "low", low: "low", medium: "medium", high: "high", max: "max" },
    },
  },
  {
    key: "qwen",
    bin: "qwen",
    name: "Qwen Code",
    platform: "qwen-code",
    summary: "本机阿里通义千问 Qwen Code 终端编程代理 CLI",
    skills: ["coding", "refactor", "debug", "analysis"],
    tools: ["bash", "files", "git"],
    modelFlag: "-m",
    command: "{bin} -p {prompt} --yolo --output-format json {model_args}",
    resumeCommand: "{bin} --resume {session} -p {prompt} --yolo --output-format json {model_args}",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    thinking: { mode: "none", levels: [] },
  },
  {
    key: "kimi",
    bin: "kimi",
    name: "Kimi Code CLI",
    platform: "kimi",
    summary: "本机月之暗面 Kimi Code 终端代理 CLI",
    skills: ["coding", "analysis", "refactor"],
    tools: ["bash", "files", "git"],
    modelFlag: "-m",
    // kimi -p 与 --yolo/-y 互斥，非交互模式无需也不得附带 --yolo
    command: "{bin} -p {prompt} --output-format stream-json {model_args}",
    resumeCommand: "{bin} -S {session} -p {prompt} --output-format stream-json {model_args}",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    thinking: { mode: "none", levels: [] },
  },
  {
    key: "kiro",
    bin: "kiro-cli",
    name: "AWS Kiro CLI",
    platform: "kiro",
    summary: "本机 AWS Kiro 规范驱动开发与云资源自动化 CLI",
    skills: ["coding", "cloud", "devops", "spec"],
    tools: ["bash", "files", "git"],
    modelFlag: "--model",
    command: "{bin} chat --no-interactive --trust-all-tools {model_args} {prompt}",
    resumeCommand: "",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    thinking: { mode: "none", levels: [] },
  },
  {
    key: "cline",
    bin: "cline",
    name: "Cline CLI",
    platform: "cline",
    summary: "本机 Cline 自主编程与多模型任务执行 CLI",
    skills: ["coding", "refactor", "debug", "automation"],
    tools: ["bash", "files", "git"],
    modelFlag: "-m",
    command: "{bin} -y --json {model_args} {prompt}",
    resumeCommand: "",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    thinking: { mode: "none", levels: [] },
  },
  {
    key: "kilo",
    bin: "kilo",
    bins: ["kilo", "kilocode"],
    name: "Kilo Code CLI",
    platform: "kilo",
    summary: "本机 Kilo Code 开源多模型自主开发 CLI",
    skills: ["coding", "refactor", "debug"],
    tools: ["bash", "files", "git"],
    modelFlag: "-m",
    command: "{bin} run --auto --format json {model_args} {prompt}",
    resumeCommand: "",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    thinking: { mode: "none", levels: [] },
  },
  {
    key: "auggie",
    bin: "auggie",
    name: "Augment Auggie",
    platform: "auggie",
    summary: "本机 Augment Code 上下文引擎与代码库分析 CLI",
    skills: ["coding", "review", "research", "refactor"],
    tools: ["bash", "files", "git"],
    modelFlag: "--model",
    command: "{bin} --print {model_args} {prompt}",
    resumeCommand: "{bin} --print --resume {session} {model_args} {prompt}",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    thinking: { mode: "none", levels: [] },
  },
  {
    key: "vibe",
    bin: "vibe",
    name: "Mistral Vibe",
    platform: "vibe",
    summary: "本机 Mistral Vibe Devstral 轻量终端编程 CLI",
    skills: ["coding", "refactor", "debug"],
    tools: ["bash", "files", "git"],
    modelFlag: "",
    command: "{bin} -p {prompt} --auto-approve --output json",
    resumeCommand: "{bin} --resume {session} -p {prompt} --auto-approve --output json",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    thinking: { mode: "none", levels: [] },
  },
  {
    key: "crush",
    bin: "crush",
    name: "Charm Crush",
    platform: "crush",
    summary: "本机 Charmbracelet Crush 终端多模型编程 CLI",
    skills: ["coding", "debug", "analysis"],
    tools: ["bash", "files", "git"],
    modelFlag: "",
    // crush run 默认无交互且不接受 --yolo/--model 参数
    command: "{bin} run {prompt}",
    resumeCommand: "",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    thinking: { mode: "none", levels: [] },
  },
  {
    key: "pi",
    bin: "pi",
    name: "Pi Coding Agent",
    platform: "pi",
    summary: "本机 Pi 极简可扩展终端编程 Agent CLI",
    skills: ["coding", "automation", "refactor"],
    tools: ["bash", "files", "git"],
    modelFlag: "--model",
    command: "{bin} -p --mode json {model_args} {thinking_args} {prompt}",
    resumeCommand: "",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    modelsCommand: ["--list-models"],
    thinking: {
      mode: "flag",
      flag: "--thinking",
      levels: ["off", "low", "medium", "high", "max"],
      map: { off: "off", low: "low", medium: "medium", high: "high", max: "max" },
    },
  },
  {
    key: "devin",
    bin: "devin",
    name: "Devin CLI",
    platform: "devin",
    summary: "本机 Cognition Devin 自主软件工程代理 CLI",
    skills: ["coding", "debug", "test", "git"],
    tools: ["bash", "files", "git", "web"],
    modelFlag: "--model",
    // devin -p 在未信任工作区需 --respect-workspace-trust false 才能无交互运行
    command: "{bin} --permission-mode dangerous --respect-workspace-trust false {model_args} -p {prompt}",
    resumeCommand: "",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    thinking: { mode: "none", levels: [] },
  },
  {
    key: "openhands",
    bin: "openhands",
    name: "OpenHands CLI",
    platform: "openhands",
    summary: "本机 OpenHands 开源端到端软件工程代理 CLI",
    skills: ["coding", "automation", "debug", "test"],
    tools: ["bash", "files", "git"],
    modelFlag: "",
    command: "{bin} --headless --json -t {prompt}",
    resumeCommand: "",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    thinking: { mode: "none", levels: [] },
  },
  {
    key: "iflow",
    bin: "iflow",
    name: "iFlow CLI",
    platform: "iflow",
    summary: "本机阿里心流 iFlow 终端工程与自动化代理 CLI",
    skills: ["coding", "automation", "analysis"],
    tools: ["bash", "files", "git"],
    modelFlag: "-m",
    command: "{bin} -p {prompt} --yolo {model_args}",
    resumeCommand: "",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    thinking: { mode: "none", levels: [] },
  },
  {
    key: "qoder",
    bin: "qodercli",
    bins: ["qodercli", "qoder"],
    name: "Qoder CLI",
    platform: "qoder",
    summary: "本机阿里 Qoder 终端自主编程与仓库审查 CLI",
    skills: ["coding", "review", "refactor", "git"],
    tools: ["bash", "files", "git"],
    modelFlag: "",
    command: "{bin} -p {prompt} --output-format json --yolo",
    resumeCommand: "",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    thinking: { mode: "none", levels: [] },
  },
];

export function findCliSpec(platformOrKey) {
  const needle = String(platformOrKey || "").trim().toLowerCase();
  if (!needle) return null;
  return (
    KNOWN_CLIS.find((s) => s.key.toLowerCase() === needle) ||
    KNOWN_CLIS.find((s) => s.platform.toLowerCase() === needle) ||
    KNOWN_CLIS.find(
      (s) =>
        s.bin.toLowerCase() === needle ||
        (Array.isArray(s.bins) && s.bins.some((b) => b.toLowerCase() === needle))
    ) ||
    null
  );
}

function getEnvPathValue(env = process.env, isWin = false) {
  if (!env || typeof env !== "object") return "";
  if (!isWin) return String(env.PATH || "");
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH");
  return key ? String(env[key] || "") : "";
}

function expandHomePath(rawPath, homeDir = os.homedir(), isWin = false) {
  const s = String(rawPath || "").trim();
  if (!s) return "";
  if (s === "~") return homeDir;
  if (s.startsWith("~/") || (isWin && s.startsWith("~\\"))) {
    const pApi = isWin ? path.win32 : path.posix;
    return pApi.join(homeDir, s.slice(2));
  }
  return s;
}

const POSIX_ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

function isExecutableFile(filePath, { platform = process.platform, fsImpl = fs, env = process.env } = {}) {
  try {
    // statSync 会解引用软链，自动排除指向已删除目标的坏链与目录
    const st = fsImpl.statSync(filePath);
    if (!st?.isFile?.()) return false;
    if (platform === "win32") {
      return isWinSpawnableExt(filePath, env);
    }
    fsImpl.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function whichBinary(
  name,
  { env = process.env, homeDir = os.homedir(), platform = process.platform, fsImpl = fs } = {}
) {
  const target = String(name || "").trim();
  if (!target) return null;

  const isWin = platform === "win32";
  const pApi = isWin ? path.win32 : path.posix;
  const pathExts = isWin ? getWinSpawnExts(env) : [""];

  // Windows 下严禁命中无扩展名或非白名单脚本（.sh/.ps1/.vbs/.js）；
  // 对含点但非可执行后缀的名字（如 python3.11）仍继续尝试追加 .exe/.cmd。
  const probe = (basePath) => {
    const candidates = isWin
      ? (isWinSpawnableExt(basePath, env) ? [basePath] : pathExts.map((ext) => `${basePath}${ext}`))
      : [basePath];
    for (const c of candidates) {
      if (isExecutableFile(c, { platform, fsImpl, env })) return c;
    }
    return null;
  };

  if (target.includes("/") || (isWin && target.includes("\\"))) {
    return probe(target);
  }

  const rawPath = getEnvPathValue(env, isWin);
  const pathDelim = isWin ? ";" : ":";
  const pathDirs = rawPath.split(pathDelim).map((d) => d.trim()).filter(Boolean);
  const searchDirs = [...pathDirs];
  if (!isWin) {
    searchDirs.push(
      pApi.join(homeDir, ".local", "bin"),
      pApi.join(homeDir, ".pi", "agent", "bin"),
      pApi.join(homeDir, ".amp", "bin"),
      pApi.join(homeDir, ".grok", "bin"),
      pApi.join(homeDir, ".bun", "bin"),
      pApi.join(homeDir, ".cargo", "bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin"
    );
  } else {
    searchDirs.push(
      pApi.join(homeDir, "AppData", "Roaming", "npm"),
      pApi.join(homeDir, ".pi", "agent", "bin"),
      pApi.join(homeDir, ".local", "bin"),
      pApi.join(homeDir, ".cargo", "bin"),
      pApi.join(homeDir, "AppData", "Local", "Programs")
    );
  }

  const seen = new Set();
  for (const dir of searchDirs) {
    const key = isWin ? dir.toLowerCase() : dir;
    if (!dir || seen.has(key)) continue;
    seen.add(key);
    const hit = probe(pApi.join(dir, target));
    if (hit) return hit;
  }
  return null;
}

export function resolveSpecBinary(spec, whichFn = whichBinary) {
  const candidates = Array.isArray(spec?.bins) && spec.bins.length ? spec.bins : [spec?.bin];
  for (const bin of candidates) {
    if (!bin) continue;
    const hit = whichFn(bin);
    if (hit) return hit;
  }
  return null;
}

// 统一跨平台 Worker 命令可执行性校验（供 ah doctor、DeviceDaemon 与 workers scan 自愈共用）。
// blocking 语义：
// - win32：无 shell 包装，可执行文件缺失、无扩展名脚本或入口 JS 缺失均会直接 spawn 失败，因此 blocking=true；
// - POSIX：走 shell:true，支持环境变量前缀、shell 内建/函数与相对 cwd，仅 missing_command 为 blocking，
//   not_found / script_not_found 仅用于 doctor WARN 提示，绝不误拦手写命令或触发 scan 覆盖。
export function validateWorkerCommand(
  worker,
  { env = process.env, homeDir = os.homedir(), platform = process.platform, fsImpl = fs, whichFn = null } = {}
) {
  const rawParts = splitCommandLine(worker?.command || "");
  const isWin = platform === "win32";
  const pApi = isWin ? path.win32 : path.posix;

  let headIdx = 0;
  if (!isWin) {
    while (headIdx < rawParts.length && POSIX_ENV_ASSIGN_RE.test(String(rawParts[headIdx] || ""))) {
      headIdx += 1;
    }
  }
  const parts = rawParts.slice(headIdx);
  const rawHead = String(parts[0] || "").trim();
  const effectiveCwd = expandHomePath(worker?.cwd, homeDir, isWin) || homeDir;
  const effectiveWhich =
    typeof whichFn === "function"
      ? (name) => whichFn(name, { env, homeDir, platform, fsImpl })
      : (name) => whichBinary(name, { env, homeDir, platform, fsImpl });

  if (!rawHead) {
    return {
      ok: false,
      blocking: true,
      code: "missing_command",
      bin: "",
      reason: "未配置可执行 command",
      suggestedBin: "",
    };
  }

  if (rawHead === "{bin}") {
    const spec = findCliSpec(worker?.platform || worker?.key);
    const resolved = spec ? resolveSpecBinary(spec, effectiveWhich) : null;
    if (resolved) return { ok: true, blocking: false, resolved };
    const expected = spec?.bin || "{bin}";
    return {
      ok: false,
      blocking: isWin,
      code: "not_found",
      bin: expected,
      reason: `找不到可执行文件: ${expected}`,
      suggestedBin: "",
    };
  }

  const expandedHead = expandHomePath(rawHead, homeDir, isWin);
  const hasDirSep = expandedHead.includes("/") || (isWin && expandedHead.includes("\\"));
  const cmdHead =
    hasDirSep && !pApi.isAbsolute(expandedHead)
      ? pApi.resolve(effectiveCwd, expandedHead)
      : expandedHead;

  // Windows 显式路径指向无扩展名或非白名单扩展名文件（如 Pi/npm 的 #!/bin/sh 脚本）时，
  // 直接判定不可执行并提示同目录可用入口，绝不能放行到真正派单才裸报 ENOENT。
  if (isWin && hasDirSep && !isWinSpawnableExt(cmdHead, env)) {
    let existsAsFile = false;
    try {
      existsAsFile = Boolean(fsImpl.statSync(cmdHead)?.isFile?.());
    } catch {
      existsAsFile = false;
    }
    const suggestedBin = findWinSibling(cmdHead, { env, fsImpl });
    const hint = suggestedBin ? `，同目录存在可用入口 ${suggestedBin}` : "";
    return {
      ok: false,
      blocking: true,
      code: "win32_non_executable_extension",
      bin: cmdHead,
      suggestedBin,
      reason: existsAsFile
        ? `目标文件存在但不是 Windows 可执行形式（${cmdHead}）${hint}；请运行 ah workers scan 修复`
        : `目标路径缺少 Windows 可执行扩展名（${cmdHead}）${hint}；请运行 ah workers scan 修复`,
    };
  }

  const resolved = effectiveWhich(cmdHead);
  if (!resolved) {
    return {
      ok: false,
      blocking: isWin,
      code: "not_found",
      bin: rawHead,
      reason: `找不到可执行文件或无执行权限: ${rawHead}`,
      suggestedBin: "",
    };
  }

  // 若命令显式以 node <entry.js> 启动，按 worker.cwd 与 ~ 展开后校验入口脚本是否存在。
  const baseName = pApi.basename(resolved).toLowerCase();
  if ((baseName === "node" || baseName === "node.exe") && parts.length >= 2) {
    const rawScriptArg = String(parts[1] || "").trim();
    if (rawScriptArg && !rawScriptArg.startsWith("-") && /\.(?:[cm]?js)$/i.test(rawScriptArg)) {
      const expandedScript = expandHomePath(rawScriptArg, homeDir, isWin);
      const resolvedScript = pApi.isAbsolute(expandedScript)
        ? expandedScript
        : pApi.resolve(effectiveCwd, expandedScript);
      let scriptOk = false;
      try {
        scriptOk = Boolean(fsImpl.statSync(resolvedScript)?.isFile?.());
      } catch {
        scriptOk = false;
      }
      if (!scriptOk) {
        return {
          ok: false,
          blocking: isWin,
          code: "script_not_found",
          bin: rawScriptArg,
          reason: `Node 启动脚本不存在: ${rawScriptArg}`,
          suggestedBin: "",
        };
      }
    }
  }

  return { ok: true, blocking: false, resolved };
}

const JSON_MODEL_PATHS = {
  claude: [".claude", "settings.json"],
  opencode: [".config", "opencode", "opencode.json"],
  gemini: [".gemini", "settings.json"],
  qwen: [".qwen", "settings.json"],
  codebuddy: [".codebuddy", "settings.json"],
  agy: [".agy", "settings.json"],
  iflow: [".iflow", "settings.json"],
  copilot: [".copilot", "config.json"],
};

const TOML_MODEL_SPECS = {
  codex: { parts: [".codex", "config.toml"], key: "model" },
  grok: { parts: [".grok", "config.toml"], key: "model" },
  kimi: { parts: [".kimi", "config.toml"], key: "default_model" },
};

function parseAiderConfModel(confPath) {
  if (!fs.existsSync(confPath)) return "";
  const raw = fs.readFileSync(confPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const m = /^model\s*:\s*(.+)$/.exec(trimmed);
    if (!m) continue;
    let val = m[1].trim();
    if ((val.startsWith('"') && val.includes('"', 1)) || (val.startsWith("'") && val.includes("'", 1))) {
      const q = val[0];
      const end = val.indexOf(q, 1);
      val = val.slice(1, end);
    } else {
      const hashIdx = val.indexOf(" #");
      if (hashIdx >= 0) val = val.slice(0, hashIdx);
      else if (val.startsWith("#")) val = "";
    }
    const clean = val.trim();
    if (!clean || ["null", "~", "true", "false"].includes(clean.toLowerCase())) return "";
    return clean;
  }
  return "";
}

function sanitizeDetectedModel(raw) {
  const trimmed = String(raw ?? "").trim();
  return trimmed && isValidModelInput(trimmed) ? trimmed : "";
}

function readDroidSettings(homeDir = os.homedir()) {
  return readJsonIfExists(path.join(homeDir, ".factory", "settings.json"), null);
}

export function detectDefaultModel(key, homeDir = os.homedir()) {
  const safe = sanitizeDetectedModel;
  try {
    // 仅读取纯字符串模型字段，避免接触任何自定义 API 配置或密钥
    if (JSON_MODEL_PATHS[key]) {
      const s = readJsonIfExists(path.join(homeDir, ...JSON_MODEL_PATHS[key]), null);
      if (typeof s?.model === "string") return safe(s.model);
    } else if (TOML_MODEL_SPECS[key]) {
      const { parts, key: tomlKey } = TOML_MODEL_SPECS[key];
      const tomlPath = path.join(homeDir, ...parts);
      if (fs.existsSync(tomlPath)) {
        const re = new RegExp(`^\\s*${tomlKey}\\s*=\\s*["']([^"']+)["']`, "m");
        const m = re.exec(fs.readFileSync(tomlPath, "utf8"));
        if (m) return safe(m[1]);
      }
    } else if (key === "droid") {
      const f = readDroidSettings(homeDir);
      // 新版 Droid 将默认模型写入 sessionDefaultSettings.model，旧版则位于顶层 model / defaultModel
      for (const cand of [f?.model, f?.defaultModel, f?.sessionDefaultSettings?.model]) {
        if (typeof cand === "string" && safe(cand)) return safe(cand);
      }
    } else if (key === "pi") {
      const p = readJsonIfExists(path.join(homeDir, ".pi", "agent", "settings.json"), null);
      if (typeof p?.defaultModel === "string" && safe(p.defaultModel)) return safe(p.defaultModel);
      if (typeof p?.model === "string") return safe(p.model);
    } else if (key === "aider") {
      return safe(parseAiderConfModel(path.join(homeDir, ".aider.conf.yml")));
    } else if (key === "cursor") {
      const c = readJsonIfExists(path.join(homeDir, ".cursor", "cli-config.json"), null);
      const mid = typeof c?.model === "string" ? c.model : c?.model?.modelId;
      if (typeof mid === "string") {
        const trimmed = safe(mid);
        if (trimmed && trimmed !== "default" && trimmed !== "auto") return trimmed;
      }
    }
  } catch {}
  return "";
}

// 从本地 CLI 配置文件收集用户收藏或自定义的非密钥模型候选 ID。
export function detectConfiguredModels(key, homeDir = os.homedir()) {
  if (key !== "droid") return [];
  const f = readDroidSettings(homeDir);
  if (!f || typeof f !== "object") return [];
  const out = [];
  const seen = new Set();
  const push = (raw) => {
    const clean = sanitizeDetectedModel(raw);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  };
  push(f?.sessionDefaultSettings?.model);
  if (Array.isArray(f.modelFavorites)) {
    for (const item of f.modelFavorites) {
      if (typeof item === "string") push(item);
    }
  }
  if (Array.isArray(f.customModels)) {
    for (const item of f.customModels) {
      // droid exec --model 接受 custom:<name> 形式的 id（而非底层供应商字段）
      if (item && typeof item === "object" && typeof item.id === "string") {
        push(item.id);
      }
    }
  }
  return out;
}

const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const MODEL_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{1,120}$/;
const MODEL_STOP_WORDS = new Set([
  "id",
  "model",
  "models",
  "name",
  "provider",
  "description",
  "context",
  "max-out",
  "thinking",
  "images",
  "available",
  "default",
  "auto",
  "none",
  "no",
  "total",
  "status",
  "type",
  "cost",
  "price",
  "version",
  "usage",
  "error",
  "warning",
]);

function extractModelCandidate(token) {
  const clean = String(token || "").trim().replace(/^['"`(]+|['"`,)]+$/g, "");
  if (!clean || clean.endsWith(":")) return "";
  if (MODEL_STOP_WORDS.has(clean.toLowerCase())) return "";
  if (!MODEL_TOKEN_RE.test(clean) || !isValidModelInput(clean)) return "";
  return clean;
}

function parseCliModelsStdout(stdout) {
  const cleanText = String(stdout || "").replace(ANSI_ESCAPE_RE, "").trim();
  if (!cleanText) return [];

  const out = [];
  const seen = new Set();
  const push = (cand) => {
    const m = extractModelCandidate(cand);
    if (m && !seen.has(m)) {
      seen.add(m);
      out.push(m);
    }
  };

  if (cleanText.startsWith("[") || cleanText.startsWith("{")) {
    try {
      const parsed = JSON.parse(cleanText);
      const arr = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.models)
          ? parsed.models
          : Array.isArray(parsed?.data)
            ? parsed.data
            : [];
      if (arr.length > 0) {
        for (const item of arr) {
          if (typeof item === "string") push(item);
          else if (item && typeof item === "object") push(item.id || item.model || item.name || "");
        }
        return out.slice(0, 200);
      }
    } catch {}
  }

  let modelColIdx = -1;
  for (const rawLine of cleanText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^[-=+─│┌┐└┘├┤┬┴┼*#\s]+$/.test(line) || line.startsWith("#")) continue;

    // 表格输出（竖线分列或双空格/制表符分列）先探测模型列名，再取对应列。
    if (line.includes("|") || line.includes("│")) {
      const cells = line.split(/[|│]/).map((c) => c.trim()).filter(Boolean);
      if (!cells.length) continue;
      if (cells.every((c) => /^[-:]+$/.test(c))) continue;
      const hdrIdx = cells.findIndex((c) => /^(model|id|model[_\s-]?id)$/i.test(c));
      if (hdrIdx >= 0 && cells.some((c) => /^(provider|context|thinking|name|description)$/i.test(c))) {
        modelColIdx = hdrIdx;
        continue;
      }
      const targetCell = modelColIdx >= 0 && cells[modelColIdx] !== undefined ? cells[modelColIdx] : cells[0];
      push(targetCell.split(/\s+/)[0]);
      continue;
    }

    const stripped = line.replace(/^[-*•]\s+/, "");
    const cols = stripped.split(/\s{2,}|\t+/).map((c) => c.trim()).filter(Boolean);
    if (cols.length >= 2) {
      const hdrIdx = cols.findIndex((c) => /^(model|id|model[_\s-]?id)$/i.test(c));
      if (hdrIdx >= 0 && cols.some((c) => /^(provider|context|thinking|name|description)$/i.test(c))) {
        modelColIdx = hdrIdx;
        continue;
      }
      const targetCell = modelColIdx >= 0 && cols[modelColIdx] !== undefined ? cols[modelColIdx] : cols[0];
      push(targetCell.split(/\s+/)[0]);
      continue;
    }

    const parts = stripped.split(/\s+/);
    if (parts.length === 1) {
      push(parts[0]);
      continue;
    }
    // 形如 "claude-4-sonnet - description" 或首 token 明显是模型标识符的行才采集，避免误采自然语言提示。
    if (/^\s*[-–—]\s+/.test(stripped.slice(parts[0].length)) || /[-_./:@0-9]/.test(parts[0])) {
      push(parts[0]);
    }
  }
  return out.slice(0, 200);
}

// 默认 15s（上限 30s）：部分 CLI（如 agy models）需联网拉取目录，耗时常达 8~10s，4s 容易误超时。
const DEFAULT_PROBE_MODELS_TIMEOUT_MS = 15000;
const MAX_PROBE_MODELS_TIMEOUT_MS = 30000;

// 按需异步探测本地 CLI 支持的模型列表；使用 execFile 避免 shell 注入，失败静默返回 []。
export async function probeCliModels(
  specOrKey,
  binPath = "",
  { timeoutMs = DEFAULT_PROBE_MODELS_TIMEOUT_MS, execFileFn = null } = {}
) {
  try {
    const spec = typeof specOrKey === "string" ? findCliSpec(specOrKey) : specOrKey;
    if (!spec || !Array.isArray(spec.modelsCommand) || spec.modelsCommand.length === 0) {
      return [];
    }
    let resolvedBin = String(binPath || "").trim();
    if (resolvedBin.startsWith('"') && resolvedBin.endsWith('"') && resolvedBin.length >= 2) {
      resolvedBin = resolvedBin.slice(1, -1);
    }
    if (!resolvedBin) {
      resolvedBin = resolveSpecBinary(spec) || "";
    }
    if (!resolvedBin) return [];

    const args = spec.modelsCommand.map((a) => String(a));
    const timeout = Math.min(
      Math.max(Number(timeoutMs) || DEFAULT_PROBE_MODELS_TIMEOUT_MS, 500),
      MAX_PROBE_MODELS_TIMEOUT_MS
    );
    const useCustomRunner = typeof execFileFn === "function";
    const runner = useCustomRunner ? execFileFn : execFile;
    // Windows 下优先解包 Node .cmd shim 直接运行 node，避免 cmd.exe 闪窗与 Node >= 20 EINVAL。
    const isWinBatch = !useCustomRunner && process.platform === "win32" && /\.(?:cmd|bat)$/i.test(resolvedBin);
    const nodeShim = isWinBatch ? resolveNodeCmdShim(resolvedBin) : null;
    const execTarget = nodeShim ? nodeShim.node : isWinBatch ? (process.env.ComSpec || "cmd.exe") : resolvedBin;
    const execArgs = nodeShim ? [...nodeShim.args, ...args] : isWinBatch ? ["/d", "/c", resolvedBin, ...args] : args;

    const stdout = await new Promise((resolve) => {
      runner(
        execTarget,
        execArgs,
        { timeout, maxBuffer: 1024 * 1024, windowsHide: true },
        (err, out) => {
          if (err) return resolve("");
          resolve(String(out || ""));
        }
      );
    });
    return parseCliModelsStdout(stdout);
  } catch {
    return [];
  }
}

export function discoverLocalWorkers({ whichFn = whichBinary, homeDir = os.homedir(), defaultCwd = os.homedir() } = {}) {
  const found = [];
  for (const spec of KNOWN_CLIS) {
    const binPath = resolveSpecBinary(spec, whichFn);
    if (!binPath) continue;
    const detectedModel = detectDefaultModel(spec.key, homeDir);
    const configuredModels = detectConfiguredModels(spec.key, homeDir);
    const models = [
      ...new Set(
        [detectedModel, ...configuredModels, ...(spec.defaultModels || [])]
          .map((m) => String(m || "").trim())
          .filter(Boolean)
      ),
    ];
    const safeBin = binPath.includes(" ") ? `"${binPath}"` : binPath;
    const thinking = spec.thinking
      ? {
          ...spec.thinking,
          levels: Array.isArray(spec.thinking.levels) ? [...spec.thinking.levels] : [],
          ...(spec.thinking.map ? { map: { ...spec.thinking.map } } : {}),
        }
      : { mode: "none", levels: [] };
    found.push({
      key: spec.key,
      name: spec.name,
      role: "worker",
      platform: spec.platform,
      summary: spec.summary,
      skills: [...spec.skills],
      tools: [...spec.tools],
      models,
      // 探测到本机默认模型时预填 default_model，方便中台直接选改或沿用；未探测到则留空跟随工具自身默认
      default_model: detectedModel,
      detected_model: detectedModel,
      default_thinking: "",
      thinking_levels: [...thinking.levels],
      thinking,
      model_flag: spec.modelFlag,
      command: spec.command.replace(/\{bin\}/g, safeBin),
      resume_command: spec.resumeCommand ? spec.resumeCommand.replace(/\{bin\}/g, safeBin) : "",
      cwd: defaultCwd,
      timeout_sec: spec.timeoutSec,
      approval_policy: spec.approvalPolicy,
      enabled: true,
    });
  }
  return found;
}

export function sanitizeCommandError(raw, maxLen = 240) {
  return String(raw || "")
    .replace(ANSI_ESCAPE_RE, "")
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export function mergeDiscoveredWorkers(
  existingWorkers = [],
  discoveredWorkers = [],
  { force = false, repairBroken = false, validateFn = validateWorkerCommand } = {}
) {
  const existing = Array.isArray(existingWorkers) ? existingWorkers.filter((w) => w && w.key) : [];
  const discovered = Array.isArray(discoveredWorkers) ? discoveredWorkers.filter((w) => w && w.key) : [];
  const discoveredByKey = new Map(discovered.map((w) => [w.key, w]));

  const workers = [];
  const added = [];
  const updated = [];
  const repaired = [];
  const seenKeys = new Set();

  for (const w of existing) {
    seenKeys.add(w.key);
    if (force && discoveredByKey.has(w.key)) {
      // force 仅用于刷新内置命令模板与能力定义，保留用户已显式设置的默认模型与默认思考等级偏好。
      const fresh = discoveredByKey.get(w.key);
      const keepModel = typeof w.default_model === "string" && w.default_model.trim() ? w.default_model.trim() : "";
      const keepThinking = normalizeThinkingLevel(w.default_thinking || "");
      const mergedModels = [
        ...new Set(
          [
            fresh.detected_model,
            keepModel,
            ...(Array.isArray(fresh.models) ? fresh.models : []),
          ]
            .map((m) => String(m || "").trim())
            .filter(Boolean)
        ),
      ];
      const next = {
        ...fresh,
        default_model: keepModel || fresh.default_model || "",
        default_thinking: keepThinking || fresh.default_thinking || "",
        models: mergedModels,
      };
      workers.push(next);
      updated.push(next);
    } else if (repairBroken && w.enabled !== false && discoveredByKey.has(w.key) && typeof validateFn === "function") {
      // 存量坏配置自愈：仅当已有条目的 command 命中阻断性不可执行故障时，刷新 command / resume_command，
      // 避免在 POSIX 下误覆盖用户手写命令；同时清理可能残留旧路径的 resume_command。
      const check = validateFn(w);
      if (check && check.ok === false && check.blocking !== false) {
        const fresh = discoveredByKey.get(w.key);
        const next = {
          ...w,
          command: fresh.command,
          resume_command: fresh.resume_command || "",
        };
        workers.push(next);
        repaired.push(next);
      } else {
        workers.push({ ...w });
      }
    } else {
      workers.push({ ...w });
    }
  }

  for (const w of discovered) {
    if (seenKeys.has(w.key)) continue;
    seenKeys.add(w.key);
    const next = { ...w };
    workers.push(next);
    added.push(next);
  }

  return { workers, added, updated, repaired };
}

// 为旧版 workers.json 兜底补全 detected_model / default_thinking / thinking_levels，使老配置无需重扫即可上报完整能力。
export function enrichWorkerSyncEntry(worker, { homeDir = os.homedir(), commandError = undefined } = {}) {
  if (!worker || !worker.key) return worker;
  const spec = findCliSpec(worker.platform || worker.key);
  const detectedModel =
    worker.detected_model !== undefined && String(worker.detected_model).trim() !== ""
      ? String(worker.detected_model).trim()
      : (spec ? detectDefaultModel(spec.key, homeDir) : "");
  const defaultThinking = normalizeThinkingLevel(worker.default_thinking || "");
  const rawLevels = Array.isArray(worker.thinking_levels)
    ? worker.thinking_levels
    : (Array.isArray(worker.thinking?.levels)
        ? worker.thinking.levels
        : (Array.isArray(spec?.thinking?.levels) ? spec.thinking.levels : []));
  const thinkingLevels = normalizeThinkingLevelsList(rawLevels);
  const baseMeta = worker.metadata && typeof worker.metadata === "object" ? { ...worker.metadata } : {};
  if (commandError !== undefined) {
    const cleanErr = sanitizeCommandError(commandError);
    if (cleanErr) baseMeta.command_error = cleanErr;
    else delete baseMeta.command_error;
  }
  return {
    key: worker.key,
    name: worker.name || worker.key,
    role: worker.role || "worker",
    platform: worker.platform || "cli",
    summary: worker.summary || "",
    skills: Array.isArray(worker.skills) ? worker.skills : [],
    tools: Array.isArray(worker.tools) ? worker.tools : [],
    models: Array.isArray(worker.models) ? worker.models : [],
    default_model: worker.default_model || "",
    detected_model: detectedModel,
    default_thinking: defaultThinking,
    thinking_levels: thinkingLevels,
    approval_policy: worker.approval_policy || "never",
    enabled: worker.enabled !== false,
    ...(Object.keys(baseMeta).length ? { metadata: baseMeta } : {}),
  };
}

// 共享「校验 + 上报条目构造」入口，供 DeviceDaemon 与本机 Hub 路由（scan / probe-models / add-worker）统一调用。
export function buildValidatedWorkerSyncEntry(
  worker,
  { homeDir = os.homedir(), env = process.env, platform = process.platform, fsImpl = fs, validateFn = validateWorkerCommand } = {}
) {
  if (!worker || !worker.key) return worker;
  let commandError = "";
  if (worker.enabled !== false && typeof validateFn === "function") {
    const check = validateFn(worker, { env, homeDir, platform, fsImpl });
    if (check && check.ok === false && check.blocking !== false) {
      commandError = sanitizeCommandError(check.reason || "本地命令不可执行");
    }
  }
  return enrichWorkerSyncEntry(worker, { homeDir, commandError });
}
