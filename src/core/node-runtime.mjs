// Node 运行时稳定入口解析、服务 PATH 净化与已安装自启配置只读巡检。
// 集中承载 macOS / Linux / Windows 三端自启的同一份规则，避免 Homebrew/Scoop/nvm 等升级清理旧版本后守护进程失效。

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const VERSIONED_NODE_PATTERNS = [
  // Homebrew / Linuxbrew Cellar（含 node 与 node@<ver>）
  /(?:^|\/)Cellar\/node(?:@[^/]+)?\/[^/]+(?:\/|$)/,
  // 项目 install.sh 安装的 ~/.local/node-v<major>/node-v<x.y.z>-...
  /(?:^|\/)\.local\/node-v\d+\/node-v[^/]+(?:\/|$)/,
  // nvm / nvm-windows 版本目录
  /(?:^|\/)\.nvm\/versions\/node\/[^/]+(?:\/|$)/,
  /(?:^|\/)nvm\/v\d+\.\d+[^/]*(?:\/|$)/i,
  // fnm 版本目录与临时多壳目录（aliases/default 为稳定入口，不匹配）
  /(?:^|\/)(?:\.?fnm|\.local\/share\/fnm|Library\/Application Support\/fnm)\/node-versions\/[^/]+(?:\/|$)/i,
  /(?:^|\/)fnm_multishells\/[^/]+(?:\/|$)/i,
  // asdf 版本目录
  /(?:^|\/)\.?asdf\/installs\/nodejs\/[^/]+(?:\/|$)/,
  // mise 版本目录
  /(?:^|\/)\.?mise\/installs\/node\/[^/]+(?:\/|$)/,
  // Volta 镜像目录（bin/node 为稳定 shim，不匹配）
  /(?:^|\/)\.?volta\/tools\/image\/node\/[^/]+(?:\/|$)/i,
  // Windows Scoop 版本目录（apps/nodejs/current 为稳定软链，显式排除）
  /(?:^|\/)apps\/nodejs[^/]*\/(?!current(?:\/|$))[^/]+(?:\/|$)/i,
];

function isWinPathStyle(p) {
  return /^[A-Za-z]:[\\/]/.test(String(p ?? "")) || String(p ?? "").includes("\\");
}

function fileExists(fsImpl, filePath) {
  if (!filePath) return false;
  try {
    if (typeof fsImpl?.statSync === "function") {
      const st = fsImpl.statSync(filePath);
      if (st && typeof st.isDirectory === "function" && st.isDirectory()) return false;
      return true;
    }
    if (typeof fsImpl?.existsSync === "function") return Boolean(fsImpl.existsSync(filePath));
    if (typeof fsImpl?.accessSync === "function") {
      fsImpl.accessSync(filePath);
      return true;
    }
  } catch {}
  return false;
}

function safeRealpath(fsImpl, filePath) {
  if (!filePath) return "";
  try {
    if (typeof fsImpl?.realpathSync === "function") return String(fsImpl.realpathSync(filePath) || "");
  } catch {}
  return "";
}

function samePath(a, b, winStyle = false) {
  if (!a || !b) return false;
  const pathMod = winStyle ? path.win32 : path.posix;
  const na = pathMod.normalize(String(a));
  const nb = pathMod.normalize(String(b));
  return winStyle ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

export function sameExecPath(a, b, platform = process.platform) {
  return samePath(a, b, platform === "win32" || isWinPathStyle(a) || isWinPathStyle(b));
}

const MIN_NODE_MAJOR = 24;

function meetsMinNodeMajor(cand, { env, fsImpl, probeNodeMajor, minMajor = MIN_NODE_MAJOR }) {
  let major = null;
  if (typeof probeNodeMajor === "function") {
    try {
      major = probeNodeMajor(cand, env);
    } catch {
      return false;
    }
  } else if (fsImpl === fs) {
    // 仅在真实文件系统上对非 realpath 同源的推导/shim 候选做快速主版本探测，避免误选 Node 18/20/22 或不可执行 shim。
    try {
      const out = String(
        execFileSync(cand, ["-p", "process.versions.node"], {
          encoding: "utf8",
          timeout: 3000,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          env,
        }) ?? ""
      ).trim();
      const parsed = Number.parseInt(out.split(".")[0], 10);
      major = Number.isInteger(parsed) ? parsed : 0;
    } catch {
      return false;
    }
  } else {
    return true;
  }
  return Number.isInteger(major) && major >= minMajor;
}

function stripTrailingSep(p, winStyle = false) {
  const s = String(p || "");
  if (!s) return "";
  if (winStyle) {
    return /^[A-Za-z]:\\$/.test(s) ? s : s.replace(/[\\/]+$/, "");
  }
  return s === "/" ? s : s.replace(/\/+$/, "");
}

function formatCandidate(p, winStyle) {
  if (!p) return "";
  return winStyle ? path.win32.normalize(String(p).replaceAll("/", "\\")) : path.posix.normalize(String(p).replaceAll("\\", "/"));
}

export function isVersionedNodePath(filePath) {
  const raw = String(filePath ?? "").trim();
  if (!raw) return false;
  const norm = raw.replaceAll("\\", "/");
  return VERSIONED_NODE_PATTERNS.some((re) => re.test(norm));
}

function dedupePaths(items, winStyle) {
  const out = [];
  const seen = new Set();
  for (const raw of items) {
    const formatted = formatCandidate(raw, winStyle);
    if (!formatted) continue;
    const key = winStyle ? formatted.toLowerCase() : formatted;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(formatted);
  }
  return out;
}

// 解析可持久化的稳定 Node 可执行路径：优先保留已存在的非版本化入口，
// 否则按包管理器前缀推导稳定软链并做 realpath 同源校验，再兜底官方 shim。
export function resolveStableNodeExec({
  execPath = process.execPath,
  env = process.env,
  homeDir = os.homedir(),
  platform = process.platform,
  fsImpl = fs,
  probeNodeMajor = null,
} = {}) {
  const originalExecPath = String(execPath ?? "").trim();
  if (!originalExecPath) {
    return { execPath: "", originalExecPath: "", isStable: false, changed: false, reason: "empty-exec-path" };
  }

  const winStyle = platform === "win32" || isWinPathStyle(originalExecPath);
  const pathMod = winStyle ? path.win32 : path.posix;
  const normExec = originalExecPath.replaceAll("\\", "/");
  const normHome = String(homeDir ?? "").replaceAll("\\", "/").replace(/\/+$/, "");
  const binName = platform === "win32" || /\.exe$/i.test(normExec) ? "node.exe" : "node";

  if (!isVersionedNodePath(originalExecPath) && fileExists(fsImpl, originalExecPath)) {
    return {
      execPath: originalExecPath,
      originalExecPath,
      isStable: true,
      changed: false,
      reason: "already-stable",
    };
  }

  const strictPrefix = [];
  const fallbackPrefix = [];

  const cellarMatch = /^(.+)\/Cellar\/(node(?:@[^/]+)?)\/[^/]+\/bin\/node$/.exec(normExec);
  if (cellarMatch) {
    const prefix = cellarMatch[1];
    const formula = cellarMatch[2];
    const binCand = `${prefix}/bin/node`;
    const optFormulaCand = `${prefix}/opt/${formula}/bin/node`;
    const optNodeCand = `${prefix}/opt/node/bin/node`;
    strictPrefix.push(binCand, optFormulaCand, optNodeCand);
    // keg-only（如 node@24）在 realpath 不可用时优先选自身 opt 目录，避免误撞默认 bin/node。
    if (formula.includes("@")) {
      fallbackPrefix.push(optFormulaCand, binCand, optNodeCand);
    } else {
      fallbackPrefix.push(binCand, optFormulaCand, optNodeCand);
    }
  }

  const installShMatch = /^(.+)\/\.local\/node-v\d+\/node-v[^/]+\/bin\/node$/.exec(normExec);
  if (installShMatch) {
    const prefix = installShMatch[1];
    const list = [`${prefix}/.local/bin/node`, `${prefix}/.local/node/bin/node`];
    if (normHome) {
      list.push(`${normHome}/.local/bin/node`, `${normHome}/.local/node/bin/node`);
    }
    strictPrefix.push(...list);
    fallbackPrefix.push(...list);
  }

  const scoopMatch = /^(.+\/apps\/(nodejs[^/]*))\/(?!current\/)[^/]+\/(?:bin\/)?node\.exe$/i.exec(normExec);
  if (scoopMatch) {
    const appRoot = scoopMatch[1];
    const list = [`${appRoot}/current/node.exe`, `${appRoot}/current/bin/node.exe`];
    strictPrefix.push(...list);
    fallbackPrefix.push(...list);
  }

  const isFnm = /(?:^|\/)(?:\.?fnm|\.local\/share\/fnm|Library\/Application Support\/fnm)\/node-versions\/|(?:^|\/)fnm_multishells\//i.test(normExec);
  if (isFnm) {
    const fnmList = [];
    if (env?.FNM_DIR) {
      const fnmDir = String(env.FNM_DIR).replaceAll("\\", "/").replace(/\/+$/, "");
      fnmList.push(`${fnmDir}/aliases/default/bin/${binName}`, `${fnmDir}/aliases/default/${binName}`);
    }
    const fnmBaseMatch = /^(.+\/(?:\.?fnm|\.local\/share\/fnm|Library\/Application Support\/fnm))\/node-versions\//i.exec(normExec);
    if (fnmBaseMatch) {
      const base = fnmBaseMatch[1];
      fnmList.push(`${base}/aliases/default/bin/${binName}`, `${base}/aliases/default/${binName}`);
    }
    if (normHome) {
      fnmList.push(
        `${normHome}/.local/share/fnm/aliases/default/bin/${binName}`,
        `${normHome}/.fnm/aliases/default/bin/${binName}`,
        `${normHome}/Library/Application Support/fnm/aliases/default/bin/${binName}`,
      );
    }
    if (winStyle) {
      const appData = String(env?.APPDATA || (normHome ? `${normHome}/AppData/Roaming` : "")).replaceAll("\\", "/").replace(/\/+$/, "");
      if (appData) fnmList.push(`${appData}/fnm/aliases/default/node.exe`);
    }
    strictPrefix.push(...fnmList);
    fallbackPrefix.push(...fnmList);
  }

  const genericCandidates = [];
  if (winStyle) {
    const progFiles = String(env?.ProgramFiles || "C:\\Program Files").replaceAll("\\", "/").replace(/\/+$/, "");
    genericCandidates.push(`${progFiles}/nodejs/node.exe`);
    if (normHome) genericCandidates.push(`${normHome}/scoop/apps/nodejs/current/node.exe`);
  } else {
    if (normHome) {
      genericCandidates.push(`${normHome}/.local/bin/node`, `${normHome}/.local/node/bin/node`);
    }
    genericCandidates.push(
      "/opt/homebrew/bin/node",
      "/usr/local/bin/node",
      "/home/linuxbrew/.linuxbrew/bin/node",
      "/usr/bin/node",
    );
  }

  const rawPathVal = String(winStyle ? (env?.PATH ?? env?.Path ?? "") : (env?.PATH ?? ""));
  const sep = winStyle ? ";" : ":";
  for (const dir of rawPathVal.split(sep).map((s) => s.trim()).filter(Boolean)) {
    if (isVersionedNodePath(dir)) continue;
    genericCandidates.push(pathMod.join(dir, binName));
  }

  const strictAll = dedupePaths([...strictPrefix, ...genericCandidates], winStyle).filter((c) => !isVersionedNodePath(c));
  const hasRealpath = typeof fsImpl?.realpathSync === "function";
  const realOrig = hasRealpath ? safeRealpath(fsImpl, originalExecPath) : "";

  if (realOrig) {
    for (const cand of strictAll) {
      if (!fileExists(fsImpl, cand)) continue;
      const realCand = safeRealpath(fsImpl, cand);
      if (realCand && samePath(realCand, realOrig, winStyle)) {
        return {
          execPath: cand,
          originalExecPath,
          isStable: true,
          changed: !samePath(cand, originalExecPath, winStyle),
          reason: "symlink-resolved",
        };
      }
    }
    // Homebrew 升级但尚未 brew cleanup 时，旧 Cellar 与新版本并存；
    // 只要同前缀稳定入口的 realpath 仍指向同一 formula 的 Cellar 目录（不跨 node 与 node@24），即可安全收敛。
    if (cellarMatch) {
      const realOrigNorm = realOrig.replaceAll("\\", "/");
      const realCellarMatch = /^(.+)\/Cellar\/(node(?:@[^/]+)?)\/[^/]+\/bin\/node$/.exec(realOrigNorm);
      // 优先以 realOrig 推导规范化 formula 前缀，兼容 macOS /var -> /private/var 等软链父目录。
      const sameFormulaPrefix = realCellarMatch
        ? `${realCellarMatch[1]}/Cellar/${realCellarMatch[2]}/`
        : `${cellarMatch[1]}/Cellar/${cellarMatch[2]}/`;
      const prefixCheck = winStyle ? sameFormulaPrefix.toLowerCase() : sameFormulaPrefix;
      for (const cand of dedupePaths(fallbackPrefix, winStyle).filter((c) => !isVersionedNodePath(c))) {
        if (!fileExists(fsImpl, cand)) continue;
        const realCand = safeRealpath(fsImpl, cand).replaceAll("\\", "/");
        const candCheck = winStyle ? realCand.toLowerCase() : realCand;
        if (candCheck && candCheck.startsWith(prefixCheck)) {
          return {
            execPath: cand,
            originalExecPath,
            isStable: true,
            changed: !samePath(cand, originalExecPath, winStyle),
            reason: "same-formula-symlink",
          };
        }
      }
    }
  }

  // 当测试 mock 缺少 realpathSync 或旧版本路径已从磁盘消失时，放行精确由前缀推导且满足 Node >= 24 的候选。
  if (!hasRealpath || !realOrig) {
    for (const cand of dedupePaths(fallbackPrefix, winStyle).filter((c) => !isVersionedNodePath(c))) {
      if (!fileExists(fsImpl, cand)) continue;
      if (!meetsMinNodeMajor(cand, { env, fsImpl, probeNodeMajor })) continue;
      return {
        execPath: cand,
        originalExecPath,
        isStable: true,
        changed: !samePath(cand, originalExecPath, winStyle),
        reason: "prefix-derived",
      };
    }
  }

  // 官方非软链 shim（直接指向二进制或包装脚本，realpath 与底层版本目录不同；需满足 Node >= 24）
  const shimGroups = [];
  if (/\.volta\/tools\/image\/node\//i.test(normExec)) {
    const cands = [];
    if (env?.VOLTA_HOME) cands.push(`${String(env.VOLTA_HOME).replaceAll("\\", "/").replace(/\/+$/, "")}/bin/${binName}`);
    if (normHome) cands.push(`${normHome}/.volta/bin/${binName}`);
    if (winStyle) {
      const localApp = String(env?.LOCALAPPDATA || (normHome ? `${normHome}/AppData/Local` : "")).replaceAll("\\", "/").replace(/\/+$/, "");
      if (localApp) cands.push(`${localApp}/Volta/bin/node.exe`);
    }
    shimGroups.push({ reason: "volta-shim", cands });
  }
  if (/(?:^|\/)\.?mise\/installs\/node\//.test(normExec)) {
    const cands = [];
    if (env?.MISE_DATA_DIR) cands.push(`${String(env.MISE_DATA_DIR).replaceAll("\\", "/").replace(/\/+$/, "")}/shims/${binName}`);
    if (normHome) cands.push(`${normHome}/.local/share/mise/shims/${binName}`, `${normHome}/.mise/shims/${binName}`);
    shimGroups.push({ reason: "mise-shim", cands });
  }
  if (/(?:^|\/)\.?asdf\/installs\/nodejs\//.test(normExec)) {
    const cands = [];
    if (env?.ASDF_DATA_DIR) cands.push(`${String(env.ASDF_DATA_DIR).replaceAll("\\", "/").replace(/\/+$/, "")}/shims/${binName}`);
    if (normHome) cands.push(`${normHome}/.asdf/shims/${binName}`);
    shimGroups.push({ reason: "asdf-shim", cands });
  }
  if (scoopMatch) {
    const scoopRoot = scoopMatch[1].replace(/\/apps\/[^/]+$/i, "");
    shimGroups.push({ reason: "scoop-shim", cands: [`${scoopRoot}/shims/node.exe`] });
  }

  for (const group of shimGroups) {
    for (const cand of dedupePaths(group.cands, winStyle).filter((c) => !isVersionedNodePath(c))) {
      if (!fileExists(fsImpl, cand)) continue;
      if (!meetsMinNodeMajor(cand, { env, fsImpl, probeNodeMajor })) continue;
      return {
        execPath: cand,
        originalExecPath,
        isStable: true,
        changed: !samePath(cand, originalExecPath, winStyle),
        reason: group.reason,
      };
    }
  }

  return {
    execPath: originalExecPath,
    originalExecPath,
    isStable: false,
    changed: false,
    reason: isVersionedNodePath(originalExecPath) ? "versioned-no-stable-entry" : "exec-not-found",
  };
}

// 净化写入自启环境的 PATH：将 nodeExec 所在目录置顶，剥离其他易失版本化 Node 目录并去重。
export function sanitizeServicePath({
  rawPath = "",
  nodeExec = "",
  homeDir = os.homedir(),
  platform = process.platform,
} = {}) {
  const winStyle = platform === "win32" || isWinPathStyle(nodeExec);
  const pathMod = winStyle ? path.win32 : path.posix;
  const sep = winStyle ? ";" : ":";
  const nodeDir = nodeExec ? stripTrailingSep(pathMod.dirname(String(nodeExec)), winStyle) : "";

  const commonDirs = winStyle
    ? []
    : [
        homeDir ? pathMod.join(String(homeDir), ".local", "bin") : "",
        platform === "darwin" ? "/opt/homebrew/bin" : "",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
      ];

  const rawParts = String(rawPath ?? "")
    .split(sep)
    .map((s) => s.trim())
    .filter(Boolean);

  const ordered = [nodeDir, ...rawParts, ...commonDirs];
  const out = [];
  const seen = new Set();

  for (const item of ordered) {
    const clean = stripTrailingSep(item, winStyle);
    if (!clean) continue;
    const isFallbackNodeDir = Boolean(nodeDir && samePath(clean, nodeDir, winStyle));
    // 剥离易失版本化目录；但若 nodeExec 本身无可替代的回退版本路径，保留其所在目录防 node 不可达。
    if (!isFallbackNodeDir && isVersionedNodePath(clean)) continue;
    const key = winStyle ? clean.toLowerCase() : clean;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }

  return out.join(sep);
}

// 以下命名与目标匹配纯函数同时被 service.mjs 导出并被 inspectInstalledService 复用。
export function isDefaultHubConfigDir(configDir, homeDir = os.homedir()) {
  if (isWinPathStyle(configDir) || isWinPathStyle(homeDir)) {
    return (
      path.win32.resolve(String(configDir)).toLowerCase() ===
      path.win32.resolve(String(homeDir), ".a2a-hub").toLowerCase()
    );
  }
  return path.resolve(configDir) === path.resolve(homeDir, ".a2a-hub");
}

export function configDirTag(configDir) {
  return crypto.createHash("sha256").update(path.resolve(configDir)).digest("hex").slice(0, 8);
}

export function launchdLabel(role, node) {
  return `ah-${role}.${node}`;
}

export function systemdUnitName(role, node) {
  return role === "hub" ? `ah-hub-${node}.service` : `ah-${node}.service`;
}

export function selectAutostartName({
  role,
  node,
  configDir,
  homeDir = os.homedir(),
  kind = "launchd",
  name = "",
}) {
  const rawName = String(name ?? "").trim();
  if (rawName) {
    const sanitized = rawName.replace(/[^A-Za-z0-9_.@-]/g, "-");
    if (kind === "systemd") {
      return sanitized.endsWith(".service") ? sanitized : `${sanitized}.service`;
    }
    return sanitized;
  }
  if (kind === "systemd") {
    return systemdUnitName(role, node);
  }
  const tag = configDir && !isDefaultHubConfigDir(configDir, homeDir) ? configDirTag(configDir) : "";
  if (kind === "task") {
    return tag ? `ah-${role}-${node}-${tag}` : `ah-${role}-${node}`;
  }
  return tag ? `ah-${role}.${node}.${tag}` : launchdLabel(role, node);
}

function extractConfigDirFromArgs(args) {
  if (!Array.isArray(args) || args.length === 0) return "";
  for (let i = 0; i < args.length; i++) {
    const tok = String(args[i] ?? "");
    if (tok === "--config" && i + 1 < args.length) {
      return String(args[i + 1] ?? "").trim();
    }
    if (tok.startsWith("--config=")) {
      return tok.slice("--config=".length).trim();
    }
  }
  return "";
}

function sameConfigDir(a, b) {
  if (!a || !b) return false;
  const winStyle = isWinPathStyle(a) || isWinPathStyle(b);
  const pathMod = winStyle ? path.win32 : path.posix;
  const ra = stripTrailingSep(pathMod.resolve(String(a)), winStyle);
  const rb = stripTrailingSep(pathMod.resolve(String(b)), winStyle);
  return winStyle ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function textContainsExactConfigPath(raw, target) {
  if (!target) return false;
  let idx = raw.indexOf(target);
  while (idx !== -1) {
    const prev = idx > 0 ? raw[idx - 1] : "";
    const next = raw[idx + target.length];
    const afterNext = raw[idx + target.length + 1];
    // 禁止把 ~/.a2a-hub/app/bin/ah.mjs 这类子路径误认成 ~/.a2a-hub 本身。
    const prevOk = !prev || /[\s"'<>=]/.test(prev);
    const nextOk =
      !next ||
      /[\s"'<>]/.test(next) ||
      ((next === "/" || next === "\\") && (!afterNext || /[\s"'<>]/.test(afterNext)));
    if (prevOk && nextOk) return true;
    idx = raw.indexOf(target, idx + 1);
  }
  return false;
}

export function unitTextTargetsConfig(text, configDir) {
  const raw = String(text ?? "");
  if (!raw || !configDir) return false;

  // 1. plist：优先精确提取 ProgramArguments 里的 --config 参数，避免 appBin=~/.a2a-hub/app/bin/ah.mjs 误伤默认目录。
  const plistArgs = parsePlistProgramArgs(raw);
  if (plistArgs.length > 0) {
    const argCfg = extractConfigDirFromArgs(plistArgs);
    if (argCfg) return sameConfigDir(argCfg, configDir);
    const wdMatch = /<key>\s*WorkingDirectory\s*<\/key>\s*<string>([\s\S]*?)<\/string>/i.exec(raw);
    if (wdMatch) return sameConfigDir(xmlUnescape(wdMatch[1]).trim(), configDir);
  }

  // 2. systemd unit：优先精确提取 ExecStart 里的 --config 参数。
  const unitArgs = parseSystemdExecStart(raw);
  if (unitArgs.length > 0) {
    const argCfg = extractConfigDirFromArgs(unitArgs);
    if (argCfg) return sameConfigDir(argCfg, configDir);
    const wdMatch = /^\s*WorkingDirectory\s*=\s*(.+)$/m.exec(raw);
    if (wdMatch) {
      const wd = wdMatch[1].trim().replace(/^["']|["']$/g, "");
      if (wd) return sameConfigDir(wd, configDir);
    }
  }

  // 3. 通用文本回退（如测试片段或自定义脚本）：严格边界匹配，排除子路径前缀误匹配。
  const resolved = path.resolve(configDir);
  return textContainsExactConfigPath(raw, resolved) || textContainsExactConfigPath(raw, configDir);
}

function readConfigMeta(configDir, fsImpl = fs) {
  try {
    const raw = JSON.parse(fsImpl.readFileSync(path.join(configDir, "config.json"), "utf8"));
    let role = "node";
    if (raw?.mode === "hub") role = "hub";
    else if (raw?.mode === "device" || raw?.mode === "agent") role = "node";
    else if (raw?.role === "hub" || raw?.role === "node") role = raw.role;
    const rawNode = raw?.deviceId || raw?.device_id || raw?.agentId || raw?.agent_id || raw?.node || "default";
    const node = String(rawNode).replace(/[^A-Za-z0-9_.-]/g, "-");
    return { role, node };
  } catch {
    return { role: "node", node: "default" };
  }
}

function readServiceEnvMode(configDir, fsImpl = fs) {
  try {
    const raw = fsImpl.readFileSync(path.join(configDir, "service.env"), "utf8");
    const m = /^\s*AH_SERVICE_MODE\s*=\s*(.+)$/m.exec(raw);
    return m ? m[1].trim().replace(/^["']|["']$/g, "") : "";
  } catch {
    return "";
  }
}

function xmlUnescape(str) {
  return String(str ?? "")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&");
}

function parsePlistProgramArgs(text) {
  const arrMatch = /<key>\s*ProgramArguments\s*<\/key>\s*<array>([\s\S]*?)<\/array>/i.exec(String(text ?? ""));
  if (!arrMatch) return [];
  const args = [];
  for (const m of arrMatch[1].matchAll(/<string>([\s\S]*?)<\/string>/gi)) {
    args.push(xmlUnescape(m[1]));
  }
  return args;
}

function splitSystemdExecStart(line) {
  let s = String(line ?? "").trim();
  // 去掉 systemd ExecStart 可选前缀（@ / - / : / + / ! / !!）
  s = s.replace(/^[@\-:+!]+(?=["'\/\\])/, "");
  const tokens = [];
  let cur = "";
  let quote = "";
  let hasToken = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\" && i + 1 < s.length) {
        const next = s[i + 1];
        if (next === quote || next === "\\") {
          cur += next;
          i += 1;
          continue;
        }
      }
      if (ch === quote) {
        quote = "";
        continue;
      }
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = "";
        hasToken = false;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < s.length) {
      cur += s[i + 1];
      i += 1;
      hasToken = true;
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(cur);
  return tokens;
}

function parseSystemdExecStart(text) {
  const m = /^\s*ExecStart\s*=\s*(.+)$/m.exec(String(text ?? ""));
  if (!m) return [];
  return splitSystemdExecStart(m[1]);
}

function parseWindowsLauncherSpec(text) {
  const m = /^\s*const\s+spec\s*=\s*(\{[^\n\r]*\});/m.exec(String(text ?? ""));
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}

function parseWindowsStarterCommand(text) {
  const m = /sh\.Run\s+"((?:[^"]|"")*)"/i.exec(String(text ?? ""));
  if (!m) return [];
  const cmd = m[1].replaceAll('""', '"');
  const tokens = [];
  const re = /"([^"]*)"|(\S+)/g;
  for (const tok of cmd.matchAll(re)) {
    tokens.push(tok[1] ?? tok[2]);
  }
  return tokens;
}

function emptyServiceInspection() {
  return {
    installed: false,
    kind: null,
    filePath: null,
    nodeExec: null,
    appBin: null,
    nodeExists: false,
    nodeIsVersioned: false,
  };
}

function buildInspection(kind, filePath, nodeExec, appBin, fsImpl) {
  const cleanNode = nodeExec ? String(nodeExec).trim() : null;
  const cleanApp = appBin ? String(appBin).trim() : null;
  return {
    installed: true,
    kind,
    filePath,
    nodeExec: cleanNode,
    appBin: cleanApp,
    nodeExists: Boolean(cleanNode && fileExists(fsImpl, cleanNode)),
    nodeIsVersioned: Boolean(cleanNode && isVersionedNodePath(cleanNode)),
  };
}

// 只读扫描当前 configDir 对应的已安装自启配置（LaunchAgents / systemd / Windows service 启动器）。
export function inspectInstalledService({
  configDir,
  role,
  node,
  name = "",
  homeDir = os.homedir(),
  platform = process.platform,
  fsImpl = fs,
  systemUnitDir = "/etc/systemd/system",
  scope = "auto",
} = {}) {
  if (!configDir) return emptyServiceInspection();
  const meta = readConfigMeta(configDir, fsImpl);
  const explicitRole = role === "hub" || role === "node";
  const resolvedRole = explicitRole ? role : meta.role;
  const resolvedNode = node || meta.node;

  if (platform === "darwin") {
    const agentsDir = path.join(homeDir, "Library", "LaunchAgents");
    const expectedLabel = selectAutostartName({
      role: resolvedRole,
      node: resolvedNode,
      configDir,
      homeDir,
      kind: "launchd",
      name,
    });
    const expectedPath = path.join(agentsDir, `${expectedLabel}.plist`);
    if (fileExists(fsImpl, expectedPath)) {
      try {
        const text = fsImpl.readFileSync(expectedPath, "utf8");
        if (unitTextTargetsConfig(text, configDir) || name) {
          const args = parsePlistProgramArgs(text);
          return buildInspection("launchd", expectedPath, args[0] || null, args[1] || null, fsImpl);
        }
      } catch {
        return buildInspection("launchd", expectedPath, null, null, fsImpl);
      }
    }

    try {
      const entries = fsImpl.readdirSync(agentsDir).map((e) => (typeof e === "string" ? e : e?.name)).filter(Boolean).sort();
      const rolePrefix = explicitRole ? `ah-${resolvedRole}.` : "ah-";
      for (const file of entries) {
        if (!/^ah-(?:node|hub)\..+\.plist$/.test(file)) continue;
        if (explicitRole && !file.startsWith(rolePrefix)) continue;
        const full = path.join(agentsDir, file);
        try {
          const text = fsImpl.readFileSync(full, "utf8");
          if (unitTextTargetsConfig(text, configDir)) {
            const args = parsePlistProgramArgs(text);
            return buildInspection("launchd", full, args[0] || null, args[1] || null, fsImpl);
          }
        } catch {}
      }
    } catch {}
    return emptyServiceInspection();
  }

  if (platform === "linux") {
    const userUnitDir = path.join(homeDir, ".config", "systemd", "user");
    const envMode = readServiceEnvMode(configDir, fsImpl);
    let dirs;
    if (scope === "system") dirs = [systemUnitDir];
    else if (scope === "user") dirs = [userUnitDir];
    else if (envMode === "user") dirs = [userUnitDir, systemUnitDir];
    else dirs = [systemUnitDir, userUnitDir];

    const expectedUnit = selectAutostartName({
      role: resolvedRole,
      node: resolvedNode,
      configDir,
      homeDir,
      kind: "systemd",
      name,
    });

    for (const dir of dirs) {
      const expectedPath = path.join(dir, expectedUnit);
      if (fileExists(fsImpl, expectedPath)) {
        try {
          const text = fsImpl.readFileSync(expectedPath, "utf8");
          if (unitTextTargetsConfig(text, configDir) || name) {
            const args = parseSystemdExecStart(text);
            return buildInspection("systemd", expectedPath, args[0] || null, args[1] || null, fsImpl);
          }
        } catch {
          return buildInspection("systemd", expectedPath, null, null, fsImpl);
        }
      }
    }

    for (const dir of dirs) {
      try {
        const entries = fsImpl.readdirSync(dir).map((e) => (typeof e === "string" ? e : e?.name)).filter(Boolean).sort();
        for (const file of entries) {
          if (!/^ah-.*\.service$/.test(file)) continue;
          if (explicitRole) {
            if (resolvedRole === "hub" && !file.startsWith("ah-hub-")) continue;
            if (resolvedRole === "node" && file.startsWith("ah-hub-")) continue;
          }
          const full = path.join(dir, file);
          try {
            const text = fsImpl.readFileSync(full, "utf8");
            if (unitTextTargetsConfig(text, configDir)) {
              const args = parseSystemdExecStart(text);
              return buildInspection("systemd", full, args[0] || null, args[1] || null, fsImpl);
            }
          } catch {}
        }
      } catch {}
    }
    return emptyServiceInspection();
  }

  if (platform === "win32") {
    const svcDir = path.join(configDir, "service");
    const expectedMjs = path.join(svcDir, `ah-${resolvedRole}.${resolvedNode}.mjs`);
    const expectedVbs = path.join(svcDir, `ah-${resolvedRole}.${resolvedNode}.vbs`);

    const inspectWinPair = (mjsPath, vbsPath) => {
      if (mjsPath && fileExists(fsImpl, mjsPath)) {
        try {
          const text = fsImpl.readFileSync(mjsPath, "utf8");
          const spec = parseWindowsLauncherSpec(text);
          if (spec) {
            return buildInspection("windows", mjsPath, spec.node || null, spec.appBin || null, fsImpl);
          }
        } catch {}
        return buildInspection("windows", mjsPath, null, null, fsImpl);
      }
      if (vbsPath && fileExists(fsImpl, vbsPath)) {
        try {
          const vbsBuf = fsImpl.readFileSync(vbsPath);
          const vbsText = Buffer.isBuffer(vbsBuf)
            ? (vbsBuf.length >= 2 && vbsBuf[0] === 0xff && vbsBuf[1] === 0xfe ? vbsBuf.slice(2).toString("utf16le") : vbsBuf.toString("utf8"))
            : String(vbsBuf ?? "");
          const tokens = parseWindowsStarterCommand(vbsText);
          return buildInspection("windows", vbsPath, tokens[0] || null, null, fsImpl);
        } catch {}
        return buildInspection("windows", vbsPath, null, null, fsImpl);
      }
      return null;
    };

    const exact = inspectWinPair(expectedMjs, expectedVbs);
    if (exact) return exact;

    try {
      const entries = fsImpl.readdirSync(svcDir).map((e) => (typeof e === "string" ? e : e?.name)).filter(Boolean).sort();
      const pairs = new Map();
      for (const file of entries) {
        const m = /^ah-(node|hub)\.(.+)\.(mjs|vbs)$/i.exec(file);
        if (!m) continue;
        if (explicitRole && m[1].toLowerCase() !== resolvedRole) continue;
        const stem = `${m[1].toLowerCase()}.${m[2]}`;
        const ext = m[3].toLowerCase();
        const cur = pairs.get(stem) || {};
        cur[ext] = path.join(svcDir, file);
        pairs.set(stem, cur);
      }
      for (const pair of pairs.values()) {
        const found = inspectWinPair(pair.mjs, pair.vbs);
        if (found) return found;
      }
    } catch {}
    return emptyServiceInspection();
  }

  return emptyServiceInspection();
}
