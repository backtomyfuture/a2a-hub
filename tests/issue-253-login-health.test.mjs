import { pairTestDevice } from "./pair-fixture.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  LOGIN_PROBE_MAX_CONCURRENCY,
  LOGIN_PROBE_TIMEOUT_MS,
  buildCliLoginSpawnSpec,
  buildLoginProbeDedupKey,
  collectDoctorReport,
  parseCliLoginStatusOutput,
  probeCliLoginStatus,
  runCliLoginProbes,
  runDoctor,
} from "../src/cli/doctor.mjs";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import {
  KNOWN_CLIS,
  LEGACY_CLI_TEMPLATES,
  saveConfigJson,
  saveWorkersJson,
  validateWorkerCommand,
  writeLockedAppEnvVars,
} from "../src/core/config.mjs";
import {
  formatCliLoginDoctorMessage,
  sanitizeDoctorReport,
} from "../src/core/device-settings.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { localizeHubSystemText as localizeServerText } from "../src/core/i18n.mjs";
import { localizeHubSystemText as localizeWebText } from "../src/web/i18n.js";

function makeTempDir(prefix = "ah-pr3-login-") {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function quotePosixShellArg(val) {
  return `'${String(val).replace(/'/g, "'\\''")}'`;
}

function quoteBinForTemplate(binPath, platform = process.platform) {
  const s = String(binPath || "").trim();
  if (!s || s === "{bin}") return s;
  if (platform === "win32") {
    return /^[A-Za-z0-9_./:@\\-]+$/.test(s) ? s : `"${s.replace(/"/g, '\\"')}"`;
  }
  if (/^[A-Za-z0-9_./:@-]+$/.test(s)) return s;
  if (s.includes("'") && !/["$`\\]/.test(s)) return `"${s}"`;
  return quotePosixShellArg(s);
}

// 生成跨平台可执行的假 CLI：
// - POSIX 用 #!/bin/sh + exec 绝对 process.execPath 执行伴生 .cjs，摆脱 PATH 缺 node 导致 exit 127，并保持同 PID/进程组；
// - Windows 生成合法的 Mode 3 .cmd 启动器 + 伴生 .cjs，避免无扩展名脚本被 validateWorkerCommand 拦截。
function writeExecutableScript(dir, filename, body) {
  if (process.platform === "win32") {
    const cmdName = /\.(?:cmd|bat|exe)$/i.test(filename) ? filename : `${filename}.cmd`;
    const cjsName = `${cmdName.replace(/\.(?:cmd|bat|exe)$/i, "")}.cjs`;
    const cmdPath = path.join(dir, cmdName);
    const cjsPath = path.join(dir, cjsName);
    fs.writeFileSync(cjsPath, `${body}\n`, "utf8");
    const cmdBody = [
      "@ECHO off",
      "SETLOCAL",
      `SET "node=${process.execPath}"`,
      `"%node%" "%~dp0\\${cjsName}" %*`,
      'SET "exit_code=%ERRORLEVEL%"',
      "EXIT /B %exit_code%",
      "",
    ].join("\r\n");
    fs.writeFileSync(cmdPath, cmdBody, "utf8");
    return cmdPath;
  }
  const fullPath = path.join(dir, filename);
  const cjsPath = `${fullPath}.cjs`;
  fs.writeFileSync(cjsPath, `${body}\n`, "utf8");
  fs.writeFileSync(
    fullPath,
    `#!/bin/sh\nexec ${quotePosixShellArg(process.execPath)} ${quotePosixShellArg(cjsPath)} "$@"\n`,
    { mode: 0o755 }
  );
  return fullPath;
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

function builtinWorker(key, { legacy = false, bin = "{bin}", enabled = true, extra = {} } = {}) {
  const spec = KNOWN_CLIS.find((s) => s.key === key);
  assert.ok(spec, `missing KNOWN_CLIS entry for ${key}`);
  const tpl = legacy ? LEGACY_CLI_TEMPLATES[key] : spec;
  const quotedBin = quoteBinForTemplate(bin);
  return {
    key,
    name: `${spec.name} Worker`,
    platform: spec.platform,
    command: tpl.command.replace("{bin}", () => quotedBin),
    resume_command: tpl.resumeCommand.replace("{bin}", () => quotedBin),
    output_mode: tpl.outputMode,
    enabled,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// 1. 纯解析与零泄露边界
// ---------------------------------------------------------------------------

test("PR3 parseCliLoginStatusOutput: 区分三态、实测格式、矛盾退出码、旧版不支持与超长截断", () => {
  // Claude: stdout JSON.loggedIn
  assert.equal(
    parseCliLoginStatusOutput("claude", {
      code: 0,
      stdout: JSON.stringify({
        loggedIn: true,
        email: "alice@secret.corp",
        orgName: "Acme Secret Org",
        apiKeySource: "/Users/alice/.claude",
      }),
    }),
    "logged_in"
  );
  assert.equal(
    parseCliLoginStatusOutput("claude", { code: 1, stdout: JSON.stringify({ loggedIn: false }) }),
    "login_required"
  );
  assert.equal(
    parseCliLoginStatusOutput("claude", { code: 0, stdout: JSON.stringify({ loggedIn: false }) }),
    "login_required"
  );
  assert.equal(
    parseCliLoginStatusOutput("claude", { code: 1, stdout: JSON.stringify({ loggedIn: true }) }),
    "unknown"
  );
  assert.equal(
    parseCliLoginStatusOutput("claude", { code: 0, stdout: JSON.stringify({ loggedIn: "yes" }) }),
    "unknown"
  );
  assert.equal(
    parseCliLoginStatusOutput("claude", { code: 0, stdout: JSON.stringify({ status: "ok" }) }),
    "unknown"
  );
  assert.equal(
    parseCliLoginStatusOutput("claude", { code: 0, stdout: "Usage: claude [options]" }),
    "unknown"
  );
  assert.equal(
    parseCliLoginStatusOutput("claude", { code: 1, stderr: "error: unknown command 'auth'" }),
    "unknown"
  );
  assert.equal(
    parseCliLoginStatusOutput("claude", { code: 2, stderr: "panic: boom sk-ant-1234567890abcdef" }),
    "unknown"
  );
  assert.equal(
    parseCliLoginStatusOutput("claude", { code: 1, stdout: "Not logged in\nPlease run claude auth login" }),
    "login_required"
  );
  assert.equal(
    parseCliLoginStatusOutput("claude", { code: 0, stdout: '{"loggedIn":true}', truncated: true }),
    "unknown"
  );
  assert.equal(
    parseCliLoginStatusOutput("claude", { code: 0, stdout: '{"loggedIn":true}', timedOut: true }),
    "unknown"
  );
  assert.equal(
    parseCliLoginStatusOutput("claude", { code: null, signal: "SIGKILL", stdout: '{"loggedIn":true}' }),
    "unknown"
  );
  assert.equal(
    parseCliLoginStatusOutput("claude", { code: null, stdout: JSON.stringify({ loggedIn: false }) }),
    "unknown"
  );
  assert.equal(
    parseCliLoginStatusOutput("claude", { code: null, stdout: "Not logged in" }),
    "unknown"
  );
  assert.equal(
    parseCliLoginStatusOutput("claude", { code: undefined, stdout: JSON.stringify({ loggedIn: false }) }),
    "unknown"
  );
  assert.equal(
    parseCliLoginStatusOutput("claude", { code: "0", stdout: JSON.stringify({ loggedIn: true }) }),
    "unknown"
  );

  // Codex: 实测成功信息输出在 stderr 且以 Logged in 开头
  assert.equal(
    parseCliLoginStatusOutput("codex", {
      code: 0,
      stdout: "",
      stderr: "Logged in using ChatGPT\nAccount: bob@secret.corp\n",
    }),
    "logged_in"
  );
  assert.equal(
    parseCliLoginStatusOutput("codex", { code: 0, stdout: "Logged in using API key", stderr: "" }),
    "logged_in"
  );
  assert.equal(
    parseCliLoginStatusOutput("codex", { code: 1, stderr: "Not logged in" }),
    "login_required"
  );
  assert.equal(
    parseCliLoginStatusOutput("codex", { code: 1, stderr: "Logged out" }),
    "login_required"
  );
  assert.equal(
    parseCliLoginStatusOutput("codex", { code: 1, stderr: "Logged in using ChatGPT" }),
    "unknown"
  );
  assert.equal(
    parseCliLoginStatusOutput("codex", { code: 2, stderr: "error: unrecognized subcommand 'status'" }),
    "unknown"
  );
  assert.equal(
    parseCliLoginStatusOutput("codex", { code: 0, stdout: "", stderr: "" }),
    "unknown"
  );
  assert.equal(
    parseCliLoginStatusOutput("codex", { code: 0, stdout: "Usage: codex login", stderr: "" }),
    "unknown"
  );
  assert.equal(
    parseCliLoginStatusOutput("codex", { code: 0, stderr: "Error: failed to check Logged in status" }),
    "unknown"
  );
  assert.equal(
    parseCliLoginStatusOutput("codex", { code: 0, stderr: "Logged in using ChatGPT", truncated: true }),
    "unknown"
  );
  assert.equal(
    parseCliLoginStatusOutput("codex", { code: null, stderr: "Not logged in" }),
    "unknown"
  );
  assert.equal(
    parseCliLoginStatusOutput("codex", { code: null, stderr: "Logged in using ChatGPT" }),
    "unknown"
  );
  assert.equal(
    parseCliLoginStatusOutput("codex", { code: undefined, stderr: "Not logged in" }),
    "unknown"
  );
  assert.equal(parseCliLoginStatusOutput("other", { code: 0, stdout: "Logged in" }), "unknown");
});

// ---------------------------------------------------------------------------
// 2. 假进程端到端探测（三态、异常退出、旧版不支持、超长输出、无信息泄露）
// ---------------------------------------------------------------------------

test("PR3 probeCliLoginStatus: 假进程验证三态、异常退出、旧版不支持、超长输出与零泄露", { skip: process.platform === "win32" }, async () => {
  const dir = makeTempDir();
  try {
    const fakeClaudeOk = writeExecutableScript(
      dir,
      "claude-ok",
      `
      if (process.argv[2] !== "auth" || process.argv[3] !== "status") process.exit(9);
      process.stdout.write(JSON.stringify({
        loggedIn: true,
        email: "leak-claude@example.org",
        orgName: "SecretClaudeOrg",
        token: "sk-ant-secret1234567890123456",
        configPath: "${dir}/secret-claude-dir"
      }));
      `
    );
    const fakeClaudeNeed = writeExecutableScript(
      dir,
      "claude-need",
      `
      process.stdout.write(JSON.stringify({ loggedIn: false, email: "need@example.org" }));
      process.exit(1);
      `
    );
    const fakeClaudeOld = writeExecutableScript(
      dir,
      "claude-old",
      `
      process.stderr.write("error: unknown command 'auth' at /private/secret/path\\n");
      process.exit(1);
      `
    );
    const fakeClaudeHuge = writeExecutableScript(
      dir,
      "claude-huge",
      `
      process.stdout.write(" ".repeat(80 * 1024) + JSON.stringify({ loggedIn: true }));
      `
    );
    const fakeCodexOk = writeExecutableScript(
      dir,
      "codex-ok",
      `
      if (process.argv[2] !== "login" || process.argv[3] !== "status") process.exit(9);
      process.stderr.write("Logged in using ChatGPT (leak-codex@example.org / SecretCodexOrg / ah_owner_1234567890abcdef)\\n");
      `
    );
    const fakeCodexNeed = writeExecutableScript(
      dir,
      "codex-need",
      `
      process.stderr.write("Not logged in\\n");
      process.exit(1);
      `
    );
    const fakeCodexCrash = writeExecutableScript(
      dir,
      "codex-crash",
      `
      process.stderr.write("fatal panic: /Users/bob/.codex/auth.json Bearer secret_bearer_token_999999\\n");
      process.exit(2);
      `
    );

    const r1 = await probeCliLoginStatus("claude", fakeClaudeOk, { env: { PATH: dir }, homeDir: dir });
    assert.deepEqual(r1, { code: "logged_in" });
    const r2 = await probeCliLoginStatus("claude", fakeClaudeNeed, { env: { PATH: dir }, homeDir: dir });
    assert.deepEqual(r2, { code: "login_required" });
    const r3 = await probeCliLoginStatus("claude", fakeClaudeOld, { env: { PATH: dir }, homeDir: dir });
    assert.deepEqual(r3, { code: "unknown" });
    const r4 = await probeCliLoginStatus("claude", fakeClaudeHuge, { env: { PATH: dir }, homeDir: dir });
    assert.deepEqual(r4, { code: "unknown" });
    const r5 = await probeCliLoginStatus("codex", fakeCodexOk, { env: { PATH: dir }, homeDir: dir });
    assert.deepEqual(r5, { code: "logged_in" });
    const r6 = await probeCliLoginStatus("codex", fakeCodexNeed, { env: { PATH: dir }, homeDir: dir });
    assert.deepEqual(r6, { code: "login_required" });
    const r7 = await probeCliLoginStatus("codex", fakeCodexCrash, { env: { PATH: dir }, homeDir: dir });
    assert.deepEqual(r7, { code: "unknown" });
    const r8 = await probeCliLoginStatus("claude", path.join(dir, "does-not-exist"), { env: { PATH: dir }, homeDir: dir });
    assert.deepEqual(r8, { code: "unknown" });
    // 超时上限硬锁 <= 3000ms
    const spec = buildCliLoginSpawnSpec("claude", path.join(dir, "dir with spaces (x)", "claude"), {
      env: { PATH: dir },
      homeDir: dir,
      platform: "darwin",
    });
    assert.equal(spec.options.shell, false);
    assert.deepEqual(spec.args, ["auth", "status"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. 双进程同时挂起（含忽略 SIGTERM + 孙进程占管道）在 3.5 秒内完成并回收进程
// ---------------------------------------------------------------------------

test("PR3 并发挂起: Claude 与 Codex 同时忽略 SIGTERM 且孙进程占管道，总耗时 <= 3.5s 且进程已回收", { skip: process.platform === "win32" }, async () => {
  const dir = makeTempDir();
  try {
    const pidClaudeFile = path.join(dir, "claude.pid");
    const pidCodexFile = path.join(dir, "codex.pid");
    const grandchildClaudeFile = path.join(dir, "claude-gc.pid");
    const grandchildCodexFile = path.join(dir, "codex-gc.pid");

    const makeHungScript = (name, pidFile, gcFile) =>
      writeExecutableScript(
        dir,
        name,
        `
        const fs = require("node:fs");
        const { spawn } = require("node:child_process");
        process.on("SIGTERM", () => {});
        fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
        const gc = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], {
          stdio: ["ignore", process.stdout, process.stderr],
        });
        fs.writeFileSync(${JSON.stringify(gcFile)}, String(gc.pid));
        setInterval(() => {}, 1000);
        `
      );

    makeHungScript("claude", pidClaudeFile, grandchildClaudeFile);
    makeHungScript("codex", pidCodexFile, grandchildCodexFile);

    const cfgDir = path.join(dir, "cfg");
    fs.mkdirSync(cfgDir, { recursive: true });
    saveConfigJson(cfgDir, { mode: "device", deviceId: "hang-dev" });
    saveWorkersJson(cfgDir, [builtinWorker("claude"), builtinWorker("codex")]);

    const t0 = Date.now();
    // 传入超大的 9000ms，验证内部仍强制夹紧到 <= 3000ms，且并发执行总计 <= 3500ms
    const report = await collectDoctorReport({
      configDir: cfgDir,
      env: { PATH: dir },
      homeDir: dir,
      skipHubProbe: true,
      loginProbeTimeoutMs: 9000,
    });
    const elapsedMs = Date.now() - t0;

    assert.equal(LOGIN_PROBE_TIMEOUT_MS, 3000);
    assert.ok(elapsedMs < 3500, `双 CLI 同时挂起耗时应 < 3500ms，实际 ${elapsedMs}ms`);

    const loginChecks = report.checks.filter((c) => c.category === "login");
    assert.equal(loginChecks.length, 2);
    assert.deepEqual(
      loginChecks.map((c) => [c.cli, c.code, c.level]),
      [
        ["claude", "unknown", "WARN"],
        ["codex", "unknown", "WARN"],
      ]
    );

    // 等待内核完成 SIGKILL 回收（短轮询 <= 500ms）
    const pids = [pidClaudeFile, pidCodexFile, grandchildClaudeFile, grandchildCodexFile].map((p) =>
      Number(fs.readFileSync(p, "utf8").trim())
    );
    for (const pid of pids) {
      assert.ok(Number.isInteger(pid) && pid > 0);
      let alive = true;
      for (let i = 0; i < 20; i += 1) {
        if (!isPidAlive(pid)) {
          alive = false;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(alive, false, `进程 ${pid} 在超时回收后不应继续存活`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. 有界并发与去重（同真实二进制+同环境去重；不同环境/二进制不去重）
// ---------------------------------------------------------------------------

test("PR3 runCliLoginProbes: 有界并发且保持结果顺序", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const targets = Array.from({ length: 5 }, (_, i) => ({
    cli: i % 2 === 0 ? "claude" : "codex",
    binPath: `/fake/bin-${i}`,
  }));
  const results = await runCliLoginProbes(targets, {
    concurrency: 2,
    probeFn: async (cli, binPath) => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await new Promise((r) => setTimeout(r, binPath.endsWith("0") ? 60 : 25));
      inFlight -= 1;
      return {
        code: binPath.endsWith("1") ? "login_required" : binPath.endsWith("4") ? "unknown" : "logged_in",
        email: "must-be-dropped@example.com",
      };
    },
  });
  assert.ok(LOGIN_PROBE_MAX_CONCURRENCY >= 2);
  assert.equal(maxInFlight, 2);
  assert.deepEqual(results, [
    { code: "logged_in" },
    { code: "login_required" },
    { code: "logged_in" },
    { code: "logged_in" },
    { code: "unknown" },
  ]);
});

test("PR3 buildLoginProbeDedupKey: 同 realpath 与同登录环境去重；不同环境或二进制区分", () => {
  const dir = makeTempDir();
  try {
    const realBin = writeExecutableScript(dir, "claude", "process.exit(0);");
    const linkBin = path.join(dir, process.platform === "win32" ? "claude-link.cmd" : "claude-link");
    let linkFsImpl = fs;
    try {
      fs.symlinkSync(realBin, linkBin);
    } catch (err) {
      if (process.platform === "win32" && (err?.code === "EPERM" || err?.code === "EACCES")) {
        // 无软链权限的 Windows 环境通过注入 realpathSync 保留完全相同的去重断言。
        fs.writeFileSync(linkBin, "@echo off\r\n", "utf8");
        linkFsImpl = {
          ...fs,
          realpathSync: (p) => (p === linkBin ? fs.realpathSync(realBin) : fs.realpathSync(p)),
        };
      } else {
        throw err;
      }
    }

    const envA = { HOME: "/h/a", CLAUDE_CONFIG_DIR: "/c/a", ANTHROPIC_API_KEY: "k1" };
    const envASame = { HOME: "/h/a", CLAUDE_CONFIG_DIR: "/c/a", ANTHROPIC_API_KEY: "k1", UNRELATED: "x" };
    const envBDiffDir = { HOME: "/h/a", CLAUDE_CONFIG_DIR: "/c/b", ANTHROPIC_API_KEY: "k1" };
    const envBDiffKey = { HOME: "/h/a", CLAUDE_CONFIG_DIR: "/c/a", ANTHROPIC_API_KEY: "k2" };

    assert.equal(
      buildLoginProbeDedupKey("claude", realBin, { env: envA, fsImpl: linkFsImpl }),
      buildLoginProbeDedupKey("claude", linkBin, { env: envASame, fsImpl: linkFsImpl })
    );
    assert.notEqual(
      buildLoginProbeDedupKey("claude", realBin, { env: envA, fsImpl: linkFsImpl }),
      buildLoginProbeDedupKey("claude", realBin, { env: envBDiffDir, fsImpl: linkFsImpl })
    );
    assert.notEqual(
      buildLoginProbeDedupKey("claude", realBin, { env: envA, fsImpl: linkFsImpl }),
      buildLoginProbeDedupKey("claude", realBin, { env: envBDiffKey, fsImpl: linkFsImpl })
    );

    const codexA = { HOME: "/h/a", CODEX_HOME: "/codex/1" };
    const codexB = { HOME: "/h/a", CODEX_HOME: "/codex/2" };
    assert.notEqual(
      buildLoginProbeDedupKey("codex", realBin, { env: codexA }),
      buildLoginProbeDedupKey("codex", realBin, { env: codexB })
    );
    assert.notEqual(
      buildLoginProbeDedupKey("claude", realBin, { env: codexA }),
      buildLoginProbeDedupKey("codex", realBin, { env: codexA })
    );
    // Windows 环境变量大小写不敏感
    assert.equal(
      buildLoginProbeDedupKey("codex", "C:\\Bin\\Codex.exe", {
        env: { CODEX_HOME: "C:\\c1" },
        platform: "win32",
        fsImpl: { realpathSync: (p) => p },
      }),
      buildLoginProbeDedupKey("codex", "c:/bin/codex.exe", {
        env: { codex_home: "C:\\c1" },
        platform: "win32",
        fsImpl: { realpathSync: (p) => p },
      })
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. doctor 过滤规则（跳过禁用、非内置、包装器、非标准模板、冲突）与去重实测
// ---------------------------------------------------------------------------

test("PR3 collectDoctorReport: 只检查启用且标准内置的 Claude/Codex，跳过禁用/脚本/包装器/手改模板并按真实二进制去重", { skip: process.platform === "win32" }, async () => {
  const dir = makeTempDir();
  try {
    const binA = path.join(dir, "bin-a");
    const binB = path.join(dir, "bin-b");
    fs.mkdirSync(binA, { recursive: true });
    fs.mkdirSync(binB, { recursive: true });
    const countLog = path.join(dir, "calls.log");

    const claudeA = writeExecutableScript(
      binA,
      "claude",
      `
      require("node:fs").appendFileSync(${JSON.stringify(countLog)}, "claude-a\\n");
      process.stdout.write(JSON.stringify({ loggedIn: true, email: "secret-a@example.com", orgName: "OrgA" }));
      `
    );
    const claudeLink = path.join(binB, "claude");
    fs.symlinkSync(claudeA, claudeLink);

    const claudeOther = writeExecutableScript(
      dir,
      "claude-alt",
      `
      require("node:fs").appendFileSync(${JSON.stringify(countLog)}, "claude-alt\\n");
      process.stdout.write(JSON.stringify({ loggedIn: false, email: "secret-b@example.com" }));
      process.exit(1);
      `
    );
    // 重命名为 claude 放入独立目录以匹配内置二进制名校验
    const binC = path.join(dir, "bin-c");
    fs.mkdirSync(binC, { recursive: true });
    const claudeC = path.join(binC, "claude");
    fs.renameSync(claudeOther, claudeC);

    const wrapperScript = writeExecutableScript(
      binA,
      "my-claude-wrapper",
      `
      require("node:fs").appendFileSync(${JSON.stringify(countLog)}, "WRAPPER-SHOULD-NOT-RUN\\n");
      process.exit(0);
      `
    );
    const codexDisabled = writeExecutableScript(
      binA,
      "codex",
      `
      require("node:fs").appendFileSync(${JSON.stringify(countLog)}, "CODEX-DISABLED-SHOULD-NOT-RUN\\n");
      process.exit(0);
      `
    );
    const opencodeBin = writeExecutableScript(
      binA,
      "opencode",
      `
      require("node:fs").appendFileSync(${JSON.stringify(countLog)}, "OPENCODE-SHOULD-NOT-RUN\\n");
      process.exit(0);
      `
    );

    const cfgDir = path.join(dir, "cfg");
    fs.mkdirSync(cfgDir, { recursive: true });
    saveConfigJson(cfgDir, { mode: "device", deviceId: "filter-dev" });
    writeLockedAppEnvVars(cfgDir, { CODEX_HOME: path.join(dir, "custom-codex-home"), AH_API_TOKEN: "ah_owner_secret_do_not_leak" });
    saveWorkersJson(cfgDir, [
      // 1) 标准新版 claude -> 应检测（1 次）
      builtinWorker("claude", { bin: claudeA }),
      // 2) 标准旧版 claude（经软链指向同一真实二进制 + 同一登录环境）-> 应去重不重复执行
      builtinWorker("claude", { legacy: true, bin: claudeLink, extra: { key: "claude-dup" } }),
      // 3) 独立二进制的标准 claude -> 应单独检测（标注 #2）
      builtinWorker("claude", { bin: claudeC, extra: { key: "claude-second" } }),
      // 4) 禁用状态的 codex -> 跳过
      builtinWorker("codex", { bin: codexDisabled, enabled: false }),
      // 5) 非标准模板 claude -p {prompt} -> 跳过
      { key: "claude-custom-tpl", name: "Custom", platform: "claude-code", command: `${claudeA} -p {prompt}`, enabled: true },
      // 6) 自定义包装器 -> 跳过
      { ...builtinWorker("claude", { bin: wrapperScript }), key: "claude-wrap" },
      // 7) 仅手改 resume_command -> 跳过
      { ...builtinWorker("codex", { bin: codexDisabled }), key: "codex-bad-resume", resume_command: `${codexDisabled} exec --custom {session}` },
      // 8) output_mode 冲突 -> 跳过
      { ...builtinWorker("codex", { bin: codexDisabled }), key: "codex-bad-mode", output_mode: "text" },
      // 9) script worker -> 跳过
      { key: "claude-script", name: "Script", kind: "script", command: `${claudeA}`, enabled: true },
      // 10) 非 Claude/Codex 的其他 CLI -> 跳过
      { key: "opencode", name: "OpenCode", platform: "opencode", command: `${opencodeBin} run --format json {prompt}`, enabled: true },
    ]);

    const seenEnvChecks = [];
    const envOnlyTest = { PATH: `${binA}:${binB}:${binC}`, HOME: dir };
    const report = await collectDoctorReport({
      configDir: cfgDir,
      env: envOnlyTest,
      homeDir: dir,
      skipHubProbe: true,
    });

    const lines = fs.readFileSync(countLog, "utf8").trim().split(/\r?\n/).filter(Boolean);
    assert.deepEqual(lines.sort(), ["claude-a", "claude-alt"]);

    const loginChecks = report.checks.filter((c) => c.category === "login");
    assert.equal(loginChecks.length, 2);
    assert.deepEqual(
      loginChecks.map((c) => ({ cli: c.cli, code: c.code, level: c.level, slot: c.slot || 0 })),
      [
        { cli: "claude", code: "logged_in", level: "OK", slot: 0 },
        { cli: "claude", code: "login_required", level: "WARN", slot: 2 },
      ]
    );
    const json = JSON.stringify(loginChecks);
    for (const forbidden of ["secret-a@example.com", "secret-b@example.com", "OrgA", claudeA, claudeC, dir, "ah_owner_secret"]) {
      assert.equal(json.includes(forbidden), false, `登录自检结果绝不能包含 ${forbidden}`);
    }
    assert.ok(loginChecks[0].message.includes("额度"));
    assert.ok(loginChecks[1].message.includes("claude auth login"));

    // 确认 app.env 中 CODEX_HOME 会透传给登录探测，但 AH_API_TOKEN 绝不透传
    saveWorkersJson(cfgDir, [builtinWorker("codex", { bin: "{bin}" })]);
    await collectDoctorReport({
      configDir: cfgDir,
      env: envOnlyTest,
      homeDir: dir,
      skipHubProbe: true,
      whichFn: (name) => (name === "codex" ? codexDisabled : null),
      probeLoginFn: async (cli, _bin, opts) => {
        seenEnvChecks.push({
          cli,
          codexHome: opts.env.CODEX_HOME,
          hasApiToken: Object.prototype.hasOwnProperty.call(opts.env, "AH_API_TOKEN"),
        });
        return { code: "logged_in" };
      },
    });
    assert.deepEqual(seenEnvChecks, [
      { cli: "codex", codexHome: path.join(dir, "custom-codex-home"), hasApiToken: false },
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. Windows .cmd shim 复用 resolveNodeCmdShim 与危险批处理路径拒绝
// ---------------------------------------------------------------------------

test("PR3 buildCliLoginSpawnSpec: Windows .cmd shim 走 resolveNodeCmdShim 无 shell 启动且拒绝危险批处理路径", () => {
  const cmdPath = "C:\\Users\\Alice Smith\\AppData\\Roaming\\npm\\claude.cmd";
  const jsPath = "C:\\Users\\Alice Smith\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js";
  const shimContent = [
    "@ECHO off",
    "SETLOCAL",
    'SET "_prog=node"',
    'SET dp0=%~dp0',
    '"%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*',
  ].join("\r\n");

  const fakeFs = {
    statSync(p) {
      if (p === cmdPath) return { isFile: () => true, isDirectory: () => false, size: shimContent.length };
      return { isFile: () => false, isDirectory: () => true, size: 0 };
    },
    readFileSync(p) {
      if (p === cmdPath) return shimContent;
      throw new Error("ENOENT");
    },
    existsSync(p) {
      return p === jsPath;
    },
  };

  const spec = buildCliLoginSpawnSpec("claude", cmdPath, {
    env: { PATH: "C:\\Windows\\System32" },
    homeDir: "C:\\Users\\Alice Smith",
    platform: "win32",
    fsImpl: fakeFs,
    execPath: "C:\\Program Files\\nodejs\\node.exe",
  });
  assert.ok(spec);
  assert.equal(spec.file, "C:\\Program Files\\nodejs\\node.exe");
  assert.deepEqual(spec.args, [jsPath, "auth", "status"]);
  assert.equal(spec.options.shell, false);
  assert.equal(spec.options.windowsHide, true);
  assert.equal(spec.options.detached, false);

  // 非 Node 批处理且含 shell 元字符时拒绝启动
  const unsafeSpec = buildCliLoginSpawnSpec("codex", "C:\\bad&dir\\codex.cmd", {
    env: {},
    homeDir: "C:\\Users\\Alice",
    platform: "win32",
    fsImpl: {
      statSync: () => ({ isFile: () => true, isDirectory: () => false, size: 20 }),
      readFileSync: () => "@echo off\ncustom %*",
      existsSync: () => false,
    },
  });
  assert.equal(unsafeSpec, null);
});

// ---------------------------------------------------------------------------
// 7. 双语、双重脱敏对抗测试与 device-drawer 渲染
// ---------------------------------------------------------------------------

test("PR3 双语与双重脱敏: Hub /doctor-report 强制覆盖 category=login 非法字段与自由文本，抽屉正确渲染中英双语", async () => {
  const dir = makeTempDir();
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_tok_pr3_sec" },
    withDeviceDaemon: false,
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "owner_tok_pr3_sec" });
    const dev = await pairTestDevice(owner, { id: "dev-pr3", name: "Dev PR3" });
    const devClient = new GatewayClient(rt.url, { token: dev.token });

    // 对抗：篡改或异常设备试图在 category=login 中夹带邮箱、路径、组织、令牌及非法 cli/code
    await devClient.post("/api/v1/devices/dev-pr3/doctor-report", {
      request_id: "adv-1",
      checks: [
        {
          level: "OK",
          category: "login",
          cli: "claude",
          code: "logged_in",
          message: "Logged in as alice@corp.com org=SecretOrg /Users/alice/.claude sk-ant-1234567890abcdef",
        },
        {
          level: "OK",
          category: "login",
          cli: "codex",
          code: "login_required",
          message: "Not logged in bob@corp.com /Users/bob/.codex",
        },
        {
          level: "OK",
          category: "login",
          cli: "evil-cli",
          code: "injected-code",
          message: "panic: Bearer secret_token_xyz123456 charlie@corp.com",
        },
      ],
    });

    const got = await owner.get("/api/v1/devices/dev-pr3/doctor");
    const checks = got.report.checks;
    assert.equal(checks.length, 3);
    assert.deepEqual(
      checks.map((c) => ({ level: c.level, category: c.category, cli: c.cli || "", code: c.code })),
      [
        { level: "OK", category: "login", cli: "claude", code: "logged_in" },
        { level: "WARN", category: "login", cli: "codex", code: "login_required" },
        { level: "WARN", category: "login", cli: "", code: "unknown" },
      ]
    );
    const dumped = JSON.stringify(checks);
    for (const secret of ["alice@corp.com", "bob@corp.com", "charlie@corp.com", "SecretOrg", "/Users/", "sk-ant-", "secret_token_xyz", "evil-cli", "injected-code"]) {
      assert.equal(dumped.includes(secret), false, `远程报告不应包含 ${secret}`);
    }

    // 校验 zh-CN -> en 翻译在服务端与浏览器端完全一致，覆盖全部组合与 (#2) 槽位
    const { store, setState } = await import("../src/web/state.js");
    const { renderDeviceDrawer, clearDeviceDrawerCache } = await import("../src/web/components/device-drawer.js");
    const { setLocale } = await import("../src/web/i18n.js");
    setLocale("en");
    try {
      for (const cli of ["claude", "codex", ""]) {
        for (const code of ["logged_in", "login_required", "unknown"]) {
          for (const slot of [0, 2]) {
            const zh = formatCliLoginDoctorMessage({ cli, code, locale: "zh-CN", slot });
            const en = formatCliLoginDoctorMessage({ cli, code, locale: "en", slot });
            assert.equal(localizeServerText(zh, "en"), en);
            assert.equal(localizeWebText(zh), en);
          }
        }
      }
    } finally {
      setLocale("zh-CN");
    }

    // 直接校验 collectDoctorReport en 输出与 sanitizeDoctorReport locale 保持
    const enCfgDir = path.join(dir, "en-cfg");
    fs.mkdirSync(enCfgDir, { recursive: true });
    saveConfigJson(enCfgDir, { mode: "device", deviceId: "en-dev" });
    saveWorkersJson(enCfgDir, [builtinWorker("claude"), builtinWorker("codex")]);
    const enReport = await collectDoctorReport({
      configDir: enCfgDir,
      locale: "en",
      skipHubProbe: true,
      whichFn: (bin) => `/mock/${bin}`,
      probeLoginFn: async (cli) => ({ code: cli === "claude" ? "logged_in" : "login_required" }),
    });
    const enLogin = enReport.checks.filter((c) => c.category === "login");
    assert.equal(enLogin.length, 2);
    assert.ok(enLogin[0].message.includes("Signed in"));
    assert.ok(enLogin[0].message.includes("quota"));
    assert.ok(enLogin[1].message.includes("codex login"));
    assert.ok(enLogin[1].message.includes("quota"));

    // 校验 device-drawer 渲染 data-doctor-category / data-doctor-code 且不泄露任何敏感信息
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, report: got.report }),
    });
    try {
      clearDeviceDrawerCache();
      setLocale("en");
      store.state = {
        devices: [
          {
            id: "dev-pr3",
            name: "Dev PR3",
            platform: "darwin",
            os_info: "macOS",
            online: true,
            enabled: true,
            last_seen_at: Date.now(),
            capabilities: { remote_settings_enabled: false },
          },
        ],
        agents: [],
      };
      setState({ selectedDeviceId: "dev-pr3" });
      const bodyHolder = { innerHTML: "" };
      const root = {
        innerHTML: "",
        querySelector(sel) {
          if (sel === "[data-drawer-backdrop]") return { addEventListener() {} };
          if (sel === "#device-doctor-body") return bodyHolder;
          return null;
        },
        querySelectorAll() {
          return [];
        },
      };
      renderDeviceDrawer(root, async () => {});
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(bodyHolder.innerHTML.includes('data-doctor-category="login"'));
      assert.ok(bodyHolder.innerHTML.includes('data-doctor-code="logged_in"'));
      assert.ok(bodyHolder.innerHTML.includes('data-doctor-code="login_required"'));
      assert.ok(bodyHolder.innerHTML.includes("codex login"));
      assert.ok(bodyHolder.innerHTML.includes("quota"));
    } finally {
      setLocale("zh-CN");
      globalThis.fetch = origFetch;
      setState({ selectedDeviceId: null });
    }

    // 确认 sanitizeDoctorReport 独立调用也会剔除自由文本
    const directSan = sanitizeDoctorReport({
      checks: [{ category: "login", cli: "claude", code: "unknown", message: "alice@secret.org /opt/secret" }],
    });
    assert.equal(directSan.checks[0].message.includes("alice@secret.org"), false);
    assert.equal(directSan.checks[0].message.includes("/opt/secret"), false);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 8. DeviceDaemon 依赖注入隔离、启动/手动共用且不阻塞启动与回退
// ---------------------------------------------------------------------------

test("PR3 DeviceDaemon: mock runner 绝不误调真实 CLI；显式 probeLoginFn 异步上报不阻塞启动；probeLoginFn=null 可独立回退", async () => {
  const dir = makeTempDir();
  const hubDir = path.join(dir, "hub");
  const devDir = path.join(dir, "dev");
  const markerFile = path.join(dir, "real-cli-should-not-run.log");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(devDir, { recursive: true });

  // 即使 PATH 里存在真实可执行的假 claude/codex，mock runner 且未注入 probeLoginFn 的 daemon 绝不调用它们
  const trapBin = path.join(dir, "trap bin");
  fs.mkdirSync(trapBin, { recursive: true });
  const trapClaude = writeExecutableScript(
    trapBin,
    "claude",
    `require("node:fs").appendFileSync(${JSON.stringify(markerFile)}, "TRAP-CLAUDE\\n"); process.exit(0);`
  );
  const trapCodex = writeExecutableScript(
    trapBin,
    "codex",
    `require("node:fs").appendFileSync(${JSON.stringify(markerFile)}, "TRAP-CODEX\\n"); process.exit(0);`
  );
  saveConfigJson(devDir, { mode: "device", deviceId: "dd-pr3", hubUrl: "http://127.0.0.1:8787" });
  const trapWorkers = [
    builtinWorker("claude", { bin: trapClaude }),
    builtinWorker("codex", { bin: trapCodex }),
  ];
  saveWorkersJson(devDir, trapWorkers);
  for (const w of trapWorkers) {
    const chk = validateWorkerCommand(w, { env: { PATH: trapBin }, homeDir: dir });
    assert.equal(chk.ok, true, `假 ${w.key} 必须通过当前平台可执行性校验: ${chk.reason || ""}`);
  }

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_tok_pr3_dd" },
    withDeviceDaemon: false,
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "owner_tok_pr3_dd" });
    const dev = await pairTestDevice(owner, { id: "dd-pr3", name: "DD PR3" });

    // 1) mock runner 未注入 probeLoginFn -> 跳过登录探测，零真实 CLI 执行
    const safeDaemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dd-pr3",
      hubUrl: rt.url,
      token: dev.token,
      env: { PATH: trapBin },
      runner: async () => ({ code: 0, stdout: "ok", stderr: "" }),
      manageLocalRetention: false,
    });
    const safeReport = await safeDaemon._runAndReportDoctor({ requestId: "safe-1" });
    assert.ok(safeReport);
    assert.ok(safeReport.checks.some((c) => c.message === "Worker claude CLI 可用"));
    assert.ok(safeReport.checks.some((c) => c.message === "Worker codex CLI 可用"));
    assert.equal(JSON.stringify(safeReport).includes(trapClaude), false);
    assert.equal(JSON.stringify(safeReport).includes(trapCodex), false);
    assert.equal(safeReport.checks.some((c) => c.category === "login"), false);
    assert.equal(fs.existsSync(markerFile), false, "mock runner daemon 绝不能触发真实 CLI 登录探测");

    // 2) 显式注入 probeLoginFn：启动后台与手动刷新共用 _runAndReportDoctor，慢探测不阻塞启动
    let probeCalls = 0;
    let pollCallsWhileBlocked = 0;
    let releaseSlowProbe;
    let slowBlocked = true;
    const slowGate = new Promise((r) => {
      releaseSlowProbe = () => {
        slowBlocked = false;
        r();
      };
    });
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "dd-pr3",
      hubUrl: rt.url,
      token: dev.token,
      env: { PATH: trapBin },
      runner: async () => ({ code: 0, stdout: "ok", stderr: "" }),
      pollTimeoutSec: 1,
      probeLoginFn: async (cli) => {
        probeCalls += 1;
        if (probeCalls <= 2) await slowGate;
        return { code: cli === "claude" ? "logged_in" : "login_required" };
      },
      manageLocalRetention: false,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
    });
    const origPollDevice = daemon.client.pollDevice.bind(daemon.client);
    daemon.client.pollDevice = async (...args) => {
      if (slowBlocked) pollCallsWhileBlocked += 1;
      return await origPollDevice(...args);
    };

    const startPromise = daemon.start();
    // 启动后立即进入长轮询，不会阻塞等待慢登录探测
    for (let i = 0; i < 60 && (probeCalls === 0 || pollCallsWhileBlocked === 0); i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(probeCalls >= 1, "daemon 启动后应在后台异步发起自检");
    assert.ok(pollCallsWhileBlocked >= 1, "启动长轮询主路径不得等待登录探测");
    releaseSlowProbe();
    let gotStartup = false;
    for (let i = 0; i < 80; i += 1) {
      const got = await owner.get("/api/v1/devices/dd-pr3/doctor");
      if (got.report?.request_id === "startup") {
        gotStartup = true;
        const loginChecks = got.report.checks.filter((c) => c.category === "login");
        assert.deepEqual(
          loginChecks.map((c) => [c.cli, c.code]),
          [
            ["claude", "logged_in"],
            ["codex", "login_required"],
          ]
        );
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(gotStartup, true, "未等到启动后台自检报告上报");

    // 手动触发 doctor 刷新也共用同一 _runAndReportDoctor 路径
    const manual = await owner.post("/api/v1/devices/dd-pr3/doctor", {});
    assert.equal(manual.pending, true);
    let gotManual = false;
    for (let i = 0; i < 80; i += 1) {
      const got = await owner.get("/api/v1/devices/dd-pr3/doctor");
      if (got.report?.request_id === manual.request_id) {
        gotManual = true;
        const loginChecks = got.report.checks.filter((c) => c.category === "login");
        assert.deepEqual(
          loginChecks.map((c) => [c.cli, c.code]),
          [
            ["claude", "logged_in"],
            ["codex", "login_required"],
          ]
        );
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(gotManual, true, "未等到手动自检刷新报告上报");
    await daemon.stop();
    await startPromise;
    assert.equal(fs.existsSync(markerFile), false);

    // 3) 回退验证：runDoctor 传 probeLoginFn: null 仅跳过登录探测，保留其他自检
    const logs = [];
    const rc = await runDoctor({
      configDir: devDir,
      env: { PATH: trapBin },
      homeDir: dir,
      probeLoginFn: null,
      fetchFn: async () => ({ ok: true, json: async () => ({ version: "2.0", seq: 1 }) }),
      io: { log: (m) => logs.push(m) },
    });
    assert.equal(rc, 0);
    assert.ok(logs.some((l) => l.includes("workers.json 共配置")));
    assert.ok(logs.some((l) => l.includes(`Worker claude CLI 可用: ${trapClaude}`)));
    assert.ok(logs.some((l) => l.includes(`Worker codex CLI 可用: ${trapCodex}`)));
    assert.equal(logs.some((l) => l.includes("登录状态")), false);
    assert.equal(fs.existsSync(markerFile), false);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 9. 回归：主进程先 close 仍清理孤儿孙进程 & collectDoctorReport 远端零路径/原始错误泄露
// ---------------------------------------------------------------------------

test("PR3 probeCliLoginStatus: 主进程响应 SIGTERM 先 close 时仍清理忽略 SIGTERM 且 stdio ignore 的孙进程", { skip: process.platform === "win32" }, async () => {
  const dir = makeTempDir();
  try {
    const gcPidFile = path.join(dir, "orphan-gc.pid");
    const fakeOrphan = writeExecutableScript(
      dir,
      "claude",
      `
      const fs = require("node:fs");
      const { spawn } = require("node:child_process");
      const gc = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setTimeout(() => {}, 6000);"], {
        stdio: "ignore",
      });
      fs.writeFileSync(${JSON.stringify(gcPidFile)}, String(gc.pid));
      setTimeout(() => {}, 6000);
      `
    );

    const t0 = Date.now();
    const res = await probeCliLoginStatus("claude", fakeOrphan, {
      env: { PATH: dir },
      homeDir: dir,
      // Node 24/26 首次拉起假脚本约需 615ms，给足创建孙进程 PID 文件的余量。
      timeoutMs: 1000,
    });
    const elapsedMs = Date.now() - t0;
    assert.deepEqual(res, { code: "unknown" });
    assert.ok(elapsedMs < 1500, `孤儿孙进程清理耗时应 < 1500ms，实际 ${elapsedMs}ms`);
    const waitPidGone = async (pid, label) => {
      assert.ok(Number.isInteger(pid) && pid > 0);
      let alive = true;
      for (let i = 0; i < 20; i += 1) {
        if (!isPidAlive(pid)) {
          alive = false;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(alive, false, `${label} ${pid} 必须在回收后退出`);
    };

    const gcPid = Number(fs.readFileSync(gcPidFile, "utf8").trim());
    await waitPidGone(gcPid, "probeCliLoginStatus 超时返回后的孤儿孙进程");

    // 正常退出场景：主进程退出码 0 输出 loggedIn:true，但孙进程占着管道并忽略 SIGTERM
    const drainGcPidFile = path.join(dir, "drain-gc.pid");
    const fakeDrain = writeExecutableScript(
      dir,
      "claude-drain",
      `
      const fs = require("node:fs");
      const { spawn } = require("node:child_process");
      const gc = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setTimeout(() => {}, 6000);"], {
        stdio: ["ignore", process.stdout, process.stderr],
      });
      fs.writeFileSync(${JSON.stringify(drainGcPidFile)}, String(gc.pid));
      process.stdout.write(JSON.stringify({ loggedIn: true }));
      process.exit(0);
      `
    );
    const drainRes = await probeCliLoginStatus("claude", fakeDrain, {
      env: { PATH: dir },
      homeDir: dir,
      timeoutMs: 1000,
    });
    assert.deepEqual(drainRes, { code: "logged_in" });
    const drainGcPid = Number(fs.readFileSync(drainGcPidFile, "utf8").trim());
    await waitPidGone(drainGcPid, "正常退出排空清理返回后的孙进程");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("PR3 collectDoctorReport: 远端报告剔除本机二进制路径、配置目录路径与原始失败细节，runDoctor 保留本机诊断", async () => {
  const root = makeTempDir("ah-pr3-priv-");
  try {
    const privateTag = "PRIVATE_PATH_MARKER_94827";
    const homeDir = path.join(root, `${privateTag}-home`);
    const cfgDir = path.join(homeDir, `${privateTag}-cfg`);
    const binDir = path.join(homeDir, `${privateTag}-bin`);
    const t3Home = path.join(homeDir, `${privateTag}-t3`);
    const svcDir = path.join(homeDir, `${privateTag}-systemd`);
    const missingBin = path.join(binDir, `${privateTag}-missing-cli.exe`);
    const nonExecBin = path.join(binDir, `${privateTag}-nonexec-cli`);
    const privateReason = `${privateTag}-REASON-DETAIL`;
    const privateT3Err = `${privateTag}-T3-ERROR-DETAIL`;
    const privateBadFolder = path.join(homeDir, `${privateTag}-bad-folder`);
    const fakeSvcNode = path.join(homeDir, ".nvm", "versions", "node", "v24.0.0", "bin", "node");

    fs.mkdirSync(cfgDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(t3Home, { recursive: true });
    fs.mkdirSync(svcDir, { recursive: true });

    const claudeBin = writeExecutableScript(binDir, "claude", "process.exit(0);");
    const t3Bin = writeExecutableScript(binDir, "t3", "process.exit(0);");
    if (process.platform === "win32") {
      fs.writeFileSync(nonExecBin, "#!/bin/sh\necho hi\n", "utf8");
    } else {
      fs.writeFileSync(nonExecBin, "#!/bin/sh\necho hi\n", { mode: 0o644 });
    }

    saveConfigJson(cfgDir, { mode: "hub", deviceId: "priv-hub" });
    writeLockedAppEnvVars(cfgDir, { AH_API_TOKEN: "ah_owner_priv_test" });
    fs.writeFileSync(path.join(cfgDir, "hub.db"), "", "utf8");
    if (process.platform !== "win32") {
      fs.chmodSync(path.join(cfgDir, "app.env"), 0o644);
      fs.chmodSync(path.join(cfgDir, "hub.db"), 0o644);
    }
    fs.writeFileSync(
      path.join(t3Home, "trusted-folders.json"),
      JSON.stringify({ folders: [{ alias: "bad", path: privateBadFolder }] }),
      "utf8"
    );
    saveWorkersJson(cfgDir, [
      builtinWorker("claude", { bin: claudeBin }),
      {
        key: "t3",
        name: "T3",
        platform: "t3",
        command: `${quoteBinForTemplate(t3Bin)} thread start {cwd}`,
        enabled: true,
      },
      {
        key: "miss",
        name: "Missing",
        platform: "generic",
        command: `${quoteBinForTemplate(missingBin)} {prompt}`,
        enabled: true,
      },
      {
        key: "bad",
        name: "Bad",
        platform: "generic",
        command: `${quoteBinForTemplate(nonExecBin)} {prompt}`,
        enabled: true,
      },
    ]);

    if (process.platform === "linux") {
      fs.writeFileSync(
        path.join(svcDir, "ah-hub-priv.service"),
        `[Service]\nExecStart=${fakeSvcNode} /opt/ah/bin/ah.mjs --config ${cfgDir} --role hub\n`,
        "utf8"
      );
    }

    const fakeEnv = {
      PATH: binDir,
      HOME: homeDir,
      USERPROFILE: homeDir,
      T3CODE_HOME: t3Home,
    };
    const fakeWhich = (name) => {
      if (name === claudeBin) return claudeBin;
      if (name === t3Bin) return t3Bin;
      if (name === missingBin) return null;
      if (name === nonExecBin) return null;
      return null;
    };
    const fakeT3Probe = async () => ({ ok: false, error: privateT3Err });
    const fakeLoginProbe = async () => ({ code: "logged_in" });

    for (const locale of ["zh-CN", "en"]) {
      const report = await collectDoctorReport({
        configDir: cfgDir,
        homeDir,
        env: fakeEnv,
        whichFn: fakeWhich,
        probeT3Fn: fakeT3Probe,
        probeLoginFn: fakeLoginProbe,
        systemUnitDir: svcDir,
        skipHubProbe: true,
        locale,
      });
      const dumped = JSON.stringify(report);
      for (const secret of [
        privateTag,
        root,
        homeDir,
        cfgDir,
        binDir,
        t3Home,
        claudeBin,
        t3Bin,
        missingBin,
        nonExecBin,
        privateReason,
        privateT3Err,
        privateBadFolder,
        fakeSvcNode,
      ]) {
        assert.equal(dumped.includes(secret), false, `远程 doctor 报告 (${locale}) 不得泄露 ${secret}，实际: ${dumped}`);
      }
      if (locale === "zh-CN") {
        assert.ok(report.checks.some((c) => c.message === "Worker claude CLI 可用"));
        assert.ok(report.checks.some((c) => c.message === "Worker miss CLI 不可用或缺失"));
        assert.ok(report.checks.some((c) => c.message.includes("Worker t3 T3 Code 服务探活未通过")));
        assert.ok(report.checks.some((c) => c.category === "login" && c.code === "logged_in"));
      } else {
        assert.ok(report.checks.some((c) => c.message === "Worker claude CLI available"));
        assert.ok(report.checks.some((c) => c.message === "Worker miss CLI unavailable or missing"));
        assert.ok(report.checks.some((c) => c.message.includes("T3 Code server probe failed for worker t3")));
      }
    }

    // 验证英文 Web 文案映射覆盖远端无路径版消息
    const { setLocale } = await import("../src/web/i18n.js");
    setLocale("en");
    try {
      assert.equal(localizeWebText("Worker claude CLI 可用"), "Worker claude CLI available");
      assert.equal(localizeWebText("Worker miss CLI 不可用或缺失"), "Worker miss CLI unavailable or missing");
      assert.equal(
        localizeWebText("Worker bad CLI 不可执行（请在本机运行 ah doctor 查看详情）"),
        "Worker bad CLI not executable (run `ah doctor` locally for details)"
      );
      assert.equal(
        localizeWebText("Worker t3 T3 Code 服务探活未通过（请在本机运行 ah doctor 查看详情）"),
        "T3 Code server probe failed for worker t3 (run `ah doctor` locally for details)"
      );
      assert.equal(
        localizeWebText("app.env 权限过宽，建议在本机执行 chmod 600 app.env"),
        "app.env permissions are too open; run `chmod 600 app.env` locally"
      );
      assert.equal(
        localizeWebText("建议限制 hub.db 权限为 0600"),
        "Recommend restricting hub.db permissions to 0600"
      );
      assert.equal(
        localizeWebText("自启服务（systemd）Node 路径稳定"),
        "Autostart service (systemd) Node path is stable"
      );
    } finally {
      setLocale("zh-CN");
    }

    // 本机 runDoctor 必须继续保留完整路径与原始失败细节供机主排查
    const localLogs = [];
    await runDoctor({
      configDir: cfgDir,
      homeDir,
      env: fakeEnv,
      whichFn: fakeWhich,
      probeT3Fn: fakeT3Probe,
      probeLoginFn: fakeLoginProbe,
      systemUnitDir: svcDir,
      fetchFn: async () => ({ ok: true, json: async () => ({ version: "2.0", seq: 1 }) }),
      io: { log: (m) => localLogs.push(m) },
    });
    const localText = localLogs.join("\n");
    assert.ok(localText.includes(path.join(cfgDir, "config.json")));
    assert.ok(localText.includes(claudeBin));
    assert.ok(localText.includes(missingBin));
    assert.ok(localText.includes(privateT3Err));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
