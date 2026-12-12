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

// --- 5. install.ps1 无 UTF-8 BOM ---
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

if (failed) {
  console.error(`\ncheck-docs 失败：${failed} 项`);
  process.exit(1);
}
console.log("\ncheck-docs 全部通过");
