// 思考原词透传与模型输入安全校验（纯函数、零依赖）。
// 不把各 CLI 收成同一套 off/low/medium/high/max，原词由能力卡决定。

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const THINKING_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const EMBEDDED_THINKING_SUFFIX_RE = /-(?:low|medium|high|xhigh|max)$/i;
const EMBEDDED_THINKING_PLATFORMS = new Set(["agy", "antigravity"]);
const BOOLEAN_THINKING_OFF = new Set(["off", "none", "false", "disabled", "no", "0"]);

// 判断模型 ID 是否已内嵌思考档位后缀（例如 agy 的 gemini-4-hydrogen-medium），避免与外部 --effort 冲突。
export function isThinkingEmbeddedInModel(model, platformOrKey = "") {
  const m = String(model || "").trim();
  if (!m) return false;
  const p = String(platformOrKey || "").trim().toLowerCase();
  if (p && !EMBEDDED_THINKING_PLATFORMS.has(p)) return false;
  return EMBEDDED_THINKING_SUFFIX_RE.test(m);
}

// 统一做最小 POSIX/Windows shell 转义，避免 thinking.mjs 反向依赖 receipt.mjs。
export function shellQuote(s, platform = process.platform) {
  const str = String(s ?? "");
  if (platform === "win32") {
    // 遵循 Windows CommandLineToArgvW 与 splitCommandLine 规则：成对转义引号前及末尾的连续反斜杠
    return `"${str.replace(/(\\*)"/g, (_, bs) => `${bs}${bs}\\"`).replace(/(\\+)$/, "$1$1")}"`;
  }
  return `'${str.replace(/'/g, "'\\''")}'`;
}

function rejectThinking(raw) {
  const err = new Error(`无效的思考等级: ${String(raw).slice(0, 40)}`);
  err.status = 400;
  err.statusCode = 400;
  err.code = "invalid_thinking_level";
  throw err;
}

// 仅 null / undefined / 空白串归一为 ""；auto / default 等非空原词原样保留，不做跨 CLI 翻译。
export function normalizeThinkingLevel(raw, { strict = false } = {}) {
  if (raw === null || raw === undefined) return "";
  if (typeof raw !== "string") {
    if (strict) rejectThinking(raw);
    return "";
  }
  const s = raw.trim();
  if (!s) return "";
  if (!THINKING_TOKEN_RE.test(s)) {
    if (strict) rejectThinking(s);
    return "";
  }
  return s;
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

// 过滤并去重为安全思考原词。不再裁成统一五档。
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

// 解析 T3 Code 模型格式 `<provider>/<model>`（T3 CLI 的 --provider 与 --model 须成对传入）。
export function parseT3ModelSelection(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  const slashIdx = s.indexOf("/");
  if (slashIdx <= 0 || slashIdx === s.length - 1) {
    return { valid: false, provider: "", model: s };
  }
  const provider = s.slice(0, slashIdx).trim();
  const model = s.slice(slashIdx + 1).trim();
  if (!provider || !model || !isValidModelInput(provider) || !isValidModelInput(model) || /\s/.test(provider)) {
    return { valid: false, provider, model };
  }
  return { valid: true, provider, model };
}

// 按 CLI 旗标原样拼出思考参数。没有键名或旗标时 supported=false，由调用方失败，不再降级。
export function buildThinkingArgs(thinkingSpec, level, { t3OptionSpec = null } = {}) {
  const hasMode = Boolean(thinkingSpec && typeof thinkingSpec === "object" && thinkingSpec.mode && thinkingSpec.mode !== "none");
  const norm = normalizeThinkingLevel(level, { strict: false });
  if (!hasMode) {
    return { args: "", effectiveLevel: "", supported: false };
  }
  if (!norm) {
    return { args: "", effectiveLevel: "", supported: true };
  }

  if (thinkingSpec.mode === "t3-option") {
    const optKey = String(t3OptionSpec?.key || "").trim();
    if (!optKey) {
      return { args: "", effectiveLevel: "", supported: false };
    }
    if (t3OptionSpec.type === "boolean") {
      // 布尔型思考开关：off 类原词必须下发 false，不能被反转成开启。
      const on = !BOOLEAN_THINKING_OFF.has(norm.toLowerCase());
      return {
        args: `--option ${shellQuote(`${optKey}=${on}`)}`,
        effectiveLevel: String(on),
        supported: true,
      };
    }
    return {
      args: `--option ${shellQuote(`${optKey}=${norm}`)}`,
      effectiveLevel: norm,
      supported: true,
    };
  }

  const mapped = norm;

  if (thinkingSpec.mode === "flag" && thinkingSpec.flag) {
    const flag = String(thinkingSpec.flag).trim();
    if (!flag) return { args: "", effectiveLevel: "", supported: false };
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

  return { args: "", effectiveLevel: "", supported: false };
}
