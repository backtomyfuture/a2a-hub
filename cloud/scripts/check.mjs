// 云端包静态检查脚本：
// 1) cloud/package.json 仅声明锁版 better-auth 为唯一直接运行时依赖；
// 2) 根仓 package.json 保持零外部依赖（dependencies: {}）；
// 3) 对 cloud/ 下全部 .mjs / .js 源文件执行 node --check。

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const cloudDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(cloudDir, "..");

let failed = 0;

function fail(msg) {
  console.error(`✗ ${msg}`);
  failed += 1;
}

function ok(msg) {
  console.log(`✓ ${msg}`);
}

// 1. 校验 cloud/package.json 唯一锁版直接依赖 better-auth
const cloudPkg = JSON.parse(fs.readFileSync(path.join(cloudDir, "package.json"), "utf8"));
const cloudDeps = cloudPkg.dependencies || {};
const depKeys = Object.keys(cloudDeps);
if (depKeys.length !== 1 || depKeys[0] !== "better-auth") {
  fail(`cloud/package.json 必须仅包含唯一直接依赖 better-auth，当前为 ${JSON.stringify(depKeys)}`);
} else {
  const ver = String(cloudDeps["better-auth"] || "");
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(ver)) {
    fail(`better-auth 必须锁定精确版本（禁止 ^ 或 ~），当前为 ${ver}`);
  } else {
    ok(`cloud/package.json 唯一锁版直接依赖 better-auth@${ver}`);
  }
}

if (!fs.existsSync(path.join(cloudDir, "package-lock.json"))) {
  fail("缺少 cloud/package-lock.json");
} else {
  ok("cloud/package-lock.json 存在");
}

// 2. 校验根仓保持零外部依赖
const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
const rootDeps = rootPkg.dependencies;
if (!rootDeps || typeof rootDeps !== "object" || Array.isArray(rootDeps) || Object.keys(rootDeps).length !== 0) {
  fail(`根 package.json dependencies 必须是 {}，当前为 ${JSON.stringify(rootDeps)}`);
} else {
  ok("根 package.json dependencies 为 {}");
}

// 3. 递归 node --check
const files = [];
function walk(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === "node_modules" || ent.name.startsWith(".")) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walk(full);
    } else if (ent.isFile() && (ent.name.endsWith(".mjs") || ent.name.endsWith(".js"))) {
      files.push(full);
    }
  }
}
walk(cloudDir);
files.sort();

let syntaxErrs = 0;
for (const file of files) {
  const res = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (res.status !== 0) {
    syntaxErrs += 1;
    fail(`语法检查失败 ${path.relative(cloudDir, file)}\n${res.stderr || res.stdout || ""}`);
  }
}
if (syntaxErrs === 0) {
  ok(`node --check 通过（${files.length} 个云端源文件）`);
}

if (failed > 0) {
  console.error(`\ncloud check 失败：${failed} 项`);
  process.exit(1);
}
console.log("\ncloud check 全部通过");
