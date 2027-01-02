// 本地 CLI 执行命令构造与输出回执解析（支持 Claude JSON、Codex JSONL、OpenCode JSON 与纯文本）。

import {
  expandCommandHomeTokens,
  expandWorkerCwdPath,
  resolveWorkerCliSpec,
} from "./cli-catalog.mjs";
import { makeHttpError } from "./errors.mjs";
import {
  buildThinkingArgs,
  isThinkingEmbeddedInModel,
  isValidModelInput,
  normalizeThinkingLevel,
  parseT3ModelSelection,
  shellQuote,
} from "./thinking.mjs";

export { shellQuote };

export function buildModelArgs(modelFlag, model) {
  const m = String(model || "").trim();
  const flag = String(modelFlag || "").trim();
  if (!m || !flag) return "";
  return `${flag} ${shellQuote(m)}`;
}

// 执行端只透传任务上的思考原词。T3 用能力卡上的 thinking_key，缺了就失败，不回头读缓存。
export function buildWorkerThinkingCommand({ worker, model = "", thinkingLevel = "", resume = false } = {}) {
  const isT3 = String(worker?.platform || worker?.key || "").trim().toLowerCase() === "t3";
  if (isT3 && resume) return { args: "", effectiveLevel: "" };
  const level = normalizeThinkingLevel(thinkingLevel || "", { strict: false });
  if (!level) return { args: "", effectiveLevel: "" };
  const modelId = String(model || "").trim();
  const catalog = Array.isArray(worker?.model_catalog) ? worker.model_catalog : [];
  const entry = modelId ? catalog.find((m) => m && m.id === modelId) || null : null;
  const embedded = Boolean(
    (modelId && isThinkingEmbeddedInModel(modelId, worker?.platform || worker?.key)) ||
      entry?.options?.thinking_embedded === true ||
      entry?.options?.thinking === false
  );
  if (embedded) {
    throw makeHttpError(`模型「${modelId}」不接受单独的思考等级「${level}」`, 400, "thinking_not_supported");
  }
  const cliSpec = resolveWorkerCliSpec(worker);
  const thinkingSpec = worker?.thinking || cliSpec?.thinking || null;
  let t3OptionSpec = null;
  if (thinkingSpec?.mode === "t3-option") {
    const key = String(entry?.thinking_key || "").trim();
    if (!key) {
      throw makeHttpError(`能力卡没有给出模型「${modelId}」的思考参数名，无法传递「${level}」`, 400, "thinking_not_supported");
    }
    t3OptionSpec = { key, type: entry?.thinking_type === "boolean" ? "boolean" : "select" };
  }
  const built = buildThinkingArgs(thinkingSpec, level, { t3OptionSpec });
  if (!built.supported || !built.args) {
    const noMode = !thinkingSpec || typeof thinkingSpec !== "object" || !thinkingSpec.mode || thinkingSpec.mode === "none";
    const msg = noMode
      ? `当前终端不支持传递思考等级「${level}」`
      : `无法传递思考等级「${level}」`;
    throw makeHttpError(msg, 400, "thinking_not_supported");
  }
  return { args: built.args, effectiveLevel: built.effectiveLevel };
}

const MAX_INLINE_SCHEMA_BYTES = 8192;
const MAX_WIN32_INLINE_SCHEMA_BYTES = 2048;
// Windows 上 splitCommandLine 会折叠成对反斜杠且 .cmd 经 cmd.exe 解析时会误解释管道/重定向/变量展开，
// 含上述字符的 inline JSON Schema 直接跳过 CLI 原生注入，保留 Hub 终审校验兜底。
const WIN32_UNSAFE_INLINE_SCHEMA_RE = /[\\&|^<>%!\r\n]/;

function escapeRegExpStr(s) {
  return String(s || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildWorkerSchemaArgs({
  worker,
  useResume = false,
  rawTpl = "",
  schemaFile = "",
  schemaJson = "",
  receiptSchema = null,
  platform = process.platform,
  onSkip = null,
} = {}) {
  const cliSpec = resolveWorkerCliSpec(worker);
  const schemaSpec = worker?.schema_flag || worker?.schemaFlag || cliSpec?.schemaFlag || null;
  if (!schemaSpec || !schemaSpec.flag) return "";
  if (schemaSpec.newThreadOnly && useResume) return "";

  const flag = String(schemaSpec.flag).trim();
  if (!flag) return "";
  const manualRe = new RegExp(`(?:^|\\s)(?:--json-schema|--output-schema|${escapeRegExpStr(flag)})(?:=|\\s|$)`);
  if (manualRe.test(String(rawTpl || ""))) return "";

  if (schemaSpec.mode === "file") {
    const fileVal = String(schemaFile || "").trim();
    if (!fileVal) return "";
    return `${flag} ${shellQuote(fileVal, platform)}`;
  }

  let jsonVal = "";
  if (typeof schemaJson === "string") {
    jsonVal = schemaJson.trim();
  } else if (schemaJson && typeof schemaJson === "object" && !Array.isArray(schemaJson)) {
    jsonVal = JSON.stringify(schemaJson);
  }
  if (!jsonVal && receiptSchema && typeof receiptSchema === "object" && !Array.isArray(receiptSchema)) {
    jsonVal = JSON.stringify(receiptSchema);
  }
  if (!jsonVal) return "";
  const maxBytes = platform === "win32" ? MAX_WIN32_INLINE_SCHEMA_BYTES : MAX_INLINE_SCHEMA_BYTES;
  const byteLen = Buffer.byteLength(jsonVal, "utf8");
  if (byteLen > maxBytes) {
    onSkip?.("schema_too_large", { byteLen, maxBytes, platform });
    return "";
  }
  if (platform === "win32" && WIN32_UNSAFE_INLINE_SCHEMA_RE.test(jsonVal)) {
    onSkip?.("win32_unsafe_chars", { byteLen, platform });
    return "";
  }
  return `${flag} ${shellQuote(jsonVal, platform)}`;
}

// 用单遍占位符替换已知模板变量，绝不使用任意代码求值，同时兼容无 {thinking_args} 的旧模板。
export function renderWorkerCommand({
  worker,
  prompt,
  promptFile,
  sessionId = "",
  model = "",
  thinkingLevel = "",
  homeDir,
  env,
  workspaceDir = "",
  schemaFile = "",
  schemaJson = "",
  receiptSchema = null,
  platform = process.platform,
  onSchemaSkip = null,
}) {
  const useResume = Boolean(sessionId && worker.resume_command);
  const tpl = useResume ? worker.resume_command : worker.command;
  if (!tpl) {
    throw new Error(`Worker ${worker.key} 未配置可执行 command`);
  }
  if (model !== undefined && model !== null && !isValidModelInput(model)) {
    const err = new Error(`非法模型参数: ${String(model).slice(0, 40)}`);
    err.status = 400;
    err.statusCode = 400;
    err.code = "invalid_model";
    throw err;
  }
  // SSOT 边界：执行命令只认任务下发的 model 与 thinkingLevel，绝不私自回退本地 worker.default_model / default_thinking
  const effectiveModel = String(model || "").trim();
  if (!isValidModelInput(effectiveModel)) {
    const err = new Error(`非法模型参数: ${effectiveModel.slice(0, 40)}`);
    err.status = 400;
    err.statusCode = 400;
    err.code = "invalid_model";
    throw err;
  }

  const isT3 = String(worker.platform || worker.key || "").trim().toLowerCase() === "t3";
  let modelArgs = "";
  if (isT3) {
    // T3 thread send 不支持 --provider/--model/--option；仅 thread start 传模型参数
    if (!useResume && effectiveModel) {
      const t3Sel = parseT3ModelSelection(effectiveModel);
      if (!t3Sel || !t3Sel.valid) {
        const err = new Error(
          `T3 Code 模型需使用 <provider>/<model> 格式（例如 grok/grok-4.7），当前值: ${effectiveModel.slice(0, 40)}`
        );
        err.status = 400;
        err.statusCode = 400;
        err.code = "invalid_model";
        throw err;
      }
      modelArgs = `--provider ${shellQuote(t3Sel.provider)} --model ${shellQuote(t3Sel.model)}`;
    }
  } else {
    modelArgs = buildModelArgs(worker.model_flag, effectiveModel);
  }

  const { args: thinkingArgs } = buildWorkerThinkingCommand({
    worker,
    model: effectiveModel,
    thinkingLevel,
    resume: isT3 && useResume,
  });

  // 仅对本地 workers.json 中的原始命令模板展开 ~/...（如跨机预设保留的 ~/.t3/scratch），
  // 发生在替换 {prompt}/{session}/{model} 之前，绝不触碰用户输入内容。
  let rawTpl = expandCommandHomeTokens(String(tpl), {
    ...(homeDir !== undefined ? { homeDir } : {}),
    ...(env !== undefined ? { env } : {}),
    specKey: worker.platform || worker.key || "",
  });
  const hasThinkingToken = rawTpl.includes("{thinking_args}");
  const hasModelArgsToken = rawTpl.includes("{model_args}");
  // 兼容 PR #120 旧版 t3 模板（无 {model_args}/{thinking_args} 占位符）：在 thread start 后注入
  if (isT3 && !useResume && !hasModelArgsToken && !hasThinkingToken && (modelArgs || thinkingArgs) && /\bthread\s+start\b/.test(rawTpl)) {
    rawTpl = rawTpl.replace(/(\bthread\s+start\b)/, "$1 {model_args} {thinking_args}");
  }
  // 老版本 workers.json 若未包含 {thinking_args}：
  // 1) 有 {model_args} 时紧跟在 modelArgs 后；
  // 2) 两处都没有但有 {prompt}（如旧版 Amp resume 的 `-x {prompt}`），插在引导提示词的 flag 或 {prompt} 之前。
  const hasThinkingTokenNow = rawTpl.includes("{thinking_args}");
  const hasModelArgsTokenNow = rawTpl.includes("{model_args}");
  const modelSlotValue =
    !hasThinkingTokenNow && thinkingArgs && hasModelArgsTokenNow
      ? [modelArgs, thinkingArgs].filter(Boolean).join(" ")
      : modelArgs;
  if (!hasThinkingTokenNow && thinkingArgs && !hasModelArgsTokenNow && rawTpl.includes("{prompt}")) {
    const promptFlagRe = /((?:^|\s)(?:-[A-Za-z]|--[A-Za-z0-9-]+)\s+\{prompt\})/;
    if (promptFlagRe.test(rawTpl)) {
      rawTpl = rawTpl.replace(promptFlagRe, " {thinking_args}$1");
    } else {
      rawTpl = rawTpl.replace("{prompt}", "{thinking_args} {prompt}");
    }
  }

  const schemaArgs = buildWorkerSchemaArgs({
    worker,
    useResume,
    rawTpl,
    schemaFile,
    schemaJson,
    receiptSchema,
    platform,
    onSkip: onSchemaSkip,
  });
  if (schemaArgs) {
    const schemaTokenCount = (rawTpl.match(/\{schema_args\}/g) || []).length;
    if (schemaTokenCount === 0) {
      const doubleDashPromptRe = /((?:^|\s)--\s+\{prompt(?:_file)?\})/;
      const promptFlagRe = /((?:^|\s)(?:-[A-Za-z]|--[A-Za-z0-9-]+)\s+\{prompt(?:_file)?\})/;
      const sessionPromptRe = /((?:^|\s)\{session\}\s+\{prompt(?:_file)?\}(?=\s|$))/;
      const sessionStdinRe = /((?:^|\s)\{session\}\s+-\s*)$/;
      const isCodexWorker = String(worker.platform || "").trim().toLowerCase() === "codex" || resolveWorkerCliSpec(worker)?.key === "codex";
      if (doubleDashPromptRe.test(rawTpl)) {
        rawTpl = rawTpl.replace(doubleDashPromptRe, " {schema_args}$1");
      } else if (promptFlagRe.test(rawTpl)) {
        rawTpl = rawTpl.replace(promptFlagRe, " {schema_args}$1");
      } else if (useResume && isCodexWorker && sessionPromptRe.test(rawTpl)) {
        // 未升级旧版 Codex 续聊模板结尾为 {session} {prompt}，注入 --output-schema 必须位于 {session} 之前。
        rawTpl = rawTpl.replace(sessionPromptRe, " {schema_args}$1");
      } else if (rawTpl.includes("{prompt}")) {
        rawTpl = rawTpl.replace("{prompt}", "{schema_args} {prompt}");
      } else if (rawTpl.includes("{prompt_file}")) {
        rawTpl = rawTpl.replace("{prompt_file}", "{schema_args} {prompt_file}");
      } else if (sessionStdinRe.test(rawTpl)) {
        // Codex resume 等模板需将 {schema_args} 显式放在 {session} 之前，避免参数落到 session 后面。
        rawTpl = rawTpl.replace(sessionStdinRe, " {schema_args}$1");
      } else if (/(?:^|\s)\{cwd\}\s+-\s*$/.test(rawTpl)) {
        rawTpl = rawTpl.replace(/((?:^|\s)\{cwd\}\s+-\s*)$/, " {schema_args}$1");
      } else if (/(?:^|\s)-\s*$/.test(rawTpl)) {
        rawTpl = rawTpl.replace(/((?:^|\s)-\s*)$/, " {schema_args}$1");
      } else {
        rawTpl = `${rawTpl} {schema_args}`;
      }
    } else if (schemaTokenCount > 1) {
      // 同一模板重复出现 {schema_args} 时仅保留首个占位符，保证只注入一次。
      let seenSchemaSlot = false;
      rawTpl = rawTpl.replace(/\{schema_args\}/g, () => {
        if (!seenSchemaSlot) {
          seenSchemaSlot = true;
          return "{schema_args}";
        }
        return "";
      });
    }
  }

  const explicitWorkspaceDir = String(workspaceDir || "").trim();
  const rawCwd = String(worker.cwd || "").trim();
  const effectiveRawCwd = isT3 && (!rawCwd || rawCwd === "~") ? "~/.t3/scratch" : rawCwd;
  const resolvedCwd = explicitWorkspaceDir
    ? explicitWorkspaceDir
    : effectiveRawCwd
      ? expandWorkerCwdPath(effectiveRawCwd, {
          ...(homeDir !== undefined ? { homeDir } : {}),
          ...(env !== undefined ? { env } : {}),
          specKey: worker.platform || worker.key || "",
        })
      : process.cwd();

  const replacements = new Map([
    ["{prompt}", shellQuote(prompt, platform)],
    ["{prompt_file}", shellQuote(promptFile, platform)],
    ["{session}", shellQuote(sessionId, platform)],
    ["{model_args}", modelSlotValue],
    ["{thinking_args}", thinkingArgs],
    ["{schema_args}", schemaArgs],
    ["{model}", shellQuote(effectiveModel, platform)],
    ["{cwd}", shellQuote(resolvedCwd, platform)],
  ]);

  // 按已知占位符切分模板：只对非替换值的纯模板片段折叠多余空白，完整保留 {prompt} 等替换值内的换行与缩进。
  const tokenRe = /\{(?:prompt|prompt_file|session|model_args|thinking_args|schema_args|model|cwd)\}/g;
  const parts = [];
  let lastIdx = 0;
  for (const match of rawTpl.matchAll(tokenRe)) {
    const idx = match.index ?? 0;
    if (idx > lastIdx) {
      parts.push({ isValue: false, text: rawTpl.slice(lastIdx, idx) });
    }
    const token = match[0];
    const val = replacements.get(token) ?? token;
    if (val !== "") {
      parts.push({ isValue: true, text: val });
    }
    lastIdx = idx + token.length;
  }
  if (lastIdx < rawTpl.length) {
    parts.push({ isValue: false, text: rawTpl.slice(lastIdx) });
  }
  const merged = [];
  for (const part of parts) {
    if (!part.isValue && merged.length > 0 && !merged[merged.length - 1].isValue) {
      merged[merged.length - 1].text += part.text;
    } else {
      merged.push({ ...part });
    }
  }
  for (let i = 0; i < merged.length; i++) {
    if (!merged[i].isValue) {
      merged[i].text = merged[i].text.replace(/\s{2,}/g, " ");
      if (i === 0) merged[i].text = merged[i].text.replace(/^\s+/, "");
      if (i === merged.length - 1) merged[i].text = merged[i].text.replace(/\s+$/, "");
    }
  }
  return merged.map((part) => part.text).join("");
}

function tryParseJson(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function extractContentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          if (typeof part.text === "string") return part.text;
          if (part.content !== undefined) return extractContentText(part.content);
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (content && typeof content === "object") {
    if (typeof content.text === "string") return content.text;
    if (content.content !== undefined) return extractContentText(content.content);
  }
  return "";
}

// 从字符串或错误对象递归提取干净的人话错误原文，避免把 { message: "..." } 直接序列化成裸 JSON。
function extractErrorDetail(val, depth = 0) {
  if (depth > 4 || val === undefined || val === null) return "";
  if (typeof val === "string") return val.trim();
  if (Array.isArray(val)) {
    return val
      .map((item) => extractErrorDetail(item, depth + 1))
      .filter(Boolean)
      .join("\n")
      .trim();
  }
  if (typeof val === "object") {
    for (const key of ["message", "text", "detail", "reason", "error", "content"]) {
      if (!Object.prototype.hasOwnProperty.call(val, key)) continue;
      const nested = extractErrorDetail(val[key], depth + 1);
      if (nested) return nested;
    }
    for (const key of ["code", "type", "status_text", "statusText"]) {
      if (!Object.prototype.hasOwnProperty.call(val, key)) continue;
      const v = val[key];
      if (typeof v === "string" && v.trim()) return v.trim();
      if (typeof v === "number" && Number.isFinite(v)) return String(v);
    }
  }
  return "";
}

function pickSessionId(obj) {
  if (!obj || typeof obj !== "object") return "";
  return String(
    obj.session_id ||
      obj.sessionID ||
      obj.sessionId ||
      obj.thread_id ||
      obj.threadId ||
      obj.conversation_id ||
      obj.conversationId ||
      obj.chat_id ||
      obj.chatId ||
      ""
  );
}

function pickRunId(obj) {
  if (!obj || typeof obj !== "object") return "";
  const raw = obj.runId || obj.run_id || obj.resultRun?.runId || "";
  return typeof raw === "string" ? raw.trim() : "";
}

function pickModel(obj) {
  if (!obj || typeof obj !== "object") return "";
  const t3Provider = String(obj.providerInstanceId || "").trim();
  const t3Model = typeof obj.model === "string" ? obj.model.trim() : "";
  if (t3Provider && t3Model) {
    return t3Model.includes("/") ? t3Model : `${t3Provider}/${t3Model}`;
  }
  const candidates = [
    obj.actual_model,
    obj.actualModel,
    obj.model,
    obj.message?.model,
    obj.item?.model,
    obj.response?.model,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c.trim();
  }
  // Claude Code 等单对象回执仅在 modelUsage 对象键中带出实际模型名
  if (obj.modelUsage && typeof obj.modelUsage === "object" && !Array.isArray(obj.modelUsage)) {
    const keys = Object.keys(obj.modelUsage)
      .map((k) => k.trim())
      .filter(Boolean);
    if (keys.length === 1) return keys[0];
    if (keys.length > 1) {
      keys.sort((a, b) => Number(obj.modelUsage[b]?.costUSD || 0) - Number(obj.modelUsage[a]?.costUSD || 0));
      return keys[0];
    }
  }
  return "";
}

function pickThreadLink(obj) {
  if (!obj || typeof obj !== "object") return "";
  const candidates = [
    obj.threadLink,
    obj.thread_link,
    obj.link,
    obj.thread?.link,
  ];
  for (const c of candidates) {
    if (typeof c === "string") {
      const trimmed = c.trim();
      if (/^https?:\/\/[^\s<>"'`]+$/i.test(trimmed)) return trimmed;
    }
  }
  return "";
}

function isPlainJsonObject(val) {
  return Boolean(val && typeof val === "object" && !Array.isArray(val));
}

export function mergeUsageRecord(prevUsage, nextUsageObj, totalCostUsd, { sumCost = false } = {}) {
  const hasObj = isPlainJsonObject(nextUsageObj);
  if (!hasObj && totalCostUsd === undefined) return prevUsage;
  const out = prevUsage ? { ...prevUsage } : {};
  if (hasObj) {
    for (const [k, v] of Object.entries(nextUsageObj)) {
      if (typeof v === "number" && Number.isFinite(v)) {
        const isCost = /cost/i.test(k);
        if (!isCost) {
          out[k] = (typeof out[k] === "number" && Number.isFinite(out[k]) ? out[k] : 0) + v;
        } else if (sumCost) {
          // 跨次独立运行（如主运行 + 格式整理运行）累加成本字段，避免第二次运行覆盖更贵的主运行成本
          const prevVal = typeof out[k] === "number" && Number.isFinite(out[k]) ? out[k] : 0;
          out[k] = Number((prevVal + v).toFixed(8));
        } else {
          out[k] = v;
        }
      } else if (v !== undefined) {
        out[k] = v;
      }
    }
  }
  if (totalCostUsd !== undefined) {
    if (sumCost && typeof totalCostUsd === "number" && Number.isFinite(totalCostUsd) && !(hasObj && nextUsageObj.total_cost_usd !== undefined)) {
      const prevVal = typeof out.total_cost_usd === "number" && Number.isFinite(out.total_cost_usd) ? out.total_cost_usd : 0;
      out.total_cost_usd = Number((prevVal + totalCostUsd).toFixed(8));
    } else {
      out.total_cost_usd = totalCostUsd;
    }
  }
  return out;
}

const MAX_STREAM_TOOL_TRACES = 64;
const MAX_ERROR_LIST_ITEMS = 8;
const STREAM_CONTROL_TYPES = new Set([
  "step_start",
  "step_finish",
  "system",
  "control_request",
  "control_response",
  "stats",
  "rate_limit_event",
  "rate_limit",
  "ping",
  "pong",
  "heartbeat",
  "keepalive",
  "metadata",
  "debug",
  "log",
  "warning",
  "info",
  "thinking",
  "reasoning",
  "progress",
  "thread.started",
  "turn.started",
  "turn.completed",
  "turn_start",
  "turn_end",
  "agent_start",
  "agent_end",
  "message_start",
  "content_block_start",
  "content_block_stop",
]);
const CODEX_ITEM_TOOL_TYPES = new Set([
  "command_execution",
  "mcp_tool_call",
  "file_change",
  "collab_tool_call",
  "web_search",
]);

function safeTraceId(raw) {
  if (typeof raw !== "string" && typeof raw !== "number") return "";
  return String(raw).trim().slice(0, 128);
}

function isNestedStreamEvent(ev) {
  if (!ev || typeof ev !== "object") return false;
  const p = ev.parent_tool_use_id;
  if (p === undefined || p === null || p === false) return false;
  if (typeof p === "string") return p.trim().length > 0;
  return true;
}

function extractErrorArray(rawErrors) {
  if (!Array.isArray(rawErrors)) return [];
  const out = [];
  for (const item of rawErrors) {
    const txt = extractErrorDetail(item);
    if (!txt) continue;
    out.push(txt.slice(0, 600));
    if (out.length >= MAX_ERROR_LIST_ITEMS) break;
  }
  return out;
}

function normalizeBoundedResetsAt(raw) {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : undefined;
  }
  if (typeof raw === "string") {
    const s = raw.trim();
    if (!s || s.length > 128) return undefined;
    return s;
  }
  return undefined;
}

function extractCodexErrorInfoAndReset(ev) {
  if (!ev || typeof ev !== "object") return { codexErrorInfo: "", resetsAt: undefined };
  const sources = [
    ev.error,
    ev.response?.error,
    ev.item?.error,
    ev.failure,
    ev.resultRun?.failure,
    ev.thread?.failure,
    ev,
  ];
  let codexErrorInfo = "";
  let resetsAt;
  for (const src of sources) {
    if (!src || typeof src !== "object") continue;
    if (!codexErrorInfo) {
      const rawInfo = src.codexErrorInfo ?? src.codex_error_info;
      if (typeof rawInfo === "string" && rawInfo.trim()) {
        codexErrorInfo = rawInfo.trim().slice(0, 80);
      } else if (isPlainJsonObject(rawInfo)) {
        const keys = Object.keys(rawInfo);
        if (keys.length === 1) {
          codexErrorInfo = String(keys[0] || "").trim().slice(0, 80);
          const inner = rawInfo[keys[0]];
          if (resetsAt === undefined && isPlainJsonObject(inner)) {
            resetsAt = normalizeBoundedResetsAt(inner.resets_at ?? inner.resetsAt ?? inner.reset_at ?? inner.resetAt);
          }
        }
      }
    }
    if (resetsAt === undefined) {
      resetsAt = normalizeBoundedResetsAt(src.resets_at ?? src.resetsAt ?? src.reset_at ?? src.resetAt);
    }
  }
  return { codexErrorInfo, resetsAt };
}

function buildErrorMetaFromEvent(ev) {
  const { codexErrorInfo, resetsAt } = extractCodexErrorInfoAndReset(ev);
  const subtype = typeof ev?.subtype === "string" ? ev.subtype.trim().slice(0, 80) : "";
  const assistantError = ev?.type === "assistant" && typeof ev?.error === "string" ? ev.error.trim().slice(0, 80) : "";
  const errors = extractErrorArray(ev?.errors);
  let failureCode = "";
  let failureClass = "";
  for (const src of [ev?.failure, ev?.resultRun?.failure, ev?.thread?.failure]) {
    if (!isPlainJsonObject(src)) continue;
    if (!failureCode && typeof src.code === "string" && src.code.trim()) {
      failureCode = src.code.trim().slice(0, 80);
    }
    const rawCls = src.class ?? src.error_class;
    if (!failureClass && typeof rawCls === "string" && rawCls.trim()) {
      failureClass = rawCls.trim().toLowerCase().slice(0, 64);
    }
  }
  const meta = {};
  if (codexErrorInfo) meta.codex_error_info = codexErrorInfo;
  if (failureCode) meta.failure_code = failureCode;
  if (failureClass) meta.error_class = failureClass;
  if (resetsAt !== undefined && resetsAt !== null && resetsAt !== "") meta.resets_at = resetsAt;
  if (subtype) meta.subtype = subtype;
  if (assistantError) meta.assistant_error = assistantError;
  if (errors.length > 0) meta.errors = errors;
  return Object.keys(meta).length > 0 ? meta : null;
}

function formatStructuredOutputValue(val) {
  if (typeof val === "string") return val;
  try {
    return JSON.stringify(val);
  } catch {
    return "";
  }
}

function extractContentHintAndTools(content) {
  const toolTraces = [];
  if (typeof content === "string") {
    return {
      progress: content.trim() ? { stage: "responding", detail: "responding" } : null,
      sawTool: false,
      toolTraces,
    };
  }
  if (!Array.isArray(content)) {
    return { progress: null, sawTool: false, toolTraces };
  }
  let sawThinking = false;
  let sawText = false;
  let sawTool = false;
  let firstToolProgress = null;
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "tool_use") {
      sawTool = true;
      toolTraces.push({ kind: "tool_use", id: safeTraceId(part.id || part.tool_use_id) });
      if (!firstToolProgress) {
        const name = String(part.name || "tool").trim().slice(0, 60);
        firstToolProgress = { stage: "tool_use", detail: `tool: ${name}` };
      }
    } else if (part.type === "tool_result") {
      sawTool = true;
      toolTraces.push({ kind: "tool_result", id: safeTraceId(part.tool_use_id || part.id) });
      if (!firstToolProgress) {
        firstToolProgress = { stage: "tool_result", detail: "tool done" };
      }
    } else if (part.type === "thinking") {
      sawThinking = true;
    } else if (part.type === "text" && String(part.text || "").trim()) {
      sawText = true;
    }
  }
  const progress =
    firstToolProgress ||
    (sawThinking ? { stage: "thinking", detail: "thinking" } : (sawText ? { stage: "responding", detail: "responding" } : null));
  return { progress, sawTool, toolTraces };
}

function extractEventErrorText(ev) {
  const errorsArr = extractErrorArray(ev?.errors);
  const errCandidates = [
    ev?.error,
    ev?.response?.error,
    ev?.item?.error,
    errorsArr.length ? errorsArr : undefined,
    ev?.item?.message,
    ev?.item?.text,
    ev?.message,
    ev?.detail,
    ev?.reason,
    ev?.text,
  ];
  for (const cand of errCandidates) {
    if (cand === undefined || cand === null) continue;
    const extracted = extractErrorDetail(cand) || extractContentText(cand);
    if (extracted) return extracted;
  }
  return "";
}

function isClaudeEventSignature(ev) {
  if (!ev || typeof ev !== "object") return false;
  if (ev.parent_tool_use_id !== undefined) return true;
  if (ev.type === "system" && ev.subtype === "init" && (ev.claude_code_version !== undefined || Array.isArray(ev.tools))) {
    return true;
  }
  if (ev.type === "assistant" && isPlainJsonObject(ev.message)) return true;
  if (
    ev.type === "result" &&
    (ev.num_turns !== undefined ||
      ev.structured_output !== undefined ||
      ev.modelUsage !== undefined ||
      ev.duration_api_ms !== undefined ||
      Array.isArray(ev.errors) ||
      (typeof ev.subtype === "string" && /^error_/i.test(ev.subtype.trim())))
  ) {
    return true;
  }
  return false;
}

// 共享流式事件判定（供 receipt.mjs、worker-transport.mjs 与 device-daemon.mjs 统一消费）：
// 将会话/进度展示与工具迹象（仅保留类型和关联 ID）、阶段隔离、主轮归属与错误字段严格分离。
export function classifyStreamEvent(evOrLine) {
  let ev = evOrLine;
  if (typeof evOrLine === "string") {
    const s = evOrLine.trim();
    if (!s || s[0] !== "{") return null;
    ev = tryParseJson(s);
  }
  if (!isPlainJsonObject(ev)) return null;

  const rawType = typeof ev.type === "string" ? ev.type.trim() : "";
  const isNested = isNestedStreamEvent(ev);
  const subtype = typeof ev.subtype === "string" ? ev.subtype.trim() : "";
  const subtypeLower = subtype.toLowerCase();
  const isErrorSubtype = /^(?:error(?:_|$)|failure$)/.test(subtypeLower);
  const hasNonSuccessSubtype = Boolean(subtypeLower && subtypeLower !== "success");
  const statusLower = typeof ev.status === "string" ? ev.status.trim().toLowerCase() : "";
  const isErrorStatus = [
    "failed",
    "error",
    "cancelled",
    "canceled",
    "interrupted",
    "aborted",
    "timeout",
    "timed_out",
    "stopped",
  ].includes(statusLower);
  const errorsList = extractErrorArray(ev.errors);
  const hasErrorsWithoutSuccess = errorsList.length > 0 && subtypeLower !== "success";

  const sessionId = isNested
    ? ""
    : (pickSessionId(ev) || (rawType === "session" && ev.id ? String(ev.id).trim() : ""));
  const runId = isNested ? "" : pickRunId(ev);
  const model = isNested ? "" : pickModel(ev);
  const threadLink = isNested ? "" : pickThreadLink(ev);
  const isClaudeSig = isClaudeEventSignature(ev);

  let progress = null;
  let sawTool = false;
  const toolTraces = [];
  let phase = "";
  let isError = false;
  let isFatalError = false;
  let isRecoverableError = false;
  let isReconnectWarning = false;
  let isCleanTerminalSuccess = false;
  let errorText = "";
  let errorMeta = null;
  let resultKind = "none";
  let text = "";
  let hasStructuredOutput = false;
  let structuredOutput;
  let itemErrorFallback = "";

  if (rawType === "progress") {
    const stage = String(ev.stage || "running").trim().slice(0, 40) || "running";
    const detail = String(ev.detail || ev.message || stage).trim().slice(0, 120);
    progress = { stage, detail };
    if (stage === "tool_use" || stage === "tool_result") sawTool = true;
  } else if ((rawType === "system" && subtypeLower === "init") || rawType === "session") {
    progress = { stage: "init", detail: "session initialized" };
  } else if (rawType === "thread.started") {
    progress = { stage: "init", detail: "thread started" };
  } else if (rawType === "agent_start" || rawType === "turn_start") {
    progress = { stage: "running", detail: "turn started" };
  } else if (rawType === "content_block_start" && isPlainJsonObject(ev.content_block)) {
    const cb = ev.content_block;
    if (cb.type === "tool_use") {
      sawTool = true;
      toolTraces.push({ kind: "tool_use", id: safeTraceId(cb.id) });
      progress = { stage: "tool_use", detail: `tool: ${String(cb.name || "tool").trim().slice(0, 60)}` };
    } else if (cb.type === "thinking") {
      progress = { stage: "thinking", detail: "thinking" };
    } else if (cb.type === "text") {
      progress = { stage: "responding", detail: "responding" };
    }
  } else if (rawType === "content_block_delta" && isPlainJsonObject(ev.delta)) {
    if (ev.delta.type === "thinking_delta") {
      progress = { stage: "thinking", detail: "thinking" };
    } else if (ev.delta.type === "input_json_delta") {
      sawTool = true;
      progress = { stage: "tool_use", detail: "tool input" };
    } else if (ev.delta.type === "text_delta" || typeof ev.delta.text === "string") {
      progress = { stage: "responding", detail: "responding" };
      if (!isNested && typeof ev.delta.text === "string") {
        resultKind = "delta";
        text = ev.delta.text;
      }
    }
  } else if (rawType === "response_delta" || rawType === "delta") {
    const val = ev.text ?? ev.delta;
    if (typeof val === "string") {
      if (val.trim()) progress = { stage: "responding", detail: "responding" };
      if (!isNested) {
        resultKind = "delta";
        text = val;
      }
    }
  } else if (rawType === "message_update" && isPlainJsonObject(ev.assistantMessageEvent)) {
    const ame = ev.assistantMessageEvent;
    if (ame.type === "toolcall_start" || ame.type === "toolcall_end") {
      sawTool = true;
      toolTraces.push({ kind: ame.type, id: safeTraceId(ame.toolCall?.id) });
      const tName = String(ame.toolCall?.name || "tool").trim().slice(0, 60);
      progress = { stage: "tool_use", detail: `tool: ${tName}` };
    } else if (ame.type === "thinking_delta" || ame.type === "thinking_start") {
      progress = { stage: "thinking", detail: "thinking" };
    } else if (ame.type === "text_delta" || ame.type === "text_start") {
      progress = { stage: "responding", detail: "responding" };
      if (!isNested && ame.type === "text_delta" && typeof ame.delta === "string") {
        resultKind = "delta";
        text = ame.delta;
      }
    }
  } else if (rawType === "tool_use" || rawType === "tool_call" || rawType === "tool_execution_start") {
    sawTool = true;
    toolTraces.push({ kind: rawType, id: safeTraceId(ev.tool_use_id || ev.call_id || ev.id) });
    const name = String(ev.toolName || ev.name || ev.tool || ev.tool_name || ev.function?.name || "tool").trim().slice(0, 60);
    progress = { stage: "tool_use", detail: `tool: ${name}` };
  } else if (rawType === "tool_result" || rawType === "tool_execution_end") {
    sawTool = true;
    toolTraces.push({ kind: rawType, id: safeTraceId(ev.tool_use_id || ev.call_id || ev.id) });
    const name = String(ev.toolName || ev.name || ev.tool || ev.tool_name || "").trim().slice(0, 60);
    progress = { stage: "tool_result", detail: name ? `tool done: ${name}` : "tool done" };
  } else if (rawType === "user") {
    // Claude stream-json 将工具执行结果包在 user.message.content[] 中；仅提取类型与 tool_use_id，严禁泄露工具正文。
    const userContent = ev.message?.content ?? ev.content;
    if (Array.isArray(userContent)) {
      for (const part of userContent) {
        if (part && typeof part === "object" && part.type === "tool_result") {
          sawTool = true;
          toolTraces.push({ kind: "tool_result", id: safeTraceId(part.tool_use_id || part.id) });
        }
      }
      if (sawTool) {
        progress = { stage: "tool_result", detail: "tool done" };
      }
    }
  } else if (rawType === "thinking") {
    progress = { stage: "thinking", detail: "thinking" };
  } else if (
    rawType === "assistant" ||
    rawType === "message" ||
    rawType === "message_start" ||
    rawType === "message_end"
  ) {
    const role = String(ev.role || ev.message?.role || "").trim().toLowerCase();
    if (role !== "user" && role !== "tool" && role !== "system") {
      if (ev.message?.stopReason === "error" || (rawType === "assistant" && typeof ev.error === "string" && ev.error.trim())) {
        const errMsg = String(ev.message?.errorMessage || ev.error || "error").trim().slice(0, 120);
        progress = { stage: "error", detail: errMsg || "error" };
        if (rawType === "message_end" && role === "assistant" && ev.message?.stopReason === "error") {
          if (!isNested) {
            isError = true;
            isFatalError = true;
            if (ev.message?.errorMessage) errorText = String(ev.message.errorMessage);
            errorMeta = buildErrorMetaFromEvent(ev);
          }
        } else if (rawType === "assistant" && typeof ev.error === "string" && ev.error.trim() && !isNested) {
          isRecoverableError = true;
          isError = true;
          errorText = String(ev.error).trim();
          errorMeta = buildErrorMetaFromEvent(ev);
        }
      } else {
        const extracted = extractContentHintAndTools(ev.message?.content ?? ev.content);
        if (extracted.sawTool) {
          sawTool = true;
          toolTraces.push(...extracted.toolTraces);
        }
        progress =
          extracted.progress ||
          (typeof ev.text === "string" && ev.text.trim() ? { stage: "responding", detail: "responding" } : null);
      }

      if (!isNested && rawType === "message" && role === "assistant" && (ev.content !== undefined || typeof ev.text === "string")) {
        const chunk = ev.content !== undefined ? extractContentText(ev.content) : String(ev.text || "");
        if (chunk) {
          resultKind = "assistant_message";
          text = chunk;
        }
      } else if (!isNested && rawType === "assistant" && ev.message?.content !== undefined) {
        const chunk = extractContentText(ev.message.content);
        if (chunk) {
          resultKind = "assistant_message";
          text = chunk;
        }
      } else if (!isNested && rawType === "message_end" && role === "assistant" && ev.message?.content !== undefined) {
        const chunk = extractContentText(ev.message.content);
        if (chunk) {
          resultKind = "assistant_message";
          text = chunk;
        }
      } else if (
        !isNested &&
        !isError &&
        rawType === "assistant" &&
        ev.message?.stopReason !== "error" &&
        (typeof ev.content === "string" || typeof ev.text === "string")
      ) {
        // 兼容非 Claude/Codex CLI 顶层 text/content 字符串形态的 assistant 帧（严格模式不消费 messageChunks）。
        const chunk = typeof ev.content === "string" ? ev.content : ev.text;
        if (chunk) {
          resultKind = "assistant_message";
          text = chunk;
        }
      }
    }
  } else if (
    (rawType === "item.started" || rawType === "item.updated" || rawType === "item.completed") &&
    isPlainJsonObject(ev.item)
  ) {
    const it = ev.item;
    const itType = String(it.type || "").trim();
    const isCompleted = rawType === "item.completed";
    if (CODEX_ITEM_TOOL_TYPES.has(itType)) {
      sawTool = true;
      toolTraces.push({ kind: itType, id: safeTraceId(it.id) });
      if (itType === "command_execution") {
        if (rawType !== "item.updated") progress = { stage: "tool_use", detail: "tool: command" };
      } else if (itType === "mcp_tool_call") {
        if (rawType !== "item.updated") {
          progress = { stage: "tool_use", detail: `tool: ${String(it.tool || it.server || "mcp").trim().slice(0, 60)}` };
        }
      } else {
        progress = {
          stage: isCompleted ? "tool_result" : "tool_use",
          detail: isCompleted ? `tool done: ${itType}` : `tool: ${itType}`,
        };
      }
    } else if (itType === "reasoning") {
      if (rawType !== "item.updated") progress = { stage: "thinking", detail: "thinking" };
    } else if (itType === "agent_message") {
      if (rawType !== "item.updated") progress = { stage: "responding", detail: "responding" };
      if (!isNested) {
        const rawPhase = typeof it.phase === "string" ? it.phase.trim().toLowerCase() : "";
        if (rawPhase === "commentary") {
          phase = "commentary";
          if (isCompleted && typeof it.text === "string" && it.text) text = it.text;
        } else if (rawPhase && rawPhase !== "final_answer") {
          phase = "unknown";
        } else if (isCompleted && typeof it.text === "string" && it.text) {
          if (rawPhase === "final_answer") {
            phase = "final_answer";
            resultKind = "codex_final_answer";
            text = it.text;
          } else {
            phase = "";
            resultKind = "codex_agent_message";
            text = it.text;
          }
        }
      }
    } else if (itType === "error" && isCompleted && !isNested) {
      // Codex item.completed(type="error") 仍保持非致命告警语义，仅作无正文兜底。
      resultKind = "item_error_warning";
      itemErrorFallback = extractEventErrorText(ev);
    }
  } else if (rawType === "say") {
    // 恢复 Cline CLI 的 say/text 与 completion_result 正文提取，严禁回显 reasoning/command/tool 等子类型。
    const sayKind = typeof ev.say === "string" ? ev.say.trim().toLowerCase() : "";
    if ((sayKind === "text" || sayKind === "completion_result") && typeof ev.text === "string") {
      if (ev.text.trim()) progress = { stage: "responding", detail: "responding" };
      if (!isNested && ev.text) {
        resultKind = "assistant_message";
        text = ev.text;
      }
    }
  } else if (rawType === "text" && !isNested) {
    const chunk =
      typeof ev.part?.text === "string"
        ? ev.part.text
        : (typeof ev.content === "string" ? ev.content : (typeof ev.text === "string" ? ev.text : ""));
    if (chunk) {
      resultKind = "assistant_message";
      text = chunk;
    }
  } else if (rawType === "result") {
    const frameIsError = ev.is_error === true || isErrorSubtype || hasNonSuccessSubtype || isErrorStatus || hasErrorsWithoutSuccess;
    progress = { stage: frameIsError ? "error" : "completed", detail: frameIsError ? "error" : "done" };
    if (!isNested) {
      resultKind = "claude_result";
      if (frameIsError) {
        isError = true;
        isFatalError = true;
        const resultPayload = ev.result !== undefined ? ev.result : (ev.response !== undefined ? ev.response : ev.output);
        errorText =
          extractEventErrorText(ev) ||
          (resultPayload !== undefined ? extractErrorDetail(resultPayload) || extractContentText(resultPayload) : "");
        errorMeta = buildErrorMetaFromEvent(ev);
      } else if (ev.is_error === false || subtypeLower === "success") {
        isCleanTerminalSuccess = true;
      }
      if (!frameIsError && ev.structured_output !== undefined && ev.structured_output !== null) {
        hasStructuredOutput = true;
        structuredOutput = ev.structured_output;
      }
      const resultPayload = ev.result !== undefined ? ev.result : (ev.response !== undefined ? ev.response : ev.output);
      if (resultPayload !== undefined) {
        const extracted = extractContentText(resultPayload);
        text = extracted || (typeof resultPayload === "string" ? resultPayload : JSON.stringify(resultPayload));
      }
    }
  } else if (rawType === "completion") {
    const frameIsError = ev.is_error === true || isErrorSubtype || hasNonSuccessSubtype || isErrorStatus || hasErrorsWithoutSuccess;
    progress = { stage: frameIsError ? "error" : "completed", detail: frameIsError ? "error" : "done" };
    if (!isNested) {
      resultKind = "completion";
      if (frameIsError) {
        isError = true;
        isFatalError = true;
        errorText =
          extractEventErrorText(ev) ||
          (typeof ev.finalText === "string" || typeof ev.result === "string" || typeof ev.text === "string"
            ? String(ev.finalText ?? ev.result ?? ev.text ?? "").trim()
            : "");
        errorMeta = buildErrorMetaFromEvent(ev);
      } else if (ev.is_error === false) {
        isCleanTerminalSuccess = true;
      }
      if (typeof ev.finalText === "string" || typeof ev.result === "string" || typeof ev.text === "string") {
        text = String(ev.finalText ?? ev.result ?? ev.text ?? "");
      }
    }
  } else if (rawType === "run_result") {
    const frameIsError = ev.is_error === true || isErrorSubtype || hasNonSuccessSubtype || isErrorStatus || hasErrorsWithoutSuccess;
    progress = { stage: frameIsError ? "error" : "completed", detail: frameIsError ? "error" : "done" };
    if (!isNested) {
      if (frameIsError) {
        resultKind = "run_result";
        isError = true;
        isFatalError = true;
        errorText =
          extractEventErrorText(ev) ||
          (typeof ev.text === "string" ? ev.text.trim() : "");
        errorMeta = buildErrorMetaFromEvent(ev);
      }
      if (typeof ev.text === "string") {
        resultKind = "run_result";
        text = ev.text;
      }
    }
  } else if (rawType === "error" || rawType === "turn.failed" || rawType === "response.failed") {
    const extracted = extractEventErrorText(ev);
    progress = { stage: "error", detail: String(extracted || "error").trim().slice(0, 120) };
    if (!isNested) {
      isError = true;
      errorText = extracted;
      errorMeta = buildErrorMetaFromEvent(ev);
      if (rawType === "turn.failed" || rawType === "response.failed") {
        isFatalError = true;
      } else {
        isRecoverableError = true;
        // 仅明确的重连提示且不带非瞬态致命 codexErrorInfo 时才允许被后续 turn.completed 清除。
        const rawCodexInfo = String(errorMeta?.codex_error_info || "").trim().toLowerCase();
        const isTransientCodexInfo =
          !rawCodexInfo ||
          rawCodexInfo === "httpconnectionfailed" ||
          rawCodexInfo === "http_connection_failed" ||
          rawCodexInfo === "responsestreamdisconnected" ||
          rawCodexInfo === "response_stream_disconnected" ||
          rawCodexInfo === "responsestreamconnectionfailed" ||
          rawCodexInfo === "response_stream_connection_failed";
        isReconnectWarning = isTransientCodexInfo && /^\s*reconnecting(?:\.\.\.|…|\s|$)/i.test(extracted);
      }
    }
  }

  const evUsage = ev.usage || (rawType === "message_end" ? ev.message?.usage : null);
  const totalCostUsd = ev.total_cost_usd;
  const usageScope =
    rawType === "result" && (isPlainJsonObject(evUsage) || totalCostUsd !== undefined)
      ? "authoritative"
      : (evUsage || totalCostUsd !== undefined ? "intermediate" : "none");

  // 嵌套子代理帧禁止上报主轮进度（如 completed/error/init/running），仅保留工具迹象。
  if (isNested && progress && progress.stage !== "tool_use" && progress.stage !== "tool_result") {
    progress = null;
  }

  return {
    rawType,
    sessionId,
    runId,
    model,
    threadLink,
    progress,
    sawTool,
    toolTraces,
    phase,
    isNested,
    isClaudeSig,
    isControlOrStats: STREAM_CONTROL_TYPES.has(rawType),
    isError,
    isFatalError,
    isRecoverableError,
    isReconnectWarning,
    isCleanTerminalSuccess,
    errorText,
    errorMeta,
    resultKind,
    hasStructuredOutput,
    structuredOutput,
    text,
    itemErrorFallback,
    usage: isPlainJsonObject(evUsage) ? evUsage : null,
    totalCostUsd,
    usageScope,
  };
}

function appendToolTraces(target, incoming) {
  if (!Array.isArray(incoming) || !incoming.length) return;
  for (const t of incoming) {
    if (target.length >= MAX_STREAM_TOOL_TRACES) break;
    target.push({ kind: t.kind, id: t.id || "" });
  }
}

function mergeErrorMeta(prev, next) {
  if (!prev) return next ? { ...next } : null;
  if (!next) return { ...prev };
  const merged = { ...prev };
  if (!merged.codex_error_info && next.codex_error_info) merged.codex_error_info = next.codex_error_info;
  if (merged.resets_at === undefined && next.resets_at !== undefined) merged.resets_at = next.resets_at;
  if (!merged.assistant_error && next.assistant_error) merged.assistant_error = next.assistant_error;
  if (next.subtype) merged.subtype = next.subtype;
  if (Array.isArray(next.errors) && next.errors.length > 0) {
    const uniq = [];
    const seen = new Set();
    for (const item of [...(Array.isArray(prev.errors) ? prev.errors : []), ...next.errors]) {
      if (!item || seen.has(item)) continue;
      seen.add(item);
      uniq.push(item);
      if (uniq.length >= MAX_ERROR_LIST_ITEMS) break;
    }
    if (uniq.length > 0) merged.errors = uniq;
  }
  return merged;
}

const DEFAULT_STREAM_MAX_LINE_BYTES = 256 * 1024;
const DEFAULT_STREAM_MAX_FINAL_BYTES = 1024 * 1024;
const STREAM_ERROR_TEXT_MAX_CHARS = 512;
const STREAM_STAGE_TEXT_MAX_CHARS = 4000;
const STREAM_USAGE_MAX_KEYS = 64;

function isTrustedStrictPrimaryEvent(workerPlatform, rawType, ev) {
  const normPlatform = workerPlatform === "claude" ? "claude-code" : workerPlatform;
  if (normPlatform === "claude-code") {
    if (rawType === "system") {
      return String(ev?.subtype || "").trim().toLowerCase() === "init";
    }
    return rawType === "assistant" || rawType === "result";
  }
  if (normPlatform === "codex") {
    return (
      rawType === "thread.started" ||
      rawType === "turn.started" ||
      rawType === "turn.completed" ||
      rawType === "turn.failed" ||
      rawType === "item.started" ||
      rawType === "item.updated" ||
      rawType === "item.completed"
    );
  }
  return true;
}

function pickStrictSessionId(workerPlatform, ev) {
  if (!isPlainJsonObject(ev)) return "";
  const normPlatform = workerPlatform === "claude" ? "claude-code" : workerPlatform;
  if (normPlatform === "claude-code") {
    const raw = ev.session_id || ev.sessionID || ev.sessionId || "";
    return typeof raw === "string" || typeof raw === "number" ? String(raw).trim() : "";
  }
  if (normPlatform === "codex") {
    const raw = ev.thread_id || ev.threadId || "";
    return typeof raw === "string" || typeof raw === "number" ? String(raw).trim() : "";
  }
  return "";
}

function sanitizeUsageForStream(usageObj, depth = 0) {
  if (!isPlainJsonObject(usageObj) || depth > 1) return null;
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(usageObj)) {
    if (count >= STREAM_USAGE_MAX_KEYS) break;
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    if (typeof v === "number" && Number.isFinite(v)) {
      out[k] = v;
      count += 1;
    } else if (typeof v === "string" && v.length <= 128) {
      out[k] = v;
      count += 1;
    } else if (depth === 0 && isPlainJsonObject(v)) {
      const sub = sanitizeUsageForStream(v, depth + 1);
      if (sub && Object.keys(sub).length > 0) {
        out[k] = sub;
        count += 1;
      }
    }
  }
  return count > 0 ? out : null;
}

function appendBoundedStageText(prev, next, maxChars = STREAM_STAGE_TEXT_MAX_CHARS) {
  const chunk = String(next || "");
  if (!chunk) return prev;
  const combined = prev ? `${prev}\n${chunk}` : chunk;
  return combined.length <= maxChars ? combined : combined.slice(-maxChars);
}

function resolveStreamPlatform(opts = {}) {
  const rawPlatform = String(opts?.workerPlatform || "").trim().toLowerCase();
  const rawCliKey = String(opts?.cliKey || "").trim().toLowerCase();
  const workerPlatform =
    rawPlatform === "claude"
      ? "claude-code"
      : (rawPlatform || (rawCliKey === "claude" ? "claude-code" : (rawCliKey === "codex" ? "codex" : "")));
  const isStrictPlatform = workerPlatform === "claude-code" || workerPlatform === "codex";
  const explicitNonClaude = Boolean(
    (rawPlatform && rawPlatform !== "claude-code" && rawPlatform !== "claude") ||
    (!rawPlatform && rawCliKey && rawCliKey !== "claude")
  );
  return { workerPlatform, isStrictPlatform, explicitNonClaude };
}

export function isForeignStrictFrame(workerPlatform, c) {
  const normPlatform = workerPlatform === "claude" ? "claude-code" : workerPlatform;
  const isForeignGenericFrame =
    c.rawType === "completion" ||
    c.rawType === "run_result" ||
    c.rawType === "say" ||
    c.rawType === "message_end" ||
    c.rawType === "message_update" ||
    c.rawType === "tool_execution_start" ||
    c.rawType === "tool_execution_end" ||
    c.rawType === "message" ||
    c.rawType === "text" ||
    c.rawType === "delta" ||
    c.rawType === "response_delta";
  if (normPlatform === "codex") {
    return c.rawType === "result" || c.isClaudeSig || isForeignGenericFrame || c.rawType === "assistant";
  }
  if (normPlatform === "claude-code") {
    return (
      isForeignGenericFrame ||
      c.rawType === "thread.started" ||
      c.rawType === "turn.started" ||
      c.rawType === "turn.completed" ||
      c.rawType === "turn.failed" ||
      c.rawType === "item.started" ||
      c.rawType === "item.updated" ||
      c.rawType === "item.completed" ||
      c.resultKind === "codex_final_answer" ||
      c.resultKind === "codex_agent_message"
    );
  }
  return false;
}

function boundErrorMetaForStream(meta) {
  if (!meta) return null;
  const out = {};
  if (meta.codex_error_info) out.codex_error_info = meta.codex_error_info;
  const boundedReset = normalizeBoundedResetsAt(meta.resets_at);
  if (boundedReset !== undefined) out.resets_at = boundedReset;
  if (meta.subtype) out.subtype = meta.subtype;
  if (meta.assistant_error) out.assistant_error = meta.assistant_error;
  return Object.keys(out).length > 0 ? out : null;
}

// 统一流式状态机：retainDetails=true 供 parseEventList 完整解析；
// retainDetails=false 供 DeviceDaemon / AgentDaemon / WarmWorkerPool 直接作为每轮唯一权威判定：
// 不保存原始帧与工具明细，仅保留有界正式终稿（默认 <=1MiB）、usage、会话归属、错误与安全进度。
export function createEventStreamState(opts = {}) {
  const retainDetails = opts?.retainDetails !== false;
  const hasReceiptSchema = Boolean(opts?.hasReceiptSchema);
  const outputMode = String(opts?.outputMode || "jsonl").trim().toLowerCase() || "jsonl";
  const strictStream = isStrictCliStream({
    outputMode,
    workerPlatform: opts?.workerPlatform,
    cliKey: opts?.cliKey,
  });
  const { workerPlatform, isStrictPlatform, explicitNonClaude } = resolveStreamPlatform(opts);
  const strictFinalOnly = Boolean(opts?.strictFinalOnly);
  const maxLineBytes = Math.max(1024, Math.trunc(Number(opts?.maxLineBytes) || DEFAULT_STREAM_MAX_LINE_BYTES));
  const enforceFinalLimit = strictStream && !retainDetails;
  const maxFinalBytes = enforceFinalLimit
    ? Math.max(1024, Math.trunc(Number(opts?.maxFinalBytes) || DEFAULT_STREAM_MAX_FINAL_BYTES))
    : Infinity;
  const expectedSessionId = String(opts?.expectedSessionId || "").trim();
  const expectedSessionLower = expectedSessionId.toLowerCase();
  const exactLegacyStaleNotice = expectedSessionLower
    ? `no conversation found with session id: ${expectedSessionLower}`
    : "";
  const onParsedEvent = typeof opts?.onParsedEvent === "function" ? opts.onParsedEvent : null;
  const onStreamTaint = typeof opts?.onStreamTaint === "function" ? opts.onStreamTaint : null;
  const notifyParsedEvent = (ev, classified, meta = null) => {
    if (!onParsedEvent) return;
    try { onParsedEvent(ev, classified, meta); } catch {}
  };
  const notifyStreamTaint = (reason) => {
    if (!onStreamTaint) return;
    try { onStreamTaint(reason); } catch {}
  };
  let curLineSoftOversized = false;

  let sessionId = "";
  let runId = "";
  let actualModel = "";
  let threadLink = "";
  let finalResultText = "";
  let hasExplicitResultFrame = false;
  let hasCleanExplicitResult = false;
  let structuredOutputValue;
  let hasStructuredOutputValue = false;
  let itemErrorFallback = "";
  let fatalErrorText = "";
  let errorMeta = null;
  let sawFatalError = false;
  let sawNonReconnectError = false;
  let sawRecoverableReconnectError = false;
  let isError = false;
  let sawTool = false;
  let sawStageOutput = false;
  let sawValidEvent = false;
  let sawAnyLine = false;
  let sawNonEmptyLine = false;
  let corruptJsonl = false;
  let sawLineOverflow = false;
  let sawSoftLineOverflow = false;
  let sawFinalOverflow = false;
  let sawFinalEvicted = false;
  let bytesFromFinal = -1;
  let resetBytesFromFinalThisEvent = false;
  let sawExactStaleNotice = false;
  let sawStaleErrorResult = false;
  let sawDisqualifyingStaleEvent = false;
  const toolTraces = retainDetails ? [] : null;
  const events = retainDetails ? [] : null;
  let sawClaudeStream = workerPlatform === "claude-code";
  let sawCodexStreamSig = workerPlatform === "codex";
  let sawPhasedCodexMessage = false;
  let hasCodexFinalAnswer = false;
  let codexFinalAnswerText = "";
  let sawTurnStarted = false;
  let sawTurnCompleted = false;
  let sawAnyTurnCompleted = false;
  let sawPostCompleteActivity = false;
  let sawStaleTurn = false;
  let lateFinalAnswer = false;
  let mixedProtocol = false;
  let hasLegacyCodexTurnText = false;
  let hasLegacyCodexCompletedTurn = false;
  let legacyCodexTurnLast = "";
  let legacyCodexCompletedText = "";
  let legacyCodexCompletedBytes = 0;
  let boundedStageText = "";
  const stageChunks = retainDetails ? [] : null;
  const messageChunks = retainDetails ? [] : null;
  const deltaChunks = retainDetails ? [] : null;

  // 区分同轮中间 usage 与 Claude 权威 result.usage：避免 Claude 同轮顶层分片与终帧重复叠加，同时完整保留 OpenCode/Codex/Pi/Droid 计费逻辑。
  let committedUsage = null;
  let turnIntermediateUsage = null;

  const fitsFinalLimit = (text) => {
    if (!enforceFinalLimit) return true;
    return Buffer.byteLength(String(text || ""), "utf8") <= maxFinalBytes;
  };
  const markFinalCandidateStart = () => {
    if (enforceFinalLimit) {
      bytesFromFinal = 0;
      resetBytesFromFinalThisEvent = true;
    }
  };
  const recordStageText = (text) => {
    if (!text) return;
    if (retainDetails) {
      stageChunks.push(text);
    } else {
      boundedStageText = appendBoundedStageText(boundedStageText, text, STREAM_STAGE_TEXT_MAX_CHARS);
    }
  };

  const makeLatchedErrorEvent = (c) => ({
    ...c,
    sessionId: "",
    runId: "",
    model: "",
    threadLink: "",
    progress: { stage: "error", detail: "error" },
    sawTool: false,
    toolTraces: [],
    phase: "",
    isNested: false,
    isError: true,
    isFatalError: true,
    isRecoverableError: false,
    isReconnectWarning: false,
    isCleanTerminalSuccess: false,
    latchedError: true,
    errorText: "",
    errorMeta: null,
    resultKind: c.resultKind === "claude_result" ? "claude_result" : "none",
    hasStructuredOutput: false,
    structuredOutput: undefined,
    text: "",
    itemErrorFallback: "",
    usage: null,
    totalCostUsd: undefined,
    usageScope: "none",
    ...(mixedProtocol ? { mixedProtocol: true } : {}),
    ...(corruptJsonl ? { corruptJsonl: true } : {}),
    ...(lateFinalAnswer ? { lateFinalAnswer: true } : {}),
    ...(sawLineOverflow || sawFinalOverflow ? { lineOverflow: true } : {}),
  });

  const pushEvent = (ev) => {
    resetBytesFromFinalThisEvent = false;
    const c = classifyStreamEvent(ev);
    if (!c) return null;
    sawValidEvent = true;
    const hasLatchedStrictFailure =
      strictStream &&
      (sawFatalError || mixedProtocol || lateFinalAnswer || sawLineOverflow || sawFinalOverflow || corruptJsonl);
    if (c.sawTool) {
      sawTool = true;
      sawDisqualifyingStaleEvent = true;
      if (retainDetails && !hasLatchedStrictFailure) appendToolTraces(toolTraces, c.toolTraces);
    }
    // 严格模式一旦锁存污染或致命错误，后续帧一律返回 error 进度且禁止覆盖结果、归属、计数或恢复 stale 判定。
    if (hasLatchedStrictFailure) {
      sawDisqualifyingStaleEvent = true;
      // 保留合法嵌套子代理工具迹象，避免误丢工具执行证据（仍保持 isError/latchedError 且禁主进度/归属/正文）。
      if (c.isNested && c.sawTool && c.progress && (c.progress.stage === "tool_use" || c.progress.stage === "tool_result")) {
        return {
          ...makeLatchedErrorEvent(c),
          isNested: true,
          sawTool: true,
          mixedProtocol: false,
          progress: sanitizeStrictProgress(c.rawType, c.progress),
        };
      }
      if (!c.isNested && isForeignStrictFrame(workerPlatform, c)) {
        mixedProtocol = true;
        notifyStreamTaint("mixed_protocol");
      }
      return makeLatchedErrorEvent(c);
    }
    if (retainDetails) events.push(ev);
    if (c.isClaudeSig && !explicitNonClaude) sawClaudeStream = true;
    // 嵌套子代理帧不得覆盖主会话归属、状态或终态；严格模式下同样过滤进度文案。
    if (c.isNested) {
      const nestedRet = strictStream && c.progress
        ? { ...c, progress: sanitizeStrictProgress(c.rawType, c.progress) }
        : c;
      notifyParsedEvent(ev, nestedRet, curLineSoftOversized ? { softOversized: true } : null);
      return nestedRet;
    }

    // 严格单平台模式下禁止混用其他平台的协议帧或通用终帧（completion/run_result 等），避免劫持终态、覆盖结果、更新归属或泄露原文。
    if (isForeignStrictFrame(workerPlatform, c)) {
      mixedProtocol = true;
      sawDisqualifyingStaleEvent = true;
      notifyStreamTaint("mixed_protocol");
      return {
        ...c,
        sessionId: "",
        runId: "",
        model: "",
        threadLink: "",
        progress: null,
        sawTool: false,
        toolTraces: [],
        phase: "",
        isError: false,
        isFatalError: false,
        isRecoverableError: false,
        isReconnectWarning: false,
        isCleanTerminalSuccess: false,
        errorText: "",
        errorMeta: null,
        resultKind: "none",
        hasStructuredOutput: false,
        structuredOutput: undefined,
        text: "",
        itemErrorFallback: "",
        usage: null,
        totalCostUsd: undefined,
        usageScope: "none",
        mixedProtocol: true,
      };
    }

    // 严格模式下仅允许受信任的原生主事件更新 session/run/model/threadLink，阻断 stats/progress/session/未知帧劫持归属。
    const trustedOwnership = !strictStream || isTrustedStrictPrimaryEvent(workerPlatform, c.rawType, ev);
    const effSessionId = trustedOwnership
      ? (strictStream ? pickStrictSessionId(workerPlatform, ev) : c.sessionId)
      : "";
    const effRunId = trustedOwnership ? c.runId : "";
    const effModel = trustedOwnership ? c.model : "";
    const effThreadLink = trustedOwnership ? c.threadLink : "";
    const effProgress = strictStream
      ? (c.rawType === "session" ? null : sanitizeStrictProgress(c.rawType, c.progress))
      : c.progress;
    const safeEvent =
      strictStream
        ? {
            ...c,
            sessionId: effSessionId,
            runId: effRunId,
            model: effModel,
            threadLink: effThreadLink,
            progress: effProgress,
          }
        : c;

    if (workerPlatform === "claude-code" && exactLegacyStaleNotice) {
      if (effSessionId && effSessionId !== expectedSessionId) {
        sawDisqualifyingStaleEvent = true;
      }
      if (c.resultKind === "claude_result") {
        const subLower = String(ev?.subtype || "").trim().toLowerCase();
        const isExplicitErrorResult = ev?.is_error === true || subLower === "error" || subLower.startsWith("error_");
        if (!c.isError || !isExplicitErrorResult) {
          sawDisqualifyingStaleEvent = true;
        } else {
          sawStaleErrorResult = true;
          const resultStr = String(c.text || "").trim();
          const rawErrors = extractErrorArray(ev?.errors);
          if (
            (resultStr && resultStr.toLowerCase() !== exactLegacyStaleNotice) ||
            rawErrors.some((item) => item.trim().toLowerCase() !== exactLegacyStaleNotice) ||
            (ev?.structured_output !== undefined && ev?.structured_output !== null)
          ) {
            sawDisqualifyingStaleEvent = true;
          }
        }
      } else if (c.resultKind === "assistant_message") {
        const txt = String(c.text || "").trim();
        if (txt) {
          if (txt.toLowerCase() !== exactLegacyStaleNotice) sawDisqualifyingStaleEvent = true;
          else sawExactStaleNotice = true;
        }
      } else if (
        (c.resultKind === "delta" ||
          c.resultKind === "codex_final_answer" ||
          c.resultKind === "codex_agent_message" ||
          c.resultKind === "completion" ||
          c.resultKind === "run_result") &&
        String(c.text || "").trim()
      ) {
        sawDisqualifyingStaleEvent = true;
      }
    }

    const isStageCandidate =
      c.phase === "commentary" ||
      c.phase === "unknown" ||
      (!c.isError &&
        (c.resultKind === "assistant_message" ||
          c.resultKind === "codex_final_answer" ||
          c.resultKind === "codex_agent_message" ||
          c.resultKind === "delta" ||
          c.resultKind === "claude_result") &&
        String(c.text || "").trim());
    if (isStageCandidate) {
      // 旧版 Claude 过期会话的首帧缺失提示不计为业务阶段输出，避免误拦截无副作用 stale_session 恢复。
      const isExactStaleNotice =
        workerPlatform === "claude-code" &&
        Boolean(exactLegacyStaleNotice) &&
        c.resultKind === "assistant_message" &&
        String(c.text || "").trim().toLowerCase() === exactLegacyStaleNotice;
      if (!isExactStaleNotice) sawStageOutput = true;
    }

    if (effSessionId) sessionId = retainDetails ? effSessionId : effSessionId.slice(0, 256);
    if (effRunId) runId = retainDetails ? effRunId : effRunId.slice(0, 256);
    if (effModel) actualModel = retainDetails ? effModel : effModel.slice(0, 160);
    if (effThreadLink) threadLink = retainDetails ? effThreadLink : effThreadLink.slice(0, 512);

    if (
      c.rawType === "thread.started" ||
      c.rawType === "turn.started" ||
      c.rawType === "turn.completed" ||
      c.rawType === "turn.failed" ||
      c.rawType === "item.started" ||
      c.rawType === "item.updated" ||
      c.rawType === "item.completed"
    ) {
      sawCodexStreamSig = true;
    }

    if (c.rawType === "turn.started") {
      // 新一轮开始清空上一轮终态候选，但不清除已锁存的 lateFinalAnswer 协议违规（真独立执行使用新状态实例）。
      sawTurnStarted = true;
      sawTurnCompleted = false;
      sawAnyTurnCompleted = false;
      sawPostCompleteActivity = false;
      sawStaleTurn = true;
      sawPhasedCodexMessage = false;
      hasCodexFinalAnswer = false;
      codexFinalAnswerText = "";
      hasLegacyCodexTurnText = false;
      hasLegacyCodexCompletedTurn = false;
      legacyCodexTurnLast = "";
      legacyCodexCompletedText = "";
      legacyCodexCompletedBytes = 0;
      hasExplicitResultFrame = false;
      hasCleanExplicitResult = false;
      finalResultText = "";
      hasStructuredOutputValue = false;
      structuredOutputValue = undefined;
      bytesFromFinal = -1;
      sawFinalEvicted = false;
      if (sawRecoverableReconnectError && !sawFatalError && !sawNonReconnectError) {
        sawRecoverableReconnectError = false;
        isError = false;
        fatalErrorText = "";
        errorMeta = null;
      }
      notifyParsedEvent(ev, safeEvent, curLineSoftOversized ? { softOversized: true } : null);
      return safeEvent;
    }

    if (c.rawType === "turn.completed") {
      sawAnyTurnCompleted = true;
      if (hasLegacyCodexTurnText) {
        hasLegacyCodexCompletedTurn = true;
        hasLegacyCodexTurnText = false;
        if (legacyCodexTurnLast) {
          const piece = legacyCodexCompletedText ? `\n${legacyCodexTurnLast}` : legacyCodexTurnLast;
          const pieceBytes = enforceFinalLimit ? Buffer.byteLength(piece, "utf8") : 0;
          if (enforceFinalLimit && legacyCodexCompletedBytes + pieceBytes > maxFinalBytes) {
            sawFinalOverflow = true;
            notifyStreamTaint("final_overflow");
            legacyCodexCompletedText = "";
            legacyCodexCompletedBytes = 0;
          } else {
            legacyCodexCompletedText += piece;
            legacyCodexCompletedBytes += pieceBytes;
          }
          legacyCodexTurnLast = "";
        }
        sawPostCompleteActivity = false;
        sawTurnCompleted = true;
        sawStaleTurn = false;
        markFinalCandidateStart();
      } else if (!sawPostCompleteActivity) {
        sawTurnCompleted = true;
        sawStaleTurn = false;
        if (hasCodexFinalAnswer) markFinalCandidateStart();
      }
      // 仅当未出现 turn.failed 或非重连真错误，且本次 turn.completed 未被无效后续活动污染时，才清除中途可恢复重连提示。
      if (!sawPostCompleteActivity && sawRecoverableReconnectError && !sawFatalError && !sawNonReconnectError) {
        sawRecoverableReconnectError = false;
        isError = false;
        fatalErrorText = "";
        errorMeta = null;
      }
    }

    // turn.completed 后若又收到非嵌套 Codex 工具 item 且没有新的合法完成，撤销旧轮完成态防止交付旧轮结果。
    if (
      (sawTurnCompleted || sawAnyTurnCompleted) &&
      c.sawTool &&
      (c.rawType === "item.started" || c.rawType === "item.updated" || c.rawType === "item.completed")
    ) {
      sawTurnCompleted = false;
      sawStaleTurn = true;
      sawPostCompleteActivity = true;
      hasCodexFinalAnswer = false;
      codexFinalAnswerText = "";
      bytesFromFinal = -1;
    }

    if (c.isFatalError) {
      isError = true;
      sawFatalError = true;
      sawRecoverableReconnectError = false;
      if (c.errorText) {
        fatalErrorText = retainDetails ? c.errorText : c.errorText.slice(0, STREAM_ERROR_TEXT_MAX_CHARS);
      }
      if (c.errorMeta) {
        const nextMeta = retainDetails ? c.errorMeta : boundErrorMetaForStream(c.errorMeta);
        if (nextMeta) errorMeta = mergeErrorMeta(errorMeta, nextMeta);
      }
    } else if (c.isRecoverableError) {
      isError = true;
      if (c.isReconnectWarning) {
        if (!sawFatalError && !sawNonReconnectError) sawRecoverableReconnectError = true;
      } else {
        sawNonReconnectError = true;
        sawRecoverableReconnectError = false;
      }
      if (c.errorText && !sawFatalError) {
        fatalErrorText = retainDetails ? c.errorText : c.errorText.slice(0, STREAM_ERROR_TEXT_MAX_CHARS);
      }
      if (c.errorMeta && !sawFatalError) {
        const nextMeta = retainDetails ? c.errorMeta : boundErrorMetaForStream(c.errorMeta);
        if (nextMeta) errorMeta = mergeErrorMeta(errorMeta, nextMeta);
      }
    } else if (c.isCleanTerminalSuccess && !sawFatalError) {
      // 保留原有语义：终态 result/completion 明确无错时，清除中途可恢复的瞬态 error 警告。
      isError = false;
      sawRecoverableReconnectError = false;
      sawNonReconnectError = false;
      fatalErrorText = "";
      errorMeta = null;
    }

    if (c.resultKind === "claude_result") {
      hasExplicitResultFrame = true;
      if (!c.isError && !sawFatalError) {
        if (!sawClaudeStream || c.isCleanTerminalSuccess) {
          hasCleanExplicitResult = true;
        }
        const rawResultText = c.text;
        const hasNonEmptyResult = Boolean(String(rawResultText || "").trim());
        const needStructured = c.hasStructuredOutput && (retainDetails || hasReceiptSchema || !hasNonEmptyResult);
        const structuredText = needStructured ? formatStructuredOutputValue(c.structuredOutput) : "";
        if (c.hasStructuredOutput && needStructured) {
          if (!fitsFinalLimit(structuredText)) {
            sawFinalOverflow = true;
            notifyStreamTaint("final_overflow");
            hasStructuredOutputValue = false;
            structuredOutputValue = undefined;
            finalResultText = "";
          } else {
            hasStructuredOutputValue = true;
            structuredOutputValue = c.structuredOutput;
          }
        }
        if (!sawFinalOverflow) {
          if (hasReceiptSchema && structuredText) {
            finalResultText = structuredText;
            markFinalCandidateStart();
          } else if (hasNonEmptyResult) {
            if (!fitsFinalLimit(rawResultText)) {
              sawFinalOverflow = true;
              notifyStreamTaint("final_overflow");
              finalResultText = "";
            } else {
              finalResultText = rawResultText;
              markFinalCandidateStart();
            }
          } else if (structuredText) {
            finalResultText = structuredText;
            markFinalCandidateStart();
          } else if (c.rawType === "result" && ev.result !== undefined) {
            finalResultText = "";
            markFinalCandidateStart();
          }
        }
      }
    } else if (!isStrictPlatform && (c.resultKind === "completion" || c.resultKind === "run_result")) {
      hasExplicitResultFrame = true;
      if (!c.isError && !sawFatalError) {
        hasCleanExplicitResult = true;
        if (retainDetails) finalResultText = c.text;
      }
    } else if (c.resultKind === "codex_final_answer") {
      if ((sawTurnCompleted || sawAnyTurnCompleted) && (workerPlatform === "codex" || strictFinalOnly)) {
        // turn.completed 之后才到达的 final_answer 视为异常乱序终态，不得交付。
        lateFinalAnswer = true;
        notifyStreamTaint("late_final_answer");
        return strictStream
          ? { ...safeEvent, progress: { stage: "error", detail: "error" }, isError: true, lateFinalAnswer: true }
          : safeEvent;
      }
      sawPhasedCodexMessage = true;
      const nonEmptyFinal = Boolean(String(c.text || "").trim());
      hasCodexFinalAnswer = nonEmptyFinal;
      if (nonEmptyFinal) {
        if (!fitsFinalLimit(c.text)) {
          sawFinalOverflow = true;
          notifyStreamTaint("final_overflow");
          codexFinalAnswerText = "";
        } else {
          codexFinalAnswerText = c.text;
          markFinalCandidateStart();
        }
      } else {
        codexFinalAnswerText = "";
      }
    } else if (c.phase === "commentary") {
      // commentary 永不进入正式回执，仅留作异常退出的局部检查点阶段摘录（非保留模式限尾 4000 字符）。
      sawPhasedCodexMessage = true;
      if (c.text) recordStageText(c.text);
      if (sawTurnCompleted || sawAnyTurnCompleted) {
        sawTurnCompleted = false;
        sawStaleTurn = true;
        sawPostCompleteActivity = true;
        hasCodexFinalAnswer = false;
        codexFinalAnswerText = "";
        bytesFromFinal = -1;
      }
    } else if (c.phase === "unknown") {
      sawPhasedCodexMessage = true;
      if (sawTurnCompleted || sawAnyTurnCompleted) {
        sawTurnCompleted = false;
        sawStaleTurn = true;
        sawPostCompleteActivity = true;
        hasCodexFinalAnswer = false;
        codexFinalAnswerText = "";
        bytesFromFinal = -1;
      }
    } else if (c.resultKind === "codex_agent_message") {
      if ((sawTurnCompleted || sawAnyTurnCompleted) && workerPlatform === "codex" && (sawTurnStarted || sawPhasedCodexMessage)) {
        lateFinalAnswer = true;
        notifyStreamTaint("late_final_answer");
        return strictStream
          ? { ...safeEvent, progress: { stage: "error", detail: "error" }, isError: true, lateFinalAnswer: true }
          : safeEvent;
      }
      // 无 turn.started 且无 phase 的老版 Codex 多轮流：新消息到达后清除已完成标记，防止末轮缺 turn.completed 时放行旧轮结果。
      sawTurnCompleted = false;
      bytesFromFinal = -1;
      hasLegacyCodexTurnText = Boolean(c.text);
      if (c.text) {
        if (!fitsFinalLimit(c.text)) {
          sawFinalOverflow = true;
          notifyStreamTaint("final_overflow");
          legacyCodexTurnLast = "";
        } else {
          legacyCodexTurnLast = c.text;
        }
        recordStageText(c.text);
      } else {
        legacyCodexTurnLast = "";
      }
    } else if (c.resultKind === "item_error_warning") {
      if (c.itemErrorFallback) {
        itemErrorFallback = retainDetails
          ? c.itemErrorFallback
          : c.itemErrorFallback.slice(0, STREAM_ERROR_TEXT_MAX_CHARS);
      }
    } else if (c.resultKind === "assistant_message") {
      if (retainDetails) {
        messageChunks.push(c.text);
      }
      recordStageText(c.text);
    } else if (c.resultKind === "delta") {
      if (retainDetails) deltaChunks.push(c.text);
    }

    if (c.usage || c.totalCostUsd !== undefined) {
      const nextUsage = retainDetails ? c.usage : sanitizeUsageForStream(c.usage);
      const nextCost =
        typeof c.totalCostUsd === "number" && Number.isFinite(c.totalCostUsd)
          ? c.totalCostUsd
          : (retainDetails ? c.totalCostUsd : undefined);
      if (nextUsage || nextCost !== undefined) {
        if (c.usageScope === "authoritative" && sawClaudeStream) {
          if (nextUsage) {
            // Claude 权威 result.usage 覆盖同轮中间顶层分片，避免 20/8 翻倍成 40/16；跨 result 轮次正常累加。
            committedUsage = mergeUsageRecord(committedUsage, nextUsage, nextCost, { sumCost: true });
          } else {
            committedUsage = mergeUsageRecord(committedUsage, turnIntermediateUsage, nextCost, { sumCost: true });
          }
          turnIntermediateUsage = null;
        } else {
          // 非 Claude CLI（如 OpenCode step_finish + result）严格保留原有累加计费语义。
          turnIntermediateUsage = mergeUsageRecord(turnIntermediateUsage, nextUsage, nextCost);
        }
      }
    }
    const effSafeEvent =
      strictStream && (sawFatalError || mixedProtocol || lateFinalAnswer || sawLineOverflow || sawFinalOverflow || corruptJsonl)
        ? { ...safeEvent, progress: { stage: "error", detail: "error" } }
        : safeEvent;
    notifyParsedEvent(ev, effSafeEvent, curLineSoftOversized ? { softOversized: true } : null);
    return effSafeEvent;
  };

  const computeHasFinalResult = () => {
    const hasProtocolCorruption = mixedProtocol || lateFinalAnswer || sawLineOverflow || sawFinalOverflow;
    const requireCodexTurnCompleted = workerPlatform === "codex" || strictFinalOnly;
    const hasIncompleteLegacyTurn = hasLegacyCodexTurnText && requireCodexTurnCompleted;
    const hasCodexLegacyResult =
      !hasProtocolCorruption &&
      !sawFinalEvicted &&
      !sawPhasedCodexMessage &&
      !sawPostCompleteActivity &&
      !isError &&
      !sawFatalError &&
      !hasIncompleteLegacyTurn &&
      (hasLegacyCodexCompletedTurn || (!requireCodexTurnCompleted && hasLegacyCodexTurnText));
    return {
      hasProtocolCorruption,
      requireCodexTurnCompleted,
      hasCodexLegacyResult,
      hasFinalResult: Boolean(
        !hasProtocolCorruption &&
          !sawFinalEvicted &&
          !sawPostCompleteActivity &&
          !isError &&
          !sawFatalError &&
          (hasCleanExplicitResult ||
            (hasCodexFinalAnswer && (!sawCodexStreamSig || sawTurnCompleted)) ||
            hasCodexLegacyResult)
      ),
    };
  };

  const hasStrictCorruptJsonl = () => Boolean(corruptJsonl && (sawValidEvent || !strictStream));
  const isLegacyClaudeStale = () =>
    Boolean(
      workerPlatform === "claude-code" &&
      exactLegacyStaleNotice &&
      sawExactStaleNotice &&
      sawStaleErrorResult &&
      !sawDisqualifyingStaleEvent &&
      !sawTool &&
      !mixedProtocol &&
      !lateFinalAnswer &&
      !sawLineOverflow &&
      !sawFinalOverflow &&
      !corruptJsonl
    );

  return {
    isStrict: strictStream,
    pushEvent,
    pushLine(line, meta = null) {
      const rawLine = String(line ?? "");
      sawAnyLine = true;
      const s = rawLine.trim();
      if (!s) return null;
      sawNonEmptyLine = true;
      const lineSoftOversized = Boolean(strictStream && rawLine.length > DEFAULT_STREAM_MAX_LINE_BYTES);
      if (lineSoftOversized) {
        sawSoftLineOverflow = true;
      }
      if (meta?.truncated === true) {
        if (strictStream) {
          sawLineOverflow = true;
          notifyStreamTaint("line_overflow");
        }
        return null;
      }
      const ev = s[0] === "{" ? tryParseJson(s) : null;
      if (isPlainJsonObject(ev)) {
        curLineSoftOversized = lineSoftOversized;
        let res;
        try {
          res = pushEvent(ev);
        } finally {
          curLineSoftOversized = false;
        }
        if (enforceFinalLimit && bytesFromFinal >= 0 && !resetBytesFromFinalThisEvent) {
          bytesFromFinal += Buffer.byteLength(rawLine, "utf8") + 1;
          if (bytesFromFinal > maxFinalBytes) sawFinalEvicted = true;
        }
        return res;
      }
      // 包装器只透传 line 而丢弃 meta 时，达到硬上限且无法解析的半截行按硬溢出处理，
      // 避免把超硬上限损坏帧放过并误交付后续正常终帧。
      if (strictStream && meta?.truncated !== false && rawLine.length >= maxLineBytes) {
        sawLineOverflow = true;
        notifyStreamTaint("line_overflow");
        return null;
      }
      if (strictStream && isLikelyCorruptJsonLine(s)) {
        corruptJsonl = true;
        notifyStreamTaint("corrupt_jsonl");
      }
      return null;
    },
    markOverflow() {
      if (strictStream) {
        sawLineOverflow = true;
        notifyStreamTaint("line_overflow");
      }
    },
    snapshot() {
      const { hasProtocolCorruption, hasFinalResult } = computeHasFinalResult();
      const effectiveCorrupt = hasStrictCorruptJsonl();
      const hasCorruptOrProto = hasProtocolCorruption || effectiveCorrupt;
      return {
        isStrict: strictStream,
        sawAnyLine,
        sawNonEmptyLine,
        sawValidEvent,
        sawTool,
        sawStageOutput,
        sawLineOverflow,
        sawSoftLineOverflow,
        sawFinalOverflow,
        sawFinalEvicted,
        corruptJsonl: effectiveCorrupt,
        rawCorruptJsonl: corruptJsonl,
        mixedProtocol,
        lateFinalAnswer,
        isError: Boolean(isError || hasCorruptOrProto),
        sawFatalError,
        sawNonReconnectError,
        sawRecoverableReconnectError,
        sawPostCompleteActivity,
        sawStaleTurn: Boolean(sawStaleTurn && !sawTurnCompleted),
        hasFinalResult: hasCorruptOrProto ? false : hasFinalResult,
        sessionId,
        runId,
        actualModel,
        threadLink,
        errorText: fatalErrorText.trim(),
        errorMeta: errorMeta ? { ...errorMeta } : null,
      };
    },
    finalize() {
      const finalUsage =
        committedUsage || turnIntermediateUsage
          ? mergeUsageRecord(committedUsage, turnIntermediateUsage, undefined, { sumCost: true })
          : null;
      const { hasProtocolCorruption, hasCodexLegacyResult, hasFinalResult } = computeHasFinalResult();
      const effectiveCorrupt = hasStrictCorruptJsonl();
      const invalidJsonl = Boolean(strictStream && !retainDetails && sawNonEmptyLine && !sawValidEvent && !sawLineOverflow && !sawFinalOverflow && !effectiveCorrupt);
      const anyCorruption = Boolean(hasProtocolCorruption || effectiveCorrupt || invalidJsonl);
      const effectiveIsError = Boolean(isError || anyCorruption);
      const finalHasResult = anyCorruption ? false : hasFinalResult;
      let codexText = "";
      if (
        !anyCorruption &&
        !sawFinalEvicted &&
        !sawPostCompleteActivity &&
        codexFinalAnswerText.trim() &&
        (!strictFinalOnly || sawTurnCompleted || !sawCodexStreamSig)
      ) {
        codexText = codexFinalAnswerText.trim();
      } else if (!anyCorruption && hasCodexLegacyResult) {
        codexText = legacyCodexCompletedText
          ? legacyCodexCompletedText.trim()
          : legacyCodexTurnLast.trim();
      }

      let extractedText = "";
      if (anyCorruption || sawFinalEvicted) {
        extractedText = "";
      } else if (effectiveIsError) {
        // 错误帧绝对优先：无文案时返回空串，绝不回退旧草稿、已完成正文或原始 JSONL。
        extractedText = fatalErrorText.trim();
      } else if (finalResultText.trim()) {
        extractedText = finalResultText.trim();
      } else if (codexText) {
        extractedText = codexText;
      } else if (hasExplicitResultFrame) {
        // 已收到主会话 result/completion 终帧但无正文时，仅允许使用 structured_output，严禁回退旧 assistant 草稿。
        extractedText = hasStructuredOutputValue ? formatStructuredOutputValue(structuredOutputValue).trim() : "";
      } else if (sawPhasedCodexMessage || sawCodexStreamSig || (sawStaleTurn && !sawTurnCompleted)) {
        // Codex 流未收到合法 final_answer 或旧版未收到 turn.completed 时，绝不把阶段/半截消息抬成交付正文。
        extractedText = itemErrorFallback.trim();
      } else if (sawClaudeStream) {
        // Claude stream-json 未收到主会话 result 终帧（如中途崩溃或截断）时，不将 assistant 草稿作为正式交付。
        extractedText = itemErrorFallback.trim();
      } else {
        extractedText =
          (messageChunks ? messageChunks.join("\n").trim() : "") ||
          (deltaChunks ? deltaChunks.join("").trim() : "") ||
          itemErrorFallback.trim();
      }

      const stageText = retainDetails ? stageChunks.join("\n").trim() : boundedStageText.trim();
      const hasExtractedText = Boolean(extractedText);
      const legacyStale = isLegacyClaudeStale();

      return {
        text: extractedText,
        sessionId,
        ...(runId ? { runId } : {}),
        actualModel,
        threadLink,
        usage: finalUsage,
        structured: retainDetails ? events : (sawValidEvent ? [] : null),
        isError: effectiveIsError,
        status: "",
        needsInput: false,
        hasExtractedText,
        sawTool,
        toolTraces: retainDetails ? toolTraces : [],
        hasFinalResult: finalHasResult,
        ...(sawLineOverflow || sawFinalOverflow ? { lineOverflow: true } : {}),
        ...(effectiveCorrupt ? { corruptJsonl: true } : {}),
        ...(invalidJsonl ? { invalidJsonl: true } : {}),
        ...(mixedProtocol ? { mixedProtocol: true } : {}),
        ...(lateFinalAnswer ? { lateFinalAnswer: true } : {}),
        ...(sawStaleTurn && !sawTurnCompleted ? { staleTurn: true } : {}),
        ...(hasStructuredOutputValue ? { structuredOutput: structuredOutputValue } : {}),
        ...(stageText ? { stageText } : {}),
        ...(errorMeta ? { errorMeta } : {}),
        ...(legacyStale ? { legacyClaudeStaleSession: true } : {}),
      };
    },
  };
}

// 严格 Claude/Codex 流单一权威终态裁决：
// 真实逐行事件流直接由 streamState.finalize() 给出唯一结果，原始 stdout 仅保留诊断（绝不再拿截断尾窗重解析拼接）。
// 无逐行事件的注入 runner 或完整的单对象美化 JSON/历史 JSON/其他 CLI 保持现有 parseCliOutput 路径。
export function resolveStrictStreamResult(streamState, res, parseOpts = {}) {
  if (!streamState || !streamState.isStrict) {
    return parseCliOutput(res?.stdout, res?.stderr, parseOpts);
  }
  if (res?.stdoutLineOverflow) {
    streamState.markOverflow();
  }
  const snap = streamState.snapshot();
  if (snap.sawValidEvent || snap.sawLineOverflow || snap.sawFinalOverflow || snap.sawSoftLineOverflow || Boolean(res?.stdoutTruncation)) {
    return streamState.finalize();
  }
  // 未看到任何有效 JSONL 事件、无溢出且无截断：交回 parseCliOutput 处理无流注入 runner、空输出或完整多行美化 JSON。
  return parseCliOutput(res?.stdout, res?.stderr, parseOpts);
}

function parseEventList(events, raw, opts = {}) {
  const state = createEventStreamState({ ...opts, retainDetails: true });
  for (const ev of events) state.pushEvent(ev);
  return state.finalize(raw);
}

const T3_WAITING_STDERR_RE = /\bThread\s+([A-Za-z0-9:._-]+)\s+is waiting for an answer/i;
const T3_WAITING_GENERIC_RE = /is waiting for an answer/i;

function extractWaitingThreadIdFromStderr(stderr) {
  const m = T3_WAITING_STDERR_RE.exec(String(stderr || ""));
  return m ? m[1] : "";
}

function appendHintWithinLimit(baseMsg, hint, maxLen = 1000) {
  const cleanHint = String(hint || "").trim();
  const cleanBase = String(baseMsg || "").trim();
  if (!cleanHint) return cleanBase.slice(0, maxLen);
  if (!cleanBase) return cleanHint.slice(0, maxLen);
  const full = `${cleanBase}\n${cleanHint}`;
  if (full.length <= maxLen) return full;
  const budget = maxLen - cleanHint.length - 2; // 预留 \n 与 …
  if (budget <= 0) return cleanHint.slice(0, maxLen);
  return `${cleanBase.slice(0, budget)}…\n${cleanHint}`;
}

// 敏感键名正则严格两层架构（数学上保证零基线回归）：
// - Layer 1（BASE_CORE_* + Cookie + 中文规则）：100% 完整执行原基线 HEAD 全部脱敏规则，零缩窄、零让路、零新增豁免；
// - Layer 2（EXT_* + 转义引号扫描 + 字面 \n/\r/\t 边界）：纯增量扩展 Issue #283 需求，嵌套键名让路严格只认无自定义前缀的 BUILTIN_NESTED_KEY_RE。
// 保持 authorization 在 auth 之前、*_token 在 session 之前，不误伤 token_count / password_policy / api_key_id / session_timeout / auth_mode / author / oauth / sidebar 等非凭据键。
const BASE_PREFIX = String.raw`(?:[A-Za-z0-9]{1,24}[_-]){0,6}`;
const EXT_ONLY_PREFIX = String.raw`(?:_{1,2}|--)(?:[A-Za-z0-9]{1,24}[_-]){0,6}`;
const ALL_PREFIX = String.raw`(?:_{1,2}|--)?(?:[A-Za-z0-9]{1,24}[_-]){0,6}`;
const CORE_BODY = String.raw`api[_-]?key|access[_-]?key(?:[_-]?id)?|secret(?:[_-](?:access[_-]?)?key|[_-]?token|[_-]?value)?|password|passwd|private[_-]?key|(?:access|auth|refresh|session|api|bearer|client)[_-]?token|token|authorization|(?:set[_-])?cookie`;
const SESSION_BODY = String.raw`(?:j|php)?session(?:[_-]?id)?|(?:php)?sess[_-]?id|sid|auth`;
const BASE_CORE_KEY_INNER = `${BASE_PREFIX}(?:${CORE_BODY})`;
const EXT_KEY_INNER = `(?:${EXT_ONLY_PREFIX}(?:${CORE_BODY})|${ALL_PREFIX}(?:${SESSION_BODY}))`;
const ALL_KEY_INNER = `${ALL_PREFIX}(?:${CORE_BODY}|${SESSION_BODY})`;
// 严格内置嵌套键名白名单：禁止任意自定义前缀，防止 Summer2024-secret / my-service-token / Zq9x-Kf3L-sid 等被误判为嵌套键名。
const BUILTIN_NESTED_KEY_RE = /^(?:(?:x[-_]|__host-|__secure-|_|--)?(?:api[_-]?key|access[_-]?key(?:[_-]?id)?|secret(?:[_-](?:access[_-]?)?key|[_-]?token|[_-]?value)?|password|passwd|private[_-]?key|(?:access|auth|refresh|session|api|bearer|client)[_-]?token|token|authorization|(?:set[_-])?cookie|(?:j|php)?session(?:[_-]?id)?|(?:php)?sess[_-]?id|sid|auth)|(?:数据库|登录|管理|接口|访问|鉴权|服务|用户|账号|账户)?(?:密码|口令|令牌|密钥))$/i;

// Layer 1：与 HEAD 完全一致的核心键正则（无 (?<=\\[nrt])、无让路、无缩窄）。
const BASE_CORE_KEY_SRC = String.raw`(?<![A-Za-z0-9_-])(["']?${BASE_CORE_KEY_INNER}["']?)`;
const BASE_CORE_DQ_RE = new RegExp(`${BASE_CORE_KEY_SRC}(\\s*[:=：]\\s*)"([^"\\\\\\r\\n]*(?:\\\\.[^"\\\\\\r\\n]*)*)"`, "gi");
const BASE_CORE_SQ_RE = new RegExp(`${BASE_CORE_KEY_SRC}(\\s*[:=：]\\s*)'([^'\\\\\\r\\n]*(?:\\\\.[^'\\\\\\r\\n]*)*)'`, "gi");
const BASE_CORE_UNCLOSED_DQ_RE = new RegExp(`${BASE_CORE_KEY_SRC}(\\s*[:=：]\\s*)"([^"\\\\\\r\\n]*(?:\\\\.[^"\\\\\\r\\n]*)*\\\\?)$`, "gim");
const BASE_CORE_UNCLOSED_SQ_RE = new RegExp(`${BASE_CORE_KEY_SRC}(\\s*[:=：]\\s*)'([^'\\\\\\r\\n]*(?:\\\\.[^'\\\\\\r\\n]*)*\\\\?)$`, "gim");
const BASE_CORE_QUERY_RE = new RegExp(`([?&#])(${BASE_CORE_KEY_INNER})(\\s*=\\s*)([^\\s"',}&#]{8,})`, "gi");
const BASE_CORE_BARE_RE = new RegExp(`(?<![A-Za-z0-9_?&-])(["']?${BASE_CORE_KEY_INNER}["']?)(\\s*[:=：]\\s*)(?!\\[REDACTED\\]@)([^\\s"',}]{8,})`, "gi");

// Layer 2：纯增量边界与扩展规则（支持字面 \n/\r/\t 边界、# 锚点、转义引号与扩展会话类键）。
const SENSITIVE_KV_BOUNDARY = String.raw`(?:(?<![A-Za-z0-9_-])|(?<=\\[nrt]))`;
const SENSITIVE_KV_BARE_BOUNDARY = String.raw`(?:(?<![A-Za-z0-9_?&-])|(?<=\\[nrt]))`;
const ESC_NL_BOUNDARY = String.raw`(?<=\\[nrt])`;
const EXT_QUOTED_KEY_SRC = `(?:${SENSITIVE_KV_BOUNDARY}(["']?${EXT_KEY_INNER}["']?)|${ESC_NL_BOUNDARY}(["']?${BASE_CORE_KEY_INNER}["']?))`;
const EXT_DQ_RE = new RegExp(`${EXT_QUOTED_KEY_SRC}([ \\t]*[:=：][ \\t]*)"([^"\\\\\\r\\n]*(?:\\\\.[^"\\\\\\r\\n]*)*)"`, "gi");
const EXT_SQ_RE = new RegExp(`${EXT_QUOTED_KEY_SRC}([ \\t]*[:=：][ \\t]*)'([^'\\\\\\r\\n]*(?:\\\\.[^'\\\\\\r\\n]*)*)'`, "gi");
const EXT_UNCLOSED_DQ_RE = new RegExp(`${EXT_QUOTED_KEY_SRC}([ \\t]*[:=：][ \\t]*)"([^"\\\\\\r\\n]*(?:\\\\.[^"\\\\\\r\\n]*)*\\\\?)$`, "gim");
const EXT_UNCLOSED_SQ_RE = new RegExp(`${EXT_QUOTED_KEY_SRC}([ \\t]*[:=：][ \\t]*)'([^'\\\\\\r\\n]*(?:\\\\.[^'\\\\\\r\\n]*)*\\\\?)$`, "gim");
const EXT_QUERY_HEAD_RE = new RegExp(`([?&#])(${EXT_KEY_INNER})([ \\t]*=[ \\t]*)`, "gi");
const EXT_BARE_HEAD_RE = new RegExp(
  `(?:${SENSITIVE_KV_BARE_BOUNDARY}(["']?${EXT_KEY_INNER}["']?)|${ESC_NL_BOUNDARY}(["']?${BASE_CORE_KEY_INNER}["']?))([ \\t]*[:=：][ \\t]*)`,
  "gi"
);
// 转义引号 KV 扫描用的候选键名正则（零反斜杠量词，严格 O(n) 单遍扫描；中文置于最后确保幂等）。
const SENSITIVE_ESC_EN_KEY_RE = new RegExp(`${SENSITIVE_KV_BOUNDARY}(${ALL_KEY_INNER})`, "gi");
const SENSITIVE_ESC_ZH_KEY_RE = /((?:数据库|登录|管理|接口|访问|鉴权|服务|用户|账号|账户)?(?:密码|口令|令牌|密钥))/g;
// Layer 1：与 HEAD 完全一致的普通 Cookie 数组扫描（水平空白、单侧普通引号），
// 仅在无引号键配转义元素且 `]` 紧接合法外层结构（同行后续无 `=` 凭据）时保留外层转义结构。
const SENSITIVE_BASE_COOKIE_ARRAY_OPEN_RE =
  /(?<![A-Za-z0-9_-])(["']?(?:set[_-])?cookie["']?)([ \t]*:[ \t]*)\[/gi;
// Layer 2：转义键 Cookie 数组（如 {\"set-cookie\": [\"...\"]}、{\"set-cookie\":\n [\"...\"]}、头部截断 set-cookie\": [...]）。
const SENSITIVE_ESC_COOKIE_ARRAY_OPEN_RE =
  new RegExp(`${SENSITIVE_KV_BOUNDARY}((?:set[_-])?cookie)`, "gi");
const MAX_COOKIE_ARRAY_SCAN_LEN = 8192;

// 跳过真实空白与字面 JSON 换行/制表转义（如 \n / \\n / \r / \t），绝不吞掉值起始引号 \"。
function skipEscapedWhitespace(text, pos) {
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

// 校验候选键右侧引号：转义引号（kCloseBs >= 1）要求左侧对称或 keyStart === 0；
// Cookie 数组启用 allowUnpairedPlainQuote 时，无反斜杠的普通引号兼容单侧引号基线形态。
function matchKeyQuoteEnd(text, keyStart, keyEnd, { allowUnpairedPlainQuote = false } = {}) {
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

// 保护紧邻闭合引号前的转义反斜杠，避免 QUERY / BARE / Authorization 吞掉外层 JSON 转义引号的 `\`。
function splitTrailingQuoteEscape(val, fullStr, endOffset) {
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

const STD_URL_SCHEME_PREFIX_RE = /(?:^|[^A-Za-z0-9+.-]|(?<=\\[nrt]))(?:https?|wss?|grpc|redis|tcp|postgres(?:ql)?|mysql):\/\/$/i;
const URL_SCHEME_BODY_RE = /^[a-z][a-z0-9+.-]{0,15}$/i;
const URL_USERINFO_STOP_RE = /[\s/?#"'<>]/;

function hasUrlSchemePrefix(text, offset) {
  if (offset < 4 || text.slice(offset - 3, offset) !== "://") return false;
  const end = offset - 3;
  const startMin = Math.max(0, end - 16);
  for (let i = startMin; i < end; i += 1) {
    const ch = text[i];
    if (!((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z"))) continue;
    if (i > 0 && /[A-Za-z0-9_]/.test(text[i - 1])) continue;
    if (URL_SCHEME_BODY_RE.test(text.slice(i, end))) return true;
  }
  return false;
}

// 与 Layer 1 URL Basic Auth 规则对齐：若在 <scheme>://key: 内因停顿符截断而暴露出 <tail>@<host>，
// 首轮直接收口至最后一个有效 @ 之前，避免次轮被 URL Basic Auth 二次改写破坏幂等。
function extendToUrlUserinfoAt(text, offset, sep, startPos, noAtState) {
  if (sep !== ":" || startPos < noAtState.limit || !hasUrlSchemePrefix(text, offset)) return -1;
  let q = startPos;
  let lastAt = -1;
  let lastValidAt = -1;
  const len = text.length;
  while (q < len && !URL_USERINFO_STOP_RE.test(text[q])) {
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

function isStdUrlHostPort(str, offset, sep, core) {
  return (
    offset >= 6 &&
    STD_URL_SCHEME_PREFIX_RE.test(str.slice(Math.max(0, offset - 16), offset)) &&
    sep.trim() === ":" &&
    /^\d{1,5}(?:[/?#]|$)/.test(core)
  );
}

const STRICT_SCOPE_AFTER_DOUBLE_COLON_RE = /^:[A-Za-z_][A-Za-z0-9_:]*$/;
const STRICT_SCOPE_INNER_DOUBLE_COLON_RE = /^:[A-Za-z_][A-Za-z0-9_]*::[A-Za-z_]/;

function isStrictDoubleColonScope(text, offset, sep, core, endOffset) {
  return (
    sep === ":" &&
    core.startsWith(":") &&
    ((offset >= 2 &&
      text.slice(offset - 2, offset) === "::" &&
      STRICT_SCOPE_AFTER_DOUBLE_COLON_RE.test(core)) ||
      STRICT_SCOPE_INNER_DOUBLE_COLON_RE.test(core) ||
      (endOffset < text.length &&
        text[endOffset] === "(" &&
        STRICT_SCOPE_AFTER_DOUBLE_COLON_RE.test(core)))
  );
}

function trimTrailingPunctuation(s) {
  let end = s.length;
  while (end > 0) {
    const ch = s[end - 1];
    if (ch === "." || ch === "," || ch === "!" || ch === "?") end -= 1;
    else break;
  }
  return s.slice(0, end);
}

function skipHorizontalWs(text, pos) {
  let p = pos;
  while (p < text.length && (text[p] === " " || text[p] === "\t")) p += 1;
  return p;
}

function isFollowingKeySeparator(text, pos) {
  const p = skipHorizontalWs(text, pos);
  if (p >= text.length) return false;
  const ch = text[p];
  return ch === ":" || ch === "：" || (ch === "=" && text[p + 1] !== ">");
}

const EXT_QUERY_STOP_CHARS = new Set([
  '"', "'", ",", "}", "&", "#", ";", "|", "(", ")", "[", "]", "{", "<", ">",
]);
const EXT_BARE_STOP_CHARS = new Set([
  '"', "'", ",", "}", ";", "|", "(", ")", "[", "]", "{", "<", ">",
]);

// Layer 2 单遍 O(n) 值扫描：遇到空白、结构字符、竖线、非 ASCII 字符（含中文标点）停止；
// 已扫前段 >= 8 时在字面 \n/\r/\t 前截断，否则继续扫描以避免短前段漏脱敏。
function scanExtValue(text, valStart, isQuery) {
  const stopSet = isQuery ? EXT_QUERY_STOP_CHARS : EXT_BARE_STOP_CHARS;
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

// 单遍扫描转义数组 `[` 之后的平衡闭合 `]` 或外层浅引号截断位置。
function scanEscapedCookieArrayBody(text, scanStart, scanLimit, elemB, elemQ) {
  const isStdJsonLayer = (elemB & (elemB + 1)) === 0;
  const step = elemB + 1;
  let depth = 1;
  let closeIdx = -1;
  let outerStopIdx = -1;
  let inQuote = false;
  for (let i = scanStart; i < scanLimit; i += 1) {
    const ch = text[i];
    if (ch === elemQ) {
      // 裸引号属于更浅外层，立即停止以避免吞掉外层 JSON 结构。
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

// 从文本末尾倒推纯外层闭合符（空白与 } ] )）的起点，用于 O(1) 判定是否抵达外层尾端并避免长文本反复预扫描。
function findOuterClosingTailStart(text) {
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

// Layer 1 普通 Cookie 数组扫描：保持 HEAD 原版水平空白与引号语义（不跨真实换行），
// 避免在头规则/裸值规则前提前吞改 `cookie:\n[a=1];remember_me=...` 或 `Cookie:[\"\"]remember_me=...`。
function redactBaseCookieArrays(text) {
  if (!text || !text.includes("[")) return text;
  SENSITIVE_BASE_COOKIE_ARRAY_OPEN_RE.lastIndex = 0;
  let tailStart = -1;
  let out = "";
  let cursor = 0;
  let m;
  while ((m = SENSITIVE_BASE_COOKIE_ARRAY_OPEN_RE.exec(text)) !== null) {
    const openBracketIdx = m.index + m[0].length - 1;
    const scanStart = openBracketIdx + 1;
    const scanLimit = Math.min(text.length, scanStart + MAX_COOKIE_ARRAY_SCAN_LEN);

    // 仅当无引号键（如 `{"raw": "set-cookie: [\"a=...\"]"}`）首元素为转义引号，且闭合 `]` 或外层浅引号后
    // 直至全文末尾均仅为外层闭合结构时，走转义元素模式保护外层 JSON；其余一律走 HEAD 原版扫描确保零基线回归。
    let handledEscaped = false;
    let firstIdx = scanStart;
    while (
      firstIdx < scanLimit &&
      (text[firstIdx] === " " || text[firstIdx] === "\t" || text[firstIdx] === "\r" || text[firstIdx] === "\n")
    ) {
      firstIdx += 1;
    }
    if (firstIdx < scanLimit && text[firstIdx] === "\\") {
      if (tailStart < 0) tailStart = findOuterClosingTailStart(text);
      if (scanLimit + 1 >= tailStart) {
        let j = firstIdx;
        while (j < scanLimit && text[j] === "\\") j += 1;
        if (j < scanLimit && (text[j] === '"' || text[j] === "'")) {
          const elemB = j - firstIdx;
          const elemQ = text[j];
          const { closeIdx, outerStopIdx } = scanEscapedCookieArrayBody(text, scanStart, scanLimit, elemB, elemQ);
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
              SENSITIVE_BASE_COOKIE_ARRAY_OPEN_RE.lastIndex = endIdx;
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
            SENSITIVE_BASE_COOKIE_ARRAY_OPEN_RE.lastIndex = endIdx;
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
    SENSITIVE_BASE_COOKIE_ARRAY_OPEN_RE.lastIndex = endIdx;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

// Layer 2 转义键 Cookie 数组扫描：处理 `{\"set-cookie\": [\"...\"]}`、`{\\\"set-cookie\\\": [\\\"...\\\"]}`、
// `{\"set-cookie\":\n [\"...\"]}` 与头部截断 `set-cookie\": [...]`，保留外层合法 JSON。
function redactEscapedCookieArrays(text) {
  if (!text || !text.includes("[") || (!text.includes('\\"') && !text.includes("\\'"))) return text;
  SENSITIVE_ESC_COOKIE_ARRAY_OPEN_RE.lastIndex = 0;
  let out = "";
  let cursor = 0;
  let m;
  while ((m = SENSITIVE_ESC_COOKIE_ARRAY_OPEN_RE.exec(text)) !== null) {
    if (m.index < cursor) continue;
    const { endPos, kCloseBs, kQuote } = matchKeyQuoteEnd(text, m.index, m.index + m[0].length);
    if (kCloseBs < 1) continue;
    let p = skipEscapedWhitespace(text, endPos);
    if (p >= text.length || text[p] !== ":") {
      SENSITIVE_ESC_COOKIE_ARRAY_OPEN_RE.lastIndex = Math.max(SENSITIVE_ESC_COOKIE_ARRAY_OPEN_RE.lastIndex, p);
      continue;
    }
    p = skipEscapedWhitespace(text, p + 1);
    if (p >= text.length || text[p] !== "[") {
      SENSITIVE_ESC_COOKIE_ARRAY_OPEN_RE.lastIndex = Math.max(SENSITIVE_ESC_COOKIE_ARRAY_OPEN_RE.lastIndex, p);
      continue;
    }
    const openBracketIdx = p;
    const scanStart = openBracketIdx + 1;
    const scanLimit = Math.min(text.length, scanStart + MAX_COOKIE_ARRAY_SCAN_LEN);
    const elemB = kCloseBs;
    const elemQ = kQuote || '"';
    const { closeIdx, outerStopIdx } = scanEscapedCookieArrayBody(text, scanStart, scanLimit, elemB, elemQ);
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
    SENSITIVE_ESC_COOKIE_ARRAY_OPEN_RE.lastIndex = endIdx;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}
// HTTP Cookie / Set-Cookie 头专用规则：单遍扫描至行尾；跳过转义引号形态交由 Layer 2.1 精准处理并保持严格幂等。
const SENSITIVE_COOKIE_QUOTED_MULTI_RE =
  /(?<![A-Za-z0-9_"'`-])((?:set[_-])?cookie)([ \t]*:[ \t]*)(?=["'])([^\r\n]+)/gi;
const SENSITIVE_COOKIE_HEADER_RE =
  /(?<![A-Za-z0-9_"'`-])((?:set[_-])?cookie)([ \t]*:[ \t]*)(?!["'{[\r\n]|\[REDACTED\])([^\r\n]+)/gi;
const SENSITIVE_COOKIE_EQ_MULTI_RE =
  /(?<![A-Za-z0-9_-])((?:set[_-])?cookie)([ \t]*=[ \t]*)(?!\[REDACTED\])([^\r\n]+)/gi;
const IDENT_CALL_RE = /^[A-Za-z_$][A-Za-z_$]*$/;

// 中文敏感键名规则：不加英文词边界以便紧邻中文正文生效；支持中英文引号（含空格与未闭合）及 ASCII 裸值，
// 引号内限定为含字母数字的可打印 ASCII 凭据串并跳过 http(s) 链接，避免误伤常规中文自然语言说明。
const SENSITIVE_ZH_KEY_SRC = String.raw`(["']?(?:数据库|登录|管理|接口|访问|鉴权|服务|用户|账号|账户)?(?:密码|口令|令牌|密钥)["']?)`;
const SENSITIVE_ZH_DQ_RE = new RegExp(`${SENSITIVE_ZH_KEY_SRC}(\\s*[:=：]\\s*)"([^"\\\\\\r\\n]*(?:\\\\.[^"\\\\\\r\\n]*)*)"`, "g");
const SENSITIVE_ZH_SQ_RE = new RegExp(`${SENSITIVE_ZH_KEY_SRC}(\\s*[:=：]\\s*)'([^'\\\\\\r\\n]*(?:\\\\.[^'\\\\\\r\\n]*)*)'`, "g");
const SENSITIVE_ZH_CN_DQ_RE = new RegExp(`${SENSITIVE_ZH_KEY_SRC}(\\s*[:=：]\\s*)“([\\x20-\\x7e]*)”`, "g");
const SENSITIVE_ZH_CN_CORNER_RE = new RegExp(`${SENSITIVE_ZH_KEY_SRC}(\\s*[:=：]\\s*)「([\\x20-\\x7e]*)」`, "g");
const SENSITIVE_ZH_UNCLOSED_DQ_RE = new RegExp(`${SENSITIVE_ZH_KEY_SRC}(\\s*[:=：]\\s*)"([^"\\\\\\r\\n]*(?:\\\\.[^"\\\\\\r\\n]*)*\\\\?)$`, "gm");
const SENSITIVE_ZH_UNCLOSED_SQ_RE = new RegExp(`${SENSITIVE_ZH_KEY_SRC}(\\s*[:=：]\\s*)'([^'\\\\\\r\\n]*(?:\\\\.[^'\\\\\\r\\n]*)*\\\\?)$`, "gm");
const SENSITIVE_ZH_UNCLOSED_CN_DQ_RE = new RegExp(`${SENSITIVE_ZH_KEY_SRC}(\\s*[:=：]\\s*)“([\\x20-\\x7e]*)$`, "gm");
const SENSITIVE_ZH_UNCLOSED_CN_CORNER_RE = new RegExp(`${SENSITIVE_ZH_KEY_SRC}(\\s*[:=：]\\s*)「([\\x20-\\x7e]*)$`, "gm");
const SENSITIVE_ZH_BARE_RE = new RegExp(`${SENSITIVE_ZH_KEY_SRC}(\\s*[:=：]\\s*)(?!\\[REDACTED\\]@)([A-Za-z0-9._~+/=!@$%^*#:-]{8,})`, "g");
const ZH_QUOTED_SECRET_RE = /^[\x20-\x7e]{4,}$/;
const HTTP_URL_PREFIX_RE = /^https?:\/\//i;
const PLAIN_HTTP_URL_RE = /^https?:\/\/[^\s?#"'<>\\@]+$/i;
const NON_ASCII_CHAR_RE = /[^\x00-\x7f]/;
const ASCII_ALNUM_RE = /[A-Za-z0-9]/;
const STARTS_NON_PRINTABLE_ASCII_RE = /^[^\x21-\x7e]/;
const LEADING_PRINTABLE_ASCII_RE = /^([\x21-\x7e]+)/;
const PROSE_SESSION_AUTH_WORD_RE = /^[a-z]{8,15}$/;
const FILE_ID_EXACT_RE = /^[a-f0-9]{16,64}$/;
// 与 src/store/files.mjs 的 FILE_ID_RE / parseHubFileUri 保持严格一致（仅认小写 scheme 与小写 hex ID）。
const HUB_FILE_URI_EXACT_RE = /^hub:\/\/files\/[a-f0-9]{16,64}$/;

function isZhQuotedSecret(val) {
  const trimmed = String(val || "").trim();
  return (
    trimmed.length >= 4 &&
    ZH_QUOTED_SECRET_RE.test(val) &&
    /[A-Za-z0-9]/.test(trimmed) &&
    !HTTP_URL_PREFIX_RE.test(trimmed)
  );
}

// 仅对裸 session / auth 在非等号形态下放行纯无参 http(s) URL（无空白/?/#/@）与纯中文说明，不影响 sid / session_id / 带前缀键。
function shouldKeepProseSessionAuthQuoted(rawKey, sep, val) {
  if (rawKey !== "session" && rawKey !== "auth") return false;
  if (!sep.includes("=") && PLAIN_HTTP_URL_RE.test(val)) return true;
  if (NON_ASCII_CHAR_RE.test(val) && !ASCII_ALNUM_RE.test(val)) return true;
  return false;
}

// Layer 2 严格嵌套键名让路：只认无自定义前缀的 BUILTIN_NESTED_KEY_RE。
function isBuiltinNestedBareKey(text, core, valEnd) {
  if ((core.endsWith(":") || core.endsWith("=")) && BUILTIN_NESTED_KEY_RE.test(core.slice(0, -1))) {
    return true;
  }
  if (BUILTIN_NESTED_KEY_RE.test(core) && isFollowingKeySeparator(text, valEnd)) {
    return true;
  }
  return false;
}

function redactExtQuotedPass(text, re, quoteChar, closed) {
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
    if (closed && BUILTIN_NESTED_KEY_RE.test(val) && isFollowingKeySeparator(text, endOffset)) {
      re.lastIndex = offset + key.length + sep.length;
      continue;
    }
    if (val.length < 4) continue;
    const rawKey = key.replace(/^["']|["']$/g, "").toLowerCase();
    if (shouldKeepProseSessionAuthQuoted(rawKey, sep, val)) continue;
    out += text.slice(cursor, offset) + `${key}${sep}${quoteChar}[REDACTED]${closed ? quoteChar : ""}`;
    cursor = endOffset;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

function redactExtQuotedKV(text) {
  const step1 = redactExtQuotedPass(text, EXT_DQ_RE, '"', true);
  const step2 = redactExtQuotedPass(step1, EXT_SQ_RE, "'", true);
  const step3 = redactExtQuotedPass(step2, EXT_UNCLOSED_DQ_RE, '"', false);
  return redactExtQuotedPass(step3, EXT_UNCLOSED_SQ_RE, "'", false);
}

function redactExtQueryKV(text) {
  if (!text) return text;
  EXT_QUERY_HEAD_RE.lastIndex = 0;
  let out = "";
  let cursor = 0;
  let m;
  while ((m = EXT_QUERY_HEAD_RE.exec(text)) !== null) {
    const [, prefix, key, sep] = m;
    const offset = m.index;
    const valStart = offset + prefix.length + key.length + sep.length;
    const { valEnd, split } = scanExtValue(text, valStart, true);
    const rawVal = text.slice(valStart, valEnd);
    const { core, trailingBs } = split ? { core: rawVal, trailingBs: "" } : splitTrailingQuoteEscape(rawVal, text, valEnd);
    if (isBuiltinNestedBareKey(text, core, valEnd)) {
      EXT_QUERY_HEAD_RE.lastIndex = valStart;
      continue;
    }
    if (core.length < 8) {
      EXT_QUERY_HEAD_RE.lastIndex = valStart;
      continue;
    }
    const preserveTrailingColon = core.endsWith(":") && core.slice(0, -1).length >= 8;
    out += text.slice(cursor, offset) + `${prefix}${key}${sep}[REDACTED]${preserveTrailingColon ? ":" : ""}${trailingBs}`;
    cursor = valEnd;
    EXT_QUERY_HEAD_RE.lastIndex = valEnd;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

// Layer 2.4：扩展键与转义换行边界核心键的裸值脱敏（严格 BUILTIN_NESTED_KEY_RE 让路 + 非内置尾冒号保留）。
function redactExtBareKV(text) {
  if (!text) return text;
  EXT_BARE_HEAD_RE.lastIndex = 0;
  let out = "";
  let cursor = 0;
  const noAtState = { limit: 0 };
  let m;
  while ((m = EXT_BARE_HEAD_RE.exec(text)) !== null) {
    const key = m[1] ?? m[2];
    const sep = m[3];
    const offset = m.index;
    const valStart = offset + key.length + sep.length;
    if (text.startsWith("[REDACTED]@", valStart)) continue;
    const { valEnd, split } = scanExtValue(text, valStart, false);
    const rawVal = text.slice(valStart, valEnd);
    const { core, trailingBs } = split ? { core: rawVal, trailingBs: "" } : splitTrailingQuoteEscape(rawVal, text, valEnd);
    if (isBuiltinNestedBareKey(text, core, valEnd)) {
      EXT_BARE_HEAD_RE.lastIndex = valStart;
      continue;
    }
    if (core.length < 8) {
      EXT_BARE_HEAD_RE.lastIndex = valStart;
      continue;
    }
    if (isStdUrlHostPort(text, offset, sep, core)) {
      EXT_BARE_HEAD_RE.lastIndex = valEnd;
      continue;
    }
    if (isStrictDoubleColonScope(text, offset, sep, core, valEnd)) {
      EXT_BARE_HEAD_RE.lastIndex = valEnd;
      continue;
    }
    const sepHasOuterSpaces =
      (sep.startsWith(" ") || sep.startsWith("\t")) &&
      (sep.endsWith(" ") || sep.endsWith("\t"));
    if (sepHasOuterSpaces && valEnd < text.length && text[valEnd] === "(" && IDENT_CALL_RE.test(core)) {
      EXT_BARE_HEAD_RE.lastIndex = valEnd;
      continue;
    }
    const rawKey = key.replace(/^["']|["']$/g, "").toLowerCase();
    const isCookieKey = rawKey === "cookie" || rawKey === "set-cookie" || rawKey === "set_cookie";
    if (isCookieKey && !sep.includes("=") && /^[a-z]+$/.test(rawVal)) {
      EXT_BARE_HEAD_RE.lastIndex = valEnd;
      continue;
    }
    const preserveTrailingColon = core.endsWith(":") && core.slice(0, -1).length >= 8;
    if ((rawKey === "session" || rawKey === "auth") && !sep.includes("=")) {
      if (PLAIN_HTTP_URL_RE.test(core) || STARTS_NON_PRINTABLE_ASCII_RE.test(core)) {
        EXT_BARE_HEAD_RE.lastIndex = valEnd;
        continue;
      }
      const leadMatch = LEADING_PRINTABLE_ASCII_RE.exec(core);
      const lead = leadMatch ? leadMatch[1] : "";
      if (lead.length < 8) {
        EXT_BARE_HEAD_RE.lastIndex = valStart + lead.length;
        continue;
      }
      const word = trimTrailingPunctuation(lead);
      if (word.length < 8 || PROSE_SESSION_AUTH_WORD_RE.test(word)) {
        EXT_BARE_HEAD_RE.lastIndex = valStart + lead.length;
        continue;
      }
      const leadEnd = valStart + lead.length;
      const atEnd = extendToUrlUserinfoAt(text, offset, sep, leadEnd, noAtState);
      if (atEnd >= 0) {
        out += text.slice(cursor, offset) + `${key}${sep}[REDACTED]`;
        cursor = atEnd;
        EXT_BARE_HEAD_RE.lastIndex = atEnd;
        continue;
      }
      const keepColon = lead.endsWith(":") && lead.slice(0, -1).length >= 8;
      out += text.slice(cursor, offset) + `${key}${sep}[REDACTED]${keepColon ? ":" : ""}`;
      cursor = leadEnd;
      EXT_BARE_HEAD_RE.lastIndex = leadEnd;
      continue;
    }
    const atEnd = extendToUrlUserinfoAt(text, offset, sep, valEnd, noAtState);
    if (atEnd >= 0) {
      out += text.slice(cursor, offset) + `${key}${sep}[REDACTED]`;
      cursor = atEnd;
      EXT_BARE_HEAD_RE.lastIndex = atEnd;
      continue;
    }
    out += text.slice(cursor, offset) + `${key}${sep}[REDACTED]${preserveTrailingColon ? ":" : ""}${trailingBs}`;
    cursor = valEnd;
    EXT_BARE_HEAD_RE.lastIndex = valEnd;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

// Layer 2.1 / 2.5：单遍线性扫描转义引号 KV（支持单/双/三重及任意嵌套 JSON 层级、等号形态、未闭合截断），保留外层转义结构不破坏合法 JSON。
function redactEscapedQuotedKV(text, keyRe, isZhKey) {
  if (!text || (!text.includes('\\"') && !text.includes("\\'"))) return text;
  keyRe.lastIndex = 0;
  let out = "";
  let cursor = 0;
  let m;
  while ((m = keyRe.exec(text)) !== null) {
    if (m.index < cursor) continue;
    const rawKey = isZhKey ? m[1] : m[1].toLowerCase();
    const { endPos, kCloseBs } = matchKeyQuoteEnd(text, m.index, m.index + m[0].length);
    let p = skipEscapedWhitespace(text, endPos);
    if (p >= text.length || (text[p] !== ":" && text[p] !== "=" && text[p] !== "：")) {
      keyRe.lastIndex = Math.max(keyRe.lastIndex, p);
      continue;
    }
    const sepChar = text[p];
    p = skipEscapedWhitespace(text, p + 1);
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
    // 普通未转义引号已由既有 DQ / SQ 规则处理，避免重复干预。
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
      // 标准 JSON 嵌套深度对应的反斜杠数为 2^d - 1（1/3/7/15…），步长 S = B + 1。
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
          // 裸引号为外层闭合引号，绝不消费。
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
              // 更浅外层的闭合引号，停止于反斜杠前。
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
    if (closed && BUILTIN_NESTED_KEY_RE.test(rawVal)) {
      const nextIdx = skipEscapedWhitespace(text, afterEnd);
      if (
        nextIdx < text.length &&
        (text[nextIdx] === ":" || text[nextIdx] === "：" || (text[nextIdx] === "=" && text[nextIdx + 1] !== ">"))
      ) {
        // 严格内置嵌套转义引号键名（如 auth: \"password\": \"<S>\"）：让路给下一轮命中内层键值对。
        keyRe.lastIndex = Math.max(keyRe.lastIndex, valQuoteStart);
        continue;
      }
    }
    const shouldRedact = isZhKey
      ? isZhQuotedSecret(rawVal)
      : rawVal.length >= 4 && !shouldKeepProseSessionAuthQuoted(rawKey, sepChar, rawVal);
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

export function isExactHubFileUri(value) {
  return HUB_FILE_URI_EXACT_RE.test(String(value || "").trim());
}

// 端侧与 Hub 过程态动态/微脉搏共用的敏感凭据数据卫生兜底（非对抗恶意编码的加密边界）。
export function redactSensitiveText(input) {
  const step1 = String(input || "")
    // 优先整块脱敏 PEM/PGP 私钥（含日志被截断导致的未闭合块），避免被后续规则漏掉正文
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/gi, "[REDACTED]")
    // 厂商/中台前缀统一使用负向环视替代 \b，覆盖 export_ghp_... / key_sk-proj-... / token_ah_ag_... 等下划线紧邻前缀的场景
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
    // URL Basic Auth 密码段：支持空用户名（redis://:pw@host）与密码含未编码 @（匹配至 authority 内最后一个 @），
    // 有界 scheme + 排除路径分隔符避免 ReDoS 且不误伤 https://host:8080/path@tag
    .replace(/\b([a-z][a-z0-9+.-]{0,15}:\/\/[^:\s/@?#"'<>]*:)([^\s/?#"'<>]+)(@[^@\s/?#"'<>]+)/gi, "$1[REDACTED]$3")
    .replace(/\b(Authorization\s*[:=：]\s*(?:Bearer|Basic|Token)\s+)([^\s"',}]{8,})/gi, (m, prefix, val, offset, str) => {
      const { core, trailingBs } = splitTrailingQuoteEscape(val, str, offset + m.length);
      if (!core) return m;
      return `${prefix}[REDACTED]${trailingBs}`;
    })
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/gi, "Bearer [REDACTED]");
  // Layer 1：完整原基线脱敏（Cookie 数组/头 + 核心键引号/Query/BARE + 全部中文规则，零缩窄、零让路）
  const layer1 = redactBaseCookieArrays(step1)
    .replace(SENSITIVE_COOKIE_QUOTED_MULTI_RE, (m, key, sep, val) =>
      /^["'][^\r\n"']*["'][ \t]*;/.test(val) ? `${key}${sep}[REDACTED]` : m
    )
    .replace(SENSITIVE_COOKIE_HEADER_RE, (m, key, sep, val) => {
      const trimmed = val.trim();
      if (
        trimmed.includes("=") ||
        (!/\s/.test(trimmed) && trimmed.length >= 12 && /[0-9_~+/=-]/.test(trimmed))
      ) {
        return `${key}${sep}[REDACTED]`;
      }
      return m;
    })
    .replace(SENSITIVE_COOKIE_EQ_MULTI_RE, (m, key, sep, val) =>
      val.includes(";") ? `${key}${sep}[REDACTED]` : m
    )
    .replace(BASE_CORE_DQ_RE, (m, key, sep, val) => (val.length >= 4 ? `${key}${sep}"[REDACTED]"` : m))
    .replace(BASE_CORE_SQ_RE, (m, key, sep, val) => (val.length >= 4 ? `${key}${sep}'[REDACTED]'` : m))
    .replace(BASE_CORE_UNCLOSED_DQ_RE, (m, key, sep, val) => (val.length >= 4 ? `${key}${sep}"[REDACTED]` : m))
    .replace(BASE_CORE_UNCLOSED_SQ_RE, (m, key, sep, val) => (val.length >= 4 ? `${key}${sep}'[REDACTED]` : m))
    .replace(BASE_CORE_QUERY_RE, (m, prefix, key, sep, val, offset, str) => {
      const { core, trailingBs } = splitTrailingQuoteEscape(val, str, offset + m.length);
      if (!core) return m;
      return `${prefix}${key}${sep}[REDACTED]${trailingBs}`;
    })
    .replace(BASE_CORE_BARE_RE, (m, key, sep, val, offset, str) => {
      const { core, trailingBs } = splitTrailingQuoteEscape(val, str, offset + m.length);
      if (!core) return m;
      const rawKey = key.replace(/^["']|["']$/g, "").toLowerCase();
      const isCookieKey = rawKey === "cookie" || rawKey === "set-cookie" || rawKey === "set_cookie";
      if (isCookieKey && !sep.includes("=") && /^[a-z]+$/.test(val)) {
        return m;
      }
      return `${key}${sep}[REDACTED]${trailingBs}`;
    })
    .replace(SENSITIVE_ZH_DQ_RE, (m, key, sep, val) => (isZhQuotedSecret(val) ? `${key}${sep}"[REDACTED]"` : m))
    .replace(SENSITIVE_ZH_SQ_RE, (m, key, sep, val) => (isZhQuotedSecret(val) ? `${key}${sep}'[REDACTED]'` : m))
    .replace(SENSITIVE_ZH_CN_DQ_RE, (m, key, sep, val) => (isZhQuotedSecret(val) ? `${key}${sep}“[REDACTED]”` : m))
    .replace(SENSITIVE_ZH_CN_CORNER_RE, (m, key, sep, val) => (isZhQuotedSecret(val) ? `${key}${sep}「[REDACTED]」` : m))
    .replace(SENSITIVE_ZH_UNCLOSED_DQ_RE, (m, key, sep, val) => (isZhQuotedSecret(val) ? `${key}${sep}"[REDACTED]` : m))
    .replace(SENSITIVE_ZH_UNCLOSED_SQ_RE, (m, key, sep, val) => (isZhQuotedSecret(val) ? `${key}${sep}'[REDACTED]` : m))
    .replace(SENSITIVE_ZH_UNCLOSED_CN_DQ_RE, (m, key, sep, val) => (isZhQuotedSecret(val) ? `${key}${sep}“[REDACTED]` : m))
    .replace(SENSITIVE_ZH_UNCLOSED_CN_CORNER_RE, (m, key, sep, val) => (isZhQuotedSecret(val) ? `${key}${sep}「[REDACTED]` : m))
    .replace(SENSITIVE_ZH_BARE_RE, (m, key, sep, val) => (HTTP_URL_PREFIX_RE.test(val) ? m : `${key}${sep}[REDACTED]`));

  // Layer 2：纯增量扩展（转义 Cookie 数组 → 英文转义引号 → 扩展引号/未闭合 → 扩展 Query → 扩展/转义换行 BARE → 中文转义引号）
  const step20 = redactEscapedCookieArrays(layer1);
  const step21 = redactEscapedQuotedKV(step20, SENSITIVE_ESC_EN_KEY_RE, false);
  const step22 = redactExtQuotedKV(step21);
  const step23 = redactExtQueryKV(step22);
  const step24 = redactExtBareKV(step23);
  return redactEscapedQuotedKV(step24, SENSITIVE_ESC_ZH_KEY_RE, true);
}

function redactEvidenceValue(val, key = "", depth = 0) {
  if (typeof val === "string") {
    if (key === "file_id" && FILE_ID_EXACT_RE.test(val)) return val;
    if (isExactHubFileUri(val)) return val;
    return redactSensitiveText(val);
  }
  if (!val || typeof val !== "object") return val;
  // 达到递归深度上限时 fail-closed，避免深层嵌套对象原样放行明文。
  if (depth >= 8) return "[REDACTED]";
  if (Array.isArray(val)) {
    return val.map((item) => redactEvidenceValue(item, "", depth + 1));
  }
  const next = {};
  for (const [k, v] of Object.entries(val)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    next[k] = redactEvidenceValue(v, k, depth + 1);
  }
  return next;
}

// 校验活动正文长度上限：若上游客户端（ah report / DeviceDaemon 代理）已前置脱敏，
// 允许因短凭据替换为 `[REDACTED]` 产生的受控膨胀（每处最多抵扣 9 字符，覆盖 1 字密码 -> 10 字占位），
// 同时施加 2 倍硬上限防超大载荷进入正则。
export function isActivityBodyWithinLimit(text, maxChars = 2000) {
  const s = String(text ?? "");
  const hardLimit = maxChars * 2;
  if (s.length > hardLimit) return false;
  if (s.length <= maxChars) return true;
  const markerCount = (s.match(/\[REDACTED\]/g) || []).length;
  return s.length - markerCount * 9 <= maxChars;
}

// 递归浅拷贝脱敏 activity evidence 中所有字符串字段（保留精确 file_id 与小写 hub://files/<id> 引用，不修改入参原对象）。
export function redactActivityEvidence(evidence) {
  if (!Array.isArray(evidence)) return evidence;
  return evidence.map((item) => redactEvidenceValue(item, "", 0));
}

// 脱敏并规范化为单行短摘要（<= maxLen，默认 240），供 T3 微脉搏展示。
export function sanitizePulseSummary(text, maxLen = 240) {
  if (text === undefined || text === null) return "";
  const limit = Number.isFinite(Number(maxLen)) ? Math.trunc(Number(maxLen)) : 240;
  if (limit <= 0) return "";
  const redacted = redactSensitiveText(String(text));
  const singleLine = redacted.replace(/\s+/g, " ").trim();
  if (!singleLine) return "";
  if (singleLine.length <= limit) return singleLine;
  if (limit === 1) return singleLine.slice(0, 1);
  return `${singleLine.slice(0, limit - 1).trimEnd()}…`;
}

function parseOptionalNonNegativeInt(...candidates) {
  for (const raw of candidates) {
    if (typeof raw === "number") {
      if (Number.isFinite(raw) && raw >= 0 && raw <= Number.MAX_SAFE_INTEGER) {
        return Math.trunc(raw);
      }
      continue;
    }
    if (typeof raw === "string") {
      const s = raw.trim();
      if (!s || !/^\d+(?:\.\d+)?$/.test(s)) continue;
      const n = Number(s);
      if (Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER) {
        return Math.trunc(n);
      }
    }
  }
  return null;
}

export function safeDecodeRunId(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function runIdsMatch(a, b) {
  const sa = String(a || "").trim();
  const sb = String(b || "").trim();
  if (!sa || !sb) return false;
  return sa === sb || safeDecodeRunId(sa) === safeDecodeRunId(sb);
}

function isT3UserEntry(m) {
  if (!m || typeof m !== "object") return false;
  const role = String(m.role || "").trim().toLowerCase();
  const type = String(m.type || "").trim().toLowerCase();
  return role === "user" || type === "user" || type === "user_message";
}

// 仅截取最后一条 user 消息之后的本轮条目，并按 latestRunId/activeRunId 过滤显式不匹配的旧轮条目。
function sliceT3CurrentTurn(entries, targetRunId = "") {
  let lastUserIdx = -1;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (isT3UserEntry(entries[i])) {
      lastUserIdx = i;
      break;
    }
  }
  const tail = lastUserIdx >= 0 ? entries.slice(lastUserIdx + 1) : entries;
  if (!targetRunId) return tail;
  return tail.filter((m) => {
    if (!m || typeof m !== "object") return false;
    const itemRun = String(m.runId || m.run_id || "").trim();
    return !itemRun || runIdsMatch(itemRun, targetRunId);
  });
}

// 解析 `t3 thread show <threadId> --json --messages N` 输出，提取最近一条 assistant 文本、错误/兜底文本、直达链接、计数与待审批数。
// 当传入 confirmedRunIds（或 strictRunId=true）时，摘要严格仅采信已确认运行 ID 的消息，未确认时返回空摘要以维持中性状态。
export function parseT3ThreadShowOutput(stdout, opts = {}) {
  const raw = String(stdout || "").trim();
  if (!raw) return null;
  const parsed = tryParseJson(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const thread = parsed.thread && typeof parsed.thread === "object" ? parsed.thread : {};
  const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
  const items = Array.isArray(parsed.items) ? parsed.items : [];
  const strictRunId = Boolean(opts?.strictRunId);
  const confirmedList = Array.isArray(opts?.confirmedRunIds)
    ? opts.confirmedRunIds.map((x) => String(x || "").trim()).filter(Boolean)
    : opts?.confirmedRunIds instanceof Set
      ? [...opts.confirmedRunIds].map((x) => String(x || "").trim()).filter(Boolean)
      : [];
  const matchesConfirmedRun = (entry) => {
    if (!entry || typeof entry !== "object") return false;
    const r = String(entry.runId || entry.run_id || "").trim();
    if (!r) return false;
    return confirmedList.some((allowed) => runIdsMatch(r, allowed));
  };
  const targetRunId = String(thread.latestRunId || thread.activeRunId || "").trim();
  const currentMessages = strictRunId
    ? (confirmedList.length > 0 ? messages.filter(matchesConfirmedRun) : [])
    : sliceT3CurrentTurn(messages, targetRunId);
  const currentItems = strictRunId
    ? (confirmedList.length > 0 ? items.filter(matchesConfirmedRun) : [])
    : sliceT3CurrentTurn(items, targetRunId);
  const entries = [...currentItems, ...currentMessages];
  const entryText = (m, isErr = false) => {
    if (isErr) {
      const title = typeof m?.title === "string" ? m.title.trim() : "";
      let body = "";
      for (const cand of [m?.text, m?.content, m?.message, m?.failure?.message, m?.error]) {
        const extracted = extractErrorDetail(cand);
        if (extracted) {
          body = extracted;
          break;
        }
      }
      if (title && body) {
        return body.toLowerCase().includes(title.toLowerCase()) ? body : `${title}: ${body}`;
      }
      return title || body || "";
    }
    return (extractErrorDetail(m?.text ?? m?.content ?? m?.message ?? m?.error) || extractContentText(m?.text ?? m?.content ?? "")).trim();
  };
  let lastAssistantText = "";
  let lastAssistantRunId = "";
  let lastErrorText = "";
  let lastSystemOrWarnText = "";
  for (let i = currentMessages.length - 1; i >= 0; i--) {
    const m = currentMessages[i];
    if (!m || typeof m !== "object") continue;
    const role = String(m.role || "").trim().toLowerCase();
    if (role !== "assistant") continue;
    const txt = extractContentText(m.text ?? m.content ?? "").trim();
    if (txt) {
      lastAssistantText = txt;
      lastAssistantRunId = String(m.runId || m.run_id || "").trim();
      break;
    }
  }
  for (let i = entries.length - 1; i >= 0; i--) {
    const m = entries[i];
    if (!m || typeof m !== "object") continue;
    const role = String(m.role || "").trim().toLowerCase();
    const type = String(m.type || "").trim().toLowerCase();
    const isErrEntry = type === "error" || role === "error";
    const txt = entryText(m, isErrEntry);
    if (!txt) continue;
    if (!lastErrorText && isErrEntry) {
      lastErrorText = txt;
    } else if (!lastSystemOrWarnText && (type === "system" || type === "warning" || role === "system" || role === "warning")) {
      lastSystemOrWarnText = txt;
    } else if (!lastAssistantText && (type === "assistant_message" || type === "assistant" || role === "assistant")) {
      lastAssistantText = txt;
      lastAssistantRunId = String(m.runId || m.run_id || "").trim();
    }
  }
  if (!lastErrorText) {
    const threadErrorTrusted =
      !strictRunId || (Boolean(targetRunId) && confirmedList.some((allowed) => runIdsMatch(targetRunId, allowed)));
    lastErrorText = (threadErrorTrusted ? extractErrorDetail(thread.error) : "") || extractErrorDetail(parsed.error) || "";
  }
  const lastFallbackText = lastErrorText || lastSystemOrWarnText || "";
  const providerInstanceId = String(thread.providerInstanceId || "").trim();
  const model = String(thread.model || "").trim();
  const actualModel = providerInstanceId && model ? `${providerInstanceId}/${model}` : model;
  return {
    threadId: String(thread.threadId || thread.id || "").trim(),
    title: String(thread.title || "").trim(),
    link: String(thread.link || "").trim(),
    status: String(thread.status || "").trim(),
    providerInstanceId,
    model,
    actualModel,
    pendingRequestCount: parseOptionalNonNegativeInt(thread.pendingRequestCount) ?? 0,
    lastAssistantText,
    lastAssistantRunId,
    lastErrorText,
    lastFallbackText,
    itemCount: parseOptionalNonNegativeInt(thread.itemCount, thread.messageCount, parsed.itemCount, parsed.messageCount),
    runCount: parseOptionalNonNegativeInt(thread.runCount, thread.turnCount, parsed.runCount, parsed.turnCount),
    snippet: sanitizePulseSummary(lastAssistantText, 240),
  };
}

function keepHeadAndTail(text, maxLen) {
  const s = String(text || "").trim();
  if (s.length <= maxLen) return s;
  const marker = "\n…[已省略中间内容]…\n";
  if (maxLen <= marker.length + 40) return s.slice(-maxLen);
  const headLen = Math.min(500, Math.floor((maxLen - marker.length) / 4));
  const tailLen = maxLen - marker.length - headLen;
  return `${s.slice(0, headLen)}${marker}${s.slice(-tailLen)}`;
}

export function buildNeedsInputPrompt(parsed, { threadInfo = null, sessionId = "" } = {}) {
  const tid = String(sessionId || parsed?.sessionId || threadInfo?.threadId || "").trim();
  const link = String(threadInfo?.link || "").trim();
  const pendingCount = parseOptionalNonNegativeInt(threadInfo?.pendingRequestCount) ?? 0;
  const ref = tid ? `T3 线程 \`${tid}\`` : "T3 Code 线程";
  const refWithLink = link ? `${ref}（${link}）` : ref;

  const extracted =
    parsed?.hasExtractedText && String(parsed?.text || "").trim()
      ? String(parsed.text).trim()
      : String(threadInfo?.lastAssistantText || "").trim();

  if (extracted) {
    const footer =
      pendingCount > 0
        ? `（${refWithLink} 有 ${pendingCount} 项待确认/审批请求，请在 T3 Code 桌面端打开该线程处理；若仅为文字追问，也可在此直接回复作为下一条消息发送。）`
        : `（${refWithLink} 正在等待回答或批准：若为文字问题可直接在此回复继续执行；若为 T3 内部审批/选项卡片，请打开 T3 Code 桌面端处理。）`;
    const budget = Math.max(100, 4000 - footer.length - 2);
    // 追问通常位于长回复末尾：超长时保留开头上下文与尾部提问，绝不把末尾问题截掉。
    return `${keepHeadAndTail(extracted, budget)}\n\n${footer}`;
  }

  if (pendingCount > 0) {
    return `${refWithLink} 有 ${pendingCount} 项待确认/审批请求，请打开 T3 Code 桌面端查看并处理；若仅为文字追问，也可直接在此回复，系统将作为下一条消息发给该线程。`;
  }
  return `${refWithLink} 正在等待你的回答或批准。请打开 T3 Code 桌面端查看并处理；若仅为文字追问，也可直接在此回复，系统将作为下一条消息发给该线程。`;
}

const HARMLESS_STDERR_LINE_RE = /^(?:warning|ignored)\b/i;

function extractMeaningfulStderrLines(stderrText) {
  return String(stderrText || "")
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !HARMLESS_STDERR_LINE_RE.test(l));
}

function formatExitFallback({ code, signal, timedOut }) {
  if (timedOut && signal) return `timed out (${signal})`;
  if (timedOut) return "timed out";
  if (signal) return `terminated by ${signal}`;
  if (code !== null && code !== undefined) return `exit_code=${code}`;
  return "process exited abnormally";
}

// 判定是否为可重试的瞬态故障（限流 429、临时网络抖动、502/503/504）；权限/欠费/参数错误与语义挂起一律不重试。
export function isTransientCliFailure({ parsed = null, stderr = "", code = 1, signal = null, timedOut = false } = {}) {
  if (timedOut || signal) return false;
  if (code === 2 && parsed?.needsInput) return false;
  // 仅扫描 stderr 与明确报错的结构化正文，绝不对普通回答内容中的 429/503 数字产生误判
  const errText = parsed?.isError ? String(parsed?.text || "") : "";
  const pool = `${errText}\n${String(stderr || "")}`.trim();
  if (!pool) return false;
  if (
    /(?:HTTP|status|code|error)\s*[:=]?\s*(?:401|402|403)\b|\b(?:401\s+unauthorized|402\s+payment|403\s+forbidden)\b|unauthorized|forbidden|out of credits|invalid (?:api[_ ]?key|option|flag|argument)|unknown option|command not found|No T3 Code project matches|Pass modelSelection/i.test(
      pool
    )
  ) {
    return false;
  }
  return /(?:HTTP(?:\/[0-9.]+)?|status|status[_ ]?code|error)\s*[:=]?\s*(?:429|50[234])\b|\b(?:429\s+too many requests|502\s+bad gateway|503\s+service unavailable|504\s+gateway timeout)\b|too many requests|rate[_ ]limit(?:ed| exceeded)?|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|socket hang up|connection\s+reset|bad gateway|service unavailable|gateway timeout|overloaded_error|temporarily unavailable|network\s+(?:error|timeout)|fetch failed/i.test(
    pool
  );
}

export function formatCliFailure(parsed, stderr = "", code = 1, { signal = null, timedOut = false, maxLen = 1000 } = {}) {
  const errText = String(stderr || "").trim();
  const outText = String(parsed?.text || "").trim();
  const statusStr = String(parsed?.status || "").trim().toLowerCase();
  const isCancelledNoBody =
    Boolean(parsed?.structured) &&
    !parsed?.hasExtractedText &&
    ["cancelled", "canceled", "interrupted"].includes(statusStr);
  const meaningfulErrLines = extractMeaningfulStderrLines(errText);
  let msg = "";
  if (isCancelledNoBody) {
    msg = "T3 Code 线程已被中断或取消。";
  } else if (parsed?.isError && parsed?.hasExtractedText && outText) {
    msg = outText;
    if (meaningfulErrLines.length > 0) {
      const errSnippet = meaningfulErrLines.join("\n").slice(0, 400);
      if (errSnippet && !outText.includes(errSnippet)) {
        msg = `${outText}\n${errSnippet}`;
      }
    }
  } else if (parsed?.structured && parsed?.hasExtractedText && outText) {
    msg = meaningfulErrLines.length === 0 ? outText : `${outText}\n${errText}`;
  } else if (parsed?.structured && !parsed?.hasExtractedText) {
    // 结构化输出未提取到任何正文/错误原文时，严禁把原始裸 JSON 当错误正文暴露；优先取有效 stderr，否则简洁兜底。
    const exitFallback = formatExitFallback({ code, signal, timedOut });
    const stderrBody = meaningfulErrLines.join("\n").trim() || errText;
    if (timedOut && stderrBody) {
      msg = `[${exitFallback}] ${stderrBody}`.trim();
    } else {
      msg = stderrBody || (timedOut || signal ? exitFallback : "执行失败（未返回具体错误详情）");
    }
  } else {
    const exitFallback = formatExitFallback({ code, signal, timedOut });
    if (timedOut && (errText || outText)) {
      msg = `[${exitFallback}] ${errText || outText}`.trim();
    } else {
      msg = (errText || outText || exitFallback).trim();
    }
  }
  if (code === 2 && (parsed?.needsInput || T3_WAITING_GENERIC_RE.test(errText))) {
    const tid = String(parsed?.sessionId || extractWaitingThreadIdFromStderr(errText) || "").trim();
    const tidPart = tid ? `（T3 线程 ${tid}）` : "";
    const prefix = `waiting / needs_input (exit 2)${tidPart}：进程正在等待用户输入或批准。请打开 T3 Code 处理；若仅为文字问题且已捕获 session，可在同一 context 续聊。`;
    msg = msg ? `${prefix}\n${msg}` : prefix;
  }
  const matchPool = `${msg}\n${errText}`;
  let actionHint = "";
  if (/No running T3 Code server|Could not reach the T3 Code server/i.test(matchPool)) {
    actionHint =
      "提示：本机 T3 Code 后台服务未运行或无法连接，请先打开 T3 Code 桌面端，或在终端执行 t3 up / t3 service install 启动后重试。";
  } else if (/No T3 Code project matches/i.test(matchPool)) {
    actionHint =
      "提示：T3 Code 尚未登记该工作区路径，请在 T3 Code 中打开一次默认工作区（~/.t3/scratch）或执行 t3 project add <目录> 后重试。";
  } else if (/Pass modelSelection|project has no default model/i.test(matchPool)) {
    actionHint =
      "提示：T3 Code 该项目未设置默认模型。请在 T3 Code 桌面端为该工作区选定默认模型，或在中台为 t3 Agent 配置模型（格式 <provider>/<model>，如 grok/grok-4.7）后重试。";
  }
  return appendHintWithinLimit(msg, actionHint, maxLen);
}

const CLI_RECEIPT_HINT_KEYS = new Set([
  "result",
  "response",
  "output",
  "text",
  "message",
  "content",
  "summary",
  "reply",
  "error",
  "status",
  "session_id",
  "sessionId",
  "sessionID",
  "thread_id",
  "threadId",
  "conversation_id",
  "conversationId",
  "chat_id",
  "chatId",
  "usage",
  "total_cost_usd",
]);

// 从包含前后非 JSON 横幅/提示行的输出中提取最后一个完整 JSON 对象块（仅用于 json/auto 回退）
function extractLastJsonObjectBlock(
  raw,
  { requireLineBoundary = false, requireReceiptKey = false, allowSingleLineMiddle = true } = {}
) {
  const s = String(raw || "");
  if (!s.includes("{") || !s.includes("}")) return null;

  const openPositions = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== "{") continue;
    if (requireLineBoundary) {
      const lineStart = s.lastIndexOf("\n", i - 1) + 1;
      if (s.slice(lineStart, i).trim() !== "") continue;
    }
    openPositions.push(i);
  }
  // 从右往左扫描最外层匹配的闭合块，优先命中尾部完整 JSON 对象
  const limitStart = Math.max(0, openPositions.length - 100);
  for (let idx = openPositions.length - 1; idx >= limitStart; idx--) {
    const start = openPositions[idx];
    let depth = 0;
    let inStr = false;
    let esc = false;
    let end = -1;
    for (let j = start; j < s.length; j++) {
      const ch = s[j];
      if (inStr) {
        if (esc) {
          esc = false;
        } else if (ch === "\\") {
          esc = true;
        } else if (ch === '"') {
          inStr = false;
        }
        continue;
      }
      if (ch === '"') {
        inStr = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          end = j;
          break;
        }
      }
    }
    if (end < 0) continue;
    if (requireLineBoundary) {
      const nextNl = s.indexOf("\n", end + 1);
      const tailSlice = nextNl < 0 ? s.slice(end + 1) : s.slice(end + 1, nextNl);
      if (tailSlice.trim() !== "") continue;
    }
    if (!allowSingleLineMiddle) {
      const slice = s.slice(start, end + 1);
      const isMultiLine = slice.includes("\n");
      const hasBefore = s.slice(0, start).trim().length > 0;
      if (!isMultiLine && hasBefore) continue;
    }
    const obj = tryParseJson(s.slice(start, end + 1));
    if (!isPlainJsonObject(obj)) continue;
    if (requireReceiptKey && !Object.keys(obj).some((k) => CLI_RECEIPT_HINT_KEYS.has(k))) continue;
    return obj;
  }
  return null;
}

function parseSingleJsonObject(parsedJson, raw, stderrThreadId, stderrWaiting, opts = {}) {
  const hasReceiptSchema = Boolean(opts?.hasReceiptSchema);
  const statusStr = String(parsedJson.status || parsedJson.thread?.status || "").trim().toLowerCase();
  const subtypeStr = typeof parsedJson.subtype === "string" ? parsedJson.subtype.trim() : "";
  const subtypeLower = subtypeStr.toLowerCase();
  const isErrorSubtype = /^(?:error(?:_|$)|failure$)/.test(subtypeLower);
  const hasNonSuccessSubtype = Boolean(subtypeLower && subtypeLower !== "success");
  const errorsList = extractErrorArray(parsedJson.errors);
  const hasErrorsWithoutSuccess = errorsList.length > 0 && subtypeLower !== "success";
  // 实测 T3 Code v0.1.15 等待输入时 JSON 输出 status: "waiting"（同时兼容未来可能的 "needs_input"）。
  const needsInput = statusStr === "waiting" || statusStr === "needs_input";
  const isCancelled = statusStr === "cancelled" || statusStr === "canceled" || statusStr === "interrupted" || statusStr === "aborted";
  const nestedErr = parsedJson.resultRun?.error ?? parsedJson.thread?.error;
  const hasErrField = Boolean(
    (typeof parsedJson.error === "string" ? parsedJson.error.trim().length > 0 : parsedJson.error) ||
    (typeof nestedErr === "string" ? nestedErr.trim().length > 0 : nestedErr)
  );
  const isError = Boolean(
    parsedJson.is_error ||
      isErrorSubtype ||
      hasNonSuccessSubtype ||
      hasErrorsWithoutSuccess ||
      statusStr === "failed" ||
      statusStr === "error" ||
      statusStr === "timeout" ||
      statusStr === "timed_out" ||
      statusStr === "stopped" ||
      isCancelled ||
      hasErrField
  );
  const hasStructuredOut =
    !isError && parsedJson.structured_output !== undefined && parsedJson.structured_output !== null;
  const structuredOutText = hasStructuredOut ? formatStructuredOutputValue(parsedJson.structured_output) : "";
  const errorMeta = isError ? buildErrorMetaFromEvent(parsedJson) : null;
  // 失败态优先提取 error 且绝不把普通助手 reply 当作错误原文，避免遮蔽真实错误或跳过 T3 兜底回查。
  const candidateKeys = isError
    ? [
        "error",
        "result",
        "response",
        "output",
        "text",
        "message",
        "content",
        "summary",
      ]
    : [
        "result",
        "response",
        "output",
        "text",
        "message",
        "content",
        "summary",
        "reply",
        ...(needsInput ? ["question", "prompt"] : []),
        "error",
      ];
  let candidate;
  let candidateKey = "";
  let hasCandidate = false;
  let sawEmptyStringCandidate = false;
  for (const k of candidateKeys) {
    const val = parsedJson[k];
    if (val === undefined || val === null) continue;
    if (typeof val === "string" && val.trim() === "") {
      if (k !== "error") sawEmptyStringCandidate = true;
      continue;
    }
    candidate = val;
    candidateKey = k;
    hasCandidate = true;
    break;
  }
  let textStr = "";
  if (hasStructuredOut && structuredOutText && (hasReceiptSchema || !hasCandidate)) {
    textStr = structuredOutText;
    hasCandidate = true;
  } else if (hasCandidate) {
    if (candidateKey === "error") {
      textStr = extractErrorDetail(candidate);
    } else {
      const extracted = extractContentText(candidate);
      const resolved = extracted || (typeof candidate === "string" ? candidate : JSON.stringify(candidate));
      textStr = typeof resolved === "string" ? resolved : JSON.stringify(resolved);
    }
  }
  if (isError && !textStr.trim()) {
    for (const errCand of [
      parsedJson.error,
      errorsList.length ? errorsList : undefined,
      parsedJson.resultRun?.error,
      parsedJson.thread?.error,
      parsedJson.detail,
      parsedJson.reason,
    ]) {
      const detail = extractErrorDetail(errCand);
      if (detail) {
        textStr = detail;
        hasCandidate = true;
        break;
      }
    }
  }
  const hasExtractedText = Boolean(hasCandidate && textStr.trim());
  // 兼容 Claude 等 CLI 最后一轮仅调用工具返回 result: "" 的原有语义：返回空串交给上层展示占位文案，
  // 绝不把含 session_id/usage 的整段原始 JSON 暴露成任务摘要；等待态/取消态/无正文键时则保留 raw。
  const text = hasExtractedText
    ? textStr
    : (sawEmptyStringCandidate && !needsInput && !isCancelled ? "" : raw);
  const sessionId = pickSessionId(parsedJson) || (needsInput ? stderrThreadId : "");
  const runId = pickRunId(parsedJson);
  const actualModel = pickModel(parsedJson);
  const threadLink = pickThreadLink(parsedJson);
  const usage = mergeUsageRecord(null, parsedJson.usage, parsedJson.total_cost_usd);
  return {
    text,
    sessionId,
    ...(runId ? { runId } : {}),
    actualModel,
    threadLink,
    usage,
    structured: parsedJson,
    isError,
    status: statusStr,
    needsInput,
    hasExtractedText,
    ...(hasStructuredOut ? { structuredOutput: parsedJson.structured_output } : {}),
    ...(errorMeta ? { errorMeta } : {}),
  };
}

const CORRUPT_JSON_OBJ_LINE_RE = /^\{\s*(?:"|$)/;
const CORRUPT_JSON_ARR_LINE_RE = /^\[\s*(?:\{|\[|"|-?\d|true\b|false\b|null\b|\])/;
const CLAUDE_JSON_HINT_KEY_RE = /"(?:type|subtype|session_id|result|structured_output|is_error|errors)"\s*:/;

function isLikelyCorruptJsonLine(line) {
  const s = String(line || "").trim();
  if (!s) return false;
  // 区分破损 JSON 帧与 [WARN] / [info] / [2026-...] 等普通日志横幅。
  return CORRUPT_JSON_OBJ_LINE_RE.test(s) || CORRUPT_JSON_ARR_LINE_RE.test(s);
}

function isLikelyTruncatedClaudeJson(raw) {
  const s = String(raw || "").trim();
  if (!s) return false;
  if (s.startsWith("{") || CORRUPT_JSON_ARR_LINE_RE.test(s)) return true;
  for (const line of s.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("{") && CLAUDE_JSON_HINT_KEY_RE.test(trimmed)) {
      return true;
    }
  }
  return false;
}

export function isStrictCliStream({ outputMode = "", workerPlatform = "", cliKey = "" } = {}) {
  const mode = String(outputMode || "").trim().toLowerCase();
  const platform = String(workerPlatform || "").trim().toLowerCase();
  const key = String(cliKey || "").trim().toLowerCase();
  return mode === "jsonl" && (key === "claude" || key === "codex" || platform === "claude-code" || platform === "claude" || platform === "codex");
}

export function parseCliOutput(stdout, stderrOrOpts = "", maybeOpts = {}) {
  let stderr = "";
  let opts = {};
  if (isPlainJsonObject(stderrOrOpts)) {
    opts = stderrOrOpts;
  } else {
    stderr = stderrOrOpts ?? "";
    opts = isPlainJsonObject(maybeOpts) ? maybeOpts : {};
  }
  const outputMode = String(opts.outputMode || "auto").trim().toLowerCase() || "auto";
  const fullStdout = String(stdout || "");
  const trunc = isPlainJsonObject(opts?.stdoutTruncation) ? opts.stdoutTruncation : null;
  // 仅信任 proc.mjs 生成的真实截断元数据；绝不凭 stdout 文本内含省略标记而跳过损坏行。
  const hasTrustedTruncation = Boolean(
    outputMode === "jsonl" &&
    trunc &&
    Number.isInteger(trunc.omittedBytes) &&
    trunc.omittedBytes > 0 &&
    Number.isInteger(trunc.tailStartOffset) &&
    trunc.tailStartOffset >= 0 &&
    trunc.tailStartOffset <= fullStdout.length
  );
  const raw = hasTrustedTruncation
    ? fullStdout.slice(trunc.tailStartOffset).trim()
    : fullStdout.trim();
  const stderrText = String(stderr || "").trim();
  const stderrWaiting = T3_WAITING_STDERR_RE.test(stderrText);
  const stderrThreadId = stderrWaiting ? extractWaitingThreadIdFromStderr(stderrText) : "";
  const strictStreamForTrunc = hasTrustedTruncation && isStrictCliStream({
    outputMode,
    workerPlatform: opts?.workerPlatform,
    cliKey: opts?.cliKey,
  });
  if (strictStreamForTrunc && (trunc.tailNoNewline || !raw)) {
    return {
      text: "",
      sessionId: stderrThreadId,
      actualModel: "",
      threadLink: "",
      usage: null,
      structured: [],
      isError: true,
      invalidJsonl: true,
      corruptJsonl: true,
      status: stderrWaiting ? "waiting" : "",
      needsInput: stderrWaiting,
      hasExtractedText: false,
      sawTool: false,
      toolTraces: [],
      hasFinalResult: false,
    };
  }
  if (!raw) {
    return {
      text: stderrText,
      sessionId: stderrThreadId,
      actualModel: "",
      threadLink: "",
      usage: null,
      structured: null,
      isError: false,
      status: stderrWaiting ? "waiting" : "",
      needsInput: stderrWaiting,
      hasExtractedText: false,
    };
  }

  // 0) 显式纯文本模式 CLI（如 gemini / aider / goose）：跳过 JSON/JSONL 解析，避免正文内嵌 JSON 劫持回执
  if (outputMode === "text") {
    return {
      text: raw,
      sessionId: stderrThreadId,
      actualModel: "",
      threadLink: "",
      usage: null,
      structured: null,
      isError: false,
      status: stderrWaiting ? "waiting" : "",
      needsInput: stderrWaiting,
      hasExtractedText: Boolean(raw),
    };
  }

  const parsedJson = outputMode === "jsonl" ? null : tryParseJson(raw);

  // 1) 顶层 JSON 事件数组（如 CodeBuddy -p --output-format json）
  if (Array.isArray(parsedJson) && parsedJson.some((it) => it && typeof it === "object")) {
    return parseEventList(parsedJson, raw, opts);
  }

  // 2) 单对象 JSON（如 Claude Code / Droid / Agy / Cursor / Grok / Qwen / T3 -p --output-format json）
  if (isPlainJsonObject(parsedJson)) {
    return parseSingleJsonObject(parsedJson, raw, stderrThreadId, stderrWaiting, opts);
  }

  // 3) JSONL 事件流（如 Amp / Claude / Codex / OpenCode / Kimi / Cline / Pi / Kilo）
  if (outputMode === "jsonl" || outputMode === "auto") {
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const parsedLines = lines.map(tryParseJson);
    const events = parsedLines.filter(isPlainJsonObject);
    if (outputMode === "jsonl") {
      const strictStream = isStrictCliStream({
        outputMode,
        workerPlatform: opts?.workerPlatform,
        cliKey: opts?.cliKey,
      });
      const hasCorruptJsonLine = strictStream && lines.some((line, idx) => parsedLines[idx] === null && isLikelyCorruptJsonLine(line));
      if (events.length > 0) {
        const res = parseEventList(events, raw, opts);
        if (hasCorruptJsonLine) {
          // 严格 Claude/Codex 流中出现破损 JSON 帧（如正常终态后截断的 turn.failed），
          // 不得静默丢弃并交付前序正文，同时绝不泄露破损行原文。
          return {
            ...res,
            text: "",
            isError: true,
            corruptJsonl: true,
            hasExtractedText: false,
            hasFinalResult: false,
          };
        }
        return res;
      }
      const singleFallback = tryParseJson(raw);
      if (Array.isArray(singleFallback) && singleFallback.some((it) => it && typeof it === "object")) {
        return parseEventList(singleFallback, raw, opts);
      }
      if (isPlainJsonObject(singleFallback)) {
        return strictStream
          ? parseEventList([singleFallback], raw, opts)
          : parseSingleJsonObject(singleFallback, raw, stderrThreadId, stderrWaiting, opts);
      }
      if (strictStream) {
        // Claude/Codex 显式 JSONL 模式下，非空损坏输出绝不回退纯文本泄露原始工具/阶段内容。
        return {
          text: "",
          sessionId: stderrThreadId,
          actualModel: "",
          threadLink: "",
          usage: null,
          structured: [],
          isError: true,
          invalidJsonl: true,
          status: stderrWaiting ? "waiting" : "",
          needsInput: stderrWaiting,
          hasExtractedText: false,
          sawTool: false,
          toolTraces: [],
          hasFinalResult: false,
        };
      }
    } else if (events.length >= 2) {
      // auto 模式下仅当至少存在 2 条 JSON 事件且严格过半为 JSON 对象（且首/末行为 JSON 对象）时才按 JSONL 解析，
      // 防止「1 行说明 + 1 行示例 JSON」的两行纯文本被误判为 JSONL 劫持正文。
      const firstIsObj = isPlainJsonObject(parsedLines[0]);
      const lastIsObj = isPlainJsonObject(parsedLines[parsedLines.length - 1]);
      if (events.length * 2 > lines.length && (firstIsObj || lastIsObj)) {
        return parseEventList(events, raw, opts);
      }
    }
  }

  // 4) 带前后横幅/噪声日志的 JSON 对象提取：
  //    - json 模式要求独立行边界（防止正文行内 JSON 片段被误抽取）；
  //    - auto 模式仅提取多行 JSON 块或首行即 JSON 且含典型回执字段的对象，防止"Here is the API reply:\n{...}"劫持纯文本。
  if (outputMode === "json" || outputMode === "auto") {
    const extractedObj = extractLastJsonObjectBlock(raw, {
      requireLineBoundary: true,
      requireReceiptKey: outputMode === "auto",
      allowSingleLineMiddle: outputMode === "json",
    });
    if (extractedObj) {
      return parseSingleJsonObject(extractedObj, raw, stderrThreadId, stderrWaiting, opts);
    }
  }

  // 4b) 历史 Claude json 模式下遇到截断/损坏 JSON（非合法多行横幅+完整对象、亦非普通自定义文本），绝不按纯文本交付。
  const jsonWorkerPlatform = String(opts?.workerPlatform || "").trim().toLowerCase();
  const jsonCliKey = String(opts?.cliKey || "").trim().toLowerCase();
  if (
    outputMode === "json" &&
    (jsonWorkerPlatform === "claude-code" || jsonCliKey === "claude") &&
    isLikelyTruncatedClaudeJson(raw)
  ) {
    return {
      text: "",
      sessionId: stderrThreadId,
      actualModel: "",
      threadLink: "",
      usage: null,
      structured: null,
      isError: true,
      invalidJson: true,
      status: stderrWaiting ? "waiting" : "",
      needsInput: stderrWaiting,
      hasExtractedText: false,
      hasFinalResult: false,
    };
  }

  // 5) 纯文本回退
  return {
    text: raw,
    sessionId: stderrThreadId,
    actualModel: "",
    threadLink: "",
    usage: null,
    structured: null,
    isError: false,
    status: stderrWaiting ? "waiting" : "",
    needsInput: stderrWaiting,
    hasExtractedText: false,
  };
}

const MAX_EXTRACTED_DELIVERABLES = 20;
const MAX_DELIVERABLE_LINE_LEN = 2048;
const MAX_DELIVERABLE_SCAN_LEN = 512 * 1024;
const EXPLICIT_DELIVERABLE_PREFIX = "[deliverable:";
const GITHUB_DELIVERABLE_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(pull|issues|commit)\/([0-9a-fA-F]+)[^\s<>"'`]*/gi;
const TRAILING_URL_PUNCT_RE = /[.,;:!?)\]}>"']+$/;

// 纯索引解析单行 `[DELIVERABLE: kind | title | ref]`，彻底避免正则回溯（O(n) 线性时间）。
function parseExplicitDeliverableLine(rawLine) {
  if (!rawLine || rawLine.length > MAX_DELIVERABLE_LINE_LEN) return null;
  let start = 0;
  while (start < rawLine.length) {
    const ch = rawLine[start];
    if (ch === " " || ch === "\t" || ch === ">" || ch === "*" || ch === "-") start += 1;
    else break;
  }
  const trimmed = rawLine.slice(start).trimEnd();
  if (trimmed.length < EXPLICIT_DELIVERABLE_PREFIX.length + 1) return null;
  if (!trimmed.endsWith("]")) return null;
  if (trimmed.slice(0, EXPLICIT_DELIVERABLE_PREFIX.length).toLowerCase() !== EXPLICIT_DELIVERABLE_PREFIX) {
    return null;
  }
  const inner = trimmed.slice(EXPLICIT_DELIVERABLE_PREFIX.length, -1);
  const p1 = inner.indexOf("|");
  if (p1 < 0) return null;
  const p2 = inner.indexOf("|", p1 + 1);
  if (p2 < 0) return null;
  const kind = inner.slice(0, p1).trim().toLowerCase().slice(0, 40);
  const title = inner.slice(p1 + 1, p2).trim().slice(0, 200);
  let url = inner.slice(p2 + 1).trim();
  if (/^(?:https?:\/\/|hub:\/\/files\/)/i.test(url)) {
    url = url.replace(TRAILING_URL_PUNCT_RE, "");
  }
  if (!kind || !title || !url) return null;
  return { kind, title, url };
}

// 线性时间、无 ReDoS 风险的结构化交付物提取（显式 [DELIVERABLE: kind | title | ref] 行优先，其次 GitHub PR/Issue/Commit URL）。
export function extractDeliverables(text) {
  if (typeof text !== "string" || !text.trim()) return [];
  const bounded = text.length > MAX_DELIVERABLE_SCAN_LEN ? text.slice(0, MAX_DELIVERABLE_SCAN_LEN) : text;
  const byUrl = new Map();

  for (const rawLine of bounded.split(/\r?\n/)) {
    if (byUrl.size >= MAX_EXTRACTED_DELIVERABLES) break;
    const item = parseExplicitDeliverableLine(rawLine);
    if (!item || byUrl.has(item.url)) continue;
    byUrl.set(item.url, item);
  }

  GITHUB_DELIVERABLE_URL_RE.lastIndex = 0;
  for (const m of bounded.matchAll(GITHUB_DELIVERABLE_URL_RE)) {
    if (byUrl.size >= MAX_EXTRACTED_DELIVERABLES) break;
    const owner = m[1];
    const repo = m[2];
    const kindWord = m[3].toLowerCase();
    const refId = m[4];
    const url = m[0].replace(TRAILING_URL_PUNCT_RE, "");
    if (!url || url.length > MAX_DELIVERABLE_LINE_LEN || byUrl.has(url)) continue;

    if (kindWord === "pull") {
      if (!/^\d+$/.test(refId)) continue;
      byUrl.set(url, { kind: "pr", title: `PR #${refId} (${owner}/${repo})`, url });
    } else if (kindWord === "issues") {
      if (!/^\d+$/.test(refId)) continue;
      byUrl.set(url, { kind: "issue", title: `Issue #${refId} (${owner}/${repo})`, url });
    } else if (kindWord === "commit") {
      if (!/^[0-9a-f]{7,40}$/i.test(refId)) continue;
      byUrl.set(url, { kind: "commit", title: `Commit ${refId.slice(0, 8)} (${owner}/${repo})`, url });
    }
  }

  return [...byUrl.values()];
}

// 运行中纠偏投递结果统一契约（设备端与 Hub 共享同一白名单与固定中文文案，不信任设备端自由文本）。
export const STEER_RESULT_DEDUPE_PREFIX = "sys:steer_result:";
export const PROGRESS_WAKE_DEDUPE_PREFIX = "sys:coord_progress_wake:";
export const HB_PROGRESS_DEDUPE_PREFIX = "sys:hb_progress:";
export const STEER_TERMINAL_UNCONFIRMED_BODY = "任务已结束，运行中纠偏结果未确认";

export const STEER_RESULT_STATUSES = new Set([
  "steered",
  "queued",
  "started",
  "failed",
  "unknown",
  "too_late",
]);

export const STEER_RESULT_VIAS = new Set([
  "native",
  "queued",
  "started",
  "restart",
  "cold_restart",
  "interrupt_continue",
]);

export const STEER_RESULT_REASONS = new Set([
  "too_late",
  "task_finished",
  "interrupted",
  "no_active_thread",
  "t3_mcp_unauthorized",
  "t3_mcp_server_offline",
  "t3_mcp_tool_forbidden",
  "thread_not_found",
  "thread_not_sendable",
  "no_steerable_run",
  "steer_unconfirmed",
  "restart_failed",
  "timeout",
  "network_error",
  "unknown",
  "steer_failed",
  "fallback_to_cold",
  "unsupported",
  "limit_reached",
]);

const STEER_RESULT_STATUS_COPY = {
  steered: "纠偏已送入当前运行（不代表助手已采纳）。",
  queued: "纠偏已排队，等待下一轮执行（不代表助手已采纳）。",
  started: "纠偏已唤醒主线程执行（不代表助手已采纳）。",
  failed: "纠偏未能送达执行端。",
  unknown: "纠偏投递结果未确认，请留意后续执行动态。",
  too_late: "任务已进入收尾，纠偏未送达执行。",
};

export function isReservedSteerResultDedupeKey(dedupeKey) {
  return String(dedupeKey ?? "").trim().toLowerCase().startsWith(STEER_RESULT_DEDUPE_PREFIX);
}

export function isReservedProgressWakeDedupeKey(dedupeKey) {
  return String(dedupeKey ?? "").trim().toLowerCase().startsWith(PROGRESS_WAKE_DEDUPE_PREFIX);
}

export function isReservedHbProgressDedupeKey(dedupeKey) {
  return String(dedupeKey ?? "").trim().toLowerCase().startsWith(HB_PROGRESS_DEDUPE_PREFIX);
}

export function normalizeSteerResultReason(rawReason, fallback = "steer_failed") {
  const s = String(rawReason ?? "").trim().toLowerCase();
  if (s && STEER_RESULT_REASONS.has(s)) return s;
  if (s === "abort_err" || s === "aborterror" || s === "timeouterror" || s === "etimedout") return "timeout";
  if (s === "econnreset" || s === "epipe" || s === "econnaborted" || s.startsWith("und_err_")) return "network_error";
  return STEER_RESULT_REASONS.has(fallback) ? fallback : "unknown";
}

export function normalizeSteerResultEntry(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  // 严格要求字段为 string，拦截 { toString: 1 } 等非字符串对象避免抛 TypeError 引发 HTTP 500。
  if (typeof raw.steer_id !== "string" || typeof raw.status !== "string") return null;
  const steerId = raw.steer_id.trim();
  const status = raw.status.trim().toLowerCase();
  if (!steerId || steerId.length > 128 || !STEER_RESULT_STATUSES.has(status)) return null;
  let via = "";
  if (raw.via !== undefined && raw.via !== null) {
    if (typeof raw.via !== "string") return null;
    const viaRaw = raw.via.trim().toLowerCase();
    if (viaRaw && STEER_RESULT_VIAS.has(viaRaw)) via = viaRaw;
  }
  let reason = "";
  if (raw.reason !== undefined && raw.reason !== null) {
    if (typeof raw.reason !== "string") return null;
    const reasonRaw = raw.reason.trim().toLowerCase();
    if (reasonRaw && STEER_RESULT_REASONS.has(reasonRaw)) reason = reasonRaw;
  }
  return {
    steer_id: steerId,
    status,
    ...(via ? { via } : {}),
    ...(reason ? { reason } : {}),
  };
}

// 仅本机精确识别旧版 Claude stale_session 流：assistant 文本必须精确等于当前续接 session ID 的缺失句式、
// 同轮无工具、无任何其他业务输出，且存在明确错误 result 终帧；绝不把草稿文本抬成正式结果或错误原文。
export function isLegacyClaudeStaleSessionStream(
  parsed,
  { expectedSessionId = "", cliKey = "", workerPlatform = "" } = {}
) {
  const key = String(cliKey || "").trim().toLowerCase();
  const platform = String(workerPlatform || "").trim().toLowerCase();
  if (key !== "claude" && platform !== "claude-code") return false;
  const expected = String(expectedSessionId || "").trim();
  if (!expected) return false;
  if (!parsed || parsed.sawTool || !parsed.isError || parsed.hasFinalResult) return false;
  if (parsed.legacyClaudeStaleSession === true) return true;
  const events = Array.isArray(parsed.structured) ? parsed.structured : null;
  if (!events || events.length === 0) return false;

  const targetLine = `no conversation found with session id: ${expected}`.toLowerCase();
  let sawExactAssistantNotice = false;
  let sawErrorResultFrame = false;

  for (const ev of events) {
    if (!isPlainJsonObject(ev)) continue;
    const c = classifyStreamEvent(ev);
    if (!c) continue;
    if (c.sawTool) return false;
    if (c.isNested) continue;

    if (c.sessionId && c.sessionId !== expected) return false;

    if (c.resultKind === "claude_result") {
      const subLower = String(ev.subtype || "").trim().toLowerCase();
      const isExplicitErrorResult =
        ev.is_error === true || subLower === "error" || subLower.startsWith("error_");
      if (!c.isError || !isExplicitErrorResult) return false;
      sawErrorResultFrame = true;
      const resultStr = String(c.text || "").trim();
      if (resultStr && resultStr.toLowerCase() !== targetLine) return false;
      const rawErrors = extractErrorArray(ev.errors);
      if (rawErrors.some((item) => item.trim().toLowerCase() !== targetLine)) return false;
      if (ev.structured_output !== undefined && ev.structured_output !== null) return false;
      continue;
    }

    if (c.resultKind === "assistant_message") {
      const txt = String(c.text || "").trim();
      if (!txt) continue;
      if (txt.toLowerCase() !== targetLine) return false;
      sawExactAssistantNotice = true;
      continue;
    }

    if (
      c.resultKind === "delta" ||
      c.resultKind === "codex_final_answer" ||
      c.resultKind === "codex_agent_message" ||
      c.resultKind === "completion" ||
      c.resultKind === "run_result"
    ) {
      if (String(c.text || "").trim()) return false;
    }
  }

  return sawExactAssistantNotice && sawErrorResultFrame;
}

const SAFE_PROGRESS_STAGES = new Set([
  "init",
  "running",
  "thinking",
  "responding",
  "tool_use",
  "tool_result",
  "error",
]);
const SAFE_CHECKPOINT_STAGES = new Set([
  ...SAFE_PROGRESS_STAGES,
  "completed",
]);
const SAFE_CHECKPOINT_DETAILS = new Set([
  "session initialized",
  "thread started",
  "turn started",
  "thinking",
  "responding",
  "tool input",
  "tool: command",
  "tool: mcp",
  "tool: tool",
  "tool: Read",
  "tool done",
  "done",
  "error",
]);
const SAFE_CHECKPOINT_TOOL_DETAIL_RE = /^tool(?: done)?: (?:command_execution|mcp_tool_call|file_change|collab_tool_call|web_search)$/;

export function sanitizeStrictProgress(rawType, progress) {
  if (!progress || typeof progress !== "object") return null;
  const rawStage = String(progress.stage || "").trim();
  if (rawType === "progress") {
    // 进度帧严禁伪造 completed 终态，且仅保留安全阶段名与固定 detail。
    const stage = SAFE_PROGRESS_STAGES.has(rawStage) ? rawStage : "running";
    return { stage, detail: stage };
  }
  const stage = SAFE_CHECKPOINT_STAGES.has(rawStage) ? rawStage : "running";
  if (stage === "error") return { stage: "error", detail: "error" };
  return { stage, detail: sanitizeCheckpointStageDetail(stage, progress.detail) };
}

export function sanitizeCheckpointStageDetail(stage, detail) {
  const safeStage = SAFE_CHECKPOINT_STAGES.has(String(stage || "")) ? String(stage) : "running";
  const d = String(detail || "").trim();
  if (!d) return "";
  if (SAFE_CHECKPOINT_DETAILS.has(d) || SAFE_CHECKPOINT_TOOL_DETAIL_RE.test(d)) return d;
  return safeStage;
}

// 严格 Claude/Codex 失败上报给 Hub 的固定安全文案与空 error_text：严禁透传任意 stderr、阶段文本、命令或工具原文。
export function buildSafeStrictStreamFailure({
  classified = null,
  streamCompletion = null,
  parsed = null,
  code = null,
  signal = null,
  timedOut = false,
  stdinError = null,
} = {}) {
  const errorClass = String(classified?.error_class || "unknown").trim().toLowerCase() || "unknown";
  const safeProvider = String(classified?.error_provider || "").trim().replace(/[^a-z0-9._-]/gi, "").slice(0, 64);
  const safeSignal = typeof signal === "string" && /^SIG[A-Z0-9]+$/.test(signal.trim()) ? signal.trim() : "";

  if (stdinError) {
    const rawCode = String(stdinError.code || "STDIN_ERROR").trim().toUpperCase();
    const safeStdinCode = /^[A-Z0-9_]{1,40}$/.test(rawCode) ? rawCode : "STDIN_ERROR";
    return {
      error: `stdin 写入中断（${safeStdinCode}）`,
      error_text: "",
    };
  }
  if (parsed?.lineOverflow || streamCompletion?.reason === "line_overflow") {
    return { error: "CLI 输出包含超长帧，流已不可信，未交付任何内容。", error_text: "" };
  }
  if (parsed?.mixedProtocol || streamCompletion?.reason === "mixed_protocol_frames") {
    return { error: "CLI 输出混杂了不兼容的协议终帧，未交付任何内容。", error_text: "" };
  }
  if (parsed?.lateFinalAnswer || streamCompletion?.reason === "late_final_answer") {
    return { error: "CLI 在轮次结束后才返回终稿，未交付任何内容。", error_text: "" };
  }
  if (errorClass === "quota_exhausted" || errorClass === "rate_limited" || errorClass === "auth_expired") {
    return { error: String(classified?.error_message || "执行失败（未返回具体错误详情）"), error_text: "" };
  }
  if (errorClass === "provider_error") {
    const providerPart = safeProvider ? `（${safeProvider}）` : "";
    return { error: `上游 AI 服务暂时不可用${providerPart}`, error_text: "" };
  }
  if (parsed?.invalidJson || streamCompletion?.reason === "invalid_json") {
    return { error: "CLI 输出不是合法的 JSON 对象，未交付任何内容。", error_text: "" };
  }
  if (parsed?.invalidJsonl || streamCompletion?.reason === "invalid_jsonl") {
    return { error: "CLI 输出不是合法的 JSONL 事件流，未交付任何内容。", error_text: "" };
  }
  if (parsed?.corruptJsonl || streamCompletion?.reason === "corrupt_terminal") {
    return { error: "CLI 输出包含损坏的终态事件，未交付任何内容。", error_text: "" };
  }
  if (timedOut) {
    return { error: safeSignal ? `CLI 执行超时（${safeSignal}）` : "CLI 执行超时", error_text: "" };
  }
  if (safeSignal) {
    return { error: `CLI 执行被信号中断（${safeSignal}）`, error_text: "" };
  }
  if (code === 0 && streamCompletion && !streamCompletion.ok && streamCompletion.message) {
    return { error: streamCompletion.message, error_text: "" };
  }
  if (typeof code === "number" && Number.isInteger(code) && code !== 0) {
    return { error: `CLI 执行失败（exit_code=${code}）`, error_text: "" };
  }
  return {
    error: String(streamCompletion?.message || "执行失败（未返回具体错误详情）"),
    error_text: "",
  };
}

// 严格校验 Claude/Codex JSONL 模式（及历史 Claude json 损坏态）是否拿到主会话明确成功终态与非空正文，供 DeviceDaemon 与 AgentDaemon 共用。
export function validateCliStreamCompletion(parsed, { outputMode = "", workerPlatform = "", cliKey = "" } = {}) {
  if (parsed?.invalidJson) {
    return { ok: false, reason: "invalid_json", message: "CLI 输出不是合法的 JSON 对象，未交付任何内容。" };
  }
  if (!isStrictCliStream({ outputMode, workerPlatform, cliKey })) return { ok: true };
  if (parsed?.lineOverflow) {
    return { ok: false, reason: "line_overflow", message: "CLI 输出包含超长帧，流已不可信，未交付任何内容。" };
  }
  if (parsed?.mixedProtocol) {
    return { ok: false, reason: "mixed_protocol_frames", message: "CLI 输出混杂了不兼容的协议终帧，未交付任何内容。" };
  }
  if (parsed?.lateFinalAnswer) {
    return { ok: false, reason: "late_final_answer", message: "CLI 在轮次结束后才返回终稿，未交付任何内容。" };
  }
  if (parsed?.invalidJsonl) {
    return { ok: false, reason: "invalid_jsonl", message: "CLI 输出不是合法的 JSONL 事件流，未交付任何内容。" };
  }
  if (parsed?.corruptJsonl) {
    return { ok: false, reason: "corrupt_terminal", message: "CLI 输出包含损坏的终态事件，未交付任何内容。" };
  }
  if (parsed?.isError) {
    return { ok: false, reason: "stream_error", message: parsed?.hasExtractedText ? "" : "执行失败（未返回具体错误详情）" };
  }
  if (parsed?.staleTurn && !parsed?.hasFinalResult) {
    return { ok: false, reason: "stale_turn_result", message: "CLI 开启了新轮次但未正常结束，未交付任何内容。" };
  }
  if (!parsed?.hasFinalResult) {
    return { ok: false, reason: "missing_terminal_frame", message: "CLI 未返回主会话成功终帧，未交付任何内容。" };
  }
  if (!parsed?.hasExtractedText || !String(parsed?.text || "").trim()) {
    return { ok: false, reason: "empty_final_result", message: "CLI 未返回有效的最终结果正文，未交付任何内容。" };
  }
  return { ok: true };
}

export function formatSteerResultActivityBody(status, { via = "", reason = "" } = {}) {
  const safeStatus = STEER_RESULT_STATUSES.has(status) ? status : "unknown";
  const base =
    safeStatus === "started" && via === "interrupt_continue"
      ? "已中断上一轮，正在按补充要求继续（不代表助手已采纳）。"
      : (STEER_RESULT_STATUS_COPY[safeStatus] || STEER_RESULT_STATUS_COPY.unknown);
  const details = [];
  if (via && STEER_RESULT_VIAS.has(via)) details.push(`方式：${via}`);
  if (
    reason &&
    STEER_RESULT_REASONS.has(reason) &&
    safeStatus !== "steered" &&
    safeStatus !== "queued" &&
    safeStatus !== "started"
  ) {
    details.push(`原因：${reason}`);
  }
  return details.length ? `${base}（${details.join("，")}）` : base;
}
