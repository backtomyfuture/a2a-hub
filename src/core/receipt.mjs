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
    throw makeHttpError(`无法传递思考等级「${level}」`, 400, "thinking_not_supported");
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
  if (schemaArgs && !rawTpl.includes("{schema_args}")) {
    const doubleDashPromptRe = /((?:^|\s)--\s+\{prompt(?:_file)?\})/;
    const promptFlagRe = /((?:^|\s)(?:-[A-Za-z]|--[A-Za-z0-9-]+)\s+\{prompt(?:_file)?\})/;
    if (doubleDashPromptRe.test(rawTpl)) {
      rawTpl = rawTpl.replace(doubleDashPromptRe, " {schema_args}$1");
    } else if (promptFlagRe.test(rawTpl)) {
      rawTpl = rawTpl.replace(promptFlagRe, " {schema_args}$1");
    } else if (rawTpl.includes("{prompt}")) {
      rawTpl = rawTpl.replace("{prompt}", "{schema_args} {prompt}");
    } else if (rawTpl.includes("{prompt_file}")) {
      rawTpl = rawTpl.replace("{prompt_file}", "{schema_args} {prompt_file}");
    } else if (/(?:^|\s)\{cwd\}\s+-\s*$/.test(rawTpl)) {
      rawTpl = rawTpl.replace(/((?:^|\s)\{cwd\}\s+-\s*)$/, " {schema_args}$1");
    } else if (/(?:^|\s)-\s*$/.test(rawTpl)) {
      rawTpl = rawTpl.replace(/((?:^|\s)-\s*)$/, " {schema_args}$1");
    } else {
      rawTpl = `${rawTpl} {schema_args}`;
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

function parseEventList(events, raw) {
  let sessionId = "";
  let runId = "";
  let actualModel = "";
  let threadLink = "";
  let finalResultText = "";
  let itemErrorFallback = "";
  const messageChunks = [];
  const deltaChunks = [];
  let lastUsage = null;
  let isError = false;

  const NON_TEXT_EVENT_TYPES = new Set([
    "step_start",
    "system",
    "thinking",
    "user",
    "tool_call",
    "tool_use",
    "tool_result",
    "tool_execution_start",
    "tool_execution_end",
    "progress",
  ]);

  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    const evSession = pickSessionId(ev);
    if (evSession) {
      sessionId = evSession;
    } else if (ev.type === "session" && ev.id) {
      sessionId = String(ev.id);
    }
    const evRunId = pickRunId(ev);
    if (evRunId) runId = evRunId;
    const evModel = pickModel(ev);
    if (evModel) {
      actualModel = evModel;
    }
    const evLink = pickThreadLink(ev);
    if (evLink) {
      threadLink = evLink;
    }

    // 终态 result/completion 明确声明 is_error: false 时，清除流中间曾出现的可恢复错误标记
    if ((ev.type === "result" || ev.type === "completion") && ev.is_error === false) {
      isError = false;
    } else if (
      ev.is_error === true ||
      ev.subtype === "failure" ||
      ev.subtype === "error" ||
      ev.type === "error" ||
      ev.type === "turn.failed" ||
      ev.type === "response.failed" ||
      (ev.type === "message_end" && ev.message?.role === "assistant" && ev.message?.stopReason === "error")
    ) {
      isError = true;
    }

    const resultPayload =
      ev.type === "result"
        ? (ev.result !== undefined ? ev.result : (ev.response !== undefined ? ev.response : ev.output))
        : undefined;
    const resultExtracted =
      ev.type === "result" && resultPayload !== undefined
        ? (extractContentText(resultPayload) || (typeof resultPayload === "string" ? resultPayload : JSON.stringify(resultPayload)))
        : "";
    if (ev.type === "result" && resultPayload !== undefined && !(ev.is_error === true && !String(resultExtracted).trim())) {
      // 终态 result 字段已汇总最终答复，避免与前序 assistant 分片重复拼接
      finalResultText = resultExtracted;
    } else if (ev.type === "completion" && (typeof ev.finalText === "string" || typeof ev.result === "string" || typeof ev.text === "string")) {
      finalResultText = String(ev.finalText ?? ev.result ?? ev.text ?? "");
    } else if (ev.type === "run_result" && typeof ev.text === "string") {
      finalResultText = ev.text;
    } else if (
      ev.type === "error" ||
      ev.type === "turn.failed" ||
      ev.type === "response.failed" ||
      (ev.type === "result" && ev.is_error === true)
    ) {
      // Amp/Claude/Codex/Responses 失败事件常把原因藏在 nested error/response.error 里；提取人话避免泄露裸 JSONL。
      const errCandidates = [
        ev.error,
        ev.response?.error,
        ev.item?.error,
        ev.item?.message,
        ev.item?.text,
        ev.message,
        ev.detail,
        ev.reason,
        ev.text,
      ];
      let errTxt = "";
      for (const cand of errCandidates) {
        if (cand === undefined || cand === null) continue;
        const extracted = extractErrorDetail(cand) || extractContentText(cand);
        if (extracted) {
          errTxt = extracted;
          break;
        }
      }
      if (errTxt) finalResultText = errTxt;
    } else if (ev.type === "item.completed" && ev.item?.type === "error") {
      // Codex 的 item.completed(type="error") 属于非致命告警，不置 isError、不覆盖助手正文，仅在无任何正文时作兜底。
      const errCandidates = [
        ev.item?.error,
        ev.item?.message,
        ev.item?.text,
        ev.error,
        ev.message,
        ev.detail,
        ev.reason,
        ev.text,
      ];
      for (const cand of errCandidates) {
        if (cand === undefined || cand === null) continue;
        const extracted = extractErrorDetail(cand) || extractContentText(cand);
        if (extracted) {
          itemErrorFallback = extracted;
          break;
        }
      }
    } else if (ev.type === "message" && ev.role === "assistant" && (ev.content !== undefined || typeof ev.text === "string")) {
      const chunk = ev.content !== undefined ? extractContentText(ev.content) : String(ev.text || "");
      if (chunk) messageChunks.push(chunk);
    } else if (ev.type === "item.completed" && ev.item?.type === "agent_message" && ev.item?.text) {
      messageChunks.push(String(ev.item.text));
    } else if (ev.type === "text" && (ev.part?.text || typeof ev.content === "string" || typeof ev.text === "string")) {
      const chunk = ev.part?.text || ev.content || ev.text;
      if (chunk) messageChunks.push(String(chunk));
    } else if (ev.type === "assistant" && ev.message?.content !== undefined) {
      const chunk = extractContentText(ev.message.content);
      if (chunk) messageChunks.push(chunk);
    } else if (ev.type === "message_end" && ev.message?.role === "assistant") {
      if (ev.message?.content !== undefined) {
        const chunk = extractContentText(ev.message.content);
        if (chunk) messageChunks.push(chunk);
      }
      if (ev.message?.stopReason === "error" && ev.message?.errorMessage && !finalResultText) {
        finalResultText = String(ev.message.errorMessage);
      }
    } else if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta" && typeof ev.delta?.text === "string") {
      deltaChunks.push(ev.delta.text);
    } else if (
      ev.type === "message_update" &&
      ev.assistantMessageEvent?.type === "text_delta" &&
      typeof ev.assistantMessageEvent?.delta === "string"
    ) {
      deltaChunks.push(ev.assistantMessageEvent.delta);
    } else if ((ev.type === "response_delta" || ev.type === "delta") && typeof (ev.text ?? ev.delta) === "string") {
      deltaChunks.push(String(ev.text ?? ev.delta));
    } else if (
      typeof ev.result === "string" &&
      !NON_TEXT_EVENT_TYPES.has(ev.type) &&
      ev.role !== "user" &&
      ev.role !== "tool" &&
      ev.message?.role !== "user" &&
      ev.message?.role !== "tool"
    ) {
      messageChunks.push(ev.result);
    } else if (
      typeof ev.text === "string" &&
      !NON_TEXT_EVENT_TYPES.has(ev.type) &&
      ev.role !== "user" &&
      ev.role !== "tool" &&
      ev.message?.role !== "user" &&
      ev.message?.role !== "tool"
    ) {
      messageChunks.push(ev.text);
    }

    const evUsage = ev.usage || (ev.type === "message_end" ? ev.message?.usage : null);
    if (evUsage || ev.total_cost_usd !== undefined) {
      lastUsage = mergeUsageRecord(lastUsage, evUsage, ev.total_cost_usd);
    }
  }

  const extractedText =
    finalResultText.trim() ||
    messageChunks.join("\n").trim() ||
    deltaChunks.join("").trim() ||
    itemErrorFallback.trim();
  const hasExtractedText = Boolean(extractedText);
  return {
    text: extractedText || raw,
    sessionId,
    ...(runId ? { runId } : {}),
    actualModel,
    threadLink,
    usage: lastUsage,
    structured: events,
    isError,
    status: "",
    needsInput: false,
    hasExtractedText,
  };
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

// 敏感键名正则：支持常见带下划线/连字符前缀环境变量（如 AWS_SECRET_ACCESS_KEY / AWS_ACCESS_KEY_ID / DB_PASSWORD / STRIPE_API_KEY），
// 前缀段采用字符集互斥的分段写法避免 ReDoS 回溯，且不误伤 token_count / password_policy / api_key_id 等非凭据键。
const SENSITIVE_KV_KEY_INNER = String.raw`(?:[A-Za-z0-9]{1,24}[_-]){0,6}(?:api[_-]?key|access[_-]?key(?:[_-]?id)?|secret(?:[_-](?:access[_-]?)?key|[_-]?token|[_-]?value)?|password|passwd|private[_-]?key|(?:access|auth|refresh|session|api|bearer|client)[_-]?token|token|authorization|(?:set[_-])?cookie)`;
const SENSITIVE_KV_KEY_SRC = String.raw`(?<![A-Za-z0-9_-])(["']?${SENSITIVE_KV_KEY_INNER}["']?)`;
const SENSITIVE_KV_DQ_RE = new RegExp(`${SENSITIVE_KV_KEY_SRC}(\\s*[:=：]\\s*)"([^"\\\\\\r\\n]*(?:\\\\.[^"\\\\\\r\\n]*)*)"`, "gi");
const SENSITIVE_KV_SQ_RE = new RegExp(`${SENSITIVE_KV_KEY_SRC}(\\s*[:=：]\\s*)'([^'\\\\\\r\\n]*(?:\\\\.[^'\\\\\\r\\n]*)*)'`, "gi");
const SENSITIVE_KV_UNCLOSED_DQ_RE = new RegExp(`${SENSITIVE_KV_KEY_SRC}(\\s*[:=：]\\s*)"([^"\\\\\\r\\n]*(?:\\\\.[^"\\\\\\r\\n]*)*\\\\?)$`, "gim");
const SENSITIVE_KV_UNCLOSED_SQ_RE = new RegExp(`${SENSITIVE_KV_KEY_SRC}(\\s*[:=：]\\s*)'([^'\\\\\\r\\n]*(?:\\\\.[^'\\\\\\r\\n]*)*\\\\?)$`, "gim");
// URL 查询参数专用规则（紧邻 ? 或 &）：在 & / # 处停止，保留后续合法查询参数与锚点。
const SENSITIVE_QUERY_KV_RE = new RegExp(`([?&])(${SENSITIVE_KV_KEY_INNER})(\\s*=\\s*)([^\\s"',}&#]{8,})`, "gi");
// Cookie 数组形态（置于引号规则前）：覆盖 Node 错误对象、多行与值内含 `]` 的 `set-cookie: [...]`。
const SENSITIVE_COOKIE_ARRAY_OPEN_RE =
  /(?<![A-Za-z0-9_-])(["']?(?:set[_-])?cookie["']?)([ \t]*:[ \t]*)\[/gi;
const MAX_COOKIE_ARRAY_SCAN_LEN = 8192;

// 单遍线性扫描 Cookie 数组值（支持跨多行与引号/转义），消除回溯并保持幂等。
function redactCookieArrays(text) {
  if (!text || !text.includes("[")) return text;
  SENSITIVE_COOKIE_ARRAY_OPEN_RE.lastIndex = 0;
  let out = "";
  let cursor = 0;
  let m;
  while ((m = SENSITIVE_COOKIE_ARRAY_OPEN_RE.exec(text)) !== null) {
    const openBracketIdx = m.index + m[0].length - 1;
    const scanStart = openBracketIdx + 1;
    const scanLimit = Math.min(text.length, scanStart + MAX_COOKIE_ARRAY_SCAN_LEN);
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
    SENSITIVE_COOKIE_ARRAY_OPEN_RE.lastIndex = endIdx;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}
// HTTP Cookie / Set-Cookie 头专用规则：统一单遍扫描至行尾并在回调内判定 `;`，彻底消除多段缺失 `;` 时的 O(n²) 回溯。
const SENSITIVE_COOKIE_QUOTED_MULTI_RE =
  /(?<![A-Za-z0-9_"'`-])((?:set[_-])?cookie)([ \t]*:[ \t]*)(?=["'])([^\r\n]+)/gi;
const SENSITIVE_COOKIE_HEADER_RE =
  /(?<![A-Za-z0-9_"'`-])((?:set[_-])?cookie)([ \t]*:[ \t]*)(?!["'{[\r\n]|\[REDACTED\])([^\r\n]+)/gi;
const SENSITIVE_COOKIE_EQ_MULTI_RE =
  /(?<![A-Za-z0-9_-])((?:set[_-])?cookie)([ \t]*=[ \t]*)(?!\[REDACTED\])([^\r\n]+)/gi;
// 非查询串裸值 KV：保留 # 与 & 在值内以免 password=Pa#ssw0rdLong / Passw0rd&extra123 漏脱敏；
// 同时跳过前导 ?/&（由查询串规则处理）与紧随已脱敏 URL userinfo 的 `[REDACTED]@`（保护 @host/path 不被吞掉）。
const SENSITIVE_KV_BARE_RE = new RegExp(`(?<![A-Za-z0-9_?&-])(["']?${SENSITIVE_KV_KEY_INNER}["']?)(\\s*[:=：]\\s*)(?!\\[REDACTED\\]@)([^\\s"',}]{8,})`, "gi");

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

export function isExactHubFileUri(value) {
  return HUB_FILE_URI_EXACT_RE.test(String(value || "").trim());
}

// 端侧与 Hub 过程态动态/微脉搏共用的敏感凭据数据卫生兜底（非对抗恶意编码的加密边界）。
export function redactSensitiveText(input) {
  const step1 = String(input || "")
    // 优先整块脱敏 PEM/PGP 私钥（含日志被截断导致的未闭合块），避免被后续规则漏掉正文
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/gi, "[REDACTED]")
    // 厂商/中台前缀统一使用负向环视替代 \b，覆盖 export_ghp_... / key_sk-proj-... / token_ah_ag_... 等下划线紧邻前缀的场景
    .replace(/(?<![A-Za-z0-9])ah_(?:owner|dev|ag|tok|oa|or|rpt|hook|hk|oc|login|tr|ls|csrf)_[A-Za-z0-9_-]{8,}(?![A-Za-z0-9])/g, "[REDACTED]")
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
    .replace(/\b(Authorization\s*[:=：]\s*(?:Bearer|Basic|Token)\s+)([^\s"',}]{8,})/gi, "$1[REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/gi, "Bearer [REDACTED]");
  return redactCookieArrays(step1)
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
    .replace(SENSITIVE_KV_DQ_RE, (m, key, sep, val) => (val.length >= 4 ? `${key}${sep}"[REDACTED]"` : m))
    .replace(SENSITIVE_KV_SQ_RE, (m, key, sep, val) => (val.length >= 4 ? `${key}${sep}'[REDACTED]'` : m))
    // 未闭合引号（日志被截断的常见形态）：仅匹配同行直到行尾都没有对应闭合引号的值，不跨过同行已闭合键
    .replace(SENSITIVE_KV_UNCLOSED_DQ_RE, (m, key, sep, val) => (val.length >= 4 ? `${key}${sep}"[REDACTED]` : m))
    .replace(SENSITIVE_KV_UNCLOSED_SQ_RE, (m, key, sep, val) => (val.length >= 4 ? `${key}${sep}'[REDACTED]` : m))
    .replace(SENSITIVE_QUERY_KV_RE, "$1$2$3[REDACTED]")
    .replace(SENSITIVE_KV_BARE_RE, (m, key, sep, val) => {
      const rawKey = key.replace(/^["']|["']$/g, "").toLowerCase();
      const isCookieKey = rawKey === "cookie" || rawKey === "set-cookie" || rawKey === "set_cookie";
      if (isCookieKey && !sep.includes("=") && /^[a-z]+$/.test(val)) {
        return m;
      }
      return `${key}${sep}[REDACTED]`;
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
  const entryText = (m) =>
    (extractErrorDetail(m?.text ?? m?.content ?? m?.message ?? m?.error) || extractContentText(m?.text ?? m?.content ?? "")).trim();
  let lastAssistantText = "";
  let lastAssistantRunId = "";
  let lastErrorText = "";
  let lastSystemOrWarnText = "";
  let lastAnyNonUserText = "";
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
    const txt = entryText(m);
    if (!txt) continue;
    if (!lastErrorText && (type === "error" || role === "error")) {
      lastErrorText = txt;
    } else if (!lastSystemOrWarnText && (type === "system" || type === "warning" || role === "system" || role === "warning")) {
      lastSystemOrWarnText = txt;
    } else if (!lastAssistantText && (type === "assistant_message" || type === "assistant" || role === "assistant")) {
      lastAssistantText = txt;
      lastAssistantRunId = String(m.runId || m.run_id || "").trim();
    }
    if (!lastAnyNonUserText && role !== "user" && type !== "user" && type !== "user_message") {
      lastAnyNonUserText = txt;
    }
  }
  if (!lastErrorText) {
    const threadErrorTrusted =
      !strictRunId || (Boolean(targetRunId) && confirmedList.some((allowed) => runIdsMatch(targetRunId, allowed)));
    lastErrorText = (threadErrorTrusted ? extractErrorDetail(thread.error) : "") || extractErrorDetail(parsed.error) || "";
  }
  const lastFallbackText = lastErrorText || lastSystemOrWarnText || lastAssistantText || lastAnyNonUserText || "";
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

function parseSingleJsonObject(parsedJson, raw, stderrThreadId, stderrWaiting) {
  const statusStr = String(parsedJson.status || parsedJson.thread?.status || "").trim().toLowerCase();
  // 实测 T3 Code v0.1.15 等待输入时 JSON 输出 status: "waiting"（同时兼容未来可能的 "needs_input"）。
  const needsInput = statusStr === "waiting" || statusStr === "needs_input";
  const isCancelled = statusStr === "cancelled" || statusStr === "canceled" || statusStr === "interrupted";
  const nestedErr = parsedJson.resultRun?.error ?? parsedJson.thread?.error;
  const hasErrField = Boolean(
    (typeof parsedJson.error === "string" ? parsedJson.error.trim().length > 0 : parsedJson.error) ||
    (typeof nestedErr === "string" ? nestedErr.trim().length > 0 : nestedErr)
  );
  const isError = Boolean(
    parsedJson.is_error ||
      parsedJson.subtype === "failure" ||
      parsedJson.subtype === "error" ||
      statusStr === "failed" ||
      statusStr === "error" ||
      isCancelled ||
      hasErrField
  );
  const candidateKeys = [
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
  if (hasCandidate) {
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
  };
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
  const raw = String(stdout || "").trim();
  const stderrText = String(stderr || "").trim();
  const stderrWaiting = T3_WAITING_STDERR_RE.test(stderrText);
  const stderrThreadId = stderrWaiting ? extractWaitingThreadIdFromStderr(stderrText) : "";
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
    return parseEventList(parsedJson, raw);
  }

  // 2) 单对象 JSON（如 Claude Code / Droid / Agy / Cursor / Grok / Qwen / T3 -p --output-format json）
  if (isPlainJsonObject(parsedJson)) {
    return parseSingleJsonObject(parsedJson, raw, stderrThreadId, stderrWaiting);
  }

  // 3) JSONL 事件流（如 Amp / Claude / Codex / OpenCode / Kimi / Cline / Pi / Kilo）
  if (outputMode === "jsonl" || outputMode === "auto") {
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const parsedLines = lines.map(tryParseJson);
    const events = parsedLines.filter(isPlainJsonObject);
    if (outputMode === "jsonl") {
      if (events.length > 0) {
        return parseEventList(events, raw);
      }
      const singleFallback = tryParseJson(raw);
      if (Array.isArray(singleFallback) && singleFallback.some((it) => it && typeof it === "object")) {
        return parseEventList(singleFallback, raw);
      }
      if (isPlainJsonObject(singleFallback)) {
        return parseSingleJsonObject(singleFallback, raw, stderrThreadId, stderrWaiting);
      }
    } else if (events.length >= 2) {
      // auto 模式下仅当至少存在 2 条 JSON 事件且严格过半为 JSON 对象（且首/末行为 JSON 对象）时才按 JSONL 解析，
      // 防止「1 行说明 + 1 行示例 JSON」的两行纯文本被误判为 JSONL 劫持正文。
      const firstIsObj = isPlainJsonObject(parsedLines[0]);
      const lastIsObj = isPlainJsonObject(parsedLines[parsedLines.length - 1]);
      if (events.length * 2 > lines.length && (firstIsObj || lastIsObj)) {
        return parseEventList(events, raw);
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
      return parseSingleJsonObject(extractedObj, raw, stderrThreadId, stderrWaiting);
    }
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

export function formatSteerResultActivityBody(status, { via = "", reason = "" } = {}) {
  const safeStatus = STEER_RESULT_STATUSES.has(status) ? status : "unknown";
  const base = STEER_RESULT_STATUS_COPY[safeStatus] || STEER_RESULT_STATUS_COPY.unknown;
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
