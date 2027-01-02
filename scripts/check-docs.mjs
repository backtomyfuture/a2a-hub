// 零依赖文档与质量守门：不引入外部包，只用 Node 内置模块。
// 1) package.json dependencies 必须是 {}
// 2) 对 bin/、src/、scripts/、tests/ 下全部 .mjs/.js 做 node --check（含 platforms 与 web）
// 3) AGENTS.md 反引号中的 src/、bin/、docs/ 路径必须真实存在（跳过通配符与占位符）
// 4) 双语 README 顶部 Cloud Templates 徽章数字必须等于 DEFAULT_AGENT_TEMPLATES.length

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DEFAULT_AGENT_TEMPLATES } from "../src/templates/index.mjs";
import { CURRENT_SCHEMA_VERSION, SCHEMA_SQL } from "../src/store/schema.mjs";
import { MCP_TOOL_REGISTRY, getMcpToolsForRole } from "../src/core/mcp/tools.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let failed = 0;

function fail(message) {
  console.error(`✗ ${message}`);
  failed += 1;
}

function ok(message) {
  console.log(`✓ ${message}`);
}

// --- 1. dependencies ---
const pkgPath = path.join(root, "package.json");
const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
const deps = pkg.dependencies;
if (!deps || typeof deps !== "object" || Array.isArray(deps) || Object.keys(deps).length !== 0) {
  fail(`package.json dependencies 必须是 {}，当前为 ${JSON.stringify(deps)}`);
} else {
  ok("package.json dependencies 为 {}");
}

// --- 2. syntax ---
const SCRIPT_EXTS = new Set([".mjs", ".js"]);
const SKIP_DIRS = new Set(["node_modules", ".git"]);

function walkScripts(dir, out) {
  if (!fs.existsSync(dir)) return;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(ent.name) || ent.name.startsWith(".")) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walkScripts(full, out);
    } else if (ent.isFile() && SCRIPT_EXTS.has(path.extname(ent.name))) {
      out.push(full);
    }
  }
}

const scriptFiles = [];
for (const rel of ["bin", "src", "scripts", "tests"]) {
  walkScripts(path.join(root, rel), scriptFiles);
}
scriptFiles.sort();
if (scriptFiles.length === 0) {
  fail("未找到任何 .mjs / .js 源文件");
} else {
  let syntaxFailed = 0;
  for (const file of scriptFiles) {
    const result = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
    if (result.status !== 0) {
      syntaxFailed += 1;
      fail(`语法检查失败 ${path.relative(root, file)}\n${result.stderr || result.stdout || ""}`);
    }
  }
  if (syntaxFailed === 0) {
    ok(`node --check 通过（${scriptFiles.length} 个文件，含 src/templates/platforms 与 src/web）`);
  }
}

// --- 3. AGENTS.md paths ---
const agentsPath = path.join(root, "AGENTS.md");
if (!fs.existsSync(agentsPath)) {
  fail("缺少 AGENTS.md");
} else {
  const raw = fs.readFileSync(agentsPath, "utf8").replace(/```[\s\S]*?```/g, "");
  const refs = [...raw.matchAll(/`((?:src|bin|docs)\/[^`]+)`/g)].map((m) => m[1].trim());
  const seen = new Set();
  let missing = 0;
  let checked = 0;
  for (const ref of refs) {
    if (seen.has(ref)) continue;
    seen.add(ref);
    if (/[*?<>]|\.\.\./.test(ref)) continue;
    const rel = ref.replace(/\/+$/, "");
    if (!rel) continue;
    checked += 1;
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) {
      missing += 1;
      fail(`AGENTS.md 引用的路径不存在：${ref}`);
    }
  }
  if (missing === 0) {
    ok(`AGENTS.md 路径全部存在（校验 ${checked} 处）`);
  }
}

// --- 4. README Presets badge ---
const expected = DEFAULT_AGENT_TEMPLATES.length;
const badgeRe = /Cloud(?:%20| )Templates-(\d+)(?:%20| )Presets/gi;
for (const rel of ["README.md", "README.zh-CN.md"]) {
  const text = fs.readFileSync(path.join(root, rel), "utf8");
  const matches = [...text.matchAll(badgeRe)];
  if (matches.length === 0) {
    fail(`${rel} 缺少 Cloud Templates Presets 徽章`);
    continue;
  }
  let bad = 0;
  for (const m of matches) {
    const n = Number(m[1]);
    if (n !== expected) {
      bad += 1;
      fail(`${rel} 徽章为 ${n} Presets，但 DEFAULT_AGENT_TEMPLATES.length = ${expected}`);
    }
  }
  if (bad === 0) {
    ok(`${rel} Presets 徽章为 ${expected}，与模板数一致`);
  }
}

// --- 5. install.ps1 无 UTF-8 BOM & Dockerfile 打包同源安装脚本 ---
// Windows PowerShell 5.1 执行 irm ... | iex 时带 BOM 的首行注释会解析失败。
const ps1Path = path.join(root, "install.ps1");
if (!fs.existsSync(ps1Path)) {
  fail("缺少 install.ps1");
} else {
  const ps1Buf = fs.readFileSync(ps1Path);
  if (ps1Buf.length >= 3 && ps1Buf[0] === 0xef && ps1Buf[1] === 0xbb && ps1Buf[2] === 0xbf) {
    fail("install.ps1 含有 UTF-8 BOM (EF BB BF)，请存为无 BOM UTF-8");
  } else {
    ok("install.ps1 为无 BOM UTF-8");
  }
}

const dockerfilePath = path.join(root, "Dockerfile");
if (fs.existsSync(dockerfilePath)) {
  const copyLines = fs
    .readFileSync(dockerfilePath, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^COPY\s+/i.test(line));
  const missingInDocker = ["install.sh", "install.ps1"].filter(
    (name) => !copyLines.some((line) => new RegExp(`(?:^|\\s)(?:\\./)?${name.replace(".", "\\.")}(?:\\s|$)`).test(line))
  );
  if (missingInDocker.length > 0) {
    fail(`Dockerfile 未 COPY 同源托管脚本：${missingInDocker.join(", ")}（会导致容器内 GET /install.sh /install.ps1 404）`);
  } else {
    ok("Dockerfile 已包含 install.sh 与 install.ps1");
  }
}

// --- 6. Schema 版本 / 核心表数与 MCP 工具计数守门（防文档漂移） ---
const expectedSchemaVersion = Number(CURRENT_SCHEMA_VERSION);
const expectedTableCount = [...SCHEMA_SQL.matchAll(/CREATE TABLE IF NOT EXISTS\s+\w+/gi)].length;
const expectedMcpTotal = MCP_TOOL_REGISTRY.length;
const expectedRoleCounts = {
  leader: getMcpToolsForRole("leader").length,
  controller: getMcpToolsForRole("controller").length,
  worker: getMcpToolsForRole("worker").length,
  unknown: getMcpToolsForRole("unknown").length,
};

if (fs.existsSync(agentsPath)) {
  const agentsDoc = fs.readFileSync(agentsPath, "utf8");
  const verMatches = [...agentsDoc.matchAll(/版本迁移至\s*v(\d+)/g)].map((m) => Number(m[1]));
  if (!verMatches.length || verMatches.some((v) => v !== expectedSchemaVersion)) {
    fail(`AGENTS.md Schema 版本（${verMatches.join(",") || "缺失"}）与 CURRENT_SCHEMA_VERSION=${expectedSchemaVersion} 不一致`);
  }
  const tableMatches = [...agentsDoc.matchAll(/(\d+)\s*张(?:核心)?表/g)].map((m) => Number(m[1]));
  if (!tableMatches.length || tableMatches.some((n) => n !== expectedTableCount)) {
    fail(`AGENTS.md 核心表数（${tableMatches.join(",") || "缺失"}）与 SCHEMA_SQL 实际表数=${expectedTableCount} 不一致`);
  }
  const leaderMatch = /role=leader`\s*开放全部\s*(\d+)\s*个工具/.exec(agentsDoc);
  const ctlMatch = /`controller`\s*保留\s*(\d+)\s*个工具/.exec(agentsDoc);
  const workerMatch = /`worker`\s*开放\s*(\d+)\s*个工具/.exec(agentsDoc);
  const unkMatch = /严守\s*(\d+)\s*个工具/.exec(agentsDoc);
  const totalMatch = /全部 MCP 工具（共\s*(\d+)\s*个）/.exec(agentsDoc);
  const checks = [
    ["总工具数", totalMatch, expectedMcpTotal],
    ["leader", leaderMatch, expectedRoleCounts.leader],
    ["controller", ctlMatch, expectedRoleCounts.controller],
    ["worker", workerMatch, expectedRoleCounts.worker],
    ["unknown", unkMatch, expectedRoleCounts.unknown],
  ];
  let bad = 0;
  for (const [label, m, exp] of checks) {
    if (!m || Number(m[1]) !== exp) {
      bad += 1;
      fail(`AGENTS.md MCP ${label}（${m ? m[1] : "缺失"}）与代码=${exp} 不一致`);
    }
  }
  if (
    verMatches.length && verMatches.every((v) => v === expectedSchemaVersion) &&
    tableMatches.length && tableMatches.every((n) => n === expectedTableCount) &&
    bad === 0
  ) {
    ok(`AGENTS.md Schema (v${expectedSchemaVersion}, ${expectedTableCount} 表) 与 MCP 工具计数 (${expectedMcpTotal}/${expectedRoleCounts.controller}/${expectedRoleCounts.worker}/${expectedRoleCounts.unknown}) 一致`);
  }
}

const mcpDocPath = path.join(root, "docs/mcp.md");
if (fs.existsSync(mcpDocPath)) {
  const mcpDoc = fs.readFileSync(mcpDocPath, "utf8");
  const checks = [
    ["标题总数", /MCP Tools Reference \((\d+) Tools\)/i.exec(mcpDoc), expectedMcpTotal],
    ["Resident Leader", /\*\*Resident Leader\*\*[^|\n]*\|\s*\*\*(\d+) tools\*\*/i.exec(mcpDoc), expectedRoleCounts.leader],
    ["External Controller", /\*\*External Controller\*\*[^|\n]*\|\s*\*\*(\d+) tools\*\*/i.exec(mcpDoc), expectedRoleCounts.controller],
    ["Worker", /\*\*Worker\*\*[^|\n]*\|\s*\*\*(\d+) tools\*\*/i.exec(mcpDoc), expectedRoleCounts.worker],
    ["Unknown role fallback", /\*\*Unknown role fallback\*\*[^|\n]*\|\s*\*\*(\d+) tools\*\*/i.exec(mcpDoc), expectedRoleCounts.unknown],
  ];
  let bad = 0;
  for (const [label, m, exp] of checks) {
    if (!m || Number(m[1]) !== exp) {
      bad += 1;
      fail(`docs/mcp.md ${label}（${m ? m[1] : "缺失"}）与代码=${exp} 不一致`);
    }
  }
  if (bad === 0) {
    ok(`docs/mcp.md MCP 工具计数（总数 ${expectedMcpTotal}，角色 ${expectedRoleCounts.leader}/${expectedRoleCounts.controller}/${expectedRoleCounts.worker}/${expectedRoleCounts.unknown}）一致`);
  }
}

const leaderSkillPath = path.join(root, "skills/a2a-leader/SKILL.md");
if (fs.existsSync(leaderSkillPath)) {
  const skillDoc = fs.readFileSync(leaderSkillPath, "utf8");
  const leaderMatch = /拥有全部\s*(\d+)\s*个\s*MCP\s*工具/.exec(skillDoc);
  const ctlMatch = /`controller`\s*保留\s*(\d+)\s*个调度与文件工具/.exec(skillDoc);
  let bad = 0;
  if (!leaderMatch || Number(leaderMatch[1]) !== expectedRoleCounts.leader) {
    bad += 1;
    fail(`skills/a2a-leader/SKILL.md leader 工具数（${leaderMatch ? leaderMatch[1] : "缺失"}）与代码=${expectedRoleCounts.leader} 不一致`);
  }
  if (!ctlMatch || Number(ctlMatch[1]) !== expectedRoleCounts.controller) {
    bad += 1;
    fail(`skills/a2a-leader/SKILL.md controller 工具数（${ctlMatch ? ctlMatch[1] : "缺失"}）与代码=${expectedRoleCounts.controller} 不一致`);
  }
  if (bad === 0) {
    ok(`skills/a2a-leader/SKILL.md MCP 工具计数（leader=${expectedRoleCounts.leader}, controller=${expectedRoleCounts.controller}）一致`);
  }
}

if (failed) {
  console.error(`\ncheck-docs 失败：${failed} 项`);
  process.exit(1);
}
console.log("\ncheck-docs 全部通过");
