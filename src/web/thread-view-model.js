// 纯前端任务记录视图模型（零 DOM 依赖，可供 Node 单元测试直接导入验证）。
// 负责把底层线程/任务/活动原始数据投影为三层阅读深度：
// Depth 1（协作概览）、Depth 2（节点内联详情）、Depth 3（原始执行日志）。

import { stripMarkdown } from "./markdown.js";
import { isEn, localizeHubSystemText, tr } from "./i18n.js";

const TERMINAL_STATES = new Set(["completed", "failed", "canceled", "rejected"]);
const FAILED_STATES = new Set(["failed", "rejected"]);
const ACTIVE_COORD_STATUSES = new Set(["running", "waiting_subtasks"]);
// 仅 running 算活跃推进；waiting_confirm / paused_error 需机主决策，不算进行中但仍禁止删除线程
const RUNNING_WF_STATUSES = new Set(["running"]);
const NON_TERMINAL_WF_STATUSES = new Set(["running", "waiting_confirm", "paused_error"]);

// 执行器自动写入的运行元数据键，不代表业务回执产出（与后端 task-present.mjs 对齐）。
const RECEIPT_META_DATA_KEYS = new Set([
  "worker_key",
  "session_id",
  "requested_model",
  "actual_model",
  "thinking_level",
  "effective_thinking",
  "workspace",
]);

// 前端脱敏规则（零依赖纯函数，线性时间安全正则，仅用于技术区/原始日志/失败证据的数据卫生兜底）。
// 与后端 src/core/receipt.mjs 的 redactSensitiveText 保持严格两层架构同步、逐字节输出一致。
const REDACT_BASE_PREFIX = String.raw`(?:[A-Za-z0-9]{1,24}[_-]){0,6}`;
const REDACT_EXT_ONLY_PREFIX = String.raw`(?:_{1,2}|--)(?:[A-Za-z0-9]{1,24}[_-]){0,6}`;
const REDACT_ALL_PREFIX = String.raw`(?:_{1,2}|--)?(?:[A-Za-z0-9]{1,24}[_-]){0,6}`;
const REDACT_CORE_BODY = String.raw`api[_-]?key|access[_-]?key(?:[_-]?id)?|secret(?:[_-](?:access[_-]?)?key|[_-]?token|[_-]?value)?|password|passwd|private[_-]?key|(?:access|auth|refresh|session|api|bearer|client)[_-]?token|token|authorization|(?:set[_-])?cookie`;
const REDACT_SESSION_BODY = String.raw`(?:j|php)?session(?:[_-]?id)?|(?:php)?sess[_-]?id|sid|auth`;
const REDACT_BASE_CORE_KEY_INNER = `${REDACT_BASE_PREFIX}(?:${REDACT_CORE_BODY})`;
const REDACT_EXT_KEY_INNER = `(?:${REDACT_EXT_ONLY_PREFIX}(?:${REDACT_CORE_BODY})|${REDACT_ALL_PREFIX}(?:${REDACT_SESSION_BODY}))`;
const REDACT_ALL_KEY_INNER = `${REDACT_ALL_PREFIX}(?:${REDACT_CORE_BODY}|${REDACT_SESSION_BODY})`;
const REDACT_BUILTIN_NESTED_KEY_RE = /^(?:(?:x[-_]|__host-|__secure-|_|--)?(?:api[_-]?key|access[_-]?key(?:[_-]?id)?|secret(?:[_-](?:access[_-]?)?key|[_-]?token|[_-]?value)?|password|passwd|private[_-]?key|(?:access|auth|refresh|session|api|bearer|client)[_-]?token|token|authorization|(?:set[_-])?cookie|(?:j|php)?session(?:[_-]?id)?|(?:php)?sess[_-]?id|sid|auth)|(?:数据库|登录|管理|接口|访问|鉴权|服务|用户|账号|账户)?(?:密码|口令|令牌|密钥))$/i;

// Layer 1：与 HEAD 完全一致的核心键正则（无 (?<=\\[nrt])、无让路、无缩窄）。
const REDACT_BASE_CORE_KEY_SRC = String.raw`(?<![A-Za-z0-9_-])(["']?${REDACT_BASE_CORE_KEY_INNER}["']?)`;
const REDACT_BASE_CORE_DQ_RE = new RegExp(`${REDACT_BASE_CORE_KEY_SRC}(\\s*[:=：]\\s*)"([^"\\\\\\r\\n]*(?:\\\\.[^"\\\\\\r\\n]*)*)"`, "gi");
const REDACT_BASE_CORE_SQ_RE = new RegExp(`${REDACT_BASE_CORE_KEY_SRC}(\\s*[:=：]\\s*)'([^'\\\\\\r\\n]*(?:\\\\.[^'\\\\\\r\\n]*)*)'`, "gi");
const REDACT_BASE_CORE_UNCLOSED_DQ_RE = new RegExp(`${REDACT_BASE_CORE_KEY_SRC}(\\s*[:=：]\\s*)"([^"\\\\\\r\\n]*(?:\\\\.[^"\\\\\\r\\n]*)*\\\\?)$`, "gim");
const REDACT_BASE_CORE_UNCLOSED_SQ_RE = new RegExp(`${REDACT_BASE_CORE_KEY_SRC}(\\s*[:=：]\\s*)'([^'\\\\\\r\\n]*(?:\\\\.[^'\\\\\\r\\n]*)*\\\\?)$`, "gim");
const REDACT_BASE_CORE_QUERY_RE = new RegExp(`([?&#])(${REDACT_BASE_CORE_KEY_INNER})(\\s*=\\s*)([^\\s"',}&#]{8,})`, "gi");
const REDACT_BASE_CORE_BARE_RE = new RegExp(`(?<![A-Za-z0-9_?&-])(["']?${REDACT_BASE_CORE_KEY_INNER}["']?)(\\s*[:=：]\\s*)(?!\\[REDACTED\\]@)([^\\s"',}]{8,})`, "gi");

// Layer 2：纯增量边界与扩展规则。
const REDACT_KV_BOUNDARY = String.raw`(?:(?<![A-Za-z0-9_-])|(?<=\\[nrt]))`;
const REDACT_KV_BARE_BOUNDARY = String.raw`(?:(?<![A-Za-z0-9_?&-])|(?<=\\[nrt]))`;
const REDACT_ESC_NL_BOUNDARY = String.raw`(?<=\\[nrt])`;
const REDACT_EXT_QUOTED_KEY_SRC = `(?:${REDACT_KV_BOUNDARY}(["']?${REDACT_EXT_KEY_INNER}["']?)|${REDACT_ESC_NL_BOUNDARY}(["']?${REDACT_BASE_CORE_KEY_INNER}["']?))`;
const REDACT_EXT_DQ_RE = new RegExp(`${REDACT_EXT_QUOTED_KEY_SRC}([ \\t]*[:=：][ \\t]*)"([^"\\\\\\r\\n]*(?:\\\\.[^"\\\\\\r\\n]*)*)"`, "gi");
const REDACT_EXT_SQ_RE = new RegExp(`${REDACT_EXT_QUOTED_KEY_SRC}([ \\t]*[:=：][ \\t]*)'([^'\\\\\\r\\n]*(?:\\\\.[^'\\\\\\r\\n]*)*)'`, "gi");
const REDACT_EXT_UNCLOSED_DQ_RE = new RegExp(`${REDACT_EXT_QUOTED_KEY_SRC}([ \\t]*[:=：][ \\t]*)"([^"\\\\\\r\\n]*(?:\\\\.[^"\\\\\\r\\n]*)*\\\\?)$`, "gim");
const REDACT_EXT_UNCLOSED_SQ_RE = new RegExp(`${REDACT_EXT_QUOTED_KEY_SRC}([ \\t]*[:=：][ \\t]*)'([^'\\\\\\r\\n]*(?:\\\\.[^'\\\\\\r\\n]*)*\\\\?)$`, "gim");
const REDACT_EXT_QUERY_HEAD_RE = new RegExp(`([?&#])(${REDACT_EXT_KEY_INNER})([ \\t]*=[ \\t]*)`, "gi");
const REDACT_EXT_BARE_HEAD_RE = new RegExp(
  `(?:${REDACT_KV_BARE_BOUNDARY}(["']?${REDACT_EXT_KEY_INNER}["']?)|${REDACT_ESC_NL_BOUNDARY}(["']?${REDACT_BASE_CORE_KEY_INNER}["']?))([ \\t]*[:=：][ \\t]*)`,
  "gi"
);
const REDACT_ESC_EN_KEY_RE = new RegExp(`${REDACT_KV_BOUNDARY}(${REDACT_ALL_KEY_INNER})`, "gi");
const REDACT_ESC_ZH_KEY_RE = /((?:数据库|登录|管理|接口|访问|鉴权|服务|用户|账号|账户)?(?:密码|口令|令牌|密钥))/g;
const REDACT_BASE_COOKIE_ARRAY_OPEN_RE =
  /(?<![A-Za-z0-9_-])(["']?(?:set[_-])?cookie["']?)([ \t]*:[ \t]*)\[/gi;
const REDACT_ESC_COOKIE_ARRAY_OPEN_RE =
  new RegExp(`${REDACT_KV_BOUNDARY}((?:set[_-])?cookie)`, "gi");
const MAX_REDACT_COOKIE_ARRAY_SCAN_LEN = 8192;

function skipEscapedWhitespaceVM(text, pos) {
  let p = pos;
  while (p < text.length) {
    const ch = text[p];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      p += 1;
      continue;
    }
    if (ch === "\\") {
      let j = p;
      while (j < text.length && text[j] === "\\") j += 1;
      if (j < text.length && (text[j] === "n" || text[j] === "r" || text[j] === "t")) {
        p = j + 1;
        continue;
      }
    }
    break;
  }
  return p;
}

function matchKeyQuoteEndVM(text, keyStart, keyEnd, { allowUnpairedPlainQuote = false } = {}) {
  let p = keyEnd;
  let kCloseBs = 0;
  while (p < text.length && text[p] === "\\") {
    kCloseBs += 1;
    p += 1;
  }
  if (p < text.length && (text[p] === '"' || text[p] === "'")) {
    const kQuote = text[p];
    if (kCloseBs === 0 && allowUnpairedPlainQuote) {
      return { endPos: p + 1, kCloseBs: 0, kQuote };
    }
    const leftQuoteIdx = keyStart - 1;
    if (leftQuoteIdx >= 0 && text[leftQuoteIdx] === kQuote) {
      let leftBs = 0;
      let li = leftQuoteIdx - 1;
      while (li >= 0 && text[li] === "\\") {
        leftBs += 1;
        li -= 1;
      }
      if (leftBs >= kCloseBs) {
        return { endPos: p + 1, kCloseBs, kQuote };
      }
    } else if (keyStart === 0 && kCloseBs >= 1) {
      return { endPos: p + 1, kCloseBs, kQuote };
    }
  }
  return { endPos: keyEnd, kCloseBs: 0, kQuote: "" };
}

function splitTrailingQuoteEscapeVM(val, fullStr, endOffset) {
  if (
    endOffset < fullStr.length &&
    (fullStr[endOffset] === '"' || fullStr[endOffset] === "'") &&
    val.endsWith("\\")
  ) {
    let k = val.length;
    while (k > 0 && val[k - 1] === "\\") k -= 1;
    return { core: val.slice(0, k), trailingBs: val.slice(k) };
  }
  return { core: val, trailingBs: "" };
}

const REDACT_STD_URL_SCHEME_PREFIX_RE = /(?:^|[^A-Za-z0-9+.-]|(?<=\\[nrt]))(?:https?|wss?|grpc|redis|tcp|postgres(?:ql)?|mysql):\/\/$/i;
const REDACT_URL_SCHEME_BODY_RE = /^[a-z][a-z0-9+.-]{0,15}$/i;
const REDACT_URL_USERINFO_STOP_RE = /[\s/?#"'<>]/;

function hasUrlSchemePrefixVM(text, offset) {
  if (offset < 4 || text.slice(offset - 3, offset) !== "://") return false;
  const end = offset - 3;
  const startMin = Math.max(0, end - 16);
  for (let i = startMin; i < end; i += 1) {
    const ch = text[i];
    if (!((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z"))) continue;
    if (i > 0 && /[A-Za-z0-9_]/.test(text[i - 1])) continue;
    if (REDACT_URL_SCHEME_BODY_RE.test(text.slice(i, end))) return true;
  }
  return false;
}

function extendToUrlUserinfoAtVM(text, offset, sep, startPos, noAtState) {
  if (sep !== ":" || startPos < noAtState.limit || !hasUrlSchemePrefixVM(text, offset)) return -1;
  let q = startPos;
  let lastAt = -1;
  let lastValidAt = -1;
  const len = text.length;
  while (q < len && !REDACT_URL_USERINFO_STOP_RE.test(text[q])) {
    if (text[q] === "@") {
      lastAt = q;
    } else if (lastAt >= startPos) {
      lastValidAt = lastAt;
    }
    q += 1;
  }
  if (lastValidAt >= startPos) return lastValidAt;
  if (q > noAtState.limit) noAtState.limit = q;
  return -1;
}

function isStdUrlHostPortVM(str, offset, sep, core) {
  return (
    offset >= 6 &&
    REDACT_STD_URL_SCHEME_PREFIX_RE.test(str.slice(Math.max(0, offset - 16), offset)) &&
    sep.trim() === ":" &&
    /^\d{1,5}(?:[/?#]|$)/.test(core)
  );
}

const REDACT_STRICT_SCOPE_AFTER_DOUBLE_COLON_RE = /^:[A-Za-z_][A-Za-z0-9_:]*$/;
const REDACT_STRICT_SCOPE_INNER_DOUBLE_COLON_RE = /^:[A-Za-z_][A-Za-z0-9_]*::[A-Za-z_]/;

function isStrictDoubleColonScopeVM(text, offset, sep, core, endOffset) {
  return (
    sep === ":" &&
    core.startsWith(":") &&
    ((offset >= 2 &&
      text.slice(offset - 2, offset) === "::" &&
      REDACT_STRICT_SCOPE_AFTER_DOUBLE_COLON_RE.test(core)) ||
      REDACT_STRICT_SCOPE_INNER_DOUBLE_COLON_RE.test(core) ||
      (endOffset < text.length &&
        text[endOffset] === "(" &&
        REDACT_STRICT_SCOPE_AFTER_DOUBLE_COLON_RE.test(core)))
  );
}

function trimTrailingPunctuationVM(s) {
  let end = s.length;
  while (end > 0) {
    const ch = s[end - 1];
    if (ch === "." || ch === "," || ch === "!" || ch === "?") end -= 1;
    else break;
  }
  return s.slice(0, end);
}

function skipHorizontalWsVM(text, pos) {
  let p = pos;
  while (p < text.length && (text[p] === " " || text[p] === "\t")) p += 1;
  return p;
}

function isFollowingKeySeparatorVM(text, pos) {
  const p = skipHorizontalWsVM(text, pos);
  if (p >= text.length) return false;
  const ch = text[p];
  return ch === ":" || ch === "：" || (ch === "=" && text[p + 1] !== ">");
}

const REDACT_EXT_QUERY_STOP_CHARS = new Set([
  '"', "'", ",", "}", "&", "#", ";", "|", "(", ")", "[", "]", "{", "<", ">",
]);
const REDACT_EXT_BARE_STOP_CHARS = new Set([
  '"', "'", ",", "}", ";", "|", "(", ")", "[", "]", "{", "<", ">",
]);

function scanExtValueVM(text, valStart, isQuery) {
  const stopSet = isQuery ? REDACT_EXT_QUERY_STOP_CHARS : REDACT_EXT_BARE_STOP_CHARS;
  let p = valStart;
  const len = text.length;
  while (p < len) {
    const ch = text[p];
    const code = ch.charCodeAt(0);
    if (
      code >= 128 ||
      (code <= 32 && (code === 32 || code === 9 || code === 10 || code === 11 || code === 12 || code === 13)) ||
      stopSet.has(ch)
    ) {
      break;
    }
    if (ch === "\\") {
      let j = p;
      while (j < len && text[j] === "\\") j += 1;
      if (j < len && (text[j] === "n" || text[j] === "r" || text[j] === "t")) {
        const runLen = j - p;
        const splitAt = (runLen & (runLen - 1)) === 0 ? p : j - 1;
        if (splitAt - valStart >= 8) {
          return { valEnd: splitAt, split: true };
        }
        p = j + 1;
        continue;
      }
      p = j;
      continue;
    }
    p += 1;
  }
  return { valEnd: p, split: false };
}

function scanEscapedCookieArrayBodyVM(text, scanStart, scanLimit, elemB, elemQ) {
  const isStdJsonLayer = (elemB & (elemB + 1)) === 0;
  const step = elemB + 1;
  let depth = 1;
  let closeIdx = -1;
  let outerStopIdx = -1;
  let inQuote = false;
  for (let i = scanStart; i < scanLimit; i += 1) {
    const ch = text[i];
    if (ch === elemQ) {
      outerStopIdx = i;
      break;
    }
    if (ch === "\\") {
      let j = i;
      while (j < scanLimit && text[j] === "\\") j += 1;
      const runLen = j - i;
      if (j < scanLimit && text[j] === elemQ) {
        if (runLen < elemB) {
          outerStopIdx = i;
          break;
        }
        if (inQuote) {
          if (runLen === elemB) {
            inQuote = false;
          } else if (isStdJsonLayer) {
            const extra = runLen - elemB;
            if (extra % step === 0 && ((extra / step) % 2) === 0) {
              inQuote = false;
            }
          }
        } else if (runLen === elemB) {
          inQuote = true;
        }
        i = j;
        continue;
      }
      i = j - 1;
      continue;
    }
    if (inQuote) continue;
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) {
        closeIdx = i;
        break;
      }
    }
  }
  return { closeIdx, outerStopIdx };
}

function findOuterClosingTailStartVM(text) {
  let i = text.length;
  while (i > 0) {
    const ch = text[i - 1];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "}" || ch === "]" || ch === ")") {
      i -= 1;
    } else {
      break;
    }
  }
  return i;
}

function redactBaseCookieArraysVM(text) {
  if (!text || !text.includes("[")) return text;
  REDACT_BASE_COOKIE_ARRAY_OPEN_RE.lastIndex = 0;
  let tailStart = -1;
  let out = "";
  let cursor = 0;
  let m;
  while ((m = REDACT_BASE_COOKIE_ARRAY_OPEN_RE.exec(text)) !== null) {
    const openBracketIdx = m.index + m[0].length - 1;
    const scanStart = openBracketIdx + 1;
    const scanLimit = Math.min(text.length, scanStart + MAX_REDACT_COOKIE_ARRAY_SCAN_LEN);

    let handledEscaped = false;
    let firstIdx = scanStart;
    while (
      firstIdx < scanLimit &&
      (text[firstIdx] === " " || text[firstIdx] === "\t" || text[firstIdx] === "\r" || text[firstIdx] === "\n")
    ) {
      firstIdx += 1;
    }
    if (firstIdx < scanLimit && text[firstIdx] === "\\") {
      if (tailStart < 0) tailStart = findOuterClosingTailStartVM(text);
      if (scanLimit + 1 >= tailStart) {
        let j = firstIdx;
        while (j < scanLimit && text[j] === "\\") j += 1;
        if (j < scanLimit && (text[j] === '"' || text[j] === "'")) {
          const elemB = j - firstIdx;
          const elemQ = text[j];
          const { closeIdx, outerStopIdx } = scanEscapedCookieArrayBodyVM(text, scanStart, scanLimit, elemB, elemQ);
          if (closeIdx >= 0) {
            let tailPos = closeIdx + 1;
            if (tailPos < text.length && (text[tailPos] === '"' || text[tailPos] === "'")) tailPos += 1;
            if (tailPos >= tailStart) {
              const endIdx = closeIdx + 1;
              const inner = text.slice(scanStart, closeIdx);
              const trimmed = inner.trim();
              const escQ = "\\".repeat(elemB) + elemQ;
              out += text.slice(cursor, openBracketIdx);
              if (!trimmed || trimmed === "REDACTED" || trimmed === `${escQ}[REDACTED]${escQ}`) {
                out += text.slice(openBracketIdx, endIdx);
              } else {
                out += `[${escQ}[REDACTED]${escQ}]`;
              }
              cursor = endIdx;
              REDACT_BASE_COOKIE_ARRAY_OPEN_RE.lastIndex = endIdx;
              handledEscaped = true;
            }
          } else if (
            outerStopIdx >= 0 &&
            (text[outerStopIdx] === '"' || text[outerStopIdx] === "'") &&
            outerStopIdx + 1 >= tailStart
          ) {
            const endIdx = outerStopIdx;
            const inner = text.slice(scanStart, endIdx);
            const trimmed = inner.trim();
            const escQ = "\\".repeat(elemB) + elemQ;
            out += text.slice(cursor, openBracketIdx);
            if (!trimmed || trimmed === "REDACTED" || trimmed === `${escQ}[REDACTED]${escQ}`) {
              out += text.slice(openBracketIdx, endIdx);
            } else {
              out += `[${escQ}[REDACTED]${escQ}]`;
            }
            cursor = endIdx;
            REDACT_BASE_COOKIE_ARRAY_OPEN_RE.lastIndex = endIdx;
            handledEscaped = true;
          }
        }
      }
    }
    if (handledEscaped) continue;

    let quote = "";
    let esc = false;
    let depth = 1;
    let closeIdx = -1;
    for (let i = scanStart; i < scanLimit; i += 1) {
      const ch = text[i];
      if (quote) {
        if (esc) {
          esc = false;
        } else if (ch === "\\") {
          esc = true;
        } else if (ch === quote) {
          quote = "";
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "[") {
        depth += 1;
      } else if (ch === "]") {
        depth -= 1;
        if (depth === 0) {
          closeIdx = i;
          break;
        }
      }
    }
    const endIdx = closeIdx >= 0 ? closeIdx + 1 : scanLimit;
    const inner = text.slice(scanStart, closeIdx >= 0 ? closeIdx : scanLimit);
    const trimmed = inner.trim();
    out += text.slice(cursor, openBracketIdx);
    if (!trimmed || trimmed === "REDACTED" || trimmed === '"[REDACTED]"' || trimmed === "'[REDACTED]'") {
      out += text.slice(openBracketIdx, endIdx);
    } else {
      out += '["[REDACTED]"]';
    }
    cursor = endIdx;
    REDACT_BASE_COOKIE_ARRAY_OPEN_RE.lastIndex = endIdx;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

function redactEscapedCookieArraysVM(text) {
  if (!text || !text.includes("[") || (!text.includes('\\"') && !text.includes("\\'"))) return text;
  REDACT_ESC_COOKIE_ARRAY_OPEN_RE.lastIndex = 0;
  let out = "";
  let cursor = 0;
  let m;
  while ((m = REDACT_ESC_COOKIE_ARRAY_OPEN_RE.exec(text)) !== null) {
    if (m.index < cursor) continue;
    const { endPos, kCloseBs, kQuote } = matchKeyQuoteEndVM(text, m.index, m.index + m[0].length);
    if (kCloseBs < 1) continue;
    let p = skipEscapedWhitespaceVM(text, endPos);
    if (p >= text.length || text[p] !== ":") {
      REDACT_ESC_COOKIE_ARRAY_OPEN_RE.lastIndex = Math.max(REDACT_ESC_COOKIE_ARRAY_OPEN_RE.lastIndex, p);
      continue;
    }
    p = skipEscapedWhitespaceVM(text, p + 1);
    if (p >= text.length || text[p] !== "[") {
      REDACT_ESC_COOKIE_ARRAY_OPEN_RE.lastIndex = Math.max(REDACT_ESC_COOKIE_ARRAY_OPEN_RE.lastIndex, p);
      continue;
    }
    const openBracketIdx = p;
    const scanStart = openBracketIdx + 1;
    const scanLimit = Math.min(text.length, scanStart + MAX_REDACT_COOKIE_ARRAY_SCAN_LEN);
    const elemB = kCloseBs;
    const elemQ = kQuote || '"';
    const { closeIdx, outerStopIdx } = scanEscapedCookieArrayBodyVM(text, scanStart, scanLimit, elemB, elemQ);
    const endIdx = closeIdx >= 0 ? closeIdx + 1 : outerStopIdx >= 0 ? outerStopIdx : scanLimit;
    const inner = text.slice(scanStart, closeIdx >= 0 ? closeIdx : endIdx);
    const trimmed = inner.trim();
    const escQ = "\\".repeat(elemB) + elemQ;
    out += text.slice(cursor, openBracketIdx);
    if (!trimmed || trimmed === "REDACTED" || trimmed === `${escQ}[REDACTED]${escQ}`) {
      out += text.slice(openBracketIdx, endIdx);
    } else {
      out += `[${escQ}[REDACTED]${escQ}]`;
    }
    cursor = endIdx;
    REDACT_ESC_COOKIE_ARRAY_OPEN_RE.lastIndex = endIdx;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

const REDACT_COOKIE_QUOTED_MULTI_RE =
  /(?<![A-Za-z0-9_"'`-])((?:set[_-])?cookie)([ \t]*:[ \t]*)(?=["'])([^\r\n]+)/gi;
const REDACT_COOKIE_HEADER_RE =
  /(?<![A-Za-z0-9_"'`-])((?:set[_-])?cookie)([ \t]*:[ \t]*)(?!["'{[\r\n]|\[REDACTED\])([^\r\n]+)/gi;
const REDACT_COOKIE_EQ_MULTI_RE =
  /(?<![A-Za-z0-9_-])((?:set[_-])?cookie)([ \t]*=[ \t]*)(?!\[REDACTED\])([^\r\n]+)/gi;
const REDACT_IDENT_CALL_RE = /^[A-Za-z_$][A-Za-z_$]*$/;

const REDACT_ZH_KEY_SRC = String.raw`(["']?(?:数据库|登录|管理|接口|访问|鉴权|服务|用户|账号|账户)?(?:密码|口令|令牌|密钥)["']?)`;
const REDACT_ZH_DQ_RE = new RegExp(`${REDACT_ZH_KEY_SRC}(\\s*[:=：]\\s*)"([^"\\\\\\r\\n]*(?:\\\\.[^"\\\\\\r\\n]*)*)"`, "g");
const REDACT_ZH_SQ_RE = new RegExp(`${REDACT_ZH_KEY_SRC}(\\s*[:=：]\\s*)'([^'\\\\\\r\\n]*(?:\\\\.[^'\\\\\\r\\n]*)*)'`, "g");
const REDACT_ZH_CN_DQ_RE = new RegExp(`${REDACT_ZH_KEY_SRC}(\\s*[:=：]\\s*)“([\\x20-\\x7e]*)”`, "g");
const REDACT_ZH_CN_CORNER_RE = new RegExp(`${REDACT_ZH_KEY_SRC}(\\s*[:=：]\\s*)「([\\x20-\\x7e]*)」`, "g");
const REDACT_ZH_UNCLOSED_DQ_RE = new RegExp(`${REDACT_ZH_KEY_SRC}(\\s*[:=：]\\s*)"([^"\\\\\\r\\n]*(?:\\\\.[^"\\\\\\r\\n]*)*\\\\?)$`, "gm");
const REDACT_ZH_UNCLOSED_SQ_RE = new RegExp(`${REDACT_ZH_KEY_SRC}(\\s*[:=：]\\s*)'([^'\\\\\\r\\n]*(?:\\\\.[^'\\\\\\r\\n]*)*\\\\?)$`, "gm");
const REDACT_ZH_UNCLOSED_CN_DQ_RE = new RegExp(`${REDACT_ZH_KEY_SRC}(\\s*[:=：]\\s*)“([\\x20-\\x7e]*)$`, "gm");
const REDACT_ZH_UNCLOSED_CN_CORNER_RE = new RegExp(`${REDACT_ZH_KEY_SRC}(\\s*[:=：]\\s*)「([\\x20-\\x7e]*)$`, "gm");
const REDACT_ZH_BARE_RE = new RegExp(`${REDACT_ZH_KEY_SRC}(\\s*[:=：]\\s*)(?!\\[REDACTED\\]@)([A-Za-z0-9._~+/=!@$%^*#:-]{8,})`, "g");
const REDACT_ZH_QUOTED_SECRET_RE = /^[\x20-\x7e]{4,}$/;
const REDACT_HTTP_URL_RE = /^https?:\/\//i;
const REDACT_PLAIN_HTTP_URL_RE = /^https?:\/\/[^\s?#"'<>\\@]+$/i;
const REDACT_NON_ASCII_CHAR_RE = /[^\x00-\x7f]/;
const REDACT_ASCII_ALNUM_RE = /[A-Za-z0-9]/;
const REDACT_STARTS_NON_PRINTABLE_ASCII_RE = /^[^\x21-\x7e]/;
const REDACT_LEADING_PRINTABLE_ASCII_RE = /^([\x21-\x7e]+)/;
const REDACT_PROSE_SESSION_AUTH_WORD_RE = /^[a-z]{8,15}$/;

function isZhQuotedSecretVM(val) {
  const trimmed = String(val || "").trim();
  return (
    trimmed.length >= 4 &&
    REDACT_ZH_QUOTED_SECRET_RE.test(val) &&
    /[A-Za-z0-9]/.test(trimmed) &&
    !REDACT_HTTP_URL_RE.test(trimmed)
  );
}

function shouldKeepProseSessionAuthQuotedVM(rawKey, sep, val) {
  if (rawKey !== "session" && rawKey !== "auth") return false;
  if (!sep.includes("=") && REDACT_PLAIN_HTTP_URL_RE.test(val)) return true;
  if (REDACT_NON_ASCII_CHAR_RE.test(val) && !REDACT_ASCII_ALNUM_RE.test(val)) return true;
  return false;
}

function isBuiltinNestedBareKeyVM(text, core, valEnd) {
  if ((core.endsWith(":") || core.endsWith("=")) && REDACT_BUILTIN_NESTED_KEY_RE.test(core.slice(0, -1))) {
    return true;
  }
  if (REDACT_BUILTIN_NESTED_KEY_RE.test(core) && isFollowingKeySeparatorVM(text, valEnd)) {
    return true;
  }
  return false;
}

function redactExtQuotedPassVM(text, re, quoteChar, closed) {
  if (!text) return text;
  re.lastIndex = 0;
  let out = "";
  let cursor = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    const full = m[0];
    const key = m[1] ?? m[2];
    const sep = m[3];
    const val = m[4];
    const offset = m.index;
    const endOffset = offset + full.length;
    if (closed && REDACT_BUILTIN_NESTED_KEY_RE.test(val) && isFollowingKeySeparatorVM(text, endOffset)) {
      re.lastIndex = offset + key.length + sep.length;
      continue;
    }
    if (val.length < 4) continue;
    const rawKey = key.replace(/^["']|["']$/g, "").toLowerCase();
    if (shouldKeepProseSessionAuthQuotedVM(rawKey, sep, val)) continue;
    out += text.slice(cursor, offset) + `${key}${sep}${quoteChar}[REDACTED]${closed ? quoteChar : ""}`;
    cursor = endOffset;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

function redactExtQuotedKVVM(text) {
  const step1 = redactExtQuotedPassVM(text, REDACT_EXT_DQ_RE, '"', true);
  const step2 = redactExtQuotedPassVM(step1, REDACT_EXT_SQ_RE, "'", true);
  const step3 = redactExtQuotedPassVM(step2, REDACT_EXT_UNCLOSED_DQ_RE, '"', false);
  return redactExtQuotedPassVM(step3, REDACT_EXT_UNCLOSED_SQ_RE, "'", false);
}

function redactExtQueryKVVM(text) {
  if (!text) return text;
  REDACT_EXT_QUERY_HEAD_RE.lastIndex = 0;
  let out = "";
  let cursor = 0;
  let m;
  while ((m = REDACT_EXT_QUERY_HEAD_RE.exec(text)) !== null) {
    const [, prefix, key, sep] = m;
    const offset = m.index;
    const valStart = offset + prefix.length + key.length + sep.length;
    const { valEnd, split } = scanExtValueVM(text, valStart, true);
    const rawVal = text.slice(valStart, valEnd);
    const { core, trailingBs } = split ? { core: rawVal, trailingBs: "" } : splitTrailingQuoteEscapeVM(rawVal, text, valEnd);
    if (isBuiltinNestedBareKeyVM(text, core, valEnd)) {
      REDACT_EXT_QUERY_HEAD_RE.lastIndex = valStart;
      continue;
    }
    if (core.length < 8) {
      REDACT_EXT_QUERY_HEAD_RE.lastIndex = valStart;
      continue;
    }
    const preserveTrailingColon = core.endsWith(":") && core.slice(0, -1).length >= 8;
    out += text.slice(cursor, offset) + `${prefix}${key}${sep}[REDACTED]${preserveTrailingColon ? ":" : ""}${trailingBs}`;
    cursor = valEnd;
    REDACT_EXT_QUERY_HEAD_RE.lastIndex = valEnd;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

function redactExtBareKVVM(text) {
  if (!text) return text;
  REDACT_EXT_BARE_HEAD_RE.lastIndex = 0;
  let out = "";
  let cursor = 0;
  const noAtState = { limit: 0 };
  let m;
  while ((m = REDACT_EXT_BARE_HEAD_RE.exec(text)) !== null) {
    const key = m[1] ?? m[2];
    const sep = m[3];
    const offset = m.index;
    const valStart = offset + key.length + sep.length;
    if (text.startsWith("[REDACTED]@", valStart)) continue;
    const { valEnd, split } = scanExtValueVM(text, valStart, false);
    const rawVal = text.slice(valStart, valEnd);
    const { core, trailingBs } = split ? { core: rawVal, trailingBs: "" } : splitTrailingQuoteEscapeVM(rawVal, text, valEnd);
    if (isBuiltinNestedBareKeyVM(text, core, valEnd)) {
      REDACT_EXT_BARE_HEAD_RE.lastIndex = valStart;
      continue;
    }
    if (core.length < 8) {
      REDACT_EXT_BARE_HEAD_RE.lastIndex = valStart;
      continue;
    }
    if (isStdUrlHostPortVM(text, offset, sep, core)) {
      REDACT_EXT_BARE_HEAD_RE.lastIndex = valEnd;
      continue;
    }
    if (isStrictDoubleColonScopeVM(text, offset, sep, core, valEnd)) {
      REDACT_EXT_BARE_HEAD_RE.lastIndex = valEnd;
      continue;
    }
    const sepHasOuterSpaces =
      (sep.startsWith(" ") || sep.startsWith("\t")) &&
      (sep.endsWith(" ") || sep.endsWith("\t"));
    if (sepHasOuterSpaces && valEnd < text.length && text[valEnd] === "(" && REDACT_IDENT_CALL_RE.test(core)) {
      REDACT_EXT_BARE_HEAD_RE.lastIndex = valEnd;
      continue;
    }
    const rawKey = key.replace(/^["']|["']$/g, "").toLowerCase();
    const isCookieKey = rawKey === "cookie" || rawKey === "set-cookie" || rawKey === "set_cookie";
    if (isCookieKey && !sep.includes("=") && /^[a-z]+$/.test(rawVal)) {
      REDACT_EXT_BARE_HEAD_RE.lastIndex = valEnd;
      continue;
    }
    const preserveTrailingColon = core.endsWith(":") && core.slice(0, -1).length >= 8;
    if ((rawKey === "session" || rawKey === "auth") && !sep.includes("=")) {
      if (REDACT_PLAIN_HTTP_URL_RE.test(core) || REDACT_STARTS_NON_PRINTABLE_ASCII_RE.test(core)) {
        REDACT_EXT_BARE_HEAD_RE.lastIndex = valEnd;
        continue;
      }
      const leadMatch = REDACT_LEADING_PRINTABLE_ASCII_RE.exec(core);
      const lead = leadMatch ? leadMatch[1] : "";
      if (lead.length < 8) {
        REDACT_EXT_BARE_HEAD_RE.lastIndex = valStart + lead.length;
        continue;
      }
      const word = trimTrailingPunctuationVM(lead);
      if (word.length < 8 || REDACT_PROSE_SESSION_AUTH_WORD_RE.test(word)) {
        REDACT_EXT_BARE_HEAD_RE.lastIndex = valStart + lead.length;
        continue;
      }
      const leadEnd = valStart + lead.length;
      const atEnd = extendToUrlUserinfoAtVM(text, offset, sep, leadEnd, noAtState);
      if (atEnd >= 0) {
        out += text.slice(cursor, offset) + `${key}${sep}[REDACTED]`;
        cursor = atEnd;
        REDACT_EXT_BARE_HEAD_RE.lastIndex = atEnd;
        continue;
      }
      const keepColon = lead.endsWith(":") && lead.slice(0, -1).length >= 8;
      out += text.slice(cursor, offset) + `${key}${sep}[REDACTED]${keepColon ? ":" : ""}`;
      cursor = leadEnd;
      REDACT_EXT_BARE_HEAD_RE.lastIndex = leadEnd;
      continue;
    }
    const atEnd = extendToUrlUserinfoAtVM(text, offset, sep, valEnd, noAtState);
    if (atEnd >= 0) {
      out += text.slice(cursor, offset) + `${key}${sep}[REDACTED]`;
      cursor = atEnd;
      REDACT_EXT_BARE_HEAD_RE.lastIndex = atEnd;
      continue;
    }
    out += text.slice(cursor, offset) + `${key}${sep}[REDACTED]${preserveTrailingColon ? ":" : ""}${trailingBs}`;
    cursor = valEnd;
    REDACT_EXT_BARE_HEAD_RE.lastIndex = valEnd;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

function redactEscapedQuotedKVVM(text, keyRe, isZhKey) {
  if (!text || (!text.includes('\\"') && !text.includes("\\'"))) return text;
  keyRe.lastIndex = 0;
  let out = "";
  let cursor = 0;
  let m;
  while ((m = keyRe.exec(text)) !== null) {
    if (m.index < cursor) continue;
    const rawKey = isZhKey ? m[1] : m[1].toLowerCase();
    const { endPos, kCloseBs } = matchKeyQuoteEndVM(text, m.index, m.index + m[0].length);
    let p = skipEscapedWhitespaceVM(text, endPos);
    if (p >= text.length || (text[p] !== ":" && text[p] !== "=" && text[p] !== "：")) {
      keyRe.lastIndex = Math.max(keyRe.lastIndex, p);
      continue;
    }
    const sepChar = text[p];
    p = skipEscapedWhitespaceVM(text, p + 1);
    const valQuoteStart = p;
    let vBs = 0;
    while (p < text.length && text[p] === "\\") {
      vBs += 1;
      p += 1;
    }
    if (p >= text.length || (text[p] !== '"' && text[p] !== "'")) {
      keyRe.lastIndex = Math.max(keyRe.lastIndex, valQuoteStart);
      continue;
    }
    if (vBs === 0 && kCloseBs === 0) {
      keyRe.lastIndex = Math.max(keyRe.lastIndex, p + 1);
      continue;
    }
    const q = text[p];
    const B = vBs;
    const valContentStart = p + 1;
    let closed = false;
    let valContentEnd = text.length;
    let afterEnd = text.length;

    if (B === 0) {
      let i = valContentStart;
      while (i < text.length) {
        const ch = text[i];
        if (ch === "\r" || ch === "\n") {
          valContentEnd = i;
          afterEnd = i;
          break;
        }
        if (ch === "\\") {
          i = Math.min(text.length, i + 2);
          continue;
        }
        if (ch === q) {
          closed = true;
          valContentEnd = i;
          afterEnd = i + 1;
          break;
        }
        i += 1;
      }
    } else {
      const isStdJsonLayer = (B & (B + 1)) === 0;
      const step = B + 1;
      let i = valContentStart;
      while (i < text.length) {
        const ch = text[i];
        if (ch === "\r" || ch === "\n") {
          valContentEnd = i;
          afterEnd = i;
          break;
        }
        if (ch === q) {
          valContentEnd = i;
          afterEnd = i;
          break;
        }
        if (ch === "\\") {
          let j = i;
          while (j < text.length && text[j] === "\\") j += 1;
          const runLen = j - i;
          if (j < text.length && text[j] === q) {
            if (runLen < B) {
              valContentEnd = i;
              afterEnd = i;
              break;
            }
            if (runLen === B) {
              closed = true;
              valContentEnd = i;
              afterEnd = j + 1;
              break;
            }
            if (isStdJsonLayer) {
              const extra = runLen - B;
              if (extra % step === 0 && ((extra / step) % 2) === 0) {
                closed = true;
                valContentEnd = j - B;
                afterEnd = j + 1;
                break;
              }
            }
            i = j + 1;
            continue;
          }
          i = j;
          continue;
        }
        i += 1;
      }
    }

    const rawVal = text.slice(valContentStart, valContentEnd);
    if (closed && REDACT_BUILTIN_NESTED_KEY_RE.test(rawVal)) {
      const nextIdx = skipEscapedWhitespaceVM(text, afterEnd);
      if (
        nextIdx < text.length &&
        (text[nextIdx] === ":" || text[nextIdx] === "：" || (text[nextIdx] === "=" && text[nextIdx + 1] !== ">"))
      ) {
        keyRe.lastIndex = Math.max(keyRe.lastIndex, valQuoteStart);
        continue;
      }
    }
    const shouldRedact = isZhKey
      ? isZhQuotedSecretVM(rawVal)
      : rawVal.length >= 4 && !shouldKeepProseSessionAuthQuotedVM(rawKey, sepChar, rawVal);
    if (shouldRedact) {
      out += text.slice(cursor, valContentStart) + "[REDACTED]" + (closed ? "\\".repeat(B) + q : "");
      cursor = afterEnd;
      keyRe.lastIndex = afterEnd;
    } else {
      keyRe.lastIndex = Math.max(keyRe.lastIndex, afterEnd);
    }
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

// 脱敏技术区、失败原始证据与原始执行日志中的常见凭据模式（保留 hub://files/<hex> 引用与常规文本）。
export function redactSensitiveDisplayText(input) {
  const raw = String(input ?? "");
  if (!raw) return "";
  const step1 = raw
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/gi, "[REDACTED]")
    .replace(/(?<![A-Za-z0-9])ah_(?:owner|dev|ag|tok|oa|or|rpt|hook|hk|oc|login|tr|ls|csrf|join)_[A-Za-z0-9_-]{8,}(?![A-Za-z0-9])/g, "[REDACTED]")
    .replace(/(?<![A-Za-z0-9])sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}(?![A-Za-z0-9])/g, "[REDACTED]")
    .replace(/(?<![A-Za-z0-9])xai-[A-Za-z0-9_-]{16,}(?![A-Za-z0-9])/g, "[REDACTED]")
    .replace(/(?<![A-Za-z0-9])[sr]k_(?:live|test)_[A-Za-z0-9]{16,}(?![A-Za-z0-9])/g, "[REDACTED]")
    .replace(/(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9])/g, "[REDACTED]")
    .replace(/(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{16,}(?![A-Za-z0-9])/g, "[REDACTED]")
    .replace(/(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{20,}(?![A-Za-z0-9])/g, "[REDACTED]")
    .replace(/(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}(?![A-Za-z0-9])/g, "[REDACTED]")
    .replace(/(?<![A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{10,}(?![A-Za-z0-9])/g, "[REDACTED]")
    .replace(/(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9])/g, "[REDACTED]")
    .replace(/(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g, "[REDACTED]")
    .replace(/\b([a-z][a-z0-9+.-]{0,15}:\/\/[^:\s/@?#"'<>]*:)([^\s/?#"'<>]+)(@[^@\s/?#"'<>]+)/gi, "$1[REDACTED]$3")
    .replace(/\b(Authorization\s*[:=：]\s*(?:Bearer|Basic|Token)\s+)([^\s"',}]{8,})/gi, (m, prefix, val, offset, str) => {
      const { core, trailingBs } = splitTrailingQuoteEscapeVM(val, str, offset + m.length);
      if (!core) return m;
      return `${prefix}[REDACTED]${trailingBs}`;
    })
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/gi, "Bearer [REDACTED]");
  // Layer 1：完整原基线脱敏（Cookie 数组/头 + 核心键引号/Query/BARE + 全部中文规则，零缩窄、零让路）
  const layer1 = redactBaseCookieArraysVM(step1)
    .replace(REDACT_COOKIE_QUOTED_MULTI_RE, (m, key, sep, val) =>
      /^["'][^\r\n"']*["'][ \t]*;/.test(val) ? `${key}${sep}[REDACTED]` : m
    )
    .replace(REDACT_COOKIE_HEADER_RE, (m, key, sep, val) => {
      const trimmed = val.trim();
      if (
        trimmed.includes("=") ||
        (!/\s/.test(trimmed) && trimmed.length >= 12 && /[0-9_~+/=-]/.test(trimmed))
      ) {
        return `${key}${sep}[REDACTED]`;
      }
      return m;
    })
    .replace(REDACT_COOKIE_EQ_MULTI_RE, (m, key, sep, val) =>
      val.includes(";") ? `${key}${sep}[REDACTED]` : m
    )
    .replace(REDACT_BASE_CORE_DQ_RE, (m, key, sep, val) => (val.length >= 4 ? `${key}${sep}"[REDACTED]"` : m))
    .replace(REDACT_BASE_CORE_SQ_RE, (m, key, sep, val) => (val.length >= 4 ? `${key}${sep}'[REDACTED]'` : m))
    .replace(REDACT_BASE_CORE_UNCLOSED_DQ_RE, (m, key, sep, val) => (val.length >= 4 ? `${key}${sep}"[REDACTED]` : m))
    .replace(REDACT_BASE_CORE_UNCLOSED_SQ_RE, (m, key, sep, val) => (val.length >= 4 ? `${key}${sep}'[REDACTED]` : m))
    .replace(REDACT_BASE_CORE_QUERY_RE, (m, prefix, key, sep, val, offset, str) => {
      const { core, trailingBs } = splitTrailingQuoteEscapeVM(val, str, offset + m.length);
      if (!core) return m;
      return `${prefix}${key}${sep}[REDACTED]${trailingBs}`;
    })
    .replace(REDACT_BASE_CORE_BARE_RE, (m, key, sep, val, offset, str) => {
      const { core, trailingBs } = splitTrailingQuoteEscapeVM(val, str, offset + m.length);
      if (!core) return m;
      const rawKey = key.replace(/^["']|["']$/g, "").toLowerCase();
      const isCookieKey = rawKey === "cookie" || rawKey === "set-cookie" || rawKey === "set_cookie";
      if (isCookieKey && !sep.includes("=") && /^[a-z]+$/.test(val)) {
        return m;
      }
      return `${key}${sep}[REDACTED]${trailingBs}`;
    })
    .replace(REDACT_ZH_DQ_RE, (m, key, sep, val) => (isZhQuotedSecretVM(val) ? `${key}${sep}"[REDACTED]"` : m))
    .replace(REDACT_ZH_SQ_RE, (m, key, sep, val) => (isZhQuotedSecretVM(val) ? `${key}${sep}'[REDACTED]'` : m))
    .replace(REDACT_ZH_CN_DQ_RE, (m, key, sep, val) => (isZhQuotedSecretVM(val) ? `${key}${sep}“[REDACTED]”` : m))
    .replace(REDACT_ZH_CN_CORNER_RE, (m, key, sep, val) => (isZhQuotedSecretVM(val) ? `${key}${sep}「[REDACTED]」` : m))
    .replace(REDACT_ZH_UNCLOSED_DQ_RE, (m, key, sep, val) => (isZhQuotedSecretVM(val) ? `${key}${sep}"[REDACTED]` : m))
    .replace(REDACT_ZH_UNCLOSED_SQ_RE, (m, key, sep, val) => (isZhQuotedSecretVM(val) ? `${key}${sep}'[REDACTED]` : m))
    .replace(REDACT_ZH_UNCLOSED_CN_DQ_RE, (m, key, sep, val) => (isZhQuotedSecretVM(val) ? `${key}${sep}“[REDACTED]` : m))
    .replace(REDACT_ZH_UNCLOSED_CN_CORNER_RE, (m, key, sep, val) => (isZhQuotedSecretVM(val) ? `${key}${sep}「[REDACTED]` : m))
    .replace(REDACT_ZH_BARE_RE, (m, key, sep, val) => (REDACT_HTTP_URL_RE.test(val) ? m : `${key}${sep}[REDACTED]`));

  // Layer 2：纯增量扩展（转义 Cookie 数组 → 英文转义引号 → 扩展引号/未闭合 → 扩展 Query → 扩展/转义换行 BARE → 中文转义引号）
  const step20 = redactEscapedCookieArraysVM(layer1);
  const step21 = redactEscapedQuotedKVVM(step20, REDACT_ESC_EN_KEY_RE, false);
  const step22 = redactExtQuotedKVVM(step21);
  const step23 = redactExtQueryKVVM(step22);
  const step24 = redactExtBareKVVM(step23);
  return redactEscapedQuotedKVVM(step24, REDACT_ESC_ZH_KEY_RE, true);
}

const TRANSFER_FIELDS = ["decisions", "files", "commands", "conclusions"];
const SUMMARY_PLACEHOLDERS = new Set(["(执行完成)", "(执行完成，无输出文本)"]);
const RECEIPT_TEXT_TRUNCATE_SUFFIX = "\n...(内容较长已节选)";
const JSON_OBJECT_KEY_START_RE = /^\{\s*"[^"\r\n]+"\s*:/;
const JSON_ARRAY_OBJECT_START_RE = /^\[\s*\{\s*"[^"\r\n]+"\s*:/;

function isPlainObjectVM(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

// 判定无 Schema 回执对象中的执行器元键（绝不把 notify / flow_action 纳入黑名单）。
function isExecutorMetaEntry(k, v, data, { hasDeclaredSchema = false } = {}) {
  if (hasDeclaredSchema) return false;
  if (RECEIPT_META_DATA_KEYS.has(k)) return true;
  if (data?.worker_key === "t3" && (k === "thread_link" || k === "thread_status")) return true;
  if (k === "worker_kind" && (v === "script" || v === "agent")) return true;
  return false;
}

// 对齐后端 receipt-schema.mjs 的 transfer 字段（decisions/files/commands/conclusions），并向后兼容旧字段。
export function hasMeaningfulTransfer(transfer) {
  if (!isPlainObjectVM(transfer)) return false;
  for (const field of TRANSFER_FIELDS) {
    const val = transfer[field];
    if (
      Array.isArray(val) &&
      val.some((item) => {
        if (item === undefined || item === null) return false;
        if (typeof item === "string") return item.trim().length > 0;
        return typeof item === "number" || typeof item === "boolean" || typeof item === "object";
      })
    ) {
      return true;
    }
  }
  if (String(transfer.summary || "").trim()) return true;
  if (Array.isArray(transfer.artifacts) && transfer.artifacts.length > 0) return true;
  if (Array.isArray(transfer.open_questions) && transfer.open_questions.length > 0) return true;
  if (isPlainObjectVM(transfer.data) && Object.keys(transfer.data).length > 0) return true;
  return false;
}

function stripMetaKeysFromObject(data, { hasDeclaredSchema = false } = {}) {
  const entries = [];
  let removed = 0;
  for (const [k, v] of Object.entries(data)) {
    if (isExecutorMetaEntry(k, v, data, { hasDeclaredSchema })) {
      removed += 1;
      continue;
    }
    entries.push([k, v]);
  }
  // 使用 Object.fromEntries 保留 "__proto__" 等普通自有业务键。
  return { out: Object.fromEntries(entries), removed };
}

function safeJsonStringify(value, space) {
  try {
    return JSON.stringify(value, null, space);
  } catch {
    return undefined;
  }
}

function jsonEqualBounded(a, b, depth, isRoot, state, maxDepth, maxNodes, { hasDeclaredSchema = false } = {}) {
  state.nodes += 1;
  if (state.nodes > maxNodes || depth > maxDepth) return false;
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  const aIsArr = Array.isArray(a);
  if (aIsArr !== Array.isArray(b)) return false;
  if (aIsArr) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!jsonEqualBounded(a[i], b[i], depth + 1, false, state, maxDepth, maxNodes, { hasDeclaredSchema })) return false;
    }
    return true;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!jsonEqualBounded(a[k], b[k], depth + 1, false, state, maxDepth, maxNodes, { hasDeclaredSchema })) return false;
  }
  for (const k of keysB) {
    if (Object.prototype.hasOwnProperty.call(a, k)) continue;
    // 仅在未声明 Schema 时忽略根层只存在于 data 一侧的执行器运行元键，避免吞掉同名业务字段。
    if (isRoot && !hasDeclaredSchema && isExecutorMetaEntry(k, b[k], b, { hasDeclaredSchema: false })) continue;
    return false;
  }
  return true;
}

// 判定回执正文是否为同源 receipt.data 的裸 JSON 回声（支持超长节选前缀与有界结构等价比较）。
export function isReceiptJsonEcho(text, data, { maxChars = 200000, hasDeclaredSchema = false } = {}) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed || (!trimmed.startsWith("{") && !trimmed.startsWith("["))) return false;
  if (data === null || typeof data !== "object") return false;

  let strippedData = data;
  let hasStripped = false;
  if (Array.isArray(data)) {
    if (data.length === 0) return false;
  } else if (hasDeclaredSchema) {
    if (Object.keys(data).length === 0) return false;
  } else {
    const res = stripMetaKeysFromObject(data, { hasDeclaredSchema: false });
    if (Object.keys(res.out).length === 0) return false;
    if (res.removed > 0) {
      strippedData = res.out;
      hasStripped = true;
    }
  }

  const candidates = [];
  for (const target of hasStripped ? [data, strippedData] : [data]) {
    const compact = safeJsonStringify(target);
    const pretty = safeJsonStringify(target, 2);
    if (compact !== undefined) candidates.push(compact);
    if (pretty !== undefined && pretty !== compact) candidates.push(pretty);
  }
  for (const c of candidates) {
    if (trimmed === c) return true;
  }

  if (trimmed.endsWith(RECEIPT_TEXT_TRUNCATE_SUFFIX)) {
    const prefix = trimmed.slice(0, -RECEIPT_TEXT_TRUNCATE_SUFFIX.length);
    if (prefix.length >= 64) {
      for (const c of candidates) {
        if (c.startsWith(prefix)) return true;
      }
    }
  }

  if (trimmed.length > maxChars) return false;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return false;
  }
  if (parsed === null || typeof parsed !== "object") return false;
  if (Array.isArray(parsed) !== Array.isArray(data)) return false;
  return jsonEqualBounded(parsed, data, 0, true, { nodes: 0 }, 16, 5000, { hasDeclaredSchema });
}

function pickNotifyTextPart(value) {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function isJsonLikeSummary(summary, data) {
  if (!summary.startsWith("{") && !summary.startsWith("[")) return false;
  try {
    const parsed = JSON.parse(summary);
    if (parsed !== null && typeof parsed === "object") return true;
  } catch {
    // 截断的半截 JSON 继续走前缀与键形态检查
  }
  if (data !== null && typeof data === "object") {
    const prefixLen = Math.min(summary.length, 48);
    if (prefixLen > 0) {
      const compact = safeJsonStringify(data);
      const pretty = safeJsonStringify(data, 2);
      if (compact && summary.slice(0, prefixLen) === compact.slice(0, prefixLen)) return true;
      if (pretty && summary.slice(0, prefixLen) === pretty.slice(0, prefixLen)) return true;
    }
  }
  if (JSON_OBJECT_KEY_START_RE.test(summary) || JSON_ARRAY_OBJECT_START_RE.test(summary)) return true;
  return false;
}

// 从回执中提取最可读的人话摘要：优先 notify（不按 urgency 过滤），其次过滤占位符与 JSON 形态后的 summary。
export function selectReadableSummary(receipt, { data } = {}) {
  const notify = receipt?.data?.notify;
  if (isPlainObjectVM(notify)) {
    const title = pickNotifyTextPart(notify.title);
    const body = pickNotifyTextPart(notify.body);
    if (title && body) {
      const text = body === title || body.startsWith(title) ? body : `${title}\n${body}`;
      return { text, source: "notify" };
    }
    if (title) return { text: title, source: "notify" };
    if (body) return { text: body, source: "notify" };
  }

  const summary = String(receipt?.summary ?? "").trim();
  if (summary && !SUMMARY_PLACEHOLDERS.has(summary)) {
    const effectiveData = data !== undefined ? data : receipt?.data;
    if (!isJsonLikeSummary(summary, effectiveData)) {
      return { text: summary, source: "summary" };
    }
  }

  return { text: "", source: "none" };
}

// 仅提取具有业务含义的回执字段：声明 Schema 时保真标量/null 与同名键；无 Schema 时剔除运行元键与 worker_kind。
export function extractStructuredReceiptVM(task) {
  const r = task?.receipt || {};
  const hasDeclaredSchema = Boolean(task?.params?.receipt_schema && typeof task.params.receipt_schema === "object");
  let hasData = false;
  let businessData;
  if (hasDeclaredSchema && r.data !== undefined) {
    if (hasMeaningfulReceiptData(r.data, { hasDeclaredSchema: true })) {
      hasData = true;
      businessData = r.data;
    }
  } else if (Array.isArray(r.data) && r.data.length > 0) {
    hasData = true;
    businessData = r.data;
  } else if (isPlainObjectVM(r.data)) {
    const entries = [];
    for (const [k, v] of Object.entries(r.data)) {
      if (isExecutorMetaEntry(k, v, r.data, { hasDeclaredSchema: false })) continue;
      if (v === undefined || v === null) continue;
      if (typeof v === "string" && !v.trim()) continue;
      if (Array.isArray(v) && v.length === 0) continue;
      if (isPlainObjectVM(v) && Object.keys(v).length === 0) continue;
      entries.push([k, v]);
    }
    if (entries.length > 0) {
      hasData = true;
      // 使用 Object.fromEntries 保留 "__proto__" 等普通自有业务键。
      businessData = Object.fromEntries(entries);
    }
  }

  const transfer = hasMeaningfulTransfer(r.transfer) ? r.transfer : null;
  if (!hasData && !transfer) return null;
  return {
    hasData,
    ...(hasData ? { data: businessData } : {}),
    ...(transfer ? { transfer } : {}),
  };
}

// 单任务统一阅读投影：供 Depth 1 / Depth 2 / 节点摘要与局部产出共享同一套判定，消灭回声搬家。
export function projectReceiptReading(task) {
  if (!task || FAILED_STATES.has(task.state)) {
    return { body: "", bodySource: "none", shortText: "", structuredResult: null, isJsonEcho: false };
  }
  const structuredResult = extractStructuredReceiptVM(task);
  const rawText = getTaskReceiptText(task);
  const hasDeclaredSchema = Boolean(task?.params?.receipt_schema && typeof task.params.receipt_schema === "object");
  const jsonEcho = Boolean(
    rawText &&
    structuredResult?.hasData &&
    isReceiptJsonEcho(rawText, task?.receipt?.data, { hasDeclaredSchema })
  );
  let body = "";
  let bodySource = "none";
  if (rawText && !jsonEcho) {
    body = rawText;
    bodySource = "text";
  } else {
    const picked = selectReadableSummary(task?.receipt, { data: task?.receipt?.data });
    body = picked.text;
    bodySource = picked.source;
  }
  const firstLine = body ? body.split(/\r?\n/).find((line) => line.trim()) || body : "";
  const shortText = firstLine.replace(/\s+/g, " ").trim();
  return { body, bodySource, shortText, structuredResult, isJsonEcho: jsonEcho };
}

// 明确旧错误码 → 通俗说明与建议。严格不猜测 #218 额度/限流/登录失效/恢复时间。
export function explainFailureVM(rawError, { state = "", agent = null, agentName = "", schemaValidation = null } = {}) {
  const en = isEn();
  const errStr = String(rawError || "").trim();
  const displayErrStr = errStr ? localizeHubSystemText(errStr) : "";
  const redactedRaw = displayErrStr ? redactSensitiveDisplayText(displayErrStr) : "";
  const schemaErrors = Array.isArray(schemaValidation?.errors)
    ? schemaValidation.errors.map((e) => redactSensitiveDisplayText(String(e || ""))).filter(Boolean)
    : [];
  const localizedAgentName = agentName ? localizeHubSystemText(agentName) : "";
  const prefixLabel = localizedAgentName ? (en ? `${localizedAgentName}: ` : `${localizedAgentName}：`) : "";

  if (state === "rejected") {
    return {
      code: "rejected",
      known: true,
      summary: `${prefixLabel}${tr("操作未获审批通过", "Action was not approved")}`,
      suggestion: tr(
        "如仍需执行，请核对操作影响后重新发起并完成审批。",
        "If you still want to run this, review its impact, re-dispatch, and approve."
      ),
      rawEvidence: redactedRaw,
    };
  }
  if (/^receipt_schema_violation_lease_expired\b/i.test(errStr)) {
    return {
      code: "receipt_schema_violation_lease_expired",
      known: true,
      summary: `${prefixLabel}${tr("返回结果格式不符合要求，且已超过等待时间", "Receipt format failed validation and lease expired")}`,
      suggestion: tr(
        "系统未自动重试（避免重复执行副作用）。可展开技术细节核对格式问题后再决定是否重新发起。",
        "Auto-retry was skipped to avoid duplicate side effects. Inspect technical details before re-running."
      ),
      rawEvidence: redactedRaw || schemaErrors.join("\n"),
    };
  }
  if (/^receipt_schema_violation\b/i.test(errStr) || (schemaValidation?.status === "failed" && !errStr)) {
    return {
      code: "receipt_schema_violation",
      known: true,
      summary: `${prefixLabel}${tr("返回结果格式不符合要求", "Receipt did not match required format")}`,
      suggestion: tr(
        "可展开技术细节查看缺失或不符合要求的字段，调整要求后重试。",
        "Inspect technical details for missing or invalid fields, adjust instructions, and retry."
      ),
      rawEvidence: redactedRaw || schemaErrors.join("\n"),
    };
  }
  if (/\breplay_guard_lease_expired\b|连接中断，任务可能已执行/i.test(errStr)) {
    return {
      code: "replay_guard_lease_expired",
      known: true,
      summary: `${prefixLabel}${tr(
        "连接中断，任务可能已执行。请先核对结果，再决定是否重试",
        "Connection interrupted; the task may have already executed. Check the result before deciding to retry."
      )}`,
      suggestion: tr(
        "系统已阻止自动重排（不保证外部操作仅执行一次）。请先核对目标系统或本地文件结果，确认后再决定是否明确人工重试（重试将创建新一轮任务）。",
        "Automatic replay was blocked (external exactly-once execution is not guaranteed). Verify the outcome in the target system or local files before explicitly retrying as a new task round."
      ),
      rawEvidence: redactedRaw,
    };
  }
  if (/\btask_lease_expired\b/i.test(errStr)) {
    return {
      code: "task_lease_expired",
      known: true,
      summary: `${prefixLabel}${tr("执行超时，长时间未收到结果回报", "Timed out waiting for a result")}`,
      suggestion: tr(
        "可先在助手与电脑页确认对应助手是否在线，再决定是否重试。",
        "Check whether the agent is online under Agents & Devices before retrying."
      ),
      rawEvidence: redactedRaw,
    };
  }
  if (/\b(?:coordinator_deadline_exceeded|deadline_exceeded)\b/i.test(errStr)) {
    return {
      code: "deadline_exceeded",
      known: true,
      summary: `${prefixLabel}${tr("已超过本次协作的总时限，已停止继续推进", "Collaboration reached its total time limit and stopped")}`,
      suggestion: tr(
        "可先查看已保留的阶段产出，如需继续请点击「继续推进」。",
        'Review preserved intermediate outputs, or click "Continue" to keep going.'
      ),
      rawEvidence: redactedRaw,
    };
  }
  if (/\bunanswered_question_timeout\b/i.test(errStr)) {
    return {
      code: "unanswered_question_timeout",
      known: true,
      summary: `${prefixLabel}${tr("等待补充回复超时，协作已结束", "Timed out waiting for your reply")}`,
      suggestion: tr(
        "如需继续处理，请点击「继续推进」并补充说明。",
        'Click "Continue" and provide additional context to resume.'
      ),
      rawEvidence: redactedRaw,
    };
  }
  if (/\b(?:coordinator_max_rounds_reached|max_rounds_reached_all_subtasks_terminal|max_rounds_exhausted_undelivered|max_rounds_exceeded)\b/i.test(errStr)) {
    return {
      code: "max_rounds_reached",
      known: true,
      summary: `${prefixLabel}${tr("已达到本次协作的轮次上限", "Reached the maximum number of collaboration rounds")}`,
      suggestion: tr(
        "如目标尚未完成，可点击「继续推进」追加轮次。",
        'If the goal is not yet finished, click "Continue" to grant additional rounds.'
      ),
      rawEvidence: redactedRaw,
    };
  }
  if (/\bcoordinator_max_subtasks_reached\b/i.test(errStr)) {
    return {
      code: "max_subtasks_reached",
      known: true,
      summary: `${prefixLabel}${tr("已达到本次协作的子任务数量上限", "Reached the maximum subtask limit")}`,
      suggestion: tr(
        "可先查看已保留的阶段产出，如需继续可点击「继续推进」追加额度。",
        'Review preserved outputs or click "Continue" to raise the subtask budget.'
      ),
      rawEvidence: redactedRaw,
    };
  }
  if (/\bno_completed_output_to_skip\b/i.test(errStr)) {
    return {
      code: "no_completed_output_to_skip",
      known: true,
      summary: `${prefixLabel}${tr("当前步骤尚无已完成产出，无法直接带结果跳过", "This step has no completed output to carry forward when skipping")}`,
      suggestion: tr(
        "建议先重试失败项，或核对风险后决定强制跳过或终止流程。",
        "Retry the failed step first, or force-skip / stop the workflow after reviewing the impact."
      ),
      rawEvidence: redactedRaw,
    };
  }
  if (/\b(?:worker_offline|device_offline)\b/i.test(errStr)) {
    return {
      code: "offline",
      known: true,
      summary: `${prefixLabel}${tr("执行助手或关联电脑当前离线", "Target agent or host device is offline")}`,
      suggestion: tr(
        "请等待对应电脑或助手恢复上线后再重试。",
        "Wait for the agent or computer to reconnect, then retry."
      ),
      rawEvidence: redactedRaw,
    };
  }
  if (/^快捷命令执行超时/.test(errStr)) {
    return {
      code: "script_timeout",
      known: true,
      summary: `${prefixLabel}${tr("快捷命令执行超时", "Shortcut execution timed out")}`,
      suggestion: tr(
        "可确认命令耗时是否超出限制，调整后重试。",
        "Check whether the command exceeded its timeout limit, adjust, and retry."
      ),
      rawEvidence: redactedRaw,
    };
  }
  if (/^本地未找到 Worker 配置/.test(errStr)) {
    return {
      code: "worker_config_missing",
      known: true,
      summary: `${prefixLabel}${tr("执行电脑上未找到对应的本地工具配置", "Local worker configuration was not found on the device")}`,
      suggestion: tr(
        "请在对应电脑检查工具配置并同步后重试。",
        "Check and re-sync the tool configuration on the target computer, then retry."
      ),
      rawEvidence: redactedRaw,
    };
  }
  if (/^审批超时/.test(errStr)) {
    return {
      code: "approval_timeout",
      known: true,
      summary: `${prefixLabel}${tr("等待审批超时，操作未执行", "Approval timed out; action was not executed")}`,
      suggestion: tr(
        "如仍需执行，请重新发起并在有效期内完成审批。",
        "Re-dispatch and approve within the expiration window if still needed."
      ),
      rawEvidence: redactedRaw,
    };
  }
  if (/^审批无效或未批准/.test(errStr)) {
    return {
      code: "approval_invalid",
      known: true,
      summary: `${prefixLabel}${tr("未通过机主审批校验，任务未执行", "Owner approval check failed; task was not executed")}`,
      suggestion: tr(
        "请重新发起任务并由机主本人审批放行。",
        "Re-dispatch the task and approve it directly as the owner."
      ),
      rawEvidence: redactedRaw,
    };
  }
  if (agent && agent.online === false) {
    return {
      code: "agent_offline",
      known: true,
      summary: en ? `${agentName || "Target agent"} is currently offline` : `${agentName || "对应助手"} 当前离线`,
      suggestion: tr(
        "可等待对方恢复上线后再重试，或在助手与电脑页查看连接状态。",
        "Wait for it to reconnect, or check connection status under Agents & Devices."
      ),
      rawEvidence: redactedRaw,
    };
  }
  // 未知错误码与空错误均诚实返回「未收到明确失败原因」，绝不猜测额度/限流/登录失效或恢复时间。
  return {
    code: "unknown",
    known: false,
    summary: `${prefixLabel}${tr("未收到明确失败原因", "No specific failure reason returned")}`,
    suggestion: redactedRaw
      ? tr(
          "可展开下方脱敏技术证据查看原始返回信息，再决定是否重试。",
          "Expand the redacted technical evidence below before deciding whether to retry."
        )
      : tr(
          "未附带错误详情，可展开技术细节检查记录后再决定是否重试。",
          "No error details were attached. Expand technical details before retrying."
        ),
    rawEvidence: redactedRaw || schemaErrors.join("\n"),
  };
}

export function isParallelOrDagWorkflow(wf) {
  if (!wf || typeof wf !== "object") return false;
  if (wf.is_dag === true || wf.mode === "parallel" || wf.mode === "dag") return true;
  const steps = Array.isArray(wf.steps) ? wf.steps : [];
  if (steps.some((st) => Array.isArray(st?.depends_on))) return true;
  const stepStates = Array.isArray(wf.step_states) ? wf.step_states : [];
  if (stepStates.filter((ss) => ss?.status === "running").length > 1) return true;
  if (stepStates.filter((ss) => ss?.status === "waiting_confirm").length > 1) return true;
  return false;
}

// 历史运行优先保留快照模板名，缺失时回退工作流标题或步骤名，再兜底通用名称。
export function getWorkflowDisplayName(run, { fallback = "" } = {}) {
  if (run && typeof run === "object") {
    const pbName = String(run.playbook_name || "").trim();
    if (pbName) return localizeHubSystemText(pbName);
    const title = String(run.title || "").trim();
    if (title) return localizeHubSystemText(title);
    const curIdx = Number(run.current_step_index ?? 0);
    const stepName = String(
      run.steps?.[curIdx]?.name ||
      run.step_states?.[curIdx]?.name ||
      run.steps?.[0]?.name ||
      run.step_states?.[0]?.name ||
      ""
    ).trim();
    if (stepName) return localizeHubSystemText(stepName);
  }
  return fallback || tr("协作流程", "Workflow");
}

export function getReliableWorkflowStepTotal(wf) {
  if (!wf || isParallelOrDagWorkflow(wf)) return null;
  if (Array.isArray(wf.steps) && wf.steps.length > 0) return wf.steps.length;
  // 列表摘要通常不带 steps/step_states：仅当明确声明非 DAG/串行时，total_steps 才是可靠分母；
  // 缺少结构证据时绝不把 DAG 流程伪造成「第 X/Y 步」。
  if (wf.is_dag === false || wf.mode === "serial") {
    const total = Number(wf.total_steps);
    if (Number.isInteger(total) && total > 0) return total;
  }
  return null;
}

function getWorkflowEffectiveStepDepsVM(run, stepIndex) {
  const steps = Array.isArray(run?.steps) ? run.steps : [];
  const idx = Math.trunc(Number(stepIndex));
  if (!Number.isInteger(idx) || idx < 0 || idx >= steps.length) return [];
  const isDag = steps.some((s) => Array.isArray(s?.depends_on));
  if (isDag) {
    return Array.isArray(steps[idx]?.depends_on) ? steps[idx].depends_on : [];
  }
  if (idx === 0) return [];
  const prevKey = steps[idx - 1]?.key;
  return prevKey ? [prevKey] : [];
}

function resolveWorkflowFinalStepIndicesVM(run, stepStates = run?.step_states) {
  const states = Array.isArray(stepStates) ? stepStates : [];
  const steps = Array.isArray(run?.steps) ? run.steps : [];
  const completedIndices = [];
  for (let i = 0; i < states.length; i += 1) {
    if (states[i]?.status === "completed") completedIndices.push(i);
  }
  if (!completedIndices.length) return [];
  // 线性流程天然串行，直接取最后一个已完成步骤（兼容缺少 step.key 的旧快照与中间跳过场景）。
  const isDag = steps.some((s) => Array.isArray(s?.depends_on));
  if (!isDag) {
    return [completedIndices[completedIndices.length - 1]];
  }
  const hasCompletedDependent = new Set();
  for (const i of completedIndices) {
    for (const depKey of getWorkflowEffectiveStepDepsVM(run, i)) {
      hasCompletedDependent.add(depKey);
    }
  }
  const sinkIndices = completedIndices.filter((i) => !hasCompletedDependent.has(steps[i]?.key));
  return sinkIndices.length ? sinkIndices : [completedIndices[completedIndices.length - 1]];
}

function resolveWorkflowFinalTaskIdsVM(run) {
  if (Array.isArray(run?.final_task_ids)) {
    const out = [];
    const seen = new Set();
    for (const rawId of run.final_task_ids) {
      if (typeof rawId !== "string") continue;
      const id = rawId.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  }
  const states = Array.isArray(run?.step_states) ? run.step_states : [];
  const sinkIndices = resolveWorkflowFinalStepIndicesVM(run, states);
  const out = [];
  const seen = new Set();
  for (const idx of sinkIndices) {
    for (const rawId of Array.isArray(states[idx]?.task_ids) ? states[idx].task_ids : []) {
      if (typeof rawId !== "string") continue;
      const id = rawId.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function escapeRegExpVM(str) {
  return String(str ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function formatDeliverablesLineVM(task) {
  const clean = (v, n) =>
    String(v ?? "")
      .replace(/[\r\n\t\x00-\x1f\x7f`]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, n);
  const fromRec = Array.isArray(task?.receipt?.deliverables) ? task.receipt.deliverables : [];
  const fromTask = Array.isArray(task?.deliverables) ? task.deliverables : [];
  if (!fromRec.length && !fromTask.length) return "";
  const byUrl = new Map();
  for (const d of [...fromRec, ...fromTask]) {
    if (!d || typeof d !== "object") continue;
    const url = String(d.url || d.uri || "").trim();
    if (!url) continue;
    byUrl.set(url, d);
    if (byUrl.size >= 20) break;
  }
  const list = [...byUrl.values()];
  return list.length ? `交付物：${list.map((d) => `${clean(d.title || d.type, 80)}(${clean(d.url, 300)})`).join("、")}` : "";
}

function matchRawTaskOutputBodyVM(candidate, task, reading) {
  const trimmed = String(candidate ?? "").trim();
  if (!trimmed || !task) return { ok: false };
  const delivLine = formatDeliverablesLineVM(task);
  let hasDeliv = false;
  let bodyPart = trimmed;
  if (delivLine && trimmed === delivLine) {
    return {
      ok: true,
      isEcho: Boolean(reading?.isJsonEcho),
      bodyPart: "",
      hasDeliv: true,
      delivLine,
    };
  }
  if (delivLine && trimmed.endsWith(`\n${delivLine}`)) {
    hasDeliv = true;
    bodyPart = trimmed.slice(0, -(delivLine.length + 1)).trim();
  }
  if (!bodyPart) return { ok: false };
  const rawText = String(task.receipt?.text || "").trim();
  const rawSummary = String(task.receipt?.summary || "").trim();
  const trunc16000 = rawText.length > 16000 ? `${rawText.slice(0, 16000)}\n...(内容较长已节选)` : "";
  const readingBody = String(reading?.body || "").trim();
  const readingTrunc16000 = readingBody.length > 16000 ? `${readingBody.slice(0, 16000)}\n...(内容较长已节选)` : "";
  const hasDeclaredSchema = Boolean(task.params?.receipt_schema && typeof task.params.receipt_schema === "object");
  if (reading?.isJsonEcho) {
    // 支持原始 JSON（含任意缩进的 16000 字截断）与后端 _formatFinalTaskOutput 已投影的人话段。
    if (
      isReceiptJsonEcho(bodyPart, task.receipt?.data, { hasDeclaredSchema }) ||
      (rawText && bodyPart === rawText) ||
      (trunc16000 && bodyPart === trunc16000)
    ) {
      return { ok: true, isEcho: true, isProjected: false, bodyPart, hasDeliv, delivLine };
    }
    const projectedPool = [readingBody, readingTrunc16000].filter(Boolean);
    if (projectedPool.includes(bodyPart)) {
      return { ok: true, isEcho: false, isProjected: true, bodyPart, hasDeliv, delivLine };
    }
    return { ok: false };
  }
  const exactPool = [rawText, rawSummary, trunc16000, readingBody, readingTrunc16000].filter(Boolean);
  if (exactPool.includes(bodyPart)) {
    return { ok: true, isEcho: false, isProjected: false, bodyPart, hasDeliv, delivLine };
  }
  return { ok: false };
}

function matchExactStepOutputVM(stepCandidate, stepTasks, stepState, { getReading }) {
  const validTasks = (Array.isArray(stepTasks) ? stepTasks : []).filter(
    (t) => t && t.state === "completed" && evaluateReceiptQualityVM(t) !== "empty"
  );
  if (!validTasks.length) return null;

  let skippedFooter = "";
  let remaining = String(stepCandidate ?? "").trim();
  const skippedList = Array.isArray(stepState?.skipped_failed) ? stepState.skipped_failed : [];
  if (skippedList.length > 0) {
    const footerRe = /\n\n(> 注：本步存在跳过未完成的节点（[\s\S]+?）。)$/;
    const fm = footerRe.exec(remaining);
    if (fm && skippedList.every((x) => !x?.agent_id || fm[1].includes(String(x.agent_id)))) {
      skippedFooter = fm[1];
      remaining = remaining.slice(0, fm.index).trim();
    }
  }

  if (validTasks.length === 1) {
    const t = validTasks[0];
    const r = getReading(t);
    const matched = matchRawTaskOutputBodyVM(remaining, t, r);
    if (!matched.ok) return null;
    const bodyText = matched.isEcho
      ? [r.body, matched.delivLine].filter(Boolean).join("\n")
      : [matched.bodyPart, matched.delivLine].filter(Boolean).join("\n");
    const text = [bodyText, skippedFooter].filter(Boolean).join("\n\n").trim();
    return {
      text,
      echoedCount: matched.isEcho ? 1 : 0,
      sourceTaskIds: [t.id],
      hasWrapper: Boolean(skippedFooter || matched.hasDeliv),
    };
  }

  // 多成员块：按真实任务顺序与 agent_id 锚点精确切分并逐段核验来源，绝不对非同源正文做正则剥离。
  const parseBlocks = (idx, pos) => {
    if (idx >= validTasks.length) return null;
    const t = validTasks[idx];
    const headerRe = new RegExp(
      `^### 来自「[^\\r\\n]+」\\(${escapeRegExpVM(t.to_agent_id)}\\) 的结果\\r?\\n`
    );
    const sliceFromPos = remaining.slice(pos);
    const hm = headerRe.exec(sliceFromPos);
    if (!hm) return null;
    const headerText = hm[0];
    const bodyStart = pos + headerText.length;
    const r = getReading(t);
    if (idx === validTasks.length - 1) {
      const bodyCand = remaining.slice(bodyStart);
      const matched = matchRawTaskOutputBodyVM(bodyCand, t, r);
      if (!matched.ok) return null;
      return [{ task: t, reading: r, headerText, matched }];
    }
    const nextTask = validTasks[idx + 1];
    const nextSepRe = new RegExp(
      `\\r?\\n\\r?\\n(?=### 来自「[^\\r\\n]+」\\(${escapeRegExpVM(nextTask.to_agent_id)}\\) 的结果\\r?\\n)`,
      "g"
    );
    nextSepRe.lastIndex = bodyStart;
    let sep;
    while ((sep = nextSepRe.exec(remaining)) !== null) {
      const bodyCand = remaining.slice(bodyStart, sep.index);
      const matched = matchRawTaskOutputBodyVM(bodyCand, t, r);
      if (!matched.ok) continue;
      const tail = parseBlocks(idx + 1, sep.index + sep[0].length);
      if (tail) return [{ task: t, reading: r, headerText, matched }, ...tail];
    }
    return null;
  };

  const parsed = parseBlocks(0, 0);
  if (!parsed) return null;
  let echoedCount = 0;
  const kept = [];
  for (const item of parsed) {
    if (item.matched.isEcho) echoedCount += 1;
    const bodyText = item.matched.isEcho
      ? [item.reading.body, item.matched.delivLine].filter(Boolean).join("\n")
      : [item.matched.bodyPart, item.matched.delivLine].filter(Boolean).join("\n");
    if (!bodyText && item.matched.isEcho) continue;
    kept.push(`${item.headerText}${bodyText || "(无正文)"}`);
  }
  const joined = kept.join("\n\n");
  const text = [joined, skippedFooter].filter(Boolean).join("\n\n").trim();
  return {
    text,
    echoedCount,
    sourceTaskIds: validTasks.map((t) => t.id),
    hasWrapper: true,
  };
}

// 严格同源重构历史 final_summary：仅当整段可精确证明源自末端任务（含 JSON 回声、### 来自/步骤标题、交付物与跳过注记）时重组人话；
// 任何一段无法证明同源均返回 null，确保独立手写/汇总 final_summary 100% 保持原样且不吞末步。
function tryReconstructHistoricalWorkflowSummary(wfSummary, sinkEntries, { getReading }) {
  const raw = String(wfSummary ?? "").trim();
  if (!raw || !Array.isArray(sinkEntries) || !sinkEntries.length) return null;
  const hasAnyEcho = sinkEntries.some((entry) => entry.tasks.some((t) => getReading(t).isJsonEcho));
  if (!hasAnyEcho) return null;

  if (sinkEntries.length === 1) {
    const entry = sinkEntries[0];
    const res = matchExactStepOutputVM(raw, entry.tasks, entry.stepState, { getReading });
    if (!res || res.echoedCount === 0) return null;
    const singleTask = res.sourceTaskIds.length === 1
      ? entry.tasks.find((t) => t.id === res.sourceTaskIds[0])
      : null;
    const singleBody = singleTask ? getReading(singleTask).body : "";
    const exactSingleSourceId = !res.hasWrapper && singleTask && res.text && res.text === singleBody
      ? singleTask.id
      : "";
    return { text: res.text, fullTextSourceTaskId: exactSingleSourceId };
  }

  const parseSteps = (idx, pos) => {
    if (idx >= sinkEntries.length) return null;
    const entry = sinkEntries[idx];
    const stepTitle = entry.stepState?.name || entry.stepName || `第 ${entry.index + 1} 步`;
    const header = `### ${stepTitle}\n`;
    if (!raw.startsWith(header, pos)) return null;
    const bodyStart = pos + header.length;
    if (idx === sinkEntries.length - 1) {
      const inner = raw.slice(bodyStart);
      const res = matchExactStepOutputVM(inner, entry.tasks, entry.stepState, { getReading });
      if (!res) return null;
      return [{ header, res }];
    }
    const nextEntry = sinkEntries[idx + 1];
    const nextTitle = nextEntry.stepState?.name || nextEntry.stepName || `第 ${nextEntry.index + 1} 步`;
    const nextSep = `\n\n### ${nextTitle}\n`;
    let searchFrom = bodyStart;
    while (searchFrom <= raw.length) {
      const sepIdx = raw.indexOf(nextSep, searchFrom);
      if (sepIdx < 0) break;
      const inner = raw.slice(bodyStart, sepIdx);
      const res = matchExactStepOutputVM(inner, entry.tasks, entry.stepState, { getReading });
      if (res) {
        const tail = parseSteps(idx + 1, sepIdx + 2);
        if (tail) return [{ header, res }, ...tail];
      }
      searchFrom = sepIdx + 1;
    }
    return null;
  };

  const parsedSteps = parseSteps(0, 0);
  if (!parsedSteps) return null;
  const totalEchoed = parsedSteps.reduce((sum, s) => sum + s.res.echoedCount, 0);
  if (totalEchoed === 0) return null;
  const kept = parsedSteps.filter((s) => Boolean(s.res.text)).map((s) => `${s.header}${s.res.text}`);
  return { text: kept.join("\n\n").trim(), fullTextSourceTaskId: "" };
}

function hasMeaningfulReceiptData(data, { hasDeclaredSchema = false } = {}) {
  if (hasDeclaredSchema && data !== undefined) {
    if (data === null || typeof data !== "object") return true;
    if (Array.isArray(data)) return data.length > 0;
    return Object.keys(data).length > 0;
  }
  if (Array.isArray(data)) return data.length > 0;
  if (!data || typeof data !== "object") return false;
  for (const [k, v] of Object.entries(data)) {
    if (isExecutorMetaEntry(k, v, data, { hasDeclaredSchema: false })) continue;
    if (v === undefined || v === null) continue;
    if (typeof v === "string" && !v.trim()) continue;
    if (Array.isArray(v) && v.length === 0) continue;
    if (typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0) continue;
    return true;
  }
  return false;
}

// 兼容旧数据或精简回执：若 receipt.text 为空，则回退取任务消息流中最新一条 receipt 消息正文。
function getTaskReceiptText(task) {
  const direct = String(task?.receipt?.text || "").trim();
  if (direct) return direct;
  const msgs = Array.isArray(task?.messages) ? task.messages : [];
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i];
    if (m?.kind === "receipt" && String(m.body || "").trim()) {
      return String(m.body).trim();
    }
  }
  return "";
}

export function evaluateReceiptQualityVM(task) {
  if (!task || task.state !== "completed") return null;
  if (task.receipt_quality) return task.receipt_quality;
  const r = task.receipt || {};
  const summary = String(r.summary || "").trim();
  const text = getTaskReceiptText(task);
  const hasAtts = Array.isArray(r.attachments) && r.attachments.length > 0;
  const hasDelivs =
    (Array.isArray(task.deliverables) && task.deliverables.length > 0) ||
    (Array.isArray(r.deliverables) && r.deliverables.length > 0);
  const hasDeclaredSchema = Boolean(task.params?.receipt_schema && typeof task.params.receipt_schema === "object");
  const hasData = hasMeaningfulReceiptData(r.data, { hasDeclaredSchema });
  const hasTransfer = hasMeaningfulTransfer(r.transfer);
  if (!summary && !text && !hasAtts && !hasDelivs && !hasData && !hasTransfer) return "empty";
  if (summary && !text && !hasAtts && !hasDelivs && !hasData && !hasTransfer) return "summary_only";
  return "verified";
}

// 剥离中台自动附加的负责人协作指引、不可信回执围栏与协议标记，让主视图只呈现人话需求或结论。
export function stripProtocolNoise(rawText, task = null) {
  let s = String(rawText || "");
  if (!s) return "";
  const coord = task?.params?.coordinator;
  if (coord && Number.isInteger(coord.guide_offset) && coord.guide_offset >= 0 && coord.guide_offset <= s.length) {
    s = s.slice(0, coord.guide_offset);
  }
  // 兜底去除系统注入的协议指引与围栏；对协议标签仅剥壳保留业务正文，避免误删用户内容
  // 注意：不可加 /m 标志，否则 $ 会在指引首行末尾提前截断匹配
  s = s
    .replace(/\n*---\s*\n+(?:##\s*)?【负责人(?:异步)?协作指引[\s\S]*?(?=\n---\n|$)/, "")
    .replace(/\n*(?:##\s*)?【负责人(?:异步)?协作指引[\s\S]*?(?=\n---\n|$)/, "")
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "")
    .replace(/&lt;system-reminder&gt;[\s\S]*?&lt;\/system-reminder&gt;/gi, "")
    .replace(/<\/?(?:coordinator-[a-z0-9_-]+|a2a-[a-z0-9_-]+|untrusted-[a-z0-9_-]+|external-check-data)(?:\s+[^>]*)?>/gi, "")
    .replace(/\[A2A_FLOW:\s*(?:CONTINUE|STOP)\]/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return s;
}

export function isCoordinatorTaskVM(task) {
  return Boolean(task?.params?.coordinator?.enabled);
}

export function isCoordinatorSubtaskVM(task) {
  return task?.source === "coordinator_subtask" || Boolean(task?.params?._coord_subtask?.root_task_id);
}

export function isZeroActionProactiveTurn(task, { directSubtaskCount = 0, sentInstructionCount = 0, finalTaskIds = null } = {}) {
  if (!isCoordinatorTaskVM(task)) return false;
  const c = task.params?.coordinator || {};
  if (c.wake_kind !== "proactive" && c.wake_reason !== "proactive") return false;
  if (c.wake_reason === "progress" || c.wake_reason === "mixed_progress") return false;
  if (task.state !== "completed") return false;
  if (directSubtaskCount > 0) return false;
  if (sentInstructionCount > 0) return false;
  if (finalTaskIds && finalTaskIds.has(task.id)) return false;
  return true;
}

export function splitAttachmentsByRole(attachments, fallbackRole = "user_input") {
  const userInput = [];
  const deliverables = [];
  const workerArtifacts = [];
  const internalHandoffs = [];
  for (const att of Array.isArray(attachments) ? attachments : []) {
    if (!att) continue;
    const role = typeof att === "object" && att.attachment_role ? String(att.attachment_role) : fallbackRole;
    if (role === "internal_handoff") internalHandoffs.push(att);
    else if (role === "deliverable") deliverables.push(att);
    else if (role === "worker_artifact") workerArtifacts.push(att);
    else userInput.push(att);
  }
  return { userInput, deliverables, workerArtifacts, internalHandoffs };
}

// 全站统一发起人/成员/设备/控制端展示映射（供 utils.js 与视图模型共用，避免两处文案分叉）。
export const SPECIAL_ACTOR_LABELS = Object.freeze({
  owner: "我",
  console: "控制台",
  hub: "中台",
  "hub:cron": "定时触发",
  "hub:event": "事件触发",
  "hub-stale-reaper": "系统超时检测",
  "hub-approval-timeout": "审批超时处理",
});

const SPECIAL_ACTOR_LABELS_EN = Object.freeze({
  owner: "Me",
  console: "Console",
  hub: "Hub",
  "hub:cron": "Scheduled",
  "hub:event": "Event Trigger",
  "hub-stale-reaper": "Timeout Monitor",
  "hub-approval-timeout": "Approval Timeout",
});

export function formatActorDisplayName(
  actorId,
  agentMap = null,
  controllerMap = null,
  { emptyLabel = null, maskUnknownController = false } = {}
) {
  const en = isEn();
  const fallbackEmpty = emptyLabel ?? (en ? "Me" : "我");
  const raw = String(actorId ?? "").trim();
  if (!raw) return fallbackEmpty;
  if (Object.prototype.hasOwnProperty.call(SPECIAL_ACTOR_LABELS, raw)) {
    return en ? SPECIAL_ACTOR_LABELS_EN[raw] : SPECIAL_ACTOR_LABELS[raw];
  }
  const ctl = controllerMap && typeof controllerMap.get === "function"
    ? controllerMap.get(raw)
    : controllerMap?.[raw];
  if (ctl) {
    const ctlName = String(ctl.name || "").trim();
    if (ctlName) return ctlName;
    return maskUnknownController ? tr("外部控制台", "External Controller") : raw;
  }
  if (maskUnknownController && raw.startsWith("ctl_")) return tr("外部控制台", "External Controller");
  const ag = agentMap && typeof agentMap.get === "function"
    ? agentMap.get(raw)
    : agentMap?.[raw];
  if (ag) {
    const name = String(ag.name || raw).trim();
    const dev = String(ag.device_name || ag.device_id || "").trim();
    if ((ag.kind === "device-worker" || dev) && dev && !name.startsWith(`${dev} · `)) {
      return `${dev} · ${name}`;
    }
    return name;
  }
  return raw;
}

function getActorDisplayName(actorId, agentMap, controllerMap = null) {
  return formatActorDisplayName(actorId, agentMap, controllerMap, {
    emptyLabel: tr("未知成员", "Unknown"),
    maskUnknownController: true,
  });
}

const BARE_PROGRESS_STAGE_RE = /^(?:running|working|submitted|queued|pending|ok|done|step)$/i;

function formatProgressCounts(counts) {
  if (!counts || typeof counts !== "object" || Array.isArray(counts)) return "";
  const en = isEn();
  const parts = [];
  const toolCalls = Number(counts.tool_calls);
  if (Number.isInteger(toolCalls) && toolCalls > 0) {
    parts.push(en ? `${toolCalls} tool${toolCalls === 1 ? "" : "s"}` : `工具 ${toolCalls} 次`);
  }
  const todoTotal = Number(counts.todo_total);
  if (Number.isInteger(todoTotal) && todoTotal > 0) {
    const todoDone = Math.max(0, Math.min(todoTotal, Number.isInteger(Number(counts.todo_completed)) ? Number(counts.todo_completed) : 0));
    parts.push(en ? `plan ${todoDone}/${todoTotal}` : `计划 ${todoDone}/${todoTotal}`);
  }
  const subStarted = Number(counts.subagents_started);
  const subDone = Number.isInteger(Number(counts.subagents_completed)) ? Math.max(0, Number(counts.subagents_completed)) : 0;
  const subFailed = Number.isInteger(Number(counts.subagents_failed)) ? Math.max(0, Number(counts.subagents_failed)) : 0;
  if (Number.isInteger(subStarted) && subStarted > 0) {
    if (subDone > 0 || subFailed > 0) {
      parts.push(en ? `subagents ${subDone + subFailed}/${subStarted}` : `子任务 ${subDone + subFailed}/${subStarted}`);
    } else {
      parts.push(en ? `${subStarted} subagent${subStarted === 1 ? "" : "s"} started` : `子任务启动 ${subStarted}`);
    }
  }
  return parts.join(" · ");
}

function formatTaskProgressText(progress) {
  if (!progress || typeof progress !== "object") return "";
  const parts = [];
  const rawStage = String(progress.stage || "").trim();
  const detailText = String(progress.detail || progress.message || "").trim();
  const rawPct = progress.pct ?? progress.percent;
  const hasPct = typeof rawPct === "number" && Number.isFinite(rawPct);
  if (rawStage && (detailText || hasPct || !BARE_PROGRESS_STAGE_RE.test(rawStage))) {
    parts.push(rawStage);
  }
  if (detailText) parts.push(detailText);
  if (hasPct) {
    const clamped = Math.max(0, Math.min(100, Math.round(rawPct)));
    parts.push(`${clamped}%`);
  }
  const countsText = formatProgressCounts(progress.counts);
  if (countsText) parts.push(countsText);
  return parts.join(" · ");
}

const FAILURE_LABELS_VM = {
  quota_exhausted: "额度阻塞",
  rate_limited: "暂时限流",
  auth_expired: "需重新登录",
  provider_error: "服务暂不可用",
  task_error: "执行失败",
  unknown: "执行失败",
};

const FAILURE_LABELS_VM_EN = {
  quota_exhausted: "Quota Blocked",
  rate_limited: "Rate-Limited",
  auth_expired: "Re-auth Required",
  provider_error: "Provider Unavailable",
  task_error: "Execution Failed",
  unknown: "Execution Failed",
};

function formatResetShortVM(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "";
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${min}`;
}

// 统一解析任务失败视图（优先 #223 结构化字段，缺失或 unknown 时回退 #222 explainFailureVM，绝不从原文猜测额度/恢复时间）。
export function resolveTaskFailureInfo(task, { agent = null, agentName = "", schemaValidation = null, includeAgentPrefix = false } = {}) {
  if (!task || typeof task !== "object") return null;
  const en = isEn();
  const f = task.failure && typeof task.failure === "object" ? task.failure : null;
  const meta = task.receipt?.meta && typeof task.receipt.meta === "object" ? task.receipt.meta : null;
  const rawClass = String(f?.error_class || meta?.error_class || "").trim().toLowerCase();
  if (!rawClass && !FAILED_STATES.has(task.state)) return null;
  const hasStructuredClass = rawClass in FAILURE_LABELS_VM && rawClass !== "unknown";
  const replayWarning = (f?.may_have_executed === true || meta?.may_have_executed === true)
    ? tr("任务可能已执行。请先核对结果，再决定是否重试。", "The task may have already run. Check the outcome before retrying.")
    : "";
  const withReplayWarning = (code, suggestion) => replayWarning && code !== "replay_guard_lease_expired"
    ? [replayWarning, suggestion].filter(Boolean).join(" ")
    : suggestion;
  const redactedRaw = task.error_message ? redactSensitiveDisplayText(String(task.error_message).trim()) : "";
  if (!hasStructuredClass) {
    const legacy = explainFailureVM(task.error_message, {
      state: task.state,
      agent,
      agentName: includeAgentPrefix ? agentName : "",
      schemaValidation,
    });
    const rawMetaErr = String(f?.error_text ?? meta?.error_text ?? "").trim();
    const redactedMetaErr = rawMetaErr ? redactSensitiveDisplayText(rawMetaErr) : "";
    const errorProvider = String(f?.error_provider || meta?.error_provider || "").trim();
    const label = task.state === "rejected" ? tr("审批被拒", "Approval Denied") : tr("执行失败", "Execution Failed");
    return {
      error_class: rawClass in FAILURE_LABELS_VM ? rawClass : "unknown",
      error_provider: errorProvider,
      reset_at: null,
      estimated: false,
      error_text: redactedMetaErr,
      rawEvidence: redactedMetaErr || legacy.rawEvidence,
      label,
      summary: legacy.summary,
      suggestion: withReplayWarning(legacy.code, legacy.suggestion),
      code: legacy.code,
      known: legacy.known,
      leader_hint: f?.leader_hint ? redactSensitiveDisplayText(String(f.leader_hint).trim()) : "",
      isCapacityBlocked: false,
      isAuthExpired: false,
      canDirectRetry: true,
    };
  }
  const errorClass = rawClass;
  const errorProvider = String(f?.error_provider || meta?.error_provider || "").trim();
  const isEstimated = Boolean(f?.estimated ?? meta?.estimated);
  const rawResetAt = f?.reset_at || meta?.reset_at || null;
  const resetAt = !isEstimated && errorClass !== "auth_expired" ? rawResetAt : null;
  const rawErrText = String(f?.error_text ?? meta?.error_text ?? "").trim();
  const errorText = rawErrText ? redactSensitiveDisplayText(rawErrText) : "";
  const label = en
    ? FAILURE_LABELS_VM_EN[errorClass] || "Execution Failed"
    : String(f?.label || FAILURE_LABELS_VM[errorClass] || "执行失败");
  const isCapacityBlocked = errorClass === "quota_exhausted" || errorClass === "rate_limited";
  const isAuthExpired = errorClass === "auth_expired";
  const canDirectRetry = !isCapacityBlocked && !isAuthExpired;
  const provPart = errorProvider ? (en ? ` (${errorProvider})` : `（${errorProvider}）`) : "";
  const resetPart = resetAt ? formatResetShortVM(resetAt) : "";
  let summary = "";
  let suggestion = "";
  let code = errorClass;
  let known = true;
  let rawEvidence = errorText || redactedRaw;

  if (errorClass === "quota_exhausted") {
    const candidate = !en && !isEstimated && f?.summary ? redactSensitiveDisplayText(String(f.summary).trim()) : "";
    // 无明确 reset_at 时绝不透传可能夹带估算恢复时间的摘要文案。
    const rawSummary = candidate && (Boolean(resetPart) || !candidate.includes("预计")) ? candidate : "";
    summary = rawSummary || (en
      ? `Quota blocked${provPart}${resetPart ? `, expected recovery ${resetPart}` : ", recovery time unknown"}`
      : `额度阻塞${provPart}${resetPart ? `，预计 ${resetPart} 恢复` : "，暂无法确认恢复时间"}`);
    suggestion = resetPart
      ? tr(
          "当前渠道额度暂不可用，请等待预计恢复时间后再试，或改派其他可用模型/助手。",
          "Provider quota is exhausted. Wait until the expected recovery time or switch to another model/agent."
        )
      : tr(
          "当前渠道额度暂不可用，未提供明确恢复时间；请等待额度重置，或改派其他可用模型/助手。",
          "Provider quota is exhausted with no recovery time given. Wait for reset or switch to another model/agent."
        );
  } else if (errorClass === "rate_limited") {
    const candidate = !en && !isEstimated && f?.summary ? redactSensitiveDisplayText(String(f.summary).trim()) : "";
    const rawSummary = candidate && (Boolean(resetPart) || !candidate.includes("预计")) ? candidate : "";
    summary = rawSummary || (en
      ? `Rate-limited${provPart}${resetPart ? `, expected recovery ${resetPart}` : ", recovery time unknown"}`
      : `暂时限流${provPart}${resetPart ? `，预计 ${resetPart} 恢复` : "，暂无法确认恢复时间"}`);
    suggestion = resetPart
      ? tr(
          "请求触发限流，请等待预计恢复时间后再试，或改派其他可用模型/助手。",
          "Requests are rate-limited. Wait until the expected recovery time or switch to another model/agent."
        )
      : tr(
          "请求触发限流，未提供明确恢复时间；请稍后再试，或改派其他可用模型/助手。",
          "Requests are rate-limited with no recovery time given. Try again later or switch model/agent."
        );
  } else if (errorClass === "auth_expired") {
    const rawSummary = !en && f?.summary ? redactSensitiveDisplayText(String(f.summary).trim()) : "";
    summary = rawSummary || (en
      ? `Authentication expired${provPart}; re-login required on host`
      : `登录已过期${provPart}，请在本机重新登录或授权`);
    suggestion = tr(
      "该渠道登录或授权已失效，直接重试无法恢复；请先在本机重新登录或授权，或改派其他可用渠道/助手。",
      "Credentials expired and direct retries will fail. Re-authenticate on the host machine or switch to another agent."
    );
  } else if (errorClass === "provider_error") {
    const rawSummary = !en && f?.summary ? redactSensitiveDisplayText(String(f.summary).trim()) : "";
    summary = rawSummary || (en
      ? `Upstream AI service temporarily unavailable${provPart}`
      : `上游 AI 服务暂时不可用${provPart}`);
    suggestion = tr("上游服务暂时异常，可稍后重试或改派其他助手。", "Upstream service is experiencing issues. Retry later or switch agents.");
  } else {
    const legacy = explainFailureVM(task.error_message, {
      state: task.state,
      agent,
      agentName: "",
      schemaValidation,
    });
    if (legacy.known) {
      code = legacy.code;
      summary = legacy.summary;
      suggestion = legacy.suggestion;
      rawEvidence = errorText || legacy.rawEvidence;
    } else if (!en && f?.summary && String(f.summary).trim()) {
      summary = redactSensitiveDisplayText(String(f.summary).trim());
      suggestion = rawEvidence
        ? "可展开下方脱敏技术证据查看原始返回信息，再决定是否重试。"
        : "可检查任务详情后再决定是否重试。";
    } else {
      known = false;
      code = legacy.code;
      summary = legacy.summary;
      suggestion = legacy.suggestion;
      rawEvidence = errorText || legacy.rawEvidence;
    }
  }

  const sep = en ? ": " : "：";
  const finalSummary = includeAgentPrefix && agentName && summary && !summary.startsWith(`${agentName}${sep}`)
    ? `${agentName}${sep}${summary}`
    : summary;
  return {
    error_class: errorClass,
    error_provider: errorProvider,
    reset_at: resetAt,
    estimated: isEstimated,
    error_text: errorText,
    rawEvidence,
    label,
    summary: finalSummary,
    suggestion: withReplayWarning(code, suggestion),
    code,
    known,
    leader_hint: f?.leader_hint ? redactSensitiveDisplayText(String(f.leader_hint).trim()) : "",
    isCapacityBlocked,
    isAuthExpired,
    canDirectRetry,
  };
}

function resolveWorkflowFailureInfoVM(workflowRun, tasks = [], { agentMap = null, controllerMap = null } = {}) {
  const wfName = workflowRun ? getWorkflowDisplayName(workflowRun, { fallback: "" }) : "";
  if (workflowRun?.failure && typeof workflowRun.failure === "object" && workflowRun.failure.error_class) {
    return resolveTaskFailureInfo(
      { state: "failed", failure: workflowRun.failure, error_message: workflowRun.error_message },
      { agentName: wfName }
    );
  }
  const curIdx = Number(workflowRun?.current_step_index ?? 0);
  const curTaskIds = Array.isArray(workflowRun?.step_states?.[curIdx]?.task_ids)
    ? new Set(workflowRun.step_states[curIdx].task_ids)
    : null;
  const candidateTasks = (Array.isArray(tasks) ? tasks : []).filter((t) => {
    if (!t || !FAILED_STATES.has(t.state)) return false;
    if (curTaskIds && curTaskIds.size > 0) return curTaskIds.has(t.id);
    return Boolean(workflowRun?.id && t.run_id === workflowRun.id);
  });
  if (candidateTasks.length > 0) {
    const infos = candidateTasks
      .map((t) => {
        const ag = agentMap instanceof Map ? agentMap.get(t.to_agent_id) : agentMap?.[t.to_agent_id];
        const agName = getActorDisplayName(t.to_agent_id, agentMap, controllerMap);
        return resolveTaskFailureInfo(t, { agent: ag, agentName: agName });
      })
      .filter(Boolean);
    if (infos.length === candidateTasks.length && infos.every((info) => info.canDirectRetry === false)) {
      return infos[0];
    }
  }
  return explainFailureVM(workflowRun?.error_message, { agentName: wfName });
}

function getAttentionFailCount(th) {
  if (th?.needs_attention_fail_count !== undefined && th?.needs_attention_fail_count !== null) {
    return Number(th.needs_attention_fail_count) || 0;
  }
  return Number(th?.unresolved_failed_count || 0);
}

// 左侧列表单条线程摘要投影：极简双行卡片（标题+时间 / 状态点+诚实一句进展+最多3个头像）。
export function buildThreadListItem(th, { agentMap = null, controllerMap = null } = {}) {
  const st = th?.states || {};
  const workingCount = Number(st.working || 0);
  const submittedCount = Number(st.submitted || 0);
  const activeTaskCount = workingCount + submittedCount;
  const pendingCount =
    Number(th?.pending_action_count || 0) +
    (th?.workflow?.status === "waiting_confirm" || th?.workflow?.status === "paused_error" ? 1 : 0);
  const attentionFailCount = getAttentionFailCount(th);
  const capacityBlockedCount = Number(th?.capacity_blocked_count || 0);
  const authBlockedCount = Number(th?.auth_blocked_count || 0);
  const wfStatus = th?.workflow?.status || "";
  const coordStatus = th?.coordinator?.status || "";
  const isCoordActive = ACTIVE_COORD_STATUSES.has(coordStatus);
  const isWfActive = RUNNING_WF_STATUSES.has(wfStatus);
  const isActive = activeTaskCount > 0 || isCoordActive || isWfActive;
  const isAbnormal =
    attentionFailCount > 0 ||
    coordStatus === "failed";
  const isStopped =
    !isActive &&
    !pendingCount &&
    !isAbnormal &&
    (coordStatus === "stopped" ||
      wfStatus === "canceled" ||
      (Number(st.canceled || 0) > 0 && Number(st.completed || 0) === 0));

  const en = isEn();
  let overallStatus = "completed";
  let statusDotTone = "green";
  let subtitle = tr("已完成", "Completed");

  if (pendingCount > 0) {
    overallStatus = "pending";
    statusDotTone = "amber";
    if (th?.workflow?.status === "waiting_confirm") {
      subtitle = tr("待你确认进入下一步", "Awaiting confirmation for next step");
    } else if (th?.workflow?.status === "paused_error") {
      subtitle = tr("流程受阻 · 待你处理", "Workflow blocked · Action needed");
    } else if ((st["auth-required"] || 0) > 0 && (st["input-required"] || 0) > 0) {
      subtitle = en ? `Approval & reply needed (${pendingCount})` : `待你审批与回复（${pendingCount} 项）`;
    } else if ((st["auth-required"] || 0) > 0) {
      const cnt = st["auth-required"] || 0;
      subtitle = en ? `Approval needed${cnt > 1 ? ` (${cnt})` : ""}` : `待你审批${cnt > 1 ? `（${cnt} 项）` : ""}`;
    } else {
      const cnt = st["input-required"] || 0;
      subtitle = en ? `Reply needed${cnt > 1 ? ` (${cnt})` : ""}` : `待你回复${cnt > 1 ? `（${cnt} 项）` : ""}`;
    }
  } else if (isActive) {
    overallStatus = "active";
    statusDotTone = "blue";
    if (th?.workflow && isWfActive) {
      const totalSteps = getReliableWorkflowStepTotal(th.workflow);
      const rawStepIdx = Number(th.workflow.current_step_index ?? 0);
      const stepName = localizeHubSystemText(String(th.workflow.current_step_name || "").trim());
      if (totalSteps !== null && Number.isFinite(rawStepIdx)) {
        const stepNum = Math.min(Math.max(Math.trunc(rawStepIdx) + 1, 1), totalSteps);
        subtitle = en
          ? `Step ${stepNum}/${totalSteps}${stepName ? ` · ${stepName}` : ""}`
          : `第 ${stepNum}/${totalSteps} 步${stepName ? ` · ${stepName}` : ""}`;
      } else {
        subtitle = stepName ? `${tr("进行中", "In progress")} · ${stepName}` : tr("进行中", "In progress");
      }
    } else if (th?.coordinator && isCoordActive) {
      if (workingCount > 0 && submittedCount > 0) {
        subtitle = en
          ? `Coordinating · ${workingCount} running, ${submittedCount} queued`
          : `协作中 · ${workingCount} 项执行中，${submittedCount} 项排队`;
      } else if (workingCount > 0) {
        subtitle = en ? `Coordinating · ${workingCount} running` : `协作中 · ${workingCount} 项执行中`;
      } else if (submittedCount > 0) {
        subtitle = en ? `Coordinating · ${submittedCount} queued` : `协作中 · ${submittedCount} 项排队等待开始`;
      } else {
        subtitle = tr("协作中 · 暂未收到阶段进展", "Coordinating · No stage updates yet");
      }
    } else if (workingCount > 0) {
      subtitle = workingCount > 1
        ? en ? `${workingCount} tasks running` : `${workingCount} 项正在处理`
        : tr("正在处理，暂未收到阶段进展", "Running · No stage updates yet");
    } else {
      subtitle = tr("排队等待开始", "Queued to start");
    }
  } else if (isAbnormal) {
    overallStatus = "abnormal";
    statusDotTone = "red";
    if (coordStatus === "failed") {
      subtitle = tr("协作未完成 · 需处理", "Incomplete · Needs review");
    } else if (authBlockedCount > 0 && authBlockedCount === attentionFailCount) {
      subtitle = en
        ? `Re-auth required${authBlockedCount > 1 ? ` (${authBlockedCount})` : ""}`
        : `需重新登录${authBlockedCount > 1 ? `（${authBlockedCount} 项）` : ""}`;
    } else {
      subtitle = en
        ? `Failed${attentionFailCount > 1 ? ` (${attentionFailCount})` : ""}`
        : `执行异常${attentionFailCount > 1 ? `（${attentionFailCount} 项）` : ""}`;
    }
  } else if (capacityBlockedCount > 0 && coordStatus !== "completed" && wfStatus !== "completed") {
    overallStatus = "capacity_blocked";
    statusDotTone = "amber";
    subtitle = en
      ? `Quota blocked${capacityBlockedCount > 1 ? ` (${capacityBlockedCount})` : ""}`
      : `额度阻塞${capacityBlockedCount > 1 ? `（${capacityBlockedCount} 项）` : ""}`;
  } else if (isStopped) {
    overallStatus = "stopped";
    statusDotTone = "gray";
    subtitle =
      coordStatus === "stopped"
        ? tr("已停止", "Stopped")
        : wfStatus === "canceled"
          ? tr("已终止", "Stopped")
          : tr("已取消", "Canceled");
  } else {
    overallStatus = "completed";
    statusDotTone = "green";
    if (th?.coordinator?.status === "completed") {
      const cnt = th.coordinator.total_subtasks || th.task_count || 1;
      subtitle = en ? `Completed · ${cnt} ${cnt === 1 ? "task" : "tasks"}` : `协作完成 · ${cnt} 项记录`;
    } else if (th?.workflow?.status === "completed") {
      subtitle = tr("流程已完成", "Workflow completed");
    } else {
      subtitle = tr("已完成", "Completed");
    }
  }

  const isEvent = Boolean(th?.is_event);
  const isCron = Boolean(th?.is_cron);
  const isScheduled = Boolean(th?.is_scheduled || isCron || isEvent);
  // 仅依据服务端可信调度元数据生成轻标识，绝不根据标题前缀猜测；
  // 已有显式 is_cron / is_event 字段时按真实归属展示，不把未知继承 schedule_id 强行归为「定时」。
  const hasExplicitKind = th?.is_cron !== undefined || th?.is_event !== undefined;
  const originBadges = [];
  if (isCron || (!hasExplicitKind && isScheduled && !isEvent)) originBadges.push(tr("定时", "Scheduled"));
  if (isEvent) originBadges.push(tr("事件", "Event"));
  const isRoutineScheduled = isScheduled && (overallStatus === "completed" || overallStatus === "stopped");
  const agents = [...new Set((Array.isArray(th?.agents) ? th.agents : []).filter(Boolean))];

  const hasNonTerminalWf = NON_TERMINAL_WF_STATUSES.has(wfStatus);
  const cancelKind = isCoordActive
    ? "coordinator"
    : hasNonTerminalWf
      ? "workflow"
      : activeTaskCount > 0 || pendingCount > 0
        ? "task"
        : "";
  const canCancel = Boolean(cancelKind);
  const cancelLabel =
    cancelKind === "coordinator"
      ? tr("停止", "Stop")
      : cancelKind === "workflow"
        ? tr("终止", "Stop")
        : cancelKind === "task"
          ? tr("取消", "Cancel")
          : "";
  const cancelTitle =
    cancelKind === "coordinator"
      ? tr("停止协作并取消在途任务", "Stop collaboration and cancel active tasks")
      : cancelKind === "workflow"
        ? tr("终止该协作流程", "Stop this workflow")
        : cancelKind === "task"
          ? (workingCount === 0 && submittedCount > 0 ? tr("取消排队中的任务", "Cancel queued task") : tr("取消任务", "Cancel task"))
          : "";
  const cancelPhase =
    cancelKind === "task" && workingCount === 0 && submittedCount > 0 && pendingCount === 0
      ? "queued"
      : "active";

  return {
    context_id: th.context_id,
    title: localizeHubSystemText(th.title || th.context_id),
    updated_at: Number(th.updated_at || 0),
    created_at: Number(th.created_at || 0),
    from_node: th.from_node || "",
    fromName: getActorDisplayName(th.from_node || "owner", agentMap, controllerMap),
    agents,
    visibleAgents: agents.slice(0, 3).map((id) => ({ id, name: getActorDisplayName(id, agentMap, controllerMap) })),
    extraAgentCount: Math.max(0, agents.length - 3),
    overallStatus,
    statusDotTone,
    subtitle,
    isScheduled,
    isCron,
    isEvent,
    originBadges,
    isRoutineScheduled,
    isActive,
    canCancel,
    cancelKind,
    cancelLabel,
    cancelTitle,
    cancelPhase,
    cancelWorkflowId: cancelKind === "workflow" ? String(th?.workflow?.id || "") : "",
    cancelCoordRootId: cancelKind === "coordinator" ? String(th?.coordinator?.root_task_id || "") : "",
    pendingCount,
    attentionFailCount,
    capacityBlockedCount,
    authBlockedCount,
    raw: th,
  };
}

// 构建左侧列表视图模型：4 个筛选 Tab（全部/进行中/待处理/异常）。
// 「全部」包含手动、定时、事件触发的正常完成、已停止和异常记录，不再折叠排除例行完成的自动化；
// 首页仍可通过 item.isRoutineScheduled 过滤例行完成记录。
export function buildThreadListModel(
  threads,
  {
    filter = "all",
    agentMap = null,
    controllerMap = null,
    attentionHasMore = false,
  } = {}
) {
  const allItems = (Array.isArray(threads) ? threads : []).map((th) => buildThreadListItem(th, { agentMap, controllerMap }));

  const counts = {
    all: allItems.length,
    active: allItems.filter((item) => item.overallStatus === "active").length,
    pending: allItems.filter((item) => item.overallStatus === "pending").length,
    abnormal: allItems.filter((item) => item.overallStatus === "abnormal").length,
  };

  let visibleItems = allItems;
  if (filter === "active") {
    visibleItems = allItems.filter((item) => item.overallStatus === "active");
  } else if (filter === "pending") {
    visibleItems = allItems.filter((item) => item.overallStatus === "pending");
  } else if (filter === "abnormal") {
    visibleItems = allItems.filter((item) => item.overallStatus === "abnormal");
  }

  return {
    filter,
    counts,
    attentionHasMore: Boolean(attentionHasMore),
    visibleItems,
  };
}

// 默认展示路径隐藏与 Markdown 安全预览工具（零 DOM 依赖，供预览/摘要/详情共用）。
const URL_STASH_RE = /(?:https?:\/\/|mailto:)[^\s<>"'`)\]]+/gi;
const WIN_ABS_PATH_RE = /(?<![A-Za-z0-9:/_.-])[A-Za-z]:\\[^\s,，。；;：:()（）"'「」【】]+/g;
const POSIX_KNOWN_ROOT_PATH_RE = /(?<![A-Za-z0-9:/_.-])\/(?:root|home|Users|private|var|tmp|opt|etc|usr|srv|mnt|Volumes|app|workspace|workspaces|repo|work)(?:\/[^\s,，。；;：:()（）"'「」【】]*)?/g;
const POSIX_MULTI_PATH_RE = /(?<![A-Za-z0-9:/_.-])\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+(?::\d+(?::\d+)?)?/g;
const REL_DOT_HOME_PATH_RE = /(?<![A-Za-z0-9:/_.-])(?:\.{1,2}|~)\/[A-Za-z0-9._/-]+(?::\d+(?::\d+)?)?/g;
const REPO_MULTI_PATH_RE = /(?<![A-Za-z0-9:/_.-])[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_./:-]+(?::\d+(?::\d+)?)?/g;
const REPO_FILE_PATH_RE = /(?<![A-Za-z0-9:/_.-])[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.(?:mjs|cjs|js|mts|ts|tsx|jsx|json|md|css|html|py|go|rs|sh|yaml|yml|toml|sql|txt|log|env)(?::\d+(?::\d+)?)?/gi;
const SUBAGENT_PATH_PREFIX_RE = /^(?:\/|~\/|\.{1,2}\/|[A-Za-z]:[\\/])/;
const SUBAGENT_KNOWN_DIR_PATH_RE = /(?:^|\/|\\)(?:root|home|Users|private|tmp|var|opt|etc|usr|src|tests|docs|bin|scripts|lib|app|workspace|workspaces)[\\/]/;
const SUBAGENT_FILE_EXT_PATH_RE = /[\\/].*\.(?:mjs|cjs|js|mts|ts|tsx|jsx|json|md|css|html|py|go|rs|sh|yaml|yml|toml|sql|txt|log|env)(?::\d+)*$/i;
const SUBAGENT_DEEP_SEG_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/[A-Za-z0-9._/-]+$/;
const HUB_FILE_URI_RE = /^(?:hub:\/\/files\/|(?:https?:\/\/[^/]+)?\/api\/v1\/files\/)([a-f0-9]{16,64})(?:[/?#]|$)/i;
const HUB_FILE_HEX_ID_RE = /^[a-f0-9]{16,64}$/i;

function getAttachmentDedupKey(att) {
  if (!att) return "";
  if (typeof att === "string") {
    const raw = att.trim();
    const m = HUB_FILE_URI_RE.exec(raw);
    return m ? `hub:${m[1].toLowerCase()}` : `str:${raw}`;
  }
  if (typeof att === "object") {
    for (const c of [att.uri, att.url, att.download_path]) {
      const m = HUB_FILE_URI_RE.exec(String(c || "").trim());
      if (m) return `hub:${m[1].toLowerCase()}`;
    }
    for (const rawId of [att.id, att.file_id]) {
      const s = String(rawId || "").trim();
      if (HUB_FILE_HEX_ID_RE.test(s)) return `hub:${s.toLowerCase()}`;
    }
    return String(att.id || att.file_id || att.uri || att.url || att.download_path || "");
  }
  return "";
}

export function isTechnicalPath(raw) {
  const s = String(raw ?? "").trim();
  if (!s || /^https?:\/\//i.test(s) || /^mailto:/i.test(s)) return false;
  if (SUBAGENT_PATH_PREFIX_RE.test(s)) return true;
  if (SUBAGENT_KNOWN_DIR_PATH_RE.test(s)) return true;
  if (SUBAGENT_FILE_EXT_PATH_RE.test(s)) return true;
  if (SUBAGENT_DEEP_SEG_RE.test(s)) return true;
  return false;
}

// 在默认展示层（顶部进度、节点摘要、运行/完成预览、异常提示）隐藏技术路径，保留可读文本与 http(s) URL。
export function hideTechnicalPaths(rawText) {
  const input = String(rawText ?? "");
  if (!input) return "";
  const stashedUrls = [];
  const stashUrl = (m) => {
    const idx = stashedUrls.length;
    stashedUrls.push(m);
    return `\u0000URL${idx}\u0000`;
  };
  let s = input.replace(URL_STASH_RE, stashUrl);
  const before = s;
  s = s
    .replace(WIN_ABS_PATH_RE, " ")
    .replace(POSIX_KNOWN_ROOT_PATH_RE, " ")
    .replace(POSIX_MULTI_PATH_RE, " ")
    .replace(REL_DOT_HOME_PATH_RE, " ")
    .replace(REPO_MULTI_PATH_RE, (m) => (/^(?:\d{2,4}\/\d{1,2}\/\d{1,2}|[A-Z]+(?:\/[A-Z]+){2,})$/.test(m) ? m : " "))
    .replace(REPO_FILE_PATH_RE, " ");
  if (s !== before) {
    s = s
      .replace(/[（(]\s*[)）]/g, "")
      .replace(/「\s*」/g, "")
      .replace(/\[\s*\]/g, "")
      .replace(/''|""/g, "")
      .replace(/\s+(?:和|与|及|and)\s*(?=[,，。；;、]|$)/gi, "")
      .replace(/[ \t]+([,，。；;、！？：:])/g, "$1")
      .replace(/([:：])\s*([,，。；;、]|$)/g, "$2")
      .replace(/([,，；;、])\s*(?:[,，；;、])+/g, "$1")
      .replace(/[ \t]{2,}/g, " ")
      .replace(/^[ \t,，；;、·:：]+/, "")
      .replace(/[ \t,，；;、:：]+$/, "")
      .trim();
  }
  return s.replace(/\u0000URL(\d+)\u0000/g, (_, idx) => stashedUrls[Number(idx)] ?? "");
}

function sanitizeSubagentDisplayName(rawSubject) {
  const s = String(rawSubject ?? "").trim();
  if (!s) return "";
  if (isTechnicalPath(s) && !/\s/.test(s)) return "";
  const cleaned = hideTechnicalPaths(s).trim();
  return cleaned && !isTechnicalPath(cleaned) ? cleaned : "";
}

// 折叠时只显示纯文本，避免截断 Markdown 后留下破损标签或不可见的可聚焦链接。
export function buildMarkdownPreview(text, { maxLines = 5, maxChars = 220 } = {}) {
  const clean = String(text || "").trim();
  if (clean.length <= maxChars && clean.split(/\r?\n/).length <= maxLines) {
    return { preview: clean, isLong: false };
  }
  const lines = clean.slice(0, 4096).split(/\r?\n/).filter(line => line.trim());
  const plain = stripMarkdown(lines.slice(0, maxLines).join("\n")) || clean.slice(0, maxChars);
  const chars = Array.from(plain);
  const preview = chars.slice(0, maxChars).join("").trimEnd();
  return { preview: preview + (lines.length > maxLines || chars.length > maxChars || clean.length > 4096 ? "…" : ""), isLong: true };
}

function isRedundantWithTitle(title, reqText) {
  const t = String(title || "").replace(/\s+/g, " ").trim();
  const r = String(reqText || "").replace(/\s+/g, " ").trim();
  if (!r) return true;
  if (!t) return false;
  if (t === r) return true;
  return r.length <= 100 && r.startsWith(t) && r.length - t.length <= 16;
}

function collectFailureItems(tasks, { agentMap = null, controllerMap = null, coordinator = null, workflowRun = null } = {}) {
  const items = [];
  const seenKey = new Set();
  const push = (item) => {
    const key = `${item.code}|${item.agentName}|${item.summary}|${item.rawEvidence}`;
    if (seenKey.has(key)) return;
    seenKey.add(key);
    items.push(item);
  };
  if (coordinator?.status === "failed" && coordinator?.error_message) {
    const agentName = getActorDisplayName(coordinator.agent_id, agentMap, controllerMap);
    const info = explainFailureVM(coordinator.error_message, { agentName });
    push({ taskId: coordinator.final_task_id || coordinator.root_task_id || "", agentName, state: "failed", ...info });
  }
  if (workflowRun?.status === "paused_error" && workflowRun?.error_message) {
    const info = resolveWorkflowFailureInfoVM(workflowRun, tasks, { agentMap, controllerMap });
    push({ taskId: "", agentName: getWorkflowDisplayName(workflowRun), state: "failed", ...info });
  }
  const failedTasks = tasks.filter((t) => FAILED_STATES.has(t.state));
  for (const t of failedTasks) {
    const ag = agentMap instanceof Map ? agentMap.get(t.to_agent_id) : agentMap?.[t.to_agent_id];
    const agName = getActorDisplayName(t.to_agent_id, agentMap, controllerMap);
    const schemaValidation = t.receipt_schema_validation || t.progress?.receipt_schema_validation || null;
    const info = resolveTaskFailureInfo(t, { agent: ag, agentName: agName, schemaValidation, includeAgentPrefix: true });
    push({ taskId: t.id, agentName: agName, state: t.state, ...info });
  }
  if (!items.length) {
    push({
      taskId: "",
      agentName: "",
      state: "failed",
      code: "unknown",
      known: false,
      summary: tr("未收到明确失败原因", "No specific failure reason returned"),
      suggestion: tr(
        "未附带错误详情，可展开技术细节检查记录后再决定是否重试。",
        "No error details were attached. Expand technical details before retrying."
      ),
      rawEvidence: "",
    });
  }
  return items;
}

function inferVerifiableFailureReason(tasks, opts = {}) {
  const items = collectFailureItems(tasks, opts);
  return items.slice(0, 3).map((it) => it.summary).join(isEn() ? "; " : "；");
}

function collectUniqueDeliverables(tasks) {
  const byKey = new Map();
  for (const t of tasks) {
    for (const d of Array.isArray(t?.deliverables) ? t.deliverables : []) {
      const k = String(d?.url || d?.uri || "");
      if (k && !byKey.has(k)) byKey.set(k, { kind: "link", ...d, task_id: t.id, agent_id: t.to_agent_id });
    }
    const { deliverables } = splitAttachmentsByRole(t?.receipt?.attachments, "deliverable");
    for (const att of deliverables) {
      const k = String(att?.id || att?.file_id || att?.uri || att?.url || att?.name || "");
      if (k && !byKey.has(k)) byKey.set(k, { kind: "attachment", ...att, task_id: t.id, agent_id: t.to_agent_id });
    }
  }
  return [...byKey.values()];
}

// 收集非 internal_handoff 的有效回执附件（含 worker_artifact），避免无正文单任务/终态任务丢失交付附件。
function collectResultAttachmentsWithSources(tasks, existingDeliverables = []) {
  const seen = new Set(
    existingDeliverables
      .filter((d) => d?.kind === "attachment")
      .map((d) => getAttachmentDedupKey(d))
      .filter(Boolean)
  );
  const attachments = [];
  const sourceRefs = [];
  for (const t of tasks) {
    const split = splitAttachmentsByRole(t?.receipt?.attachments, "worker_artifact");
    for (const att of [...split.deliverables, ...split.workerArtifacts, ...split.userInput]) {
      const k = getAttachmentDedupKey(att);
      if (k && seen.has(k)) continue;
      if (k) seen.add(k);
      attachments.push(att);
      if (t?.id && k) sourceRefs.push({ taskId: t.id, key: k });
    }
  }
  return { attachments, sourceRefs };
}

function collectResultAttachments(tasks, existingDeliverables = []) {
  return collectResultAttachmentsWithSources(tasks, existingDeliverables).attachments;
}

export function parseMixedTimestampMs(raw) {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === "string") {
    const s = raw.trim();
    if (!s) return null;
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      return Number.isFinite(n) && n > 0 ? n : null;
    }
    const parsed = Date.parse(s);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function buildNodeTimeline(task, taskActivities = []) {
  const items = [];
  let idx = 0;
  for (const act of Array.isArray(taskActivities) ? taskActivities : []) {
    const timeMs = parseMixedTimestampMs(act?.created_at);
    items.push({
      source: "activity",
      kind: act.kind || "progress",
      source_type: act.source_type || "",
      actor: act.actor_id || task.to_agent_id,
      body: act.body || "",
      evidence: Array.isArray(act.evidence) ? act.evidence : [],
      created_at: timeMs !== null ? timeMs : (act.created_at || ""),
      timeMs,
      seq: typeof act?.transcript_meta?.seq === "number" ? act.transcript_meta.seq : null,
      id: act.id,
      origIndex: idx++,
      raw: act,
    });
  }
  // 从 messages 中提取人机/上下游交互事件（排除纯 status 噪声与重复 dispatch/receipt）
  for (const m of Array.isArray(task?.messages) ? task.messages : []) {
    if (!m || !["question", "answer", "auth_request", "auth_decision", "steer", "instruction", "error", "retry", "cancel"].includes(m.kind)) {
      continue;
    }
    const timeMs = parseMixedTimestampMs(m.created_at);
    items.push({
      source: "message",
      kind: m.kind,
      source_type: "",
      actor: m.from_node || "",
      body: m.body || "",
      data: m.data || {},
      attachments: Array.isArray(m.attachments) ? m.attachments : [],
      created_at: timeMs !== null ? timeMs : (m.created_at || ""),
      timeMs,
      seq: null,
      id: m.id,
      origIndex: idx++,
      raw: m,
    });
  }
  items.sort((a, b) => {
    const aValid = a.timeMs !== null;
    const bValid = b.timeMs !== null;
    if (aValid && bValid && a.timeMs !== b.timeMs) return a.timeMs - b.timeMs;
    if (aValid !== bValid) return aValid ? -1 : 1;
    // 同时间稳定排序：若均为摘录按顺序 seq，否则按消息/活动来源、主键 id、原始索引。
    if (a.source_type === "runtime_transcript" && b.source_type === "runtime_transcript") {
      if (a.seq !== null && b.seq !== null && a.seq !== b.seq) return a.seq - b.seq;
    }
    if (a.source !== b.source) return a.source === "message" ? -1 : 1;
    const aId = Number(a.id);
    const bId = Number(b.id);
    if (Number.isFinite(aId) && Number.isFinite(bId) && aId !== bId) return aId - bId;
    return a.origIndex - b.origIndex;
  });
  return items;
}

// 统一识别执行过程条目类型，供预览摘要、时间线标签与里程碑样式共用（零猜测，仅基于结构化元数据与服务端固定前缀）。
export function classifyProcessActivity(item) {
  if (!item || typeof item !== "object") {
    return { category: "progress", milestoneKind: "", milestoneStatus: "", subject: "" };
  }
  const isTranscript = item.source_type === "runtime_transcript";
  const tMeta = isTranscript && item.transcript_meta && typeof item.transcript_meta === "object"
    ? item.transcript_meta
    : null;
  const body = String(item.body || "").trim();
  if (isTranscript && tMeta?.kind === "milestone") {
    if (body.startsWith("子任务启动")) {
      return {
        category: "milestone",
        milestoneKind: "subagent",
        milestoneStatus: "started",
        subject: body.replace(/^子任务启动[：:]?\s*/, "").trim(),
      };
    }
    if (body.startsWith("子任务完成")) {
      return {
        category: "milestone",
        milestoneKind: "subagent",
        milestoneStatus: "completed",
        subject: body.replace(/^子任务完成[：:]?\s*/, "").trim(),
      };
    }
    if (body.startsWith("子任务失败")) {
      return {
        category: "milestone",
        milestoneKind: "subagent",
        milestoneStatus: "failed",
        subject: body.replace(/^子任务失败[：:]?\s*/, "").trim(),
      };
    }
    if (body.startsWith("子任务中断")) {
      return {
        category: "milestone",
        milestoneKind: "subagent",
        milestoneStatus: "interrupted",
        subject: body.replace(/^子任务中断[：:]?\s*/, "").trim(),
      };
    }
    if (body.startsWith("计划进度")) {
      return {
        category: "milestone",
        milestoneKind: "todo",
        milestoneStatus: "progress",
        subject: body,
      };
    }
    return { category: "milestone", milestoneKind: "other", milestoneStatus: "info", subject: body };
  }
  if (isTranscript) {
    return { category: "excerpt", milestoneKind: "", milestoneStatus: "", subject: body };
  }
  const kind = String(item.kind || "progress");
  if (kind === "finding") return { category: "finding", milestoneKind: "", milestoneStatus: "", subject: body };
  if (kind === "system" || item.source_type === "system") return { category: "system", milestoneKind: "", milestoneStatus: "", subject: body };
  return { category: "progress", milestoneKind: "", milestoneStatus: "", subject: body };
}

const NORMAL_PROGRESS_LIMIT_ACTIVE = 3;
const NORMAL_PROGRESS_LIMIT_DONE = 6;
const NORMAL_PROGRESS_LIMIT_COMPACT = 2;
const PARTIAL_NOTICE_BODY_RE = /^部分过程记录因截断或数量上限未完整保存/;

// 只有成对的启停记录才能证明已完成，缺失结束记录并不能证明仍在运行。
function formatSubagentGroupSummary({ unambiguous, map, startedCount, completedCount }) {
  const en = isEn();
  if (unambiguous && map.size && completedCount === startedCount) {
    return {
      allDone: true,
      text: en ? `${completedCount} internal subtask${completedCount === 1 ? "" : "s"} completed` : `${completedCount} 个内部子任务已完成`,
    };
  }
  const parts = [];
  if (startedCount) parts.push(en ? `${startedCount} started` : `${startedCount} 次启动`);
  if (completedCount) parts.push(en ? `${completedCount} completed` : `${completedCount} 次完成`);
  return {
    allDone: false,
    text: en ? `Subagent events: ${parts.join(" · ")}` : `子任务动态：${parts.join(" · ")}`,
  };
}

// 统一纯展示分类模型（绝不修改原始 timeline）：
// - 默认隐藏技术路径（异常同样不露技术路径）；
// - 正常子任务启停合并为 1 行，无标题或同名重复绝不猜比例；
// - 计划进度只保留最新 1 条；
// - 失败中断、发现、审批追问、纠偏与消息事件绝不受普通条数裁切；
// - 普通进展运行态保留最近 3 条，完成态单节点保留最近 6 条，多节点紧凑态保留最近 2 条。
export function buildNodeProcessDisplayModel(timeline = [], { isActive = false, isCompact = false } = {}) {
  const list = Array.isArray(timeline) ? timeline : [];
  const subState = {
    unambiguous: true,
    map: new Map(), // rawKey -> { started, completed }
    startedCount: 0,
    completedCount: 0,
    hasFailedOrInterrupted: false,
    latestTimeMs: null,
    earliestOrder: Infinity,
  };
  let normalSubEventCount = 0;
  let todoCount = 0;
  let latestTodo = null;
  let excerptCount = 0;
  let hasCapturePartial = false;
  let orderCounter = 0;
  const criticalEvents = [];
  const allOrdinary = [];

  for (const ev of list) {
    if (!ev) continue;
    const ord = orderCounter++;
    const tsVal = ev.timeMs !== null && ev.timeMs !== undefined ? ev.timeMs : parseMixedTimestampMs(ev.created_at);
    if (ev.source === "message") {
      const kind = String(ev.kind || "msg");
      const rawBody = kind === "error" ? redactSensitiveDisplayText(ev.body || "") : String(ev.body || "");
      const localized = kind === "auth_request" || kind === "auth_decision"
        ? localizeHubSystemText(rawBody)
        : rawBody;
      // 机主的原始指令和审批对象需要准确保留。
      const safeText = localized.trim();
      const disp = {
        rowKind: "message",
        kind,
        isException: kind === "error" || kind === "cancel",
        text: kind === "error" ? hideTechnicalPaths(rawBody).trim() || tr("执行出现异常", "Execution error") : safeText,
        timeMs: tsVal,
        order: ord,
        raw: ev,
      };
      criticalEvents.push(disp);
      continue;
    }

    const rawAct = ev.raw && typeof ev.raw === "object" ? ev.raw : ev;
    if (rawAct?.transcript_meta?.partial === true) hasCapturePartial = true;
    const info = classifyProcessActivity(rawAct);
    const bodyRaw = String(rawAct?.body || "").trim();

    if (info.category === "milestone") {
      if (info.milestoneKind === "subagent") {
        if (info.milestoneStatus === "failed" || info.milestoneStatus === "interrupted") {
          subState.hasFailedOrInterrupted = true;
          const cleanName = sanitizeSubagentDisplayName(info.subject);
          const text = info.milestoneStatus === "failed"
            ? (cleanName
                ? (isEn() ? `Subagent failed: ${cleanName}` : `子任务失败：${cleanName}`)
                : tr("子任务执行失败", "Subagent failed"))
            : (cleanName
                ? (isEn() ? `Subagent interrupted: ${cleanName}` : `子任务中断：${cleanName}`)
                : tr("子任务执行中断", "Subagent interrupted"));
          const disp = {
            rowKind: info.milestoneStatus === "failed" ? "subagent_fail" : "subagent_interrupt",
            kind: info.milestoneStatus,
            isException: true,
            text,
            timeMs: tsVal,
            order: ord,
            raw: ev,
          };
          criticalEvents.push(disp);
          continue;
        }
        // 正常启动 / 完成
        normalSubEventCount += 1;
        if (tsVal !== null && (subState.latestTimeMs === null || tsVal >= subState.latestTimeMs)) {
          subState.latestTimeMs = tsVal;
        }
        if (ord < subState.earliestOrder) subState.earliestOrder = ord;
        const rawKey = String(info.subject || "").trim();
        if (info.milestoneStatus === "started") subState.startedCount += 1;
        else subState.completedCount += 1;
        if (!rawKey) {
          subState.unambiguous = false;
        } else {
          const prev = subState.map.get(rawKey) || { started: 0, completed: 0 };
          if (info.milestoneStatus === "started") prev.started += 1;
          else prev.completed += 1;
          if (prev.started > 1 || prev.completed > 1) subState.unambiguous = false;
          subState.map.set(rawKey, prev);
        }
        continue;
      }
      if (info.milestoneKind === "todo") {
        todoCount += 1;
        const localizedTodo = localizeHubSystemText(bodyRaw);
        const cleanTodo = hideTechnicalPaths(localizedTodo).trim() || tr("计划进度已更新", "Plan progress updated");
        latestTodo = {
          rowKind: "todo",
          kind: "todo",
          isException: false,
          text: cleanTodo,
          timeMs: tsVal,
          order: ord,
          raw: ev,
        };
        continue;
      }
    }

    if (rawAct?.source_type === "runtime_transcript" && rawAct?.transcript_meta?.partial === true && PARTIAL_NOTICE_BODY_RE.test(bodyRaw)) {
      // 采集不全提示已由统一状态提示渲染，不在预览列表里占普通条数位
      continue;
    }

    if (
      info.category === "system" &&
      (String(rawAct.dedupe_key || "").startsWith("sys:steer_result:") ||
        String(rawAct.dedupe_key || "").startsWith("sys:coord_progress_wake:"))
    ) {
      criticalEvents.push({ rowKind: "system", text: localizeHubSystemText(bodyRaw), timeMs: tsVal, order: ord, raw: ev });
      continue;
    }
    if (info.category === "finding") {
      excerptCount += 1;
      const cleanFinding = hideTechnicalPaths(bodyRaw).trim() || tr("发现新线索（已隐藏技术路径）", "Finding reported (technical path hidden)");
      const disp = {
        rowKind: "finding",
        kind: "finding",
        isException: false,
        text: cleanFinding,
        timeMs: tsVal,
        order: ord,
        raw: ev,
      };
      criticalEvents.push(disp);
      continue;
    }

    // 普通进展 / 摘录 / 系统事件
    if (info.category === "excerpt" || info.category === "progress") excerptCount += 1;
    const baseText = info.category === "system" || info.category === "milestone"
      ? localizeHubSystemText(bodyRaw)
      : bodyRaw;
    const cleanText = hideTechnicalPaths(baseText).trim();
    const disp = {
      rowKind: info.category === "excerpt" ? "excerpt" : (info.category === "system" ? "system" : "progress"),
      kind: info.category,
      isException: false,
      text: cleanText || tr("阶段进展（已隐藏技术路径）", "Progress update (technical path hidden)"),
      hasOnlyPath: !cleanText && Boolean(bodyRaw),
      timeMs: tsVal,
      order: ord,
      raw: ev,
    };
    allOrdinary.push(disp);
  }

  let subagentSummary = null;
  let subagentCount = 0;
  let completedSubagentCount = 0;
  if (normalSubEventCount > 0) {
    if (hasCapturePartial || subState.hasFailedOrInterrupted || [...subState.map.values()].some(v => !v.started)) subState.unambiguous = false;
    const formatted = formatSubagentGroupSummary(subState);
    subagentSummary = {
      rowKind: "subagent_group",
      unambiguous: subState.unambiguous,
      allDone: formatted.allDone,
      total: subState.unambiguous ? subState.map.size : 0,
      completed: subState.unambiguous ? [...subState.map.values()].filter((v) => v.completed > 0).length : 0,
      startedCount: subState.startedCount,
      completedCount: subState.completedCount,
      hasFailedOrInterrupted: subState.hasFailedOrInterrupted,
      text: formatted.text,
      timeMs: subState.latestTimeMs,
      order: subState.earliestOrder,
    };
    if (subState.unambiguous && subState.map.size > 0) {
      subagentCount = subState.map.size;
      completedSubagentCount = subagentSummary.completed;
    }
  }

  const ordinaryLimit = isCompact
    ? NORMAL_PROGRESS_LIMIT_COMPACT
    : (isActive ? NORMAL_PROGRESS_LIMIT_ACTIVE : NORMAL_PROGRESS_LIMIT_DONE);
  const ordinaryEvents = allOrdinary.slice(-ordinaryLimit);
  const hiddenOrdinaryCount = Math.max(0, allOrdinary.length - ordinaryEvents.length);

  // 重要/异常事件 + 裁剪后的普通事件按原始时间序合并，子任务汇总与最新计划置于顶部（每类最多 1 行）
  const bodyItems = [...criticalEvents, ...ordinaryEvents].sort((a, b) => a.order - b.order);
  const displayItems = [
    ...(subagentSummary ? [subagentSummary] : []),
    ...(latestTodo ? [latestTodo] : []),
    ...bodyItems,
  ];

  // 汇总文案（绝不包含技术路径，绝不猜测子任务总数或比例）
  const en = isEn();
  const summaryParts = [];
  if (subagentSummary) {
    summaryParts.push(subagentSummary.text);
  }
  if (todoCount > 0 && latestTodo) {
    summaryParts.push(en ? "1 plan status" : "最新计划进度");
  }
  if (excerptCount > 0) {
    summaryParts.push(en ? `${excerptCount} stage ${excerptCount === 1 ? "update" : "updates"}` : `${excerptCount} 条阶段进展`);
  }
  let summaryText = summaryParts.join(" · ");
  const actCount = list.filter((e) => e?.source === "activity").length;
  if (!summaryText && criticalEvents.length > 0) {
    summaryText = criticalEvents[criticalEvents.length - 1].text.slice(0, 80);
  } else if (!summaryText && actCount > 0) {
    summaryText = en ? `${actCount} process ${actCount === 1 ? "event" : "events"}` : `${actCount} 条执行动态`;
  } else if (!summaryText && list.length > 0) {
    summaryText = en ? `${list.length} ${list.length === 1 ? "event" : "events"}` : `${list.length} 条过程记录`;
  }

  // 顶部 liveProgress / 运行中节点摘要优先选取无路径的有效进展
  const latestCritical = [...criticalEvents].reverse().find((e) => e.isException || e.rowKind === "finding") || null;
  const latestUsefulOrdinary = [...allOrdinary].reverse().find((e) => !e.hasOnlyPath) || null;
  const pickLatest = latestCritical || latestUsefulOrdinary || latestTodo || subagentSummary || null;

  return {
    subagentSummary,
    latestTodo,
    criticalEvents,
    ordinaryEvents,
    hiddenOrdinaryCount,
    totalRawCount: list.length,
    activityCount: actCount,
    subagentCount,
    completedSubagentCount,
    todoCount,
    excerptCount,
    hasCapturePartial,
    displayItems,
    summaryText,
    latestMeaningfulKind: pickLatest?.rowKind || "",
    latestMeaningfulText: pickLatest ? pickLatest.text : "",
    latestMeaningfulAt: pickLatest ? pickLatest.timeMs : null,
  };
}

function buildProcessNode(task, { agentMap = null, controllerMap = null, activitiesByTask = null, followUps = [], triggerActivity = null, roleLabel = "", reading = null, now = Date.now() } = {}) {
  const rawTaskActs = activitiesByTask instanceof Map
    ? (activitiesByTask.get(task.id) || [])
    : (activitiesByTask?.[task.id] || []);
  let taskActs = Array.isArray(rawTaskActs) ? rawTaskActs : [];
  if (isCoordinatorTaskVM(task)) {
    const wakeEntries = Array.isArray(task.params?.coordinator?.progress_wake_entries)
      ? task.params.coordinator.progress_wake_entries
      : [];
    if (wakeEntries.length > 0) {
      const syntheticActs = [];
      for (const entry of wakeEntries) {
        if (!entry || typeof entry !== "object") continue;
        const subId = String(entry.task_id || "").trim();
        const expectedDedupeKey = `sys:coord_progress_wake:${task.id}:${subId}`;
        const existsInSelf = taskActs.some((a) => a && a.dedupe_key === expectedDedupeKey);
        const subActs = subId
          ? (activitiesByTask instanceof Map
              ? (activitiesByTask.get(subId) || [])
              : (activitiesByTask?.[subId] || []))
          : [];
        const existsInSub = Array.isArray(subActs) && subActs.some((a) => a && a.dedupe_key === expectedDedupeKey);
        if (existsInSelf || existsInSub) continue;
        const wakeCount = Math.max(1, Number(entry.wake_count ?? entry.nextCount ?? 1));
        const wakeMax = Math.max(wakeCount, Number(entry.max_wakes || 2));
        const rawPreview = String(entry.summary_preview || entry.summary_text || "").trim();
        const safePreview = redactSensitiveDisplayText(rawPreview)
          .replace(/[\r\n\t]+/g, " ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 240);
        syntheticActs.push({
          id: `synth_prog_wake_${task.id}_${subId || syntheticActs.length}`,
          task_id: task.id,
          actor_id: "hub",
          kind: "system",
          dedupe_key: expectedDedupeKey,
          body: `实质进展触发提前唤醒负责人（第 ${wakeCount}/${wakeMax} 次 · 轮次 ${task.id}）· 执行方自报摘要：${safePreview || "（无摘要）"}`,
          evidence: [
            { type: "ref", label: "wake_reason", ref: "progress" },
            { type: "ref", label: "wakeup_task_id", ref: task.id },
            ...(subId ? [{ type: "ref", label: "subtask_id", ref: subId }] : []),
          ],
          created_at: entry.at ?? task.created_at ?? null,
          synthetic: true,
        });
      }
      if (syntheticActs.length > 0) {
        taskActs = [...taskActs, ...syntheticActs];
      }
    }
  }
  const timeline = buildNodeTimeline(task, taskActs);
  const sortedActivityEvents = timeline.filter((ev) => ev.source === "activity");
  const isActive = task.state === "working" || task.state === "submitted";
  const isTerminal = TERMINAL_STATES.has(task.state);
  const processDisplay = buildNodeProcessDisplayModel(timeline, { isActive, isCompact: false });
  const processSummary = {
    totalCount: processDisplay.totalRawCount,
    activityCount: processDisplay.activityCount,
    subagentCount: processDisplay.subagentCount,
    completedSubagentCount: processDisplay.completedSubagentCount,
    todoCount: processDisplay.todoCount,
    excerptCount: processDisplay.excerptCount,
    hasCapturePartial: processDisplay.hasCapturePartial,
    summaryText: processDisplay.summaryText,
  };
  const quality = evaluateReceiptQualityVM(task);
  const cleanInput = stripProtocolNoise(task.input_text, task);
  const inputPreview = buildMarkdownPreview(cleanInput, { maxLines: 3, maxChars: 120 });
  const taskReading = reading || projectReceiptReading(task);
  const receiptText = getTaskReceiptText(task);
  const receiptSummary = String(task.receipt?.summary || "").trim();
  const receiptBody = taskReading.body;
  const receiptPreview = buildMarkdownPreview(receiptBody);
  const structuredResult = taskReading.structuredResult;
  const progressText = formatTaskProgressText(task.progress);
  const safeProgressText = hideTechnicalPaths(progressText);
  const agObj = agentMap instanceof Map ? agentMap.get(task.to_agent_id) : agentMap?.[task.to_agent_id];
  const agentName = getActorDisplayName(task.to_agent_id, agentMap, controllerMap);
  const schemaValidation = task.receipt_schema_validation || task.progress?.receipt_schema_validation || null;
  const failureInfo = FAILED_STATES.has(task.state)
    ? resolveTaskFailureInfo(task, { agent: agObj, agentName: "", schemaValidation })
    : null;

  const inputAttSplit = splitAttachmentsByRole(task.attachments, "user_input");
  const receiptAttSplit = splitAttachmentsByRole(task.receipt?.attachments, "worker_artifact");
  const businessAttachments = [
    ...inputAttSplit.userInput,
    ...receiptAttSplit.deliverables,
    ...receiptAttSplit.workerArtifacts,
  ];
  const receiptBusinessAttCount = receiptAttSplit.deliverables.length + receiptAttSplit.workerArtifacts.length;
  const internalHandoffs = [
    ...inputAttSplit.internalHandoffs,
    ...receiptAttSplit.internalHandoffs,
  ];

  const completedFallbackResult = () => {
    const en = isEn();
    if (taskReading.shortText) return taskReading.shortText;
    if (receiptBusinessAttCount > 0) {
      return en ? `Returned ${receiptBusinessAttCount} attachment(s) (no text)` : `已返回 ${receiptBusinessAttCount} 个附件（无正文）`;
    }
    if (Array.isArray(task.deliverables) && task.deliverables.length > 0) {
      return en ? `Returned ${task.deliverables.length} deliverable(s) (no text)` : `已返回 ${task.deliverables.length} 项交付物（无正文）`;
    }
    if (structuredResult) return tr("已返回数据（无正文）", "Returned data (no text)");
    if (quality === "empty") return tr("未收到有效交付内容（空回执）", "No substantive output returned (empty receipt)");
    return tr("已完成", "Completed");
  };

  const t3Pulse = task.progress?.t3_pulse && typeof task.progress.t3_pulse === "object" ? task.progress.t3_pulse : null;
  const workingShortText = processDisplay.latestMeaningfulText
    ? processDisplay.latestMeaningfulText.slice(0, 120)
    : (safeProgressText ||
        (t3Pulse?.summary
          ? hideTechnicalPaths(String(t3Pulse.summary)).slice(0, 120)
          : tr("正在处理，暂未收到阶段进展", "Running · No stage updates yet")));
  const shortResult =
    task.state === "completed"
      ? hideTechnicalPaths(completedFallbackResult()).slice(0, 120) || completedFallbackResult().slice(0, 120)
      : FAILED_STATES.has(task.state)
        ? hideTechnicalPaths(String(failureInfo?.summary || tr("未收到明确失败原因", "No specific failure reason returned"))).slice(0, 120)
        : task.state === "canceled"
          ? tr("已取消", "Canceled")
          : task.state === "auth-required"
            ? tr("等待机主审批", "Awaiting owner approval")
            : task.state === "input-required"
              ? tr("等待补充回复", "Awaiting reply")
              : task.state === "working"
                ? workingShortText
                : tr("排队等待开始", "Queued to start");

  const createdAtMs = Number(task.created_at || 0);
  const claimedAtMs = Number(task.claimed_at || 0);
  const completedAtMs = Number(task.completed_at || task.updated_at || task.created_at || 0);
  const durationMs =
    createdAtMs && (task.completed_at || isTerminal)
      ? Math.max(0, completedAtMs - createdAtMs)
      : null;

  // 排队等待与实际执行分开计算（仅在存在可靠 claimed_at 时拆分，不伪造）。
  let timingPhase = isTerminal ? "terminal" : (task.state === "working" ? "working" : (task.state === "submitted" ? "queued" : "pending"));
  let queueWaitMs = null;
  let execDurationMs = null;
  if (task.state === "submitted" && createdAtMs > 0) {
    queueWaitMs = Math.max(0, now - createdAtMs);
  } else if (task.state === "working") {
    if (claimedAtMs > 0) {
      if (createdAtMs > 0 && claimedAtMs >= createdAtMs) queueWaitMs = claimedAtMs - createdAtMs;
      execDurationMs = Math.max(0, now - claimedAtMs);
    } else if (createdAtMs > 0) {
      execDurationMs = Math.max(0, now - createdAtMs);
    }
  } else if (isTerminal && claimedAtMs > 0) {
    if (createdAtMs > 0 && claimedAtMs >= createdAtMs) queueWaitMs = claimedAtMs - createdAtMs;
    if (completedAtMs >= claimedAtMs) execDurationMs = completedAtMs - claimedAtMs;
  }

  const recentActivities = isActive
    ? sortedActivityEvents.slice(-4).map((ev) => ({
        ...(ev.raw && typeof ev.raw === "object" ? ev.raw : ev),
        created_at: ev.timeMs !== null ? ev.timeMs : (ev.created_at || ""),
      }))
    : [];
  const receiptMeta = task.receipt?.meta && typeof task.receipt.meta === "object" ? task.receipt.meta : null;
  const receiptData = task.receipt?.data && typeof task.receipt.data === "object" ? task.receipt.data : null;
  const t3ThreadLink = String(receiptMeta?.thread_link || receiptData?.thread_link || t3Pulse?.thread_link || "").trim();
  const t3ThreadId = String(t3Pulse?.thread_id || receiptMeta?.session_id || receiptData?.session_id || "").trim();
  const t3SourceDeviceId = String(t3Pulse?.source_device_id || "").trim();
  const t3ThreadStatus = String(receiptMeta?.thread_status || receiptData?.thread_status || t3Pulse?.thread_status || "").trim();
  const t3Info = (t3Pulse || t3ThreadLink || t3ThreadStatus)
    ? {
        thread_link: t3ThreadLink,
        thread_id: t3ThreadId,
        source_device_id: t3SourceDeviceId,
        thread_status: t3ThreadStatus,
      }
    : null;

  return {
    task,
    taskId: task.id,
    agentId: task.to_agent_id,
    agentName,
    roleLabel,
    state: task.state,
    isActive,
    isTerminal,
    canCancel: !isTerminal,
    isCoordinatorSubtask: isCoordinatorSubtaskVM(task),
    resolvedAt: task.resolved_at || null,
    failureInfo,
    receiptQuality: quality,
    actualModel: String(receiptMeta?.actual_model || receiptData?.actual_model || "").trim(),
    schemaValidation,
    structuredResult,
    progressText,
    title: localizeHubSystemText(task.title || cleanInput.slice(0, 60) || task.id),
    shortResult,
    durationMs,
    timingPhase,
    queueWaitMs,
    execDurationMs,
    recentActivities,
    allActivities: taskActs,
    timeline,
    processSummary,
    processDisplay,
    cleanInput,
    inputPreviewText: inputPreview.preview,
    isInputLong: inputPreview.isLong,
    receiptText,
    receiptSummary,
    receiptBody,
    receiptBodySource: taskReading.bodySource,
    isReceiptJsonEcho: taskReading.isJsonEcho,
    receiptPreviewText: receiptPreview.preview,
    isReceiptLong: receiptPreview.isLong,
    deliverables: Array.isArray(task.deliverables) ? task.deliverables : [],
    businessAttachments,
    internalHandoffs,
    triggerActivity,
    followUps,
    t3Info,
    runtimeInfo: {
      model: task.model || "",
      thinkingLevel: task.thinking_level || String(task.receipt?.data?.effective_thinking || "").trim(),
      workspace: task.workspace ? redactSensitiveDisplayText(task.workspace) : "",
      retryCount: Number(task.retry_count || 0),
      maxRetries: Number(task.max_retries || 0),
      createdAt: task.created_at,
      claimedAt: task.claimed_at || null,
      completedAt: task.completed_at,
      claimedBy: task.claimed_by || "",
    },
  };
}

// 构建右侧线程详情完整三层阅读深度视图模型。
export function buildThreadViewModel(detail, { agentMap = null, controllerMap = null, activitiesByTask = null, activities = null, now = Date.now() } = {}) {
  if (!activitiesByTask && Array.isArray(activities) && activities.length > 0) {
    const map = new Map();
    for (const act of activities) {
      const tid = String(act?.task_id || "").trim();
      if (!tid) continue;
      if (!map.has(tid)) map.set(tid, []);
      map.get(tid).push(act);
    }
    activitiesByTask = map;
  }
  const rawTasks = Array.isArray(detail?.tasks) ? detail.tasks : [];
  // 节点去重：保留同一 task.id 唯一实例（如重跑/分页合并产生重复条目时以最后一条为准）。
  const tasksMap = new Map();
  for (const t of rawTasks) {
    if (!t || !t.id) continue;
    tasksMap.set(t.id, t);
  }
  const tasks = [...tasksMap.values()];
  // 单任务阅读投影缓存：确保顶部成果区、节点详情、节点单行摘要与局部产出共享同一口径。
  const readingByTaskId = new Map();
  for (const t of tasks) {
    readingByTaskId.set(t.id, projectReceiptReading(t));
  }
  const getReading = (t) => {
    if (!t) return { body: "", bodySource: "none", shortText: "", structuredResult: null, isJsonEcho: false };
    if (readingByTaskId.has(t.id)) return readingByTaskId.get(t.id);
    const r = projectReceiptReading(t);
    if (t.id) readingByTaskId.set(t.id, r);
    return r;
  };
  const coordinators = Array.isArray(detail?.coordinators) && detail.coordinators.length
    ? detail.coordinators
    : (detail?.coordinator ? [detail.coordinator] : []);
  const latestCoordinator = coordinators.length ? coordinators[coordinators.length - 1] : null;
  const activeCoordinator = coordinators.find((c) => ACTIVE_COORD_STATUSES.has(c.status)) || null;
  const workflowRun = detail?.workflow_run || null;

  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const cancelableTasks = tasks.filter((t) => !TERMINAL_STATES.has(t.state));
  const hasActiveTasks = tasks.some((t) => t.state === "working" || t.state === "submitted");
  const hasPendingTasks = tasks.some((t) => t.state === "auth-required" || t.state === "input-required");
  const hasActiveWorkflow = Boolean(workflowRun && RUNNING_WF_STATUSES.has(workflowRun.status));
  const hasNonTerminalWorkflow = Boolean(workflowRun && NON_TERMINAL_WF_STATUSES.has(workflowRun.status));
  const hasActiveCoord = Boolean(activeCoordinator);
  const isActive = hasActiveTasks || hasActiveWorkflow || hasActiveCoord;
  const canDelete = !hasActiveTasks && !hasPendingTasks && !hasNonTerminalWorkflow && !hasActiveCoord;

  // 判定线程编排模式：coordinator / workflow / fanout / direct
  // 同一助手多轮直派（rootTasks >= 2 但只有 1 个目标成员）绝不能误标为多人并行。
  const rootTasks = tasks.filter((t) => !t.parent_task_id);
  const distinctRootAgents = new Set(
    rootTasks.map((t) => String(t.to_agent_id || "").trim()).filter(Boolean)
  );
  let threadMode = "direct";
  if (coordinators.length > 0) threadMode = "coordinator";
  else if (workflowRun) threadMode = "workflow";
  else if (distinctRootAgents.size >= 2) threadMode = "fanout";

  // 1. 原始需求（严格使用 detail.origin，确保长线程分页切片不会把中间任务当成首条需求）
  const originSrc = detail?.origin || tasks[0] || null;
  const originTaskObj = originSrc?.task_id ? (taskById.get(originSrc.task_id) || originSrc) : originSrc;
  const rawReqText = stripProtocolNoise(originSrc?.input_text || "", originTaskObj);
  const reqPreview = buildMarkdownPreview(rawReqText, { maxLines: 3, maxChars: 120 });
  const originAttSplit = splitAttachmentsByRole(originSrc?.attachments || [], "user_input");
  const requirement = {
    taskId: originSrc?.task_id || originSrc?.id || "",
    fromNode: originSrc?.from_node || detail?.from_node || "",
    fromName: getActorDisplayName(originSrc?.from_node || detail?.from_node || "owner", agentMap, controllerMap),
    createdAt: Number(originSrc?.created_at || tasks[0]?.created_at || 0),
    text: rawReqText,
    previewText: reqPreview.preview,
    isLong: reqPreview.isLong,
    redundantWithTitle: isRedundantWithTitle(detail?.title, rawReqText),
    attachments: originAttSplit.userInput,
  };

  // 2. 责任分级「待你处理」行动区（唯一交互源，保证每个 auth/input 任务在页面上仅渲染 1 个表单 DOM）
  const coordByRootId = new Map(coordinators.map((c) => [c.root_task_id, c]));
  const actionItems = [];
  const handledActionTaskIds = new Set();

  for (const t of tasks) {
    if (t.state === "auth-required") {
      handledActionTaskIds.add(t.id);
      actionItems.push({ kind: "auth", key: `auth:${t.id}`, taskId: t.id, task: t, severity: "action" });
    } else if (t.state === "input-required") {
      handledActionTaskIds.add(t.id);
      actionItems.push({ kind: "input", key: `input:${t.id}`, taskId: t.id, task: t, severity: "action" });
    }
  }
  if (workflowRun?.status === "waiting_confirm") {
    actionItems.push({ kind: "workflow_confirm", key: `wf_confirm:${workflowRun.id}`, runId: workflowRun.id, run: workflowRun, severity: "action" });
  } else if (workflowRun?.status === "paused_error") {
    // 流程暂停报错需机主决定重试/跳过/终止，归类为待你处理而非进行中
    const wfFailureInfo = resolveWorkflowFailureInfoVM(workflowRun, tasks, { agentMap, controllerMap });
    actionItems.push({ kind: "workflow_error", key: `wf_error:${workflowRun.id}`, runId: workflowRun.id, run: workflowRun, failureInfo: wfFailureInfo, severity: "action" });
  }

  for (const t of tasks) {
    if (handledActionTaskIds.has(t.id)) continue;
    const isUnresolvedFail = FAILED_STATES.has(t.state) && !t.resolved_at;
    const isEmptyCompleted = t.state === "completed" && evaluateReceiptQualityVM(t) === "empty";
    if (!isUnresolvedFail && !isEmptyCompleted) continue;

    // 关键责任分级：属于协作链子任务的失败，若所属协作链仍在运行或已成功收口，由负责人吸收，绝不置顶报错。
    if (isCoordinatorSubtaskVM(t)) {
      const rootId = t.params?._coord_subtask?.root_task_id;
      const chain = rootId ? coordByRootId.get(rootId) : latestCoordinator;
      if (chain && (ACTIVE_COORD_STATUSES.has(chain.status) || chain.status === "completed")) {
        continue;
      }
    }
    // 协作轮次自身的空回执若不是最终收口轮次，也不误报
    if (isCoordinatorTaskVM(t) && isEmptyCompleted) {
      const rootId = t.params?.coordinator?.root_task_id;
      const chain = rootId ? coordByRootId.get(rootId) : latestCoordinator;
      if (chain && chain.final_task_id !== t.id) continue;
    }
    if (workflowRun && workflowRun.status === "paused_error" && t.run_id === workflowRun.id) {
      // 已由 workflow_error 卡片统一承接
      continue;
    }
    const agObj = agentMap instanceof Map ? agentMap.get(t.to_agent_id) : agentMap?.[t.to_agent_id];
    const agName = getActorDisplayName(t.to_agent_id, agentMap, controllerMap);
    const schemaValidation = t.receipt_schema_validation || t.progress?.receipt_schema_validation || null;
    const failureInfo = isUnresolvedFail
      ? resolveTaskFailureInfo(t, { agent: agObj, agentName: agName, schemaValidation })
      : null;
    actionItems.push({
      kind: isUnresolvedFail ? "failed" : "empty_receipt",
      key: `${isUnresolvedFail ? "fail" : "empty"}:${t.id}`,
      taskId: t.id,
      task: t,
      severity: isUnresolvedFail ? (failureInfo?.isCapacityBlocked ? "warn" : "error") : "warn",
      ...(failureInfo ? { failureInfo } : {}),
    });
  }

  if (latestCoordinator?.status === "failed" && !actionItems.some((a) => a.kind === "failed" && a.taskId === latestCoordinator.final_task_id)) {
    const coordAgentName = getActorDisplayName(latestCoordinator.agent_id, agentMap, controllerMap);
    actionItems.push({
      kind: "coordinator_failed",
      key: `coord_failed:${latestCoordinator.root_task_id}`,
      coordinator: latestCoordinator,
      failureInfo: explainFailureVM(latestCoordinator.error_message, { agentName: coordAgentName }),
      severity: "error",
    });
  }

  // 若协作链已完成，但仍有未成功的子任务（失败/取消），给出温和中性局限提示而非红色报警
  const en = isEn();
  let partialLimitationNotice = "";
  if (latestCoordinator?.status === "completed") {
    const chainSubtasks = tasks.filter(
      (t) => isCoordinatorSubtaskVM(t) && t.params?._coord_subtask?.root_task_id === latestCoordinator.root_task_id
    );
    const failedSubtasks = chainSubtasks.filter((t) => FAILED_STATES.has(t.state) || t.state === "canceled");
    if (failedSubtasks.length > 0) {
      const names = [...new Set(failedSubtasks.map((t) => getActorDisplayName(t.to_agent_id, agentMap, controllerMap)))].join(en ? ", " : "、");
      partialLimitationNotice = en
        ? `Note: ${failedSubtasks.length} subtask(s) did not succeed (${names}); the leader summarized based on the completed results.`
        : `注：协作过程中有 ${failedSubtasks.length} 项子任务未成功完成（${names}），负责人已基于其余已完成结果完成汇总。`;
    }
  }

  // 3. 整体唯一状态
  let overallStatus = "completed";
  let overallStatusLabel = tr("已完成", "Completed");
  let overallStatusTone = "green";
  if (actionItems.some((a) => a.severity === "action")) {
    overallStatus = "pending";
    overallStatusLabel = tr("待你处理", "Action Needed");
    overallStatusTone = "amber";
  } else if (isActive) {
    overallStatus = "active";
    overallStatusLabel = tr("进行中", "In Progress");
    overallStatusTone = "blue";
  } else if (actionItems.some((a) => a.severity === "error")) {
    overallStatus = "incomplete";
    overallStatusLabel = tr("未完成", "Incomplete");
    overallStatusTone = "red";
  } else if (actionItems.some((a) => a.kind === "failed" && a.failureInfo?.isCapacityBlocked)) {
    const capItems = actionItems.filter((a) => a.kind === "failed" && a.failureInfo?.isCapacityBlocked);
    const allRateLimited = capItems.every((a) => a.failureInfo?.error_class === "rate_limited");
    overallStatus = "capacity_blocked";
    overallStatusLabel = allRateLimited ? tr("暂时限流", "Rate-Limited") : tr("额度阻塞", "Quota Blocked");
    overallStatusTone = "amber";
  } else if (latestCoordinator?.status === "stopped" || workflowRun?.status === "canceled" || (tasks.length > 0 && tasks.every((t) => t.state === "canceled"))) {
    overallStatus = "stopped";
    overallStatusLabel =
      latestCoordinator?.status === "stopped"
        ? tr("已停止", "Stopped")
        : workflowRun?.status === "canceled"
          ? tr("已终止", "Stopped")
          : tr("已取消", "Canceled");
    overallStatusTone = "gray";
  } else if (actionItems.some((a) => a.kind === "empty_receipt") && threadMode !== "fanout") {
    overallStatus = "needs_review";
    overallStatusLabel = tr("空回执 · 待核实", "Empty Receipt · Review");
    overallStatusTone = "amber";
  } else if (partialLimitationNotice) {
    overallStatus = "partial";
    overallStatusLabel = tr("部分完成", "Partially Completed");
    overallStatusTone = "teal";
  }

  const totalDurationMs =
    tasks.length > 0
      ? Math.max(
          0,
          (isActive ? now : Math.max(...tasks.map((t) => Number(t.completed_at || t.updated_at || t.created_at || 0)))) -
            Math.min(...tasks.map((t) => Number(t.created_at || now)))
        )
      : 0;

  const header = {
    contextId: detail?.context_id || "",
    title: localizeHubSystemText(detail?.title || detail?.context_id || ""),
    overallStatus,
    overallStatusLabel,
    overallStatusTone,
    fromName: requirement.fromName,
    createdAt: requirement.createdAt,
    updatedAt: Number(detail?.updated_at || 0),
    totalDurationMs,
    isActive,
    canDelete,
    cancelableTasks,
    canCancelTasks: cancelableTasks.length > 0,
    singleCancelableTask: cancelableTasks.length === 1 ? cancelableTasks[0] : null,
    activeCoordinator,
    latestCoordinator,
    workflowRun,
    threadMode,
  };

  // 4. 诚实实时进度条（仅活跃态）
  let liveProgress = null;
  if (isActive) {
    const activeTasks = tasks.filter((t) => t.state === "working" || t.state === "submitted");
    const workingTasks = activeTasks.filter((t) => t.state === "working");
    const offlineTasks = activeTasks.filter((t) => {
      const ag = agentMap instanceof Map ? agentMap.get(t.to_agent_id) : agentMap?.[t.to_agent_id];
      return ag && ag.online === false;
    });

    // 收集活跃任务的最新业务活动，经统一纯展示分类隐藏技术路径（异常/发现优先，绝不刷屏 /root/*）
    const activeActs = [];
    for (const t of workingTasks) {
      const list = activitiesByTask instanceof Map ? (activitiesByTask.get(t.id) || []) : (activitiesByTask?.[t.id] || []);
      const agName = getActorDisplayName(t.to_agent_id, agentMap, controllerMap);
      const dispModel = buildNodeProcessDisplayModel(buildNodeTimeline(t, list), { isActive: true, isCompact: false });
      if (dispModel.latestMeaningfulText) {
        activeActs.push({
          isFinding: dispModel.latestMeaningfulKind === "finding",
          isCritical: ["subagent_fail", "subagent_interrupt"].includes(dispModel.latestMeaningfulKind),
          displayText: dispModel.latestMeaningfulText,
          _timeMs: dispModel.latestMeaningfulAt ?? 0,
          task_id: t.id,
          agent_name: agName,
        });
      }
    }
    activeActs.sort((a, b) => {
      if (b._timeMs !== a._timeMs) return b._timeMs - a._timeMs;
      return 0;
    });
    const latestFinding = activeActs.find((a) => a.isFinding) || null;
    const latestCriticalAct = activeActs.find((a) => a.isCritical) || null;
    const latestAct = latestCriticalAct || latestFinding || activeActs[0] || null;
    const taskWithProgress = workingTasks.find((t) => formatTaskProgressText(t.progress));
    const taskProgressLine = taskWithProgress ? hideTechnicalPaths(formatTaskProgressText(taskWithProgress.progress)) : "";

    let signalType = "lease";
    let headline = "";
    let detailLine = "";
    const isWfSerial = threadMode === "workflow" && getReliableWorkflowStepTotal(workflowRun) !== null;
    const isWfParallel = threadMode === "workflow" && !isWfSerial;
    const wfStepTotal = isWfSerial ? getReliableWorkflowStepTotal(workflowRun) : null;
    const wfStepIndex = isWfSerial
      ? Math.min(Math.max(Math.trunc(Number(workflowRun?.current_step_index ?? 0)) + 1, 1), wfStepTotal)
      : null;
    const wfStepName = threadMode === "workflow"
      ? localizeHubSystemText(String(workflowRun?.steps?.[Math.max(0, Number(workflowRun?.current_step_index ?? 0))]?.name || "").trim())
      : "";

    const progressMode = isWfSerial
      ? "workflow_serial"
      : isWfParallel
        ? "workflow_parallel"
        : threadMode === "coordinator"
          ? "coordinator"
          : threadMode === "fanout"
            ? "fanout"
            : "direct";

    // 排队等待与实际执行耗时分开计算（仅在存在可靠 claimed_at 时拆分）
    let queueWaitMs = null;
    let execDurationMs = null;
    if (workingTasks.length > 0) {
      const firstWorking = workingTasks[0];
      const cAt = Number(firstWorking.created_at || 0);
      const clAt = Number(firstWorking.claimed_at || 0);
      if (clAt > 0) {
        if (cAt > 0 && clAt >= cAt) queueWaitMs = clAt - cAt;
        execDurationMs = Math.max(0, now - clAt);
      } else if (cAt > 0) {
        execDurationMs = Math.max(0, now - cAt);
      }
    } else if (activeTasks.length > 0) {
      const oldestQueued = Math.min(...activeTasks.map((t) => Number(t.created_at || now)));
      queueWaitMs = Math.max(0, now - oldestQueued);
    }

    // 实际进行中项与已完成项（动态/并行绝不绘制未知分母或未来步骤）
    const currentItems = activeTasks.map((t) => ({
      taskId: t.id,
      agentName: getActorDisplayName(t.to_agent_id, agentMap, controllerMap),
      label: hideTechnicalPaths(String(t.title || "").trim()) || getActorDisplayName(t.to_agent_id, agentMap, controllerMap),
      state: t.state,
    }));
    const completedProgressTasks = threadMode === "coordinator"
      ? tasks.filter((t) => isCoordinatorSubtaskVM(t) && t.state === "completed")
      : threadMode === "workflow"
        ? []
        : tasks.filter((t) => t.state === "completed");
    const completedItems =
      threadMode === "workflow"
        ? (Array.isArray(workflowRun?.steps) ? workflowRun.steps : [])
            .map((step, idx) => ({
              taskId: "",
              agentName: "",
              label: hideTechnicalPaths(String(step?.name || (en ? `Step ${idx + 1}` : `步骤 ${idx + 1}`)).trim()),
              status: workflowRun?.step_states?.[idx]?.status || "pending",
            }))
            .filter((it) => it.status === "completed")
        : completedProgressTasks.map((t) => ({
            taskId: t.id,
            agentName: getActorDisplayName(t.to_agent_id, agentMap, controllerMap),
            label: hideTechnicalPaths(String(t.title || "").trim()) || getActorDisplayName(t.to_agent_id, agentMap, controllerMap),
          }));

    const leaderName = activeCoordinator
      ? getActorDisplayName(activeCoordinator.agent_id, agentMap, controllerMap)
      : "";
    const joinSep = en ? ", " : "、";

    if (offlineTasks.length > 0 && offlineTasks.length === activeTasks.length) {
      signalType = "offline";
      const names = [...new Set(offlineTasks.map((t) => getActorDisplayName(t.to_agent_id, agentMap, controllerMap)))].join(joinSep);
      headline = en ? `${names} currently offline; waiting to reconnect` : `${names} 当前离线，等待恢复上线后继续`;
    } else if (latestAct) {
      signalType = "activity";
      const actTag = latestAct.isFinding ? tr("发现新线索", "reported a finding") : tr("最新进展", "progress update");
      headline = isWfSerial
        ? en
          ? `Step ${wfStepIndex}/${wfStepTotal}${wfStepName ? ` · ${wfStepName}` : ""} · ${latestAct.agent_name} ${actTag}`
          : `第 ${wfStepIndex}/${wfStepTotal} 步${wfStepName ? ` · ${wfStepName}` : ""} · ${latestAct.agent_name} ${actTag}`
        : `${latestAct.agent_name} ${actTag}`;
      detailLine = String(latestAct.displayText || "").slice(0, 160);
    } else if (taskProgressLine) {
      signalType = "activity";
      headline = isWfSerial
        ? en
          ? `Step ${wfStepIndex}/${wfStepTotal}${wfStepName ? ` · ${wfStepName}` : ""}`
          : `第 ${wfStepIndex}/${wfStepTotal} 步${wfStepName ? ` · ${wfStepName}` : ""}`
        : `${getActorDisplayName(taskWithProgress.to_agent_id, agentMap, controllerMap)} ${tr("执行进展", "progress")}`;
      detailLine = taskProgressLine;
    } else if (isWfSerial) {
      signalType = workingTasks.length > 0 ? "lease" : "waiting";
      headline = en
        ? `Step ${wfStepIndex}/${wfStepTotal}${wfStepName ? ` · ${wfStepName}` : ""}`
        : `第 ${wfStepIndex}/${wfStepTotal} 步${wfStepName ? ` · ${wfStepName}` : ""}`;
      detailLine = workingTasks.length > 0
        ? tr("正在处理，暂未收到阶段进展", "Running · No stage updates yet")
        : tr("排队等待开始", "Queued to start");
    } else if (activeCoordinator?.status === "waiting_subtasks") {
      signalType = workingTasks.length > 0 ? "lease" : "waiting";
      const workerNames = [...new Set(workingTasks.map((t) => getActorDisplayName(t.to_agent_id, agentMap, controllerMap)))];
      const queuedNames = [...new Set(activeTasks.filter((t) => t.state === "submitted").map((t) => getActorDisplayName(t.to_agent_id, agentMap, controllerMap)))];
      headline = workerNames.length
        ? en
          ? `${leaderName} coordinating · waiting on ${workerNames.join(joinSep)}`
          : `${leaderName} 正在协调 · 等待 ${workerNames.join(joinSep)} 回报`
        : queuedNames.length
          ? en
            ? `${leaderName} coordinating · ${queuedNames.join(joinSep)} queued`
            : `${leaderName} 正在协调 · ${queuedNames.join(joinSep)} 排队等待开始`
          : en
            ? `${leaderName} coordinating · waiting on workers`
            : `${leaderName} 正在协调 · 等待成员回报`;
      detailLine = workingTasks.length > 0
        ? tr("正在处理，暂未收到阶段进展", "Running · No stage updates yet")
        : tr("排队等待开始", "Queued to start");
    } else if (workingTasks.length > 0) {
      signalType = "lease";
      const names = [...new Set(workingTasks.map((t) => getActorDisplayName(t.to_agent_id, agentMap, controllerMap)))].join(joinSep);
      headline = en ? `${names} running · no stage updates yet` : `${names} 正在处理，暂未收到阶段进展`;
      detailLine = tr("仅收到在线存活信号，暂不推测具体动作", "Only live heartbeat received; exact step not reported yet");
    } else {
      signalType = "waiting";
      const names = [...new Set(activeTasks.map((t) => getActorDisplayName(t.to_agent_id, agentMap, controllerMap)))].join(joinSep);
      headline = names
        ? en ? `Dispatched to ${names}, queued to start` : `已派发给 ${names}，排队等待开始`
        : tr("排队等待开始", "Queued to start");
    }

    const pendingNotes = Array.isArray(activeCoordinator?.pending_owner_notes)
      ? activeCoordinator.pending_owner_notes
      : (Array.isArray(activeCoordinator?.pending_notes) ? activeCoordinator.pending_notes : []);
    const isFinalRound = Boolean(
      activeCoordinator &&
        Number(activeCoordinator.max_rounds || 0) > 0 &&
        Number(activeCoordinator.business_round ?? activeCoordinator.current_round ?? 0) >= Number(activeCoordinator.max_rounds || 0)
    );

    liveProgress = {
      signalType,
      headline,
      detailLine,
      latestActivityAt: latestAct ? (latestAct._timeMs || 0) : 0,
      workingCount: workingTasks.length,
      queuedCount: activeTasks.length - workingTasks.length,
      canSteerCoordinator: Boolean(activeCoordinator),
      isFinalRound,
      pendingNotes,
      activeCoordinatorRootId: activeCoordinator?.root_task_id || "",
      progressMeta: {
        mode: progressMode,
        stepIndex: wfStepIndex,
        stepTotal: wfStepTotal,
        stepName: wfStepName,
        leaderName,
        currentItems,
        completedItems,
        queueWaitMs,
        execDurationMs,
      },
    };
  }

  // 5. 成果与答复区（按模式分治）
  let resultSection = null;
  if (!isActive) {
    // 扇出模式只要存在已完成成员（即便个别失败），也保留完整成员意见卡与一键综合按钮，避免成果被压缩截断
    if (threadMode === "fanout" && overallStatus !== "stopped" && tasks.some((t) => t.state === "completed")) {
      // 按执行成员折叠重试历史，每位成员只保留最新一条终态意见，避免重试后把同一成员展示两遍。
      const latestByAgent = new Map();
      for (const t of tasks) {
        if (t.state === "completed" || FAILED_STATES.has(t.state)) {
          latestByAgent.set(t.to_agent_id || t.id, t);
        }
      }
      const opinionTasks = [...latestByAgent.values()];
      resultSection = {
        mode: "fanout_opinions",
        canSummarize: opinionTasks.filter((t) => t.state === "completed").length >= 2,
        opinions: opinionTasks.map((t) => {
          const agObj = agentMap instanceof Map ? agentMap.get(t.to_agent_id) : agentMap?.[t.to_agent_id];
          const agName = getActorDisplayName(t.to_agent_id, agentMap, controllerMap);
          const delivs = collectUniqueDeliverables([t]);
          const attBundle = collectResultAttachmentsWithSources([t], delivs);
          const reading = getReading(t);
          const isFailed = FAILED_STATES.has(t.state);
          const structuredResult = isFailed ? null : reading.structuredResult;
          const failureInfo = isFailed
            ? resolveTaskFailureInfo(t, {
                agent: agObj,
                agentName: "",
                schemaValidation: t.receipt_schema_validation || t.progress?.receipt_schema_validation || null,
              })
            : null;
          const opText = isFailed ? "" : reading.body;
          const opPreview = buildMarkdownPreview(opText);
          return {
            taskId: t.id,
            agentId: t.to_agent_id,
            agentName: agName,
            state: t.state,
            receiptQuality: evaluateReceiptQualityVM(t),
            text: opText,
            previewText: opPreview.preview,
            isLong: opPreview.isLong,
            failureInfo,
            deliverables: delivs,
            resultAttachments: attBundle.attachments,
            resultAttachmentSourceRefs: attBundle.sourceRefs,
            structuredResult,
          };
        }),
      };
    } else if (overallStatus === "incomplete" || overallStatus === "stopped") {
      const completedTasks = tasks.filter((t) => t.state === "completed" && evaluateReceiptQualityVM(t) !== "empty");
      const partialDeliverables = collectUniqueDeliverables(completedTasks);
      const partialAttBundle = collectResultAttachmentsWithSources(completedTasks, partialDeliverables);
      const failureItems = overallStatus === "stopped"
        ? []
        : collectFailureItems(tasks, { agentMap, controllerMap, coordinator: latestCoordinator, workflowRun });
      const latestCanceledTask = [...tasks].reverse().find((t) => t.state === "canceled") || null;
      const rawTaskCancelReason = String(latestCanceledTask?.error_message || "").trim();
      const friendlyTaskCancelReason =
        rawTaskCancelReason && rawTaskCancelReason.toLowerCase() !== "canceled"
          ? redactSensitiveDisplayText(rawTaskCancelReason)
          : tr("任务已手动取消，不会再派给成员执行。", "Task was canceled manually and will not be dispatched.");
      const stoppedKind =
        latestCoordinator?.status === "stopped"
          ? "coordinator"
          : workflowRun?.status === "canceled"
            ? "workflow"
            : "task";
      const stoppedTitle =
        stoppedKind === "coordinator"
          ? tr("协作已停止", "Collaboration Stopped")
          : stoppedKind === "workflow"
            ? tr("流程已终止", "Workflow Stopped")
            : tr("任务已取消", "Task Canceled");
      const cause = overallStatus === "stopped"
        ? (stoppedKind === "coordinator"
            ? redactSensitiveDisplayText(latestCoordinator?.stop_reason || tr("协作已由机主手动停止", "Stopped manually by owner"))
            : stoppedKind === "workflow"
              ? redactSensitiveDisplayText(workflowRun?.error_message || tr("协作流程已终止", "Workflow was stopped"))
              : friendlyTaskCancelReason)
        : inferVerifiableFailureReason(tasks, { agentMap, controllerMap, coordinator: latestCoordinator, workflowRun });
      resultSection = {
        mode: "incomplete",
        stopped: overallStatus === "stopped",
        stoppedKind,
        stoppedTitle,
        cause,
        failureItems,
        partialCount: completedTasks.length,
        partialDeliverables,
        partialAttachments: partialAttBundle.attachments,
        partialAttachmentSourceRefs: partialAttBundle.sourceRefs,
        partialOutputs: completedTasks.slice(-3).map((t) => {
          const r = getReading(t);
          return {
            taskId: t.id,
            agentName: getActorDisplayName(t.to_agent_id, agentMap, controllerMap),
            summary: String(
              r.shortText ||
              r.body ||
              (collectResultAttachments([t], collectUniqueDeliverables([t])).length ? tr("已返回附件（无正文）", "Returned attachment(s) (no text)") : "") ||
              (r.structuredResult ? tr("已返回数据（无正文）", "Returned data (no text)") : "")
            ).trim().slice(0, 200),
          };
        }),
      };
    } else if (threadMode === "coordinator" && latestCoordinator?.status === "completed") {
      const finalTask = (latestCoordinator.final_task_id && taskById.get(latestCoordinator.final_task_id)) ||
        [...tasks].reverse().find((t) => isCoordinatorTaskVM(t) && t.state === "completed");
      const quality = evaluateReceiptQualityVM(finalTask);
      const authorName = getActorDisplayName(finalTask?.to_agent_id || latestCoordinator.agent_id, agentMap, controllerMap);
      if (finalTask && quality === "empty") {
        resultSection = {
          mode: "empty_receipt",
          authorName,
          taskId: finalTask.id,
          receiptQuality: "empty",
          limitationNotice: partialLimitationNotice,
        };
      } else {
        const finalReading = getReading(finalTask);
        const fullText = finalReading.body;
        const preview = buildMarkdownPreview(fullText);
        const deliverables = collectUniqueDeliverables(finalTask ? [finalTask] : []);
        const attBundle = collectResultAttachmentsWithSources(finalTask ? [finalTask] : [], deliverables);
        const structuredResult = finalReading.structuredResult;
        resultSection = {
          mode: "orchestrated_final",
          authorName,
          taskId: finalTask?.id || "",
          fullTextSourceTaskId: finalTask?.id || "",
          receiptQuality: quality,
          fullText,
          previewText: preview.preview,
          isLong: preview.isLong,
          deliverables,
          resultAttachments: attBundle.attachments,
          resultAttachmentSourceRefs: attBundle.sourceRefs,
          structuredResult,
          limitationNotice: partialLimitationNotice,
        };
      }
    } else if (threadMode === "workflow" && workflowRun?.status === "completed") {
      const finalTaskIdsList = resolveWorkflowFinalTaskIdsVM(workflowRun);
      const finalTasks = finalTaskIdsList
        .map((id) => taskById.get(id))
        .filter((t) => t && t.state === "completed");
      // 分页切片导致声明的末端任务尚未加载时，不跨 workflow 错选也不误报空回执。
      const hasDeclaredFinalIds = finalTaskIdsList.length > 0;
      const finalTasksUnloaded = hasDeclaredFinalIds && finalTasks.length === 0;
      const fallbackRunTask = !hasDeclaredFinalIds
        ? [...tasks].reverse().find((t) => t.state === "completed" && (!workflowRun.id || t.run_id === workflowRun.id))
        : null;
      const targetTasks = finalTasks.length ? finalTasks : (fallbackRunTask ? [fallbackRunTask] : []);
      const primaryTask = targetTasks[0] || null;
      const primaryReading = getReading(primaryTask);
      const wfSummary = String(workflowRun.final_summary || "").trim();

      // 为历史复合 final_summary 严格同源重构准备按末端步骤分组的已完成任务视图。
      const sinkIndicesForWf = resolveWorkflowFinalStepIndicesVM(workflowRun, workflowRun.step_states);
      const sinkEntries = sinkIndicesForWf
        .map((idx) => {
          const stepState = workflowRun.step_states?.[idx] || null;
          const stepTasks = (Array.isArray(stepState?.task_ids) ? stepState.task_ids : [])
            .map((id) => taskById.get(id))
            .filter((t) => t && t.state === "completed");
          return {
            index: idx,
            stepState,
            stepName: workflowRun.steps?.[idx]?.name || "",
            tasks: stepTasks,
          };
        })
        .filter((entry) => entry.tasks.length > 0);
      const effectiveSinkEntries = sinkEntries.length
        ? sinkEntries
        : (finalTasks.length ? [{ index: 0, stepState: null, stepName: "", tasks: finalTasks }] : []);

      const primaryHasDeclaredSchema = Boolean(primaryTask?.params?.receipt_schema && typeof primaryTask.params.receipt_schema === "object");
      const wfSummaryIsSimpleEcho = Boolean(
        wfSummary &&
        primaryTask &&
        primaryReading.structuredResult?.hasData &&
        isReceiptJsonEcho(wfSummary, primaryTask.receipt?.data, { hasDeclaredSchema: primaryHasDeclaredSchema })
      );
      const reconstructedWf = !wfSummaryIsSimpleEcho && wfSummary && effectiveSinkEntries.length
        ? tryReconstructHistoricalWorkflowSummary(wfSummary, effectiveSinkEntries, { getReading })
        : null;

      // 历史简单 JSON 或可严格证明同源的复合 final_summary 改用人话重构；其余独立 final_summary 100% 保持原样且不吞末步。
      let fullText = "";
      let fullTextSourceTaskId = "";
      if (finalTasksUnloaded) {
        fullText = wfSummary;
        fullTextSourceTaskId = "";
      } else if (wfSummaryIsSimpleEcho) {
        fullText = primaryReading.body;
        fullTextSourceTaskId = primaryReading.body ? (primaryTask?.id || "") : "";
      } else if (reconstructedWf) {
        fullText = reconstructedWf.text;
        fullTextSourceTaskId = reconstructedWf.fullTextSourceTaskId;
      } else if (wfSummary && wfSummary !== primaryReading.body) {
        fullText = wfSummary;
        fullTextSourceTaskId = "";
      } else {
        fullText = primaryReading.body;
        fullTextSourceTaskId = primaryReading.body ? (primaryTask?.id || "") : "";
      }
      const preview = buildMarkdownPreview(fullText);
      const deliverables = collectUniqueDeliverables(targetTasks);
      const attBundle = collectResultAttachmentsWithSources(targetTasks, deliverables);

      // 多末端 / 末步多成员纯数据兜底：确保任何仅含纯数据回执的末端任务都不被静默丢弃，并按 taskId 精确登记 topPresented。
      let structuredResult = null;
      const additionalStructuredResults = [];
      if (targetTasks.length === 1) {
        structuredResult = primaryReading.structuredResult;
      } else if (targetTasks.length > 1) {
        const primaryDelivs = collectUniqueDeliverables(primaryTask ? [primaryTask] : []);
        const primaryAtts = collectResultAttachmentsWithSources(primaryTask ? [primaryTask] : [], primaryDelivs).attachments;
        const primaryIsPureData = Boolean(
          primaryReading.structuredResult && !primaryReading.body && !primaryDelivs.length && !primaryAtts.length
        );
        if (!fullText && !deliverables.length && !attBundle.attachments.length && primaryReading.structuredResult) {
          structuredResult = primaryReading.structuredResult;
        } else if (primaryIsPureData) {
          additionalStructuredResults.push({
            taskId: primaryTask.id,
            agentName: getActorDisplayName(primaryTask.to_agent_id, agentMap, controllerMap),
            structuredResult: primaryReading.structuredResult,
          });
        }
        for (const t of targetTasks.slice(1)) {
          const r = getReading(t);
          if (!r.structuredResult) continue;
          const tDelivs = collectUniqueDeliverables([t]);
          const tAtts = collectResultAttachmentsWithSources([t], tDelivs).attachments;
          if (!r.body && !tDelivs.length && !tAtts.length) {
            additionalStructuredResults.push({
              taskId: t.id,
              agentName: getActorDisplayName(t.to_agent_id, agentMap, controllerMap),
              structuredResult: r.structuredResult,
            });
          }
        }
      }

      const authorName = getWorkflowDisplayName(workflowRun, { fallback: "" }) || getActorDisplayName(primaryTask?.to_agent_id, agentMap, controllerMap);
      if (
        !finalTasksUnloaded &&
        !fullText &&
        !deliverables.length &&
        !attBundle.attachments.length &&
        !structuredResult &&
        !additionalStructuredResults.length
      ) {
        resultSection = {
          mode: "empty_receipt",
          authorName,
          taskId: primaryTask?.id || "",
          receiptQuality: "empty",
          limitationNotice: "",
        };
      } else {
        resultSection = {
          mode: "orchestrated_final",
          authorName,
          taskId: primaryTask?.id || "",
          // 独立 workflow.final_summary 不可吞掉原任务回执；仅在真正回退展示 primaryTask 回执时记录来源
          fullTextSourceTaskId,
          receiptQuality: primaryTask ? evaluateReceiptQualityVM(primaryTask) : "verified",
          fullText,
          previewText: preview.preview,
          isLong: preview.isLong,
          deliverables,
          resultAttachments: attBundle.attachments,
          resultAttachmentSourceRefs: attBundle.sourceRefs,
          structuredResult,
          ...(additionalStructuredResults.length ? { additionalStructuredResults } : {}),
          limitationNotice: finalTasksUnloaded && !wfSummary
            ? tr("末端步骤记录尚未加载，请加载更多历史查看完整结果。", "Final step tasks are not loaded yet; load more history to view the full output.")
            : "",
        };
      }
    } else {
      const latestCompleted = [...tasks].reverse().find((t) => t.state === "completed");
      if (latestCompleted) {
        const quality = evaluateReceiptQualityVM(latestCompleted);
        const authorName = getActorDisplayName(latestCompleted.to_agent_id, agentMap, controllerMap);
        if (quality === "empty") {
          resultSection = {
            mode: "empty_receipt",
            authorName,
            taskId: latestCompleted.id,
            receiptQuality: "empty",
            limitationNotice: "",
          };
        } else {
          const reading = getReading(latestCompleted);
          const fullText = reading.body;
          const preview = buildMarkdownPreview(fullText);
          const deliverables = collectUniqueDeliverables([latestCompleted]);
          const attBundle = collectResultAttachmentsWithSources([latestCompleted], deliverables);
          const structuredResult = reading.structuredResult;
          resultSection = {
            mode: "direct_reply",
            authorName,
            taskId: latestCompleted.id,
            fullTextSourceTaskId: latestCompleted.id,
            receiptQuality: quality,
            fullText,
            previewText: preview.preview,
            isLong: preview.isLong,
            deliverables,
            resultAttachments: attBundle.attachments,
            resultAttachmentSourceRefs: attBundle.sourceRefs,
            structuredResult,
          };
        }
      }
    }
  }

  // 按来源逐项追踪顶部已实际渲染的需求、回执、链接、附件与结构化结果（绝不跨任务误吞，也不吞独立 final_summary/空回执/活跃态）
  const reqSectionVisible = Boolean(
    (requirement.text || requirement.attachments.length) &&
    !(requirement.redundantWithTitle && !requirement.attachments.length)
  );
  const topPresented = {
    reqTaskId: reqSectionVisible && requirement.text ? String(requirement.taskId || "") : "",
    reqText: reqSectionVisible && requirement.text ? requirement.text : "",
    reqAttKeys: new Set(),
    replyByTaskId: new Map(),
    linkKeys: new Set(),
    attKeys: new Set(),
    structuredTaskIds: new Set(),
  };
  if (reqSectionVisible && requirement.taskId) {
    for (const att of requirement.attachments) {
      const k = getAttachmentDedupKey(att);
      if (k) topPresented.reqAttKeys.add(`${requirement.taskId}|${k}`);
    }
  }
  const recordDeliverablesPresented = (delivs = []) => {
    for (const d of delivs) {
      if (!d || !d.task_id) continue;
      if (d.kind === "attachment") {
        const k = getAttachmentDedupKey(d);
        if (k) topPresented.attKeys.add(`${d.task_id}|${k}`);
      } else {
        const url = String(d.url || d.uri || "");
        if (url) topPresented.linkKeys.add(`${d.task_id}|${url}`);
      }
    }
  };
  const recordAttRefsPresented = (refs = []) => {
    for (const ref of refs) {
      if (ref?.taskId && ref?.key) topPresented.attKeys.add(`${ref.taskId}|${ref.key}`);
    }
  };
  const willRenderDepth1Structured = (text, delivs, atts, structured) =>
    Boolean(structured) &&
    !String(text || "").trim() &&
    !(Array.isArray(delivs) && delivs.length > 0) &&
    !(Array.isArray(atts) && atts.length > 0);
  if (resultSection) {
    if (resultSection.mode === "direct_reply" || resultSection.mode === "orchestrated_final") {
      if (resultSection.fullTextSourceTaskId && resultSection.fullText) {
        topPresented.replyByTaskId.set(resultSection.fullTextSourceTaskId, resultSection.fullText.trim());
      }
      recordDeliverablesPresented(resultSection.deliverables);
      recordAttRefsPresented(resultSection.resultAttachmentSourceRefs);
      // 仅在 Depth 1 实际渲染了「返回数据」块时才登记，避免 Depth 2 误吞未展示的原始数据。
      if (
        resultSection.taskId &&
        willRenderDepth1Structured(
          resultSection.fullText,
          resultSection.deliverables,
          resultSection.resultAttachments,
          resultSection.structuredResult
        )
      ) {
        topPresented.structuredTaskIds.add(resultSection.taskId);
      }
      if (Array.isArray(resultSection.additionalStructuredResults)) {
        for (const extra of resultSection.additionalStructuredResults) {
          if (extra?.taskId && extra.structuredResult) {
            topPresented.structuredTaskIds.add(extra.taskId);
          }
        }
      }
    } else if (resultSection.mode === "fanout_opinions") {
      for (const op of resultSection.opinions || []) {
        const isFailedOp = FAILED_STATES.has(op.state);
        if (!isFailedOp && op.text) {
          topPresented.replyByTaskId.set(op.taskId, op.text.trim());
        }
        recordDeliverablesPresented(op.deliverables);
        recordAttRefsPresented(op.resultAttachmentSourceRefs);
        if (
          !isFailedOp &&
          op.taskId &&
          willRenderDepth1Structured(op.text, op.deliverables, op.resultAttachments, op.structuredResult)
        ) {
          topPresented.structuredTaskIds.add(op.taskId);
        }
      }
    } else if (resultSection.mode === "incomplete") {
      // 部分失败顶部仅截断展示 200 字摘要，不吞节点完整回执或结构化结果；仅去重已原样呈现的链接与附件芯片
      recordDeliverablesPresented(resultSection.partialDeliverables);
      recordAttRefsPresented(resultSection.partialAttachmentSourceRefs);
    }
  }

  // 6. 协作记录骨架（支持多委托链分层、零动作 proactive 过滤、triggered_by_activity_id 因果嵌套）
  const finalTaskIds = new Set(coordinators.map((c) => c.final_task_id).filter(Boolean));
  const activityById = new Map();
  if (activitiesByTask instanceof Map) {
    for (const list of activitiesByTask.values()) {
      for (const act of list || []) activityById.set(Number(act.id), act);
    }
  } else if (activitiesByTask && typeof activitiesByTask === "object") {
    for (const list of Object.values(activitiesByTask)) {
      for (const act of list || []) activityById.set(Number(act.id), act);
    }
  }

  let hiddenProactiveCount = 0;
  const chains = [];

  if (coordinators.length > 0) {
    const usedTaskIds = new Set();
    coordinators.forEach((coord, idx) => {
      const rootId = coord.root_task_id;
      const chainIsActive = ACTIVE_COORD_STATUSES.has(coord.status);
      const roundTasks = tasks
        .filter((t) => isCoordinatorTaskVM(t) && t.params?.coordinator?.root_task_id === rootId && !usedTaskIds.has(t.id))
        .sort((a, b) => Number(a.created_at || 0) - Number(b.created_at || 0));
      const roundTaskIdSet = new Set(roundTasks.map((t) => t.id));
      const allSubtasks = tasks
        .filter((t) => isCoordinatorSubtaskVM(t) && t.params?._coord_subtask?.root_task_id === rootId && !usedTaskIds.has(t.id) && !roundTaskIdSet.has(t.id))
        .sort((a, b) => Number(a.created_at || 0) - Number(b.created_at || 0));

      for (const t of [...roundTasks, ...allSubtasks]) usedTaskIds.add(t.id);

      // 建立 triggered_by_activity_id -> followUp 子任务的因果映射（防重复与环引用）
      const followUpsByParentTaskId = new Map();
      const nestedSubtaskIds = new Set();
      const subIdSet = new Set(allSubtasks.map((s) => s.id));
      for (const sub of allSubtasks) {
        const trigId = Number(sub.params?._coord_subtask?.triggered_by_activity_id || sub.params?.triggered_by_activity_id || 0);
        if (trigId > 0) {
          const act = activityById.get(trigId);
          const sourceTaskId = act?.task_id || "";
          if (sourceTaskId && sourceTaskId !== sub.id && subIdSet.has(sourceTaskId) && !nestedSubtaskIds.has(sub.id)) {
            if (!followUpsByParentTaskId.has(sourceTaskId)) followUpsByParentTaskId.set(sourceTaskId, []);
            followUpsByParentTaskId.get(sourceTaskId).push({ task: sub, triggerActivity: act });
            nestedSubtaskIds.add(sub.id);
          }
        }
      }

      // 检测并断开异常环引用：任何未被根轮次覆盖的孤立子任务回挂到顶层
      const reachableIds = new Set();
      const markReachable = (id) => {
        if (reachableIds.has(id)) return;
        reachableIds.add(id);
        for (const ch of followUpsByParentTaskId.get(id) || []) markReachable(ch.task.id);
      };
      for (const sub of allSubtasks) {
        if (!nestedSubtaskIds.has(sub.id)) markReachable(sub.id);
      }
      for (const sub of allSubtasks) {
        if (!reachableIds.has(sub.id)) {
          nestedSubtaskIds.delete(sub.id);
          markReachable(sub.id);
        }
      }

      const subtasksByParentRound = new Map();
      for (const sub of allSubtasks) {
        if (nestedSubtaskIds.has(sub.id)) continue;
        const pid = sub.parent_task_id || rootId;
        if (!subtasksByParentRound.has(pid)) subtasksByParentRound.set(pid, []);
        subtasksByParentRound.get(pid).push(sub);
      }

      const countSentInstructionsForTurn = (rt) => {
        const rtStart = Number(rt.created_at || 0);
        const rtEnd = Number(rt.completed_at || rt.updated_at || 0) || Infinity;
        let count = 0;
        for (const sub of allSubtasks) {
          for (const m of Array.isArray(sub.messages) ? sub.messages : []) {
            if (!m || (m.kind !== "instruction" && m.kind !== "steer")) continue;
            const srcTid = m.data?.source_task_id || m.data?.coordinator_task_id || m.data?.from_task_id || "";
            if (srcTid && srcTid === rt.id) {
              count += 1;
              continue;
            }
            const fromMatch = !m.from_node || m.from_node === rt.to_agent_id || m.from_node === coord.agent_id;
            const mTime = Number(m.created_at || 0);
            if (fromMatch && mTime > 0 && mTime >= rtStart && mTime <= rtEnd) {
              count += 1;
            }
          }
        }
        return count;
      };

      const stages = [];
      let stageOrder = 0;
      for (const rt of roundTasks) {
        const directSubs = subtasksByParentRound.get(rt.id) || [];
        const rawDirectSubtaskCount = allSubtasks.filter((s) => s.parent_task_id === rt.id).length;
        const sentInstructionCount = countSentInstructionsForTurn(rt);
        if (isZeroActionProactiveTurn(rt, { directSubtaskCount: rawDirectSubtaskCount, sentInstructionCount, finalTaskIds })) {
          hiddenProactiveCount += 1;
          continue;
        }
        stageOrder += 1;
        const isFinalRound = coord.final_task_id === rt.id;
        const stageKind = (directSubs.length > 0 || rawDirectSubtaskCount > 0)
          ? "dispatch"
          : (isFinalRound ? "summary" : "coord_step");
        const isProgressWake =
          rt.params?.coordinator?.wake_reason === "progress" ||
          rt.params?.coordinator?.wake_reason === "mixed_progress";
        const stageLabel = isProgressWake
          ? (stageKind === "dispatch"
              ? tr("进展唤醒跟进", "Progress Follow-up")
              : (stageKind === "summary" ? tr("汇总与结论", "Summary & Conclusion") : tr("进展唤醒评估", "Progress Wake Review")))
          : (stageKind === "dispatch"
              ? (stageOrder === 1 ? tr("分配任务", "Dispatch") : tr("补充跟进", "Follow-up"))
              : (stageKind === "summary" ? tr("汇总与结论", "Summary & Conclusion") : tr("协调评估", "Coordination Review")));

        const leaderNode = buildProcessNode(rt, {
          agentMap,
          controllerMap,
          activitiesByTask,
          roleLabel: tr("负责人", "Leader"),
          reading: getReading(rt),
          now,
        });

        const visitedSubIds = new Set();
        const buildSubNodeWithFollowUps = (subTask, triggerAct = null) => {
          visitedSubIds.add(subTask.id);
          const rawChildren = (followUpsByParentTaskId.get(subTask.id) || []).filter((ch) => !visitedSubIds.has(ch.task.id));
          const children = rawChildren.map((ch) => buildSubNodeWithFollowUps(ch.task, ch.triggerActivity));
          return buildProcessNode(subTask, {
            agentMap,
            controllerMap,
            activitiesByTask,
            triggerActivity: triggerAct,
            followUps: children,
            roleLabel: triggerAct ? tr("线索追派", "Finding Follow-up") : tr("执行成员", "Worker"),
            reading: getReading(subTask),
            now,
          });
        };

        const workerNodes = directSubs.map((sub) => buildSubNodeWithFollowUps(sub, null));
        stages.push({
          id: rt.id,
          kind: stageKind,
          label: stageLabel,
          leaderNode,
          workerNodes,
        });
      }

      chains.push({
        rootTaskId: rootId,
        agentId: coord.agent_id,
        agentName: getActorDisplayName(coord.agent_id, agentMap, controllerMap),
        status: coord.status,
        isActive: chainIsActive,
        subtaskCount: allSubtasks.length,
        collapsedByDefault: !chainIsActive && idx < coordinators.length - 1,
        stages,
      });
    });

    // 额外不属于任何协调链的普通任务（例如同线程内后续直派或接力）
    const extraTasks = tasks.filter((t) => !usedTaskIds.has(t.id));
    if (extraTasks.length > 0) {
      chains.push({
        rootTaskId: `extra:${extraTasks[0].id}`,
        agentId: "",
        agentName: tr("独立补充记录", "Additional Tasks"),
        status: extraTasks.some((t) => !TERMINAL_STATES.has(t.state)) ? "running" : "completed",
        isActive: extraTasks.some((t) => !TERMINAL_STATES.has(t.state)),
        subtaskCount: extraTasks.length,
        collapsedByDefault: false,
        stages: [
          {
            id: `extra_stage:${extraTasks[0].id}`,
            kind: "direct",
            label: tr("后续任务", "Follow-up Tasks"),
            leaderNode: null,
            workerNodes: extraTasks.map((t) => buildProcessNode(t, { agentMap, controllerMap, activitiesByTask, reading: getReading(t), now })),
          },
        ],
      });
    }
  } else if (workflowRun && Array.isArray(workflowRun.steps) && workflowRun.steps.length > 0) {
    const isWfSerial = getReliableWorkflowStepTotal(workflowRun) !== null;
    const totalSteps = workflowRun.steps.length;
    const seenWfTaskIds = new Set();
    const stages = workflowRun.steps.map((step, idx) => {
      const ss = workflowRun.step_states?.[idx] || {};
      const stepTasks = [];
      for (const id of Array.isArray(ss.task_ids) ? ss.task_ids : []) {
        if (!id || seenWfTaskIds.has(id)) continue;
        const t = taskById.get(id);
        if (!t) continue;
        seenWfTaskIds.add(id);
        stepTasks.push(t);
      }
      const baseName = localizeHubSystemText(step.name || "") || (en ? `Step ${idx + 1}` : `步骤 ${idx + 1}`);
      const label = isWfSerial
        ? en
          ? `Step ${idx + 1}/${totalSteps} · ${baseName}`
          : `第 ${idx + 1}/${totalSteps} 步 · ${baseName}`
        : baseName;
      return {
        id: `wf_step:${idx}`,
        kind: isWfSerial ? "workflow_step" : "workflow_parallel_step",
        label,
        stepStatus: ss.status || "pending",
        skipReason: ss.skip_reason || "",
        leaderNode: null,
        workerNodes: stepTasks.map((t) => buildProcessNode(t, { agentMap, controllerMap, activitiesByTask, reading: getReading(t), now })),
      };
    });
    const extraWfTasks = tasks.filter((t) => !seenWfTaskIds.has(t.id));
    if (extraWfTasks.length > 0) {
      stages.push({
        id: "wf_extra_stage",
        kind: "direct",
        label: tr("补充任务", "Additional Tasks"),
        leaderNode: null,
        workerNodes: extraWfTasks.map((t) => buildProcessNode(t, { agentMap, controllerMap, activitiesByTask, reading: getReading(t), now })),
      });
    }
    chains.push({
      rootTaskId: `wf:${workflowRun.id}`,
      agentId: "",
      agentName: getWorkflowDisplayName(workflowRun),
      status: workflowRun.status,
      isActive: hasActiveWorkflow,
      subtaskCount: tasks.length,
      collapsedByDefault: false,
      stages,
    });
  } else {
    chains.push({
      rootTaskId: `direct:${detail?.context_id || "root"}`,
      agentId: "",
      agentName: threadMode === "fanout" ? tr("并行成员执行", "Parallel Execution") : tr("执行记录", "Execution Log"),
      status: isActive ? "running" : "completed",
      isActive,
      subtaskCount: tasks.length,
      collapsedByDefault: false,
      stages: [
        {
          id: "direct_stage",
          kind: "direct",
          label: threadMode === "fanout" ? tr("成员独立执行", "Parallel Runs") : tr("执行步骤", "Execution Steps"),
          leaderNode: null,
          workerNodes: tasks.map((t) => buildProcessNode(t, { agentMap, controllerMap, activitiesByTask, reading: getReading(t), now })),
        },
      ],
    });
  }

  return {
    header,
    requirement,
    actionItems,
    actionTaskIds: new Set(actionItems.map((a) => a.taskId).filter(Boolean)),
    liveProgress,
    resultSection,
    topPresented,
    processModel: {
      chains,
      hiddenProactiveCount,
    },
    pagination: detail?.pagination || null,
    rawTasks: tasks,
  };
}

export { getAttachmentDedupKey };
