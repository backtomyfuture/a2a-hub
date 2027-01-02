// 本机 CLI Agent 清单（28 种主流编码/终端 CLI）与自动发现/模型探测。
// 从 config.mjs 独立抽离，方便增改单个 CLI 参数而不污染核心配置读写逻辑。

import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildProcEnv, findWinSibling, getWinSpawnExts, isWinSpawnableExt, resolveNodeCmdShim, splitCommandLine } from "./proc.mjs";
import { mutateWorkersJson } from "./node-config.mjs";
import { writeJsonAtomic } from "./config.mjs";
import { isT3Worker } from "./workspace.mjs";
import {
  CATALOG_MODES,
  capabilityCardFromFiles,
  isExplicitCapabilityCard,
  normalizeCatalogMode,
} from "./capability-card.mjs";
import {
  isThinkingEmbeddedInModel,
  isValidModelInput,
  normalizeThinkingLevel,
  normalizeThinkingLevelsList,
} from "./thinking.mjs";
import { buildWorkspaceState, sanitizeWorkspaceEditMeta } from "./workspace-edit.mjs";
import { listWorkspacesForWorker, normalizeWorkspacesList, resolveT3TrustedFoldersPath } from "./workspace.mjs";
import {
  isScriptWorker,
  normalizeScriptApprovalPolicy,
  normalizeScriptOutputMode,
  parseScriptBaseCommand,
  summarizeArgsSchemaForSync,
} from "./script-worker.mjs";

function readJsonIfExists(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

// 旧版内置模板指纹与回退源（PR 1 单一真相源，同时供按助手安全升级核对与 AH_LEGACY_CLI_TEMPLATES=1 回退使用）。
export const LEGACY_CLI_TEMPLATES = Object.freeze({
  claude: Object.freeze({
    outputMode: "json",
    schemaFlag: Object.freeze({ flag: "--json-schema", mode: "inline" }),
    command: "{bin} -p --output-format json --dangerously-skip-permissions {model_args} {thinking_args} {prompt}",
    resumeCommand: "{bin} --resume {session} -p --output-format json --dangerously-skip-permissions {model_args} {thinking_args} {prompt}",
    allowedOutputModes: Object.freeze(["", "json"]),
  }),
  codex: Object.freeze({
    outputMode: "jsonl",
    schemaFlag: null,
    command: "{bin} exec --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {prompt}",
    resumeCommand: "{bin} exec resume --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {session} {prompt}",
    allowedOutputModes: Object.freeze(["", "jsonl"]),
  }),
});

export function isLegacyCliTemplatesEnabled(env = process.env) {
  const raw = String(env?.AH_LEGACY_CLI_TEMPLATES ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

export const KNOWN_CLIS = [
  {
    key: "claude",
    bin: "claude",
    name: "Claude Code",
    platform: "claude-code",
    summary: "本机 Anthropic Claude Code 编程与仓库操作 CLI",
    tools: ["bash", "files", "git", "web"],
    modelFlag: "--model",
    outputMode: "jsonl",
    schemaFlag: { flag: "--json-schema", mode: "inline" },
    // 使用 stdin 单次传入并开启 --output-format stream-json --verbose，规避长 prompt 与引号转义限制；保留本地授权策略不扩权。
    command: "{bin} -p --output-format stream-json --verbose --dangerously-skip-permissions {model_args} {thinking_args} {schema_args}",
    resumeCommand: "{bin} --resume {session} -p --output-format stream-json --verbose --dangerously-skip-permissions {model_args} {thinking_args} {schema_args}",
    timeoutSec: 900,
    approvalPolicy: "never",
    // 有意对齐 Claude Code 官方稳定别名体系（自动指向最新代模型），避免硬编码旧版本号失效。
    defaultModels: ["sonnet", "opus", "haiku"],
    thinking: {
      mode: "flag",
      flag: "--effort",
      levels: ["low", "medium", "high", "max"],
    },
    promptHint:
      "你是受 a2a-hub 调度的本机 Claude Code 执行节点；请直接在本机完成任务并输出最终结果，切勿通过 a2a-hub / ah CLI / MCP 反向派单给中台或其他节点（尤其不得派给自己），以免形成调度循环。",
  },
  {
    key: "codex",
    bin: "codex",
    name: "Codex CLI",
    platform: "codex",
    summary: "本机 OpenAI Codex 非交互代码执行与测试 CLI",
    tools: ["bash", "files", "git"],
    modelFlag: "-m",
    outputMode: "jsonl",
    schemaFlag: { flag: "--output-schema", mode: "file", verifiedMinVersion: "0.180.0" },
    // 使用末尾单个 - 从 stdin 读取任务正文，续聊显式将 {schema_args} 放在 {session} 之前。
    command: "{bin} exec --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} -",
    resumeCommand: "{bin} exec resume --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} {session} -",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    thinking: {
      mode: "template",
      template: "-c model_reasoning_effort={level}",
      levels: ["low", "medium", "high", "xhigh"],
    },
    promptHint:
      "你是受 a2a-hub 调度的本机 Codex 执行节点；请直接在本机完成任务并输出最终结果，切勿通过 a2a-hub / ah CLI / MCP 反向派单给中台或其他节点（尤其不得派给自己），以免形成调度循环。",
  },
  {
    key: "opencode",
    bin: "opencode",
    name: "OpenCode",
    platform: "opencode",
    summary: "本机多模型 OpenCode 编程与任务执行 CLI",
    tools: ["bash", "files", "git"],
    modelFlag: "-m",
    outputMode: "jsonl",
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
    },
  },
  {
    key: "gemini",
    bin: "gemini",
    name: "Gemini CLI",
    platform: "gemini-cli",
    summary: "本机 Google Gemini 终端代理与搜索 CLI",
    tools: ["bash", "files", "web"],
    modelFlag: "-m",
    outputMode: "text",
    command: "{bin} -p {prompt} {model_args} --yolo",
    resumeCommand: "",
    timeoutSec: 600,
    approvalPolicy: "never",
    defaultModels: [],
    thinking: { mode: "none", levels: [] },
  },
  {
    key: "aider",
    bin: "aider",
    name: "Aider",
    platform: "aider",
    summary: "本机 Aider AI Git 结对编程工具",
    tools: ["files", "git"],
    modelFlag: "--model",
    outputMode: "text",
    command: "{bin} --yes --no-auto-commits {model_args} {thinking_args} --message {prompt}",
    resumeCommand: "",
    timeoutSec: 600,
    approvalPolicy: "never",
    defaultModels: [],
    thinking: {
      mode: "flag",
      flag: "--reasoning-effort",
      levels: ["low", "medium", "high"],
    },
  },
  {
    key: "goose",
    bin: "goose",
    name: "Goose",
    platform: "goose",
    summary: "本机 Goose 开源自动化工程助手 CLI",
    tools: ["bash", "files"],
    modelFlag: "",
    outputMode: "text",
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
    tools: ["bash", "files", "git", "web"],
    modelFlag: "--model",
    outputMode: "jsonl",
    command: "{bin} --dangerously-allow-all --stream-json {model_args} {thinking_args} -x {prompt}",
    resumeCommand: "{bin} threads continue {session} --dangerously-allow-all --stream-json {thinking_args} -x {prompt}",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    modelsCommand: ["models"],
    thinking: {
      mode: "flag",
      flag: "--effort",
      levels: ["low", "medium", "high", "max"],
    },
  },
  {
    key: "droid",
    bin: "droid",
    name: "Factory Droid",
    platform: "droid",
    summary: "本机 Factory Droid 工程代理与多步代码执行 CLI",
    tools: ["bash", "files", "git", "web"],
    modelFlag: "-m",
    outputMode: "jsonl",
    command: "{bin} exec --output-format stream-json --auto high {model_args} {thinking_args} {prompt}",
    resumeCommand: "{bin} exec --output-format stream-json --auto high -s {session} {model_args} {thinking_args} {prompt}",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    modelsCommand: ["exec", "--help"],
    thinking: {
      mode: "flag",
      flag: "--reasoning-effort",
      levels: ["off", "low", "medium", "high", "xhigh", "max"],
    },
  },
  {
    key: "agy",
    bin: "agy",
    name: "Antigravity CLI",
    platform: "antigravity",
    summary: "本机 Google Antigravity 终端工程与多模态代理 CLI",
    tools: ["bash", "files", "git", "web"],
    modelFlag: "--model",
    outputMode: "jsonl",
    schemaFlag: { flag: "--json-schema", mode: "file" },
    // agy 的 -p/--prompt 为带值参数，须紧邻 {prompt} 放在其他 flag 之后
    command: "{bin} --output-format stream-json --dangerously-skip-permissions {model_args} {thinking_args} -p {prompt}",
    resumeCommand: "{bin} --conversation {session} --output-format stream-json --dangerously-skip-permissions {model_args} {thinking_args} -p {prompt}",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    modelsCommand: ["models"],
    thinking: {
      mode: "flag",
      flag: "--effort",
      levels: ["low", "medium", "high", "xhigh", "max"],
    },
  },
  {
    key: "grok",
    bin: "grok",
    name: "Grok CLI",
    platform: "grok",
    summary: "本机 xAI Grok Build 编程与实时搜索 CLI",
    tools: ["bash", "files", "git", "web"],
    modelFlag: "-m",
    outputMode: "jsonl",
    schemaFlag: { flag: "--json-schema", mode: "inline" },
    command: "{bin} --output-format stream-json --always-approve {model_args} {thinking_args} -p {prompt}",
    resumeCommand: "{bin} --output-format stream-json --always-approve -r {session} {model_args} {thinking_args} -p {prompt}",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    modelsCommand: ["models"],
    thinking: {
      mode: "flag",
      flag: "--reasoning-effort",
      levels: ["low", "medium", "high", "xhigh"],
      labels: { low: "Low", medium: "Medium", high: "High", xhigh: "Extra High" },
    },
  },
  {
    key: "cursor",
    bin: "cursor-agent",
    name: "Cursor Agent",
    platform: "cursor",
    summary: "本机 Cursor Agent CLI 代码编辑与终端执行代理",
    tools: ["bash", "files", "git"],
    modelFlag: "--model",
    outputMode: "json",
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
    tools: ["bash", "files", "git"],
    modelFlag: "--model",
    outputMode: "json",
    command: "{bin} -p --output-format json -y {model_args} {thinking_args} {prompt}",
    resumeCommand: "{bin} -p --output-format json -y -r {session} {model_args} {thinking_args} {prompt}",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    modelsCommand: ["--help"],
    thinking: {
      mode: "flag",
      flag: "--effort",
      levels: ["minimal", "low", "medium", "high", "xhigh", "max"],
      labels: {
        minimal: "Minimal",
        low: "Low",
        medium: "Medium",
        high: "High",
        xhigh: "Extra High",
        max: "Max",
      },
    },
  },
  {
    // 企业版 CodeBuddy 的可执行文件名是泛化的 cli，不能只凭名字登记。
    key: "cli",
    bin: "cli",
    acceptBinary: "codebuddy-enterprise",
    name: "CodeBuddy Code（企业版）",
    platform: "codebuddy",
    summary: "本机企业版 CodeBuddy Code（命令名为 cli）编程与多模型开发 CLI",
    tools: ["bash", "files", "git"],
    modelFlag: "--model",
    outputMode: "json",
    command: "{bin} -p --output-format json -y {model_args} {thinking_args} {prompt}",
    resumeCommand: "{bin} -p --output-format json -y -r {session} {model_args} {thinking_args} {prompt}",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    // 企业版没有 `models` 子命令。`--help` 里的 Currently supported 就是当前账号的模型 ID，
    // 和 grok/agy 的 `models`、pi 的 `--list-models` 一样走同一套探测。思考档位再按 ID
    // 从 ~/.cli/local_storage 产品快照补到目录项上，形式与 T3 缓存里的按模型档位相同。
    modelsCommand: ["--help"],
    // 企业版帮助里的原词：minimal / low / medium / high / xhigh / max。空档表示不传 --effort。
    thinking: {
      mode: "flag",
      flag: "--effort",
      levels: ["minimal", "low", "medium", "high", "xhigh", "max"],
      labels: {
        minimal: "Minimal",
        low: "Low",
        medium: "Medium",
        high: "High",
        xhigh: "Extra High",
        max: "Max",
      },
    },
  },
  {
    key: "copilot",
    bin: "copilot",
    name: "GitHub Copilot CLI",
    platform: "copilot",
    summary: "本机 GitHub Copilot 终端编程与仓库助手 CLI",
    tools: ["bash", "files", "git"],
    modelFlag: "--model",
    outputMode: "text",
    command: "{bin} -p {prompt} --allow-all --silent {model_args} {thinking_args}",
    resumeCommand: "",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    thinking: {
      mode: "flag",
      flag: "--effort",
      levels: ["low", "medium", "high", "max"],
    },
  },
  {
    key: "qwen",
    bin: "qwen",
    name: "Qwen Code",
    platform: "qwen-code",
    summary: "本机阿里通义千问 Qwen Code 终端编程代理 CLI",
    tools: ["bash", "files", "git"],
    modelFlag: "-m",
    outputMode: "json",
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
    tools: ["bash", "files", "git"],
    modelFlag: "-m",
    outputMode: "jsonl",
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
    tools: ["bash", "files", "git"],
    modelFlag: "--model",
    outputMode: "text",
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
    tools: ["bash", "files", "git"],
    modelFlag: "-m",
    outputMode: "jsonl",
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
    tools: ["bash", "files", "git"],
    modelFlag: "-m",
    outputMode: "jsonl",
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
    tools: ["bash", "files", "git"],
    modelFlag: "--model",
    outputMode: "text",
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
    tools: ["bash", "files", "git"],
    modelFlag: "",
    outputMode: "json",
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
    tools: ["bash", "files", "git"],
    modelFlag: "",
    outputMode: "text",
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
    tools: ["bash", "files", "git"],
    modelFlag: "--model",
    outputMode: "jsonl",
    command: "{bin} -p --mode json {model_args} {thinking_args} {prompt}",
    resumeCommand: "{bin} -p --mode json --session-id {session} {model_args} {thinking_args} {prompt}",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    modelsCommand: ["--list-models"],
    thinking: {
      mode: "flag",
      flag: "--thinking",
      levels: ["off", "low", "medium", "high", "max"],
    },
  },
  {
    key: "devin",
    bin: "devin",
    name: "Devin CLI",
    platform: "devin",
    summary: "本机 Cognition Devin 自主软件工程代理 CLI",
    tools: ["bash", "files", "git", "web"],
    modelFlag: "--model",
    outputMode: "text",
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
    tools: ["bash", "files", "git"],
    modelFlag: "",
    outputMode: "jsonl",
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
    tools: ["bash", "files", "git"],
    modelFlag: "-m",
    outputMode: "text",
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
    tools: ["bash", "files", "git"],
    modelFlag: "",
    outputMode: "json",
    command: "{bin} -p {prompt} --output-format json --yolo",
    resumeCommand: "",
    timeoutSec: 900,
    approvalPolicy: "never",
    defaultModels: [],
    thinking: { mode: "none", levels: [] },
  },
  {
    key: "t3",
    bin: "t3",
    name: "T3 Code",
    platform: "t3",
    summary:
      "本地多 Agent 编排执行节点（T3 Code CLI）：擅长把大型复杂任务在本地拆解并调度本地子 Agent 协同完成（切勿反向回派中台）；需本机 T3 Code 桌面端或后台服务在线，默认工作区 ~/.t3/scratch（可通过 cwd 指定项目目录）",
    tools: ["bash", "files", "git", "web"],
    modelFlag: "--model",
    outputMode: "json",
    schemaFlag: { flag: "--output-schema", mode: "file", newThreadOnly: true },
    defaultCwd: "~/.t3/scratch",
    // 使用 - 从 stdin 读入消息，避免 Windows cmd.exe 截断多行 prompt 及命令行长度上限；{cwd} 绑定目标项目工作区
    command: "{bin} thread start --wait --json --generate-title {model_args} {thinking_args} {cwd} -",
    resumeCommand: "{bin} thread send --wait --json {session} -",
    timeoutSec: 3600,
    approvalPolicy: "never",
    defaultModels: [],
    thinking: { mode: "t3-option" },
    // CLI 薄客户端杀进程停不掉后台 thread；仅本机 T3 MCP 原生通道就绪后才动态升格为 native。
    steerMode: "none",
    promptHint:
      "你是受 a2a-hub 调度的本地多 Agent 编排执行节点；请在 T3 Code 内部自行拆解并用本地子 Agent 完成任务后直接输出最终结果，切勿通过 a2a-hub / ah CLI / MCP 反向派单给中台或其他节点（尤其不得派给自己），以免形成调度循环。",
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

// 未归类本机命令的历史占位平台名。它和目录 key `cli`（企业版 CodeBuddy）不是一回事。
function isGenericCliPlatform(value) {
  return String(value || "").trim().toLowerCase() === "cli";
}

// 普通 Worker 仍先认 platform（控制台图标、回执格式）。
// 企业版命令名是泛化的 cli：Worker 的 key 或中台侧的 worker_key 命中，
// 且 platform 不是占位名、并与该条目的 platform（codebuddy）一致时才认领。
// 占位 platform "cli" 不能拿去匹配目录，否则自定义命令会去读 ~/.cli，还会带上 --effort。
export function resolveWorkerCliSpec(worker) {
  if (!worker || typeof worker !== "object") return null;
  const platform = String(worker.platform || "").trim().toLowerCase();
  const rawKey = String(worker.key || worker.worker_key || "").trim();
  const byKey = findCliSpec(rawKey);
  if (byKey?.acceptBinary) {
    const specPlatform = String(byKey.platform || "").trim().toLowerCase();
    if (platform && !isGenericCliPlatform(platform) && platform === specPlatform) return byKey;
  } else if (byKey && (isGenericCliPlatform(platform) || !platform)) {
    return byKey;
  }
  if (platform && !isGenericCliPlatform(platform)) {
    const byPlatform = findCliSpec(platform);
    if (byPlatform && !byPlatform.acceptBinary) return byPlatform;
  }
  if (byKey && !byKey.acceptBinary) return byKey;
  return null;
}

function normalizeCliPath(value) {
  return String(value || "").replace(/\\/g, "/").toLowerCase();
}

// `cli` 这个名字太泛。只有安装路径或文件头能证明是企业版 CodeBuddy 才接受。
// Windows 全局安装是 cli.cmd 批处理包装，路径和文件头都可能是反斜杠，不能只认正斜杠。
export function isCodeBuddyEnterpriseBinary(binPath, fsImpl = fs) {
  try {
    if (typeof fsImpl.statSync === "function") {
      const stat = fsImpl.statSync(binPath);
      // FIFO / 设备节点上读文件头可能一直阻塞，只接受普通文件。
      if (stat && typeof stat.isFile === "function" && !stat.isFile()) return false;
    }
    const real = String(fsImpl.realpathSync(binPath) || "");
    if (normalizeCliPath(real).includes("/@genie/agent-cli/")) return true;
    const fd = fsImpl.openSync(binPath, "r");
    try {
      const buf = Buffer.alloc(8192);
      const n = fsImpl.readSync(fd, buf, 0, buf.length, 0);
      const head = buf.subarray(0, n).toString("utf8");
      const normHead = head.replace(/\\/g, "/").toLowerCase();
      return head.includes("CODEBUDDY") || normHead.includes("@genie/agent-cli");
    } finally {
      fsImpl.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function binaryAccepted(spec, binPath, fsImpl = fs) {
  if (spec?.acceptBinary !== "codebuddy-enterprise") return true;
  return isCodeBuddyEnterpriseBinary(binPath, fsImpl);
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

function quoteCliPathToken(rawPath, isWin = false) {
  const s = String(rawPath || "").trim();
  if (!s) return "";
  if (isWin) {
    if (/^[A-Za-z0-9_./:@\\-]+$/.test(s)) return s;
    return `"${s.replace(/"/g, '\\"')}"`;
  }
  if (/^[A-Za-z0-9_./:@-]+$/.test(s)) return s;
  // POSIX 下含撇号但不含双引号/反引号/美元符/反斜杠时优先用双引号包裹，保证 sh 与 splitCommandLine 解析一致。
  if (s.includes("'") && !/["$`\\]/.test(s)) {
    return `"${s}"`;
  }
  return `'${s.replace(/'/g, "'\\''")}'`;
}

// 仅展开命令模板中以行首或空白引导的 ~/... 路径（支持 T3CODE_HOME 与按需安全加引号），绝不触碰 {bin} 或后续参数。
export function expandCommandHomeTokens(
  tpl,
  { homeDir = os.homedir(), platform = process.platform, env = process.env, specKey = "" } = {}
) {
  const raw = String(tpl || "");
  if (!raw) return "";
  const isWin = platform === "win32";
  const pApi = isWin ? path.win32 : path.posix;
  const t3Home = String(env?.T3CODE_HOME || "").trim();
  const normSpecKey = String(specKey || "").trim().toLowerCase();

  const homePattern = isWin ? /(^|\s)(~(?:\/|\\)[^\s]*)/g : /(^|\s)(~\/[^\s]*)/g;
  return raw.replace(homePattern, (_full, prefix, token) => {
    const isT3Slash = token.startsWith("~/.t3/") || (isWin && token.startsWith("~\\.t3\\"));
    const isT3Root = token === "~/.t3" || (isWin && token === "~\\.t3");
    let expanded;
    if (t3Home && (normSpecKey === "t3" || isT3Slash) && (isT3Slash || isT3Root)) {
      expanded = isT3Slash ? pApi.join(t3Home, token.slice(6)) : t3Home;
    } else {
      expanded = expandHomePath(token, homeDir, isWin);
    }
    return `${prefix}${quoteCliPathToken(expanded, isWin)}`;
  });
}

// 统一展开内置 CLI 命令模板中的 {bin} 与可选 ~/... 路径（expandHome=false 供跨机预设保留可移植 ~）。
export function expandCliCommandTemplate(
  tpl,
  {
    bin = "",
    homeDir = os.homedir(),
    platform = process.platform,
    env = process.env,
    specKey = "",
    expandHome = true,
  } = {}
) {
  const raw = String(tpl || "");
  if (!raw) return "";
  const isWin = platform === "win32";

  // 先按需展开行首或空白引导的 ~/... 路径，避免展开后的 {bin} 路径被二次误匹配。
  const withExpandedHome = expandHome
    ? expandCommandHomeTokens(raw, { homeDir, platform, env, specKey })
    : raw;

  const rawBin = String(bin || "").trim();
  const binIsWin = isWin || /^[A-Za-z]:[\\/]/.test(rawBin);
  const safeBin = rawBin ? quoteCliPathToken(rawBin, binIsWin) : "";
  // 使用函数式替换，防止路径中含 $& / $$ 等被 String.prototype.replace 误当成特殊替换符。
  return withExpandedHome.replace(/\{bin\}/g, () => safeBin);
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
  const t3Home = String(env?.T3CODE_HOME || "").trim();
  if (!isWin) {
    if (t3Home) searchDirs.push(pApi.join(t3Home, "bin"));
    searchDirs.push(
      pApi.join(homeDir, ".t3", "bin"),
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
    if (t3Home) searchDirs.push(pApi.join(t3Home, "bin"));
    searchDirs.push(
      pApi.join(homeDir, ".t3", "bin"),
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

export function resolveSpecBinary(spec, whichFn = whichBinary, fsImpl = fs) {
  const candidates = Array.isArray(spec?.bins) && spec.bins.length ? spec.bins : [spec?.bin];
  for (const bin of candidates) {
    if (!bin) continue;
    const hit = whichFn(bin);
    // 带 acceptBinary 的条目不能只凭命令名算「已安装」。
    if (hit && binaryAccepted(spec, hit, fsImpl)) return hit;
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
  const isWin = platform === "win32";
  if (isScriptWorker(worker)) {
    try {
      parseScriptBaseCommand(worker?.command, { homeDir, platform });
    } catch (err) {
      return {
        ok: false,
        blocking: true,
        code: err?.code || "invalid_script_command",
        bin: "",
        reason: err?.message || "快捷命令语法无效",
        suggestedBin: "",
      };
    }
  }
  const rawParts = splitCommandLine(worker?.command || "");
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
  const tryRecoverBuiltin = () => {
    const recovered = resolveBuiltinCliBinary(worker, { env, homeDir, platform, fsImpl, whichFn: effectiveWhich });
    if (recovered?.relocated && recovered.resolvedBin) {
      return { ok: true, blocking: false, resolved: recovered.resolvedBin, relocated: true, stale_configured_path: true, code: "relocated" };
    }
    return null;
  };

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
    const spec = resolveWorkerCliSpec(worker);
    const resolved = spec ? resolveSpecBinary(spec, effectiveWhich, fsImpl) : null;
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
    if (!existsAsFile) {
      const recovered = tryRecoverBuiltin();
      if (recovered) return recovered;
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
    const recovered = tryRecoverBuiltin();
    if (recovered) return recovered;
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
  // 企业版把配置从 ~/.codebuddy 迁到了 ~/.cli（目录里有 .migrated-from-codebuddy）
  cli: [".cli", "settings.json"],
  agy: [".agy", "settings.json"],
  iflow: [".iflow", "settings.json"],
  copilot: [".copilot", "config.json"],
};

const TOML_MODEL_SPECS = {
  codex: { parts: [".codex", "config.toml"], key: "model", thinkingKeys: ["model_reasoning_effort"] },
  grok: { parts: [".grok", "config.toml"], key: "model", thinkingKeys: ["reasoning_effort", "model_reasoning_effort"] },
  kimi: { parts: [".kimi", "config.toml"], key: "default_model", thinkingKeys: [] },
};

const CLI_CONFIG_PATH_PARTS = {
  ...JSON_MODEL_PATHS,
  codex: TOML_MODEL_SPECS.codex.parts,
  grok: TOML_MODEL_SPECS.grok.parts,
  kimi: TOML_MODEL_SPECS.kimi.parts,
  droid: [".factory", "settings.json"],
  pi: [".pi", "agent", "settings.json"],
  aider: [".aider.conf.yml"],
  cursor: [".cursor", "cli-config.json"],
  t3: [".t3", "userdata", "settings.json"],
};

export function resolveCodexHomeDir(homeDir = os.homedir(), env = process.env) {
  const raw = String(env?.CODEX_HOME || "").trim();
  if (raw) {
    return expandHomePath(raw, homeDir, process.platform === "win32");
  }
  return path.join(homeDir, ".codex");
}

export function resolveCodexConfigPath(homeDir = os.homedir(), env = process.env) {
  return path.join(resolveCodexHomeDir(homeDir, env), "config.toml");
}

export function resolveCodexModelsCachePath(homeDir = os.homedir(), env = process.env) {
  return path.join(resolveCodexHomeDir(homeDir, env), "models_cache.json");
}

export function resolveT3SettingsPath(homeDir = os.homedir(), env = process.env) {
  const t3Home = String(env?.T3CODE_HOME || "").trim();
  if (t3Home) return path.join(t3Home, "userdata", "settings.json");
  return path.join(homeDir, ".t3", "userdata", "settings.json");
}

export function resolveT3CachesDir(homeDir = os.homedir(), env = process.env) {
  const t3Home = String(env?.T3CODE_HOME || "").trim();
  if (t3Home) return path.join(t3Home, "caches");
  return path.join(homeDir, ".t3", "caches");
}

// 监听 settings、trusted-folders 与每个缓存 json。覆盖写子文件时目录 mtime 不一定变。
export function listT3WatchPaths(homeDir = os.homedir(), env = process.env) {
  const paths = [resolveT3SettingsPath(homeDir, env)];
  const trustedPath = resolveT3TrustedFoldersPath({ homeDir, env });
  if (trustedPath) paths.push(trustedPath);
  const cachesDir = resolveT3CachesDir(homeDir, env);
  paths.push(cachesDir);
  try {
    if (fs.existsSync(cachesDir)) {
      for (const file of fs.readdirSync(cachesDir)) {
        if (file.endsWith(".json")) paths.push(path.join(cachesDir, file));
      }
    }
  } catch {}
  return paths;
}

const T3_THINKING_OPTION_KEYS = [
  "thought_level",
  "reasoningEffort",
  "reasoning_effort",
  "effort",
  "thinking",
];

export function expandWorkerCwdPath(
  rawPath,
  { homeDir = os.homedir(), platform = process.platform, env = process.env, specKey = "" } = {}
) {
  const s = String(rawPath || "").trim();
  if (!s) return "";
  const isWin = platform === "win32";
  const pApi = isWin ? path.win32 : path.posix;
  const t3Home = String(env?.T3CODE_HOME || "").trim();
  const normSpecKey = String(specKey || "").trim().toLowerCase();
  const isT3Slash = s.startsWith("~/.t3/") || (isWin && s.startsWith("~\\.t3\\"));
  const isT3Root = s === "~/.t3" || (isWin && s === "~\\.t3");
  if (t3Home && (normSpecKey === "t3" || isT3Slash) && (isT3Slash || isT3Root)) {
    return isT3Slash ? pApi.join(t3Home, s.slice(6)) : t3Home;
  }
  return expandHomePath(s, homeDir, isWin);
}

function resolveAgySettingsPaths(homeDir = os.homedir(), env = process.env) {
  const paths = [];
  const geminiHome = String(env?.GEMINI_HOME || "").trim();
  const primary = geminiHome
    ? path.join(expandHomePath(geminiHome, homeDir, process.platform === "win32"), "antigravity-cli", "settings.json")
    : path.join(homeDir, ".gemini", "antigravity-cli", "settings.json");
  paths.push(primary);
  const legacy = path.join(homeDir, ".agy", "settings.json");
  if (legacy !== primary) paths.push(legacy);
  return paths;
}

function readAgySettings(homeDir = os.homedir(), env = process.env) {
  for (const p of resolveAgySettingsPaths(homeDir, env)) {
    const s = readJsonIfExists(p, null);
    if (s && typeof s === "object") return s;
  }
  return null;
}

// 返回指定 Worker 依赖的本地 CLI 配置文件路径，供守护进程监听 mtime 变化即时重同步。
export function getCliConfigPathsForWorker(worker, homeDir = os.homedir(), env = process.env) {
  const spec = typeof worker === "string" ? findCliSpec(worker) : resolveWorkerCliSpec(worker);
  if (spec?.key === "t3") {
    return listT3WatchPaths(homeDir, env);
  }
  if (spec?.key === "codex") {
    return [resolveCodexConfigPath(homeDir, env), resolveCodexModelsCachePath(homeDir, env)];
  }
  if (spec?.key === "agy") {
    return resolveAgySettingsPaths(homeDir, env);
  }
  const parts = spec ? CLI_CONFIG_PATH_PARTS[spec.key] : null;
  if (!parts) return [];
  const paths = [path.join(homeDir, ...parts)];
  // CodeBuddy（标准版 .codebuddy / 企业版 .cli）思考档位写在 local_storage 的产品快照里，文件名是内容哈希，按前缀监听即可。
  if (spec?.key === "cli" || spec?.key === "codebuddy") {
    const dotDir = spec.key === "cli" ? ".cli" : ".codebuddy";
    const dir = path.join(homeDir, dotDir, "local_storage");
    try {
      for (const name of fs.readdirSync(dir)) {
        if (CODEBUDDY_SNAPSHOT_RE.test(name)) paths.push(path.join(dir, name));
      }
    } catch {
      // 目录还没有时只监听 settings.json。
    }
  }
  return paths;
}

// 仅解析 TOML 顶层键值，遇到首个 [section] 即停止，避免误读 [profiles.xxx] 等分段覆盖配置。
function parseTopLevelTomlString(tomlPath, tomlKey, fsImpl = fs) {
  if (!fsImpl.existsSync(tomlPath)) return "";
  const raw = fsImpl.readFileSync(tomlPath, "utf8");
  const escapedKey = String(tomlKey || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const keyRe = new RegExp(`^\\s*${escapedKey}\\s*=\\s*(.+)$`);
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (trimmed.startsWith("[")) break;
    const m = keyRe.exec(trimmed);
    if (!m) continue;
    let val = m[1].trim();
    if ((val.startsWith('"') && val.includes('"', 1)) || (val.startsWith("'") && val.includes("'", 1))) {
      const q = val[0];
      const end = val.indexOf(q, 1);
      return val.slice(1, end).trim();
    }
    const hashIdx = val.indexOf("#");
    if (hashIdx >= 0) val = val.slice(0, hashIdx);
    val = val.trim();
    // 跳过内联表、数组等非标量 TOML 值，避免误将结构语法当成模型名
    if (!val || val.startsWith("{") || val.startsWith("[")) return "";
    return val;
  }
  return "";
}

function parseAiderConfField(confPath, fieldName = "model") {
  if (!fs.existsSync(confPath)) return "";
  const raw = fs.readFileSync(confPath, "utf8");
  const escaped = String(fieldName || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const fieldRe = new RegExp(`^${escaped}\\s*:\\s*(.+)$`);
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const m = fieldRe.exec(trimmed);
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

function readT3Settings(homeDir = os.homedir(), env = process.env) {
  return readJsonIfExists(resolveT3SettingsPath(homeDir, env), null);
}

function formatT3ModelSelection(sel) {
  if (!sel || typeof sel !== "object") return "";
  const provider = String(sel.instanceId || sel.providerInstanceId || sel.provider || "").trim();
  const model = String(sel.model || "").trim();
  if (!provider || !model || /\s/.test(provider)) return "";
  return sanitizeDetectedModel(`${provider}/${model}`);
}

export function detectDefaultModel(key, homeDir = os.homedir(), env = process.env) {
  const safe = sanitizeDetectedModel;
  try {
    // 仅读取纯字符串模型字段，避免接触任何自定义 API 配置或密钥
    if (key === "agy") {
      const s = readAgySettings(homeDir, env);
      if (typeof s?.model === "string") return safe(s.model);
    } else if (JSON_MODEL_PATHS[key]) {
      const s = readJsonIfExists(path.join(homeDir, ...JSON_MODEL_PATHS[key]), null);
      if (typeof s?.model === "string") return safe(s.model);
    } else if (TOML_MODEL_SPECS[key]) {
      const { parts, key: tomlKey } = TOML_MODEL_SPECS[key];
      const tomlPath = key === "codex" ? resolveCodexConfigPath(homeDir, env) : path.join(homeDir, ...parts);
      return safe(parseTopLevelTomlString(tomlPath, tomlKey));
    } else if (key === "droid") {
      const f = readDroidSettings(homeDir);
      // 新版 Droid 优先将默认模型写入 sessionDefaultSettings.model，仅在其缺失时才回退旧版顶层字段
      for (const cand of [f?.sessionDefaultSettings?.model, f?.defaultModel, f?.model]) {
        if (typeof cand === "string" && safe(cand)) return safe(cand);
      }
    } else if (key === "pi") {
      const p = readJsonIfExists(path.join(homeDir, ".pi", "agent", "settings.json"), null);
      if (typeof p?.defaultModel === "string" && safe(p.defaultModel)) return safe(p.defaultModel);
      if (typeof p?.model === "string") return safe(p.model);
    } else if (key === "aider") {
      return safe(parseAiderConfField(path.join(homeDir, ".aider.conf.yml"), "model"));
    } else if (key === "cursor") {
      const c = readJsonIfExists(path.join(homeDir, ".cursor", "cli-config.json"), null);
      const mid = typeof c?.model === "string" ? c.model : c?.model?.modelId;
      if (typeof mid === "string") {
        const trimmed = safe(mid);
        if (trimmed && trimmed !== "default" && trimmed !== "auto") return trimmed;
      }
    } else if (key === "t3") {
      const s = readT3Settings(homeDir, env);
      return formatT3ModelSelection(s?.defaultModelSelection);
    }
  } catch {}
  return "";
}

// 读取本机 CLI 配置文件中的当前默认思考等级（只读，绝不回写）。
export function detectDefaultThinking(key, homeDir = os.homedir(), env = process.env) {
  const pickNorm = (cands) => {
    for (const c of cands) {
      if (typeof c === "string" && c.trim()) {
        const norm = normalizeThinkingLevel(c, { strict: false });
        if (norm) return norm;
      }
    }
    return "";
  };
  try {
    if (key === "droid") {
      const f = readDroidSettings(homeDir);
      return pickNorm([f?.sessionDefaultSettings?.reasoningEffort, f?.reasoningEffort, f?.sessionDefaultSettings?.thinkingLevel]);
    }
    if (TOML_MODEL_SPECS[key]) {
      const { parts, thinkingKeys = [] } = TOML_MODEL_SPECS[key];
      const tomlPath = key === "codex" ? resolveCodexConfigPath(homeDir, env) : path.join(homeDir, ...parts);
      return pickNorm(thinkingKeys.map((tk) => parseTopLevelTomlString(tomlPath, tk)));
    }
    if (key === "pi") {
      const p = readJsonIfExists(path.join(homeDir, ".pi", "agent", "settings.json"), null);
      return pickNorm([p?.defaultThinkingLevel, p?.thinkingLevel, p?.thinking]);
    }
    if (key === "claude") {
      const s = readJsonIfExists(path.join(homeDir, ".claude", "settings.json"), null);
      return pickNorm([s?.effortLevel, s?.effort, s?.thinkingLevel]);
    }
    if (key === "agy") {
      const s = readAgySettings(homeDir, env);
      return pickNorm([s?.effort, s?.effortLevel, s?.thinkingLevel]);
    }
    if (key === "opencode") {
      const s = readJsonIfExists(path.join(homeDir, ".config", "opencode", "opencode.json"), null);
      return pickNorm([s?.variant, s?.reasoningEffort, s?.thinkingLevel]);
    }
    if (key === "copilot") {
      const s = readJsonIfExists(path.join(homeDir, ".copilot", "config.json"), null);
      return pickNorm([s?.effort, s?.reasoningEffort, s?.reasoning_effort]);
    }
    if (key === "aider") {
      return pickNorm([parseAiderConfField(path.join(homeDir, ".aider.conf.yml"), "reasoning-effort")]);
    }
    if (key === "t3") {
      const s = readT3Settings(homeDir, env);
      const opts = s?.defaultModelSelection?.options;
      return pickNorm([
        opts?.thought_level,
        opts?.reasoningEffort,
        opts?.reasoning_effort,
        opts?.effort,
        opts?.thinking,
      ]);
    }
  } catch {}
  return "";
}

function t3ThinkingFromDescriptors(descriptors) {
  const list = Array.isArray(descriptors) ? descriptors : [];
  let matched = null;
  for (const keyName of T3_THINKING_OPTION_KEYS) {
    const target = keyName.toLowerCase();
    matched = list.find((d) => d && typeof d === "object" && String(d.id || "").trim().toLowerCase() === target);
    if (matched) break;
  }
  if (!matched) return null;
  const key = String(matched.id || "").trim();
  if (!key) return null;
  const type = String(matched.type || "select").trim().toLowerCase() || "select";
  if (type === "boolean") {
    return { thinking_key: key, thinking_type: "boolean", thinking_values: [{ id: "true", label: "开" }] };
  }
  const values = [];
  const seen = new Set();
  for (const option of Array.isArray(matched.options) ? matched.options : []) {
    const id = typeof option === "string" ? option.trim() : String(option?.id || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof option === "object" && option?.label ? String(option.label).trim().slice(0, 80) : "";
    values.push(label ? { id, label } : { id });
  }
  if (!values.length) return null;
  return { thinking_key: key, thinking_type: "select", thinking_values: values };
}

// T3 能力卡只来自已就绪缓存（单轨真相源）。模型 ID 固定为 provider/model，思考原词用选项 id。
export function readT3CapabilityCard(homeDir = os.homedir(), env = process.env) {
  const s = readT3Settings(homeDir, env);
  // settings.json 里「存在且启用」的实例白名单：缓存模型只允许来自这里的实例。
  // 用户删掉或禁用 provider 后，旧缓存不得再上报，否则派单进去才被 T3 拒绝。
  const enabledInstances = new Set();
  if (s && typeof s === "object") {
    const instanceEntries = Array.isArray(s.providerInstances)
      ? s.providerInstances.map((p) => [p?.id, p]).filter((p) => p && p[0])
      : Object.entries(s.providerInstances || {});
    for (const [instId, cfg] of instanceEntries) {
      const id = String(instId || "").trim();
      if (!id || /\s/.test(id)) continue;
      if (cfg && cfg.enabled === false) enabledInstances.delete(id);
      else enabledInstances.add(id);
    }
  }
  // providerModelPreferences 仅负责已就绪缓存模型的隐藏与排序，绝不作为独立模型来源补报。
  const prefs = s && typeof s.providerModelPreferences === "object" && s.providerModelPreferences ? s.providerModelPreferences : {};
  const models = [];
  const seen = new Set();
  const instAliases = new Map();
  const pushModel = (instId, slug, item) => {
    const id = sanitizeDetectedModel(`${instId}/${slug}`);
    if (!id || seen.has(id)) return;
    seen.add(id);
    const label = item && typeof item === "object" && item.name ? String(item.name).trim().slice(0, 120) : "";
    const thinking = t3ThinkingFromDescriptors(item?.capabilities?.optionDescriptors);
    models.push({
      id,
      ...(label ? { label } : {}),
      ...(thinking || {}),
    });
  };
  const cachesDir = resolveT3CachesDir(homeDir, env);
  try {
    if (fs.existsSync(cachesDir)) {
      const files = fs.readdirSync(cachesDir).filter((file) => file.endsWith(".json")).sort();
      for (const file of files) {
        const cache = readJsonIfExists(path.join(cachesDir, file), null);
        if (!cache || typeof cache !== "object") continue;
        const instId = String(cache.instanceId || path.basename(file, ".json")).trim();
        if (!instId || /\s/.test(instId)) continue;
        // 唯一准入门：实例必须在 settings.json 白名单内且缓存自身 enabled===true。
        if (cache.enabled !== true || !enabledInstances.has(instId)) continue;
        const status = String(cache.status || "").trim().toLowerCase();
        if (status !== "ready") {
          // S3 瞬态保护：加载/初始化中（如 T3 正在重启）返回 null，避免残缺小卡覆盖上一张成功卡；
          // 长期报错/不可用的单个 provider 则跳过，不拖死其余已就绪的 provider。
          if (!status || /^(?:init|initializing|loading|starting|connecting|pending|refreshing|probing)$/.test(status)) {
            return null;
          }
          continue;
        }
        const pref = prefs[instId];
        const hidden = new Set(
          Array.isArray(pref?.hiddenModels)
            ? pref.hiddenModels.map((m) => String(m ?? "").trim()).filter(Boolean)
            : []
        );
        const byCanonical = new Map();
        let aliasToCanonical = instAliases.get(instId);
        if (!aliasToCanonical) {
          aliasToCanonical = new Map();
          instAliases.set(instId, aliasToCanonical);
        }
        for (const item of Array.isArray(cache.models) ? cache.models : []) {
          const rawSlug = String(item?.slug ?? "").trim();
          const rawId = String(item?.id ?? "").trim();
          const canonical = rawSlug || rawId;
          if (!canonical) continue;
          if (hidden.has(rawSlug) || hidden.has(rawId)) continue;
          if (byCanonical.has(canonical)) continue;
          byCanonical.set(canonical, item);
          if (rawSlug) aliasToCanonical.set(rawSlug, canonical);
          if (rawId && !aliasToCanonical.has(rawId)) aliasToCanonical.set(rawId, canonical);
        }
        const ordered = Array.isArray(pref?.modelOrder) ? pref.modelOrder : [];
        const emitted = new Set();
        for (const raw of ordered) {
          const trimmed = String(raw ?? "").trim();
          if (!trimmed) continue;
          const canonical = aliasToCanonical.get(trimmed) || trimmed;
          if (!byCanonical.has(canonical) || emitted.has(canonical)) continue;
          pushModel(instId, canonical, byCanonical.get(canonical));
          emitted.add(canonical);
        }
        for (const [canonical, item] of byCanonical) {
          if (emitted.has(canonical)) continue;
          pushModel(instId, canonical, item);
        }
      }
    }
  } catch {}
  // detected_model 严格与最终就绪模型列表求交（含 slug/id 别名归一），避免幽灵默认模型撑起空卡。
  let detected = "";
  const sel = s?.defaultModelSelection;
  if (sel && typeof sel === "object") {
    const provider = String(sel.instanceId || sel.providerInstanceId || sel.provider || "").trim();
    const rawModel = String(sel.model ?? "").trim();
    if (provider && rawModel && !/\s/.test(provider)) {
      const instAlias = instAliases.get(provider);
      const canonicalModel = instAlias?.get(rawModel) || rawModel;
      const candidate = sanitizeDetectedModel(`${provider}/${canonicalModel}`);
      if (candidate && seen.has(candidate)) {
        detected = candidate;
      }
    }
  }
  return { detected_model: detected, models, catalog_mode: CATALOG_MODES.AUTHORITATIVE };
}

const CODEX_MODELS_CACHE_MAX_BYTES = 2 * 1024 * 1024;
const CODEX_MAX_MODELS = 200;
const _syncPauseBuf = typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : null;

function syncPauseMs(ms) {
  const dur = Math.min(Math.max(Number(ms) || 0, 0), 50);
  if (dur <= 0 || !_syncPauseBuf) return;
  try {
    Atomics.wait(_syncPauseBuf, 0, 0, dur);
  } catch {}
}

function readCodexConfigDefaultModel(homeDir, env, fsImpl = fs) {
  try {
    return sanitizeDetectedModel(parseTopLevelTomlString(resolveCodexConfigPath(homeDir, env), "model", fsImpl));
  } catch {
    return "";
  }
}

function parseCodexReasoningLevels(item) {
  const hasSupported = Boolean(item && typeof item === "object" && Array.isArray(item.supported_reasoning_levels));
  const hasThinkingValues = Boolean(item && typeof item === "object" && Array.isArray(item.thinking_values));
  if (!hasSupported && !hasThinkingValues) {
    return { declared: false, values: [] };
  }
  const rawList = hasSupported ? item.supported_reasoning_levels : item.thinking_values;
  const values = [];
  const seen = new Set();
  for (const lv of rawList) {
    const rawId = typeof lv === "string" ? lv : (lv && typeof lv === "object" ? (lv.effort ?? lv.id ?? "") : "");
    const id = normalizeThinkingLevel(typeof rawId === "string" ? rawId : "", { strict: false });
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = lv && typeof lv === "object" && typeof lv.label === "string" ? lv.label.trim().slice(0, 80) : "";
    values.push(label && label !== id ? { id, label } : { id });
  }
  return { declared: true, values };
}

// 读取 Codex 本机 models_cache.json 与 config.toml（限量、拒软链、半写短暂重试，始终仅作 suggested）。
// 返回值语义：null 表示暂时读取/解析失败（调用方应保留上次快照）；对象含 catalog_mode:"suggested"（含显式空卡）。
export function readCodexCapabilityCard(
  homeDir = os.homedir(),
  env = process.env,
  { fsImpl = fs, maxRetries = 2, retryDelayMs = 15, sleepFn = null } = {}
) {
  const detected = readCodexConfigDefaultModel(homeDir, env, fsImpl);
  const cachePath = resolveCodexModelsCachePath(homeDir, env);
  const retries = Math.min(Math.max(Number(maxRetries) || 0, 0), 5);
  const pause = typeof sleepFn === "function" ? sleepFn : syncPauseMs;

  let parsed = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    let st;
    try {
      st = typeof fsImpl.lstatSync === "function" ? fsImpl.lstatSync(cachePath) : fsImpl.statSync(cachePath);
    } catch (err) {
      if (err?.code === "ENOENT") {
        // 缓存文件不存在：有 config.toml 默认模型则仅作为建议项，否则返回显式空建议卡以清除过期严格目录。
        return {
          detected_model: detected,
          models: detected ? [{ id: detected }] : [],
          catalog_mode: CATALOG_MODES.SUGGESTED,
        };
      }
      return null;
    }
    if (!st?.isFile?.() || st.isSymbolicLink?.() || Number(st.size) > CODEX_MODELS_CACHE_MAX_BYTES) {
      return null;
    }
    if (Number(st.size) === 0) {
      if (attempt < retries) {
        pause(retryDelayMs);
        continue;
      }
      return null;
    }
    let raw;
    try {
      raw = fsImpl.readFileSync(cachePath, "utf8");
    } catch {
      return null;
    }
    if (Buffer.byteLength(raw, "utf8") > CODEX_MODELS_CACHE_MAX_BYTES) {
      return null;
    }
    try {
      parsed = JSON.parse(raw);
      break;
    } catch (err) {
      if (err instanceof SyntaxError && attempt < retries) {
        pause(retryDelayMs);
        continue;
      }
      return null;
    }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.models)) {
    return null;
  }

  const models = [];
  const seen = new Set();
  for (const item of parsed.models) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    if (item.hidden === true) continue;
    if (item.visibility !== undefined && item.visibility !== null) {
      if (typeof item.visibility !== "string") continue;
      const vis = item.visibility.trim().toLowerCase();
      // 显式出现的空白 visibility 一律视为非列表项过滤，避免 "" / "   " 漏进目录。
      if (vis !== "list") continue;
    }
    const rawId = typeof item.slug === "string" ? item.slug : (typeof item.id === "string" ? item.id : "");
    const id = rawId.trim();
    if (!id || /\s/.test(id) || seen.has(id) || !isValidModelInput(id)) continue;
    seen.add(id);

    const rawLabel =
      typeof item.display_name === "string"
        ? item.display_name
        : typeof item.label === "string"
          ? item.label
          : typeof item.name === "string"
            ? item.name
            : "";
    const label = rawLabel.trim().slice(0, 120);
    const reasoning = parseCodexReasoningLevels(item);
    const entry = {
      id,
      ...(label && label !== id ? { label } : {}),
    };
    if (reasoning.declared) {
      if (reasoning.values.length > 0) {
        entry.thinking_values = reasoning.values;
      } else {
        entry.options = { thinking: false };
      }
    }
    models.push(entry);
    if (models.length >= CODEX_MAX_MODELS) break;
  }

  // 默认值与目录分开：不将缓存中不存在的 config.toml model 强行并入目录。
  return {
    detected_model: detected,
    models,
    catalog_mode: CATALOG_MODES.SUGGESTED,
  };
}

// 从本地 CLI 配置文件收集用户收藏或自定义的非密钥模型候选 ID。
export function detectConfiguredModels(key, homeDir = os.homedir(), env = process.env) {
  if (key === "t3") {
    return (readT3CapabilityCard(homeDir, env)?.models || []).map((m) => m.id);
  }
  if (key === "codex") {
    return (readCodexCapabilityCard(homeDir, env)?.models || []).map((m) => m.id);
  }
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

const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;
const OSC_ESCAPE_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const MODEL_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{1,120}$/;
const SPINNER_NOISE_RE = /^(?:fetching|loading|connecting|refreshing|updating|checking)\b/i;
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

function cleanCliProbeLines(stdout) {
  const normalized = String(stdout || "").replace(/\r\n/g, "\n");
  const lines = [];
  for (const rawLine of normalized.split("\n")) {
    // 终端 spinner 常用 \r 覆盖同一行进度提示，只保留最后一个 \r 后的最终内容
    const segment = rawLine.includes("\r") ? rawLine.split("\r").pop() : rawLine;
    const clean = String(segment || "")
      .replace(OSC_ESCAPE_RE, "")
      .replace(ANSI_ESCAPE_RE, "")
      .trim();
    if (clean) lines.push(clean);
  }
  return lines;
}

function parseThinkingCellOption(val) {
  const s = String(val || "").trim().toLowerCase();
  if (s === "yes" || s === "true" || s === "1" || s === "enabled" || s === "supported") return { thinking: true };
  if (s === "no" || s === "false" || s === "0" || s === "disabled" || s === "none" || s === "-") return { thinking: false };
  return null;
}

function stripDefaultMarkers(text) {
  return String(text || "")
    .replace(/\((?:default|current)\)/gi, "")
    .replace(/\[default\]/gi, "")
    .replace(/\s+\*$/, "")
    .trim();
}

export function parseCliModelCatalogStdout(stdout, specOrKey = null) {
  const spec = typeof specOrKey === "string" ? findCliSpec(specOrKey) : specOrKey;
  const specKey = String(spec?.key || (typeof specOrKey === "string" ? specOrKey : "")).trim().toLowerCase();
  const lines = cleanCliProbeLines(stdout);
  if (!lines.length) {
    return { models: [], model_catalog: [], detected_model: "", authoritative: false };
  }
  // CodeBuddy（标准版 / 企业版）帮助只有一行账号模型。先收这一行，避免后面的说明文字被通用规则收成模型名。
  if (spec?.acceptBinary === "codebuddy-enterprise" || specKey === "cli" || specKey === "codebuddy") {
    return parseCodebuddyEnterpriseHelpCatalog(lines.join("\n"));
  }
  if (specKey === "amp") {
    return parseAmpModelsCatalog(stdout);
  }
  if (specKey === "droid") {
    return parseDroidExecHelpCatalog(stdout, spec);
  }

  const catalog = [];
  const byId = new Map();
  let detectedModel = "";

  const pushEntry = (cand, { label = "", options = null, defaults = null, isDefault = false } = {}) => {
    const id = extractModelCandidate(cand);
    if (!id) return;
    if (isDefault && !detectedModel) {
      detectedModel = id;
    }
    let nextOpts = options && typeof options === "object" ? { ...options } : null;
    if (isThinkingEmbeddedInModel(id, specKey)) {
      nextOpts = { ...(nextOpts || {}), thinking: false, thinking_embedded: true };
    }
    const cleanLabel = label ? stripDefaultMarkers(label).slice(0, 120) : "";
    const existing = byId.get(id);
    if (!existing) {
      if (catalog.length >= 200) return;
      const entry = {
        id,
        ...(cleanLabel ? { label: cleanLabel } : {}),
        ...(nextOpts ? { options: nextOpts } : {}),
        ...(defaults && typeof defaults === "object" ? { defaults: { ...defaults } } : {}),
      };
      byId.set(id, entry);
      catalog.push(entry);
      return;
    }
    if (cleanLabel && !existing.label) existing.label = cleanLabel;
    if (nextOpts) existing.options = { ...(existing.options || {}), ...nextOpts };
    if (defaults && typeof defaults === "object" && !existing.defaults) existing.defaults = { ...defaults };
  };

  const joined = lines.join("\n").trim();
  if (joined.startsWith("[") || joined.startsWith("{")) {
    try {
      const parsed = JSON.parse(joined);
      const explicitDef = extractModelCandidate(
        parsed?.default_model || parsed?.defaultModel || parsed?.default || ""
      );
      if (explicitDef) detectedModel = explicitDef;
      const arr = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.models)
          ? parsed.models
          : Array.isArray(parsed?.data)
            ? parsed.data
            : [];
      if (arr.length > 0) {
        for (const item of arr) {
          if (typeof item === "string") {
            pushEntry(item);
          } else if (item && typeof item === "object") {
            pushEntry(item.id || item.model || item.name || "", {
              label: item.label || item.displayName || "",
              options: item.options,
              defaults: item.defaults,
              isDefault: Boolean(item.default || item.isDefault),
            });
          }
        }
        return {
          models: catalog.map((m) => m.id),
          model_catalog: catalog,
          detected_model: detectedModel,
          authoritative: catalog.length > 0,
        };
      }
    } catch {}
  }

  const starLineCount = lines.filter((l) => /^\*\s+/.test(l)).length;
  const hasNonStarContent = lines.some(
    (l) =>
      !/^\*\s+/.test(l) &&
      !/^[-=+─│┌┐└┘├┤┬┴┼*#\s]+$/.test(l) &&
      !l.startsWith("#") &&
      !SPINNER_NOISE_RE.test(l) &&
      !/^default\s+model\s*:/i.test(l) &&
      !/^available\s+models\s*:?$/i.test(l)
  );
  // 仅当整段输出里恰好只有 1 行以 "* " 开头且同时存在其他非星号模型行时，才视为默认模型标记，
  // 避免普通 Markdown 星号项目符号列表被误判为默认模型。
  const allowStarAsDefault = starLineCount === 1 && hasNonStarContent;

  let modelColIdx = -1;
  let thinkingColIdx = -1;
  let labelColIdx = -1;
  for (const line of lines) {
    if (!line || /^[-=+─│┌┐└┘├┤┬┴┼*#\s]+$/.test(line) || line.startsWith("#")) continue;
    if (SPINNER_NOISE_RE.test(line)) continue;

    // 识别形如 "Default model: grok-4" 的默认模型行
    const defLineMatch = /^default\s+model\s*:\s*(\S+)/i.exec(line);
    if (defLineMatch) {
      const cand = extractModelCandidate(defLineMatch[1]);
      if (cand) {
        detectedModel = cand;
        pushEntry(cand, { isDefault: true });
      }
      continue;
    }

    const isStarMarked = /^\*\s+/.test(line) && allowStarAsDefault;
    const isDefaultTagged = isStarMarked || /\((?:default|current)\)|\[default\]/i.test(line) || /\s+\*$/.test(line);

    // 表格输出（竖线分列或双空格/制表符分列）先探测模型列与 thinking 列，再取对应列。
    if (line.includes("|") || line.includes("│")) {
      const cells = line.split(/[|│]/).map((c) => c.trim()).filter(Boolean);
      if (!cells.length) continue;
      if (cells.every((c) => /^[-:]+$/.test(c))) continue;
      const hdrIdx = cells.findIndex((c) => /^(model|id|model[_\s-]?id)$/i.test(c));
      if (hdrIdx >= 0 && cells.some((c) => /^(provider|context|thinking|reasoning|name|label|description)$/i.test(c))) {
        modelColIdx = hdrIdx;
        thinkingColIdx = cells.findIndex((c) => /^(thinking|reasoning)$/i.test(c));
        labelColIdx = cells.findIndex((c) => /^(label|name|description)$/i.test(c));
        continue;
      }
      const targetCell = modelColIdx >= 0 && cells[modelColIdx] !== undefined ? cells[modelColIdx] : cells[0];
      const thinkingOpt = thinkingColIdx >= 0 ? parseThinkingCellOption(cells[thinkingColIdx]) : null;
      const labelText = labelColIdx >= 0 && labelColIdx !== modelColIdx ? cells[labelColIdx] || "" : "";
      pushEntry(targetCell.split(/\s+/)[0], {
        label: labelText,
        options: thinkingOpt,
        isDefault: isDefaultTagged,
      });
      continue;
    }

    const stripped = line.replace(/^[-*•]\s+/, "");
    const cols = stripped.split(/\s{2,}|\t+/).map((c) => c.trim()).filter(Boolean);
    if (cols.length >= 2) {
      const hdrIdx = cols.findIndex((c) => /^(model|id|model[_\s-]?id)$/i.test(c));
      if (hdrIdx >= 0 && cols.some((c) => /^(provider|context|thinking|reasoning|name|label|description)$/i.test(c))) {
        modelColIdx = hdrIdx;
        thinkingColIdx = cols.findIndex((c) => /^(thinking|reasoning)$/i.test(c));
        labelColIdx = cols.findIndex((c) => /^(label|name|description)$/i.test(c));
        continue;
      }
      if (modelColIdx >= 0) {
        const targetCell = cols[modelColIdx] !== undefined ? cols[modelColIdx] : cols[0];
        const thinkingOpt = thinkingColIdx >= 0 ? parseThinkingCellOption(cols[thinkingColIdx]) : null;
        const labelText = labelColIdx >= 0 && labelColIdx !== modelColIdx ? cols[labelColIdx] || "" : "";
        pushEntry(targetCell.split(/\s+/)[0], {
          label: labelText,
          options: thinkingOpt,
          isDefault: isDefaultTagged,
        });
      } else {
        // 如 agy models 输出 "id\tlabel" 或 "id   label"
        const firstTok = stripDefaultMarkers(cols[0]).split(/\s+/)[0];
        const labelText = cols[1] && !/^\((?:default|current)\)$/i.test(cols[1]) ? cols[1] : "";
        pushEntry(firstTok, {
          label: labelText,
          isDefault: isDefaultTagged,
        });
      }
      continue;
    }

    const parts = stripped.split(/\s+/);
    if (parts.length === 1) {
      pushEntry(parts[0], { isDefault: isDefaultTagged });
      continue;
    }
    const dashMatch = /^\s*[-–—]\s+(.+)$/.exec(stripped.slice(parts[0].length));
    // 形如 "claude-4-sonnet - description" 或首 token 明显是模型标识符的行才采集，避免误采自然语言提示。
    if (dashMatch || /[-_./:@0-9]/.test(parts[0])) {
      pushEntry(parts[0], {
        label: dashMatch ? dashMatch[1] : "",
        isDefault: isDefaultTagged,
      });
    }
  }

  return {
    models: catalog.map((m) => m.id),
    model_catalog: catalog,
    detected_model: detectedModel,
    authoritative: catalog.length > 0,
  };
}

// 企业版把账号产品配置缓存在 ~/.cli/local_storage/entry_<hash>.info，哈希会变，只认这个文件名形状。
const CODEBUDDY_SNAPSHOT_RE = /^entry_[0-9a-f]+\.info$/i;
const CODEBUDDY_SNAPSHOT_MAX_BYTES = 2 * 1024 * 1024;

function safeCodebuddyModelLabel(name, id) {
  const s = String(name || "").replace(/\s+/g, " ").trim();
  if (!s || s === id || s.length > 80) return "";
  if (!/^[\p{L}\p{N} ._()+\-]{1,80}$/u.test(s)) return "";
  return s;
}

function codebuddyModelArrayScore(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return 0;
  let n = 0;
  for (const item of arr) {
    if (!item || typeof item !== "object" || typeof item.id !== "string" || !item.id.trim()) continue;
    if (item.reasoning || typeof item.name === "string" || item.supportsReasoning != null || Array.isArray(item.tags)) {
      n += 1;
    }
  }
  return n > 0 ? n : 0;
}

// 只沿着「数组 / data / models」找账号模型表，避免把快照里的其它配置收进来。
function extractCodebuddyModelArray(parsed) {
  const candidates = [];
  const consider = (node, ts, depth) => {
    if (!node || typeof node !== "object" || depth > 5) return;
    if (Array.isArray(node)) {
      const score = codebuddyModelArrayScore(node);
      if (score) {
        candidates.push({ score, ts, models: node });
        return;
      }
      for (const item of node) consider(item, ts, depth + 1);
      return;
    }
    const nextTs = typeof node.ts === "number" && Number.isFinite(node.ts) ? node.ts : ts;
    if (node.data) consider(node.data, nextTs, depth + 1);
    if (Array.isArray(node.models)) {
      const score = codebuddyModelArrayScore(node.models);
      if (score) candidates.push({ score, ts: nextTs, models: node.models });
    }
  };
  consider(parsed, 0, 0);
  candidates.sort((a, b) => b.score - a.score || b.ts - a.ts);
  return candidates[0] ? { ts: candidates[0].ts, models: candidates[0].models } : null;
}

// supportedEfforts 是精确档位；空数组表示没有多档。没有这份声明时才视为未知。
function classifyCodebuddyReasoning(model) {
  const reasoning = model?.reasoning && typeof model.reasoning === "object" && !Array.isArray(model.reasoning)
    ? model.reasoning
    : null;
  if (reasoning && Array.isArray(reasoning.supportedEfforts)) {
    const efforts = [];
    const seen = new Set();
    for (const raw of reasoning.supportedEfforts) {
      const id = normalizeThinkingLevel(typeof raw === "string" ? raw : "", { strict: false });
      if (!id || seen.has(id)) continue;
      seen.add(id);
      efforts.push(id);
    }
    return { kind: "exact", efforts };
  }
  if (!reasoning || model.supportsReasoning === false) return { kind: "none", efforts: [] };
  return { kind: "unknown", efforts: [] };
}

function parseAmpModelsCatalog(stdout) {
  const empty = { models: [], model_catalog: [], detected_model: "", authoritative: false };
  const rawLines = String(stdout || "").replace(/\r\n/g, "\n").split("\n");
  const catalog = [];
  const seen = new Set();
  for (const rawLine of rawLines) {
    const segment = rawLine.includes("\r") ? rawLine.split("\r").pop() : rawLine;
    const clean = String(segment || "")
      .replace(OSC_ESCAPE_RE, "")
      .replace(ANSI_ESCAPE_RE, "")
      .trim();
    if (!clean || SPINNER_NOISE_RE.test(clean)) continue;
    // 跳过供应商暂停不可用条目及其折行描述
    if (/\[Unavailable:/i.test(clean)) continue;
    const stripped = clean.replace(/^[-*•]\s+/, "");
    const cols = stripped.split(/\s{2,}|\t+/).map((c) => c.trim()).filter(Boolean);
    const idToken = cols.length >= 1 ? cols[0].split(/\s+/)[0] : "";
    // amp --model 接受 <provider>/<name> 格式，严格要求含 / 避免误采折行说明文字
    if (!idToken || !idToken.includes("/")) continue;
    const id = extractModelCandidate(idToken);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const rawDesc = cols.length >= 2 ? cols.slice(1).join(" ") : "";
    const labelPart = rawDesc.split(/\s+·\s+/)[0]?.trim() || "";
    const label = stripDefaultMarkers(labelPart).slice(0, 120);
    catalog.push({ id, ...(label && label !== id ? { label } : {}) });
    if (catalog.length >= 200) break;
  }
  if (!catalog.length) return empty;
  return {
    models: catalog.map((m) => m.id),
    model_catalog: catalog,
    detected_model: "",
    authoritative: true,
  };
}

function parseDroidExecHelpCatalog(stdout, spec = null) {
  const empty = { models: [], model_catalog: [], detected_model: "", authoritative: false };
  const rawLines = String(stdout || "").replace(/\r\n/g, "\n").split("\n");
  const catalog = [];
  const byId = new Map();
  const byLabel = new Map();
  let detectedModel = "";
  let section = "";

  const register = (rawId, rawLabel = "") => {
    const id = extractModelCandidate(rawId);
    if (!id || byId.has(id)) return null;
    const isDefault = /\(default\)/i.test(rawLabel);
    const cleanLabel = stripDefaultMarkers(rawLabel).replace(/\s*\[Deprecated\]\s*/gi, " ").replace(/\s+/g, " ").trim().slice(0, 120);
    const entry = { id, ...(cleanLabel && cleanLabel !== id ? { label: cleanLabel } : {}) };
    byId.set(id, entry);
    catalog.push(entry);
    if (cleanLabel) byLabel.set(cleanLabel.toLowerCase(), entry);
    if (isDefault && !detectedModel) detectedModel = id;
    return entry;
  };

  for (const rawLine of rawLines) {
    const line = String(rawLine || "").replace(OSC_ESCAPE_RE, "").replace(ANSI_ESCAPE_RE, "");
    const trimmed = line.trim();
    if (/^Available Models:\s*$/i.test(trimmed)) {
      section = "available";
      continue;
    }
    if (/^Custom Models:\s*$/i.test(trimmed)) {
      section = "custom";
      continue;
    }
    if (/^Model details:\s*$/i.test(trimmed)) {
      section = "details";
      continue;
    }
    if (!trimmed) {
      if (section === "details") section = "";
      continue;
    }
    if (!/^\s/.test(line)) {
      section = "";
      continue;
    }

    if (section === "available" || section === "custom") {
      if (section === "available" && /\[Deprecated\]/i.test(trimmed)) continue;
      const m = /^(\S+)(?:\s{2,}|\t+)(.+)$/.exec(trimmed) || /^(\S+)\s+(.+)$/.exec(trimmed);
      if (!m) continue;
      const rawId = m[1].trim();
      if (rawId.toLowerCase() === "auto") continue;
      register(rawId, m[2].trim());
      if (catalog.length >= 200) break;
      continue;
    }

    if (section === "details") {
      const dm = /^-\s+([^:]+):\s*supports reasoning:\s*(Yes|No)(?:;\s*supported:\s*\[([^\]]*)\])?/i.exec(trimmed);
      if (!dm) continue;
      const labelKey = dm[1].replace(/\s*\[Deprecated\]\s*/gi, " ").replace(/\s+/g, " ").trim().toLowerCase();
      const entry = byLabel.get(labelKey);
      if (!entry) continue;
      if (dm[2].toLowerCase() === "no") {
        entry.options = { ...(entry.options || {}), thinking: false };
        continue;
      }
      const rawLevels = String(dm[3] || "")
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s && s.toLowerCase() !== "none");
      const values = codebuddyDeclaredThinkingValues(spec, rawLevels);
      if (values.length > 0) entry.thinking_values = values;
    }
  }

  if (!catalog.length) return empty;
  return {
    models: catalog.map((m) => m.id),
    model_catalog: catalog,
    detected_model: detectedModel,
    authoritative: true,
  };
}

function readCodebuddyEnterpriseModelFacts(homeDir, fsImpl = fs, dotDir = ".cli") {
  const facts = new Map();
  const dir = path.join(String(homeDir || ""), dotDir, "local_storage");
  let names = [];
  try {
    names = fsImpl.readdirSync(dir);
  } catch {
    return facts;
  }
  let best = null;
  for (const name of names) {
    if (typeof name !== "string" || !CODEBUDDY_SNAPSHOT_RE.test(name)) continue;
    const full = path.join(dir, name);
    let st;
    try {
      st = fsImpl.lstatSync(full);
    } catch {
      continue;
    }
    if (!st?.isFile?.() || st.isSymbolicLink?.() || Number(st.size) > CODEBUDDY_SNAPSHOT_MAX_BYTES) continue;
    let parsed;
    try {
      parsed = JSON.parse(fsImpl.readFileSync(full, "utf8"));
    } catch {
      continue;
    }
    const found = extractCodebuddyModelArray(parsed);
    if (!found) continue;
    const mtime = Number(st.mtimeMs) || 0;
    if (!best || mtime > best.mtime || (mtime === best.mtime && found.ts > best.ts)) {
      best = { mtime, ts: found.ts, models: found.models };
    }
  }
  if (!best) return facts;
  for (const model of best.models) {
    const id = extractModelCandidate(model?.id);
    if (!id || facts.has(id)) continue;
    const label = safeCodebuddyModelLabel(model?.name, id);
    facts.set(id, { label, ...classifyCodebuddyReasoning(model) });
  }
  return facts;
}

function codebuddyDeclaredThinkingValues(spec, efforts) {
  const order = Array.isArray(spec?.thinking?.levels) && spec.thinking.levels.length
    ? spec.thinking.levels.map((level) => String(level || "").trim()).filter(Boolean)
    : ["minimal", "low", "medium", "high", "xhigh", "max"];
  const labels = spec?.thinking?.labels && typeof spec.thinking.labels === "object" ? spec.thinking.labels : {};
  const allow = new Set(efforts);
  const values = [];
  const seen = new Set();
  const push = (id) => {
    const norm = normalizeThinkingLevel(id, { strict: false });
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    const label = String(labels[norm] || "").trim();
    values.push(label ? { id: norm, label } : { id: norm });
  };
  for (const id of order) {
    if (allow.has(id)) push(id);
  }
  for (const id of efforts) {
    if (!seen.has(id)) push(id);
  }
  return values;
}

// 只认帮助里 “Currently supported: (...)” 这一段。这是 CLI 自己向账号要到的模型 ID。
function parseCodebuddyEnterpriseHelpCatalog(stdout) {
  const empty = { models: [], model_catalog: [], detected_model: "", authoritative: false };
  const text = String(stdout || "");
  const re = /Currently supported:\s*\(([^)]*)\)/g;
  let last = null;
  let match;
  while ((match = re.exec(text))) last = match;
  if (!last) return empty;
  const catalog = [];
  const seen = new Set();
  for (const part of last[1].split(",")) {
    const id = extractModelCandidate(part);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    catalog.push({ id });
    if (catalog.length >= 200) break;
  }
  if (!catalog.length) return empty;
  return {
    models: catalog.map((item) => item.id),
    model_catalog: catalog,
    detected_model: "",
    authoritative: true,
  };
}

// 模型 ID 已由共用探测拿到。这里只按 T3 的做法，把快照里该模型自己的档位写进目录项。
// 快照没声明的模型留空，后面仍盖上清单里的同一套档位。
function attachCodebuddyEnterpriseThinking(parsed, spec, homeDir, fsImpl) {
  if (!parsed?.authoritative || !Array.isArray(parsed.model_catalog)) return parsed;
  const dotDir = spec?.key === "codebuddy" ? ".codebuddy" : ".cli";
  const facts = readCodebuddyEnterpriseModelFacts(homeDir, fsImpl, dotDir);
  for (const entry of parsed.model_catalog) {
    const fact = facts.get(entry.id);
    if (fact?.label && !entry.label) entry.label = fact.label;
    if (!fact || fact.kind === "unknown") continue;
    if (fact.kind === "exact" && fact.efforts.length) {
      entry.thinking_values = codebuddyDeclaredThinkingValues(spec, fact.efforts);
      continue;
    }
    entry.options = { ...(entry.options || {}), thinking: false };
  }
  const detected = detectDefaultModel(spec?.key || "cli", homeDir);
  if (detected && parsed.models.includes(detected)) parsed.detected_model = detected;
  return parsed;
}

function resolveAgyDetectedModelFromSettings(parsed, homeDir, env) {
  if (!parsed?.authoritative || parsed.detected_model || !Array.isArray(parsed.model_catalog)) return "";
  const settings = readAgySettings(homeDir, env);
  const raw = typeof settings?.model === "string" ? settings.model.trim() : "";
  if (!raw) return "";
  const byId = parsed.model_catalog.find((m) => m.id === raw);
  if (byId) return byId.id;
  const rawLower = raw.toLowerCase();
  const byLabel = parsed.model_catalog.find((m) => String(m.label || "").trim().toLowerCase() === rawLower);
  return byLabel ? byLabel.id : "";
}

// 默认 15s（上限 30s）：部分 CLI（如 agy models）需联网拉取目录，耗时常达 8~10s，4s 容易误超时。
const DEFAULT_PROBE_MODELS_TIMEOUT_MS = 15000;
const MAX_PROBE_MODELS_TIMEOUT_MS = 30000;

// 按需异步探测本地 CLI 的结构化模型目录；使用 execFile 避免 shell 注入，失败静默返回空非权威结构。
export async function probeCliModelCatalog(
  specOrKey,
  binPath = "",
  {
    timeoutMs = DEFAULT_PROBE_MODELS_TIMEOUT_MS,
    execFileFn = null,
    signal = null,
    env = process.env,
    homeDir = "",
    fsImpl = fs,
  } = {}
) {
  const empty = { models: [], model_catalog: [], detected_model: "", authoritative: false };
  try {
    if (signal?.aborted) return empty;
    const spec = typeof specOrKey === "string" ? findCliSpec(specOrKey) : specOrKey;
    if (!spec || !Array.isArray(spec.modelsCommand) || spec.modelsCommand.length === 0) {
      return empty;
    }
    const procEnv = buildProcEnv(env, process.platform);
    let resolvedBin = String(binPath || "").trim();
    if (resolvedBin.startsWith('"') && resolvedBin.endsWith('"') && resolvedBin.length >= 2) {
      resolvedBin = resolvedBin.slice(1, -1);
    }
    if (!resolvedBin) {
      // 查找可执行文件时优先尊重传入 env.PATH（避免 buildProcEnv 前置 /opt/homebrew/bin 遮蔽用户自定义或测试 PATH）
      resolvedBin = resolveSpecBinary(spec, (name) => whichBinary(name, { env })) || "";
    }
    if (!resolvedBin) return empty;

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
    const execTarget = nodeShim ? nodeShim.node : isWinBatch ? (procEnv.ComSpec || "cmd.exe") : resolvedBin;
    const execArgs = nodeShim ? [...nodeShim.args, ...args] : isWinBatch ? ["/d", "/c", resolvedBin, ...args] : args;

    const stdout = await new Promise((resolve) => {
      runner(
        execTarget,
        execArgs,
        {
          timeout,
          maxBuffer: 1024 * 1024,
          windowsHide: true,
          env: procEnv,
          ...(signal ? { signal } : {}),
        },
        (err, out) => {
          if (err) return resolve("");
          resolve(String(out || ""));
        }
      );
    });
    const parsed = parseCliModelCatalogStdout(stdout, spec);
    const hasExplicitHome = Boolean(String(homeDir || "").trim());
    const canReadLocalSettings = !useCustomRunner || hasExplicitHome;
    const home = hasExplicitHome ? String(homeDir).trim() : os.homedir();

    if (spec.acceptBinary === "codebuddy-enterprise" || spec.key === "codebuddy") {
      return attachCodebuddyEnterpriseThinking(parsed, spec, home, fsImpl || fs);
    }
    if (spec.key === "droid" && canReadLocalSettings) {
      const configured = detectConfiguredModels("droid", home, env);
      const detected = detectDefaultModel("droid", home, env);
      if (parsed.authoritative) {
        const seen = new Set(parsed.models);
        for (const id of configured) {
          if (!id || seen.has(id)) continue;
          seen.add(id);
          parsed.models.push(id);
          parsed.model_catalog.push({ id });
        }
        if (detected && seen.has(detected)) parsed.detected_model = detected;
        return parsed;
      }
      // 旧版 droid --help 不含 Available Models 时回退本机 settings.json 建议目录
      if (configured.length > 0 || detected) {
        const ids = [...new Set([detected, ...configured].filter(Boolean))];
        return {
          models: ids,
          model_catalog: ids.map((id) => ({ id })),
          detected_model: detected && ids.includes(detected) ? detected : "",
          authoritative: false,
          catalog_mode: "suggested",
        };
      }
      return parsed;
    }
    if (parsed.authoritative && !parsed.detected_model && canReadLocalSettings) {
      if (spec.key === "agy") {
        const agyDef = resolveAgyDetectedModelFromSettings(parsed, home, env);
        if (agyDef) parsed.detected_model = agyDef;
      } else {
        const detected = detectDefaultModel(spec.key, home, env);
        if (detected && parsed.models.includes(detected)) parsed.detected_model = detected;
      }
    }
    return parsed;
  } catch {
    return empty;
  }
}

// 兼容旧调用方：仅返回模型 ID 字符串列表。
export async function probeCliModels(
  specOrKey,
  binPath = "",
  opts = {}
) {
  const res = await probeCliModelCatalog(specOrKey, binPath, opts);
  return res.models;
}

export const VALID_CLI_OUTPUT_MODES = Object.freeze(new Set(["auto", "text", "json", "jsonl"]));

// 按本次实际模板解析输出格式：
// - 显式 output_mode 始终优先；
// - 未设置 output_mode 的历史 Claude 模板仍按旧格式（json）解析，禁止仅因目录默认改为 jsonl 就改变旧模板行为。
export function resolveWorkerOutputMode(worker, { commandTemplate = "", cliSpec = null } = {}) {
  const rawExplicit = String(worker?.output_mode || "").trim().toLowerCase();
  if (VALID_CLI_OUTPUT_MODES.has(rawExplicit)) return rawExplicit;
  const spec = cliSpec || resolveWorkerCliSpec(worker);
  const tpl = String(commandTemplate || worker?.command || "").trim();
  if (spec?.key === "claude") {
    if (/(?:^|\s)--output-format(?:=|\s+)stream-json(?:\s|$)/.test(tpl)) return "jsonl";
    return "json";
  }
  if (spec?.key === "codex") {
    if (/(?:^|\s)--(?:experimental-)?json(?:\s|$)/.test(tpl)) return "jsonl";
    return "auto";
  }
  return spec?.outputMode || "auto";
}

// 轻量只读 CLI 版本探测（用于 Codex 原生 --output-schema 兼容子集校验），失败或超时静默返回空串。
export async function probeCliVersion(
  binPath,
  { timeoutMs = 3000, execFileFn = null, env = process.env, signal = null } = {}
) {
  try {
    if (signal?.aborted) return "";
    let resolvedBin = String(binPath || "").trim();
    if (!resolvedBin) return "";
    if ((resolvedBin.startsWith('"') && resolvedBin.endsWith('"')) || (resolvedBin.startsWith("'") && resolvedBin.endsWith("'"))) {
      resolvedBin = resolvedBin.slice(1, -1);
    }
    const procEnv = buildProcEnv(env, process.platform);
    const useCustomRunner = typeof execFileFn === "function";
    const runner = useCustomRunner ? execFileFn : execFile;
    const isWinBatch = !useCustomRunner && process.platform === "win32" && /\.(?:cmd|bat)$/i.test(resolvedBin);
    const nodeShim = isWinBatch ? resolveNodeCmdShim(resolvedBin) : null;
    const execTarget = nodeShim ? nodeShim.node : isWinBatch ? (procEnv.ComSpec || "cmd.exe") : resolvedBin;
    const execArgs = nodeShim ? [...nodeShim.args, "--version"] : isWinBatch ? ["/d", "/c", resolvedBin, "--version"] : ["--version"];
    const timeout = Math.min(Math.max(Number(timeoutMs) || 3000, 300), 10000);
    return await new Promise((resolve) => {
      runner(
        execTarget,
        execArgs,
        {
          timeout,
          maxBuffer: 64 * 1024,
          windowsHide: true,
          env: procEnv,
          ...(signal ? { signal } : {}),
        },
        (err, stdout, stderr) => {
          if (err) return resolve("");
          const out = `${String(stdout || "")}\n${String(stderr || "")}`.trim();
          resolve(out.slice(0, 200));
        }
      );
    });
  } catch {
    return "";
  }
}

export function extractLeadingCommandToken(rawCmd) {
  const s = String(rawCmd || "").trim();
  if (!s) return null;
  const first = s[0];
  if (first === '"' || first === "'") {
    let i = 1;
    let unescaped = "";
    while (i < s.length) {
      const ch = s[i];
      // 双引号内仅对 \" 与 \\ 做转义，避免吞掉 Windows 路径中的 \Program Files\...\codex.exe 等反斜杠。
      if (first === '"' && ch === "\\" && i + 1 < s.length && (s[i + 1] === '"' || s[i + 1] === "\\")) {
        unescaped += s[i + 1];
        i += 2;
        continue;
      }
      if (ch === first) {
        return {
          rawToken: s.slice(0, i + 1),
          value: unescaped,
          rest: s.slice(i + 1),
        };
      }
      unescaped += ch;
      i += 1;
    }
    return null;
  }
  const wsIdx = s.search(/\s/);
  if (wsIdx < 0) return { rawToken: s, value: s, rest: "" };
  return { rawToken: s.slice(0, wsIdx), value: s.slice(0, wsIdx), rest: s.slice(wsIdx) };
}

function normalizeRestTemplate(rest) {
  return String(rest || "").replace(/\s+/g, " ").trim();
}

export function matchesSpecBinaryToken(tokenValue, spec) {
  const v = String(tokenValue || "").trim();
  if (!v || !spec) return false;
  if (v === "{bin}") return true;
  const normalized = v.replace(/\\/g, "/");
  const base = path.posix.basename(normalized).replace(/\.(?:exe|cmd|bat|com)$/i, "").toLowerCase();
  const candidates = Array.isArray(spec.bins) && spec.bins.length ? spec.bins : [spec.bin];
  return candidates.some((b) => String(b || "").trim().toLowerCase() === base);
}

function isWindowsStylePath(val) {
  const s = String(val || "");
  return /^[A-Za-z]:[\\/]/.test(s) || s.includes("\\");
}

export function normalizeBinaryEquality(a, b, { platform = process.platform } = {}) {
  const sa = String(a || "").trim();
  const sb = String(b || "").trim();
  if (platform === "win32" || isWindowsStylePath(sa) || isWindowsStylePath(sb)) {
    return sa.replace(/\\/g, "/").toLowerCase() === sb.replace(/\\/g, "/").toLowerCase();
  }
  return sa === sb;
}

// 严格判定 Worker 是否使用真实内置二进制与标准内置模板（新或旧版）：
// 防止对自定义包装脚本、bash/sh 解释器或手改模板误执行 --version 或误注入原生 Schema 参数。
export function isStandardBuiltinWorkerTemplate(
  worker,
  { commandTemplate = "", cliSpec = null, platform = process.platform } = {}
) {
  if (!worker || typeof worker !== "object") return { matched: false, reason: "invalid_worker" };
  if (isScriptWorker(worker) || String(worker.type || "").trim().toLowerCase() === "script") {
    return { matched: false, reason: "not_builtin" };
  }
  const spec = cliSpec || resolveWorkerCliSpec(worker);
  const legacy = spec ? LEGACY_CLI_TEMPLATES[spec.key] : null;
  if (!spec || !legacy) return { matched: false, reason: "not_builtin" };

  const cmdParts = extractLeadingCommandToken(worker.command);
  if (!cmdParts || !matchesSpecBinaryToken(cmdParts.value, spec)) {
    return { matched: false, reason: "binary_mismatch" };
  }
  const hasResume = Boolean(String(worker.resume_command || "").trim());
  const resumeParts = hasResume ? extractLeadingCommandToken(worker.resume_command) : null;
  if (hasResume) {
    if (!resumeParts || !matchesSpecBinaryToken(resumeParts.value, spec)) {
      return { matched: false, reason: "binary_mismatch" };
    }
    if (!normalizeBinaryEquality(cmdParts.value, resumeParts.value, { platform })) {
      return { matched: false, reason: "binary_mismatch" };
    }
  }

  const targetRaw = String(commandTemplate || worker.command || "").trim();
  const isResumeTarget = hasResume && normalizeRestTemplate(targetRaw) === normalizeRestTemplate(worker.resume_command);
  const targetParts = isResumeTarget ? resumeParts : cmdParts;
  if (!targetParts) return { matched: false, reason: "binary_mismatch" };
  const targetRest = normalizeRestTemplate(targetParts.rest);
  const newRest = normalizeRestTemplate((isResumeTarget ? spec.resumeCommand : spec.command).replace(/^\{bin\}/, ""));
  const legacyRest = normalizeRestTemplate((isResumeTarget ? legacy.resumeCommand : legacy.command).replace(/^\{bin\}/, ""));

  const matchesNew = targetRest === newRest;
  const matchesLegacy = targetRest === legacyRest;
  if (!matchesNew && !matchesLegacy) {
    return { matched: false, reason: "nonstandard_template" };
  }

  const rawOutputMode = Object.prototype.hasOwnProperty.call(worker, "output_mode") &&
    worker.output_mode !== undefined && worker.output_mode !== null
    ? String(worker.output_mode).trim().toLowerCase()
    : "";
  if (matchesNew && rawOutputMode && rawOutputMode !== spec.outputMode) {
    return { matched: false, reason: "output_mode_conflict" };
  }
  if (matchesLegacy && rawOutputMode && !legacy.allowedOutputModes.includes(rawOutputMode)) {
    return { matched: false, reason: "output_mode_conflict" };
  }

  return {
    matched: true,
    cliKey: spec.key,
    isLegacy: !matchesNew,
    binToken: targetParts.value,
    rawBinToken: targetParts.rawToken,
  };
}

function isPathMissing(filePath, fsImpl = fs) {
  try {
    // statSync 解引用软链：覆盖文件不存在与悬空软链，保留存在的非可执行文件/权限错误不改定位。
    fsImpl.statSync(filePath);
    return false;
  } catch (err) {
    return err?.code === "ENOENT" || err?.code === "ENOTDIR";
  }
}

function matchStandardBuiltinWorker(worker, { cliSpec = null, platform = process.platform } = {}) {
  const spec = cliSpec || resolveWorkerCliSpec(worker);
  if (!spec || (spec.key !== "codex" && spec.key !== "claude")) return null;
  const cmdMatch = isStandardBuiltinWorkerTemplate(worker, { commandTemplate: worker?.command, cliSpec: spec, platform });
  if (!cmdMatch.matched) return null;
  if (String(worker?.resume_command || "").trim()) {
    const resMatch = isStandardBuiltinWorkerTemplate(worker, { commandTemplate: worker.resume_command, cliSpec: spec, platform });
    if (!resMatch.matched) return null;
  }
  return { spec, cmdMatch };
}

// 统一解析确定内置 Codex/Claude 模板的可执行文件（同时校验 command 与 resume_command）：
// - 非内置、手改 resume、带分隔符相对路径（./codex）或仍存在但不可执行的绝对路径返回 null，交由原 spawn 处理；
// - 有效路径原样保留（source: "configured"），绝不查别处；
// - 仅确定缺失的绝对路径（ENOENT/ENOTDIR）及裸名/{bin} 经 resolveSpecBinary/whichBinary 解析。
export function resolveBuiltinCliBinary(
  worker,
  { cliSpec = null, env = process.env, homeDir = os.homedir(), platform = process.platform, fsImpl = fs, whichFn = null } = {}
) {
  const hit = matchStandardBuiltinWorker(worker, { cliSpec, platform });
  if (!hit) return null;
  const { spec, cmdMatch } = hit;
  const isWin = platform === "win32";
  const pApi = isWin ? path.win32 : path.posix;
  const effectiveWhich = typeof whichFn === "function" ? whichFn : (name) => whichBinary(name, { env, homeDir, platform, fsImpl });
  const rawBin = String(cmdMatch.binToken || "").trim();
  const isPlaceholder = !rawBin || rawBin === "{bin}";
  const expanded = isPlaceholder ? rawBin : expandHomePath(rawBin, homeDir, isWin);
  const hasDirSep = !isPlaceholder && (expanded.includes("/") || (isWin && expanded.includes("\\")));
  if (hasDirSep && !pApi.isAbsolute(expanded)) return null;

  if (!hasDirSep) {
    const resolvedBin = (isPlaceholder ? "" : effectiveWhich(expanded)) || resolveSpecBinary(spec, effectiveWhich, fsImpl) || "";
    return { resolvedBin, source: resolvedBin ? "resolved" : "missing", stalePath: false, relocated: false };
  }
  const directHit = effectiveWhich(expanded) || "";
  if (directHit) {
    return { resolvedBin: directHit, source: "configured", stalePath: false, relocated: false };
  }
  if (!isPathMissing(expanded, fsImpl)) return null;
  const resolvedBin = resolveSpecBinary(spec, effectiveWhich, fsImpl) || "";
  return { resolvedBin, source: resolvedBin ? "resolved" : "missing", stalePath: true, relocated: Boolean(resolvedBin) };
}

// 仅替换模板的首个可执行 token，逐字节保留后续参数与引号格式。
export function applyResolvedBuiltinBinary(commandTemplate, resolvedBin, { platform = process.platform } = {}) {
  const tpl = String(commandTemplate || "");
  const bin = String(resolvedBin || "").trim();
  if (!tpl || !bin) return tpl;
  const parts = extractLeadingCommandToken(tpl);
  if (!parts) return tpl;
  return `${quoteCliPathToken(bin, platform === "win32")}${parts.rest}`;
}

function formatTemplateWithBinary(template, rawBinToken) {
  const tpl = String(template || "");
  if (!tpl) return "";
  return tpl.replace(/\{bin\}/g, () => rawBinToken);
}

export function computeWorkerTemplateFingerprint(worker) {
  const hasOutputMode = Boolean(
    worker && typeof worker === "object" && Object.prototype.hasOwnProperty.call(worker, "output_mode")
  );
  const payload = JSON.stringify({
    key: String(worker?.key || ""),
    command: String(worker?.command || ""),
    resume_command: String(worker?.resume_command || ""),
    has_output_mode: hasOutputMode,
    output_mode: hasOutputMode ? worker.output_mode : null,
  });
  return crypto.createHash("sha256").update(payload, "utf8").digest("hex");
}

// 预览单个 Worker 是否可安全从旧版内置模板升级到新版模板；任何手改、二进制不一致或 output_mode 冲突一律跳过。
export function planWorkerTemplateUpgrade(worker, { env = process.env, platform = process.platform } = {}) {
  if (!worker || typeof worker !== "object" || !worker.key) {
    return { status: "skipped", reason: "invalid_worker", changed: false };
  }
  const key = String(worker.key);
  const expectedFingerprint = computeWorkerTemplateFingerprint(worker);
  if (isScriptWorker(worker) || String(worker.type || "").trim().toLowerCase() === "script") {
    return { key, status: "skipped", reason: "not_upgradable_builtin", expected_fingerprint: expectedFingerprint, changed: false };
  }
  const spec = resolveWorkerCliSpec(worker);
  const legacy = spec ? LEGACY_CLI_TEMPLATES[spec.key] : null;
  if (!spec || !legacy) {
    return { key, status: "skipped", reason: "not_upgradable_builtin", expected_fingerprint: expectedFingerprint, changed: false };
  }
  if (isLegacyCliTemplatesEnabled(env)) {
    return { key, status: "skipped", reason: "new_templates_disabled", expected_fingerprint: expectedFingerprint, changed: false };
  }

  const hasOutputMode = Object.prototype.hasOwnProperty.call(worker, "output_mode");
  const rawOutputMode = hasOutputMode && worker.output_mode !== undefined && worker.output_mode !== null
    ? String(worker.output_mode).trim().toLowerCase()
    : "";
  const cmdParts = extractLeadingCommandToken(worker.command);
  const resumeParts = extractLeadingCommandToken(worker.resume_command);
  const cmdRest = cmdParts ? normalizeRestTemplate(cmdParts.rest) : "";
  const resumeRest = resumeParts ? normalizeRestTemplate(resumeParts.rest) : "";
  const legacyCmdRest = normalizeRestTemplate(legacy.command.replace(/^\{bin\}/, ""));
  const legacyResumeRest = normalizeRestTemplate(legacy.resumeCommand.replace(/^\{bin\}/, ""));
  const newCmdRest = normalizeRestTemplate(spec.command.replace(/^\{bin\}/, ""));
  const newResumeRest = normalizeRestTemplate(spec.resumeCommand.replace(/^\{bin\}/, ""));

  const currentSnapshot = {
    command: String(worker.command || ""),
    resume_command: String(worker.resume_command || ""),
    output_mode: hasOutputMode ? (worker.output_mode ?? "") : null,
  };

  if (!cmdParts || !matchesSpecBinaryToken(cmdParts.value, spec)) {
    return {
      key,
      cli_key: spec.key,
      status: "skipped",
      reason: "binary_mismatch",
      expected_fingerprint: expectedFingerprint,
      current: currentSnapshot,
      changed: false,
    };
  }
  if (!resumeParts || !matchesSpecBinaryToken(resumeParts.value, spec)) {
    return {
      key,
      cli_key: spec.key,
      status: "skipped",
      reason: "binary_mismatch",
      expected_fingerprint: expectedFingerprint,
      current: currentSnapshot,
      changed: false,
    };
  }
  if (!normalizeBinaryEquality(cmdParts.value, resumeParts.value, { platform })) {
    return {
      key,
      cli_key: spec.key,
      status: "skipped",
      reason: "binary_mismatch",
      expected_fingerprint: expectedFingerprint,
      current: currentSnapshot,
      changed: false,
    };
  }

  const matchesNewCmd = cmdRest === newCmdRest && resumeRest === newResumeRest;
  if (matchesNewCmd) {
    if (rawOutputMode && rawOutputMode !== spec.outputMode) {
      return {
        key,
        cli_key: spec.key,
        status: "skipped",
        reason: "output_mode_conflict",
        expected_fingerprint: expectedFingerprint,
        current: currentSnapshot,
        changed: false,
      };
    }
    if (rawOutputMode === spec.outputMode) {
      return {
        key,
        cli_key: spec.key,
        status: "already_upgraded",
        reason: "already_upgraded",
        expected_fingerprint: expectedFingerprint,
        current: currentSnapshot,
        binary: cmdParts.value,
        changed: false,
      };
    }
    return {
      key,
      cli_key: spec.key,
      status: "upgrade_available",
      reason: "missing_output_mode",
      expected_fingerprint: expectedFingerprint,
      binary: cmdParts.value,
      current: currentSnapshot,
      next: {
        command: String(worker.command || ""),
        resume_command: String(worker.resume_command || ""),
        output_mode: spec.outputMode,
      },
      changed_fields: ["output_mode"],
      changed: true,
    };
  }

  const matchesLegacyCmd = cmdRest === legacyCmdRest && resumeRest === legacyResumeRest;
  if (!matchesLegacyCmd) {
    return {
      key,
      cli_key: spec.key,
      status: "skipped",
      reason: "hand_edited",
      expected_fingerprint: expectedFingerprint,
      current: currentSnapshot,
      changed: false,
    };
  }

  if (rawOutputMode && !legacy.allowedOutputModes.includes(rawOutputMode)) {
    return {
      key,
      cli_key: spec.key,
      status: "skipped",
      reason: "output_mode_conflict",
      expected_fingerprint: expectedFingerprint,
      current: currentSnapshot,
      changed: false,
    };
  }

  const nextCommand = formatTemplateWithBinary(spec.command, cmdParts.rawToken);
  const nextResumeCommand = formatTemplateWithBinary(spec.resumeCommand, resumeParts.rawToken);
  const nextOutputMode = spec.outputMode;
  const changedFields = [];
  if (nextCommand !== currentSnapshot.command) changedFields.push("command");
  if (nextResumeCommand !== currentSnapshot.resume_command) changedFields.push("resume_command");
  if (!hasOutputMode || rawOutputMode !== nextOutputMode) changedFields.push("output_mode");

  return {
    key,
    cli_key: spec.key,
    status: "upgrade_available",
    reason: "legacy_template_matched",
    expected_fingerprint: expectedFingerprint,
    binary: cmdParts.value,
    current: currentSnapshot,
    next: {
      command: nextCommand,
      resume_command: nextResumeCommand,
      output_mode: nextOutputMode,
    },
    changed_fields: changedFields,
    changed: changedFields.length > 0,
  };
}

const MAX_TEMPLATE_MIGRATION_RECORDS = 50;

function recordTemplateMigration(configDir, record, { fsImpl = fs } = {}) {
  try {
    const migPath = path.resolve(configDir, "template-migrations.json");
    let prev = [];
    try {
      const parsed = JSON.parse(fsImpl.readFileSync(migPath, "utf8"));
      if (Array.isArray(parsed)) prev = parsed;
    } catch {}
    const next = [...prev, record].slice(-MAX_TEMPLATE_MIGRATION_RECORDS);
    writeJsonAtomic(migPath, next, 0o600, { fsImpl });
  } catch {
    // 迁移记录落盘失败不影响已原子提交的 workers.json。
  }
}

// 写前重读、核对指纹并原子升级单个 Worker 的内置模板字段；保留开关、工作区、审批、模型、环境、热池与原二进制路径。
export function applyWorkerTemplateUpgrade(
  configDir,
  workerKey,
  { expectedFingerprint = "", dryRun = false, env = process.env, platform = process.platform, fsImpl = fs, now = Date.now() } = {}
) {
  const targetKey = String(workerKey || "").trim();
  if (!targetKey) {
    return { ok: false, status: "skipped", reason: "missing_worker_key", changed: false };
  }
  const expectedFp = String(expectedFingerprint || "").trim();

  if (dryRun) {
    let workers = [];
    try {
      const parsed = JSON.parse(fsImpl.readFileSync(path.resolve(configDir, "workers.json"), "utf8"));
      workers = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.workers) ? parsed.workers : [];
    } catch {
      return { ok: false, status: "skipped", reason: "worker_not_found", changed: false };
    }
    const existing = workers.find((w) => w && w.key === targetKey);
    if (!existing) {
      return { ok: false, status: "skipped", reason: "worker_not_found", changed: false };
    }
    const plan = planWorkerTemplateUpgrade(existing, { env, platform });
    if (expectedFp && plan.expected_fingerprint !== expectedFp) {
      return { ok: true, dry_run: true, ...plan, status: "skipped", reason: "concurrent_modification", changed: false };
    }
    return { ok: true, dry_run: true, ...plan };
  }

  let finalPlan = null;
  let migrationRecord = null;
  const mutated = mutateWorkersJson(
    configDir,
    (workers) => {
      const idx = workers.findIndex((w) => w && w.key === targetKey);
      if (idx < 0) {
        finalPlan = { key: targetKey, status: "skipped", reason: "worker_not_found", changed: false };
        return { abort: true, ...finalPlan };
      }
      const existing = workers[idx];
      const currentFp = computeWorkerTemplateFingerprint(existing);
      if (expectedFp && currentFp !== expectedFp) {
        finalPlan = {
          key: targetKey,
          status: "skipped",
          reason: "concurrent_modification",
          expected_fingerprint: currentFp,
          changed: false,
        };
        return { abort: true, ...finalPlan };
      }
      const plan = planWorkerTemplateUpgrade(existing, { env, platform });
      if (plan.status !== "upgrade_available" || !plan.next) {
        finalPlan = { ...plan, changed: false };
        return { abort: true, ...finalPlan };
      }
      const hasPrevOutputMode = Object.prototype.hasOwnProperty.call(existing, "output_mode");
      migrationRecord = {
        key: targetKey,
        cli_key: plan.cli_key,
        upgraded_at: now,
        from: {
          command: existing.command,
          resume_command: existing.resume_command,
          has_output_mode: hasPrevOutputMode,
          ...(hasPrevOutputMode ? { output_mode: existing.output_mode } : {}),
        },
        to: { ...plan.next },
      };
      // 仅替换匹配模板字段，其余个性化配置原样保留。
      workers[idx] = {
        ...existing,
        command: plan.next.command,
        resume_command: plan.next.resume_command,
        output_mode: plan.next.output_mode,
      };
      finalPlan = {
        ...plan,
        status: "upgraded",
        changed: true,
        new_fingerprint: computeWorkerTemplateFingerprint(workers[idx]),
      };
      return workers;
    },
    { fsImpl }
  );

  if (mutated.changed && migrationRecord) {
    recordTemplateMigration(configDir, migrationRecord, { fsImpl });
  }
  return {
    ok: finalPlan?.reason !== "worker_not_found",
    dry_run: false,
    ...(finalPlan || { key: targetKey, status: "skipped", reason: "unknown", changed: false }),
    ...(migrationRecord ? { migration_record: migrationRecord } : {}),
  };
}

export function discoverLocalWorkers({
  whichFn = whichBinary,
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
  fsImpl = fs,
} = {}) {
  const effectiveWhich =
    whichFn === whichBinary
      ? (bin) => whichBinary(bin, { env, homeDir, platform })
      : whichFn;
  const useLegacyTemplates = isLegacyCliTemplatesEnabled(env);
  const found = [];
  for (const spec of KNOWN_CLIS) {
    const binPath = resolveSpecBinary(spec, effectiveWhich, fsImpl);
    if (!binPath || !binaryAccepted(spec, binPath, fsImpl)) continue;
    const legacyTpl = useLegacyTemplates ? LEGACY_CLI_TEMPLATES[spec.key] : null;
    const effectiveCommand = legacyTpl ? legacyTpl.command : spec.command;
    const effectiveResume = legacyTpl ? legacyTpl.resumeCommand : spec.resumeCommand;
    const effectiveOutputMode = legacyTpl ? legacyTpl.outputMode : spec.outputMode;
    const detectedModel = detectDefaultModel(spec.key, homeDir, env);
    const detectedThinking = detectDefaultThinking(spec.key, homeDir, env);
    const configuredModels = detectConfiguredModels(spec.key, homeDir, env);
    const models = [
      ...new Set(
        [detectedModel, ...configuredModels, ...(spec.defaultModels || [])]
          .map((m) => String(m || "").trim())
          .filter(Boolean)
      ),
    ];
    const thinking = spec.thinking
      ? {
          ...spec.thinking,
          levels: Array.isArray(spec.thinking.levels) ? [...spec.thinking.levels] : [],
        }
      : { mode: "none", levels: [] };
    const resolvedWorkerCwd = spec.defaultCwd
      ? expandWorkerCwdPath(spec.defaultCwd, { homeDir, platform, env, specKey: spec.key })
      : "";
    found.push({
      key: spec.key,
      name: spec.name,
      role: "worker",
      platform: spec.platform,
      summary: spec.summary,
      tools: [...spec.tools],
      models,
      // SSOT 边界：default_model / default_thinking 唯一权威在中台 agents 表，本机发现阶段一律留空跟随终端自身默认
      default_model: "",
      detected_model: detectedModel,
      default_thinking: "",
      detected_thinking: detectedThinking,
      thinking_levels: [...thinking.levels],
      thinking,
      model_flag: spec.modelFlag,
      ...(spec.key === "claude" || spec.key === "codex" ? { output_mode: effectiveOutputMode } : {}),
      command: expandCliCommandTemplate(effectiveCommand, {
        bin: binPath,
        homeDir,
        platform,
        env,
        specKey: spec.key,
      }),
      resume_command: effectiveResume
        ? expandCliCommandTemplate(effectiveResume, {
            bin: binPath,
            homeDir,
            platform,
            env,
            specKey: spec.key,
          })
        : "",
      ...(resolvedWorkerCwd ? { cwd: resolvedWorkerCwd } : {}),
      timeout_sec: spec.timeoutSec,
      approval_policy: spec.approvalPolicy === "always" || spec.approvalPolicy === "risk" ? "always" : "never",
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
      // force 刷新内置命令模板与最新能力快照，不再把 detected_model 塞进 default_model，也不粘连历史僵尸模型
      const fresh = discoveredByKey.get(w.key);
      const next = {
        ...fresh,
        default_model: "",
        default_thinking: "",
        models: Array.isArray(fresh.models) ? [...fresh.models] : [],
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

const STEER_MODES = new Set(["native", "restart", "none"]);

function normalizeSteerMode(raw) {
  const mode = String(raw || "").trim().toLowerCase();
  return STEER_MODES.has(mode) ? mode : "";
}

function isT3WorkerLike(workerOrAgent) {
  if (!workerOrAgent || typeof workerOrAgent !== "object") return false;
  const spec = resolveWorkerCliSpec(workerOrAgent);
  if (spec?.key === "t3") return true;
  const platform = String(workerOrAgent.platform || "").trim().toLowerCase();
  const key = String(workerOrAgent.key || workerOrAgent.worker_key || "").trim().toLowerCase();
  return platform === "t3" || key === "t3";
}

export const TRANSCRIPT_EXCERPTS_SOURCES = Object.freeze(["t3", "claude", "codex"]);

// 统一判定 Worker 所属的执行过程留痕来源：仅限非脚本的 T3、Claude Code 与 Codex；自定义/其他 CLI 一律返回空串。
export function resolveTranscriptExcerptsSource(worker) {
  if (!worker || typeof worker !== "object") return "";
  const isScript = isScriptWorker(worker) || String(worker.type || "").trim().toLowerCase() === "script";
  if (isScript) return "";
  if (isT3Worker(worker)) return "t3";
  const platform = String(worker.platform || "").trim().toLowerCase();
  const key = String(worker.key || worker.worker_key || "").trim().toLowerCase();
  if (platform) {
    if (platform === "claude-code" || platform === "claude") return "claude";
    if (platform === "codex") return "codex";
    return "";
  }
  if (key === "claude") return "claude";
  if (key === "codex") return "codex";
  return "";
}

export function supportsTranscriptExcerpts(worker) {
  return resolveTranscriptExcerptsSource(worker) !== "";
}

export function getTranscriptExcerptsDefault(worker) {
  // T3 保留现有默认开启策略；Claude Code / Codex 涉及业务阶段文本，默认关闭须机主明确开启。
  return resolveTranscriptExcerptsSource(worker) === "t3";
}

// 设备侧执行过程留痕开关单一真源：
// T3 未写字段默认 true，Claude Code / Codex 未写字段默认 false；显式布尔值原样生效，非法非布尔值一律 fail-closed 返回 false。
export function resolveTranscriptExcerptsEnabled(worker) {
  const source = resolveTranscriptExcerptsSource(worker);
  if (!source) return false;
  if (worker.save_transcript_excerpts === undefined) return source === "t3";
  if (worker.save_transcript_excerpts === true) return true;
  if (worker.save_transcript_excerpts === false) return false;
  return false;
}

// 兼容旧导出：严格仅对 T3 Worker 返回有效值，非 T3 一律返回 false。
export function resolveT3TranscriptExcerptsEnabled(worker) {
  if (!worker || typeof worker !== "object") return false;
  if (resolveTranscriptExcerptsSource(worker) !== "t3") return false;
  return resolveTranscriptExcerptsEnabled(worker);
}

// 共用谓词：标准内置 Codex/Claude（command 与存在时的 resume_command 均标准）且未显式配置热池协议。
export function isGatedBuiltinCliWorker(workerOrAgent, { cliSpec = null, platform = process.platform } = {}) {
  if (!workerOrAgent || typeof workerOrAgent !== "object") return false;
  const meta = workerOrAgent.metadata && typeof workerOrAgent.metadata === "object" ? workerOrAgent.metadata : {};
  const warmProto = workerOrAgent.warm_protocol ?? workerOrAgent.transport_mode ?? meta.warm_protocol ?? meta.transport_mode ?? "";
  if (String(warmProto).trim()) return false;
  return Boolean(matchStandardBuiltinWorker(workerOrAgent, { cliSpec, platform }));
}

// 按能力分档解析 Worker 运行中 steer 能力：
// - native：热流协议或已就绪的 T3 MCP 原生通道，可向运行中执行注入纠偏；
// - restart：本地进程型 CLI 可中断当前执行并在同一会话上以纠偏内容续跑；
// - none：薄客户端或无续跑能力，API 须显式拒绝而非静默吞掉。
// 注意：resume_command 只表示多轮续聊，不能单独推导 restart（T3 CLI 即属此类）。
export function resolveWorkerSteerMode(workerOrAgent) {
  if (!workerOrAgent || typeof workerOrAgent !== "object") return "none";
  const meta = workerOrAgent.metadata && typeof workerOrAgent.metadata === "object" ? workerOrAgent.metadata : {};
  const explicit = normalizeSteerMode(workerOrAgent.steer_mode ?? meta.steer_mode);
  if (explicit) return explicit;
  const proto = String(
    workerOrAgent.warm_protocol ??
    workerOrAgent.transport_mode ??
    meta.warm_protocol ??
    meta.transport_mode ??
    ""
  ).trim().toLowerCase();
  const nativeTransport = String(
    workerOrAgent.native_transport ?? meta.native_transport ?? ""
  ).trim().toLowerCase();
  if (
    proto === "claude-stream-json" ||
    (proto === "ndjson-stdio" && Boolean(workerOrAgent.native_steer ?? meta.native_steer)) ||
    // T3 MCP 就绪标记只对 T3 节点有效，防止元数据把其他节点伪造成 native。
    (isT3WorkerLike(workerOrAgent) &&
      (Boolean(workerOrAgent.t3_mcp_ready ?? meta.t3_mcp_ready) || nativeTransport === "t3-mcp"))
  ) {
    return "native";
  }
  const spec = resolveWorkerCliSpec(workerOrAgent);
  const specMode = normalizeSteerMode(spec?.steerMode);
  // 必须先于 resume_command 判定，避免 T3 因带续聊模板被误标为 restart。
  if (specMode) return specMode;
  const resumeCmd = String(workerOrAgent.resume_command ?? meta.resume_command ?? "").trim();
  if (resumeCmd) {
    return "restart";
  }
  if (spec && String(spec.resumeCommand || "").trim()) {
    return "restart";
  }
  return "none";
}

function resolveT3NativeControlMeta(t3McpStatus) {
  const ready = Boolean(t3McpStatus?.ready);
  const expiresAt = Number(t3McpStatus?.expires_at);
  const reason = String(t3McpStatus?.reason || "").trim();
  return {
    enabled: ready,
    ...(ready && Number.isFinite(expiresAt) && expiresAt > 0 ? { expires_at: expiresAt } : {}),
    ...(!ready && reason ? { reason } : {}),
  };
}

// 始终实时探测本地 CLI 配置文件并返回同步载荷；绝不携带 default_model / default_thinking，守住中台 SSOT 单向边界。
export function enrichWorkerSyncEntry(worker, opts = {}) {
  if (!worker || !worker.key) return worker;
  const {
    homeDir = os.homedir(),
    env = process.env,
    platform = process.platform,
    fsImpl = fs,
    execFileSyncFn,
    commandError = undefined,
    capabilityCard = null,
    omitCapabilityCard = false,
    workspaces = undefined,
    deviceWorkspaceRoot = undefined,
    trustedFoldersResult = null,
    workspaceEdit = undefined,
    t3McpStatus = null,
    codexAppServerReady = false,
    claudeStreamReady = false,
  } = opts || {};
  const scriptMode = isScriptWorker(worker);
  const entryIsT3 = !scriptMode && isT3WorkerLike(worker);
  const spec = scriptMode ? null : resolveWorkerCliSpec(worker);

  let card = null;
  if (!scriptMode) {
    if (isExplicitCapabilityCard(capabilityCard, { isT3: entryIsT3 })) {
      const rawCardMode = normalizeCatalogMode(capabilityCard.catalog_mode);
      const cardMode = entryIsT3 && rawCardMode === CATALOG_MODES.SUGGESTED ? "" : rawCardMode;
      card = {
        detected_model: String(capabilityCard.detected_model || "").trim(),
        models: Array.isArray(capabilityCard.models) ? capabilityCard.models : [],
        ...(cardMode ? { catalog_mode: cardMode } : {}),
      };
    } else if (!omitCapabilityCard && spec && spec.key !== "t3" && (!spec.modelsCommand?.length || spec.key === "droid")) {
      card = capabilityCardFromFiles(spec, homeDir, env, { fsImpl });
    }
  }

  const baseMeta = worker.metadata && typeof worker.metadata === "object" ? { ...worker.metadata } : {};
  delete baseMeta.detected_thinking;
  delete baseMeta.catalog_mode;
  if (scriptMode) {
    baseMeta.worker_kind = "script";
    baseMeta.steer_mode = "none";
    delete baseMeta.save_transcript_excerpts;
    const pubSchema = summarizeArgsSchemaForSync(worker.args_schema);
    if (pubSchema && Object.keys(pubSchema).length > 0) baseMeta.args_schema = pubSchema;
    else delete baseMeta.args_schema;
    baseMeta.output_mode = normalizeScriptOutputMode(worker.output_mode);
  } else {
    delete baseMeta.worker_kind;
    delete baseMeta.args_schema;
    delete baseMeta.output_mode;
    if (isT3WorkerLike(worker)) {
      const explicitSteer = normalizeSteerMode(worker.steer_mode);
      const ready = Boolean(t3McpStatus?.ready);
      // 用户在 workers.json 写死 steer_mode 时尊重覆盖；否则按本机 MCP 就绪态动态升降。
      baseMeta.steer_mode = explicitSteer || (ready ? "native" : "none");
      baseMeta.t3_native_control = resolveT3NativeControlMeta(t3McpStatus);
      delete baseMeta.t3_mcp_ready;
      delete baseMeta.access_token;
    } else {
      delete baseMeta.t3_native_control;
      delete baseMeta.codex_app_server_ready;
      delete baseMeta.claude_stream_ready;
      const explicitSteer = normalizeSteerMode(worker.steer_mode);
      const gated = isGatedBuiltinCliWorker(worker, { cliSpec: spec, platform });
      const nativeReady = spec?.key === "codex" ? codexAppServerReady === true : (spec?.key === "claude" ? claudeStreamReady === true : false);
      if (gated && nativeReady && !explicitSteer) {
        baseMeta.steer_mode = "native";
      } else if (gated && explicitSteer === "native" && !nativeReady) {
        // 显式 native 未过门控时以 steer_mode: "" 屏蔽 metadata.steer_mode 回退推导。
        baseMeta.steer_mode = resolveWorkerSteerMode({ ...worker, steer_mode: "" });
      } else {
        baseMeta.steer_mode = resolveWorkerSteerMode(worker);
      }
    }
    // 摘录开关严格对齐执行侧与 local-node 的 supportsTranscriptExcerpts 判定，不为自定义或脚本执行器上报失效开关。
    if (supportsTranscriptExcerpts(worker)) {
      baseMeta.save_transcript_excerpts = resolveTranscriptExcerptsEnabled(worker);
    } else {
      delete baseMeta.save_transcript_excerpts;
    }
  }
  if (commandError !== undefined) {
    const cleanErr = sanitizeCommandError(commandError);
    if (cleanErr) baseMeta.command_error = cleanErr;
    else delete baseMeta.command_error;
  }

  const includeCard = !scriptMode && isExplicitCapabilityCard(card, { isT3: entryIsT3 });
  const catalog = includeCard ? card.models : [];
  if (includeCard) {
    const rawCardMode = normalizeCatalogMode(card.catalog_mode);
    const cardMode = entryIsT3 && rawCardMode === CATALOG_MODES.SUGGESTED ? "" : rawCardMode;
    if (cardMode) baseMeta.catalog_mode = cardMode;
  }
  // 快捷命令默认不扫描系统「文稿」目录，仅在显式配置非空 workspace_root 时才暴露工作区，避免个人文档目录名污染公开列表。
  const hasExplicitScriptWorkspaceRoot =
    scriptMode && typeof worker.workspace_root === "string" && worker.workspace_root.trim().length > 0;
  const workerForWorkspace = scriptMode && !hasExplicitScriptWorkspaceRoot
    ? { ...worker, workspace_root: "" }
    : worker;
  const safeWorkspaces = Array.isArray(workspaces)
    ? normalizeWorkspacesList(workspaces)
    : listWorkspacesForWorker(workerForWorkspace, {
        deviceWorkspaceRoot,
        homeDir,
        env,
        platform,
        fsImpl,
        ...(trustedFoldersResult ? { trustedFoldersResult } : {}),
        ...(execFileSyncFn ? { execFileSyncFn } : {}),
      });
  // 上报工作区根目录状态（含路径与 inherited 标记，供控制台展示与修改）。
  baseMeta.workspace_state = buildWorkspaceState(workerForWorkspace, {
    deviceWorkspaceRoot,
    homeDir,
    env,
    platform,
    fsImpl,
    ...(trustedFoldersResult ? { trustedFoldersResult } : {}),
    ...(execFileSyncFn ? { execFileSyncFn } : {}),
  });
  if (workspaceEdit) baseMeta.workspace_edit = sanitizeWorkspaceEditMeta(workspaceEdit);
  const localApprovalPolicy = scriptMode
    ? normalizeScriptApprovalPolicy(worker.approval_policy)
    : (String(worker.approval_policy || "").trim().toLowerCase() === "always" ||
       String(worker.approval_policy || "").trim().toLowerCase() === "risk"
        ? "always"
        : "never");
  baseMeta.local_approval_policy = localApprovalPolicy;
  return {
    key: worker.key,
    name: worker.name || worker.key,
    role: scriptMode ? "worker" : (worker.role || "worker"),
    platform: scriptMode ? "script" : (worker.platform || "cli"),
    summary: worker.summary || "",
    tools: Array.isArray(worker.tools) ? worker.tools : [],
    workspaces: safeWorkspaces,
    metadata: baseMeta,
    approval_policy: localApprovalPolicy,
    enabled: worker.enabled !== false,
    ...(scriptMode
      ? { models: [], thinking_levels: [] }
      : {}),
    ...(includeCard
      ? {
          capability_card_included: true,
          model_catalog: catalog,
          models: catalog.map((m) => m.id),
          capabilities_reported: catalog.length > 0,
          detected_model: String(card.detected_model || "").trim(),
        }
      : {}),
  };
}

// 共享「校验 + 上报条目构造」入口，供 DeviceDaemon 与本机 Hub 路由（scan / probe-models / add-worker）统一调用。
export function buildValidatedWorkerSyncEntry(
  worker,
  {
    homeDir = os.homedir(),
    env = process.env,
    platform = process.platform,
    fsImpl = fs,
    validateFn = validateWorkerCommand,
    ...enrichOpts
  } = {}
) {
  if (!worker || !worker.key) return worker;
  let commandError = "";
  if (worker.enabled !== false && typeof validateFn === "function") {
    const check = validateFn(worker, { env, homeDir, platform, fsImpl });
    if (check && check.ok === false && check.blocking !== false) {
      commandError = sanitizeCommandError(check.reason || "本地命令不可执行");
    }
  }
  return enrichWorkerSyncEntry(worker, { ...enrichOpts, homeDir, env, platform, fsImpl, commandError });
}
