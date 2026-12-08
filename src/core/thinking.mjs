// 思考等级规范化、CLI 参数构造与模型输入安全校验（纯函数、零依赖）。

export const THINKING_LEVELS = Object.freeze(["off", "low", "medium", "high", "max"]);

const VALID_THINKING_SET = new Set(THINKING_LEVELS);
const THINKING_ALIASES = new Map([
  ["minimal", "low"],
  ["xhigh", "max"],
]);
const DEFAULT_THINKING_TOKENS = new Set(["", "default", "auto"]);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const EMBEDDED_THINKING_SUFFIX_RE = /-(?:low|medium|high|xhigh|max)$/i;
const EMBEDDED_THINKING_PLATFORMS = new Set(["agy", "antigravity"]);

// 判断模型 ID 是否已内嵌思考档位后缀（例如 agy 的 gemini-4-hydrogen-medium），避免与外部 --effort 冲突。
export function isThinkingEmbeddedInModel(model, platformOrKey = "") {
  const m = String(model || "").trim();
  if (!m) return false;
  const p = String(platformOrKey || "").trim().toLowerCase();
  if (p && !EMBEDDED_THINKING_PLATFORMS.has(p)) return false;
  return EMBEDDED_THINKING_SUFFIX_RE.test(m);
}

// 统一做最小 POSIX/Windows shell 转义，避免 thinking.mjs 反向依赖 receipt.mjs。
export function shellQuote(s) {
  const str = String(s ?? "");
  if (process.platform === "win32") {
    return `"${str.replace(/"/g, '\\"')}"`;
  }
  return `'${str.replace(/'/g, "'\\''")}'`;
}

// 规范化思考等级：空值 / default / auto 统一归一为 ""（跟随工具默认）。
export function normalizeThinkingLevel(raw, { strict = false } = {}) {
  if (raw === null || raw === undefined) return "";
  if (typeof raw !== "string") {
    if (strict) {
      const err = new Error(`无效的思考等级: ${String(raw)}`);
      err.status = 400;
      err.statusCode = 400;
      err.code = "invalid_thinking_level";
      throw err;
    }
    return "";
  }
  const s = raw.trim().toLowerCase();
  if (DEFAULT_THINKING_TOKENS.has(s)) return "";
  if (VALID_THINKING_SET.has(s)) return s;
  if (THINKING_ALIASES.has(s)) return THINKING_ALIASES.get(s);
  if (strict) {
    const err = new Error(`无效的思考等级: ${raw.trim()}`);
    err.status = 400;
    err.statusCode = 400;
    err.code = "invalid_thinking_level";
    throw err;
  }
  return "";
}

// 防范模型名注入控制字符、超长字符串或以 "-" 开头伪装成额外 CLI flag。
export function isValidModelInput(raw) {
  if (raw === null || raw === undefined) return true;
  if (typeof raw !== "string") return false;
  if (raw.length > 200 || CONTROL_CHAR_RE.test(raw)) return false;
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith("-")) return false;
  return true;
}

// 过滤并去重为 THINKING_LEVELS 的标准子集数组。
export function normalizeThinkingLevelsList(raw) {
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(",")
      : [];
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const norm = normalizeThinkingLevel(typeof item === "string" ? item : String(item ?? ""), { strict: false });
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

// 按 CLI 声明式 thinking 规范生成安全命令行参数，不支持时优雅降级为空参数。
export function buildThinkingArgs(thinkingSpec, level) {
  const hasMode = Boolean(thinkingSpec && typeof thinkingSpec === "object" && thinkingSpec.mode && thinkingSpec.mode !== "none");
  const norm = normalizeThinkingLevel(level, { strict: false });
  if (!hasMode) {
    return { args: "", effectiveLevel: "", supported: false };
  }
  if (!norm) {
    return { args: "", effectiveLevel: "", supported: true };
  }

  const hasMap = Boolean(thinkingSpec.map && typeof thinkingSpec.map === "object");
  const mappedRaw = hasMap ? thinkingSpec.map[norm] : norm;
  const mapped = String(mappedRaw ?? "").trim();
  if (!mapped) {
    return { args: "", effectiveLevel: "", supported: true };
  }

  if (thinkingSpec.mode === "flag" && thinkingSpec.flag) {
    const flag = String(thinkingSpec.flag).trim();
    if (!flag) return { args: "", effectiveLevel: "", supported: true };
    return {
      args: `${flag} ${shellQuote(mapped)}`,
      effectiveLevel: mapped,
      supported: true,
    };
  }

  if (thinkingSpec.mode === "template" && thinkingSpec.template && String(thinkingSpec.template).includes("{level}")) {
    const args = String(thinkingSpec.template).split("{level}").join(shellQuote(mapped)).trim();
    return {
      args,
      effectiveLevel: mapped,
      supported: true,
    };
  }

  return { args: "", effectiveLevel: "", supported: true };
}
