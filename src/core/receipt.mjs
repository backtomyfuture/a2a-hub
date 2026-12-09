// 本地 CLI 执行命令构造与输出回执解析（支持 Claude JSON、Codex JSONL、OpenCode JSON 与纯文本）。

import {
  expandCommandHomeTokens,
  expandWorkerCwdPath,
  findCliSpec,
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
  const thinkingSpec =
    worker?.thinking ||
    findCliSpec(worker?.platform)?.thinking ||
    findCliSpec(worker?.key)?.thinking ||
    null;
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

  const explicitWorkspaceDir = String(workspaceDir || "").trim();
  const rawCwd = String(worker.cwd || "").trim();
  const effectiveRawCwd = isT3 && (!rawCwd || rawCwd === "~") ? "~/.t3/scratch" : rawCwd;
  const resolvedCwd = explicitWorkspaceDir
    ? explicitWorkspaceDir
    : effectiveRawCwd
      ? expandWorkerCwdPath(effectiveRawCwd, { specKey: worker.platform || worker.key || "" })
      : process.cwd();

  const replacements = new Map([
    ["{prompt}", shellQuote(prompt)],
    ["{prompt_file}", shellQuote(promptFile)],
    ["{session}", shellQuote(sessionId)],
    ["{model_args}", modelSlotValue],
    ["{thinking_args}", thinkingArgs],
    ["{model}", shellQuote(effectiveModel)],
    ["{cwd}", shellQuote(resolvedCwd)],
  ]);

  const out = rawTpl.replace(
    /\{(?:prompt|prompt_file|session|model_args|thinking_args|model|cwd)\}/g,
    (token) => replacements.get(token) ?? token
  );
  return out.replace(/\s{2,}/g, " ").trim();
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

function pickModel(obj) {
  if (!obj || typeof obj !== "object") return "";
  const candidates = [
    obj.model,
    obj.message?.model,
    obj.item?.model,
    obj.response?.model,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c.trim();
  }
  return "";
}

function parseEventList(events, raw) {
  let sessionId = "";
  let actualModel = "";
  let finalResultText = "";
  const messageChunks = [];
  let lastUsage = null;
  let isError = false;

  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    const evSession = pickSessionId(ev);
    if (evSession) {
      sessionId = evSession;
    } else if (ev.type === "session" && ev.id) {
      sessionId = String(ev.id);
    }
    const evModel = pickModel(ev);
    if (evModel) {
      actualModel = evModel;
    }

    if (ev.is_error === true || ev.subtype === "failure" || ev.subtype === "error" || ev.type === "error") {
      isError = true;
    }

    if (ev.type === "result" && ev.result !== undefined) {
      // 终态 result 字段已汇总最终答复，避免与前序 assistant 分片重复拼接
      finalResultText = extractContentText(ev.result) || (typeof ev.result === "string" ? ev.result : JSON.stringify(ev.result));
    } else if (ev.type === "run_result" && typeof ev.text === "string") {
      finalResultText = ev.text;
    } else if (ev.type === "error" || (ev.type === "result" && ev.is_error === true)) {
      // Amp 欠费等失败的 result 事件不带 result 字段，原因只在 error 里；漏取会回退成整段原始 JSONL
      const errCand = ev.error ?? ev.message ?? ev.text;
      const errTxt = errCand !== undefined ? (extractContentText(errCand) || (typeof errCand === "string" ? errCand : JSON.stringify(errCand))) : "";
      if (errTxt) finalResultText = errTxt;
    } else if (ev.type === "message" && ev.role === "assistant" && ev.content !== undefined) {
      const chunk = extractContentText(ev.content);
      if (chunk) messageChunks.push(chunk);
    } else if (ev.type === "item.completed" && ev.item?.type === "agent_message" && ev.item?.text) {
      messageChunks.push(String(ev.item.text));
    } else if (ev.type === "text" && ev.part?.text) {
      messageChunks.push(String(ev.part.text));
    } else if (ev.type === "assistant" && ev.message?.content !== undefined) {
      const chunk = extractContentText(ev.message.content);
      if (chunk) messageChunks.push(chunk);
    } else if (ev.type === "message_end" && ev.message?.role === "assistant" && ev.message?.content !== undefined) {
      const chunk = extractContentText(ev.message.content);
      if (chunk) messageChunks.push(chunk);
    } else if (typeof ev.result === "string") {
      messageChunks.push(ev.result);
    } else if (typeof ev.text === "string" && !["step_start", "system", "thinking"].includes(ev.type)) {
      messageChunks.push(ev.text);
    }

    if (ev.usage || ev.total_cost_usd !== undefined) {
      lastUsage = ev.usage || { total_cost_usd: ev.total_cost_usd };
    }
  }

  const extractedText = finalResultText.trim() || messageChunks.join("\n").trim();
  const hasExtractedText = Boolean(extractedText);
  return {
    text: extractedText || raw,
    sessionId,
    actualModel,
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

// 解析 `t3 thread show <threadId> --json --messages N` 输出，提取最近一条 assistant 文本、直达链接与待审批数。
export function parseT3ThreadShowOutput(stdout) {
  const raw = String(stdout || "").trim();
  if (!raw) return null;
  const parsed = tryParseJson(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const thread = parsed.thread && typeof parsed.thread === "object" ? parsed.thread : {};
  const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
  let lastAssistantText = "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || typeof m !== "object") continue;
    const role = String(m.role || "").trim().toLowerCase();
    if (role !== "assistant") continue;
    const txt = extractContentText(m.text ?? m.content ?? "").trim();
    if (txt) {
      lastAssistantText = txt;
      break;
    }
  }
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
    pendingRequestCount: Math.max(0, Math.trunc(Number(thread.pendingRequestCount || 0) || 0)),
    lastAssistantText,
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
  const pendingCount = Math.max(0, Math.trunc(Number(threadInfo?.pendingRequestCount || 0) || 0));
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

export function formatCliFailure(parsed, stderr = "", code = 1) {
  const errText = String(stderr || "").trim();
  const outText = String(parsed?.text || "").trim();
  const statusStr = String(parsed?.status || "").trim().toLowerCase();
  const isCancelledNoBody =
    Boolean(parsed?.structured) &&
    !parsed?.hasExtractedText &&
    ["cancelled", "canceled", "interrupted"].includes(statusStr);
  let msg = "";
  if (isCancelledNoBody) {
    msg = "T3 Code 线程已被中断或取消。";
  } else if (parsed?.isError && outText) {
    msg = outText;
  } else if (parsed?.structured && outText) {
    const nonEmptyErrLines = errText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const onlyHarmlessWarnings =
      nonEmptyErrLines.length === 0 ||
      nonEmptyErrLines.every((l) => /^(warning|ignored)\b/i.test(l));
    msg = onlyHarmlessWarnings ? outText : `${outText}\n${errText}`;
  } else {
    msg = (errText || outText || `exit_code=${code}`).trim();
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
  return appendHintWithinLimit(msg, actionHint, 1000);
}

export function parseCliOutput(stdout, stderr = "") {
  const raw = String(stdout || "").trim();
  const stderrText = String(stderr || "").trim();
  const stderrWaiting = T3_WAITING_GENERIC_RE.test(stderrText);
  const stderrThreadId = stderrWaiting ? extractWaitingThreadIdFromStderr(stderrText) : "";
  if (!raw) {
    return {
      text: stderrText,
      sessionId: stderrThreadId,
      actualModel: "",
      usage: null,
      structured: null,
      isError: false,
      status: stderrWaiting ? "waiting" : "",
      needsInput: stderrWaiting,
      hasExtractedText: false,
    };
  }

  const parsedJson = tryParseJson(raw);

  // 1) 顶层 JSON 事件数组（如 CodeBuddy -p --output-format json）
  if (Array.isArray(parsedJson) && parsedJson.some((it) => it && typeof it === "object")) {
    return parseEventList(parsedJson, raw);
  }

  // 2) 单对象 JSON（如 Claude Code / Droid / Agy / Cursor / Grok / Qwen / T3 -p --output-format json）
  if (parsedJson && typeof parsedJson === "object" && !Array.isArray(parsedJson)) {
    const statusStr = String(parsedJson.status || "").trim().toLowerCase();
    // 实测 T3 Code v0.1.15 等待输入时 JSON 输出 status: "waiting"（同时兼容未来可能的 "needs_input"）。
    const needsInput = statusStr === "waiting" || statusStr === "needs_input";
    const isCancelled = statusStr === "cancelled" || statusStr === "canceled" || statusStr === "interrupted";
    const hasErrField =
      typeof parsedJson.error === "string"
        ? parsedJson.error.trim().length > 0
        : Boolean(parsedJson.error);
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
      hasCandidate = true;
      break;
    }
    const extracted = hasCandidate ? extractContentText(candidate) : "";
    const resolved = hasCandidate
      ? (extracted || (typeof candidate === "string" ? candidate : JSON.stringify(candidate)))
      : "";
    const textStr = typeof resolved === "string" ? resolved : JSON.stringify(resolved);
    const hasExtractedText = Boolean(hasCandidate && textStr.trim());
    // 兼容 Claude 等 CLI 最后一轮仅调用工具返回 result: "" 的原有语义：返回空串交给上层展示占位文案，
    // 绝不把含 session_id/usage 的整段原始 JSON 暴露成任务摘要；等待态/取消态/无正文键时则保留 raw。
    const text = hasExtractedText
      ? textStr
      : (sawEmptyStringCandidate && !needsInput && !isCancelled ? "" : raw);
    const sessionId = pickSessionId(parsedJson) || (needsInput ? stderrThreadId : "");
    const actualModel = pickModel(parsedJson);
    const usage =
      parsedJson.usage ||
      (parsedJson.total_cost_usd !== undefined ? { total_cost_usd: parsedJson.total_cost_usd } : null);
    return {
      text,
      sessionId,
      actualModel,
      usage,
      structured: parsedJson,
      isError,
      status: statusStr,
      needsInput,
      hasExtractedText,
    };
  }

  // 3) JSONL 事件流（如 Amp / Claude / Codex / OpenCode / Kimi / Cline / Pi / Kilo）
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const events = lines.map(tryParseJson).filter((ev) => ev && typeof ev === "object");
  if (events.length > 0) {
    return parseEventList(events, raw);
  }

  // 4) 纯文本回退
  return {
    text: raw,
    sessionId: stderrThreadId,
    actualModel: "",
    usage: null,
    structured: null,
    isError: false,
    status: stderrWaiting ? "waiting" : "",
    needsInput: stderrWaiting,
    hasExtractedText: false,
  };
}
