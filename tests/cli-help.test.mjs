import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import test from "node:test";

const AH = path.resolve("bin/ah.mjs");

function runHelp(args) {
  return execFileSync(process.execPath, [AH, ...args], { encoding: "utf8" });
}

function hasCommandUsage(text, cmd) {
  return new RegExp(`^  ah ${cmd}\\b`, "m").test(text);
}

const DAILY = ["up", "join", "update", "doctor", "service"];
const ADVANCED = [
  "setup",
  "daemon",
  "expose",
  "agents",
  "workers",
  "task",
  "workflow",
  "schedule",
  "file",
  "present",
  "inbox",
  "mcp",
];
const ALL_COMMANDS = [...DAILY, ...ADVANCED];
const HELP_GROUPS = ["日常运维", "任务与协作", "定时与文件", "底层协议与接入"];

test("ah --help 默认只突出 5 个日常命令，并提示 --all", () => {
  const shortVariants = [runHelp(["--help"]), runHelp(["-h"]), runHelp(["help"]), runHelp([])];
  for (const out of shortVariants) {
    assert.match(out, /a2a-hub v2\.0\.0/);
    assert.match(out, /查看全部 17 个命令（含任务、协作流、定时、文件与底层 MCP\/协议命令），请运行 `ah --help --all`/);
    for (const cmd of DAILY) {
      assert.equal(hasCommandUsage(out, cmd), true, `默认帮助应列出日常命令 ah ${cmd}`);
    }
    for (const cmd of ADVANCED) {
      assert.equal(hasCommandUsage(out, cmd), false, `默认帮助不应展开底层命令 ah ${cmd}`);
    }
    assert.equal(out.includes("--max-concurrent"), false, "默认精简帮助不应暴露 --max-concurrent 极客参数噪音");
  }
});

test("ah --help --all / -h --all / help --all 列出分组后的全部 17 个命令", () => {
  const fullVariants = [runHelp(["--help", "--all"]), runHelp(["-h", "--all"]), runHelp(["help", "--all"])];
  for (const out of fullVariants) {
    for (const title of HELP_GROUPS) {
      assert.match(out, new RegExp(`^${title}:$`, "m"), `完整帮助应包含分组「${title}」`);
    }
    for (const cmd of ALL_COMMANDS) {
      assert.equal(hasCommandUsage(out, cmd), true, `完整帮助应列出 ah ${cmd}`);
    }
    assert.match(out, /--max-concurrent/, "详细帮助应包含 --max-concurrent 极客参数说明");
    assert.equal(ALL_COMMANDS.length, 17);
  }
});
