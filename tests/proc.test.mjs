import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildProcEnv,
  buildSpawnSpec,
  formatSpawnError,
  resolveNodeCmdShim,
  resolveNpmCmdShim,
  runDetachedCommand,
  splitCommandLine,
} from "../src/core/proc.mjs";

test("splitCommandLine: 正确切分命令与参数，完整保留引号内多行换行与 Windows 反斜杠", () => {
  // 1. 普通空格切分
  assert.deepEqual(splitCommandLine("claude --output-format json -p hello"), [
    "claude",
    "--output-format",
    "json",
    "-p",
    "hello",
  ]);

  // 2. Windows 路径包含空格与反斜杠，参数内包含真实换行符
  const winCmd = `"C:\\Program Files\\Google\\Antigravity\\bin\\agy.exe" --model "gemini-2.5-pro" -p "### 当前任务目标\n标题：排查任务\n请帮我分析日志"`;
  const winParts = splitCommandLine(winCmd);
  assert.equal(winParts[0], "C:\\Program Files\\Google\\Antigravity\\bin\\agy.exe");
  assert.equal(winParts[1], "--model");
  assert.equal(winParts[2], "gemini-2.5-pro");
  assert.equal(winParts[3], "-p");
  assert.equal(winParts[4], "### 当前任务目标\n标题：排查任务\n请帮我分析日志");

  // 3. 空引号参数与单引号
  assert.deepEqual(splitCommandLine("bin -p ''"), ["bin", "-p", ""]);
  assert.deepEqual(splitCommandLine('bin -p ""'), ["bin", "-p", ""]);
  assert.deepEqual(splitCommandLine("cmd 'hello world' \"another argument\""), [
    "cmd",
    "hello world",
    "another argument",
  ]);

  // 4. 引号内转义引号
  assert.deepEqual(splitCommandLine('echo "hello \\"world\\""'), ["echo", 'hello "world"']);
});

test("buildProcEnv: 跨平台 PATH 拼接与分隔符", () => {
  // POSIX 环境：T3 回退目录追加在用户现有 PATH 之后，避免覆盖用户显式优先的同名 t3
  const posixEnv = buildProcEnv({ PATH: "/my/custom/bin:/usr/bin:/bin", T3CODE_HOME: "/custom/t3home" }, "darwin");
  const posixParts = posixEnv.PATH.split(":");
  assert.ok(posixParts.includes("/opt/homebrew/bin"));
  assert.ok(posixParts.includes("/usr/bin"));
  const posixT3Bin = path.posix.join(os.homedir(), ".t3", "bin");
  const posixCustomT3Bin = path.posix.join("/custom/t3home", "bin");
  // 注意：Windows 宿主机跑模拟 darwin 测试时 os.homedir() 含盘符冒号（如 C:\...），不能对 posixT3Bin 用 split(":") 精确匹配。
  assert.ok(posixEnv.PATH.includes(posixT3Bin));
  assert.ok(posixParts.includes(posixCustomT3Bin));
  assert.ok(
    posixEnv.PATH.indexOf("/my/custom/bin") < posixEnv.PATH.indexOf(posixT3Bin),
    "POSIX 下用户显式 PATH 应优先于 ~/.t3/bin 兜底目录"
  );
  assert.ok(
    posixParts.indexOf("/my/custom/bin") < posixParts.indexOf(posixCustomT3Bin),
    "POSIX 下用户显式 PATH 应优先于 $T3CODE_HOME/bin 兜底目录"
  );
  assert.equal(posixEnv.PATH.includes(";"), false, "POSIX 下 PATH 绝不应包含分号");

  // Windows 环境：必须使用分号与 Windows 分隔符，且合并 npm/node 与 .t3/bin 目录
  const winBase = { Path: "C:\\MyBin;C:\\Windows\\System32;C:\\Windows", SystemRoot: "C:\\Windows", T3CODE_HOME: "D:\\T3Home" };
  const winEnv = buildProcEnv(winBase, "win32");
  const winParts = winEnv.Path.split(";");
  assert.ok(winEnv.Path.includes(";"), "Windows 下 PATH 必须以分号分隔");
  const winT3Bin = path.win32.join(os.homedir(), ".t3", "bin");
  assert.ok(winParts.includes(winT3Bin));
  assert.ok(winParts.includes("D:\\T3Home\\bin"));
  assert.ok(
    winParts.indexOf("C:\\MyBin") < winParts.indexOf(winT3Bin),
    "Windows 下用户显式 Path 应优先于 .t3\\bin 兜底目录"
  );
  assert.equal(winEnv.Path.includes(":C:\\Windows"), false, "Windows 下 PATH 绝不可使用冒号分隔目录");
  assert.equal(winEnv.PATH, undefined, "不得留下大小写冲突的重复 PATH 键");
});

test("buildSpawnSpec: Windows 下统一 windowsHide:true 且禁用 detached:true 防止闪黑框，POSIX 维持进程组", () => {
  const exeSpec = buildSpawnSpec(
    `"C:\\Program Files\\Google\\Antigravity\\bin\\agy.exe" --output-format json -p "第一行\n第二行"`,
    { platform: "win32", cwd: "C:\\Work", env: { Path: "C:\\Windows\\System32" } }
  );
  assert.equal(exeSpec.file, "C:\\Program Files\\Google\\Antigravity\\bin\\agy.exe");
  assert.deepEqual(exeSpec.args, ["--output-format", "json", "-p", "第一行\n第二行"]);
  assert.equal(exeSpec.options.shell, false);
  assert.equal(exeSpec.options.detached, false, "Windows 严禁设 detached:true 以免叠加 DETACHED_PROCESS 弹黑框");
  assert.equal(exeSpec.options.windowsHide, true, "Windows 必须启用 windowsHide:true 以传递 CREATE_NO_WINDOW");
  assert.deepEqual(exeSpec.options.stdio, ["pipe", "pipe", "pipe"]);

  // 普通 .bat 脚本回退 shell:true，同样必须 windowsHide:true + detached:false
  const batSpec = buildSpawnSpec(`"C:\\tools\\custom.bat" --flag ok`, {
    platform: "win32",
    cwd: "C:\\Work",
    env: { Path: "C:\\Windows\\System32" },
  });
  assert.equal(batSpec.file, "C:\\tools\\custom.bat");
  assert.deepEqual(batSpec.args, ["--flag", "ok"]);
  assert.equal(batSpec.options.shell, true);
  assert.equal(batSpec.options.detached, false);
  assert.equal(batSpec.options.windowsHide, true);

  // POSIX 下继续使用 shell:true + detached:true 以支持负 PID 杀整组
  const posixSpec = buildSpawnSpec("claude -p 'hello'", { platform: "darwin", cwd: "/tmp", env: { PATH: "/usr/bin" } });
  assert.equal(posixSpec.file, "claude -p 'hello'");
  assert.equal(posixSpec.args, null);
  assert.equal(posixSpec.options.shell, true);
  assert.equal(posixSpec.options.detached, true);

  // R3 回归：Windows 下带点命令名（如 python3.11）不能被当作已有可执行扩展名，必须继续解析为 .exe/.cmd
  const dottedSpec = buildSpawnSpec("python3.11 -V", {
    platform: "win32",
    cwd: "C:\\Work",
    env: { Path: "C:\\Python", PATHEXT: ".COM;.EXE;.BAT;.CMD" },
    whichFn: (bin) => (bin === "python3.11" ? "C:\\Python\\python3.11.exe" : null),
  });
  assert.equal(dottedSpec.file, "C:\\Python\\python3.11.exe");
  assert.deepEqual(dottedSpec.args, ["-V"]);
  assert.equal(dottedSpec.options.shell, false);
});

test("resolveNpmCmdShim: 标准 npm .cmd shim 直跑 node 绕过 cmd.exe，自定义环境变量或路径穿越安全回退", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-shim-"));
  try {
    const cliDir = path.join(tmpDir, "node_modules", "@demo", "cli");
    fs.mkdirSync(cliDir, { recursive: true });
    const entryJs = path.join(cliDir, "index.js");
    fs.writeFileSync(entryJs, "console.log('ok');\n");

    const stdShim = path.join(tmpDir, "demo.cmd");
    fs.writeFileSync(
      stdShim,
      [
        "@ECHO off",
        "GOTO start",
        ":find_dp0",
        "SET dp0=%~dp0",
        "EXIT /b",
        ":start",
        "SETLOCAL",
        "CALL :find_dp0",
        'IF EXIST "%dp0%\\node.exe" (',
        '  SET "_prog=%dp0%\\node.exe"',
        ") ELSE (",
        '  SET "_prog=node"',
        "  SET PATHEXT=%PATHEXT:;.JS;=;%",
        ")",
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@demo\\cli\\index.js" %*',
      ].join("\r\n")
    );

    const parsed = resolveNpmCmdShim(stdShim, { execPath: "/usr/local/bin/node" });
    assert.ok(parsed, "标准 npm .cmd shim 应被识别直跑");
    assert.equal(parsed.node, "/usr/local/bin/node");
    assert.deepEqual(parsed.args, [entryJs]);

    const winSpec = buildSpawnSpec(`"${stdShim}" -p "line1\nline2"`, {
      platform: "win32",
      cwd: tmpDir,
      env: { Path: tmpDir },
      execPath: "/usr/local/bin/node",
    });
    assert.equal(winSpec.file, "/usr/local/bin/node");
    assert.deepEqual(winSpec.args, [entryJs, "-p", "line1\nline2"]);
    assert.equal(winSpec.options.shell, false, "直跑 npm shim 不再经由 cmd.exe");
    assert.equal(winSpec.options.detached, false);
    assert.equal(winSpec.options.windowsHide, true);

    // 含自定义环境变量的 .cmd 必须拒绝跳过，回退 shell:true
    const customEnvShim = path.join(tmpDir, "custom.cmd");
    fs.writeFileSync(
      customEnvShim,
      '@ECHO off\r\nSET MY_SECRET_FLAG=1\r\n"%_prog%" "%dp0%\\node_modules\\@demo\\cli\\index.js" %*\r\n'
    );
    assert.equal(resolveNpmCmdShim(customEnvShim), null);

    // 含路径穿越的 .cmd 必须拒绝跳过
    const escapeShim = path.join(tmpDir, "escape.cmd");
    fs.writeFileSync(escapeShim, '@ECHO off\r\n"%_prog%" "%dp0%\\..\\outside.js" %*\r\n');
    assert.equal(resolveNpmCmdShim(escapeShim), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("resolveNodeCmdShim: 识别 Pi 等轻量 node <launcher.js> .cmd 启动器并直跑 node，拒绝多命令或路径穿越", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-pi-shim-"));
  try {
    const launcherJs = path.join(tmpDir, "pi-launcher.js");
    fs.writeFileSync(launcherJs, "console.log('pi ok');\n");

    const piCmd = path.join(tmpDir, "pi.cmd");
    fs.writeFileSync(piCmd, '@echo off\r\nnode "%~dp0\\pi-launcher.js" %*\r\n');
    const parsed = resolveNodeCmdShim(piCmd, { execPath: "/usr/local/bin/node" });
    assert.ok(parsed, "轻量 node pi-launcher.js .cmd 应被识别直跑");
    assert.equal(parsed.node, "/usr/local/bin/node");
    assert.deepEqual(parsed.args, [launcherJs]);

    const piRelCmd = path.join(tmpDir, "pi-rel.cmd");
    fs.writeFileSync(piRelCmd, "@node pi-launcher.js %*\r\n");
    const parsedRel = resolveNodeCmdShim(piRelCmd, { execPath: "/usr/local/bin/node" });
    assert.ok(parsedRel, "相对路径 node pi-launcher.js %* 应被识别直跑");
    assert.deepEqual(parsedRel.args, [launcherJs]);

    const winSpec = buildSpawnSpec(`"${piCmd}" -p --mode json "第一行\n第二行"`, {
      platform: "win32",
      cwd: tmpDir,
      env: { Path: tmpDir },
      execPath: "/usr/local/bin/node",
    });
    assert.equal(winSpec.file, "/usr/local/bin/node");
    assert.deepEqual(winSpec.args, [launcherJs, "-p", "--mode", "json", "第一行\n第二行"]);
    assert.equal(winSpec.options.shell, false);
    assert.equal(winSpec.options.windowsHide, true);

    const multiCmd = path.join(tmpDir, "multi.cmd");
    fs.writeFileSync(multiCmd, "@echo off\r\ncall setup.bat\r\nnode pi-launcher.js %*\r\n");
    assert.equal(resolveNodeCmdShim(multiCmd), null, "含额外批处理命令的 .cmd 必须回退 shell:true");

    // R1 回归：setlocal / endlocal 后面夹带 & 命令时绝不可被当成无副作用样板行跳过
    const setlocalInjectCmd = path.join(tmpDir, "setlocal-inject.cmd");
    fs.writeFileSync(setlocalInjectCmd, "@echo off\r\nsetlocal & set FOO=bar\r\nnode pi-launcher.js %*\r\n");
    assert.equal(resolveNodeCmdShim(setlocalInjectCmd), null, "setlocal 后夹带 & 命令不得解包");

    const endlocalInjectCmd = path.join(tmpDir, "endlocal-inject.cmd");
    fs.writeFileSync(endlocalInjectCmd, "@echo off\r\nnode pi-launcher.js %*\r\nendlocal & goto :x\r\n");
    assert.equal(resolveNodeCmdShim(endlocalInjectCmd), null, "endlocal 后夹带 & 命令不得解包");

    // 真实 Pi Windows 启动器（NUC 实测模板）：SET "node=node" + "%node%" "%~dp0pi-launcher.js" %* + 9009 检查
    const realPiCmd = path.join(tmpDir, "pi-official.cmd");
    fs.writeFileSync(
      realPiCmd,
      [
        "@ECHO off",
        "SETLOCAL",
        'SET "node=node"',
        '"%node%" "%~dp0pi-launcher.js" %*',
        'SET "pi_exit_code=%ERRORLEVEL%"',
        'IF "%pi_exit_code%"=="9009" (',
        '  IF "%node%"=="node" (',
        '    "%SystemRoot%\\System32\\where.exe" /Q node',
        "    IF ERRORLEVEL 1 GOTO node_missing",
        '  ) ELSE IF NOT EXIST "%node%" GOTO node_missing',
        ")",
        "EXIT /B %pi_exit_code%",
        ":node_missing",
        "ECHO Pi could not find Node.js. 1>&2",
        "EXIT /B %pi_exit_code%",
      ].join("\r\n")
    );
    const parsedOfficial = resolveNodeCmdShim(realPiCmd, { execPath: "/usr/local/bin/node" });
    assert.ok(parsedOfficial, "Pi 官方 Windows pi.cmd 应被解包直跑 node");
    assert.equal(parsedOfficial.node, "/usr/local/bin/node");
    assert.deepEqual(parsedOfficial.args, [launcherJs]);

    const officialSpec = buildSpawnSpec(`"${realPiCmd}" -p --mode json "### 当前执行节点身份\n你是什么模型"`, {
      platform: "win32",
      cwd: tmpDir,
      env: { Path: tmpDir },
      execPath: "/usr/local/bin/node",
    });
    assert.equal(officialSpec.file, "/usr/local/bin/node");
    assert.deepEqual(officialSpec.args, [launcherJs, "-p", "--mode", "json", "### 当前执行节点身份\n你是什么模型"]);
    assert.equal(officialSpec.options.shell, false, "Pi 官方启动器必须绕过 cmd.exe 防止截断多行 Prompt");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("formatSpawnError: Windows 遇无扩展名文件的 ENOENT 输出可读诊断并提示可用入口", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-enoent-"));
  try {
    const shFile = path.join(tmpDir, "pi");
    const cmdFile = path.join(tmpDir, "pi.cmd");
    fs.writeFileSync(shFile, "#!/bin/sh\nexec node pi-launcher.js \"$@\"\n");
    fs.writeFileSync(cmdFile, '@echo off\r\nnode "%~dp0\\pi-launcher.js" %*\r\n');

    const rawErr = Object.assign(new Error(`spawn ${shFile} ENOENT`), { code: "ENOENT" });
    const formatted = formatSpawnError(rawErr, { file: shFile }, { platform: "win32", env: { PATHEXT: ".COM;.EXE;.BAT;.CMD" } });
    assert.equal(formatted.code, "ENOENT");
    assert.ok(formatted.message.includes("目标文件存在但不是 Windows 可执行形式"));
    assert.ok(formatted.message.includes(cmdFile));
    assert.ok(formatted.message.includes("ah workers scan"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runDetachedCommand: 支持外部 AbortSignal 及时中止长耗时子进程", async () => {
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 120);
  const t0 = Date.now();
  const res = await runDetachedCommand(
    `"${process.execPath}" -e "setTimeout(() => {}, 10000)"`,
    null,
    30,
    os.tmpdir(),
    null,
    { signal: ac.signal }
  );
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 3000, `AbortSignal 应快速中止子进程，实测 ${elapsed}ms`);
  assert.notEqual(res.code, 0);
});

async function waitUntilDead(pid, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    if (!alive) return true;
    if (process.platform === "linux") {
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
        const rparen = stat.lastIndexOf(")");
        if (rparen >= 0 && stat.slice(rparen + 2, rparen + 3) === "Z") return true;
      } catch {
        return true;
      }
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  return false;
}

test("runDetachedCommand: 孙进程继承 stdio 管道时不永挂，按主进程真实退出码收口并清理同组残留（Issue #110）", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-grandchild-"));
  const pidFile = path.join(tmpDir, "guard.pid");
  const scriptFile = path.join(tmpDir, "parent.mjs");
  fs.writeFileSync(
    scriptFile,
    [
      'import fs from "node:fs";',
      'import { spawn } from "node:child_process";',
      'const guard = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], { stdio: "inherit" });',
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(guard.pid));`,
      'guard.unref();',
      'fs.writeSync(1, "WORKER_DONE_OK\\n");',
      'process.exit(Number(process.env.TEST_EXIT_CODE || 0));',
    ].join("\n")
  );
  try {
    const t0 = Date.now();
    const res = await runDetachedCommand(
      `"${process.execPath}" "${scriptFile}"`,
      null,
      30,
      tmpDir,
      { TEST_EXIT_CODE: "0" },
      { exitDrainGraceMs: 120, exitCleanupKillMs: 150 }
    );
    const elapsed = Date.now() - t0;
    assert.equal(res.code, 0, "必须保留主进程的真实退出码 0，而非误判为超时或 SIGKILL");
    assert.ok(res.stdout.includes("WORKER_DONE_OK"), "必须保留主进程已输出的内容");
    assert.ok(elapsed < 3000, `不应挂死到 timeoutSec，实测 ${elapsed}ms`);

    if (process.platform !== "win32") {
      const guardPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      assert.ok(guardPid > 0);
      const dead = await waitUntilDead(guardPid, 2000);
      assert.equal(dead, true, "POSIX 下同组残留孙进程应已被 SIGTERM/SIGKILL 清理");
    }

    // 非零退出码同样应按真实退出码收口
    const resFail = await runDetachedCommand(
      `"${process.execPath}" "${scriptFile}"`,
      null,
      30,
      tmpDir,
      { TEST_EXIT_CODE: "2" },
      { exitDrainGraceMs: 100, exitCleanupKillMs: 120 }
    );
    assert.equal(resFail.code, 2, "孙进程占着管道时也应保留主进程非零退出码 2");
  } finally {
    try {
      const guardPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      if (guardPid > 0) process.kill(guardPid, "SIGKILL");
    } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runDetachedCommand: 孙进程忽略 SIGTERM 时升级 SIGKILL 并拆掉 stdio 及时收口", async () => {
  if (process.platform === "win32") return;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-stubborn-"));
  const pidFile = path.join(tmpDir, "stubborn.pid");
  const readyFile = path.join(tmpDir, "stubborn.ready");
  const scriptFile = path.join(tmpDir, "parent-stubborn.mjs");
  const guardScript = `
    import fs from "node:fs";
    process.on("SIGTERM", () => {});
    fs.writeFileSync(${JSON.stringify(readyFile)}, "1");
    setInterval(() => {}, 10000);
  `;
  fs.writeFileSync(
    scriptFile,
    [
      'import fs from "node:fs";',
      'import { spawn } from "node:child_process";',
      `const guard = spawn(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(guardScript)}], { stdio: "inherit" });`,
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(guard.pid));`,
      'guard.unref();',
      `const deadline = Date.now() + 5000; while (!fs.existsSync(${JSON.stringify(readyFile)}) && Date.now() < deadline) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); }`,
      'fs.writeSync(1, "STUBBORN_PARENT_OK\\n");',
      'process.exit(0);',
    ].join("\n")
  );
  try {
    const t0 = Date.now();
    const res = await runDetachedCommand(
      `"${process.execPath}" "${scriptFile}"`,
      null,
      30,
      tmpDir,
      null,
      { exitDrainGraceMs: 120, exitCleanupKillMs: 150 }
    );
    const elapsed = Date.now() - t0;
    assert.equal(res.code, 0);
    assert.ok(res.stdout.includes("STUBBORN_PARENT_OK"));
    assert.ok(elapsed < 5000, `忽略 SIGTERM 的孙进程应升级 SIGKILL 快速收口，实测 ${elapsed}ms`);

    const guardPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    const dead = await waitUntilDead(guardPid, 2000);
    assert.equal(dead, true, "忽略 SIGTERM 的同组孙进程应被 SIGKILL 彻底清理");
  } finally {
    try {
      const guardPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      if (guardPid > 0) process.kill(guardPid, "SIGKILL");
    } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runDetachedCommand: 正常无残留子进程在 close 时零延迟收口，不等待 exitDrainGraceMs", async () => {
  const t0 = Date.now();
  const res = await runDetachedCommand(
    `"${process.execPath}" -e "require('node:fs').writeSync(1, 'FAST_OK')"`,
    null,
    30,
    os.tmpdir(),
    null,
    { exitDrainGraceMs: 5000, exitCleanupKillMs: 5000 }
  );
  const elapsed = Date.now() - t0;
  assert.equal(res.code, 0);
  assert.equal(res.stdout, "FAST_OK");
  assert.ok(elapsed < 2000, `正常命令应在 close 时立即收口，不应等待 5000ms 宽限，实测 ${elapsed}ms`);
});
