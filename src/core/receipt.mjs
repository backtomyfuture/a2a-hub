// 本地 CLI 执行命令构造与输出回执解析（支持 Claude JSON、Codex JSONL、OpenCode JSON 与纯文本）。

import { findCliSpec } from "./cli-catalog.mjs";
import { buildThinkingArgs, isThinkingEmbeddedInModel, isValidModelInput, shellQuote } from "./thinking.mjs";

export { shellQuote };

export function buildModelArgs(modelFlag, model) {
  const m = String(model || "").trim();
  const flag = String(modelFlag || "").trim();
  if (!m || !flag) return "";
  return `${flag} ${shellQuote(m)}`;
}

// 用单遍占位符替换已知模板变量，绝不使用任意代码求值，同时兼容无 {thinking_args} 的旧模板。
export function renderWorkerCommand({
  worker,
  prompt,
  promptFile,
  sessionId = "",
  model = "",
  thinkingLevel = "",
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
  const modelArgs = buildModelArgs(worker.model_flag, effectiveModel);

  const shouldSuppressThinking =
    isThinkingEmbeddedInModel(effectiveModel, worker.platform || worker.key) ||
    (Array.isArray(worker.model_catalog) &&
      worker.model_catalog.some(
        (m) => m && m.id === effectiveModel && (m.options?.thinking_embedded === true || m.options?.thinking === false)
      ));
  const effectiveThinking = shouldSuppressThinking ? "" : (thinkingLevel || "");
  const thinkingSpec =
    worker.thinking ||
    findCliSpec(worker.platform)?.thinking ||
    findCliSpec(worker.key)?.thinking ||
    null;
  const { args: thinkingArgs } = buildThinkingArgs(thinkingSpec, effectiveThinking);

  let rawTpl = String(tpl);
  const hasThinkingToken = rawTpl.includes("{thinking_args}");
  // 老版本 workers.json 若未包含 {thinking_args}：
  // 1) 有 {model_args} 时紧跟在 modelArgs 后；
  // 2) 两处都没有但有 {prompt}（如旧版 Amp resume 的 `-x {prompt}`），插在引导提示词的 flag 或 {prompt} 之前。
  const hasModelArgsToken = rawTpl.includes("{model_args}");
  const modelSlotValue =
    !hasThinkingToken && thinkingArgs && hasModelArgsToken
      ? [modelArgs, thinkingArgs].filter(Boolean).join(" ")
      : modelArgs;
  if (!hasThinkingToken && thinkingArgs && !hasModelArgsToken && rawTpl.includes("{prompt}")) {
    const promptFlagRe = /((?:^|\s)(?:-[A-Za-z]|--[A-Za-z0-9-]+)\s+\{prompt\})/;
    if (promptFlagRe.test(rawTpl)) {
      rawTpl = rawTpl.replace(promptFlagRe, " {thinking_args}$1");
    } else {
      rawTpl = rawTpl.replace("{prompt}", "{thinking_args} {prompt}");
    }
  }

  const replacements = new Map([
    ["{prompt}", shellQuote(prompt)],
    ["{prompt_file}", shellQuote(promptFile)],
    ["{session}", shellQuote(sessionId)],
    ["{model_args}", modelSlotValue],
    ["{thinking_args}", thinkingArgs],
    ["{model}", shellQuote(effectiveModel)],
    ["{cwd}", shellQuote(worker.cwd || process.cwd())],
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

  return {
    text: finalResultText.trim() || messageChunks.join("\n").trim() || raw,
    sessionId,
    actualModel,
    usage: lastUsage,
    structured: events,
    isError,
  };
}

export function formatCliFailure(parsed, stderr = "", code = 1) {
  const errText = String(stderr || "").trim();
  const outText = String(parsed?.text || "").trim();
  let msg = "";
  if (parsed?.isError && outText) {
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
  if (code === 2) {
    const prefix = "needs_input (exit 2)：进程等待用户输入。若已捕获 session 则已保存，可在同一 context 再次派给该 Worker 续聊。";
    msg = msg ? `${prefix}\n${msg}` : prefix;
  }
  return msg.slice(0, 1000);
}

export function parseCliOutput(stdout, stderr = "") {
  const raw = String(stdout || "").trim();
  if (!raw) {
    return {
      text: String(stderr || "").trim(),
      sessionId: "",
      actualModel: "",
      usage: null,
      structured: null,
      isError: false,
    };
  }

  const parsedJson = tryParseJson(raw);

  // 1) 顶层 JSON 事件数组（如 CodeBuddy -p --output-format json）
  if (Array.isArray(parsedJson) && parsedJson.some((it) => it && typeof it === "object")) {
    return parseEventList(parsedJson, raw);
  }

  // 2) 单对象 JSON（如 Claude Code / Droid / Agy / Cursor / Grok / Qwen -p --output-format json）
  if (parsedJson && typeof parsedJson === "object" && !Array.isArray(parsedJson)) {
    const isError = Boolean(
      parsedJson.is_error ||
        parsedJson.subtype === "failure" ||
        parsedJson.subtype === "error" ||
        parsedJson.error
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
      "error",
    ];
    let candidate;
    for (const key of candidateKeys) {
      const val = parsedJson[key];
      if (val === undefined || val === null) continue;
      if (typeof val === "string" && val.trim() === "") continue;
      candidate = val;
      break;
    }
    const extracted = candidate !== undefined ? extractContentText(candidate) : "";
    const text =
      extracted ||
      (typeof candidate === "string" ? candidate : candidate !== undefined ? JSON.stringify(candidate) : raw);
    const sessionId = pickSessionId(parsedJson);
    const actualModel = pickModel(parsedJson);
    const usage =
      parsedJson.usage ||
      (parsedJson.total_cost_usd !== undefined ? { total_cost_usd: parsedJson.total_cost_usd } : null);
    return {
      text: typeof text === "string" ? text : JSON.stringify(text),
      sessionId,
      actualModel,
      usage,
      structured: parsedJson,
      isError,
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
    sessionId: "",
    actualModel: "",
    usage: null,
    structured: null,
    isError: false,
  };
}
