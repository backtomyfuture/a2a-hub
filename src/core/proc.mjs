// 通用进程工具：独立进程组执行、输出头尾截断捕获。kernel 的直跑路径与 direct 在途账本共用。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { whichBinary } from "./config.mjs";

// direct 在途账本的超时收口用同一个宽限，避免两处各写一个数。
export const KILL_GRACE_MS = 2500;
// 主进程已退出但孙进程仍占着 stdio 管道时，短排空后再清理同组残留并强行收口（Issue #110）。
export const EXIT_DRAIN_GRACE_MS = 1500;
export const EXIT_CLEANUP_KILL_MS = 1000;
// 回执在输出尾部，启动报错在头部。中间的模型日志不留，避免无上限拼接撑满内存。
const OUTPUT_HEAD_BYTES = 64 * 1024;
const OUTPUT_TAIL_BYTES = 1024 * 1024;

export function createBoundedCapture(headLimit = OUTPUT_HEAD_BYTES, tailLimit = OUTPUT_TAIL_BYTES) {
  const head = [];
  let headLen = 0;
  const tail = [];
  let tailLen = 0;
  let omitted = 0;
  let headLastByte = -1;
  let tailLastByte = -1;
  let tailStartsAtLineBoundary = true;

  // 拷贝而不是 subarray：单块很大时，视图会把整块缓冲留在内存里。
  function pushTail(buf) {
    if (buf.length === 0) return;
    if (tailLimit <= 0) {
      omitted += buf.length;
      return;
    }
    if (buf.length >= tailLimit) {
      if (buf.length > tailLimit) {
        tailStartsAtLineBoundary = buf[buf.length - tailLimit - 1] === 0x0a;
        omitted += tailLen + (buf.length - tailLimit);
      } else if (tailLen > 0) {
        tailStartsAtLineBoundary = tailLastByte === 0x0a;
        omitted += tailLen;
      }
      tail.length = 0;
      tail.push(Buffer.from(buf.subarray(buf.length - tailLimit)));
      tailLen = tailLimit;
      tailLastByte = buf[buf.length - 1];
      return;
    }
    tail.push(Buffer.from(buf));
    tailLen += buf.length;
    tailLastByte = buf[buf.length - 1];
    while (tailLen > tailLimit && tail.length) {
      const extra = tailLen - tailLimit;
      const first = tail[0];
      if (first.length <= extra) {
        tailStartsAtLineBoundary = first[first.length - 1] === 0x0a;
        tail.shift();
        tailLen -= first.length;
        omitted += first.length;
      } else {
        tailStartsAtLineBoundary = first[extra - 1] === 0x0a;
        tail[0] = Buffer.from(first.subarray(extra));
        tailLen -= extra;
        omitted += extra;
      }
    }
  }

  function snapshot() {
    // 没丢字节时按整段解码，避免在 64KiB 边界把一个多字节字符拆成两段。
    if (omitted <= 0) {
      return { text: Buffer.concat([...head, ...tail]).toString("utf8"), truncation: null };
    }
    const h = Buffer.concat(head, headLen).toString("utf8");
    const t = Buffer.concat(tail, tailLen).toString("utf8");
    // 省略标记不含反引号。内核只把该行之后当作回执，头里的半截围栏不能吞掉尾部。
    const marker = `\n…[中间省略 ${omitted} 字节]…\n`;
    const text = `${h}${marker}${t}`;
    let alignedStartInTail = 0;
    let tailNoNewline = false;
    if (!tailStartsAtLineBoundary) {
      // UTF-8 中 0x0a (\n) 不会出现在多字节序列或 U+FFFD 替换符内，字符串定位与字节行边界严格一致。
      const nlIdx = t.indexOf("\n");
      if (nlIdx < 0) {
        alignedStartInTail = t.length;
        tailNoNewline = true;
      } else {
        alignedStartInTail = nlIdx + 1;
      }
    }
    return {
      text,
      truncation: {
        omittedBytes: omitted,
        tailStartOffset: h.length + marker.length + alignedStartInTail,
        tailStartsAtLineBoundary,
        tailNoNewline,
      },
    };
  }

  return {
    push(chunk) {
      if (chunk == null) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      let offset = 0;
      if (headLen < headLimit) {
        const take = Math.min(buf.length, headLimit - headLen);
        if (take > 0) {
          head.push(Buffer.from(buf.subarray(0, take)));
          headLen += take;
          headLastByte = buf[take - 1];
        }
        offset = take;
      }
      if (offset < buf.length) {
        if (tailLen === 0 && omitted === 0) {
          tailStartsAtLineBoundary = headLen === 0 || headLastByte === 0x0a;
        }
        pushTail(buf.subarray(offset));
      }
    },
    snapshot,
    text() {
      return snapshot().text;
    },
  };
}

export function killProcessGroup(child, sig, { exited = false } = {}) {
  if (!child?.pid) return;
  if (process.platform === "win32") {
    // Windows 无 POSIX 进程组且 PID 复用积极；主进程已退出后不再按旧 PID 调 taskkill，
    // 避免清不掉孙进程还误杀新复用同 PID 的无关进程树（仅靠 dropStdio + finish 收口）。
    if (exited) return;
    try {
      // 异步调用 taskkill 并设置 5s 超时，避免阻塞事件循环，同时保留 windowsHide 防止黑框闪窗
      execFile(
        "taskkill",
        ["/pid", String(child.pid), "/T", "/F"],
        { windowsHide: true, timeout: 5000 },
        (err) => {
          if (err) {
            try { child.kill(sig); } catch { /* 已退出 */ }
          }
        }
      );
    } catch {
      try { child.kill(sig); } catch { /* 已退出 */ }
    }
    return;
  }
  try { process.kill(-child.pid, sig); }
  catch {
    try { child.kill(sig); } catch { /* 已退出 */ }
  }
}

// 命令参数解析（支持双引号、单引号与转义符），供 Windows 无 cmd.exe 模式直跑以保留多行文本
export function splitCommandLine(cmd) {
  const args = [];
  let current = "";
  let inQuotes = false;
  let quoteChar = "";
  let escape = false;
  let hasToken = false;

  const s = String(cmd || "").trim();
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 < s.length && (s[i + 1] === quoteChar || s[i + 1] === "\\" || s[i + 1] === "\"")) {
        escape = true;
        continue;
      }
      current += ch;
      continue;
    }
    if (!inQuotes && (ch === "\"" || ch === "'")) {
      inQuotes = true;
      quoteChar = ch;
      hasToken = true;
      continue;
    }
    if (inQuotes && ch === quoteChar) {
      inQuotes = false;
      quoteChar = "";
      continue;
    }
    if (!inQuotes && /\s/.test(ch)) {
      if (hasToken || current.length > 0) {
        args.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken || current.length > 0) {
    args.push(current);
  }
  return args;
}

// 统一跨平台 PATH 构造与环境变量准备
export function buildProcEnv(baseEnv = process.env, platform = process.platform) {
  const isWin = platform === "win32";
  const env = { ...baseEnv };
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") || (isWin ? "Path" : "PATH");
  const curPath = String(
    env[pathKey] ||
      (isWin ? `${baseEnv.SystemRoot || "C:\\Windows"}\\System32;${baseEnv.SystemRoot || "C:\\Windows"}` : "/usr/bin:/bin")
  );
  const homeDir = os.homedir();
  const pApi = isWin ? path.win32 : path.posix;
  const t3Home = String(baseEnv?.T3CODE_HOME || "").trim();
  const extra = isWin
    ? [
        path.dirname(process.execPath),
        path.join(homeDir, "AppData", "Roaming", "npm"),
        path.join(homeDir, ".local", "bin"),
        path.join(homeDir, ".cargo", "bin"),
      ]
    : [
        "/opt/homebrew/bin",
        path.join(homeDir, ".local/bin"),
        "/usr/local/bin",
      ];
  // 将 T3 默认目录追加在现有 PATH 之后，与 whichBinary 优先级对齐，不覆盖用户显式安装到 PATH 前段的同名 t3。
  const t3Fallback = [
    ...(t3Home ? [pApi.join(t3Home, "bin")] : []),
    pApi.join(homeDir, ".t3", "bin"),
  ];
  const existingDirs = curPath.split(isWin ? ";" : ":").map((d) => d.trim()).filter(Boolean);
  const combinedPath = [...new Set([...extra, ...existingDirs, ...t3Fallback])].join(isWin ? ";" : ":");
  env[pathKey] = combinedPath;
  if (isWin && pathKey !== "PATH") {
    delete env.PATH;
  }
  return env;
}

// Windows 下 Node child_process.spawn / cmd.exe 可直接启动的扩展名白名单（排除 .VBS/.JS/.WSH 等不可直接 spawn 的脚本）。
export const WIN_SPAWN_EXTS = [".com", ".exe", ".bat", ".cmd"];

export function getWinSpawnExts(env = process.env) {
  const raw = String(env?.PATHEXT || env?.pathext || ".COM;.EXE;.BAT;.CMD");
  const allowed = new Set(WIN_SPAWN_EXTS);
  const out = [];
  const seen = new Set();
  for (const item of raw.split(";")) {
    const clean = item.trim();
    if (!clean) continue;
    const withDot = (clean.startsWith(".") ? clean : `.${clean}`).toLowerCase();
    if (!allowed.has(withDot) || seen.has(withDot)) continue;
    seen.add(withDot);
    out.push(withDot);
  }
  return out.length ? out : [...WIN_SPAWN_EXTS];
}

export function isWinSpawnableExt(filePath, env = process.env) {
  const ext = path.win32.extname(String(filePath || "")).toLowerCase();
  if (!ext) return false;
  return getWinSpawnExts(env).includes(ext);
}

export function findWinSibling(target, { env = process.env, fsImpl = fs } = {}) {
  const raw = String(target || "").trim();
  if (!raw || isWinSpawnableExt(raw, env)) return "";
  for (const candExt of getWinSpawnExts(env)) {
    const cand = `${raw}${candExt}`;
    try {
      if (fsImpl.statSync(cand)?.isFile?.()) return cand;
    } catch {}
  }
  return "";
}

// 识别 Windows 下可安全直跑的 Node .cmd 启动器（含标准 npm/pnpm/yarn shim 与 Pi 等轻量 `node <entry.js> %*` 启动器），
// 绕过 cmd.exe 直接用 node 执行目标入口，既根除黑框闪窗又避免 cmd.exe 截断多行参数。
// 注意：未找到同目录 node.exe 时回退到当前守护进程的 process.execPath。
export function resolveNodeCmdShim(
  binPath,
  { fsImpl = fs, execPath = process.execPath } = {}
) {
  const rawBin = String(binPath || "").trim();
  if (!/\.cmd$/i.test(rawBin)) return null;
  let stat;
  try {
    stat = fsImpl.statSync(rawBin);
  } catch {
    return null;
  }
  if (!stat?.isFile?.() || stat.size <= 0 || stat.size > 4096) return null;

  let text = "";
  try {
    text = String(fsImpl.readFileSync(rawBin, "utf8") || "");
  } catch {
    return null;
  }
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let declaredNodeVar = "";
  for (const line of lines) {
    if (/^SET\s+/i.test(line)) {
      const nodeVarMatch = /^SET\s+"?node=([^"\r\n]+)"?$/i.exec(line);
      if (nodeVarMatch) {
        declaredNodeVar = nodeVarMatch[1].trim();
        continue;
      }
      const isStandardSet =
        /^SET\s+dp0=%~dp0$/i.test(line) ||
        /^SET\s+"?_prog=/i.test(line) ||
        /^SET\s+PATHEXT=/i.test(line) ||
        /^SET\s+"?[A-Za-z0-9_]*exit_code=%ERRORLEVEL%"?$/i.test(line);
      if (!isStandardSet) return null;
    }
  }

  const isWinStyle = /^[A-Za-z]:[\\/]/.test(rawBin) || rawBin.includes("\\");
  const pApi = isWinStyle ? path.win32 : path.posix;
  const dir = pApi.dirname(rawBin);

  const finalize = (rawFlags, rawRelScript, preferredNode = "") => {
    const cleanRel = String(rawRelScript || "").trim().replace(/^[\\/]+/, "");
    if (!cleanRel) return null;
    const relScript = isWinStyle ? cleanRel : cleanRel.replaceAll("\\", "/");
    const scriptPath = pApi.resolve(dir, relScript);
    const relBack = pApi.relative(dir, scriptPath);
    if (!relBack || relBack.startsWith("..") || pApi.isAbsolute(relBack)) {
      return null;
    }
    try {
      if (!fsImpl.existsSync(scriptPath)) return null;
    } catch {
      return null;
    }
    const nodeFlags = rawFlags ? rawFlags.trim().split(/\s+/).filter(Boolean) : [];
    const bundledNode = pApi.join(dir, "node.exe");
    let nodeBin = execPath;
    if (preferredNode && !/^node(?:\.exe)?$/i.test(preferredNode)) {
      try {
        if (fsImpl.existsSync(preferredNode)) nodeBin = preferredNode;
      } catch {}
    } else {
      try {
        if (fsImpl.existsSync(bundledNode)) nodeBin = bundledNode;
      } catch {}
    }
    return {
      node: nodeBin,
      args: [...nodeFlags, scriptPath],
    };
  };

  // 模式 1：npm / pnpm / yarn 标准 .cmd shim
  const npmMatch = text.match(
    /"%_prog%"\s+((?:--[A-Za-z0-9._=-]+\s+)*)"%dp0%\\([^"\r\n]+\.(?:[cm]?js))"\s+%\*/i
  );
  if (npmMatch) {
    return finalize(npmMatch[1], npmMatch[2]);
  }

  // 模式 2：轻量 Node .cmd 启动器（如 `node "%~dp0\pi-launcher.js" %*` 或 `node pi-launcher.js %*`）
  // 仅当全部语句都是严格无副作用样板行 + 单条 node 启动行时才解包，防止跳过自定义环境或批处理逻辑。
  const simpleNodeRe =
    /^@?(?:"?(?:node(?:\.exe)?|(?:%dp0%|%~dp0)[\\/]?node\.exe)"?)\s+((?:--[A-Za-z0-9._=-]+\s+)*)"?(?:(?:%dp0%|%~dp0)[\\/]?)?([^"\r\n*?<>|]+\.(?:[cm]?js))"?\s+%\*\s*$/i;
  const safeBoilerplateRe =
    /^(?:@?echo\s+off|@?setlocal(?:\s+(?:enableextensions|disableextensions|enabledelayedexpansion|disabledelayedexpansion))*|@?endlocal|rem(?:\s.*)?|::.*|SET\s+dp0=%~dp0)$/i;
  let matchedNode = null;
  let mode2Valid = true;
  for (const line of lines) {
    if (safeBoilerplateRe.test(line)) {
      continue;
    }
    const m = simpleNodeRe.exec(line);
    if (m && !matchedNode) {
      matchedNode = m;
      continue;
    }
    mode2Valid = false;
    break;
  }
  if (mode2Valid && matchedNode) {
    return finalize(matchedNode[1], matchedNode[2]);
  }

  // 模式 3：Pi 官方 Windows 启动器（SET "node=node" + "%node%" "%~dp0pi-launcher.js" %* + 9009 缺失提示）
  // 要求调用行之前全为无副作用样板行，且调用行之后仅做退出码传递或 node 缺失提示。
  if (declaredNodeVar) {
    const varNodeRe =
      /^@?"?%node%"?\s+((?:--[A-Za-z0-9._=-]+\s+)*)"?(?:(?:%dp0%|%~dp0)[\\/]?)?([^"\r\n*?<>|]+\.(?:[cm]?js))"?\s+%\*\s*$/i;
    const varIdx = lines.findIndex((l) => varNodeRe.test(l));
    if (varIdx >= 0) {
      const beforeOk = lines
        .slice(0, varIdx)
        .every((l) => safeBoilerplateRe.test(l) || /^SET\s+"?node=[^"\r\n]+"?$/i.test(l));
      if (beforeOk) {
        const afterLines = lines.slice(varIdx + 1);
        const hasExitPassThrough = afterLines.some((l) => /^EXIT\s+\/B\b/i.test(l));
        const afterSafe = afterLines.every((l) =>
          /^(?:SET\s+"?[A-Za-z0-9_]*exit_code=%ERRORLEVEL%"?|IF\b.*|\)\s*(?:ELSE\b.*)?|ELSE\b.*|EXIT\s+\/B\b.*|:[A-Za-z0-9_-]+|ECHO\b.*|"?%SystemRoot%\\System32\\where\.exe"?\s+\/Q\s+node|@?endlocal)$/i.test(
            l
          )
        );
        if (hasExitPassThrough && afterSafe) {
          const m = varNodeRe.exec(lines[varIdx]);
          if (m) return finalize(m[1], m[2], declaredNodeVar);
        }
      }
    }
  }
  return null;
}

// 兼容旧导出名
export const resolveNpmCmdShim = resolveNodeCmdShim;

// 专门诊断 Windows 下「目标文件存在但缺少可执行扩展名（如无扩展名 sh 脚本）」导致的裸 ENOENT；
// 其他路径写错或文件缺失的 ENOENT 保持原错误不变。
export function formatSpawnError(
  err,
  spec,
  { platform = process.platform, fsImpl = fs, env = process.env } = {}
) {
  if (!err || platform !== "win32" || err.code !== "ENOENT" || spec?.options?.shell === true) return err;
  const target = String(spec?.file || "").trim();
  if (!target || isWinSpawnableExt(target, env)) return err;

  let existsAsFile = false;
  try {
    existsAsFile = Boolean(fsImpl.statSync(target)?.isFile?.());
  } catch {
    existsAsFile = false;
  }
  if (!existsAsFile) return err;

  const sibling = findWinSibling(target, { env, fsImpl });
  const siblingHint = sibling ? `，同目录存在可用入口 ${sibling}` : "";
  const wrapped = new Error(
    `启动失败 (${target})：目标文件存在但不是 Windows 可执行形式（如无扩展名 sh 脚本）${siblingHint}；请运行 ah workers scan 修复配置（原错误: ${err.message}）`
  );
  wrapped.code = err.code;
  if (err.errno !== undefined) wrapped.errno = err.errno;
  if (err.syscall !== undefined) wrapped.syscall = err.syscall;
  if (err.path !== undefined) wrapped.path = err.path;
  wrapped.cause = err;
  return wrapped;
}

export const DEFAULT_MAX_LINE_BYTES = 256 * 1024;

// 将二进制数据流安全切分为按换行分隔的文本行（使用 StringDecoder 避免多字节 UTF-8 跨 chunk 撕裂）；
// 对超过 maxLineBytes 的单行执行截断与丢弃溢出，并向调用方发出可信溢出信号，避免无换行巨型流导致进程 OOM。
export function createLineStreamer(onLine, { maxLineBytes = DEFAULT_MAX_LINE_BYTES, onOverflow = null } = {}) {
  if (typeof onLine !== "function") return null;
  const maxLen = Math.max(1024, Math.trunc(Number(maxLineBytes) || DEFAULT_MAX_LINE_BYTES));
  const decoder = new StringDecoder("utf8");
  let buf = "";
  let overflowing = false;
  let pendingCr = false;
  let sawOverflow = false;
  const notifyOverflow = () => {
    sawOverflow = true;
    if (typeof onOverflow === "function") {
      try { onOverflow(); } catch { /* 回调异常不打断子进程执行 */ }
    }
  };
  const emit = (line, truncated = false) => {
    try {
      if (truncated) {
        onLine(line, { truncated: true });
      } else {
        onLine(line);
      }
    } catch { /* 回调异常不打断子进程执行 */ }
  };
  const consumeChunkText = (text) => {
    if (!text) return;
    let pos = 0;
    while (pos < text.length) {
      const nl = text.indexOf("\n", pos);
      if (nl < 0) {
        if (!overflowing) {
          if (pendingCr) {
            // 前一块在 maxLen 处挂起了末尾 \r，但本块未紧跟 \n 即出现其他字符，确认溢出。
            pendingCr = false;
            overflowing = true;
            notifyOverflow();
            break;
          }
          const remain = maxLen - buf.length;
          if (text.length - pos > remain) {
            if (remain > 0) {
              buf += text.slice(pos, pos + remain);
              pos += remain;
            }
            if (text.length - pos === 1 && text[pos] === "\r") {
              pendingCr = true;
            } else {
              overflowing = true;
              notifyOverflow();
            }
          } else {
            buf += text.slice(pos);
          }
        }
        break;
      }
      if (!overflowing) {
        let piece = text.slice(pos, nl);
        if (pendingCr) {
          pendingCr = false;
          if (piece.length > 0) {
            overflowing = true;
            notifyOverflow();
          }
        } else {
          // 同一块内行尾 \r\n 的 \r 不计入行长，避免恰好 maxLen 的 CRLF 行误报溢出。
          if (piece.endsWith("\r")) piece = piece.slice(0, -1);
          const remain = maxLen - buf.length;
          if (piece.length > remain) {
            if (remain > 0) buf += piece.slice(0, remain);
            overflowing = true;
            notifyOverflow();
          } else {
            buf += piece;
          }
        }
        // 溢出时保留完整 maxLen 前缀（不剥离末尾 \r），确保包装器丢弃 meta 时仍可稳定识别截断长度。
        emit(overflowing ? buf : buf.replace(/\r$/, ""), overflowing);
      } else {
        emit(buf, true);
      }
      buf = "";
      overflowing = false;
      pendingCr = false;
      pos = nl + 1;
    }
  };
  return {
    push(chunk) {
      if (chunk == null) return;
      const decoded = Buffer.isBuffer(chunk) ? decoder.write(chunk) : decoder.write(Buffer.from(String(chunk)));
      consumeChunkText(decoded);
    },
    flush() {
      const rest = decoder.end();
      consumeChunkText(rest);
      pendingCr = false;
      if (buf.length > 0) {
        emit(overflowing ? buf : buf.replace(/\r$/, ""), overflowing);
        buf = "";
      } else if (overflowing) {
        emit("", true);
      }
      overflowing = false;
    },
    hasOverflow() {
      return sawOverflow;
    },
  };
}

const POSIX_SHELL_BUILTINS = new Set([
  ".", ":", "[", "[[", "alias", "bg", "break", "builtin", "case", "cd", "command",
  "continue", "coproc", "do", "done", "elif", "else", "esac", "eval", "exec", "exit",
  "export", "fg", "fi", "for", "function", "getopts", "hash", "if", "in", "jobs",
  "local", "read", "readonly", "return", "select", "set", "shift", "source", "then",
  "time", "trap", "type", "typeset", "ulimit", "umask", "unalias", "unset", "until",
  "wait", "while",
]);
const POSIX_SIMPLE_BIN_RE = /^[A-Za-z0-9._+-]+$/;
const POSIX_ENV_PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const POSIX_UNQUOTED_META_RE = /[|&;><$`*?(){}\[\]\n\r\\#~!]/;
const POSIX_DQUOTE_META_RE = /[$`\\]/;

// 判断 POSIX 命令是否不含任何 shell 特性（管道、重定向、变量展开、环境前缀、~ 展开、双引号反斜杠转义等），
// 并按严格 POSIX 词法直接分词（单引号内一切字符含反斜杠均按字面保留，绝不复用 Windows 风格 splitCommandLine），
// 安全直跑绕过多余的 /bin/sh -c fork；存在任何疑难字符一律回退 shell:true。
export function parseDirectPosixCommand(command) {
  const raw = String(command || "").trim();
  if (!raw) return null;

  const parts = [];
  let current = "";
  let hasToken = false;
  let inQuotes = false;
  let quoteChar = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (!inQuotes) {
      if (ch === " " || ch === "\t") {
        if (hasToken || current.length > 0) {
          parts.push(current);
          current = "";
          hasToken = false;
        }
        continue;
      }
      if (ch === "'" || ch === '"') {
        inQuotes = true;
        quoteChar = ch;
        hasToken = true;
        continue;
      }
      if (POSIX_UNQUOTED_META_RE.test(ch)) return null;
      current += ch;
      hasToken = true;
    } else if (quoteChar === "'") {
      if (ch === "'") {
        inQuotes = false;
        quoteChar = "";
      } else {
        // POSIX 单引号内所有字符（含 \、"、$、`）均严格按字面值保留
        current += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = false;
        quoteChar = "";
        continue;
      }
      if (POSIX_DQUOTE_META_RE.test(ch)) return null;
      current += ch;
    }
  }
  if (inQuotes) return null;
  if (hasToken || current.length > 0) parts.push(current);
  if (!parts.length) return null;
  const bin = parts[0];
  if (!bin || bin.startsWith("~") || POSIX_ENV_PREFIX_RE.test(bin)) return null;
  if (POSIX_SHELL_BUILTINS.has(bin)) return null;
  if (!path.posix.isAbsolute(bin) && !POSIX_SIMPLE_BIN_RE.test(bin)) return null;
  return { file: bin, args: parts.slice(1) };
}

const WIN_ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const WIN_UNQUOTED_META_RE = /[|&;><$`*?(){}\[\]\n\r#~!%^]/;
const WIN_DQUOTE_META_RE = /[$`!\n\r%^]/;
const WIN_SQUOTE_META_RE = /[|&;><%^\n\r]/;
const WIN_DRIVE_PREFIX_RE = /^[A-Za-z]:$/;
const WIN_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;
const WIN_POSIX_ABS_PATH_RE = /^\/(?!\/)[A-Za-z0-9._/+-]+$/;
const WIN_SIMPLE_BIN_RE = /^[A-Za-z0-9._+-]+$/;

// Windows 严格零壳分词器（提取自原 device-grants.mjs，供受保护轮次 repair_command 复核使用）。
export function parseStrictWindowsCommand(command) {
  const raw = String(command || "").trim();
  if (!raw) return null;
  const parts = [];
  let current = "";
  let hasToken = false;
  let inQuotes = false;
  let quoteChar = "";
  let tokenInWinPath = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (!inQuotes) {
      if (ch === " " || ch === "\t") {
        if (hasToken || current.length > 0) {
          parts.push(current);
          current = "";
          hasToken = false;
        }
        tokenInWinPath = false;
        continue;
      }
      if (/\s/.test(ch)) return null;
      if (ch === "'" || ch === '"') {
        inQuotes = true;
        quoteChar = ch;
        hasToken = true;
        continue;
      }
      if (ch === "\\") {
        const next = i + 1 < raw.length ? raw[i + 1] : "";
        if (!next || /\s/.test(next) || next === "'" || next === '"') return null;
        if (tokenInWinPath) {
          if (next === "\\") return null;
          current += ch;
          hasToken = true;
          continue;
        }
        const seg = current.slice(current.lastIndexOf("=") + 1);
        if (WIN_DRIVE_PREFIX_RE.test(seg)) {
          if (next === "\\") return null;
          tokenInWinPath = true;
          current += ch;
          hasToken = true;
          continue;
        }
        return null;
      }
      if (WIN_UNQUOTED_META_RE.test(ch)) return null;
      if (ch === "=") tokenInWinPath = false;
      current += ch;
      hasToken = true;
    } else if (quoteChar === "'") {
      if (ch === "'") {
        inQuotes = false;
        quoteChar = "";
        continue;
      }
      if (WIN_SQUOTE_META_RE.test(ch)) return null;
      if (ch === "\\") {
        const next = i + 1 < raw.length ? raw[i + 1] : "";
        if (next === "'" || next === '"' || next === "\\") return null;
      }
      current += ch;
    } else {
      if (ch === '"') {
        inQuotes = false;
        quoteChar = "";
        continue;
      }
      if (WIN_DQUOTE_META_RE.test(ch)) return null;
      if (ch === "\\") {
        const next = i + 1 < raw.length ? raw[i + 1] : "";
        if (next === '"' || next === "\\") return null;
      }
      current += ch;
    }
  }
  if (inQuotes) return null;
  if (hasToken || current.length > 0) parts.push(current);
  if (!parts.length) return null;
  const bin = parts[0];
  if (!bin || bin.startsWith("~") || WIN_ENV_ASSIGN_RE.test(bin)) return null;
  if (!WIN_DRIVE_PATH_RE.test(bin) && !WIN_POSIX_ABS_PATH_RE.test(bin) && !WIN_SIMPLE_BIN_RE.test(bin)) return null;
  return { file: bin, args: parts.slice(1) };
}

// 构造跨平台 spawn 参数：
// - Windows 严禁与 windowsHide 混用 detached:true（libuv 会叠加 DETACHED_PROCESS 导致脱离隐藏控制台或弹黑框），
//   统一 detached:false + windowsHide:true + pipe stdio，让 libuv 精确传递 CREATE_NO_WINDOW | SW_HIDE 并加入全局 Job Object。
// - POSIX 保持 detached:true 以便按负 PID 一次性清理整组子进程；显式启用 directPosix 且无 shell 元字符时跳过 /bin/sh -c。
export function buildSpawnSpec(
  command,
  {
    cwd = os.homedir(),
    env = process.env,
    platform = process.platform,
    fsImpl = fs,
    execPath = process.execPath,
    whichFn = null,
    directPosix = false,
  } = {}
) {
  const effectiveCwd = cwd || os.homedir();
  if (platform === "win32") {
    const parts = splitCommandLine(command);
    let bin = parts[0] || "";
    const args = parts.slice(1);
    const hasDirSep = bin.includes("\\") || bin.includes("/");
    const resolver = whichFn || (process.platform === "win32" ? whichBinary : null);
    if (bin && !hasDirSep && !isWinSpawnableExt(bin, env) && typeof resolver === "function") {
      try {
        const hit = resolver(bin, { env });
        if (hit) bin = hit;
      } catch {}
    }

    const isBatch = /\.(?:bat|cmd)$/i.test(bin);
    if (isBatch) {
      const shim = resolveNodeCmdShim(bin, { fsImpl, execPath });
      if (shim) {
        return {
          file: shim.node,
          args: [...shim.args, ...args],
          options: {
            shell: false,
            cwd: effectiveCwd,
            env,
            detached: false,
            windowsHide: true,
            stdio: ["pipe", "pipe", "pipe"],
          },
        };
      }
      return {
        file: bin,
        args,
        options: {
          shell: true,
          cwd: effectiveCwd,
          env,
          detached: false,
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        },
      };
    }

    return {
      file: bin,
      args,
      options: {
        shell: false,
        cwd: effectiveCwd,
        env,
        detached: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      },
    };
  }

  if (directPosix) {
    const parsed = parseDirectPosixCommand(command);
    if (parsed) {
      return {
        file: parsed.file,
        args: parsed.args,
        options: {
          shell: false,
          cwd: effectiveCwd,
          env,
          detached: true,
          stdio: ["pipe", "pipe", "pipe"],
        },
      };
    }
  }

  return {
    file: command,
    args: null,
    options: {
      shell: true,
      cwd: effectiveCwd,
      env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    },
  };
}

function runSpawnSpec(spec, stdinText, timeoutSec, env, opts = null) {
  return new Promise((resolve, reject) => {
    const sec = Number(timeoutSec);
    const ms = Math.min(2_147_483_647, Math.max(0, Number.isFinite(sec) ? sec : 0) * 1000);
    const drainGraceMs = opts?.exitDrainGraceMs != null && Number.isFinite(Number(opts.exitDrainGraceMs))
      ? Math.max(0, Number(opts.exitDrainGraceMs))
      : EXIT_DRAIN_GRACE_MS;
    const cleanupKillMs = opts?.exitCleanupKillMs != null && Number.isFinite(Number(opts.exitCleanupKillMs))
      ? Math.max(0, Number(opts.exitCleanupKillMs))
      : EXIT_CLEANUP_KILL_MS;
    const signal = opts?.signal || null;
    if (signal?.aborted) {
      resolve({ code: null, signal: "SIGTERM", stdout: "", stderr: "" });
      return;
    }
    let p;
    try {
      p = spec.args === null ? spawn(spec.file, spec.options) : spawn(spec.file, spec.args, spec.options);
    } catch (e) {
      reject(formatSpawnError(e, spec, { platform: process.platform, env }));
      return;
    }
    try { opts?.onSpawn?.(p); } catch { /* 记下 pid 失败不能挡住任务 */ }
    const outCap = createBoundedCapture();
    const errCap = createBoundedCapture();
    let stdoutLineOverflow = false;
    const stdoutMaxLineBytes = opts?.stdoutMaxLineBytes !== undefined
      ? Math.max(1024, Math.trunc(Number(opts.stdoutMaxLineBytes) || DEFAULT_MAX_LINE_BYTES))
      : DEFAULT_MAX_LINE_BYTES;
    const outStreamer = createLineStreamer(opts?.onStdoutLine, {
      maxLineBytes: stdoutMaxLineBytes,
      onOverflow: () => {
        stdoutLineOverflow = true;
        try { opts?.onStdoutLineOverflow?.(); } catch { /* 回调异常不打断子进程执行 */ }
      },
    });
    const errStreamer = createLineStreamer(opts?.onStderrLine);
    let streamersFlushed = false;
    const flushStreamers = () => {
      if (streamersFlushed) return;
      streamersFlushed = true;
      outStreamer?.flush();
      errStreamer?.flush();
    };
    let settled = false;
    let terminating = false;
    let timedOut = false;
    let exited = false;
    let exitCode = null;
    let exitSignal = null;
    let timer = null;
    let killTimer = null;
    let exitDrainTimer = null;
    let exitKillTimer = null;
    const stdinBuf = stdinText == null
      ? null
      : (Buffer.isBuffer(stdinText) ? stdinText : Buffer.from(String(stdinText), "utf8"));
    let stdinWriteOffset = 0;
    let stdinError = null;
    let stdinDrainListener = null;
    let stdinFinished = stdinBuf === null;
    const detachStdinDrain = () => {
      if (stdinDrainListener && p.stdin) {
        try { p.stdin.removeListener("drain", stdinDrainListener); } catch { /* 已关闭 */ }
      }
      stdinDrainListener = null;
    };
    const recordStdinError = (err, fallbackCode = "STDIN_ERROR") => {
      detachStdinDrain();
      if (!stdinError) {
        stdinError = {
          code: String(err?.code || fallbackCode),
          message: String(err?.message || err || fallbackCode).slice(0, 240),
        };
      }
    };
    const buildResult = (base) => (stdinError ? { ...base, stdinError } : base);
    const buildCaptureResult = (code, sig, timedOutVal) => {
      // 先 flush 流切分器，确保 EOF 处解码补齐触发的溢出信号与回调先于结果对象生成。
      flushStreamers();
      const outSnap = outCap.snapshot();
      const lineOverflow = Boolean(stdoutLineOverflow || outStreamer?.hasOverflow());
      return buildResult({
        code,
        signal: sig,
        timedOut: timedOutVal,
        stdout: outSnap.text,
        stderr: errCap.text(),
        ...(outSnap.truncation ? { stdoutTruncation: outSnap.truncation } : {}),
        ...(lineOverflow ? { stdoutLineOverflow: true } : {}),
      });
    };
    const clearTimers = () => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (exitDrainTimer) clearTimeout(exitDrainTimer);
      if (exitKillTimer) clearTimeout(exitKillTimer);
      timer = null;
      killTimer = null;
      exitDrainTimer = null;
      exitKillTimer = null;
    };
    const dropStdio = () => {
      detachStdinDrain();
      for (const s of [p.stdin, p.stdout, p.stderr]) {
        try { s?.destroy(); } catch { /* 已关 */ }
      }
    };
    const terminateProcess = () => {
      if (settled || terminating) return;
      terminating = true;
      detachStdinDrain();
      if (exitDrainTimer) { clearTimeout(exitDrainTimer); exitDrainTimer = null; }
      if (exitKillTimer) { clearTimeout(exitKillTimer); exitKillTimer = null; }
      killProcessGroup(p, "SIGTERM", { exited });
      if (settled) return;
      killTimer = setTimeout(() => {
        if (settled) return;
        killProcessGroup(p, "SIGKILL", { exited });
        dropStdio();
        if (settled) return;
        killTimer = setTimeout(() => {
          finish(resolve, buildCaptureResult(
            exited ? exitCode : null,
            exited ? exitSignal : "SIGKILL",
            timedOut
          ));
        }, 500);
      }, KILL_GRACE_MS);
    };
    const onAbort = () => terminateProcess();
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimers();
      detachStdinDrain();
      if (signal) signal.removeEventListener("abort", onAbort);
      flushStreamers();
      fn(value);
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    p.stdout?.on("data", (d) => {
      outCap.push(d);
      outStreamer?.push(d);
    });
    p.stderr?.on("data", (d) => {
      errCap.push(d);
      errStreamer?.push(d);
    });
    p.on("error", (e) => finish(reject, formatSpawnError(e, spec, { platform: process.platform, env })));
    // EPIPE/提前关闭等 stdin 错误一律归入本轮结果，由 exit/close 收口，绝不打崩守护进程。
    p.stdin?.on("error", (e) => {
      if (stdinBuf !== null && !stdinFinished) {
        recordStdinError(e, "EPIPE");
      }
      detachStdinDrain();
      try { p.stdin?.destroy(); } catch { /* 已关闭 */ }
    });
    // 主进程已退出：先停掉总超时，给 stdio 短暂排空；若孙进程仍占着管道导致 close 不来，
    // POSIX 清理同组残留并销毁 stdio，Windows 直接销毁 stdio，按主进程真实退出码收口。
    p.on("exit", (code, sig) => {
      if (settled || terminating || exited) return;
      exited = true;
      exitCode = code;
      exitSignal = sig;
      if (stdinBuf !== null && stdinWriteOffset < stdinBuf.length) {
        recordStdinError(
          { code: "STDIN_EARLY_EXIT", message: `子进程提前退出，仅写入 ${stdinWriteOffset}/${stdinBuf.length} 字节` },
          "STDIN_EARLY_EXIT"
        );
      }
      detachStdinDrain();
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      exitDrainTimer = setTimeout(() => {
        if (settled || terminating) return;
        if (process.platform === "win32") {
          dropStdio();
          finish(resolve, buildCaptureResult(exitCode, exitSignal, timedOut));
          return;
        }
        killProcessGroup(p, "SIGTERM", { exited: true });
        if (settled) return;
        exitKillTimer = setTimeout(() => {
          if (settled) return;
          killProcessGroup(p, "SIGKILL", { exited: true });
          dropStdio();
          finish(resolve, buildCaptureResult(exitCode, exitSignal, timedOut));
        }, cleanupKillMs);
      }, drainGraceMs);
    });
    p.on("close", (code, sig) => finish(resolve, buildCaptureResult(
      exited ? exitCode : code,
      exited ? exitSignal : sig,
      timedOut
    )));
    timer = setTimeout(() => {
      timedOut = true;
      terminateProcess();
    }, ms);
    const STDIN_CHUNK_BYTES = 16 * 1024;
    const writeNextStdinChunk = () => {
      stdinDrainListener = null;
      if (settled || terminating || exited || !p.stdin || p.stdin.destroyed) return;
      if (stdinBuf === null) {
        try {
          if (p.stdin.writable) p.stdin.end();
        } catch (e) {
          if (e?.code !== "EPIPE" && e?.code !== "ERR_STREAM_DESTROYED") {
            recordStdinError(e);
          }
        }
        return;
      }
      if (!p.stdin.writable) {
        if (stdinWriteOffset < stdinBuf.length) {
          recordStdinError({ code: "STDIN_NOT_WRITABLE", message: "stdin 管道不可写，无法完整传入任务输入" }, "STDIN_NOT_WRITABLE");
        }
        return;
      }
      try {
        while (stdinWriteOffset < stdinBuf.length) {
          const end = Math.min(stdinBuf.length, stdinWriteOffset + STDIN_CHUNK_BYTES);
          const chunk = stdinBuf.subarray(stdinWriteOffset, end);
          stdinWriteOffset = end;
          const ok = p.stdin.write(chunk);
          if (!ok) {
            if (stdinWriteOffset < stdinBuf.length) {
              stdinDrainListener = writeNextStdinChunk;
              p.stdin.once("drain", stdinDrainListener);
              return;
            }
            break;
          }
        }
        p.stdin.end(() => {
          stdinFinished = true;
        });
      } catch (e) {
        recordStdinError(e);
        try { p.stdin?.destroy(); } catch { /* 已关闭 */ }
      }
    };
    writeNextStdinChunk();
  });
}

// 独立进程组执行（命令字符串版）。
// 1) 主进程正常退出但孙进程仍占着 stdio 管道时，短排空后向同组发 SIGTERM -> SIGKILL 并拆掉 stdio，
//    按主进程真实退出码收口，避免 close 永远不触发导致任务永挂 working（Issue #110）。
// 2) 超时或外部中止先向整组发 SIGTERM，宽限后再 SIGKILL，并拆掉 stdio。
export function runDetachedCommand(command, stdinText, timeoutSec, cwd, extraEnv = null, opts = null) {
  const env = buildProcEnv(
    extraEnv && typeof extraEnv === "object" ? { ...process.env, ...extraEnv } : process.env,
    process.platform
  );
  const spec = buildSpawnSpec(command, {
    cwd: cwd || os.homedir(),
    env,
    platform: process.platform,
    directPosix: opts?.directPosix !== false,
  });
  return runSpawnSpec(spec, stdinText, timeoutSec, env, opts);
}

// 独立进程组零 shell 参数数组直跑（供 kind="script" 固定脚本与白名单参数安全调用）。
// 任何平台均严禁经 shell 拼接。
export function runDetachedArgv(file, args = [], stdinText = null, timeoutSec = 60, cwd = os.homedir(), extraEnv = null, opts = null) {
  const env = buildProcEnv(
    extraEnv && typeof extraEnv === "object" ? { ...process.env, ...extraEnv } : process.env,
    process.platform
  );
  const isWin = process.platform === "win32";
  const bin = String(file || "").trim();
  const safeArgs = Array.isArray(args) ? args.map((a) => String(a)) : [];
  if (isWin && /\.(?:bat|cmd)$/i.test(bin)) {
    return Promise.reject(
      new Error(`固定脚本安全直跑不支持 .bat/.cmd（${bin}）；请改用可执行 .exe 或直接调用 node/python 解释器`)
    );
  }
  return runSpawnSpec(
    {
      file: bin,
      args: safeArgs,
      options: {
        shell: false,
        cwd: cwd || os.homedir(),
        env,
        detached: !isWin,
        ...(isWin ? { windowsHide: true } : {}),
        stdio: ["pipe", "pipe", "pipe"],
      },
    },
    stdinText,
    timeoutSec,
    env,
    opts
  );
}
