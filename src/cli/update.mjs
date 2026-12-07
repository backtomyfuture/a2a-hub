// ah update —— 自更新程序本体。
// 支持 git 检出（git pull）与无 git 的 tarball 安装（下载 GitHub tarball 替换源码目录），
// 随后补齐入口、刷新 Skill 并按需重启守护进程，绝不触碰配置目录里的用户文件。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { BROWSER_USER_AGENT } from "../core/config.mjs";
import { isDaemonRunning, readDaemonLockState } from "../core/daemon-lock.mjs";
import { inspectInstalledService, resolveStableNodeExec, sameExecPath } from "../core/node-runtime.mjs";
import { RESTART_DEFERRED_EXIT } from "./self-restart.mjs";
import { resolveSkillsForHost } from "./setup.mjs";

export const DEFAULT_REPO_TAR_URL = "https://codeload.github.com/backtomyfuture/a2a-hub/tar.gz/refs/heads/main";
export const DEFAULT_REMOTE_PKG_URL = "https://raw.githubusercontent.com/backtomyfuture/a2a-hub/main/package.json";
export const TARBALL_MARKER_FILE = ".ah-tarball-install";

// git 输出直接透传，避免长耗时操作看似卡死。
function run(cmd, args, cwd) {
  execFileSync(cmd, args, { cwd, stdio: "inherit" });
}

function capture(cmd, args, cwd) {
  return execFileSync(cmd, args, { cwd, encoding: "utf8" }).trim();
}

function readAppVersion(appDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(appDir, "package.json"), "utf8")).version ?? "?";
  } catch {
    return "?";
  }
}

// 软链只在缺失时补建、指向别处时警告：install.sh 的软链指向 $APP/bin/，
// git pull 后路径不变，本来就不用刷新；指向别处说明用户自管入口，不抢。
// Windows 入口是 install.ps1 写的 ah.cmd（相对路径指向 app\bin\ah.mjs），
// 不在这里建 Unix 软链：未开开发者模式时会抛错，把已经完成的更新报成失败。
function ensureSymlink(target, link) {
  const name = path.basename(link);
  try {
    const cur = fs.readlinkSync(link);
    if (path.resolve(path.dirname(link), cur) === target) return "ok";
    return "other";
  } catch (e) {
    if (e.code === "ENOENT") return "missing";
    if (e.code === "EINVAL") return "other"; // 已存在但不是软链
    throw e;
  }
}

function ensureEntrySymlinks(appDir) {
  if (process.platform === "win32") {
    console.log("  · Windows 命令入口由 install.ps1 维护，本次不重建");
    return;
  }
  const binDir = path.join(os.homedir(), ".local", "bin");
  const entry = path.join(appDir, "bin", "ah.mjs");
  const link = path.join(binDir, "ah");
  const state = ensureSymlink(entry, link);
  if (state === "missing") {
    fs.mkdirSync(binDir, { recursive: true });
    fs.symlinkSync(entry, link);
    console.log(`  ✓ 已补建软链 ${link}`);
  } else if (state === "other") {
    console.log(`  · ${link} 未指向本次安装，保持不动`);
  }
}

export function refreshSkill(
  appDir,
  skip,
  configDir = "",
  skillsRoot = path.join(os.homedir(), ".agents", "skills"),
) {
  if (skip) {
    console.log("  · 跳过 ah Skill 更新（--skip-skill）");
    return [];
  }
  try {
    const wanted = new Set();
    const cfgFile = configDir ? path.join(configDir, "config.json") : "";
    if (cfgFile && fs.existsSync(cfgFile)) {
      const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
      for (const name of resolveSkillsForHost({
        mode: cfg.mode || (cfg.role === "hub" ? "hub" : "device"),
        agentRole: cfg.agentRole ?? cfg.agent_role,
      })) {
        wanted.add(name);
      }
    }
    // 未传 configDir 时，同步刷新本机已装过的 CLI Skill；若均未安装则默认补全主控 ah
    for (const [installedName, targetName] of [
      ["ah", "ah"],
      ["ah-inbox", "ah-inbox"],
    ]) {
      if (fs.existsSync(path.join(skillsRoot, installedName, "SKILL.md"))) {
        wanted.add(targetName);
      }
    }
    if (wanted.size === 0) {
      for (const name of resolveSkillsForHost({ mode: "hub" })) {
        wanted.add(name);
      }
    }
    const updated = [];
    for (const name of wanted) {
      const src = path.join(appDir, "skills", name, "SKILL.md");
      if (!fs.existsSync(src)) continue;
      const destDir = path.join(skillsRoot, name);
      fs.mkdirSync(destDir, { recursive: true });
      const dest = path.join(destDir, "SKILL.md");
      fs.copyFileSync(src, dest);
      updated.push(name);
      console.log(`  ✓ 已更新 ${name} Skill 至 ${dest}`);
    }
    return updated;
  } catch (e) {
    console.log(`  · ah Skill 更新跳过：${e.message}`);
    return [];
  }
}

// 守护进程还在跑时只提示、不强杀：进程退出是用户的决定，杀掉可能打断在途任务。
function daemonHint(configDir) {
  const state = readDaemonLockState(configDir);
  if (state.status === "running" && state.pid) {
    console.log(`  · 守护进程仍在运行（pid ${state.pid}），新版本要等重启后才生效`);
  }
}

// 通过独立子进程执行磁盘上最新的 bin/ah.mjs service，避免更新前已加载进内存的旧模块逻辑生效。
export function runFreshService(
  appDir,
  configDir = "",
  {
    execPath = process.execPath,
    spawnSyncFn = spawnSync,
    env = process.env,
    fsImpl = fs,
    homeDir = os.homedir(),
    platform = process.platform,
  } = {}
) {
  const appBin = path.join(appDir, "bin", "ah.mjs");
  const args = [appBin, "service", ...(configDir ? ["--config", configDir] : [])];
  const childEnv = { ...env };
  delete childEnv.__AH_UPDATE_POST_PULL;
  delete childEnv.__AH_UPDATE_FROM;
  const stableExec = resolveStableNodeExec({ execPath, env, homeDir, platform, fsImpl }).execPath || execPath;
  const res = spawnSyncFn(stableExec, args, {
    stdio: "inherit",
    windowsHide: true,
    env: childEnv,
  });
  if (res?.error) {
    console.error(`拉起新版 ah service 失败：${res.error.message}`);
    return 1;
  }
  return typeof res?.status === "number" ? res.status : 1;
}

async function finishUpdate({
  appDir,
  before,
  skipSkill = false,
  configDir = "",
  fsImpl = fs,
  isDaemonRunningFn = isDaemonRunning,
  hasInstalledServiceFn = hasInstalledService,
  runServiceFn = (dir, cfg) => runFreshService(dir, cfg),
}) {
  const after = readAppVersion(appDir);

  try {
    fsImpl.chmodSync(path.join(appDir, "bin", "ah.mjs"), 0o755);
  } catch (e) {
    console.log("  · bin 可执行位跳过：" + e.message);
  }

  ensureEntrySymlinks(appDir);
  refreshSkill(appDir, skipSkill, configDir);

  // 更新成功后自动刷新并重启守护进程：
  // 1) 守护进程仍在运行；或 2) 本机此前已注册过该 configDir 的自启服务（即使因关机取消或异常退出暂时停着，也应同步刷新启动器并拉起）。
  // 从未注册自启且进程未运行时仅打提示，不擅自安装开机服务。
  const running = Boolean(configDir && isDaemonRunningFn(configDir));
  const installed = Boolean(configDir && !running && hasInstalledServiceFn(configDir));
  if (configDir && (running || installed)) {
    console.log(
      running
        ? `更新完成：v${before} → v${after}。正在重启守护进程…`
        : `更新完成：v${before} → v${after}。检测到已配置自启服务但当前未运行，正在刷新并拉起守护进程…`
    );
    const rc = await runServiceFn(appDir, configDir);
    if (rc === RESTART_DEFERRED_EXIT) {
      console.log("更新已写入磁盘。这次是守护进程自己在执行更新，重启改到任务回执之后，避免把正在跑的进程杀掉。");
      return 0;
    }
    if (rc === 0) {
      console.log("守护进程已重启，新版本生效。");
    } else {
      console.error(`守护进程重启失败（exit ${rc}），请手动运行 ah service --config ${configDir}`);
      return rc;
    }
  } else {
    if (configDir) daemonHint(configDir);
    console.log(`更新完成：v${before} → v${after}。重启 ah daemon 后生效。`);
  }
  return 0;
}

async function defaultDownloadTarball({ url, destFile, fetchFn = globalThis.fetch }) {
  const resp = await fetchFn(url, {
    headers: { "User-Agent": BROWSER_USER_AGENT },
    signal: AbortSignal.timeout(60_000),
  });
  if (!resp?.ok) {
    throw new Error(`下载源码包失败：HTTP ${resp?.status ?? "?"}`);
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  fs.writeFileSync(destFile, buf);
}

async function defaultExtractTarball({ tarFile, destDir }) {
  execFileSync("tar", ["-xzf", tarFile, "-C", destDir], {
    stdio: "pipe",
    windowsHide: true,
  });
}

function findExtractedAppRoot(extractDir, fsImpl = fs) {
  const preferred = path.join(extractDir, "a2a-hub-main");
  if (fsImpl.existsSync(path.join(preferred, "bin", "ah.mjs"))) {
    return preferred;
  }
  for (const ent of fsImpl.readdirSync(extractDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const cand = path.join(extractDir, ent.name);
    if (fsImpl.existsSync(path.join(cand, "bin", "ah.mjs"))) {
      return cand;
    }
  }
  throw new Error("压缩包中未找到 bin/ah.mjs");
}

function replaceAppDir(appDir, extractedRoot, fsImpl = fs) {
  const backupDir = `${appDir}.bak.${process.pid}.${Date.now()}`;
  fsImpl.renameSync(appDir, backupDir);
  try {
    try {
      fsImpl.renameSync(extractedRoot, appDir);
    } catch (err) {
      // tmp 与 appDir 跨挂载点时 renameSync 会报 EXDEV，回退目录拷贝。
      if (err?.code === "EXDEV") {
        fsImpl.cpSync(extractedRoot, appDir, { recursive: true });
      } else {
        throw err;
      }
    }
  } catch (err) {
    try { fsImpl.rmSync(appDir, { recursive: true, force: true }); } catch {}
    try { fsImpl.renameSync(backupDir, appDir); } catch {}
    throw err;
  }
  try {
    fsImpl.rmSync(backupDir, { recursive: true, force: true });
  } catch {}
}

async function handoffOrFinishUpdate({
  appDir,
  before,
  skipSkill,
  configDir,
  env,
  execPath,
  fsImpl,
  spawnSyncFn,
  isDaemonRunningFn,
  hasInstalledServiceFn,
  runServiceFn,
  reexecPostPullFn,
}) {
  // 源码更新落盘后拉起磁盘上最新 bin/ah.mjs update 执行收尾，确保新版本 update/service 逻辑立即生效。
  const appBin = path.join(appDir, "bin", "ah.mjs");
  if (reexecPostPullFn || fsImpl.existsSync(appBin)) {
    const args = [
      appBin,
      "update",
      ...(skipSkill ? ["--skip-skill"] : []),
      ...(configDir ? ["--config", configDir] : []),
    ];
    const childEnv = {
      ...env,
      __AH_UPDATE_POST_PULL: "1",
      __AH_UPDATE_FROM: String(before),
    };
    if (reexecPostPullFn) {
      return await reexecPostPullFn({ appDir, appBin, args, env: childEnv, skipSkill, configDir, fromVersion: before });
    }
    const res = spawnSyncFn(execPath, args, {
      stdio: "inherit",
      windowsHide: true,
      env: childEnv,
    });
    if (res?.error) {
      console.error(`拉起新版更新收尾进程失败，回退当前进程继续：${res.error.message}`);
    } else {
      return typeof res?.status === "number" ? res.status : 1;
    }
  }

  return await finishUpdate({
    appDir,
    before,
    skipSkill,
    configDir,
    fsImpl,
    isDaemonRunningFn,
    hasInstalledServiceFn,
    runServiceFn,
  });
}

export async function update(
  appDir,
  { check = false, skipSkill = false, configDir = "", postPull = false, fromVersion = "" } = {},
  _deps = {}
) {
  const runFn = _deps.runFn ?? run;
  const captureFn = _deps.captureFn ?? capture;
  const spawnSyncFn = _deps.spawnSyncFn ?? spawnSync;
  const execPath = _deps.execPath ?? process.execPath;
  const env = _deps.env ?? process.env;
  const fsImpl = _deps.fsImpl ?? fs;
  const fetchFn = _deps.fetchFn ?? globalThis.fetch;
  const downloadTarballFn = _deps.downloadTarballFn ?? defaultDownloadTarball;
  const extractTarballFn = _deps.extractTarballFn ?? defaultExtractTarball;
  const tarballUrl = _deps.tarballUrl ?? DEFAULT_REPO_TAR_URL;
  const remotePkgUrl = _deps.remotePkgUrl ?? DEFAULT_REMOTE_PKG_URL;
  const isDaemonRunningFn = _deps.isDaemonRunningFn ?? isDaemonRunning;
  const hasInstalledServiceFn = _deps.hasInstalledServiceFn ?? hasInstalledService;
  const platform = _deps.platform ?? process.platform;
  const homeDir = _deps.homeDir ?? os.homedir();
  const systemUnitDir = _deps.systemUnitDir ?? "/etc/systemd/system";
  const inspectInstalledServiceFn =
    _deps.inspectInstalledServiceFn ??
    ((cfg) => inspectInstalledService({ configDir: cfg, platform, homeDir, fsImpl, systemUnitDir }));
  const runServiceFn =
    _deps.runServiceFn ??
    ((dir, cfg) => runFreshService(dir, cfg, { execPath, spawnSyncFn, env, fsImpl, homeDir, platform }));

  // 由源码更新后拉起的第二阶段子进程：跳过下载/拉取，直接从磁盘全新加载的模块执行收尾与 ah service。
  if (postPull || env.__AH_UPDATE_POST_PULL === "1") {
    const before = String(fromVersion || env.__AH_UPDATE_FROM || readAppVersion(appDir));
    return await finishUpdate({
      appDir,
      before,
      skipSkill,
      configDir,
      fsImpl,
      isDaemonRunningFn,
      hasInstalledServiceFn,
      runServiceFn,
    });
  }

  const before = readAppVersion(appDir);
  const hasGit = fsImpl.existsSync(path.join(appDir, ".git"));
  if (!hasGit) {
    // 无 .git 时仅认明确 tarball 安装标记，防止误覆盖 Docker /app 或手工解压的源码目录。
    const isTarball = fsImpl.existsSync(path.join(appDir, TARBALL_MARKER_FILE));
    if (!isTarball) {
      const installer = process.platform === "win32" ? "install.ps1" : "install.sh";
      console.error(`当前程序既不是 git 检出也不是压缩包安装（${appDir}），无法自动更新；请重跑 ${installer}。`);
      return 1;
    }

    if (check) {
      try {
        const resp = await fetchFn(remotePkgUrl, {
          headers: { "User-Agent": BROWSER_USER_AGENT, Accept: "application/json" },
          signal: AbortSignal.timeout(8000),
        });
        if (!resp?.ok) throw new Error(`HTTP ${resp?.status ?? "?"}`);
        const remotePkg = await resp.json();
        const remoteVer = String(remotePkg?.version || "?").trim();
        console.log(
          remoteVer && remoteVer !== before
            ? `当前 v${before}，远端最新为 v${remoteVer}（tarball 安装）。运行 ah update 升级。`
            : `已是最新（v${before}，tarball 安装）。`
        );
        return 0;
      } catch (e) {
        console.error(`检查远端版本失败：${e?.message || e}`);
        return 1;
      }
    }

    console.log(`正在通过源码压缩包更新（v${before} → …）`);
    const tmpDir = fsImpl.mkdtempSync(path.join(os.tmpdir(), "ah-update-tar-"));
    try {
      const tarFile = path.join(tmpDir, "src.tar.gz");
      const extractDir = path.join(tmpDir, "extract");
      fsImpl.mkdirSync(extractDir, { recursive: true });
      await downloadTarballFn({ url: tarballUrl, destFile: tarFile, fetchFn });
      await extractTarballFn({ tarFile, destDir: extractDir });
      const extractedRoot = findExtractedAppRoot(extractDir, fsImpl);
      fsImpl.writeFileSync(path.join(extractedRoot, TARBALL_MARKER_FILE), "tarball\n", "utf8");
      replaceAppDir(appDir, extractedRoot, fsImpl);
    } catch (e) {
      console.error(`压缩包更新失败：${e?.message || e}`);
      return 1;
    } finally {
      try {
        fsImpl.rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
    }

    return await handoffOrFinishUpdate({
      appDir,
      before,
      skipSkill,
      configDir,
      env,
      execPath,
      fsImpl,
      spawnSyncFn,
      isDaemonRunningFn,
      hasInstalledServiceFn,
      runServiceFn,
      reexecPostPullFn: _deps.reexecPostPullFn,
    });
  }

  // 跟当前分支走：install.sh 装的是 main，仓库检出可能停在别的分支，不写死。
  let branch;
  try {
    branch = captureFn("git", ["rev-parse", "--abbrev-ref", "HEAD"], appDir);
  } catch (e) {
    console.error("git 不可用或目录损坏：" + e.message);
    return 1;
  }
  if (!branch || branch === "HEAD") {
    console.error(`程序目录处于 detached HEAD，请先 git checkout 回分支再更新：${appDir}`);
    return 1;
  }

  try {
    runFn("git", ["fetch", "origin", branch], appDir);
  } catch (e) {
    console.error("git fetch 失败：" + e.message);
    return 1;
  }

  let behind = 0;
  try {
    behind = Number(captureFn("git", ["rev-list", "--count", "HEAD..FETCH_HEAD"], appDir)) || 0;
  } catch { /* 数不出来就按有更新处理，交给 pull 兜底 */ behind = 1; }

  if (check) {
    console.log(behind > 0
      ? `当前 v${before}，远端 ${branch} 有 ${behind} 个新提交。运行 ah update 升级。`
      : `已是最新（v${before}，分支 ${branch}）。`);
    return 0;
  }

  if (behind === 0) {
    const running = Boolean(configDir && isDaemonRunningFn(configDir));
    const svcInfo = configDir ? inspectInstalledServiceFn(configDir) : { installed: false };
    const hasCustomInstalledFn = _deps.hasInstalledServiceFn && _deps.hasInstalledServiceFn !== hasInstalledService;
    const isInstalled = hasCustomInstalledFn
      ? Boolean(configDir && hasInstalledServiceFn(configDir))
      : Boolean(svcInfo?.installed) || Boolean(configDir && platform === "linux" && fsImpl.existsSync(path.join(configDir, "service.env")));
    const stableNode = resolveStableNodeExec({ execPath, env, homeDir, platform, fsImpl });
    const serviceDrifted = Boolean(
      configDir &&
        running &&
        isInstalled &&
        svcInfo?.installed &&
        svcInfo?.nodeExec &&
        (!svcInfo.nodeExists ||
          (svcInfo.nodeIsVersioned && stableNode.isStable && !sameExecPath(svcInfo.nodeExec, stableNode.execPath, platform)))
    );
    const needRecover = Boolean(configDir && !running && isInstalled);
    if (needRecover || serviceDrifted) {
      console.log(
        serviceDrifted
          ? `已是最新（v${before}，分支 ${branch}）。检测到自启服务 Node 路径配置漂移（${svcInfo.nodeExists ? svcInfo.nodeExec : `缺失: ${svcInfo.nodeExec}`}），正在刷新自启配置…`
          : `已是最新（v${before}，分支 ${branch}）。检测到已配置自启服务但当前未运行，正在刷新并拉起守护进程…`
      );
      const rc = await runServiceFn(appDir, configDir);
      if (rc === RESTART_DEFERRED_EXIT) {
        console.log("已是最新。守护进程重启改到当前任务回执之后，避免把自己杀掉。");
        return 0;
      }
      if (rc === 0) {
        console.log(serviceDrifted ? "自启配置已刷新，守护进程运行正常。" : "守护进程已拉起，当前版本生效。");
      } else {
        console.error(`守护进程拉起失败（exit ${rc}），请手动运行 ah service --config ${configDir}`);
      }
      return rc;
    }
    console.log(`已是最新（v${before}，分支 ${branch}）。`);
    return 0;
  }

  console.log(`更新 ${branch}：${behind} 个新提交（v${before} → …）`);
  try {
    runFn("git", ["merge", "--ff-only", "FETCH_HEAD"], appDir);
  } catch (e) {
    console.error("git 合并失败（本地有改动时会拒绝快进）：" + e.message);
    return 1;
  }

  return await handoffOrFinishUpdate({
    appDir,
    before,
    skipSkill,
    configDir,
    env,
    execPath,
    fsImpl,
    spawnSyncFn,
    isDaemonRunningFn,
    hasInstalledServiceFn,
    runServiceFn,
    reexecPostPullFn: _deps.reexecPostPullFn,
  });
}

// 判断本配置目录是否已经安装过后台自启服务（只读探测，不修改任何系统状态）。
export function hasInstalledService(
  configDir,
  { platform = process.platform, homeDir = os.homedir(), fsImpl = fs, systemUnitDir = "/etc/systemd/system" } = {}
) {
  if (!configDir) return false;
  if (inspectInstalledService({ configDir, platform, homeDir, fsImpl, systemUnitDir }).installed) {
    return true;
  }
  // Linux 无 systemd 的 spawn 模式仅落 0600 service.env（如 Muse VM），保留判定以防 ah update 漏恢复。
  if (platform === "linux") {
    try {
      return Boolean(fsImpl.existsSync(path.join(configDir, "service.env")));
    } catch {
      return false;
    }
  }
  return false;
}
