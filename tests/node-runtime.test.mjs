import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runDoctor } from "../src/cli/doctor.mjs";
import { scheduleDaemonRestartOutside, RESTART_DEFERRED_EXIT } from "../src/cli/self-restart.mjs";
import {
  bootstrapAndVerify,
  computeProxyFingerprint,
  isLaunchdJobHealthy,
  parseLaunchctlPrint,
  renderPlist,
  renderSystemdUnit,
  service,
  windowsServicePath,
} from "../src/cli/service.mjs";
import { hasInstalledService, update } from "../src/cli/update.mjs";
import {
  inspectInstalledService,
  isVersionedNodePath,
  resolveStableNodeExec,
  sanitizeServicePath,
  unitTextTargetsConfig,
} from "../src/core/node-runtime.mjs";

function makeVirtualFs({ files = {}, symlinks = {}, realpathThrows = false, omitRealpath = false } = {}) {
  const norm = (p) => String(p || "").replaceAll("\\", "/");
  const fileSet = new Set(Object.keys(files).map(norm));
  const linkMap = new Map(Object.entries(symlinks).map(([k, v]) => [norm(k), v]));

  const fsObj = {
    existsSync(p) {
      const k = norm(p);
      return fileSet.has(k) || linkMap.has(k);
    },
    readFileSync(p) {
      const k = norm(p);
      if (Object.prototype.hasOwnProperty.call(files, p)) return files[p];
      for (const [fk, fv] of Object.entries(files)) {
        if (norm(fk) === k) return fv;
      }
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
    },
  };
  if (!omitRealpath) {
    fsObj.realpathSync = (p) => {
      if (realpathThrows) throw new Error("realpath failure");
      const k = norm(p);
      if (linkMap.has(k)) return linkMap.get(k);
      if (fileSet.has(k)) return p;
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
    };
  }
  return fsObj;
}

test("node-runtime: isVersionedNodePath 精准区分易失版本路径与稳定入口", () => {
  const versioned = [
    "/opt/homebrew/Cellar/node/26.13.1_2/bin/node",
    "/opt/homebrew/Cellar/node/26.13.1_2/bin",
    "/usr/local/Cellar/node@24/24.1.0/bin/node",
    "/home/linuxbrew/.linuxbrew/Cellar/node/24.0.0/bin/node",
    "/Users/u/.local/node-v24/node-v24.1.0-darwin-arm64/bin/node",
    "/Users/u/.local/node-v24/node-v24.1.0-darwin-arm64/bin",
    "/Users/u/.nvm/versions/node/v24.1.0/bin/node",
    "/Users/u/.local/share/fnm/node-versions/v24.1.0/installation/bin/node",
    "/Users/u/.local/state/fnm_multishells/12345_678/bin/node",
    "/Users/u/.asdf/installs/nodejs/24.1.0/bin/node",
    "/Users/u/.local/share/mise/installs/node/24.1.0/bin/node",
    "/Users/u/.volta/tools/image/node/24.1.0/bin/node",
    "C:\\Users\\u\\scoop\\apps\\nodejs\\24.1.0\\node.exe",
    "C:\\Users\\u\\scoop\\apps\\nodejs-lts\\22.12.0\\node.exe",
  ];
  for (const p of versioned) {
    assert.equal(isVersionedNodePath(p), true, `应识别为版本化路径: ${p}`);
  }

  const stable = [
    "/opt/homebrew/bin/node",
    "/opt/homebrew/opt/node/bin/node",
    "/opt/homebrew/opt/node@24/bin/node",
    "/usr/local/bin/node",
    "/usr/bin/node",
    "/home/linuxbrew/.linuxbrew/bin/node",
    "/Users/u/.local/bin/node",
    "/Users/u/.local/node/bin/node",
    "/Users/u/.volta/bin/node",
    "/Users/u/.local/share/mise/shims/node",
    "/Users/u/.asdf/shims/node",
    "/Users/u/.local/share/fnm/aliases/default/bin/node",
    "C:\\Program Files\\nodejs\\node.exe",
    "C:\\Users\\u\\scoop\\apps\\nodejs\\current\\node.exe",
    "C:\\Users\\u\\scoop\\shims\\node.exe",
  ];
  for (const p of stable) {
    assert.equal(isVersionedNodePath(p), false, `稳定入口不应判为版本化: ${p}`);
  }
});

test("node-runtime: resolveStableNodeExec 覆盖 Homebrew/Linuxbrew/install.sh/Volta/mise/asdf/fnm/Scoop/nvm 与异常兜底", () => {
  // 1. Apple Silicon Homebrew
  {
    const cellar = "/opt/homebrew/Cellar/node/26.13.1_2/bin/node";
    const link = "/opt/homebrew/bin/node";
    const res = resolveStableNodeExec({
      execPath: cellar,
      platform: "darwin",
      fsImpl: makeVirtualFs({ files: { [cellar]: "bin" }, symlinks: { [link]: cellar } }),
    });
    assert.equal(res.execPath, link);
    assert.equal(res.isStable, true);
    assert.equal(res.changed, true);
  }

  // 2. Intel Homebrew & Linuxbrew
  for (const [cellar, link, plat] of [
    ["/usr/local/Cellar/node/24.1.0/bin/node", "/usr/local/bin/node", "darwin"],
    ["/home/linuxbrew/.linuxbrew/Cellar/node/24.0.0/bin/node", "/home/linuxbrew/.linuxbrew/bin/node", "linux"],
  ]) {
    const res = resolveStableNodeExec({
      execPath: cellar,
      platform: plat,
      fsImpl: makeVirtualFs({ files: { [cellar]: "bin" }, symlinks: { [link]: cellar } }),
    });
    assert.equal(res.execPath, link);
    assert.equal(res.isStable, true);
  }

  // 3. keg-only node@24：/opt/homebrew/bin/node 指向 node@22 时，不得劫持，必须落到 opt/node@24/bin/node
  {
    const cellar24 = "/opt/homebrew/Cellar/node@24/24.1.0/bin/node";
    const cellar22 = "/opt/homebrew/Cellar/node/22.0.0/bin/node";
    const res = resolveStableNodeExec({
      execPath: cellar24,
      platform: "darwin",
      fsImpl: makeVirtualFs({
        files: { [cellar24]: "24", [cellar22]: "22" },
        symlinks: {
          "/opt/homebrew/bin/node": cellar22,
          "/opt/homebrew/opt/node@24/bin/node": cellar24,
        },
      }),
    });
    assert.equal(res.execPath, "/opt/homebrew/opt/node@24/bin/node");
    assert.equal(res.isStable, true);
  }

  // 3b. Homebrew 升级但尚未 brew cleanup（旧 Cellar 仍在，软链已指新小版本）：同 formula 安全收敛且不跨 formula 劫持
  {
    const oldCellar = "/opt/homebrew/Cellar/node/26.13.1_2/bin/node";
    const newCellar = "/opt/homebrew/Cellar/node/26.14.0/bin/node";
    const res = resolveStableNodeExec({
      execPath: oldCellar,
      platform: "darwin",
      fsImpl: makeVirtualFs({
        files: { [oldCellar]: "old", [newCellar]: "new" },
        symlinks: { "/opt/homebrew/bin/node": newCellar },
      }),
    });
    assert.equal(res.execPath, "/opt/homebrew/bin/node");
    assert.equal(res.isStable, true);
    assert.equal(res.reason, "same-formula-symlink");

    // node@24 在 opt/node@24 不存在且 /opt/homebrew/bin/node 指向主 formula node 时，绝不跨 formula 误收敛
    const oldCellar24 = "/opt/homebrew/Cellar/node@24/24.1.0/bin/node";
    const res24 = resolveStableNodeExec({
      execPath: oldCellar24,
      platform: "darwin",
      fsImpl: makeVirtualFs({
        files: { [oldCellar24]: "24", [newCellar]: "26" },
        symlinks: { "/opt/homebrew/bin/node": newCellar },
      }),
    });
    assert.equal(res24.execPath, oldCellar24);
    assert.equal(res24.isStable, false);
  }

  // 4. 自家 install.sh
  {
    const home = "/home/alice";
    const real = `${home}/.local/node-v24/node-v24.1.0-linux-x64/bin/node`;
    const link = `${home}/.local/bin/node`;
    const res = resolveStableNodeExec({
      execPath: real,
      homeDir: home,
      platform: "linux",
      fsImpl: makeVirtualFs({ files: { [real]: "bin" }, symlinks: { [link]: real } }),
    });
    assert.equal(res.execPath, link);
    assert.equal(res.isStable, true);
  }

  // 5. Volta / mise / asdf 非软链官方 shim
  for (const [execPath, shim, plat] of [
    ["/Users/u/.volta/tools/image/node/24.1.0/bin/node", "/Users/u/.volta/bin/node", "darwin"],
    ["/Users/u/.local/share/mise/installs/node/24.1.0/bin/node", "/Users/u/.local/share/mise/shims/node", "linux"],
    ["/Users/u/.asdf/installs/nodejs/24.1.0/bin/node", "/Users/u/.asdf/shims/node", "linux"],
  ]) {
    const res = resolveStableNodeExec({
      execPath,
      homeDir: "/Users/u",
      platform: plat,
      fsImpl: makeVirtualFs({ files: { [execPath]: "bin", [shim]: "shim" } }),
    });
    assert.equal(res.execPath, shim);
    assert.equal(res.isStable, true);
    assert.equal(res.changed, true);
  }

  // 6. fnm（包括 fnm_multishells）
  {
    const home = "/Users/u";
    const verBin = `${home}/.local/share/fnm/node-versions/v24.1.0/installation/bin/node`;
    const multi = `${home}/.local/state/fnm_multishells/999_1/bin/node`;
    const alias = `${home}/.local/share/fnm/aliases/default/bin/node`;
    const res = resolveStableNodeExec({
      execPath: multi,
      homeDir: home,
      platform: "darwin",
      fsImpl: makeVirtualFs({
        files: { [verBin]: "bin" },
        symlinks: { [multi]: verBin, [alias]: verBin },
      }),
    });
    assert.equal(res.execPath, alias);
    assert.equal(res.isStable, true);
  }

  // 7. Windows Scoop current 与 shim 兜底
  {
    const verExe = "C:\\Users\\u\\scoop\\apps\\nodejs\\24.1.0\\node.exe";
    const curExe = "C:\\Users\\u\\scoop\\apps\\nodejs\\current\\node.exe";
    const resCur = resolveStableNodeExec({
      execPath: verExe,
      homeDir: "C:\\Users\\u",
      platform: "win32",
      fsImpl: makeVirtualFs({ files: { [verExe]: "bin" }, symlinks: { [curExe]: verExe } }),
    });
    assert.equal(resCur.execPath, curExe);
    assert.equal(resCur.isStable, true);

    const shimExe = "C:\\Users\\u\\scoop\\shims\\node.exe";
    const resShim = resolveStableNodeExec({
      execPath: verExe,
      homeDir: "C:\\Users\\u",
      platform: "win32",
      fsImpl: makeVirtualFs({ files: { [verExe]: "bin", [shimExe]: "shim" } }),
    });
    assert.equal(resShim.execPath, shimExe);
    assert.equal(resShim.isStable, true);
  }

  // 8. 纯 nvm 回退：即使系统同时装有 /opt/homebrew/bin/node 也不得跨来源劫持
  {
    const nvmBin = "/Users/u/.nvm/versions/node/v24.1.0/bin/node";
    const brewBin = "/opt/homebrew/Cellar/node/26.0.0/bin/node";
    const res = resolveStableNodeExec({
      execPath: nvmBin,
      homeDir: "/Users/u",
      platform: "darwin",
      fsImpl: makeVirtualFs({
        files: { [nvmBin]: "nvm", [brewBin]: "brew" },
        symlinks: { "/opt/homebrew/bin/node": brewBin },
      }),
    });
    assert.equal(res.execPath, nvmBin);
    assert.equal(res.isStable, false);
    assert.equal(res.changed, false);
  }

  // 9. mock fsImpl 缺 realpathSync 或抛错时安全兜底不崩溃
  {
    const cellar = "/opt/homebrew/Cellar/node/26.13.1_2/bin/node";
    const link = "/opt/homebrew/bin/node";
    const noRealpath = resolveStableNodeExec({
      execPath: cellar,
      platform: "darwin",
      fsImpl: makeVirtualFs({ files: { [link]: "bin" }, omitRealpath: true }),
    });
    assert.equal(noRealpath.execPath, link);
    assert.equal(noRealpath.isStable, true);

    const throwsRealpath = resolveStableNodeExec({
      execPath: cellar,
      platform: "darwin",
      fsImpl: makeVirtualFs({ files: { [link]: "bin" }, realpathThrows: true }),
    });
    assert.equal(throwsRealpath.execPath, link);
    assert.equal(throwsRealpath.isStable, true);
  }
});

test("node-runtime: sanitizeServicePath 与 windowsServicePath 剥离易失目录并保留回退目录", () => {
  const cleanMac = sanitizeServicePath({
    rawPath: "/opt/homebrew/Cellar/node/26.13.1_2/bin:/Users/u/.local/node-v24/node-v24.0.0-darwin-arm64/bin:/Users/u/.cargo/bin:/opt/homebrew/bin",
    nodeExec: "/opt/homebrew/bin/node",
    homeDir: "/Users/u",
    platform: "darwin",
  });
  const partsMac = cleanMac.split(":");
  assert.equal(partsMac[0], "/opt/homebrew/bin");
  assert.equal(partsMac.some((p) => p.includes("Cellar")), false);
  assert.equal(partsMac.some((p) => p.includes("node-v24.0.0")), false);
  assert.ok(partsMac.includes("/Users/u/.cargo/bin"));
  assert.equal(partsMac.filter((p) => p === "/opt/homebrew/bin").length, 1);

  // 回退 nvm 路径时必须保留 dirname(nodeExec)，同时剥离其他无关版本化目录
  const cleanNvm = sanitizeServicePath({
    rawPath: "/opt/homebrew/Cellar/node/26.0.0/bin:/Users/u/.nvm/versions/node/v24.1.0/bin:/usr/bin",
    nodeExec: "/Users/u/.nvm/versions/node/v24.1.0/bin/node",
    homeDir: "/Users/u",
    platform: "darwin",
  });
  const partsNvm = cleanNvm.split(":");
  assert.equal(partsNvm[0], "/Users/u/.nvm/versions/node/v24.1.0/bin");
  assert.equal(partsNvm.some((p) => p.includes("Cellar")), false);

  const winPath = windowsServicePath(
    "C:\\Users\\u\\.a2a-hub",
    "C:\\Users\\u\\scoop\\apps\\nodejs\\24.1.0;C:\\Windows\\System32",
    "C:\\Users\\u\\scoop\\apps\\nodejs\\current\\node.exe",
  );
  assert.equal(winPath.includes("24.1.0"), false);
  assert.ok(winPath.startsWith("C:\\Users\\u\\scoop\\apps\\nodejs\\current;C:\\Users\\u\\.a2a-hub\\bin;"));
});

test("launchctl print 解析、健康判定与 bootstrapAndVerify 诊断", async () => {
  const runningOut = `gui/501/ah-hub.mac = {\n\tactive count = 1\n\tstate = running\n\tpid = 43210\n\tprogram = /opt/homebrew/bin/node\n\tlast exit code = 0\n}`;
  const parsedRun = parseLaunchctlPrint(runningOut);
  assert.equal(parsedRun.state, "running");
  assert.equal(parsedRun.activeCount, 1);
  assert.equal(parsedRun.pid, 43210);
  assert.equal(parsedRun.program, "/opt/homebrew/bin/node");
  assert.equal(isLaunchdJobHealthy(parsedRun), true);

  const zombieOut = `gui/501/ah-hub.mac = {\n\tactive count = 0\n\tstate = spawn scheduled\n\tprogram = /opt/homebrew/Cellar/node/26.0.0/bin/node\n\tlast exit code = 78: EX_CONFIG\n}`;
  const parsedZombie = parseLaunchctlPrint(zombieOut);
  assert.equal(parsedZombie.state, "spawn scheduled");
  assert.equal(parsedZombie.activeCount, 0);
  assert.equal(parsedZombie.lastExitCode, 78);
  assert.equal(parsedZombie.lastExitReason, "EX_CONFIG");
  assert.equal(isLaunchdJobHealthy(parsedZombie), false);
  assert.equal(isLaunchdJobHealthy({ state: "running", activeCount: 0, pid: null }), false);
  assert.equal(isLaunchdJobHealthy({ state: "spawn failed", activeCount: 0, pid: null }), false);

  // bootstrapAndVerify 成功（首轮 spawn scheduled，沉降后转为 running）
  let printSeq = 0;
  const okExec = (_cmd, args) => {
    if (args[0] === "bootstrap") return "";
    if (args[0] === "print") {
      printSeq += 1;
      if (printSeq === 1) return "\tactive count = 0\n\tstate = spawn scheduled\n";
      return runningOut;
    }
    return "";
  };
  const verified = await bootstrapAndVerify(okExec, "501", "ah-hub.mac", "/tmp/a.plist", {
    settleMs: 0,
    intervalMs: 1,
    healthTimeoutMs: 20,
    sleep: async () => {},
  });
  assert.equal(verified.pid, 43210);

  // bootstrapAndVerify 遇到 EX_CONFIG (78) 必须抛错并给出清晰诊断
  const exConfigExec = (_cmd, args) => {
    if (args[0] === "bootstrap") return "";
    if (args[0] === "print") return zombieOut;
    return "";
  };
  await assert.rejects(
    () => bootstrapAndVerify(exConfigExec, "501", "ah-hub.mac", "/tmp/a.plist", {
      settleMs: 0,
      intervalMs: 1,
      healthTimeoutMs: 20,
      sleep: async () => {},
    }),
    /78.*EX_CONFIG.*\/opt\/homebrew\/Cellar\/node\/26\.0\.0\/bin\/node/,
  );

  // 持续 spawn scheduled + active count = 0 也不得静默成功
  const stuckScheduledExec = (_cmd, args) => {
    if (args[0] === "bootstrap") return "";
    if (args[0] === "print") return "\tactive count = 0\n\tstate = spawn scheduled\n";
    return "";
  };
  await assert.rejects(
    () => bootstrapAndVerify(stuckScheduledExec, "501", "ah-hub.mac", "/tmp/a.plist", {
      settleMs: 0,
      intervalMs: 1,
      healthTimeoutMs: 5,
      sleep: async () => {},
    }),
    /未能进入健康运行态.*spawn scheduled/,
  );
});

test("renderPlist / renderSystemdUnit / scheduleDaemonRestartOutside 写入稳定路径", () => {
  const cellar = "/opt/homebrew/Cellar/node/26.13.1_2/bin/node";
  const stable = "/opt/homebrew/bin/node";
  const vfs = makeVirtualFs({ files: { [cellar]: "bin" }, symlinks: { [stable]: cellar } });

  const plist = renderPlist({
    label: "ah-hub.box",
    appBin: "/app/bin/ah.mjs",
    configDir: "/cfg",
    role: "hub",
    logPath: "/cfg/daemon.log",
    execPath: cellar,
    env: { PATH: "/opt/homebrew/Cellar/node/26.13.1_2/bin:/usr/bin", HTTPS_PROXY: "http://127.0.0.1:7890" },
    homeDir: "/Users/u",
    fsImpl: vfs,
  });
  assert.ok(plist.includes(`<string>${stable}</string>`));
  assert.equal(plist.includes("Cellar"), false);
  assert.ok(plist.includes("<key>NODE_USE_ENV_PROXY</key><string>1</string>"));

  const unit = renderSystemdUnit({
    role: "hub",
    node: "srv",
    appBin: "/app/bin/ah.mjs",
    configDir: "/cfg",
    nodeExec: "/home/linuxbrew/.linuxbrew/Cellar/node/24.0.0/bin/node",
    homeDir: "/home/u",
    fsImpl: makeVirtualFs({
      files: { "/home/linuxbrew/.linuxbrew/Cellar/node/24.0.0/bin/node": "bin" },
      symlinks: { "/home/linuxbrew/.linuxbrew/bin/node": "/home/linuxbrew/.linuxbrew/Cellar/node/24.0.0/bin/node" },
    }),
  });
  assert.ok(unit.includes('ExecStart="/home/linuxbrew/.linuxbrew/bin/node" "/app/bin/ah.mjs" daemon'));

  let spawnedCmd = "";
  const deferred = scheduleDaemonRestartOutside({
    execPath: cellar,
    commandParts: ["/app/bin/ah.mjs", "service"],
    platform: "darwin",
    fsImpl: vfs,
    spawnFn: (cmd) => {
      spawnedCmd = cmd;
      return { pid: 123, unref() {}, on() {} };
    },
  });
  assert.equal(deferred.ok, true);
  assert.equal(spawnedCmd, stable);
});

test("macOS / Linux / Windows: service 安装、--ensure 四合一收敛与 service.env 统一生命周期", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-svc-converge-"));
  const home = path.join(root, "home");
  const appDir = path.join(root, "app");
  const appBin = path.join(appDir, "bin", "ah.mjs");
  const stableBinDir = path.join(root, "brew", "bin");
  const cellarBinDir = path.join(root, "brew", "Cellar", "node", "26.1.0", "bin");
  const stableNode = path.join(stableBinDir, "node");
  const cellarNode = path.join(cellarBinDir, "node");

  fs.mkdirSync(path.join(appDir, "bin"), { recursive: true });
  fs.mkdirSync(stableBinDir, { recursive: true });
  fs.mkdirSync(cellarBinDir, { recursive: true });
  fs.writeFileSync(appBin, "#!/usr/bin/env node\n");
  fs.writeFileSync(cellarNode, "#!/bin/sh\n");
  fs.symlinkSync(cellarNode, stableNode);

  try {
    // --- A. macOS: 普通安装写 0600 service.env，--ensure 检测僵尸/Cellar漂移/appBin漂移/健康跳过，--remove 清理 service.env ---
    const macCfg = path.join(home, ".a2a-hub");
    fs.mkdirSync(macCfg, { recursive: true });
    fs.writeFileSync(path.join(macCfg, "config.json"), JSON.stringify({ mode: "hub", deviceId: "mac" }));

    let macLoaded = false;
    let macPrintStdout = `\tactive count = 1\n\tstate = running\n\tpid = 8888\n\tprogram = ${stableNode}\n`;
    const macExecCalls = [];
    const macExec = (cmd, args = []) => {
      macExecCalls.push([cmd, ...args]);
      if (cmd === "launchctl" && args[0] === "bootstrap") {
        macLoaded = true;
        return "";
      }
      if (cmd === "launchctl" && args[0] === "bootout") {
        macLoaded = false;
        return "";
      }
      if (cmd === "launchctl" && args[0] === "print") {
        if (!macLoaded) throw new Error("Could not find service");
        return macPrintStdout;
      }
      return "";
    };

    const rcInstall = await service(macCfg, {}, appDir, {
      platform: "darwin",
      homedir: () => home,
      getuid: () => 501,
      execPath: cellarNode,
      env: { PATH: `${cellarBinDir}:/usr/bin` },
      execFileSync: macExec,
      sleep: async () => {},
    });
    assert.equal(rcInstall, 0);
    const plistPath = path.join(home, "Library", "LaunchAgents", "ah-hub.mac.plist");
    const macPlist = fs.readFileSync(plistPath, "utf8");
    assert.ok(macPlist.includes(`<string>${stableNode}</string>`));
    assert.equal(macPlist.includes("Cellar"), false);
    const svcEnvPath = path.join(macCfg, "service.env");
    assert.equal(fs.existsSync(svcEnvPath), true, "普通 macOS service 安装也应写 service.env");
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(svcEnvPath).mode & 0o777, 0o600);
    }
    assert.ok(fs.readFileSync(svcEnvPath, "utf8").includes("AH_SERVICE_MODE=launchd"));

    // 健康 + 指纹一致 + 配置无漂移 -> --ensure 跳过重建
    fs.writeFileSync(path.join(macCfg, "daemon.lock"), "8888", "utf8");
    macExecCalls.length = 0;
    const rcSkip = await service(macCfg, { ensure: true }, appDir, {
      platform: "darwin",
      homedir: () => home,
      getuid: () => 501,
      execPath: cellarNode,
      env: { PATH: `${cellarBinDir}:/usr/bin` },
      execFileSync: macExec,
      isPidAlive: (p) => p === 8888,
      readProcessCmdline: () => `${stableNode} ${appBin} daemon`,
      sleep: async () => {},
    });
    assert.equal(rcSkip, 0);
    assert.equal(macExecCalls.some((c) => c[1] === "bootstrap"), false, "完全健康且无配置漂移时不应重建");

    // 僵尸态（launchctl print exit 0 但 active count = 0）-> --ensure 必须触发重建
    macPrintStdout = `\tactive count = 0\n\tstate = spawn scheduled\n\tlast exit code = 78: EX_CONFIG\n`;
    let bootstrapCount = 0;
    const macRebuildExec = (cmd, args = []) => {
      macExecCalls.push([cmd, ...args]);
      if (cmd === "launchctl" && args[0] === "bootstrap") {
        bootstrapCount += 1;
        macLoaded = true;
        macPrintStdout = `\tactive count = 1\n\tstate = running\n\tpid = 8888\n`;
        return "";
      }
      if (cmd === "launchctl" && args[0] === "bootout") {
        macLoaded = false;
        return "";
      }
      if (cmd === "launchctl" && args[0] === "print") {
        if (!macLoaded) throw new Error("Could not find service");
        return macPrintStdout;
      }
      return "";
    };
    const rcZombie = await service(macCfg, { ensure: true }, appDir, {
      platform: "darwin",
      homedir: () => home,
      getuid: () => 501,
      execPath: cellarNode,
      env: { PATH: `${cellarBinDir}:/usr/bin` },
      execFileSync: macRebuildExec,
      isPidAlive: (p) => p === 8888,
      readProcessCmdline: () => `${stableNode} ${appBin} daemon`,
      sleep: async () => {},
    });
    assert.equal(rcZombie, 0);
    assert.equal(bootstrapCount, 1, "僵尸任务必须触发 --ensure 重建");

    // 旧 Cellar 路径漂移 -> 即使 running 也要重建收敛为稳定路径
    fs.writeFileSync(plistPath, macPlist.replaceAll(stableNode, cellarNode), "utf8");
    bootstrapCount = 0;
    const rcDriftNode = await service(macCfg, { ensure: true }, appDir, {
      platform: "darwin",
      homedir: () => home,
      getuid: () => 501,
      execPath: cellarNode,
      env: { PATH: `${cellarBinDir}:/usr/bin` },
      execFileSync: macRebuildExec,
      isPidAlive: (p) => p === 8888,
      readProcessCmdline: () => `${cellarNode} ${appBin} daemon`,
      sleep: async () => {},
    });
    assert.equal(rcDriftNode, 0);
    assert.equal(bootstrapCount, 1, "plist 含旧 Cellar 路径时必须收敛重建");
    assert.equal(fs.readFileSync(plistPath, "utf8").includes(stableNode), true);

    // appBin 漂移 -> 触发重建
    fs.writeFileSync(plistPath, fs.readFileSync(plistPath, "utf8").replaceAll(appBin, "/old/app/bin/ah.mjs"), "utf8");
    bootstrapCount = 0;
    const rcDriftApp = await service(macCfg, { ensure: true }, appDir, {
      platform: "darwin",
      homedir: () => home,
      getuid: () => 501,
      execPath: cellarNode,
      env: { PATH: `${cellarBinDir}:/usr/bin` },
      execFileSync: macRebuildExec,
      isPidAlive: (p) => p === 8888,
      readProcessCmdline: () => `${stableNode} ${appBin} daemon`,
      sleep: async () => {},
    });
    assert.equal(rcDriftApp, 0);
    assert.equal(bootstrapCount, 1, "appBin 漂移时必须收敛重建");

    // macOS --remove 同步清理 service.env
    const rcRemove = await service(macCfg, { remove: true }, appDir, {
      platform: "darwin",
      homedir: () => home,
      getuid: () => 501,
      execFileSync: macRebuildExec,
      sleep: async () => {},
    });
    assert.equal(rcRemove, 0);
    assert.equal(fs.existsSync(plistPath), false);
    assert.equal(fs.existsSync(svcEnvPath), false);

    // --- B. Linux: --ensure 配置漂移重建 & 无 systemd 回退 mode=spawn 保持兼容 ---
    const linCfg = path.join(root, "lin-cfg");
    const sysUnitDir = path.join(root, "sys-units");
    fs.mkdirSync(linCfg, { recursive: true });
    fs.mkdirSync(sysUnitDir, { recursive: true });
    fs.writeFileSync(path.join(linCfg, "config.json"), JSON.stringify({ mode: "device", deviceId: "box1" }));

    const userUnitPath = path.join(home, ".config", "systemd", "user", "ah-box1.service");
    let linRestarts = 0;
    const linExec = (cmd, args = []) => {
      if (cmd === "systemctl" && args.includes("is-active")) return "active\n";
      if (cmd === "systemctl" && args.includes("restart")) {
        linRestarts += 1;
        return "";
      }
      return "";
    };
    const rcLinInstall = await service(linCfg, { scope: "user" }, appDir, {
      platform: "linux",
      homedir: () => home,
      getuid: () => 1000,
      execPath: cellarNode,
      env: { PATH: `${cellarBinDir}:/usr/bin` },
      systemUnitDir: sysUnitDir,
      execFileSync: linExec,
      sleep: async () => {},
    });
    const escSystemd = (p) => String(p).replaceAll("\\", "\\\\").replaceAll('"', '\\"');
    assert.equal(rcLinInstall, 0);
    assert.ok(fs.readFileSync(userUnitPath, "utf8").includes(`ExecStart="${escSystemd(stableNode)}"`));

    // 健康无漂移时不重建
    linRestarts = 0;
    const rcLinOk = await service(linCfg, { ensure: true, scope: "user" }, appDir, {
      platform: "linux",
      homedir: () => home,
      getuid: () => 1000,
      execPath: cellarNode,
      env: { PATH: `${cellarBinDir}:/usr/bin` },
      systemUnitDir: sysUnitDir,
      execFileSync: linExec,
      sleep: async () => {},
    });
    assert.equal(rcLinOk, 0);
    assert.equal(linRestarts, 0);

    // 注入版本化路径漂移 -> --ensure 重建
    fs.writeFileSync(
      userUnitPath,
      fs.readFileSync(userUnitPath, "utf8").replaceAll(escSystemd(stableNode), escSystemd(cellarNode)),
      "utf8",
    );
    const rcLinDrift = await service(linCfg, { ensure: true, scope: "user" }, appDir, {
      platform: "linux",
      homedir: () => home,
      getuid: () => 1000,
      execPath: cellarNode,
      env: { PATH: `${cellarBinDir}:/usr/bin` },
      systemUnitDir: sysUnitDir,
      execFileSync: linExec,
      sleep: async () => {},
    });
    assert.equal(rcLinDrift, 0);
    assert.equal(linRestarts, 1);
    assert.ok(fs.readFileSync(userUnitPath, "utf8").includes(`ExecStart="${escSystemd(stableNode)}"`));

    // 无 systemd 环境回退 mode=spawn，再次 --ensure 复用存活 spawn 进程
    const spawnCfg = path.join(root, "spawn-cfg");
    fs.mkdirSync(spawnCfg, { recursive: true });
    fs.writeFileSync(path.join(spawnCfg, "config.json"), JSON.stringify({ mode: "device", deviceId: "ctr" }));
    let spawnCount = 0;
    const noSystemdExec = () => {
      throw Object.assign(new Error("not been booted with systemd"), { code: "ENOENT" });
    };
    const rcSpawn1 = await service(spawnCfg, { ensure: true }, appDir, {
      platform: "linux",
      homedir: () => home,
      getuid: () => 1000,
      execPath: stableNode,
      env: { PATH: `${stableBinDir}:/usr/bin` },
      systemUnitDir: sysUnitDir,
      execFileSync: noSystemdExec,
      spawnFn: undefined,
      spawn: () => {
        spawnCount += 1;
        fs.writeFileSync(path.join(spawnCfg, "daemon.lock"), "7777", "utf8");
        return { pid: 7777, unref() {}, once() {} };
      },
      isPidAlive: (p) => p === 7777,
      readProcessCmdline: () => `${stableNode} ${appBin} daemon`,
      sleep: async () => {},
    });
    assert.equal(rcSpawn1, 0);
    assert.equal(spawnCount, 1);

    const rcSpawn2 = await service(spawnCfg, { ensure: true }, appDir, {
      platform: "linux",
      homedir: () => home,
      getuid: () => 1000,
      execPath: stableNode,
      env: { PATH: `${stableBinDir}:/usr/bin` },
      systemUnitDir: sysUnitDir,
      execFileSync: noSystemdExec,
      spawn: () => {
        spawnCount += 1;
        return { pid: 7778, unref() {}, once() {} };
      },
      isPidAlive: (p) => p === 7777,
      readProcessCmdline: () => `${stableNode} ${appBin} daemon`,
      sleep: async () => {},
    });
    assert.equal(rcSpawn2, 0);
    assert.equal(spawnCount, 1, "spawn 模式存活且指纹未变时再次 --ensure 应保持复用");

    // --- C. Windows: 普通安装写 0600 service.env，--ensure 检测 launcher node 漂移重建 ---
    const winCfg = path.join(root, "win-cfg");
    fs.mkdirSync(winCfg, { recursive: true });
    fs.writeFileSync(path.join(winCfg, "config.json"), JSON.stringify({ mode: "device", deviceId: "winbox" }));
    let winCreates = 0;
    const winExec = (cmd, args = []) => {
      if (String(cmd).toLowerCase().includes("powershell")) return "[]";
      if (cmd === "whoami") return "WIN\\u\n";
      if (cmd === "schtasks" && args.includes("/Create")) winCreates += 1;
      return "";
    };
    const rcWinInstall = await service(winCfg, {}, appDir, {
      platform: "win32",
      homedir: () => home,
      execPath: stableNode,
      env: { PATH: `${stableBinDir}`, SystemRoot: "C:\\Windows" },
      execFileSync: winExec,
      sleep: async () => {},
    });
    assert.equal(rcWinInstall, 0);
    assert.equal(fs.existsSync(path.join(winCfg, "service.env")), true);
    assert.ok(fs.readFileSync(path.join(winCfg, "service.env"), "utf8").includes("AH_SERVICE_MODE=win32"));

    fs.writeFileSync(path.join(winCfg, "daemon.lock"), "9991", "utf8");
    winCreates = 0;
    const rcWinSkip = await service(winCfg, { ensure: true }, appDir, {
      platform: "win32",
      homedir: () => home,
      execPath: stableNode,
      env: { PATH: `${stableBinDir}`, SystemRoot: "C:\\Windows" },
      execFileSync: winExec,
      isPidAlive: (p) => p === 9991,
      readProcessCmdline: () => `${stableNode} ${appBin} daemon`,
      sleep: async () => {},
    });
    assert.equal(rcWinSkip, 0);
    assert.equal(winCreates, 0);

    // 修改 launcher 中的 node 路径为不存在的旧路径 -> --ensure 触发重建（spec 为 JSON 序列化，Windows 路径反斜杠已转义）
    const winLauncher = path.join(winCfg, "service", "ah-node.winbox.mjs");
    fs.writeFileSync(
      winLauncher,
      fs.readFileSync(winLauncher, "utf8").replaceAll(JSON.stringify(stableNode), JSON.stringify("/missing/old/node.exe")),
      "utf8",
    );
    const rcWinDrift = await service(winCfg, { ensure: true }, appDir, {
      platform: "win32",
      homedir: () => home,
      execPath: stableNode,
      env: { PATH: `${stableBinDir}`, SystemRoot: "C:\\Windows" },
      execFileSync: winExec,
      isPidAlive: (p) => p === 9991,
      readProcessCmdline: () => `${stableNode} ${appBin} daemon`,
      sleep: async () => {},
    });
    assert.equal(rcWinDrift, 0);
    assert.equal(winCreates, 1);

    // --- D. nvm 环境 isStable=false 时打印温和提示 ---
    const nvmCfg = path.join(root, "nvm-cfg");
    fs.mkdirSync(nvmCfg, { recursive: true });
    fs.writeFileSync(path.join(nvmCfg, "config.json"), JSON.stringify({ mode: "device", deviceId: "nvmmac" }));
    const nvmBinDir = path.join(home, ".nvm", "versions", "node", "v24.1.0", "bin");
    const nvmNode = path.join(nvmBinDir, "node");
    fs.mkdirSync(nvmBinDir, { recursive: true });
    fs.writeFileSync(nvmNode, "#!/bin/sh\n");
    const logs = [];
    const origLog = console.log;
    console.log = (...args) => logs.push(args.join(" "));
    try {
      let nvmLoaded = false;
      const rcNvm = await service(nvmCfg, {}, appDir, {
        platform: "darwin",
        homedir: () => home,
        getuid: () => 501,
        execPath: nvmNode,
        env: { PATH: `${nvmBinDir}:/usr/bin` },
        execFileSync: (cmd, args = []) => {
          if (cmd === "launchctl" && args[0] === "bootstrap") nvmLoaded = true;
          if (cmd === "launchctl" && args[0] === "bootout") nvmLoaded = false;
          if (cmd === "launchctl" && args[0] === "print") {
            if (!nvmLoaded) throw new Error("nope");
            return `\tactive count = 1\n\tstate = running\n\tpid = 6543\n`;
          }
          return "";
        },
        sleep: async () => {},
      });
      assert.equal(rcNvm, 0);
      assert.ok(logs.some((l) => l.includes("提示") && l.includes("ah service")));
    } finally {
      console.log = origLog;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("inspectInstalledService / doctor / update: 巡检缺失、版本化、稳定路径与 behind===0 自动刷新", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-doc-upd-"));
  const home = path.join(root, "home");
  const cfg = path.join(home, ".a2a-hub");
  const appDir = path.join(root, "app");
  fs.mkdirSync(cfg, { recursive: true });
  fs.mkdirSync(path.join(appDir, ".git"), { recursive: true });
  fs.mkdirSync(path.join(appDir, "bin"), { recursive: true });
  fs.writeFileSync(path.join(appDir, "package.json"), JSON.stringify({ name: "a2a-hub", version: "2.0.0" }));
  fs.writeFileSync(path.join(appDir, "bin", "ah.mjs"), "#!/usr/bin/env node\n");
  fs.writeFileSync(path.join(cfg, "config.json"), JSON.stringify({ mode: "hub", deviceId: "mac" }));

  const stableDir = path.join(root, "brew", "bin");
  const cellarDir = path.join(root, "brew", "Cellar", "node", "26.1.0", "bin");
  const stableNode = path.join(stableDir, "node");
  const cellarNode = path.join(cellarDir, "node");
  fs.mkdirSync(stableDir, { recursive: true });
  fs.mkdirSync(cellarDir, { recursive: true });
  fs.writeFileSync(cellarNode, "#!/bin/sh\n");
  fs.symlinkSync(cellarNode, stableNode);

  const captureLogs = async (fn) => {
    const out = [];
    await fn({ log: (m) => out.push(m), error() {} });
    return out;
  };

  try {
    // 1. 未安装自启服务：doctor 静默跳过，hasInstalledService 为 false
    assert.equal(hasInstalledService(cfg, { platform: "darwin", homeDir: home }), false);
    const emptyLogs = await captureLogs((io) => runDoctor({ configDir: cfg, homeDir: home, platform: "darwin", io }));
    assert.equal(emptyLogs.some((l) => l.includes("自启服务")), false);

    // 2. 已安装且指向稳定路径：doctor 报 OK，behind===0 不触发刷新
    const plistPath = path.join(home, "Library", "LaunchAgents", "ah-hub.mac.plist");
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    fs.writeFileSync(
      plistPath,
      renderPlist({
        label: "ah-hub.mac",
        appBin: path.join(appDir, "bin", "ah.mjs"),
        configDir: cfg,
        role: "hub",
        logPath: path.join(cfg, "daemon.log"),
        execPath: stableNode,
        homeDir: home,
      }),
    );
    assert.equal(hasInstalledService(cfg, { platform: "darwin", homeDir: home }), true);
    const okInfo = inspectInstalledService({ configDir: cfg, homeDir: home, platform: "darwin" });
    assert.equal(okInfo.installed, true);
    assert.equal(okInfo.kind, "launchd");
    assert.equal(okInfo.nodeExec, stableNode);
    assert.equal(okInfo.nodeExists, true);
    assert.equal(okInfo.nodeIsVersioned, false);

    const okLogs = await captureLogs((io) => runDoctor({ configDir: cfg, homeDir: home, platform: "darwin", io }));
    assert.ok(okLogs.some((l) => l.startsWith("[OK]") && l.includes(stableNode)));

    let svcRefreshCount = 0;
    await update(appDir, { skipSkill: true, configDir: cfg }, {
      platform: "darwin",
      homeDir: home,
      execPath: stableNode,
      captureFn: (_c, args) => (args[0] === "rev-parse" ? "main" : "0"),
      runFn: () => {},
      isDaemonRunningFn: () => true,
      runServiceFn: async () => {
        svcRefreshCount += 1;
        return 0;
      },
    });
    assert.equal(svcRefreshCount, 0, "稳定路径存在且运行中时 behind===0 不应触发刷新");

    // 3. 已安装且指向版本化 Cellar 路径（仍存在）：doctor 报 WARN，update behind===0 自动刷新（支持 RESTART_DEFERRED_EXIT）
    fs.writeFileSync(plistPath, fs.readFileSync(plistPath, "utf8").replaceAll(stableNode, cellarNode), "utf8");
    const verLogs = await captureLogs((io) => runDoctor({ configDir: cfg, homeDir: home, platform: "darwin", io }));
    assert.ok(verLogs.some((l) => l.startsWith("[WARN]") && l.includes("版本化") && l.includes("ah service")));

    const rcUpdDrift = await update(appDir, { skipSkill: true, configDir: cfg }, {
      platform: "darwin",
      homeDir: home,
      execPath: cellarNode,
      captureFn: (_c, args) => (args[0] === "rev-parse" ? "main" : "0"),
      runFn: () => {},
      isDaemonRunningFn: () => true,
      runServiceFn: async () => {
        svcRefreshCount += 1;
        return RESTART_DEFERRED_EXIT;
      },
    });
    assert.equal(rcUpdDrift, 0);
    assert.equal(svcRefreshCount, 1, "运行中但配置仍指向版本化路径时 behind===0 应触发刷新且兼容推迟退出码");

    // 4. 已安装但目标 Node 磁盘已消失：doctor 报 WARN，update behind===0 自动刷新
    fs.unlinkSync(cellarNode);
    const missingLogs = await captureLogs((io) => runDoctor({ configDir: cfg, homeDir: home, platform: "darwin", io }));
    assert.ok(missingLogs.some((l) => l.startsWith("[WARN]") && l.includes("已不存在") && l.includes("ah service")));

    const rcUpdMissing = await update(appDir, { skipSkill: true, configDir: cfg }, {
      platform: "darwin",
      homeDir: home,
      execPath: stableNode,
      captureFn: (_c, args) => (args[0] === "rev-parse" ? "main" : "0"),
      runFn: () => {},
      isDaemonRunningFn: () => true,
      runServiceFn: async () => {
        svcRefreshCount += 1;
        return 0;
      },
    });
    assert.equal(rcUpdMissing, 0);
    assert.equal(svcRefreshCount, 2);

    // 5. Linux systemd & Windows .vbs fallback 只读解析覆盖
    const linHome = path.join(root, "lin-home");
    const linUnit = path.join(linHome, ".config", "systemd", "user", "ah-mac.service");
    fs.mkdirSync(path.dirname(linUnit), { recursive: true });
    fs.writeFileSync(
      linUnit,
      `[Service]\nExecStart="${cellarNode}" "/opt/my app/bin/ah.mjs" daemon --config "${cfg}" --role hub\n`,
    );
    const linInfo = inspectInstalledService({ configDir: cfg, homeDir: linHome, platform: "linux" });
    assert.equal(linInfo.installed, true);
    assert.equal(linInfo.kind, "systemd");
    assert.equal(linInfo.nodeExec, cellarNode);
    assert.equal(linInfo.appBin, "/opt/my app/bin/ah.mjs");

    const winCfg = path.join(root, "win-vbs-only");
    fs.mkdirSync(path.join(winCfg, "service"), { recursive: true });
    fs.writeFileSync(path.join(winCfg, "config.json"), JSON.stringify({ mode: "device", deviceId: "w1" }));
    fs.writeFileSync(
      path.join(winCfg, "service", "ah-node.w1.vbs"),
      Buffer.from('\ufeffSet sh = CreateObject("Wscript.Shell")\r\nsh.Run """C:\\Users\\u\\scoop\\apps\\nodejs\\24.1.0\\node.exe"" ""C:\\cfg\\ah-node.w1.mjs""", 0, False\r\n', "utf16le"),
    );
    const winInfo = inspectInstalledService({ configDir: winCfg, platform: "win32" });
    assert.equal(winInfo.installed, true);
    assert.equal(winInfo.kind, "windows");
    assert.equal(winInfo.nodeExec, "C:\\Users\\u\\scoop\\apps\\nodejs\\24.1.0\\node.exe");
    assert.equal(winInfo.nodeIsVersioned, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("评审回归 B1/B2/M1-M5 与真实文件系统软链边界", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ah-review-102-"));
  try {
    // 1. B1：~/.a2a-hub/app/bin/ah.mjs 布局下，仅给 ~/.a2a-hub-foo 装了 plist/unit，绝不能误认成默认 ~/.a2a-hub 已装自启
    {
      const home = path.join(root, "b1-home");
      const defaultCfg = path.join(home, ".a2a-hub");
      const fooCfg = path.join(home, ".a2a-hub-foo");
      const appBin = path.join(defaultCfg, "app", "bin", "ah.mjs");
      const stableNode = path.join(root, "b1-node");
      fs.mkdirSync(path.dirname(appBin), { recursive: true });
      fs.mkdirSync(fooCfg, { recursive: true });
      fs.writeFileSync(appBin, "// bin");
      fs.writeFileSync(stableNode, "#!/bin/sh\n");
      fs.writeFileSync(path.join(defaultCfg, "config.json"), JSON.stringify({ mode: "device", deviceId: "mac" }));
      fs.writeFileSync(path.join(fooCfg, "config.json"), JSON.stringify({ mode: "device", deviceId: "foo" }));

      const agentsDir = path.join(home, "Library", "LaunchAgents");
      fs.mkdirSync(agentsDir, { recursive: true });
      const fooPlist = renderPlist({
        label: "ah-node.foo.12345678",
        appBin,
        configDir: fooCfg,
        role: "node",
        logPath: path.join(fooCfg, "daemon.log"),
        execPath: stableNode,
        homeDir: home,
      });
      fs.writeFileSync(path.join(agentsDir, "ah-node.foo.12345678.plist"), fooPlist);

      assert.equal(unitTextTargetsConfig(fooPlist, defaultCfg), false);
      assert.equal(unitTextTargetsConfig(fooPlist, fooCfg), true);
      assert.equal(inspectInstalledService({ configDir: defaultCfg, homeDir: home, platform: "darwin" }).installed, false);
      assert.equal(hasInstalledService(defaultCfg, { homeDir: home, platform: "darwin" }), false);
      assert.equal(inspectInstalledService({ configDir: fooCfg, homeDir: home, platform: "darwin" }).installed, true);

      // Linux systemd 同理：ExecStart 含 ~/.a2a-hub/app/bin/ah.mjs 但 --config 指向 ~/.a2a-hub-foo
      const userUnitDir = path.join(home, ".config", "systemd", "user");
      fs.mkdirSync(userUnitDir, { recursive: true });
      const fooUnit = renderSystemdUnit({
        role: "node",
        node: "foo",
        appBin,
        configDir: fooCfg,
        nodeExec: stableNode,
        homeDir: home,
      });
      fs.writeFileSync(path.join(userUnitDir, "ah-foo.service"), fooUnit);
      assert.equal(unitTextTargetsConfig(fooUnit, defaultCfg), false);
      assert.equal(inspectInstalledService({ configDir: defaultCfg, homeDir: home, platform: "linux", systemUnitDir: path.join(root, "no-sys") }).installed, false);
      assert.equal(hasInstalledService(defaultCfg, { homeDir: home, platform: "linux", systemUnitDir: path.join(root, "no-sys") }), false);

      // macOS --remove 卸载默认目录时，foo 的 plist 不应阻止清理默认目录的 service.env
      fs.writeFileSync(path.join(defaultCfg, "service.env"), "AH_SERVICE_MODE=launchd\n");
      const defaultPlistPath = path.join(agentsDir, "ah-node.mac.plist");
      fs.writeFileSync(
        defaultPlistPath,
        renderPlist({
          label: "ah-node.mac",
          appBin,
          configDir: defaultCfg,
          role: "node",
          logPath: path.join(defaultCfg, "daemon.log"),
          execPath: stableNode,
          homeDir: home,
        }),
      );
      await service(defaultCfg, { remove: true }, path.join(defaultCfg, "app"), {
        platform: "darwin",
        homedir: () => home,
        execPath: stableNode,
        getuid: () => 501,
        execFileSync: () => "",
      });
      assert.equal(fs.existsSync(path.join(defaultCfg, "service.env")), false, "卸载默认目录自启后应正常清理 service.env");
    }

    // 2. B2：Linux cron 无 D-Bus（Failed to connect to bus）时，健康 user unit 不应被误杀或重写
    {
      const home = path.join(root, "b2-lin-home");
      const cfg = path.join(home, ".a2a-hub");
      const appDir = path.join(root, "b2-app");
      const appBin = path.join(appDir, "bin", "ah.mjs");
      const stableNode = path.join(root, "b2-node");
      const env = { PATH: "/usr/bin:/bin" };
      fs.mkdirSync(cfg, { recursive: true });
      fs.mkdirSync(path.dirname(appBin), { recursive: true });
      fs.writeFileSync(appBin, "// bin");
      fs.writeFileSync(stableNode, "#!/bin/sh\n");
      fs.writeFileSync(path.join(cfg, "config.json"), JSON.stringify({ mode: "hub", deviceId: "srv" }));
      fs.writeFileSync(path.join(cfg, "daemon.lock"), "55123");
      fs.writeFileSync(
        path.join(cfg, "service.env"),
        `AH_PROXY_FINGERPRINT=${computeProxyFingerprint(env)}\nAH_SERVICE_MODE=user\n`,
      );
      const userUnitDir = path.join(home, ".config", "systemd", "user");
      fs.mkdirSync(userUnitDir, { recursive: true });
      const unitPath = path.join(userUnitDir, "ah-hub-srv.service");
      fs.writeFileSync(
        unitPath,
        renderSystemdUnit({ role: "hub", node: "srv", appBin, configDir: cfg, nodeExec: stableNode, env, homeDir: home }),
      );

      // 覆盖旧版与新版 systemd（v255+ user/system scope bus via local transport）的全部总线不可达报错措辞
      const busErrors = [
        { stderr: "Failed to connect to bus: No medium found", status: 1 },
        {
          stderr: "Failed to connect to user scope bus via local transport: $DBUS_SESSION_BUS_ADDRESS and $XDG_RUNTIME_DIR not defined (consider using --machine=...)",
          status: 1,
        },
        {
          stderr: "Failed to connect to system scope bus via local transport: No such file or directory",
          status: 1,
        },
      ];
      for (const busErr of busErrors) {
        let killed = false;
        let spawned = false;
        let daemonReloadCalled = false;
        const rc = await service(cfg, { ensure: true }, appDir, {
          platform: "linux",
          env,
          execPath: stableNode,
          homedir: () => home,
          getuid: () => 1000,
          systemUnitDir: path.join(root, "b2-sys"),
          isPidAlive: (pid) => pid === 55123,
          readProcessCmdline: (pid) => (pid === 55123 ? `${stableNode} ${appBin} daemon --config ${cfg}` : ""),
          kill: () => {
            killed = true;
          },
          spawn: () => {
            spawned = true;
            return { pid: 99999, unref() {}, once() {} };
          },
          execFileSync: (cmd, args) => {
            if (cmd === "systemctl" && args.includes("is-active")) {
              const err = new Error(busErr.stderr);
              err.stderr = busErr.stderr;
              err.stdout = "";
              err.status = busErr.status;
              throw err;
            }
            if (cmd === "systemctl" && args.includes("daemon-reload")) {
              daemonReloadCalled = true;
            }
            throw new Error("unexpected");
          },
        });
        assert.equal(rc, 0, `总线不可达措辞应放行: ${busErr.stderr}`);
        assert.equal(killed, false, `D-Bus 不可用时绝不能误杀健康的 systemd 守护进程 (${busErr.stderr})`);
        assert.equal(spawned, false, `D-Bus 不可用时绝不能降级再起一个 spawn 进程抢锁 (${busErr.stderr})`);
        assert.equal(daemonReloadCalled, false);
      }

      // 对照：当 systemctl 明确返回 exit 3 + stdout="inactive" 时，说明 unit 确实已停，--ensure 必须收敛重拉
      let inactiveReloaded = false;
      const rcInactive = await service(cfg, { ensure: true }, appDir, {
        platform: "linux",
        env,
        execPath: stableNode,
        homedir: () => home,
        getuid: () => 1000,
        systemUnitDir: path.join(root, "b2-sys"),
        isPidAlive: () => false,
        sleep: async () => {},
        execFileSync: (cmd, args) => {
          if (cmd === "systemctl" && args.includes("is-active")) {
            if (inactiveReloaded) return "active\n";
            const err = new Error("inactive");
            err.stdout = "inactive\n";
            err.status = 3;
            throw err;
          }
          if (cmd === "systemctl" && args.includes("daemon-reload")) {
            inactiveReloaded = true;
            return "";
          }
          return "";
        },
      });
      assert.equal(rcInactive, 0);
      assert.equal(inactiveReloaded, true, "明确的 exit 3 + inactive 必须触发重建收敛");
    }

    // 2b. B2 macOS 同类：launchctl print 报 domain 不可用（无 GUI 会话）时，健康 daemon 存活且配置无漂移，不误杀不重建
    {
      const home = path.join(root, "b2-mac-home");
      const cfg = path.join(home, ".a2a-hub");
      const appDir = path.join(root, "b2-mac-app");
      const appBin = path.join(appDir, "bin", "ah.mjs");
      const stableNode = path.join(root, "b2-mac-node");
      const env = { PATH: "/opt/homebrew/bin:/usr/bin:/bin" };
      fs.mkdirSync(cfg, { recursive: true });
      fs.mkdirSync(path.dirname(appBin), { recursive: true });
      fs.writeFileSync(appBin, "// bin");
      fs.writeFileSync(stableNode, "#!/bin/sh\n");
      fs.writeFileSync(path.join(cfg, "config.json"), JSON.stringify({ mode: "hub", deviceId: "mac" }));
      fs.writeFileSync(path.join(cfg, "daemon.lock"), "66123");
      fs.writeFileSync(
        path.join(cfg, "service.env"),
        `AH_PROXY_FINGERPRINT=${computeProxyFingerprint(env)}\nAH_SERVICE_MODE=launchd\n`,
      );
      const agentsDir = path.join(home, "Library", "LaunchAgents");
      fs.mkdirSync(agentsDir, { recursive: true });
      fs.writeFileSync(
        path.join(agentsDir, "ah-hub.mac.plist"),
        renderPlist({ label: "ah-hub.mac", appBin, configDir: cfg, role: "hub", logPath: path.join(cfg, "daemon.log"), execPath: stableNode, env, homeDir: home }),
      );
      let killed = false;
      let bootoutCalled = false;
      const rc = await service(cfg, { ensure: true }, appDir, {
        platform: "darwin",
        env,
        execPath: stableNode,
        homedir: () => home,
        getuid: () => 501,
        isPidAlive: (pid) => pid === 66123,
        readProcessCmdline: (pid) => (pid === 66123 ? `${stableNode} ${appBin} daemon --config ${cfg}` : ""),
        kill: () => { killed = true; },
        execFileSync: (cmd, args) => {
          if (cmd === "launchctl" && args[0] === "print") {
            const err = new Error("Could not find domain for");
            err.stderr = "Could not find domain for gui/501";
            throw err;
          }
          if (cmd === "launchctl" && args[0] === "bootout") bootoutCalled = true;
          throw new Error("unexpected");
        },
      });
      assert.equal(rc, 0);
      assert.equal(killed, false);
      assert.equal(bootoutCalled, false);
    }

    // 3. M1：Linux spawn 模式（仅 service.env 无 unit 文件）hasInstalledService 仍返回 true
    {
      const cfg = path.join(root, "m1-spawn-cfg");
      fs.mkdirSync(cfg, { recursive: true });
      fs.writeFileSync(path.join(cfg, "service.env"), "AH_SERVICE_MODE=spawn\n");
      assert.equal(
        hasInstalledService(cfg, { platform: "linux", homeDir: path.join(root, "m1-home"), systemUnitDir: path.join(root, "m1-sys") }),
        true,
      );
    }

    // 4. M2：不同稳定 Node（如 /opt/homebrew/bin/node 与 /usr/local/bin/node）交替调用 --ensure，不来回重写重启
    {
      const home = path.join(root, "m2-home");
      const cfg = path.join(home, ".a2a-hub");
      const appDir = path.join(root, "m2-app");
      const appBin = path.join(appDir, "bin", "ah.mjs");
      const nodeA = path.join(root, "m2-brew-bin", "node");
      const nodeB = path.join(root, "m2-usr-bin", "node");
      const env = { PATH: "/opt/homebrew/bin:/usr/bin:/bin" };
      fs.mkdirSync(cfg, { recursive: true });
      fs.mkdirSync(path.dirname(appBin), { recursive: true });
      fs.mkdirSync(path.dirname(nodeA), { recursive: true });
      fs.mkdirSync(path.dirname(nodeB), { recursive: true });
      fs.writeFileSync(appBin, "// bin");
      fs.writeFileSync(nodeA, "#!/bin/sh\n");
      fs.writeFileSync(nodeB, "#!/bin/sh\n");
      fs.writeFileSync(path.join(cfg, "config.json"), JSON.stringify({ mode: "hub", deviceId: "mac" }));
      fs.writeFileSync(path.join(cfg, "daemon.lock"), "77123");
      fs.writeFileSync(
        path.join(cfg, "service.env"),
        `AH_PROXY_FINGERPRINT=${computeProxyFingerprint(env)}\nAH_SERVICE_MODE=launchd\n`,
      );
      const plistPath = path.join(home, "Library", "LaunchAgents", "ah-hub.mac.plist");
      fs.mkdirSync(path.dirname(plistPath), { recursive: true });
      fs.writeFileSync(
        plistPath,
        renderPlist({ label: "ah-hub.mac", appBin, configDir: cfg, role: "hub", logPath: path.join(cfg, "daemon.log"), execPath: nodeA, env, homeDir: home }),
      );
      let bootstrapCount = 0;
      const rc = await service(cfg, { ensure: true }, appDir, {
        platform: "darwin",
        env,
        execPath: nodeB,
        homedir: () => home,
        getuid: () => 501,
        isPidAlive: (pid) => pid === 77123,
        readProcessCmdline: (pid) => (pid === 77123 ? `${nodeA} ${appBin} daemon --config ${cfg}` : ""),
        execFileSync: (cmd, args) => {
          if (cmd === "launchctl" && args[0] === "print") return "state = running\nactive count = 1\npid = 77123\n";
          if (cmd === "launchctl" && args[0] === "bootstrap") bootstrapCount += 1;
          return "";
        },
      });
      assert.equal(rc, 0);
      assert.equal(bootstrapCount, 0, "已安装 Node 本身已稳定存在时，换用另一稳定 Node 调用 --ensure 不应来回重启");
    }

    // 5. M3：prefix-derived / shim 指向 Node 20/22 时被版本门禁拒绝，指向 Node 24+ 放行
    {
      const oldCellar = "/opt/homebrew/Cellar/node/24.1.0/bin/node";
      const hijackedBin = "/opt/homebrew/bin/node";
      const vfs = makeVirtualFs({ files: { [hijackedBin]: "node22" } });
      const bad = resolveStableNodeExec({
        execPath: oldCellar,
        platform: "darwin",
        fsImpl: vfs,
        probeNodeMajor: () => 22,
      });
      assert.equal(bad.isStable, false, "prefix-derived 指向 Node 22 时必须拒绝");
      const good = resolveStableNodeExec({
        execPath: oldCellar,
        platform: "darwin",
        fsImpl: vfs,
        probeNodeMajor: () => 24,
      });
      assert.equal(good.isStable, true);
      assert.equal(good.execPath, hijackedBin);

      const asdfImg = "/home/u/.asdf/installs/nodejs/24.2.0/bin/node";
      const asdfShim = "/home/u/.asdf/shims/node";
      const asdfFs = makeVirtualFs({ files: { [asdfImg]: "24", [asdfShim]: "shim" } });
      const badShim = resolveStableNodeExec({
        execPath: asdfImg,
        homeDir: "/home/u",
        platform: "linux",
        fsImpl: asdfFs,
        probeNodeMajor: () => 20,
      });
      assert.equal(badShim.isStable, false, "asdf shim 默认指向 Node 20 时不得采用");
    }

    // 6. M4：纯 nvm 无稳定入口时 doctor 降级为 INFO（避免修不好的常驻 WARN）
    {
      const home = path.join(root, "m4-home");
      const cfg = path.join(home, ".a2a-hub");
      const nvmNode = path.join(home, ".nvm", "versions", "node", "v24.1.0", "bin", "node");
      fs.mkdirSync(cfg, { recursive: true });
      fs.mkdirSync(path.dirname(nvmNode), { recursive: true });
      fs.writeFileSync(nvmNode, "#!/bin/sh\n");
      fs.writeFileSync(path.join(cfg, "config.json"), JSON.stringify({ mode: "hub", deviceId: "mac" }));
      const plistPath = path.join(home, "Library", "LaunchAgents", "ah-hub.mac.plist");
      fs.mkdirSync(path.dirname(plistPath), { recursive: true });
      fs.writeFileSync(
        plistPath,
        renderPlist({ label: "ah-hub.mac", appBin: path.join(root, "ah.mjs"), configDir: cfg, role: "hub", logPath: path.join(cfg, "daemon.log"), execPath: nvmNode, homeDir: home }),
      );
      const logs = [];
      await runDoctor({
        configDir: cfg,
        homeDir: home,
        platform: "darwin",
        env: { PATH: "/usr/bin:/bin" },
        io: { log: (m) => logs.push(m), error() {} },
      });
      assert.equal(logs.some((l) => l.startsWith("[WARN]") && l.includes("版本化")), false);
      assert.ok(logs.some((l) => l.startsWith("[INFO]") && l.includes("版本管理器")));
    }

    // 7. M5：spawnEnsureDaemon 实际给子进程注入净化后的 PATH（不含 Cellar）
    {
      const home = path.join(root, "m5-home");
      const cfg = path.join(home, ".a2a-hub");
      const appDir = path.join(root, "m5-app");
      const stableNode = path.join(root, "m5-bin", "node");
      fs.mkdirSync(cfg, { recursive: true });
      fs.mkdirSync(path.join(appDir, "bin"), { recursive: true });
      fs.mkdirSync(path.dirname(stableNode), { recursive: true });
      fs.writeFileSync(path.join(appDir, "bin", "ah.mjs"), "// bin");
      fs.writeFileSync(stableNode, "#!/bin/sh\n");
      fs.writeFileSync(path.join(cfg, "config.json"), JSON.stringify({ mode: "hub", deviceId: "lin" }));
      let capturedSpawnEnv = null;
      const rc = await service(cfg, { ensure: true }, appDir, {
        platform: "linux",
        execPath: stableNode,
        env: { PATH: "/opt/homebrew/Cellar/node/26.13.1_2/bin:/usr/bin:/bin" },
        homedir: () => home,
        getuid: () => 1000,
        systemUnitDir: path.join(root, "m5-sys"),
        execFileSync: () => {
          const e = new Error("System has not been booted with systemd");
          e.stderr = "System has not been booted with systemd";
          throw e;
        },
        spawn: (_cmd, _args, opts) => {
          capturedSpawnEnv = opts?.env || null;
          fs.writeFileSync(path.join(cfg, "daemon.lock"), "88123");
          return { pid: 88123, unref() {}, once() {} };
        },
        isPidAlive: (pid) => pid === 88123,
        sleep: async () => {},
      });
      assert.equal(rc, 0);
      assert.ok(capturedSpawnEnv?.PATH);
      assert.equal(capturedSpawnEnv.PATH.includes("Cellar"), false);
      assert.ok(capturedSpawnEnv.PATH.startsWith(path.dirname(stableNode)));
    }

    // 8. 真实文件系统软链边界：升级未清理、断链、软链环（ELOOP）、目录占位、带空格 fnm 路径与真机 launchctl print 输出
    {
      const realBrew = path.join(root, "real-brew");
      const oldCellar = path.join(realBrew, "Cellar", "node", "26.13.1_2", "bin", "node");
      const newCellar = path.join(realBrew, "Cellar", "node", "26.14.0", "bin", "node");
      const brewBin = path.join(realBrew, "bin", "node");
      fs.mkdirSync(path.dirname(oldCellar), { recursive: true });
      fs.mkdirSync(path.dirname(newCellar), { recursive: true });
      fs.mkdirSync(path.dirname(brewBin), { recursive: true });
      fs.writeFileSync(oldCellar, "#!/bin/sh\n");
      fs.writeFileSync(newCellar, "#!/bin/sh\n");
      fs.symlinkSync(newCellar, brewBin);

      // 升级未 cleanup（真实 fs.symlinkSync）
      const uncleaned = resolveStableNodeExec({ execPath: oldCellar, platform: "darwin" });
      assert.equal(uncleaned.execPath, brewBin);
      assert.equal(uncleaned.isStable, true);
      assert.equal(uncleaned.reason, "same-formula-symlink");

      // 断链与软链环（ELOOP）安全兜底不崩溃
      const brokenLink = path.join(root, "broken-node");
      fs.symlinkSync(path.join(root, "nonexistent-target"), brokenLink);
      assert.equal(resolveStableNodeExec({ execPath: brokenLink, platform: "darwin" }).isStable, false);

      const loopA = path.join(root, "loop-a");
      const loopB = path.join(root, "loop-b");
      fs.symlinkSync(loopB, loopA);
      fs.symlinkSync(loopA, loopB);
      assert.equal(resolveStableNodeExec({ execPath: loopA, platform: "darwin" }).isStable, false);

      // 目录不能被误认为稳定可执行文件
      const dirAsExec = path.join(root, "dir-not-exec");
      fs.mkdirSync(dirAsExec, { recursive: true });
      assert.equal(resolveStableNodeExec({ execPath: dirAsExec, platform: "darwin" }).isStable, false);

      // 带空格的 macOS fnm 真实软链路径
      const fnmHome = path.join(root, "fnm-home");
      const fnmVer = path.join(fnmHome, "Library", "Application Support", "fnm", "node-versions", "v24.3.0", "installation", "bin", "node");
      const fnmDefault = path.join(fnmHome, "Library", "Application Support", "fnm", "aliases", "default", "bin", "node");
      fs.mkdirSync(path.dirname(fnmVer), { recursive: true });
      fs.mkdirSync(path.dirname(fnmDefault), { recursive: true });
      fs.writeFileSync(fnmVer, "#!/bin/sh\n");
      fs.symlinkSync(fnmVer, fnmDefault);
      const fnmRes = resolveStableNodeExec({ execPath: fnmVer, homeDir: fnmHome, platform: "darwin" });
      assert.equal(fnmRes.execPath, fnmDefault);
      assert.equal(fnmRes.isStable, true);

      // 真机 launchctl print 样本（含 (never exited) 与嵌套子块 state = active）
      const realFixture = `gui/501/ah-node.mba = {
\tactive count = 1
\tpath = /Users/u/Library/LaunchAgents/ah-node.mba.plist
\ttype = LaunchAgent
\tstate = running
\tprogram = /opt/homebrew/bin/node
\tpid = 14188
\tlast exit code = (never exited)
\tproperties = {
\t\tstate = active
\t}
}`;
      const parsedReal = parseLaunchctlPrint(realFixture);
      assert.equal(parsedReal.state, "running");
      assert.equal(parsedReal.activeCount, 1);
      assert.equal(parsedReal.pid, 14188);
      assert.equal(parsedReal.lastExitCode, null);
      assert.equal(parsedReal.program, "/opt/homebrew/bin/node");
      assert.equal(isLaunchdJobHealthy(parsedReal), true);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
