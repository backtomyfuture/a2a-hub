// 中台定时表单与外部打卡片段共用辅助（被 schedule-drawer.js 与 schedule-modal.js 复用）。

import {
  cronToHumanState,
  humanToCron,
  previewNextRunText,
} from "../cron-human.js";
import { uiIcon } from "../icons.js";
import { store } from "../state.js";
import {
  agentDisplayName,
  bindAgentModelThinkingPair,
  effectiveAgentModel,
  escapeHtml,
  isEligibleCoordinatorAgent,
  isScriptAgent,
  parseCoordinatorGuardrails,
  renderAgentModelThinkingPair,
  renderScriptInputsFields,
  resolveThinkingControlState,
  showToast,
  sortAgentsForDisplay,
} from "../utils.js";
import { pickSuggestedStepAgents, renderAgentPills } from "./agent-picker.js";

export const MAX_HUB_SCHEDULE_STEPS = 6;

const CHECK_PARAM_PLACEHOLDER_RE = /\{\s*(secret:)?params\.([A-Za-z0-9_.-]+)\s*\}/g;

export function extractCheckParamRefs(sources = []) {
  const map = new Map();
  for (const src of sources) {
    if (typeof src !== "string" || !src) continue;
    for (const m of src.matchAll(CHECK_PARAM_PLACEHOLDER_RE)) {
      const isSecret = Boolean(m[1]);
      const key = m[2];
      const prev = map.get(key);
      map.set(key, { key, isSecret: Boolean(prev?.isSecret || isSecret) });
    }
  }
  return [...map.values()];
}

const FREQ_OPTIONS = [
  { id: "daily", label: "每天" },
  { id: "weekdays", label: "工作日" },
  { id: "weekly", label: "每周" },
  { id: "monthly", label: "每月" },
  { id: "interval", label: "固定间隔" },
  { id: "custom", label: "高级 Cron" },
];

const WEEKDAY_BUTTONS = [
  { val: 1, label: "一" },
  { val: 2, label: "二" },
  { val: 3, label: "三" },
  { val: 4, label: "四" },
  { val: 5, label: "五" },
  { val: 6, label: "六" },
  { val: 0, label: "日" },
];

export const EDGE_EVERY_PRESETS = [
  { id: "15m", min: 15, label: "每 15 分钟" },
  { id: "1h", min: 60, label: "每小时" },
  { id: "1d", min: 1440, label: "每天一次" },
  { id: "6d", min: 8640, label: "每 6 天一次" },
  { id: "7d", min: 10080, label: "每周一次" },
];

export function slugifyScheduleId(rawName, fallback = "job") {
  const cleaned = String(rawName || "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || `${fallback}-${Date.now().toString(36).slice(-4)}`;
}

function shellQuote(arg) {
  const s = String(arg ?? "");
  if (/^[A-Za-z0-9._:/@-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function buildEdgeQuickSnippets({ hubUrl, schId, schName, every }) {
  const base = String(hubUrl || globalThis.location?.origin || "http://127.0.0.1:8787").replace(/\/+$/, "");
  const safeId = /^[A-Za-z0-9._-]+$/.test(String(schId || "").trim())
    ? String(schId).trim()
    : slugifyScheduleId(schId || schName, "my-job");
  const safeName = String(schName || safeId).trim() || safeId;
  const safeEvery = String(every || "1d").trim() || "1d";

  const okJson = JSON.stringify({ name: safeName, every: safeEvery, summary: "简短结果" });
  const errJson = JSON.stringify({ name: safeName, every: safeEvery, error: "失败原因" });

  const botPrompt = `每次执行完「${safeName}」后，顺手用 curl POST 一次 ${base}/api/v1/schedules/${safeId}/runs （带上你原有的 Authorization 头），成功传 ${shellQuote(okJson)}，失败传 ${shellQuote(errJson)}，不用等待或处理返回。`;
  const cliWrap = `ah schedule run ${safeId} --name ${shellQuote(safeName)} --every ${shellQuote(safeEvery)} -- <你的原命令>`;
  return { botPrompt, cliWrap };
}

export function isEventSchedule(sch) {
  return Boolean(sch && sch.driver === "hub" && (sch.trigger_type === "event" || sch.task_template?.trigger?.type === "event"));
}

// 统一通知投递状态解析（列表、抽屉与筛选共用，严禁把静音/未命中/无记录误判为推送失败）
export function resolveNotifyDeliveryStatus(delivery) {
  const st = String(delivery?.status || "").trim().toLowerCase();
  if (st === "sent") {
    return {
      status: "sent",
      tone: "ok",
      label: `已送达 (${Number(delivery.sent || 0)}/${Number(delivery.total || 0)})`,
      isFailure: false,
    };
  }
  if (st === "partial") {
    return {
      status: "partial",
      tone: "warn",
      label: `部分送达 (${Number(delivery.sent || 0)}/${Number(delivery.total || 0)})`,
      isFailure: true,
    };
  }
  if (st === "failed") {
    return {
      status: "failed",
      tone: "err",
      label: "通知未送达",
      isFailure: true,
    };
  }
  if (st === "muted") {
    return { status: "muted", tone: "muted", label: "已静音（主动关闭提醒）", isFailure: false };
  }
  if (st === "no_channels") {
    return { status: "no_channels", tone: "warn", label: "未配置通知渠道", isFailure: false };
  }
  if (st === "skipped") {
    return { status: "skipped", tone: "muted", label: "未命中提醒条件", isFailure: false };
  }
  return { status: st || "unknown", tone: "muted", label: "暂无投递记录", isFailure: false };
}

export function isScheduleNotifyDeliveryIssue(sch) {
  if (!sch || sch.driver !== "hub") return false;
  const lastRun = sch.last_run;
  if (!lastRun || lastRun.state !== "completed") return false;
  const delivery = lastRun.notify_audit?.delivery;
  if (!delivery || typeof delivery !== "object") return false;
  return resolveNotifyDeliveryStatus(delivery).isFailure;
}

export function formatNotifyRuleSummary(draft) {
  const nr = draft?.notifyRule || {};
  const source = nr.source === "text" ? "回执正文" : "receipt.data";
  const op = String(nr.op || "eq").trim().toLowerCase();
  const field = source === "回执正文" || op === "always" ? "" : String(nr.field || "").trim();
  const target = field ? `${source}.${field}` : source;
  if (op === "always") return "每次完成均匹配";
  if (NOTIFY_UNARY_OPS.has(op)) return `${target} ${op}`;
  const valText = String(nr.valueText ?? "").trim();
  return valText ? `${target} ${op} ${valText}` : `${target} ${op}`;
}

const NOTIFY_NUMERIC_OPS = new Set(["gt", "gte", "lt", "lte"]);
const NOTIFY_UNARY_OPS = new Set(["truthy", "falsy", "non_empty", "always"]);
const NOTIFY_OP_OPTIONS = [
  { id: "eq", label: "等于 (eq)" },
  { id: "ne", label: "不等于 (ne)" },
  { id: "truthy", label: "为真 (truthy)" },
  { id: "falsy", label: "为假 (falsy)" },
  { id: "non_empty", label: "非空 (non_empty)" },
  { id: "contains", label: "包含文本 (contains)" },
  { id: "not_contains", label: "不包含文本 (not_contains)" },
  { id: "gt", label: "大于 (>)" },
  { id: "gte", label: "大于等于 (>=)" },
  { id: "lt", label: "小于 (<)" },
  { id: "lte", label: "小于等于 (<=)" },
  { id: "always", label: "始终匹配兜底 (always)" },
];
const BARK_LEVEL_OPTIONS = [
  { id: "", label: "默认 (跟随设备)" },
  { id: "active", label: "普通通知 (active)" },
  { id: "timeSensitive", label: "专注突破 (timeSensitive)" },
  { id: "passive", label: "静默收纳 (passive)" },
  { id: "critical", label: "强提醒响铃 (critical)" },
];

function formatHumanSeconds(rawSec) {
  const total = Math.max(0, Math.trunc(Number(rawSec) || 0));
  if (total < 60) return `${total} 秒`;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const parts = [];
  if (h > 0) parts.push(`${h} 小时`);
  if (m > 0) parts.push(`${m} 分钟`);
  if (s > 0) parts.push(`${s} 秒`);
  if (m > 0 && s > 0) parts[parts.length - 2] = `${m} 分`;
  return parts.join(" ");
}

function readEventTrigger(trig = {}) {
  const src = trig && typeof trig === "object" ? trig : {};
  return {
    debounceRaw: src.debounceSec !== undefined ? src.debounceSec : (src.debounce_sec ?? 0),
    debounceMode: (src.debounceMode !== undefined ? src.debounceMode : src.debounce_mode) === "sliding" ? "sliding" : "fixed",
    dedupRaw: src.dedupWindowSec !== undefined ? src.dedupWindowSec : (src.dedup_window_sec ?? 0),
    maxWaitRaw: src.maxWaitSec !== undefined ? src.maxWaitSec : (src.max_wait_sec ?? 3600),
    allowCancel: typeof src.allowCancel === "boolean"
      ? src.allowCancel
      : Array.isArray(src.allowed_actions)
        ? src.allowed_actions.includes("cancel")
        : true,
  };
}

function eventTriggerError(trig = {}) {
  const t = readEventTrigger(trig);
  const deb = Number(t.debounceRaw ?? 0);
  if (!Number.isInteger(deb) || deb < 0 || deb > 1800) {
    return { field: "debounceSec", message: "防抖等待秒数必须是 0 到 1800 之间的整数" };
  }
  const dedup = Number(t.dedupRaw ?? 0);
  if (!Number.isInteger(dedup) || dedup < 0 || dedup > 86400) {
    return { field: "dedupWindowSec", message: "去重窗口秒数必须是 0 到 86400 之间的整数" };
  }
  const maxWaitStr = t.maxWaitRaw === undefined || t.maxWaitRaw === null ? "3600" : String(t.maxWaitRaw).trim();
  const maxWait = maxWaitStr === "" ? NaN : Number(maxWaitStr);
  if (!Number.isInteger(maxWait) || maxWait < 30 || maxWait > 86400) {
    return { field: "maxWaitSec", message: "最长等待秒数必须是 30 到 86400 之间的整数" };
  }
  return null;
}

export function formatEventTriggerSummary(trig = {}) {
  const t = readEventTrigger(trig);
  const deb = Number(t.debounceRaw ?? 0);
  const dedup = Number(t.dedupRaw ?? 0);
  const maxWaitStr = t.maxWaitRaw === undefined || t.maxWaitRaw === null ? "3600" : String(t.maxWaitRaw).trim();
  const maxWait = maxWaitStr === "" ? NaN : Number(maxWaitStr);
  const debOk = Number.isInteger(deb) && deb >= 0 && deb <= 1800;
  const dedupOk = Number.isInteger(dedup) && dedup >= 0 && dedup <= 86400;
  const maxWaitOk = Number.isInteger(maxWait) && maxWait >= 30 && maxWait <= 86400;

  const parts = [
    !debOk
      ? "防抖待修正"
      : deb === 0
        ? "收到即跑"
        : `等 ${formatHumanSeconds(deb)}后跑（${t.debounceMode === "sliding" ? "新事件重新计时" : "从首次收到计时"}）`,
    !dedupOk
      ? "去重待修正"
      : dedup === 0
        ? "不去重"
        : `同 key ${formatHumanSeconds(dedup)}内去重`,
  ];
  if (!maxWaitOk) parts.push("最长等待待修正");
  else if (debOk && (deb > 0 || maxWait !== 3600)) parts.push(`最多等 ${formatHumanSeconds(maxWait)}`);
  parts.push(t.allowCancel ? "可撤回待派事件" : "不可撤回待派事件");
  return parts.join(" · ");
}

const EVENT_TRIGGER_NUMERIC_FIELDS = new Set(["debounceSec", "dedupWindowSec", "maxWaitSec"]);

function resolveDomEventTrigger(root, trig = {}) {
  const src = trig && typeof trig === "object" ? trig : {};
  let next = null;
  for (const el of root?.querySelectorAll?.("[data-sch-trigger-field]") || []) {
    if (!el?.validity?.badInput && el?.validity?.valid !== false) continue;
    const field = el.getAttribute?.("data-sch-trigger-field") || "";
    if (!EVENT_TRIGGER_NUMERIC_FIELDS.has(field)) continue;
    if (!next) next = { ...src };
    // 浏览器对 1e 等无效数字会清空 value 并置 badInput，用 NaN 标记避免误按 0 显示为「收到即跑」
    next[field] = NaN;
  }
  return next || src;
}

// 折叠态下原生校验失败无法聚焦，须同步展开并露出错误提示
export function revealEventTriggerValidationError(root, draft) {
  if (!draft || draft.triggerMode !== "event") return false;
  const err = eventTriggerError(resolveDomEventTrigger(root, draft.eventTrigger));
  const errBox = root?.querySelector?.("[data-sch-event-adv-error]");
  if (!err) {
    if (errBox) {
      errBox.textContent = "";
      errBox.classList?.add?.("hidden");
    }
    return false;
  }
  draft.eventAdvOpen = true;
  const detailsEl = root?.querySelector?.("[data-sch-event-adv]");
  if (detailsEl) {
    detailsEl.open = true;
    detailsEl.setAttribute?.("open", "");
  }
  if (errBox) {
    errBox.textContent = err.message;
    errBox.classList?.remove?.("hidden");
  }
  root?.querySelector?.(`[data-sch-trigger-field="${err.field}"]`)?.focus?.();
  return true;
}

// 只接收纯触发参数，从接口契约上杜绝真实令牌、私密地址与用户提示词进入接入说明
export function buildHookAiGuide({ trigger = null } = {}) {
  const { allowCancel } = readEventTrigger(trigger);
  const lines = [
    "请帮我在本机接入一个 a2a-hub Webhook 事件触发器（写脚本或配置触发端即可）：",
    "1. 安全要求：不要索要、打印或硬编码真实 URL 与令牌，也不要提交到 Git；统一从环境变量 AH_HOOK_URL 和 AH_HOOK_TOKEN 读取（由我自行填入）。",
    "2. 请求方式：POST <你的 Hook URL>（$AH_HOOK_URL），头带 Content-Type: application/json 与 Authorization: Bearer <你的 ah_hk_ 令牌>（也支持 X-AH-Hook-Token；禁止放进 URL 查询参数）。",
    `3. 触发请求体：{"action":"fire","key":"default","payload":{}}（不同业务事件请使用独立 key，避免互相去重或误撤回；key 仅限 1~64 位字母/数字/. _ -，不可含 =；payload 为 ≤16 KB 的 JSON 对象，勿放密钥或执行控制字段）。`,
  ];
  if (allowCancel) {
    lines.push(`4. 撤回待派事件：发 {"action":"cancel","key":"default"}（同一 key）。可撤回尚未派发的事件，包括防抖等待和排队中的事件。不能停止已派发任务。`);
  }
  lines.push(`${allowCancel ? 5 : 4}. 当前触发策略：${formatEventTriggerSummary(trigger)}。`);
  lines.push(`${allowCancel ? 6 : 5}. curl 安全模板（测试发送前先请我确认）：`);
  lines.push(`   curl -sS -X POST "$AH_HOOK_URL" -H 'Content-Type: application/json' -H "Authorization: Bearer $AH_HOOK_TOKEN" -d '{"action":"fire","key":"default","payload":{}}'`);
  return lines.join("\n");
}

export function buildHookQuickSnippets({ hookUrl = "", hookToken = "", allowCancel = true, maskToken = true } = {}) {
  const url = String(hookUrl || "").trim() || "<Hub Hook URL>";
  const tokDisplay = maskToken || !hookToken ? "<你的 ah_hk_ 令牌>" : String(hookToken).trim();
  const fireCurl = `curl -sS -X POST ${shellQuote(url)} -H 'Content-Type: application/json' -H ${shellQuote(`Authorization: Bearer ${tokDisplay}`)} -d '{"action":"fire","key":"default","payload":{}}'`;
  const cancelCurl = allowCancel
    ? `curl -sS -X POST ${shellQuote(url)} -H 'Content-Type: application/json' -H ${shellQuote(`Authorization: Bearer ${tokDisplay}`)} -d '{"action":"cancel","key":"default"}'`
    : "";
  const shortcutBody = JSON.stringify(
    { action: "fire", key: "morning", payload: { shift: "morning" } },
    null,
    2
  );
  return { fireCurl, cancelCurl, shortcutBody };
}

function parseOptionalJsonObject(rawText, label) {
  const s = String(rawText || "").trim();
  if (!s) return null;
  let parsed;
  try {
    parsed = JSON.parse(s);
  } catch (err) {
    throw new Error(`${label} 不是合法 JSON：${err.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} 必须是 JSON 对象`);
  }
  return parsed;
}

function formatNotifyRuleValueText(val, op) {
  if (val === undefined) return "";
  if (op === "contains" || op === "not_contains") return String(val);
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (
      !trimmed ||
      trimmed !== val ||
      trimmed === "true" ||
      trimmed === "false" ||
      trimmed === "null" ||
      /^-?\d+(?:\.\d+)?$/.test(trimmed) ||
      trimmed.startsWith('"') ||
      trimmed.startsWith("'")
    ) {
      return JSON.stringify(val);
    }
    return val;
  }
  return String(val);
}

function parseNotifyRuleValue(rawText, op) {
  const rawStr = rawText === undefined || rawText === null ? "" : String(rawText);
  const trimmed = rawStr.trim();
  if (NOTIFY_NUMERIC_OPS.has(op)) {
    if (!trimmed) throw new Error(`notify_rule 条件 "${op}" 需要填写数字阈值`);
    const n = Number(trimmed);
    if (!Number.isFinite(n)) throw new Error(`notify_rule 条件 "${op}" 的阈值必须是有限数字`);
    return n;
  }
  if (op === "contains" || op === "not_contains") {
    if (!rawStr) throw new Error(`notify_rule 条件 "${op}" 需要填写匹配文本`);
    return rawStr;
  }
  if (!trimmed) throw new Error(`notify_rule 条件 "${op}" 需要填写目标值`);
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {}
    return trimmed.slice(1, -1);
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function resolveHubTimezone() {
  return store.state?.hub_timezone || "Asia/Shanghai";
}

function cloneInputsPreservingBindings(rawInputs) {
  if (!rawInputs || typeof rawInputs !== "object" || Array.isArray(rawInputs)) return null;
  const out = {};
  for (const [k, v] of Object.entries(rawInputs)) {
    if (k === "__proto__" || k === "prototype" || k === "constructor" || v === undefined) continue;
    if (v && typeof v === "object" && !Array.isArray(v) && Object.prototype.hasOwnProperty.call(v, "$from")) {
      out[k] = { $from: String(v.$from ?? "") };
    } else if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      out[k] = v;
    }
  }
  return Object.keys(out).length ? out : null;
}

function makeDefaultNotifyRule({ enabled = false } = {}) {
  return {
    enabled: Boolean(enabled),
    source: "data",
    field: "need_checkin",
    op: "eq",
    initialOp: "eq",
    hasInitialValue: false,
    valueRaw: undefined,
    valueTouched: false,
    valueText: "true",
    mode: "any",
    title: "",
    titleField: "",
    messageField: "reason",
    bark: { level: "", sound: "", call: false, group: "", volume: "" },
  };
}

function normalizeNotifyRuleDraft(nrObj, { enabled = false } = {}) {
  if (!nrObj || typeof nrObj !== "object" || Array.isArray(nrObj)) {
    return makeDefaultNotifyRule({ enabled });
  }
  const isDraftObj =
    Object.prototype.hasOwnProperty.call(nrObj, "valueText") ||
    Object.prototype.hasOwnProperty.call(nrObj, "messageField") ||
    Object.prototype.hasOwnProperty.call(nrObj, "titleField");
  const initialOp = String(nrObj.op || "eq").trim().toLowerCase() || "eq";
  const initialSource = nrObj.source === "text" ? "text" : "data";
  const hasInitialValue = isDraftObj
    ? Boolean(nrObj.hasInitialValue)
    : Object.prototype.hasOwnProperty.call(nrObj, "value") && nrObj.value !== undefined;
  const rawBark = nrObj.bark && typeof nrObj.bark === "object" && !Array.isArray(nrObj.bark) ? nrObj.bark : {};
  const volRaw = rawBark.volume;
  const volStr = volRaw !== undefined && volRaw !== null && volRaw !== "" ? String(volRaw) : "";
  return {
    enabled: Boolean(enabled),
    source: initialSource,
    field: initialSource === "text" || initialOp === "always" ? "" : String(nrObj.field || ""),
    op: initialOp,
    initialOp: String(nrObj.initialOp || initialOp),
    hasInitialValue,
    valueRaw: isDraftObj ? nrObj.valueRaw : (hasInitialValue ? nrObj.value : undefined),
    valueTouched: Boolean(nrObj.valueTouched),
    valueText: isDraftObj
      ? String(nrObj.valueText ?? "")
      : hasInitialValue
        ? formatNotifyRuleValueText(nrObj.value, initialOp)
        : "",
    mode: nrObj.mode === "all" ? "all" : "any",
    title: String(nrObj.title || ""),
    titleField: isDraftObj ? String(nrObj.titleField || "") : String(nrObj.title_field || ""),
    messageField: isDraftObj ? String(nrObj.messageField || "") : String(nrObj.message_field || ""),
    bark: {
      level: String(rawBark.level || ""),
      sound: String(rawBark.sound || ""),
      call: Boolean(rawBark.call),
      group: String(rawBark.group || ""),
      volume: volStr,
    },
  };
}

function makeEmptyStep() {
  return {
    name: "",
    agents: [],
    instruction: "",
    gate: false,
    model: "",
    thinking_level: "",
    workspace: "",
    inputs: null,
    _explicitEmptyInputKeys: [],
    _inputsOwnerAgent: "",
    receiptSchemaText: "",
    gateRuleText: "",
  };
}

function normalizeDraftStep(raw) {
  const agents = [
    ...new Set(
      (Array.isArray(raw?.agents) ? raw.agents : raw?.agents ? [raw.agents] : [])
        .map((x) => String(x || "").trim())
        .filter(Boolean)
    ),
  ];
  const receiptSchemaText =
    raw?.receipt_schema && typeof raw.receipt_schema === "object" && !Array.isArray(raw.receipt_schema)
      ? JSON.stringify(raw.receipt_schema, null, 2)
      : typeof raw?.receiptSchemaText === "string"
        ? raw.receiptSchemaText.trim()
        : "";
  const gateRuleText =
    raw?.gate_rule && typeof raw.gate_rule === "object" && !Array.isArray(raw.gate_rule)
      ? JSON.stringify(raw.gate_rule, null, 2)
      : typeof raw?.gateRuleText === "string"
        ? raw.gateRuleText.trim()
        : "";
  const inputs = cloneInputsPreservingBindings(raw?.inputs);
  const explicitEmptyInputKeys = [];
  if (raw?.inputs && typeof raw.inputs === "object" && !Array.isArray(raw.inputs)) {
    for (const [k, v] of Object.entries(raw.inputs)) {
      if (k === "__proto__" || k === "prototype" || k === "constructor") continue;
      if (v === "") explicitEmptyInputKeys.push(k);
    }
  }
  // 保留后端已配置的步级 model / thinking_level / workspace / inputs / receipt_schema / gate_rule，避免打开编辑并保存时被前端静默抹掉
  return {
    name: String(raw?.name || "").trim(),
    agents,
    instruction: String(raw?.instruction || "").trim(),
    gate: Boolean(raw?.gate),
    model: String(raw?.model || "").trim(),
    thinking_level: String(raw?.thinking_level || "").trim(),
    workspace: String(raw?.workspace || "").trim(),
    inputs,
    _explicitEmptyInputKeys: explicitEmptyInputKeys,
    _inputsOwnerAgent: agents.length === 1 ? agents[0] : "",
    receiptSchemaText,
    gateRuleText,
  };
}

export function createHubFormDraft({ existing = null, prefill = null } = {}) {
  const tpl = existing?.task_template && typeof existing.task_template === "object" ? existing.task_template : {};
  const defaultTz = resolveHubTimezone();
  const existingTrig =
    tpl.trigger && typeof tpl.trigger === "object" && !Array.isArray(tpl.trigger)
      ? tpl.trigger
      : prefill?.trigger && typeof prefill.trigger === "object" && !Array.isArray(prefill.trigger)
        ? prefill.trigger
        : null;
  const triggerMode = existing
    ? (isEventSchedule(existing) ? "event" : "cron")
    : (existingTrig?.type === "event" ? "event" : "cron");
  const isInitEvent = existing && triggerMode === "event";
  const human = existing && !isInitEvent
    ? cronToHumanState(existing.cron_expr || "", existing.interval_min || 60)
    : cronToHumanState("0 9 * * *", 1440);

  let steps = [];
  if (existing) {
    if (Array.isArray(tpl.steps) && tpl.steps.length) {
      steps = tpl.steps.slice(0, MAX_HUB_SCHEDULE_STEPS).map(normalizeDraftStep);
    } else {
      // 兼容编辑旧库无 steps 的定时记录：回填旧 tpl.to 或归属 agent_id，避免打开保存把原执行人抹空
      const legacyTargets = Array.isArray(tpl.to)
        ? tpl.to.map(String).filter(Boolean)
        : tpl.to
          ? [String(tpl.to)]
          : existing.agent_id && existing.agent_id !== "__hub__"
            ? [existing.agent_id]
            : [];
      if (legacyTargets.length) {
        steps = [
          normalizeDraftStep({
            agents: legacyTargets,
            ...(tpl.inputs && typeof tpl.inputs === "object" && !Array.isArray(tpl.inputs) ? { inputs: tpl.inputs } : {}),
          }),
        ];
      }
    }
  } else if (prefill) {
    if (Array.isArray(prefill.steps) && prefill.steps.length) {
      steps = prefill.steps.slice(0, MAX_HUB_SCHEDULE_STEPS).map(normalizeDraftStep);
    } else if (Array.isArray(prefill.to) && prefill.to.length) {
      steps = [
        normalizeDraftStep({
          agents: prefill.to,
          ...(prefill.inputs && typeof prefill.inputs === "object" && !Array.isArray(prefill.inputs) ? { inputs: prefill.inputs } : {}),
        }),
      ];
    }
  }
  if (!steps.length) steps = [makeEmptyStep()];

  const timezone = existing?.timezone || defaultTz;
  const initialCronCfg = existing && !isInitEvent ? humanToCron(human) : null;
  const initialTiming = existing && !isInitEvent
    ? {
        timezone,
        cron_expr: String(initialCronCfg?.cron_expr || ""),
        every: String(initialCronCfg?.every || ""),
        interval_min: Number(initialCronCfg?.interval_min || 0),
      }
    : null;

  // 保留表单未直接展示的模板高级字段（max_retries / priority / params），但不再保留已废弃的顶层 model
  const preserved = {};
  if (existing) {
    if (tpl.priority !== undefined && tpl.priority !== null && tpl.priority !== "") preserved.priority = tpl.priority;
    if (tpl.max_retries !== undefined && tpl.max_retries !== null && tpl.max_retries !== "") preserved.max_retries = tpl.max_retries;
    if (tpl.params && typeof tpl.params === "object" && !Array.isArray(tpl.params) && Object.keys(tpl.params).length) {
      preserved.params = { ...tpl.params };
    }
  }

  const existingCheck = tpl.check && typeof tpl.check === "object" && !Array.isArray(tpl.check) ? tpl.check : null;
  const existingParams = tpl.params && typeof tpl.params === "object" && !Array.isArray(tpl.params) ? tpl.params : {};
  const isGithubPreset = Boolean(existingCheck && existingCheck.preset === "github_issues");
  const existingHeadersText =
    existingCheck && !isGithubPreset && existingCheck.headers && Object.keys(existingCheck.headers).length
      ? JSON.stringify(existingCheck.headers, null, 2)
      : "";
  const existingBodyText =
    existingCheck && !isGithubPreset && existingCheck.body !== undefined
      ? JSON.stringify(existingCheck.body, null, 2)
      : "";
  const initialRefs = existingCheck
    ? extractCheckParamRefs([
        String(existingCheck.url || ""),
        existingCheck.headers ? JSON.stringify(existingCheck.headers) : "",
        existingCheck.body !== undefined ? JSON.stringify(existingCheck.body) : "",
      ])
    : [];
  const initialCheckParamKeys = [
    ...new Set([
      ...(isGithubPreset ? ["repo", "label", "github_token"] : []),
      ...initialRefs.map((r) => r.key),
    ]),
  ];
  const customParams = {};
  if (existingCheck && !isGithubPreset) {
    for (const ref of initialRefs) {
      if (Object.prototype.hasOwnProperty.call(existingParams, ref.key)) {
        customParams[ref.key] = String(existingParams[ref.key] ?? "");
      }
    }
  }
  const check = {
    enabled: Boolean(existingCheck),
    mode: existingCheck ? (isGithubPreset ? "github_issues" : "custom") : "github_issues",
    ghRepo: isGithubPreset ? String(existingParams.repo || "") : "",
    ghLabel: isGithubPreset ? String(existingParams.label || "") : "ai-todo",
    ghToken: isGithubPreset ? String(existingParams.github_token || "") : "",
    method: existingCheck ? String(existingCheck.method || "GET").toUpperCase() : "GET",
    url: existingCheck && !isGithubPreset ? String(existingCheck.url || "") : "",
    headersText: existingHeadersText,
    bodyText: existingBodyText,
    pick: existingCheck && !isGithubPreset ? String(existingCheck.pick || "$") : "",
    dedupKey: existingCheck && !isGithubPreset ? String(existingCheck.dedup_key || "") : "",
    injectFieldsText:
      existingCheck && !isGithubPreset && Array.isArray(existingCheck.inject_fields)
        ? existingCheck.inject_fields.join(", ")
        : "",
    customParams,
    _initialCheckParamKeys: initialCheckParamKeys,
  };

  const rawCoord = existing ? tpl.coordinator : prefill?.coordinator;
  const rawDeadlineSec = rawCoord?.deadline_sec;
  const coordinator = {
    enabled: Boolean(rawCoord?.enabled),
    maxRounds: Number(rawCoord?.max_rounds || 8),
    maxSubtasks: Number(rawCoord?.max_subtasks || 12),
    allowedAgents: Array.isArray(rawCoord?.allowed_agents) ? rawCoord.allowed_agents.map(String).filter(Boolean) : [],
    // 保留通过 API/MCP 配置的自定义链级总时限，避免在控制台编辑改名/改周期时静默丢失
    deadlineSec: Number.isInteger(Number(rawDeadlineSec)) && Number(rawDeadlineSec) > 0 ? Number(rawDeadlineSec) : null,
  };

  const eventTrigger = {
    debounceSec: existingTrig?.debounce_sec !== undefined ? String(existingTrig.debounce_sec) : "0",
    debounceMode: existingTrig?.debounce_mode === "sliding" ? "sliding" : "fixed",
    dedupWindowSec: existingTrig?.dedup_window_sec !== undefined ? String(existingTrig.dedup_window_sec) : "0",
    maxWaitSec: existingTrig?.max_wait_sec !== undefined ? String(existingTrig.max_wait_sec) : "3600",
    allowCancel: Array.isArray(existingTrig?.allowed_actions) ? existingTrig.allowed_actions.includes("cancel") : true,
  };

  const rawNrInput = existing ? tpl.notify_rule : prefill?.notify_rule;
  // 老库若遗留历史数组规则，仅读取首个合法对象平滑回显并标记截断提醒；新保存统一收口为单条条件对象或改用 receipt 模式
  const legacyValidNrList = Array.isArray(rawNrInput)
    ? rawNrInput.filter((x) => x && typeof x === "object" && !Array.isArray(x))
    : [];
  const legacyNotifyArrayTruncated = legacyValidNrList.length > 1;
  const rawNr = Array.isArray(rawNrInput)
    ? legacyValidNrList[0] || null
    : rawNrInput && typeof rawNrInput === "object"
      ? rawNrInput
      : null;
  const rawNotifyMode = String((existing ? tpl.notify_mode : prefill?.notify_mode) || "").trim().toLowerCase();
  const notifyMode =
    rawNotifyMode === "always" || rawNotifyMode === "receipt" || rawNotifyMode === "rule" || rawNotifyMode === "errors_only"
      ? rawNotifyMode
      : rawNr
        ? "rule"
        : "errors_only";
  const notifyRule = rawNr
    ? normalizeNotifyRuleDraft(rawNr, { enabled: notifyMode === "rule" })
    : makeDefaultNotifyRule({ enabled: notifyMode === "rule" });
  const summarizeReceiptSchemaText =
    existing && tpl.summarize_receipt_schema && typeof tpl.summarize_receipt_schema === "object" && !Array.isArray(tpl.summarize_receipt_schema)
      ? JSON.stringify(tpl.summarize_receipt_schema, null, 2)
      : "";

  return {
    id: existing?.id || "",
    eventId: existing?.id || String(prefill?.id || "").trim(),
    name: existing ? existing.name || "" : (prefill?.name || ""),
    triggerMode,
    _initialTriggerMode: triggerMode,
    eventTrigger,
    eventAdvOpen: false,
    advOpen: false,
    advSections: {
      steps: false,
      coordinator: false,
      check: false,
      summarize: false,
      notify: false,
      runtime: false,
    },
    timezone,
    human,
    _initialTiming: initialTiming,
    _preservedTemplateFields: preserved,
    check,
    steps,
    coordinator,
    summarizeBy: coordinator.enabled ? "" : (existing ? String(tpl.summarize_by || "") : String(prefill?.summarize_by || "")),
    summarizePrompt: coordinator.enabled ? "" : (existing ? String(tpl.summarize_prompt || "") : String(prefill?.summarize_prompt || "")),
    summarizeModel: coordinator.enabled ? "" : (existing ? String(tpl.summarize_model || "") : String(prefill?.summarize_model || "")),
    summarizeThinkingLevel: coordinator.enabled
      ? ""
      : (existing ? String(tpl.summarize_thinking_level || "") : String(prefill?.summarize_thinking_level || "")),
    summarizeReceiptSchemaText: coordinator.enabled ? "" : summarizeReceiptSchemaText,
    notifyMode,
    notifyRule,
    legacyNotifyArrayTruncated,
    inputText: existing ? String(tpl.input_text || existing.summary || "") : String(prefill?.input_text || ""),
    timeoutSec: tpl.timeout_sec !== undefined && tpl.timeout_sec !== null ? String(tpl.timeout_sec) : "",
    runAfterSave: false,
  };
}

export function renderHumanTimePicker(draft, { prefix = "sch", isCreate = false } = {}) {
  const isEvent = draft.triggerMode === "event";
  const trig = draft.eventTrigger || { debounceSec: "0", debounceMode: "fixed", dedupWindowSec: "0", maxWaitSec: "3600", allowCancel: true };
  const modeTabsHtml = `
    <div class="seg-control" role="tablist" style="margin-bottom:10px">
      <button type="button" class="seg-btn ${!isEvent ? "active" : ""}" data-sch-trigger-mode="cron">定时排期 (Cron)</button>
      <button type="button" class="seg-btn ${isEvent ? "active" : ""}" data-sch-trigger-mode="event">事件推送 (Webhook)</button>
    </div>
  `;

  if (isEvent) {
    const evErr = eventTriggerError(trig);
    const summaryText = formatEventTriggerSummary(trig);
    const advOpen = Boolean(draft.eventAdvOpen) || Boolean(evErr);
    return `
      <div class="sch-time-picker" data-time-picker="${escapeHtml(prefix)}" data-sch-event-panel>
        ${modeTabsHtml}
        <div class="stack-sm">
          ${
            isCreate
              ? `<label class="field">
                  <span>触发器英文代号（选填，留空自动生成；仅限字母、数字、. _ -）</span>
                  <input type="text" data-sch-event-id class="mono" value="${escapeHtml(draft.eventId || "")}" placeholder="例如：checkin-evening" />
                </label>`
              : ""
          }
          <details class="adv-details" data-sch-event-adv ${advOpen ? "open" : ""}>
            <summary>
              <span>高级触发设置：</span><span class="muted" style="font-weight:400" data-sch-event-adv-summary>${escapeHtml(summaryText)}</span>
            </summary>
            <div class="stack-sm" style="margin-top:8px">
              <div class="error-banner ${evErr ? "" : "hidden"}" role="alert" data-sch-event-adv-error style="font-size:12px">${escapeHtml(evErr?.message || "")}</div>
              <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:10px">
                <label class="field">
                  <span>防抖等待秒数 (0~1800)</span>
                  <input type="number" step="1" data-sch-trigger-field="debounceSec" min="0" max="1800" value="${escapeHtml(trig.debounceSec ?? "0")}" />
                </label>
                <label class="field">
                  <span>防抖策略</span>
                  <select data-sch-trigger-field="debounceMode">
                    <option value="fixed" ${trig.debounceMode !== "sliding" ? "selected" : ""}>固定窗口（从首次收到计时）</option>
                    <option value="sliding" ${trig.debounceMode === "sliding" ? "selected" : ""}>滑动延后（新事件重新计时）</option>
                  </select>
                </label>
                <label class="field">
                  <span>去重窗口秒数 (0~86400)</span>
                  <input type="number" step="1" data-sch-trigger-field="dedupWindowSec" min="0" max="86400" value="${escapeHtml(trig.dedupWindowSec ?? "0")}" />
                </label>
                <label class="field">
                  <span>最长等待秒数 (30~86400)</span>
                  <input type="number" step="1" data-sch-trigger-field="maxWaitSec" min="30" max="86400" value="${escapeHtml(trig.maxWaitSec ?? "3600")}" />
                </label>
              </div>
              <label class="row" style="gap:8px;cursor:pointer;font-size:12px">
                <input type="checkbox" data-sch-trigger-allow-cancel ${trig.allowCancel !== false ? "checked" : ""} />
                <span>允许外部请求传入 action="cancel" 撤回待派事件（可撤回尚未派发的事件，包括防抖等待和排队中的事件。不能停止已派发任务）</span>
              </label>
            </div>
          </details>
          <div class="muted" style="font-size:11px">
            保存后将自动签发专属 Hook URL 与 <code class="mono">ah_hk_*</code> 令牌（供 iPhone 快捷指令 / 脚本 POST 调用）；不产生定时排期，也不会误报「超时未收到结果」。
          </div>
        </div>
      </div>
    `;
  }

  const h = draft.human;
  const showClock = h.freq === "daily" || h.freq === "weekdays" || h.freq === "weekly" || h.freq === "monthly";
  const cronCfg = humanToCron(h);
  const tz = String(draft.timezone || resolveHubTimezone()).trim() || resolveHubTimezone();
  const preview = previewNextRunText(cronCfg, tz);
  const isInvalid = preview === "Cron 表达式格式有误";

  const hoursOpts = Array.from({ length: 24 }, (_, i) => {
    const val = String(i).padStart(2, "0");
    return `<option value="${i}" ${Number(h.hour) === i ? "selected" : ""}>${val} 时</option>`;
  }).join("");
  const minOpts = Array.from({ length: 60 }, (_, i) => {
    const val = String(i).padStart(2, "0");
    return `<option value="${i}" ${Number(h.minute) === i ? "selected" : ""}>${val} 分</option>`;
  }).join("");

  return `
    <div class="sch-time-picker" data-time-picker="${escapeHtml(prefix)}">
      ${modeTabsHtml}
      <div class="seg-control sch-freq-tabs" role="tablist">
        ${FREQ_OPTIONS.map(
          (f) => `<button type="button" class="seg-btn ${h.freq === f.id ? "active" : ""}" data-sch-freq="${f.id}">${f.label}</button>`
        ).join("")}
      </div>

      <div class="sch-time-controls">
        ${
          showClock
            ? `<div class="sch-clock-pair">
                <span class="muted" style="font-size:12px">触发时刻</span>
                <select name="human_hour" data-sch-hour style="width:auto">${hoursOpts}</select>
                <span>:</span>
                <select name="human_minute" data-sch-minute style="width:auto">${minOpts}</select>
              </div>`
            : ""
        }
        ${
          h.freq === "weekly"
            ? `<div class="sch-weekday-row" data-sch-weekdays>
                <span class="muted" style="font-size:12px">星期</span>
                ${WEEKDAY_BUTTONS.map((w) => {
                  const active = (h.weekdays || []).includes(w.val);
                  return `<button type="button" class="sch-day-btn ${active ? "active" : ""}" data-sch-dow="${w.val}">${w.label}</button>`;
                }).join("")}
              </div>`
            : ""
        }
        ${
          h.freq === "monthly"
            ? `<label class="row" style="gap:6px;font-size:12px">
                <span class="muted">每月</span>
                <input type="number" name="human_month_day" data-sch-month-day min="1" max="31" value="${escapeHtml(h.monthDay)}" style="width:74px" />
                <span class="muted">日</span>
              </label>`
            : ""
        }
        ${
          h.freq === "interval"
            ? `<div class="row" style="gap:8px;flex-wrap:wrap">
                <span class="muted" style="font-size:12px">每隔</span>
                <input type="number" name="human_interval_val" data-sch-interval-val min="1" max="9999" value="${escapeHtml(h.intervalVal)}" style="width:82px" />
                <select name="human_interval_unit" data-sch-interval-unit style="width:auto">
                  <option value="m" ${h.intervalUnit === "m" ? "selected" : ""}>分钟</option>
                  <option value="h" ${h.intervalUnit === "h" ? "selected" : ""}>小时</option>
                  <option value="d" ${h.intervalUnit === "d" ? "selected" : ""}>天</option>
                </select>
              </div>`
            : ""
        }
        ${
          h.freq === "custom"
            ? `<label class="field" style="flex:1;min-width:210px">
                <span>5 段 Cron 表达式（分 时 日 月 周）</span>
                <input type="text" name="cron_expr" data-sch-raw-cron class="mono" value="${escapeHtml(h.rawCron)}" placeholder="例如：30 8 * * 1,3,5" />
              </label>`
            : ""
        }
      </div>

      <div class="sch-next-preview ${isInvalid ? "is-err" : ""}" data-sch-preview-text>
        ${uiIcon("clock", 13)}
        <span>${escapeHtml(preview)}</span>
        <span class="auto-tz-meta">
          <span class="auto-tz-badge mono" data-sch-preview-tz>${escapeHtml(tz)}</span>
          ${cronCfg.cron_expr ? `<span class="mono muted">${escapeHtml(cronCfg.cron_expr)}</span>` : ""}
        </span>
      </div>
    </div>
  `;
}

export function areAllStepsPureScript(draft, agentMap) {
  const steps = Array.isArray(draft?.steps) ? draft.steps : [];
  if (!steps.length) return false;
  return steps.every((st) => {
    const ags = Array.isArray(st?.agents) ? st.agents.filter(Boolean) : [];
    if (ags.length !== 1) return false;
    const ag = agentMap instanceof Map ? agentMap.get(ags[0]) : null;
    return isScriptAgent(ag);
  });
}

function renderStepScriptInputsHtml(idx, st, agentMap) {
  const stepAgents = Array.isArray(st?.agents) ? st.agents : [];
  if (stepAgents.length !== 1) return "";
  const targetAgent = agentMap.get(stepAgents[0]) || null;
  if (!targetAgent) {
    const preservedKeys = st?.inputs && typeof st.inputs === "object" ? Object.keys(st.inputs) : [];
    if (!preservedKeys.length) return "";
    return `<div class="muted" style="font-size:11px;padding:6px 8px;background:var(--bg);border-radius:6px">已保留 ${preservedKeys.length} 个快捷命令参数（${escapeHtml(preservedKeys.join(", "))}；对应节点暂离线或未在列表中，保存时将原样保留）</div>`;
  }
  if (!isScriptAgent(targetAgent)) return "";
  const rendered = renderScriptInputsFields(targetAgent, st?.inputs || {}, {
    namePrefix: `step_${idx}_input__`,
    stepIndex: idx,
    allowFromBinding: true,
    emptyText: "此快捷命令无需参数，零 Token 直跑。",
  });
  return rendered.html;
}

function renderStepModelThinkingHtml(idx, st, agentMap) {
  const stepAgents = Array.isArray(st?.agents) ? st.agents : [];
  if (stepAgents.length >= 2) {
    const fixedModel = String(st?.model || "").trim();
    const fixedThinking = String(st?.thinking_level || "").trim();
    if (fixedModel || fixedThinking) {
      const desc = [fixedModel ? `模型 ${fixedModel}` : "", fixedThinking ? `思考 ${fixedThinking}` : ""].filter(Boolean).join(" · ");
      return `
        <div class="row-between dispatch-multi-model-hint" style="font-size:11px;min-height:28px;padding:4px 8px;gap:8px;flex-wrap:wrap">
          <span>当前并行步已统一指定：<strong>${escapeHtml(desc)}</strong>（将同步下发给本步全部 Agent）</span>
          <button type="button" class="btn btn-ghost btn-sm" style="padding:1px 6px;font-size:11px" data-sch-step-clear-model="${idx}">清除为各自默认</button>
        </div>
      `;
    }
    return `<div class="muted dispatch-multi-model-hint" style="font-size:11px;min-height:28px;padding:4px 8px">多位并行将各自使用自身默认模型与思考等级</div>`;
  }
  if (stepAgents.length !== 1) return "";
  const targetAgent = agentMap.get(stepAgents[0]) || null;
  if (isScriptAgent(targetAgent)) return "";
  return renderAgentModelThinkingPair({
    agent: targetAgent,
    modelValue: st?.model || "",
    thinkingValue: st?.thinking_level || "",
    selectId: `sch-step-${idx}-model-select`,
    inputId: `sch-step-${idx}-model-input`,
    inputName: `step_${idx}_model`,
    thinkingBoxId: `sch-step-${idx}-thinking-box`,
    thinkingSelectId: `sch-step-${idx}-thinking`,
    thinkingName: `step_${idx}_thinking`,
    warnId: `sch-step-${idx}-model-warn`,
  });
}

function renderSummarizeModelSlotHtml(draft, agentMap) {
  const sumBy = String(draft?.summarizeBy || "").trim();
  if (!sumBy) return "";
  const sumAgent = agentMap.get(sumBy) || null;
  return renderAgentModelThinkingPair({
    agent: sumAgent,
    modelValue: draft.summarizeModel || "",
    thinkingValue: draft.summarizeThinkingLevel || "",
    selectId: "sch-summarize-model-select",
    inputId: "sch-summarize-model-input",
    inputName: "summarize_model",
    thinkingBoxId: "sch-summarize-thinking-box",
    thinkingSelectId: "sch-summarize-thinking",
    thinkingName: "summarize_thinking_level",
    warnId: "sch-summarize-model-warn",
    modelLabel: "收尾模型（可选）",
    thinkingLabel: "收尾思考等级（可选）",
  });
}

export function resolveScheduleCoordinatorEligibility(draft, agents = []) {
  const steps = Array.isArray(draft?.steps) ? draft.steps : [];
  if (steps.length !== 1) return { eligible: false, leader: null };
  const stepAgents = Array.isArray(steps[0]?.agents) ? steps[0].agents.filter(Boolean) : [];
  if (stepAgents.length !== 1) return { eligible: false, leader: null };
  const leader = (agents || []).find((a) => a.id === stepAgents[0]) || null;
  if (!isEligibleCoordinatorAgent(leader)) return { eligible: false, leader: null };
  return { eligible: true, leader };
}

export function renderHubCoordinatorSection(draft, agents = []) {
  const { eligible, leader } = resolveScheduleCoordinatorEligibility(draft, agents);
  if (!eligible || !leader) {
    // 保持渲染函数纯净，不静默改写 draft；状态切换由交互事件处理
    return `<div class="summarize-box hidden" data-sch-coordinator-box></div>`;
  }
  const c = draft.coordinator || { enabled: false, maxRounds: 8, maxSubtasks: 12, allowedAgents: [] };
  const checkEnabled = Boolean(draft.check?.enabled || draft.triggerMode === "event");
  const subAgents = sortAgentsForDisplay(agents).filter(
    (a) => a.id !== leader.id && a.kind !== "controller" && (a.enabled || c.allowedAgents.includes(a.id))
  );
  const allowedSet = new Set((c.allowedAgents || []).filter((id) => id !== leader.id));
  return `
    <div class="summarize-box" data-sch-coordinator-box>
      <label class="row" style="gap:8px;cursor:pointer;font-size:12px;font-weight:600">
        <input type="checkbox" data-sch-coord-enabled ${c.enabled ? "checked" : ""} />
        <span>让总管自己拆分任务并等待结果</span>
        <span class="muted" style="font-weight:400">（自主派发子任务，全部完成后自动汇总闭环）</span>
      </label>
      <div class="stack-sm ${c.enabled ? "" : "hidden"}" data-sch-coord-opts style="padding-top:4px">
        <div class="muted" style="font-size:12px">${
          !checkEnabled && Number(c.maxRounds ?? 8) === 8 && Number(c.maxSubtasks ?? 12) === 12 && allowedSet.size === 0
            ? "已启用默认护栏：最多 8 轮 · 12 个子任务，可直接发起"
            : `已启用安全护栏：最多 ${escapeHtml(c.maxRounds ?? 8)} 轮 · ${escapeHtml(c.maxSubtasks ?? 12)} 个子任务${allowedSet.size ? ` · 限定 ${allowedSet.size} 位 Agent` : checkEnabled ? " · 请在下方勾选允许调用的 Agent" : ""}`
        }</div>
        <div data-sch-coord-adv-wrap>
          <details class="adv-details" ${checkEnabled || Number(c.maxRounds ?? 8) !== 8 || Number(c.maxSubtasks ?? 12) !== 12 || allowedSet.size > 0 ? "open" : ""}>
          <summary>${checkEnabled ? "高级护栏与必填白名单（轮次上限 / 子任务上限 / 允许调用的 Agent）" : "高级护栏与白名单（轮次上限 / 子任务上限 / 限定可调用 Agent）"}</summary>
          <div class="stack-sm" style="margin-top:8px">
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
              <label class="field">
                <span>最多自动唤醒轮次 (2-20)</span>
                <input type="number" data-sch-coord-max-rounds min="2" max="20" value="${escapeHtml(c.maxRounds ?? 8)}" />
              </label>
              <label class="field">
                <span>累计子任务上限 (1-50)</span>
                <input type="number" data-sch-coord-max-subtasks min="1" max="50" value="${escapeHtml(c.maxSubtasks ?? 12)}" />
              </label>
            </div>
            ${
              subAgents.length
                ? `<div class="field">
                    <span>${checkEnabled ? "允许总管调用的 Agent *（开启数据源检查或事件推送时必选，防止外部内容越权调度）" : "限定总管可调用的 Agent（不勾选则允许调用全部已启用 Agent）"}</span>
                    <div class="step-agent-pills">
                      ${subAgents
                        .map((a) => {
                          const modelHint = effectiveAgentModel(a);
                          const thinkHint = modelHint && a.default_thinking ? `/${a.default_thinking}` : "";
                          const modelBadge = modelHint
                            ? `<span class="muted" style="font-size:11px"> · ${escapeHtml(modelHint + thinkHint)}</span>`
                            : "";
                          return `<label class="step-agent-pill">
                            <input type="checkbox" data-sch-coord-allowed value="${escapeHtml(a.id)}" ${allowedSet.has(a.id) ? "checked" : ""} />
                            <span>${escapeHtml(agentDisplayName(a, a.id))}${!a.enabled ? "（已暂停）" : ""}${modelBadge}</span>
                          </label>`;
                        })
                        .join("")}
                    </div>
                  </div>`
                : checkEnabled
                  ? `<div class="error-banner" style="font-size:12px">当前暂无其他可被调用的 Agent；开启数据源检查或事件推送且启用负责人自主协作时，需要至少 1 位白名单 Agent。</div>`
                  : ""
            }
          </div>
        </details>
        </div>
      </div>
    </div>
  `;
}

export function renderHubStepsEditor(draft, agents, _devices, playbooks = []) {
  void _devices;
  const steps = Array.isArray(draft.steps) && draft.steps.length ? draft.steps : [makeEmptyStep()];
  const atLimit = steps.length >= MAX_HUB_SCHEDULE_STEPS;
  const { eligible: coordEligible } = resolveScheduleCoordinatorEligibility(draft, agents);
  const coordOn = Boolean(draft.coordinator?.enabled && coordEligible);
  const hasSummarize = !coordOn && Boolean(String(draft.summarizeBy || "").trim());
  const sortedAgents = sortAgentsForDisplay(agents);
  const agentMap = new Map(sortedAgents.map((a) => [a.id, a]));

  return `
    <div class="stack-sm" data-sch-steps-editor>
      <div class="row-between" style="flex-wrap:wrap;gap:8px">
        <span class="muted" style="font-size:12px">${coordOn ? "负责人异步协作模式（固定由该总管担任第 1 步负责人）" : `1~${MAX_HUB_SCHEDULE_STEPS} 步顺序执行；同一步选多位即自动并行`}</span>
        ${
          !coordOn && Array.isArray(playbooks) && playbooks.length
            ? `<select data-sch-import-playbook class="sch-import-select" title="从协作模板预填步骤">
                <option value="">从协作模板导入步骤...</option>
                ${playbooks
                  .map(
                    (pb) =>
                      `<option value="${escapeHtml(pb.id)}">${escapeHtml(pb.icon || "✨")} ${escapeHtml(pb.name)} (${(pb.steps || []).length} 步)</option>`
                  )
                  .join("")}
              </select>`
            : ""
        }
      </div>

      <div class="stack-sm">
        ${steps
          .map((st, idx) => {
            const selectedSet = new Set(st.agents || []);
            const singleSelectedAg = selectedSet.size === 1 ? agentMap.get([...selectedSet][0]) || null : null;
            const isSingleScript = isScriptAgent(singleSelectedAg);
            const hasNextStep = idx < steps.length - 1 || hasSummarize;
            const showGateRule = hasNextStep || Boolean((st.gateRuleText || "").trim());
            const hasStepAdv = Boolean((st.receiptSchemaText || "").trim() || (st.gateRuleText || "").trim());
            return `
              <div class="step-editor-card sch-step-card" data-sch-step-card="${idx}">
                <div class="row-between" style="gap:8px;flex-wrap:wrap">
                  <div class="row" style="gap:6px;flex:1;min-width:180px;flex-wrap:wrap">
                    <span class="pill ${selectedSet.size > 1 ? "pill-primary" : ""}" data-sch-step-badge="${idx}">第 ${idx + 1} 步</span>
                    <input
                      type="text"
                      data-sch-step-name="${idx}"
                      value="${escapeHtml(st.name || "")}"
                      placeholder="步骤名称（选填，如：搜集资料）"
                      style="max-width:210px"
                    />
                    <span class="tag-subtle ${selectedSet.size > 1 ? "" : "hidden"}" data-sch-step-parallel-hint="${idx}">自动并行 ×${selectedSet.size}</span>
                  </div>
                  ${
                    steps.length > 1
                      ? `<button type="button" class="btn btn-ghost btn-sm btn-danger-ghost" data-sch-step-remove="${idx}">删除</button>`
                      : ""
                  }
                </div>

                ${renderAgentPills({
                  agents: sortedAgents,
                  selectedIds: st.agents || [],
                  inputName: `step_${idx}_agents`,
                  dataAttr: "data-sch-step-agent",
                  dataValue: idx,
                  includeDisabledSelected: true,
                  showPausedSuffix: true,
                  emptyHtml: `<div class="error-banner">暂无可用的 Agent，请先接入或恢复 Agent。</div>`,
                })}

                <div data-sch-step-model-slot="${idx}">
                  ${renderStepModelThinkingHtml(idx, st, agentMap)}
                </div>

                <div data-sch-step-inputs-slot="${idx}">
                  ${renderStepScriptInputsHtml(idx, st, agentMap)}
                </div>

                <input
                  type="text"
                  class="${isSingleScript ? "hidden" : ""}"
                  data-sch-step-instr="${idx}"
                  value="${escapeHtml(st.instruction || "")}"
                  placeholder="本步做什么（选填，留空沿用任务目标或上一步结果）"
                />
                ${
                  hasNextStep
                    ? `<label class="row" style="font-size:12px;gap:6px;cursor:pointer;margin-top:2px">
                        <input type="checkbox" data-sch-step-gate="${idx}" ${st.gate ? "checked" : ""} />
                        <span class="muted">检查关卡（需明确放行才继续）</span>
                      </label>`
                    : ""
                }
                <details class="adv-details" data-sch-step-adv="${idx}" style="margin-top:4px" ${hasStepAdv ? "open" : ""}>
                  <summary style="font-size:12px">步骤契约与门控条件（可选 JSON：receipt_schema${showGateRule ? " / gate_rule" : ""}）</summary>
                  <div class="stack-sm" style="margin-top:8px">
                    <label class="field">
                      <span>回执结构校验 receipt_schema（JSON 对象；AI 工具启用 data 门控/提醒时必填，快捷命令可留空）</span>
                      <textarea class="mono" rows="3" data-sch-step-schema="${idx}" placeholder='{"type":"object","required":["need_checkin","reason"],"properties":{"need_checkin":{"type":"boolean"},"reason":{"type":"string"}}}'>${escapeHtml(st.receiptSchemaText || "")}</textarea>
                    </label>
                    ${
                      showGateRule
                        ? `<label class="field">
                            <span>条件门控 gate_rule（JSON 对象，不满足则早退跳过后续步骤）</span>
                            <textarea class="mono" rows="2" data-sch-step-gate-rule="${idx}" placeholder='{"source":"data","field":"need_checkin","op":"eq","value":true}'>${escapeHtml(st.gateRuleText || "")}</textarea>
                          </label>`
                        : ""
                    }
                  </div>
                </details>
              </div>
            `;
          })
          .join("")}
      </div>

      <div class="row-between ${coordOn ? "hidden" : ""}" style="flex-wrap:wrap;gap:8px;padding-top:2px" data-sch-add-step-row>
        <button type="button" class="btn btn-secondary btn-sm" data-sch-add-step ${atLimit ? "disabled" : ""}>+ 添加一步</button>
        <span class="muted" style="font-size:11px" data-sch-steps-limit-hint>
          ${atLimit ? `已达上限 ${MAX_HUB_SCHEDULE_STEPS} 步（如需收尾可在下方指定）` : `当前 ${steps.length}/${MAX_HUB_SCHEDULE_STEPS} 步`}
        </span>
      </div>
    </div>
  `;
}

function renderCustomCheckParamsHtml(c) {
  const refs = extractCheckParamRefs([c.url, c.headersText, c.method === "POST" ? c.bodyText : ""]);
  if (!refs.length) {
    return `<div class="muted" style="font-size:11px">如需鉴权密钥或动态参数，可在 URL / Headers / Body 中写入 <code class="mono">{secret:params.api_key}</code> 或 <code class="mono">{params.team_id}</code>，下方会自动出现对应输入框。</div>`;
  }
  const vals = c.customParams && typeof c.customParams === "object" ? c.customParams : {};
  return `
    <div class="stack-sm" data-sch-check-params-list>
      <div style="font-size:12px;font-weight:600">参数与密钥（自动识别占位符）</div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px">
        ${refs
          .map(
            (ref) => `
              <label class="field">
                <span>${escapeHtml(ref.key)}${ref.isSecret ? "（密钥，自动脱敏）" : "（参数）"} *</span>
                <input
                  type="${ref.isSecret ? "password" : "text"}"
                  data-sch-check-param="${escapeHtml(ref.key)}"
                  value="${escapeHtml(vals[ref.key] ?? "")}"
                  placeholder="${ref.isSecret ? "已保存显示为 ***，保持不变或输入新密钥" : "填入参数值"}"
                  autocomplete="off"
                />
              </label>
            `
          )
          .join("")}
      </div>
    </div>
  `;
}

export function renderHubCheckSection(draft) {
  if (draft.triggerMode === "event") {
    return `<div class="hidden" data-sch-check-box></div>`;
  }
  const c = draft.check || {
    enabled: false,
    mode: "github_issues",
    ghRepo: "",
    ghLabel: "ai-todo",
    ghToken: "",
    method: "GET",
    url: "",
    headersText: "",
    bodyText: "",
    pick: "",
    dedupKey: "",
    injectFieldsText: "",
    customParams: {},
  };
  const isGithub = c.mode !== "custom";
  const hasCustomExtra = Boolean(c.method === "POST" || String(c.headersText || "").trim() || String(c.bodyText || "").trim());

  return `
    <div class="summarize-box sch-check-box" data-sch-check-box>
      <label class="row" style="gap:8px;cursor:pointer;font-size:13px;font-weight:600">
        <input type="checkbox" data-sch-check-enabled ${c.enabled ? "checked" : ""} />
        <span>执行前先检查数据源（零 LLM 巡检）</span>
      </label>
      <div class="muted" style="font-size:11px;margin-top:2px">无新内容时静默跳过，不唤醒 Agent、不产生空任务记录。</div>

      ${
        c.enabled
          ? `<div class="stack-sm" style="margin-top:10px" data-sch-check-body>
              <div class="seg-control" role="tablist">
                <button type="button" class="seg-btn ${isGithub ? "active" : ""}" data-sch-check-mode="github_issues">GitHub 新 Issue</button>
                <button type="button" class="seg-btn ${!isGithub ? "active" : ""}" data-sch-check-mode="custom">自定义 HTTPS JSON</button>
              </div>

              ${
                isGithub
                  ? `<div class="stack-sm" data-sch-check-preset="github_issues">
                      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px">
                        <label class="field">
                          <span>GitHub 仓库 (owner/repo) *</span>
                          <input type="text" data-sch-check-field="ghRepo" value="${escapeHtml(c.ghRepo || "")}" placeholder="例如：backtomyfuture/a2a-hub" />
                        </label>
                        <label class="field">
                          <span>触发标签（选填）</span>
                          <input type="text" data-sch-check-field="ghLabel" value="${escapeHtml(c.ghLabel || "")}" placeholder="例如：ai-todo，留空监听全部新 Issue" />
                        </label>
                      </div>
                      <label class="field">
                        <span>GitHub Token（私有库必填，公开库可留空）</span>
                        <input type="password" data-sch-check-field="ghToken" value="${escapeHtml(c.ghToken || "")}" placeholder="已保存的密钥显示为 ***；保持 *** 不变，清空将移除 Token" autocomplete="off" />
                      </label>
                      <div class="muted" style="font-size:11px">自动使用 GitHub Search API 过滤 PR，拉取最新 30 条未关闭 Issue 按 ID 去重并优先处理最新未处理项（首次启用会按新旧顺序逐条消化窗口内未关闭 Issue）；公开仓库 Issue 正文属于外部不可信内容，请谨慎授予自动执行写权限。</div>
                    </div>`
                  : `<div class="stack-sm" data-sch-check-preset="custom">
                      <div style="display:grid;grid-template-columns:110px 1fr;gap:10px">
                        <label class="field">
                          <span>请求方式</span>
                          <select data-sch-check-field="method">
                            <option value="GET" ${c.method !== "POST" ? "selected" : ""}>GET</option>
                            <option value="POST" ${c.method === "POST" ? "selected" : ""}>POST</option>
                          </select>
                        </label>
                        <label class="field">
                          <span>HTTPS 接口地址 *</span>
                          <input type="text" class="mono" data-sch-check-field="url" value="${escapeHtml(c.url || "")}" placeholder="https://api.linear.app/graphql" />
                        </label>
                      </div>
                      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px">
                        <label class="field">
                          <span>取值路径 (pick)</span>
                          <input type="text" class="mono" data-sch-check-field="pick" value="${escapeHtml(c.pick || "")}" placeholder="$.items 或 $.data.issues.nodes" />
                        </label>
                        <label class="field">
                          <span>去重键 (dedup_key)</span>
                          <input type="text" class="mono" data-sch-check-field="dedupKey" value="${escapeHtml(c.dedupKey || "")}" placeholder="例如：$.id（建议填写防重复派单）" />
                        </label>
                      </div>
                      <label class="field">
                        <span>注入字段（选填，逗号分隔，支持嵌套路径）</span>
                        <input type="text" class="mono" data-sch-check-field="injectFieldsText" value="${escapeHtml(c.injectFieldsText || "")}" placeholder="例如：title, url, state.name, description" />
                      </label>
                      <div data-sch-check-extra-adv-wrap>
                        <details class="adv-details" ${hasCustomExtra ? "open" : ""}>
                        <summary>Headers 与 POST Body（可选 JSON）</summary>
                        <div class="stack-sm" style="margin-top:8px">
                          <label class="field">
                            <span>Headers（JSON 键值对象，支持 {secret:params.key}）</span>
                            <textarea class="mono" rows="2" data-sch-check-field="headersText" placeholder='{ "Authorization": "Bearer {secret:params.api_key}" }'>${escapeHtml(c.headersText || "")}</textarea>
                          </label>
                          ${
                            c.method === "POST"
                              ? `<label class="field">
                                  <span>POST Body（JSON 对象或数组，支持 GraphQL 与 Notion Query）</span>
                                  <textarea class="mono" rows="3" data-sch-check-field="bodyText" placeholder='{ "query": "{ issues(first: 1) { nodes { id title url } } }" }'>${escapeHtml(c.bodyText || "")}</textarea>
                                </label>`
                              : ""
                          }
                        </div>
                      </details>
                      </div>
                      <div data-sch-check-params-slot>${renderCustomCheckParamsHtml(c)}</div>
                    </div>`
              }
            </div>`
          : ""
      }
    </div>
  `;
}

export function renderHubSummarizeSection(draft, agents) {
  const { eligible: coordEligible } = resolveScheduleCoordinatorEligibility(draft, agents);
  const coordOn = Boolean(draft?.coordinator?.enabled && coordEligible);
  const selectableAgents = sortAgentsForDisplay(agents).filter(
    (a) => a.enabled || (draft.summarizeBy && a.id === draft.summarizeBy)
  );
  const allAgentsMap = new Map((agents || []).map((a) => [a.id, a]));
  const agentMap = new Map(selectableAgents.map((a) => [a.id, a]));
  const allPureScript = areAllStepsPureScript(draft, allAgentsMap);
  const noneLabel = allPureScript
    ? "无需收尾（由下方通知规则自动提醒）"
    : "无需收尾（静默完成，仅出错提醒）";
  return `
    <div class="summarize-box sch-summarize-box ${coordOn ? "hidden" : ""}" data-sch-summarize-box>
      <div style="font-size:12px;font-weight:600">收尾与通知（可选）</div>
      <div class="muted" style="font-size:11px">全部步骤完成后可交给任意一位 Agent 汇总并通知你；默认静默完成，仅出错提醒。</div>
      <div class="sch-summarize-grid">
        <label class="field">
          <span>收尾 Agent</span>
          <select name="summarize_by" data-sch-summarize-by>
            <option value="" ${!draft.summarizeBy ? "selected" : ""}>${noneLabel}</option>
            ${selectableAgents
              .map(
                (a) =>
                  `<option value="${escapeHtml(a.id)}" ${draft.summarizeBy === a.id ? "selected" : ""}>${escapeHtml(agentDisplayName(a, a.id))}${!a.enabled ? "（已暂停）" : ""}</option>`
              )
              .join("")}
          </select>
        </label>
        <label class="field ${draft.summarizeBy ? "" : "hidden"}" data-sch-summarize-prompt-wrap>
          <span>收尾要求（选填）</span>
          <input
            type="text"
            name="summarize_prompt"
            data-sch-summarize-prompt
            value="${escapeHtml(draft.summarizePrompt || "")}"
            placeholder="汇总前面结果并通知我"
          />
        </label>
      </div>
      <div class="sch-summarize-model-slot ${draft.summarizeBy ? "" : "hidden"}" data-sch-summarize-model-slot>
        ${renderSummarizeModelSlotHtml(draft, agentMap)}
      </div>
      <details class="adv-details ${draft.summarizeBy ? "" : "hidden"}" data-sch-summarize-adv style="margin-top:4px" ${String(draft.summarizeReceiptSchemaText || "").trim() ? "open" : ""}>
        <summary style="font-size:12px">汇总格式要求（可选 JSON：summarize_receipt_schema）</summary>
        <div class="stack-sm" style="margin-top:6px">
          <label class="field">
            <span>汇总步骤回执结构校验 summarize_receipt_schema（JSON 对象）</span>
            <textarea class="mono" rows="3" data-sch-summarize-schema placeholder='{"type":"object","required":["summary"]}'>${escapeHtml(draft.summarizeReceiptSchemaText || "")}</textarea>
          </label>
        </div>
      </details>
    </div>
  `;
}

export function summarizeHubAdvancedConfig(draft, agents = []) {
  const items = [];
  const steps = Array.isArray(draft?.steps) ? draft.steps : [];
  const defaultTz = resolveHubTimezone();
  const agentMap = new Map((Array.isArray(agents) ? agents : []).map((a) => [a.id, a]));
  const coordEligible = resolveScheduleCoordinatorEligibility(draft, agents).eligible;
  const coordOn = Boolean(draft?.coordinator?.enabled && coordEligible);

  if (steps.length > 1) items.push(`${steps.length} 个步骤`);
  if (steps.some((st) => (Array.isArray(st?.agents) ? st.agents.filter(Boolean).length : 0) > 1)) {
    items.push("并行执行");
  }
  const hasStepExtras = steps.some((st) => {
    const singleAg = Array.isArray(st?.agents) && st.agents.length === 1 ? agentMap.get(st.agents[0]) || null : null;
    const hasInstr = !isScriptAgent(singleAg) && Boolean(String(st?.instruction || "").trim());
    return Boolean(String(st?.name || "").trim() || hasInstr || st?.gate || String(st?.workspace || "").trim());
  });
  if (hasStepExtras && steps.length <= 1) items.push("步骤细则");
  if (steps.some((st) => Boolean(String(st?.receiptSchemaText || "").trim()))) items.push("格式校验");
  if (steps.some((st) => Boolean(String(st?.gateRuleText || "").trim()))) items.push("条件门控");
  if (
    steps.some((st) => Boolean(String(st?.model || "").trim() || String(st?.thinking_level || "").trim())) ||
    Boolean(draft?.summarizeBy && (String(draft?.summarizeModel || "").trim() || String(draft?.summarizeThinkingLevel || "").trim()))
  ) {
    items.push("指定模型");
  }
  if (coordOn) items.push("负责人协作");
  if (draft?.triggerMode !== "event" && draft?.check?.enabled) items.push("数据源检查");
  if (!coordOn && String(draft?.summarizeBy || "").trim()) items.push("收尾汇总");
  if (!coordOn && String(draft?.summarizeBy || "").trim() && String(draft?.summarizeReceiptSchemaText || "").trim()) {
    items.push("汇总格式校验");
  }
  const notifyMode =
    draft?.notifyMode === "always" || draft?.notifyMode === "receipt" || draft?.notifyMode === "rule" || draft?.notifyMode === "errors_only"
      ? (draft.notifyMode === "errors_only" && draft?.notifyRule?.enabled ? "rule" : draft.notifyMode)
      : draft?.notifyRule?.enabled
        ? "rule"
        : "errors_only";
  if (notifyMode === "rule") {
    const bk = draft?.notifyRule?.bark || {};
    const hasBark = Boolean(bk.level || bk.sound || bk.call || bk.group || (bk.volume !== undefined && bk.volume !== null && String(bk.volume).trim() !== ""));
    items.push(hasBark ? "条件提醒（含 Bark）" : "条件提醒");
  }
  if (draft?.timezone && String(draft.timezone).trim() && String(draft.timezone).trim() !== defaultTz) {
    items.push("自定义时区");
  }
  if (String(draft?.timeoutSec || "").trim()) items.push("自定义超时");

  return {
    items,
    summaryText: items.length
      ? `已启用：${items.join("、")}`
      : "默认单步、仅出错提醒、无数据源检查（按需展开）",
  };
}

// 问题 3「谁来做」：单步时直接渲染助手选择与快捷命令参数（必填项就地展示）；多步时仅展示摘要，避免重复 DOM 控件。
export function renderHubWhoSection(draft, agents = [], _devices = [], playbooks = []) {
  void _devices;
  void playbooks;
  const steps = Array.isArray(draft?.steps) && draft.steps.length ? draft.steps : [makeEmptyStep()];
  const sortedAgents = sortAgentsForDisplay(agents);
  const agentMap = new Map(sortedAgents.map((a) => [a.id, a]));

  if (steps.length > 1) {
    const names = steps.map((st, idx) => {
      const ids = (Array.isArray(st?.agents) ? st.agents : []).map(String).filter(Boolean);
      if (!ids.length) return `第 ${idx + 1} 步(未选)`;
      return ids.map((id) => agentDisplayName(agentMap.get(id) || { id }, id)).join("+");
    });
    const sumBy = !draft?.coordinator?.enabled ? String(draft?.summarizeBy || "").trim() : "";
    if (sumBy) names.push(`${agentDisplayName(agentMap.get(sumBy) || { id: sumBy }, sumBy)}(收尾)`);
    return `
      <div class="auto-who-summary" data-sch-who-multi>
        <div style="min-width:0;flex:1">
          <strong>当前已配置 ${steps.length} 个步骤</strong>
          <div class="muted" style="font-size:12px;margin-top:2px;overflow-wrap:anywhere">${escapeHtml(names.join(" → "))}</div>
        </div>
        <button type="button" class="btn btn-secondary btn-sm" data-sch-open-adv="steps">调整步骤</button>
      </div>
    `;
  }

  const st = steps[0];
  const selectedIds = Array.isArray(st?.agents) ? st.agents : [];
  return `
    <div class="stack-sm" data-sch-who-single>
      ${renderAgentPills({
        agents: sortedAgents,
        selectedIds,
        inputName: "step_0_agents",
        dataAttr: "data-sch-step-agent",
        dataValue: 0,
        includeDisabledSelected: true,
        showPausedSuffix: true,
        emptyHtml: `<div class="error-banner">暂无可用的 Agent，请先接入或恢复 Agent。</div>`,
      })}
      <div class="tag-subtle ${selectedIds.length > 1 ? "" : "hidden"}" data-sch-step-parallel-hint="0" style="align-self:flex-start">
        自动并行 ×${selectedIds.length}
      </div>
      <div data-sch-step-inputs-slot="0">
        ${renderStepScriptInputsHtml(0, st, agentMap)}
      </div>
    </div>
  `;
}

// 高级区「步骤与模型」：单步时只渲染第 1 步扩展项（零重复控件）；多步时渲染完整步骤编辑器。
export function renderHubStepExtrasOrFullEditor(draft, agents = [], devices = [], playbooks = []) {
  const steps = Array.isArray(draft?.steps) && draft.steps.length ? draft.steps : [makeEmptyStep()];
  if (steps.length > 1) {
    return renderHubStepsEditor(draft, agents, devices, playbooks);
  }
  const st = steps[0];
  const sortedAgents = sortAgentsForDisplay(agents);
  const agentMap = new Map(sortedAgents.map((a) => [a.id, a]));
  const selectedSet = new Set(st.agents || []);
  const singleSelectedAg = selectedSet.size === 1 ? agentMap.get([...selectedSet][0]) || null : null;
  const isSingleScript = isScriptAgent(singleSelectedAg);
  const { eligible: coordEligible } = resolveScheduleCoordinatorEligibility(draft, agents);
  const coordOn = Boolean(draft?.coordinator?.enabled && coordEligible);
  const hasSummarize = !coordOn && Boolean(String(draft?.summarizeBy || "").trim());
  const showGateRule = hasSummarize || Boolean((st.gateRuleText || "").trim());
  const hasStepAdv = Boolean((st.receiptSchemaText || "").trim() || (st.gateRuleText || "").trim());

  return `
    <div class="stack-sm" data-sch-steps-editor>
      <div class="row-between" style="flex-wrap:wrap;gap:8px">
        <span class="muted" style="font-size:12px">${coordOn ? "负责人异步协作模式（由第 1 步总管自行拆分）" : "当前为单步任务；如需多步协作、指定模型或校验回执格式可在此配置"}</span>
        ${
          !coordOn && Array.isArray(playbooks) && playbooks.length
            ? `<select data-sch-import-playbook class="sch-import-select" title="从协作模板预填步骤">
                <option value="">从协作模板导入步骤...</option>
                ${playbooks
                  .map(
                    (pb) =>
                      `<option value="${escapeHtml(pb.id)}">${escapeHtml(pb.icon || "✨")} ${escapeHtml(pb.name)} (${(pb.steps || []).length} 步)</option>`
                  )
                  .join("")}
              </select>`
            : ""
        }
      </div>

      <label class="field">
        <span>步骤名称（选填）</span>
        <input type="text" data-sch-step-name="0" value="${escapeHtml(st.name || "")}" placeholder="例如：搜集资料" />
      </label>

      <div data-sch-step-model-slot="0">
        ${renderStepModelThinkingHtml(0, st, agentMap)}
      </div>

      <label class="field ${isSingleScript ? "hidden" : ""}">
        <span>补充指令（选填，留空直接使用上方任务目标）</span>
        <input type="text" data-sch-step-instr="0" value="${escapeHtml(st.instruction || "")}" placeholder="本步额外说明（选填）" />
      </label>

      ${
        hasSummarize
          ? `<label class="row" style="font-size:12px;gap:6px;cursor:pointer">
              <input type="checkbox" data-sch-step-gate="0" ${st.gate ? "checked" : ""} />
              <span class="muted">检查关卡（需明确放行才进入收尾汇总）</span>
            </label>`
          : ""
      }

      <details class="adv-details" data-sch-step-adv="0" ${hasStepAdv ? "open" : ""}>
        <summary style="font-size:12px">步骤契约与门控条件（可选 JSON：receipt_schema${showGateRule ? " / gate_rule" : ""}）</summary>
        <div class="stack-sm" style="margin-top:8px">
          <label class="field">
            <span>回执结构校验 receipt_schema（JSON 对象；AI 工具启用 data 门控/提醒时必填，快捷命令可留空）</span>
            <textarea class="mono" rows="3" data-sch-step-schema="0" placeholder='{"type":"object","required":["need_checkin","reason"],"properties":{"need_checkin":{"type":"boolean"},"reason":{"type":"string"}}}'>${escapeHtml(st.receiptSchemaText || "")}</textarea>
          </label>
          ${
            showGateRule
              ? `<label class="field">
                  <span>条件门控 gate_rule（JSON 对象，不满足则早退跳过后续步骤）</span>
                  <textarea class="mono" rows="2" data-sch-step-gate-rule="0" placeholder='{"source":"data","field":"need_checkin","op":"eq","value":true}'>${escapeHtml(st.gateRuleText || "")}</textarea>
                </label>`
              : ""
          }
        </div>
      </details>

      <div class="row-between ${coordOn ? "hidden" : ""}" style="flex-wrap:wrap;gap:8px;padding-top:2px" data-sch-add-step-row>
        <button type="button" class="btn btn-secondary btn-sm" data-sch-add-step>+ 添加一步（升级为多步）</button>
        <span class="muted" style="font-size:11px">当前 1/${MAX_HUB_SCHEDULE_STEPS} 步</span>
      </div>
    </div>
  `;
}

function resolveEffectiveNotifyMode(draft) {
  return draft?.notifyMode === "always" || draft?.notifyMode === "receipt" || draft?.notifyMode === "rule" || draft?.notifyMode === "errors_only"
    ? (draft.notifyMode === "errors_only" && draft?.notifyRule?.enabled ? "rule" : draft.notifyMode)
    : draft?.notifyRule?.enabled
      ? "rule"
      : "errors_only";
}

export function renderHubNotifyQuickSection(draft) {
  const notifyMode = resolveEffectiveNotifyMode(draft);
  const enabled = notifyMode === "rule";
  return `
    <div class="auto-notify-quick" data-sch-notify-quick-box>
      <input type="checkbox" class="hidden" data-sch-notify-enabled ${enabled ? "checked" : ""} aria-hidden="true" tabindex="-1" />
      <div class="seg-control" role="tablist" style="flex-wrap:wrap">
        <button type="button" class="seg-btn ${notifyMode === "errors_only" ? "active" : ""}" data-sch-notify-mode="errors_only">仅出错提醒</button>
        <button type="button" class="seg-btn ${notifyMode === "always" ? "active" : ""}" data-sch-notify-mode="always">每次完成都提醒</button>
        <button type="button" class="seg-btn ${notifyMode === "receipt" ? "active" : ""}" data-sch-notify-mode="receipt">按回执自动提醒</button>
        <button type="button" class="seg-btn ${notifyMode === "rule" ? "active" : ""}" data-sch-notify-mode="rule">条件提醒</button>
      </div>
      ${
        notifyMode === "errors_only"
          ? `<div class="muted" style="font-size:11px">仅在执行失败或异常暂停时通知你，正常完成保持静默。</div>`
          : notifyMode === "always"
            ? `<div class="muted" style="font-size:11px">每次正常完成或出错都会通知你并附带结果入口；早退静默不打扰。</div>`
            : notifyMode === "receipt"
              ? `<div class="muted" style="font-size:11px">读取回执中的 <span class="mono">receipt.data.notify</span> 决定是否推送及紧急度，适合快捷命令与多分支分级提醒。</div>`
              : `<div class="auto-notify-rule-hint">
                  <span style="min-width:0;flex:1;overflow-wrap:anywhere">已配置条件提醒：<strong class="mono">${escapeHtml(formatNotifyRuleSummary(draft))}</strong>（不会因改名被覆盖）</span>
                  <button type="button" class="btn btn-secondary btn-sm" data-sch-open-adv="notify">调整条件</button>
                </div>`
      }
      ${
        notifyMode === "rule" && draft?.legacyNotifyArrayTruncated
          ? `<div class="muted" style="font-size:11px;color:var(--warn,#b45309)" data-sch-legacy-notify-warn>检测到旧版多分支通知规则，当前仅保留首条；保存后其余分支不会保留，多分支提醒请改用「按回执自动提醒」。</div>`
          : ""
      }
    </div>
  `;
}

export function renderHubNotifyRuleDetails(draft) {
  const notifyMode = resolveEffectiveNotifyMode(draft);
  const enabled = notifyMode === "rule";
  const nr = draft?.notifyRule || makeDefaultNotifyRule({ enabled });
  const isTextSource = nr.source === "text";
  const opVal = String(nr.op || "eq");
  const isAlways = opVal === "always";
  const showFieldInput = !isTextSource && !isAlways;
  const showValueInput = !NOTIFY_UNARY_OPS.has(opVal);
  const bk = nr.bark && typeof nr.bark === "object" ? nr.bark : {};
  const barkLevel = String(bk.level || "");
  const barkSound = String(bk.sound || "");
  const barkCall = Boolean(bk.call);
  const barkGroup = String(bk.group || "");
  const barkVolume = bk.volume !== undefined && bk.volume !== null ? String(bk.volume) : "";
  const hasBarkAdv = Boolean(barkSound || barkGroup || barkVolume !== "");

  if (!enabled) {
    return `
      <div class="row-between" style="gap:8px;flex-wrap:wrap">
        <span class="muted" style="font-size:12px">当前为「${notifyMode === "always" ? "每次完成都提醒" : notifyMode === "receipt" ? "按回执自动提醒" : "仅出错提醒"}」，未启用单条条件规则。</span>
        <button type="button" class="btn btn-secondary btn-sm" data-sch-notify-mode="rule">启用单条条件规则</button>
      </div>
    `;
  }

  return `
    <div class="stack-sm" data-sch-notify-body>
      ${
        draft?.legacyNotifyArrayTruncated
          ? `<div class="muted" style="font-size:11px;color:var(--warn,#b45309)" data-sch-legacy-notify-warn>检测到旧版多分支通知规则，当前仅保留首条；保存后其余分支不会保留，多分支提醒请改用「按回执自动提醒」。</div>`
          : ""
      }
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px">
        <label class="field">
          <span>检查来源</span>
          <select data-sch-notify-field="source">
            <option value="data" ${!isTextSource ? "selected" : ""}>结构化回执 (receipt.data)</option>
            <option value="text" ${isTextSource ? "selected" : ""}>回执正文 (receipt.text)</option>
          </select>
        </label>
        ${
          showFieldInput
            ? `<label class="field">
                <span>字段路径（选填，留空检查根值）</span>
                <input type="text" class="mono" data-sch-notify-field="field" value="${escapeHtml(nr.field || "")}" placeholder="need_checkin" />
              </label>`
            : ""
        }
        <label class="field">
          <span>判断条件</span>
          <select data-sch-notify-field="op">
            ${NOTIFY_OP_OPTIONS.map(
              (o) => `<option value="${o.id}" ${opVal === o.id ? "selected" : ""}>${escapeHtml(o.label)}</option>`
            ).join("")}
          </select>
        </label>
        ${
          showValueInput
            ? `<label class="field">
                <span>对比值</span>
                <input type="text" class="mono" data-sch-notify-field="valueText" value="${escapeHtml(nr.valueText ?? "")}" placeholder="true / 1 / 异常" />
              </label>`
            : ""
        }
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:10px">
        <label class="field">
          <span>多目标匹配模式</span>
          <select data-sch-notify-field="mode">
            <option value="any" ${nr.mode !== "all" ? "selected" : ""}>任一完成即提醒 (any)</option>
            <option value="all" ${nr.mode === "all" ? "selected" : ""}>全部完成均命中才提醒 (all)</option>
          </select>
        </label>
        <label class="field">
          <span>推送标题（选填）</span>
          <input type="text" data-sch-notify-field="title" value="${escapeHtml(nr.title || "")}" placeholder="例如：⚠️ 打卡提醒" />
        </label>
        <label class="field">
          <span>摘要取自 data 字段（选填）</span>
          <input type="text" class="mono" data-sch-notify-field="messageField" value="${escapeHtml(nr.messageField || "")}" placeholder="reason" />
        </label>
      </div>
      <details class="adv-details" data-sch-notify-bark-adv ${barkLevel || barkCall || hasBarkAdv ? "open" : ""}>
        <summary style="font-size:11px">Bark 提醒参数（可选）</summary>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin-top:8px;align-items:end">
          <label class="field">
            <span>提醒级别</span>
            <select data-sch-notify-bark="level">
              ${BARK_LEVEL_OPTIONS.map(
                (opt) => `<option value="${opt.id}" ${barkLevel === opt.id ? "selected" : ""}>${escapeHtml(opt.label)}</option>`
              ).join("")}
            </select>
          </label>
          <label class="field">
            <span>通知分组 (group)</span>
            <input type="text" data-sch-notify-bark="group" value="${escapeHtml(barkGroup)}" placeholder="例如：打卡" maxlength="48" />
          </label>
          <label class="field">
            <span>铃声 (sound)</span>
            <input type="text" class="mono" data-sch-notify-bark="sound" value="${escapeHtml(barkSound)}" placeholder="例如：alarm" maxlength="48" />
          </label>
          <label class="field">
            <span>音量 (0-10)</span>
            <input type="number" min="0" max="10" step="1" data-sch-notify-bark="volume" value="${escapeHtml(barkVolume)}" placeholder="默认" />
          </label>
          <label class="row" style="gap:6px;font-size:12px;cursor:pointer;padding-bottom:6px">
            <input type="checkbox" data-sch-notify-bark="call" ${barkCall ? "checked" : ""} />
            <span>持续响铃 (call)</span>
          </label>
        </div>
      </details>
    </div>
  `;
}

export function renderHubAdvancedWorkspace(draft, { agents = [], devices = [], playbooks = [], isCreate = false } = {}) {
  const { summaryText } = summarizeHubAdvancedConfig(draft, agents);
  const secs = draft?.advSections || {};
  const isEvent = draft?.triggerMode === "event";
  const { eligible: coordEligible } = resolveScheduleCoordinatorEligibility(draft, agents);
  const coordOn = Boolean(draft?.coordinator?.enabled && coordEligible);
  const notifyRuleOn = resolveEffectiveNotifyMode(draft) === "rule";
  const stepsCount = Array.isArray(draft?.steps) ? draft.steps.length : 1;

  return `
    <details class="auto-adv-root" data-sch-adv-root ${draft?.advOpen ? "open" : ""}>
      <summary>
        <span>高级设置</span>
        <span class="auto-adv-summary-text" data-sch-adv-summary>${escapeHtml(summaryText)}</span>
      </summary>
      <div class="auto-adv-body">
        <details class="auto-adv-sub" data-sch-adv-section="steps" ${secs.steps ? "open" : ""}>
          <summary>
            <span>步骤、模型与格式要求</span>
            <span class="muted" style="font-size:11px;font-weight:400">${stepsCount > 1 ? `${stepsCount} 个步骤` : "单步扩展 / 升级多步"}</span>
          </summary>
          <div class="auto-adv-sub-body" data-sch-steps-slot>
            ${renderHubStepExtrasOrFullEditor(draft, agents, devices, playbooks)}
          </div>
        </details>

        <details class="auto-adv-sub ${coordEligible ? "" : "hidden"}" data-sch-adv-section="coordinator" data-sch-coord-section ${secs.coordinator ? "open" : ""}>
          <summary>
            <span>负责人自主协作</span>
            <span class="muted" style="font-size:11px;font-weight:400">${coordOn ? "已启用" : "按需开启"}</span>
          </summary>
          <div class="auto-adv-sub-body" data-sch-coordinator-slot>
            ${renderHubCoordinatorSection(draft, agents)}
          </div>
        </details>

        <details class="auto-adv-sub ${isEvent ? "hidden" : ""}" data-sch-adv-section="check" data-sch-check-section ${secs.check ? "open" : ""}>
          <summary>
            <span>数据源检查（执行前巡检）</span>
            <span class="muted" style="font-size:11px;font-weight:400">${draft?.check?.enabled ? "已启用" : "未启用"}</span>
          </summary>
          <div class="auto-adv-sub-body" data-sch-check-slot>
            ${renderHubCheckSection(draft)}
          </div>
        </details>

        <details class="auto-adv-sub ${coordOn ? "hidden" : ""}" data-sch-adv-section="summarize" data-sch-summarize-section ${secs.summarize ? "open" : ""}>
          <summary>
            <span>收尾汇总与汇总格式</span>
            <span class="muted" style="font-size:11px;font-weight:400">${!coordOn && draft?.summarizeBy ? "已启用" : "未启用"}</span>
          </summary>
          <div class="auto-adv-sub-body" data-sch-summarize-slot>
            ${renderHubSummarizeSection(draft, agents)}
          </div>
        </details>

        <details class="auto-adv-sub" data-sch-adv-section="notify" ${secs.notify ? "open" : ""}>
          <summary>
            <span>条件提醒规则与 Bark 参数</span>
            <span class="muted" style="font-size:11px;font-weight:400">${notifyRuleOn ? "已启用" : "未启用"}</span>
          </summary>
          <div class="auto-adv-sub-body" data-sch-notify-details-slot>
            ${renderHubNotifyRuleDetails(draft)}
          </div>
        </details>

        <details class="auto-adv-sub" data-sch-adv-section="runtime" ${secs.runtime ? "open" : ""}>
          <summary>
            <span>时区与超时</span>
            <span class="muted" style="font-size:11px;font-weight:400">${escapeHtml(draft?.timezone || resolveHubTimezone())}${draft?.timeoutSec ? ` · ${escapeHtml(draft.timeoutSec)}s` : ""}</span>
          </summary>
          <div class="auto-adv-sub-body">
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px">
              <label class="field">
                <span>时区</span>
                <input type="text" name="timezone" data-sch-adv="timezone" value="${escapeHtml(draft.timezone)}" />
              </label>
              <label class="field">
                <span>超时时间（秒，10~3600，留空用默认）</span>
                <input type="number" name="timeout_sec" data-sch-adv="timeoutSec" min="10" max="3600" value="${escapeHtml(draft.timeoutSec)}" placeholder="默认 600" />
              </label>
            </div>
          </div>
        </details>
      </div>
    </details>
  `;
}

export function locateHubFormError(rawErr, draft = null) {
  const msg = String(rawErr?.message || rawErr || "").trim();
  const stepsCount = Array.isArray(draft?.steps) ? draft.steps.length : 1;
  const openSec = (sec, extraDetails = [], fieldSelector = "") => ({
    message: msg,
    openAdvRoot: true,
    section: sec,
    details: [`[data-sch-adv-section="${sec}"]`, ...extraDetails],
    fieldSelector,
  });

  if (msg.includes("任务目标")) {
    return { message: msg, openAdvRoot: false, section: "", details: [], fieldSelector: "[data-sch-goal-input]" };
  }
  if (msg.includes("事件触发器代号") || msg.includes("同代号的中台任务")) {
    return { message: msg, openAdvRoot: false, section: "", details: [], fieldSelector: "[data-sch-event-id]" };
  }
  if (msg.includes("防抖等待秒数")) {
    return { message: msg, openAdvRoot: false, section: "event", details: ["[data-sch-event-adv]"], fieldSelector: '[data-sch-trigger-field="debounceSec"]' };
  }
  if (msg.includes("去重窗口秒数")) {
    return { message: msg, openAdvRoot: false, section: "event", details: ["[data-sch-event-adv]"], fieldSelector: '[data-sch-trigger-field="dedupWindowSec"]' };
  }
  if (msg.includes("最长等待秒数")) {
    return { message: msg, openAdvRoot: false, section: "event", details: ["[data-sch-event-adv]"], fieldSelector: '[data-sch-trigger-field="maxWaitSec"]' };
  }
  if (msg.includes("Cron") || msg.includes("执行周期")) {
    return { message: msg, openAdvRoot: false, section: "", details: [], fieldSelector: "[data-sch-raw-cron]" };
  }
  const stepSchemaM = /第\s*(\d+)\s*步\s*receipt_schema/.exec(msg);
  if (stepSchemaM) {
    const idx = Math.max(0, Number(stepSchemaM[1]) - 1);
    return openSec("steps", [`[data-sch-step-adv="${idx}"]`], `[data-sch-step-schema="${idx}"]`);
  }
  const stepGateM = /第\s*(\d+)\s*步\s*gate_rule/.exec(msg);
  if (stepGateM) {
    const idx = Math.max(0, Number(stepGateM[1]) - 1);
    return openSec("steps", [`[data-sch-step-adv="${idx}"]`], `[data-sch-step-gate-rule="${idx}"]`);
  }
  const stepParamM = /第\s*(\d+)\s*步参数「([^」]+)」/.exec(msg);
  if (stepParamM) {
    const idx = Math.max(0, Number(stepParamM[1]) - 1);
    const paramName = stepParamM[2];
    const inWho = idx === 0 && stepsCount <= 1;
    return inWho
      ? { message: msg, openAdvRoot: false, section: "", details: [], fieldSelector: `[data-sch-step-input="${idx}"][data-sch-input-name="${paramName}"]` }
      : openSec("steps", [], `[data-sch-step-input="${idx}"][data-sch-input-name="${paramName}"]`);
  }
  const stepAgentM = /第\s*(\d+)\s*步请至少选择/.exec(msg);
  if (stepAgentM) {
    const idx = Math.max(0, Number(stepAgentM[1]) - 1);
    return idx === 0 && stepsCount <= 1
      ? { message: msg, openAdvRoot: false, section: "", details: [], fieldSelector: '[data-sch-step-agent="0"]' }
      : openSec("steps", [], `[data-sch-step-agent="${idx}"]`);
  }
  if (msg.includes("执行步骤")) {
    return openSec("steps", [], "[data-sch-add-step]");
  }
  if (msg.includes("summarize_receipt_schema")) {
    return openSec("summarize", ["[data-sch-summarize-adv]"], "[data-sch-summarize-schema]");
  }
  if (msg.includes("notify_rule.bark.volume")) {
    return openSec("notify", ["[data-sch-notify-bark-adv]"], '[data-sch-notify-bark="volume"]');
  }
  if (msg.includes("notify_rule")) {
    return openSec("notify", [], '[data-sch-notify-field="valueText"]');
  }
  if (msg.includes("最多自动唤醒轮次")) {
    return openSec("coordinator", ["[data-sch-coord-adv-wrap] details"], "[data-sch-coord-max-rounds]");
  }
  if (msg.includes("累计子任务上限")) {
    return openSec("coordinator", ["[data-sch-coord-adv-wrap] details"], "[data-sch-coord-max-subtasks]");
  }
  if (msg.includes("负责人自主拆解协作") || msg.includes("白名单")) {
    return openSec("coordinator", ["[data-sch-coord-adv-wrap] details"], "[data-sch-coord-allowed]");
  }
  if (msg.includes("GitHub 仓库名")) {
    return openSec("check", [], '[data-sch-check-field="ghRepo"]');
  }
  if (msg.includes("https://")) {
    return openSec("check", [], '[data-sch-check-field="url"]');
  }
  if (msg.includes("Headers")) {
    return openSec("check", ["[data-sch-check-extra-adv-wrap] details"], '[data-sch-check-field="headersText"]');
  }
  if (msg.includes("POST Body")) {
    return openSec("check", ["[data-sch-check-extra-adv-wrap] details"], '[data-sch-check-field="bodyText"]');
  }
  const checkParamM = /前置检查引用了参数\s*([A-Za-z0-9_.-]+)/.exec(msg);
  if (checkParamM) {
    return openSec("check", [], `[data-sch-check-param="${checkParamM[1]}"]`);
  }
  if (msg.includes("超时时间")) {
    return openSec("runtime", [], '[data-sch-adv="timeoutSec"]');
  }
  return { message: msg, openAdvRoot: false, section: "", details: [], fieldSelector: "" };
}

function openDetailsEl(el) {
  if (!el) return;
  el.open = true;
  el.setAttribute?.("open", "");
}

export function clearHubFormError(root) {
  const box = root?.querySelector?.("[data-sch-form-error]");
  if (!box) return;
  box.textContent = "";
  box.classList?.add?.("hidden");
}

export function revealHubFormValidationError(root, draft, rawErr) {
  const loc = locateHubFormError(rawErr, draft);
  if (!loc.message) return false;
  if (loc.section === "event" && draft) {
    draft.eventAdvOpen = true;
  }
  if (loc.openAdvRoot && draft) {
    draft.advOpen = true;
    openDetailsEl(root?.querySelector?.("[data-sch-adv-root]"));
    if (loc.section && draft.advSections) {
      draft.advSections[loc.section] = true;
    }
  }
  for (const sel of loc.details || []) {
    openDetailsEl(root?.querySelector?.(sel));
  }
  const formErrBox = root?.querySelector?.("[data-sch-form-error]");
  if (formErrBox) {
    formErrBox.textContent = loc.message;
    formErrBox.classList?.remove?.("hidden");
  }
  if (loc.section === "event") {
    const evErrBox = root?.querySelector?.("[data-sch-event-adv-error]");
    if (evErrBox) {
      evErrBox.textContent = loc.message;
      evErrBox.classList?.remove?.("hidden");
    }
  }
  let target = loc.fieldSelector ? root?.querySelector?.(loc.fieldSelector) : null;
  if (!target && loc.fieldSelector === '[data-sch-notify-field="valueText"]') {
    target = root?.querySelector?.('[data-sch-notify-field="op"]');
  }
  if (!target && loc.fieldSelector === "[data-sch-coord-allowed]") {
    target = root?.querySelector?.("[data-sch-coord-max-rounds]");
  }
  target?.focus?.();
  return true;
}

export function renderHubNotifyRuleSection(draft) {
  return `
    <div class="summarize-box" data-sch-notify-box>
      <div class="row-between" style="gap:8px;flex-wrap:wrap;margin-bottom:6px">
        <span style="font-size:12px;font-weight:600">完成推送策略</span>
      </div>
      ${renderHubNotifyQuickSection(draft)}
      ${resolveEffectiveNotifyMode(draft) === "rule" ? `<div style="margin-top:10px">${renderHubNotifyRuleDetails(draft)}</div>` : ""}
    </div>
  `;
}

export function renderHubAdvancedDetails(draft, { isCreate = false } = {}) {
  const hasAdv =
    Boolean(draft.timeoutSec) ||
    (draft.timezone && draft.timezone !== resolveHubTimezone());
  return `
    <details class="adv-details" ${hasAdv && !isCreate ? "open" : ""}>
      <summary>高级选项（时区 / 超时）</summary>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px;margin-top:8px">
        <label class="field">
          <span>时区</span>
          <input type="text" name="timezone" data-sch-adv="timezone" value="${escapeHtml(draft.timezone)}" />
        </label>
        <label class="field">
          <span>超时时间（秒，留空用默认）</span>
          <input type="number" name="timeout_sec" data-sch-adv="timeoutSec" min="10" max="3600" value="${escapeHtml(draft.timeoutSec)}" placeholder="默认 600" />
        </label>
      </div>
    </details>
  `;
}

export function bindHubFormEvents(root, draft, { agents = [], devices = [], playbooks = [], isCreate = false } = {}) {
  if (!root || typeof root.querySelector !== "function") return;

  const updatePreviewOnly = () => {
    const previewEl = root.querySelector("[data-sch-preview-text]");
    if (!previewEl) return;
    const cronCfg = humanToCron(draft.human);
    const tz = String(draft.timezone || resolveHubTimezone()).trim() || resolveHubTimezone();
    const txt = previewNextRunText(cronCfg, tz);
    previewEl.classList?.toggle?.("is-err", txt === "Cron 表达式格式有误");
    previewEl.innerHTML = `${uiIcon("clock", 13)}<span>${escapeHtml(txt)}</span><span class="auto-tz-meta"><span class="auto-tz-badge mono" data-sch-preview-tz>${escapeHtml(tz)}</span>${
      cronCfg.cron_expr ? `<span class="mono muted">${escapeHtml(cronCfg.cron_expr)}</span>` : ""
    }</span>`;
  };

  const syncAdvSummary = () => {
    const sumEl = root.querySelector("[data-sch-adv-summary]");
    if (sumEl) {
      sumEl.textContent = summarizeHubAdvancedConfig(draft, effectiveAgents).summaryText;
    }
    const { eligible: coordEligible } = resolveScheduleCoordinatorEligibility(draft, effectiveAgents);
    const coordOn = Boolean(draft?.coordinator?.enabled && coordEligible);
    const coordSec = root.querySelector("[data-sch-coord-section]");
    coordSec?.classList?.toggle?.("hidden", !coordEligible);
    const checkSec = root.querySelector("[data-sch-check-section]");
    checkSec?.classList?.toggle?.("hidden", draft?.triggerMode === "event");
    const sumSec = root.querySelector("[data-sch-summarize-section]");
    sumSec?.classList?.toggle?.("hidden", coordOn);
    const rtSummary = root.querySelector('[data-sch-adv-section="runtime"] > summary .muted');
    if (rtSummary) {
      rtSummary.textContent = `${draft?.timezone || resolveHubTimezone()}${draft?.timeoutSec ? ` · ${draft.timeoutSec}s` : ""}`;
    }
    const stepsSummary = root.querySelector('[data-sch-adv-section="steps"] > summary .muted');
    if (stepsSummary) {
      const cnt = Array.isArray(draft?.steps) ? draft.steps.length : 1;
      stepsSummary.textContent = cnt > 1 ? `${cnt} 个步骤` : "单步扩展 / 升级多步";
    }
    const checkSummary = root.querySelector('[data-sch-adv-section="check"] > summary .muted');
    if (checkSummary) {
      checkSummary.textContent = draft?.check?.enabled ? "已启用" : "未启用";
    }
    const coordSummary = root.querySelector('[data-sch-adv-section="coordinator"] > summary .muted');
    if (coordSummary) {
      coordSummary.textContent = coordOn ? "已启用" : "按需开启";
    }
    const sumSummary = root.querySelector('[data-sch-adv-section="summarize"] > summary .muted');
    if (sumSummary) {
      sumSummary.textContent = !coordOn && draft?.summarizeBy ? "已启用" : "未启用";
    }
    const notifySummary = root.querySelector('[data-sch-adv-section="notify"] > summary .muted');
    if (notifySummary) {
      notifySummary.textContent = resolveEffectiveNotifyMode(draft) === "rule" ? "已启用" : "未启用";
    }
  };

  const openAdvSectionAndFocus = (sectionKey, focusSelector = "") => {
    if (!draft.advSections || typeof draft.advSections !== "object") {
      draft.advSections = { steps: false, coordinator: false, check: false, summarize: false, notify: false, runtime: false };
    }
    draft.advOpen = true;
    openDetailsEl(root.querySelector("[data-sch-adv-root]"));
    if (sectionKey) {
      draft.advSections[sectionKey] = true;
      const secEl = root.querySelector(`[data-sch-adv-section="${sectionKey}"]`);
      openDetailsEl(secEl);
      const focusTarget = focusSelector
        ? root.querySelector(focusSelector)
        : secEl?.querySelector?.("input:not([type='hidden']), select, textarea, button");
      focusTarget?.focus?.();
    }
  };

  const bindOpenAdvButtons = (scope = root) => {
    scope?.querySelectorAll?.("[data-sch-open-adv]")?.forEach?.((btn) => {
      btn.addEventListener("click", () => {
        const sec = btn.getAttribute("data-sch-open-adv") || "";
        openAdvSectionAndFocus(sec);
      });
    });
  };

  const rerenderTimePicker = () => {
    const slot = root.querySelector("[data-sch-time-slot]");
    if (!slot) return;
    slot.innerHTML = renderHumanTimePicker(draft, { isCreate });
    bindTimeEvents();
  };

  const bindTimeEvents = () => {
    root.querySelectorAll("[data-sch-trigger-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextMode = btn.getAttribute("data-sch-trigger-mode") === "event" ? "event" : "cron";
        if (draft.triggerMode === nextMode) return;
        draft.triggerMode = nextMode;
        if (nextMode === "event" && draft.check) {
          draft.check.enabled = false;
        }
        rerenderTimePicker();
        rerenderCheckSection();
        rerenderCoordinatorSection();
        syncRunAfterToggle();
        const submitBtn = root.querySelector("[data-sch-submit-btn]");
        if (submitBtn) {
          submitBtn.textContent = isCreate
            ? (nextMode === "event" ? "创建事件触发器" : "开启定时任务")
            : "保存修改";
        }
        syncAdvSummary();
      });
    });
    root.querySelector("[data-sch-event-id]")?.addEventListener("input", (e) => {
      draft.eventId = e.target.value;
    });
    const syncEventSummary = () => {
      const effectiveTrig = resolveDomEventTrigger(root, draft.eventTrigger);
      const sumEl = root.querySelector("[data-sch-event-adv-summary]");
      if (sumEl) sumEl.textContent = formatEventTriggerSummary(effectiveTrig);
      const errBox = root.querySelector("[data-sch-event-adv-error]");
      if (errBox) {
        const err = eventTriggerError(effectiveTrig);
        errBox.textContent = err?.message || "";
        errBox.classList?.toggle?.("hidden", !err);
      }
    };
    const eventAdvDetails = root.querySelector("[data-sch-event-adv]");
    eventAdvDetails?.addEventListener?.("toggle", () => {
      draft.eventAdvOpen = Boolean(eventAdvDetails.open);
    });
    root.querySelectorAll("[data-sch-trigger-field]").forEach((el) => {
      const field = el.getAttribute("data-sch-trigger-field");
      const evName = el.tagName === "SELECT" ? "change" : "input";
      el.addEventListener(evName, (e) => {
        if (!draft.eventTrigger) draft.eventTrigger = { debounceSec: "0", debounceMode: "fixed", dedupWindowSec: "0", maxWaitSec: "3600", allowCancel: true };
        draft.eventTrigger[field] = e.target.value;
        syncEventSummary();
      });
      // 折叠态下原生校验失败会触发 invalid 且无法聚焦；同步展开确保错误可见
      el.addEventListener("invalid", () => {
        revealEventTriggerValidationError(root, draft);
      });
    });
    root.querySelector("[data-sch-trigger-allow-cancel]")?.addEventListener("change", (e) => {
      if (!draft.eventTrigger) draft.eventTrigger = { debounceSec: "0", debounceMode: "fixed", dedupWindowSec: "0", maxWaitSec: "3600", allowCancel: true };
      draft.eventTrigger.allowCancel = Boolean(e.target.checked);
      syncEventSummary();
    });
    root.querySelectorAll("[data-sch-freq]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextFreq = btn.getAttribute("data-sch-freq");
        if (nextFreq === "custom" && !draft.human.rawCron) {
          draft.human.rawCron = humanToCron(draft.human).cron_expr || "0 9 * * *";
        }
        draft.human.freq = nextFreq;
        rerenderTimePicker();
      });
    });
    root.querySelector("[data-sch-hour]")?.addEventListener("change", (e) => {
      draft.human.hour = Number(e.target.value);
      updatePreviewOnly();
    });
    root.querySelector("[data-sch-minute]")?.addEventListener("change", (e) => {
      draft.human.minute = Number(e.target.value);
      updatePreviewOnly();
    });
    root.querySelectorAll("[data-sch-dow]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const val = Number(btn.getAttribute("data-sch-dow"));
        const cur = new Set(draft.human.weekdays || []);
        if (cur.has(val)) {
          if (cur.size > 1) cur.delete(val);
        } else {
          cur.add(val);
        }
        draft.human.weekdays = [...cur];
        btn.classList?.toggle?.("active", cur.has(val));
        updatePreviewOnly();
      });
    });
    root.querySelector("[data-sch-month-day]")?.addEventListener("input", (e) => {
      draft.human.monthDay = Number(e.target.value || 1);
      updatePreviewOnly();
    });
    root.querySelector("[data-sch-interval-val]")?.addEventListener("input", (e) => {
      draft.human.intervalVal = Math.max(1, Number(e.target.value || 1));
      updatePreviewOnly();
    });
    root.querySelector("[data-sch-interval-unit]")?.addEventListener("change", (e) => {
      draft.human.intervalUnit = e.target.value;
      updatePreviewOnly();
    });
    root.querySelector("[data-sch-raw-cron]")?.addEventListener("input", (e) => {
      draft.human.rawCron = e.target.value;
      updatePreviewOnly();
    });
  };

  const effectiveAgents = Array.isArray(agents) && agents.length ? agents : (store.state?.agents || []);
  const agentMap = new Map(effectiveAgents.map((a) => [a.id, a]));

  const syncStepInputsFromDom = (idx) => {
    const st = draft.steps[idx];
    if (!st) return;
    const els = root.querySelectorAll(`[data-sch-step-input="${idx}"]`);
    if (!els || !els.length) return;
    const singleAg = (st.agents || []).length === 1 ? agentMap.get(st.agents[0]) || null : null;
    const schema = singleAg?.args_schema && typeof singleAg.args_schema === "object" ? singleAg.args_schema : {};
    const nextInputs = st.inputs && typeof st.inputs === "object" && !Array.isArray(st.inputs) ? { ...st.inputs } : {};
    els.forEach((el) => {
      const pName = el.getAttribute("data-sch-input-name");
      if (!pName) return;
      const mode = el.getAttribute("data-sch-input-mode");
      const pType = el.getAttribute("data-sch-input-type");
      if (mode === "from") {
        nextInputs[pName] = { $from: String(el.value ?? "").trim() };
      } else if (pType === "boolean") {
        if (el.checked) nextInputs[pName] = true;
        else if (schema[pName]?.default === true) nextInputs[pName] = false;
        else delete nextInputs[pName];
      } else if (pType === "integer" || pType === "number") {
        const raw = String(el.value ?? "").trim();
        if (raw === "") delete nextInputs[pName];
        else {
          const n = Number(raw);
          nextInputs[pName] = Number.isFinite(n) ? n : raw;
        }
      } else {
        const raw = String(el.value ?? "");
        const isExplicitEmpty = Array.isArray(st._explicitEmptyInputKeys) && st._explicitEmptyInputKeys.includes(pName);
        if (raw === "") {
          if (el.tagName !== "SELECT" && isExplicitEmpty) {
            nextInputs[pName] = "";
          } else {
            delete nextInputs[pName];
          }
        } else {
          nextInputs[pName] = raw;
          if (isExplicitEmpty) {
            st._explicitEmptyInputKeys = st._explicitEmptyInputKeys.filter((k) => k !== pName);
          }
        }
      }
    });
    st.inputs = Object.keys(nextInputs).length ? nextInputs : null;
  };

  const syncStepsFromDom = () => {
    root.querySelectorAll("[data-sch-step-name]").forEach((el) => {
      const idx = Number(el.getAttribute("data-sch-step-name"));
      if (draft.steps[idx]) draft.steps[idx].name = el.value;
    });
    root.querySelectorAll("[data-sch-step-instr]").forEach((el) => {
      const idx = Number(el.getAttribute("data-sch-step-instr"));
      if (draft.steps[idx]) draft.steps[idx].instruction = el.value;
    });
    root.querySelectorAll("[data-sch-step-gate]").forEach((el) => {
      const idx = Number(el.getAttribute("data-sch-step-gate"));
      if (draft.steps[idx]) draft.steps[idx].gate = Boolean(el.checked);
    });
    root.querySelectorAll("[data-sch-step-schema]").forEach((el) => {
      const idx = Number(el.getAttribute("data-sch-step-schema"));
      if (draft.steps[idx]) draft.steps[idx].receiptSchemaText = el.value;
    });
    root.querySelectorAll("[data-sch-step-gate-rule]").forEach((el) => {
      const idx = Number(el.getAttribute("data-sch-step-gate-rule"));
      if (draft.steps[idx]) draft.steps[idx].gateRuleText = el.value;
    });
    draft.steps.forEach((st, idx) => {
      if (!st) return;
      const mEl = root.querySelector(`#sch-step-${idx}-model-select`) || root.querySelector(`#sch-step-${idx}-model-input`);
      if (mEl) st.model = String(mEl.value || "").trim();
      const tEl = root.querySelector(`#sch-step-${idx}-thinking`);
      if (tEl && !tEl.disabled) st.thinking_level = String(tEl.value || "").trim();
      syncStepInputsFromDom(idx);
    });
  };

  const syncGoalAndSummarizeForScript = () => {
    const allScript = areAllStepsPureScript(draft, agentMap);
    const goalEl = root.querySelector("[data-sch-goal-input]");
    if (goalEl) goalEl.required = !allScript;
    const sumSel = root.querySelector("[data-sch-summarize-by]");
    const emptyOpt = sumSel?.querySelector?.('option[value=""]');
    if (emptyOpt) {
      emptyOpt.textContent = allScript
        ? "无需收尾（由下方通知规则自动提醒）"
        : "无需收尾（静默完成，仅出错提醒）";
    }
  };

  const bindOneStepInputsEvents = (idx) => {
    const st = draft.steps[idx];
    if (!st) return;
    root.querySelectorAll(`[data-sch-step-input="${idx}"]`).forEach((el) => {
      const evName = el.tagName === "SELECT" || el.type === "checkbox" ? "change" : "input";
      el.addEventListener(evName, () => {
        syncStepInputsFromDom(idx);
      });
    });
    root.querySelectorAll(`[data-sch-step-input-toggle-from^="${idx}:"]`).forEach((btn) => {
      btn.addEventListener("click", () => {
        syncStepInputsFromDom(idx);
        const token = String(btn.getAttribute("data-sch-step-input-toggle-from") || "");
        const colonIdx = token.indexOf(":");
        if (colonIdx < 0) return;
        const pName = token.slice(colonIdx + 1);
        const curStep = draft.steps[idx];
        if (!curStep) return;
        const singleAg = (curStep.agents || []).length === 1 ? agentMap.get(curStep.agents[0]) || null : null;
        const spec = singleAg?.args_schema?.[pName];
        const curInputs = curStep.inputs && typeof curStep.inputs === "object" && !Array.isArray(curStep.inputs)
          ? { ...curStep.inputs }
          : {};
        const curVal = curInputs[pName];
        const isCurrentlyFrom = Boolean(curVal && typeof curVal === "object" && !Array.isArray(curVal) && "$from" in curVal);
        if (isCurrentlyFrom) {
          if (spec?.default !== undefined) curInputs[pName] = spec.default;
          else delete curInputs[pName];
        } else {
          curInputs[pName] = { $from: "" };
        }
        if (Array.isArray(curStep._explicitEmptyInputKeys)) {
          curStep._explicitEmptyInputKeys = curStep._explicitEmptyInputKeys.filter((k) => k !== pName);
        }
        curStep.inputs = Object.keys(curInputs).length ? curInputs : null;
        const inputsSlot = root.querySelector(`[data-sch-step-inputs-slot="${idx}"]`);
        if (inputsSlot) {
          inputsSlot.innerHTML = renderStepScriptInputsHtml(idx, curStep, agentMap);
          bindOneStepInputsEvents(idx);
        }
      });
    });
  };

  const bindOneStepModelEvents = (idx) => {
    const st = draft.steps[idx];
    if (!st) return;
    if ((st.agents || []).length >= 2) {
      root.querySelector(`[data-sch-step-clear-model="${idx}"]`)?.addEventListener("click", () => {
        if (!draft.steps[idx]) return;
        draft.steps[idx].model = "";
        draft.steps[idx].thinking_level = "";
        const modelSlot = root.querySelector(`[data-sch-step-model-slot="${idx}"]`);
        if (modelSlot) {
          modelSlot.innerHTML = renderStepModelThinkingHtml(idx, draft.steps[idx], agentMap);
          bindOneStepModelEvents(idx);
        }
      });
      return;
    }
    if ((st.agents || []).length !== 1) return;
    const targetAgent = agentMap.get(st.agents[0]) || null;
    bindAgentModelThinkingPair({
      root,
      agent: targetAgent,
      selectId: `sch-step-${idx}-model-select`,
      inputId: `sch-step-${idx}-model-input`,
      thinkingBoxId: `sch-step-${idx}-thinking-box`,
      thinkingSelectId: `sch-step-${idx}-thinking`,
      thinkingName: `step_${idx}_thinking`,
      warnId: `sch-step-${idx}-model-warn`,
      initialThinking: st.thinking_level || "",
      onModelChange: (m) => {
        if (draft.steps[idx]) draft.steps[idx].model = m;
      },
      onThinkingChange: (lv) => {
        if (draft.steps[idx]) draft.steps[idx].thinking_level = lv;
      },
    });
  };

  const bindSummarizeModelEvents = () => {
    const sumBy = String(draft.summarizeBy || "").trim();
    if (!sumBy) return;
    const sumAgent = agentMap.get(sumBy) || null;
    bindAgentModelThinkingPair({
      root,
      agent: sumAgent,
      selectId: "sch-summarize-model-select",
      inputId: "sch-summarize-model-input",
      thinkingBoxId: "sch-summarize-thinking-box",
      thinkingSelectId: "sch-summarize-thinking",
      thinkingName: "summarize_thinking_level",
      warnId: "sch-summarize-model-warn",
      thinkingLabel: "收尾思考等级（可选）",
      initialThinking: draft.summarizeThinkingLevel || "",
      onModelChange: (m) => {
        draft.summarizeModel = m;
      },
      onThinkingChange: (lv) => {
        draft.summarizeThinkingLevel = lv;
      },
    });
  };

  const syncCoordinatorEligibilityInDraft = ({ notify = false } = {}) => {
    const { eligible } = resolveScheduleCoordinatorEligibility(draft, agents);
    if (draft.coordinator?.enabled && !eligible) {
      draft.coordinator.enabled = false;
      if (notify) {
        showToast("负责人自主协作仅支持 1 步且仅选 1 位总管，已自动切回常规步骤模式");
      }
    }
    return eligible;
  };

  const rerenderCoordinatorSection = () => {
    const slot = root.querySelector("[data-sch-coordinator-slot]");
    if (!slot) return;
    slot.innerHTML = renderHubCoordinatorSection(draft, agents);
    bindCoordinatorEvents();
  };

  const syncCoordinatorUiVisibility = () => {
    const { eligible } = resolveScheduleCoordinatorEligibility(draft, agents);
    const coordOn = Boolean(draft.coordinator?.enabled && eligible);
    // 仅隐藏收尾区（保留步骤 4 内的 notify_rule），不清空 draft.summarizeBy / summarizePrompt，避免用户取消勾选后丢失原配置
    root.querySelector("[data-sch-summarize-box]")?.classList?.toggle?.("hidden", coordOn);
    root.querySelector("[data-sch-add-step-row]")?.classList?.toggle?.("hidden", coordOn);
  };

  const bindCoordinatorEvents = () => {
    root.querySelector("[data-sch-coord-enabled]")?.addEventListener("change", (e) => {
      if (!draft.coordinator) draft.coordinator = { enabled: false, maxRounds: 8, maxSubtasks: 12, allowedAgents: [] };
      draft.coordinator.enabled = Boolean(e.target.checked);
      root.querySelector("[data-sch-coord-opts]")?.classList?.toggle?.("hidden", !draft.coordinator.enabled);
      syncStepsFromDom();
      rerenderStepsEditor();
      syncCoordinatorUiVisibility();
      syncAdvSummary();
    });
    root.querySelector("[data-sch-coord-max-rounds]")?.addEventListener("input", (e) => {
      if (!draft.coordinator) draft.coordinator = { enabled: true, maxRounds: 8, maxSubtasks: 12, allowedAgents: [] };
      draft.coordinator.maxRounds = e.target.value;
    });
    root.querySelector("[data-sch-coord-max-rounds]")?.addEventListener("invalid", () => {
      revealHubFormValidationError(root, draft, "最多自动唤醒轮次必须是 2 到 20 之间的整数");
    });
    root.querySelector("[data-sch-coord-max-subtasks]")?.addEventListener("input", (e) => {
      if (!draft.coordinator) draft.coordinator = { enabled: true, maxRounds: 8, maxSubtasks: 12, allowedAgents: [] };
      draft.coordinator.maxSubtasks = e.target.value;
    });
    root.querySelector("[data-sch-coord-max-subtasks]")?.addEventListener("invalid", () => {
      revealHubFormValidationError(root, draft, "累计子任务上限必须是 1 到 50 之间的整数");
    });
    root.querySelectorAll("[data-sch-coord-allowed]").forEach((chk) => {
      chk.addEventListener("change", () => {
        if (!draft.coordinator) draft.coordinator = { enabled: true, maxRounds: 8, maxSubtasks: 12, allowedAgents: [] };
        draft.coordinator.allowedAgents = Array.from(root.querySelectorAll("[data-sch-coord-allowed]:checked")).map(
          (el) => el.value
        );
      });
    });
  };

  const bindStepAgentChecks = (scope = root) => {
    scope?.querySelectorAll?.("[data-sch-step-agent]")?.forEach?.((chk) => {
      chk.addEventListener("change", () => {
        const idx = Number(chk.getAttribute("data-sch-step-agent"));
        const st = draft.steps[idx];
        if (!st) return;
        const prevAgents = [...(st.agents || [])];
        if (prevAgents.length === 1 && !st._inputsOwnerAgent) {
          st._inputsOwnerAgent = prevAgents[0];
        }
        if (prevAgents.length === 1) {
          syncStepInputsFromDom(idx);
        }
        const checked = [];
        root.querySelectorAll(`[data-sch-step-agent="${idx}"]:checked`).forEach((el) => checked.push(el.value));
        const nextAgents = [...new Set(checked)];
        st.agents = nextAgents;
        // 切换目标 Agent 或切为多人并行时重置步级模型/思考等级，避免把单节点模型带入并行或异构节点。
        if (nextAgents.length !== 1 || (prevAgents.length === 1 && prevAgents[0] !== nextAgents[0])) {
          st.model = "";
          st.thinking_level = "";
        }
        // 误触多选再取消回到原 Agent 时保留原 inputs；仅在最终切换为不同的单个 Agent 时才清理旧 inputs（最终多目标在保存时丢弃）。
        if (nextAgents.length === 1) {
          if (st._inputsOwnerAgent && st._inputsOwnerAgent !== nextAgents[0]) {
            st.inputs = null;
            st._explicitEmptyInputKeys = [];
          }
          st._inputsOwnerAgent = nextAgents[0];
        }
        const singleSelectedAg = nextAgents.length === 1 ? agentMap.get(nextAgents[0]) || null : null;
        const isSingleScript = isScriptAgent(singleSelectedAg);
        const instrEl = root.querySelector(`[data-sch-step-instr="${idx}"]`);
        if (instrEl) {
          instrEl.classList?.toggle?.("hidden", isSingleScript);
          instrEl.closest?.("label")?.classList?.toggle?.("hidden", isSingleScript);
        }
        const badgeEl = root.querySelector(`[data-sch-step-badge="${idx}"]`);
        if (badgeEl) badgeEl.classList?.toggle?.("pill-primary", nextAgents.length > 1);
        const hintEl = root.querySelector(`[data-sch-step-parallel-hint="${idx}"]`);
        if (hintEl) {
          hintEl.textContent = `自动并行 ×${nextAgents.length}`;
          hintEl.classList?.toggle?.("hidden", nextAgents.length <= 1);
        }
        const modelSlot = root.querySelector(`[data-sch-step-model-slot="${idx}"]`);
        if (modelSlot) {
          modelSlot.innerHTML = renderStepModelThinkingHtml(idx, draft.steps[idx], agentMap);
          bindOneStepModelEvents(idx);
        }
        const inputsSlot = root.querySelector(`[data-sch-step-inputs-slot="${idx}"]`);
        if (inputsSlot) {
          inputsSlot.innerHTML = renderStepScriptInputsHtml(idx, draft.steps[idx], agentMap);
          bindOneStepInputsEvents(idx);
        }
        syncCoordinatorEligibilityInDraft({ notify: true });
        rerenderCoordinatorSection();
        syncCoordinatorUiVisibility();
        syncGoalAndSummarizeForScript();
        syncAdvSummary();
      });
    });
  };

  const bindWhoSlotEvents = () => {
    const whoSlot = root.querySelector("[data-sch-who-slot]");
    if (!whoSlot) return;
    bindOpenAdvButtons(whoSlot);
    if ((draft.steps || []).length <= 1) {
      bindStepAgentChecks(whoSlot);
      bindOneStepInputsEvents(0);
    }
  };

  const rerenderWhoSection = () => {
    const whoSlot = root.querySelector("[data-sch-who-slot]");
    if (!whoSlot) return;
    whoSlot.innerHTML = renderHubWhoSection(draft, effectiveAgents, devices, playbooks);
    bindWhoSlotEvents();
  };

  const rerenderStepsEditor = () => {
    syncCoordinatorEligibilityInDraft({ notify: true });
    // 末步且无收尾人时门禁开关已隐藏，清掉残留勾选避免后续增步时意外复活
    if (!String(draft.summarizeBy || "").trim() && Array.isArray(draft.steps) && draft.steps.length) {
      draft.steps[draft.steps.length - 1].gate = false;
    }
    const hasSplitWho = Boolean(root.querySelector("[data-sch-who-slot]"));
    if (hasSplitWho) {
      rerenderWhoSection();
    }
    const slot = root.querySelector("[data-sch-steps-slot]");
    if (slot) {
      slot.innerHTML = hasSplitWho
        ? renderHubStepExtrasOrFullEditor(draft, effectiveAgents, devices, playbooks)
        : renderHubStepsEditor(draft, effectiveAgents, devices, playbooks);
      bindStepsEvents({ bindWhoInSteps: !hasSplitWho || draft.steps.length > 1 });
    }
    rerenderCoordinatorSection();
    syncCoordinatorUiVisibility();
    syncGoalAndSummarizeForScript();
    syncAdvSummary();
  };

  const bindStepsEvents = ({ bindWhoInSteps = true } = {}) => {
    const hasSplitWho = Boolean(root.querySelector("[data-sch-who-slot]"));
    const stepScope = root.querySelector("[data-sch-steps-slot]") || root;

    root.querySelector("[data-sch-import-playbook]")?.addEventListener("change", (e) => {
      const pbId = String(e.target?.value || "").trim();
      const pb = pbId ? playbooks.find((p) => p.id === pbId) : null;
      if (!pb || !Array.isArray(pb.steps) || !pb.steps.length) return;
      const suggested = pickSuggestedStepAgents(pb);
      draft.steps = pb.steps.slice(0, MAX_HUB_SCHEDULE_STEPS).map((st) =>
        normalizeDraftStep({
          name: st.name || "",
          agents: Array.isArray(suggested[st.key]) && suggested[st.key].length ? suggested[st.key] : (st.default_agents || []),
          instruction: st.instruction || "",
          gate: Boolean(st.gate),
          model: st.model || "",
          thinking_level: st.thinking_level || "",
        })
      );
      if (draft.steps.length > 1) {
        draft.advOpen = true;
        if (draft.advSections) draft.advSections.steps = true;
        openDetailsEl(root.querySelector("[data-sch-adv-root]"));
        openDetailsEl(root.querySelector('[data-sch-adv-section="steps"]'));
      }
      rerenderStepsEditor();
    });

    root.querySelector("[data-sch-add-step]")?.addEventListener("click", () => {
      syncStepsFromDom();
      if (draft.steps.length >= MAX_HUB_SCHEDULE_STEPS) return;
      draft.steps.push(makeEmptyStep());
      if (draft.steps.length > 1) {
        draft.advOpen = true;
        if (draft.advSections) draft.advSections.steps = true;
        openDetailsEl(root.querySelector("[data-sch-adv-root]"));
        openDetailsEl(root.querySelector('[data-sch-adv-section="steps"]'));
      }
      rerenderStepsEditor();
    });

    root.querySelectorAll("[data-sch-step-remove]").forEach((btn) => {
      btn.addEventListener("click", () => {
        syncStepsFromDom();
        if (draft.steps.length <= 1) return;
        const idx = Number(btn.getAttribute("data-sch-step-remove"));
        if (Number.isInteger(idx) && idx >= 0 && idx < draft.steps.length) {
          draft.steps.splice(idx, 1);
          rerenderStepsEditor();
        }
      });
    });

    root.querySelectorAll("[data-sch-step-name]").forEach((inp) => {
      inp.addEventListener("input", (e) => {
        const idx = Number(inp.getAttribute("data-sch-step-name"));
        if (draft.steps[idx]) draft.steps[idx].name = e.target.value;
        syncAdvSummary();
      });
    });

    root.querySelectorAll("[data-sch-step-instr]").forEach((inp) => {
      inp.addEventListener("input", (e) => {
        const idx = Number(inp.getAttribute("data-sch-step-instr"));
        if (draft.steps[idx]) draft.steps[idx].instruction = e.target.value;
        syncAdvSummary();
      });
    });

    root.querySelectorAll("[data-sch-step-gate]").forEach((chk) => {
      chk.addEventListener("change", () => {
        const idx = Number(chk.getAttribute("data-sch-step-gate"));
        if (draft.steps[idx]) draft.steps[idx].gate = Boolean(chk.checked);
        syncAdvSummary();
      });
    });

    root.querySelectorAll("[data-sch-step-schema]").forEach((el) => {
      el.addEventListener("input", (e) => {
        const idx = Number(el.getAttribute("data-sch-step-schema"));
        if (draft.steps[idx]) draft.steps[idx].receiptSchemaText = e.target.value;
        syncAdvSummary();
      });
    });

    root.querySelectorAll("[data-sch-step-gate-rule]").forEach((el) => {
      el.addEventListener("input", (e) => {
        const idx = Number(el.getAttribute("data-sch-step-gate-rule"));
        if (draft.steps[idx]) draft.steps[idx].gateRuleText = e.target.value;
        syncAdvSummary();
      });
    });

    if (bindWhoInSteps) {
      bindStepAgentChecks(stepScope);
    }

    draft.steps.forEach((_, idx) => {
      bindOneStepModelEvents(idx);
      if (bindWhoInSteps || !(hasSplitWho && idx === 0 && draft.steps.length <= 1)) {
        bindOneStepInputsEvents(idx);
      }
    });
  };

  const syncRunAfterToggle = () => {
    const runChk = root.querySelector("[data-sch-run-after]");
    if (!runChk) return;
    const disableRun = Boolean(draft.check?.enabled || draft.triggerMode === "event");
    if (disableRun) {
      draft.runAfterSave = false;
      runChk.checked = false;
      runChk.disabled = true;
    } else {
      runChk.disabled = false;
    }
  };

  const rerenderCheckSection = () => {
    const slot = root.querySelector("[data-sch-check-slot]");
    if (!slot) return;
    slot.innerHTML = renderHubCheckSection(draft);
    bindCheckEvents();
    syncRunAfterToggle();
  };

  let lastCustomRefsSig = "";
  const bindCustomParamInputs = () => {
    root.querySelectorAll("[data-sch-check-param]").forEach((el) => {
      const key = el.getAttribute("data-sch-check-param");
      el.addEventListener("input", (e) => {
        if (!draft.check) draft.check = { enabled: true, mode: "custom", customParams: {} };
        if (!draft.check.customParams || typeof draft.check.customParams !== "object") draft.check.customParams = {};
        draft.check.customParams[key] = e.target.value;
      });
    });
  };

  const syncCustomParamsSlot = () => {
    const c = draft.check;
    if (!c || c.mode !== "custom") return;
    const refs = extractCheckParamRefs([c.url, c.headersText, c.method === "POST" ? c.bodyText : ""]);
    const sig = refs.map((r) => `${r.key}:${r.isSecret ? 1 : 0}`).join(",");
    if (sig === lastCustomRefsSig) return;
    lastCustomRefsSig = sig;
    const slot = root.querySelector("[data-sch-check-params-slot]");
    if (!slot) return;
    slot.innerHTML = renderCustomCheckParamsHtml(c);
    bindCustomParamInputs();
  };

  const bindCheckEvents = () => {
    const c = draft.check;
    lastCustomRefsSig = c && c.mode === "custom"
      ? extractCheckParamRefs([c.url, c.headersText, c.method === "POST" ? c.bodyText : ""]).map((r) => `${r.key}:${r.isSecret ? 1 : 0}`).join(",")
      : "";
    root.querySelector("[data-sch-check-enabled]")?.addEventListener("change", (e) => {
      if (!draft.check) draft.check = { enabled: false, mode: "github_issues", customParams: {} };
      draft.check.enabled = Boolean(e.target.checked);
      rerenderCheckSection();
      rerenderCoordinatorSection();
      syncAdvSummary();
    });
    root.querySelectorAll("[data-sch-check-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (!draft.check) draft.check = { enabled: true, mode: "github_issues", customParams: {} };
        draft.check.mode = btn.getAttribute("data-sch-check-mode") === "custom" ? "custom" : "github_issues";
        rerenderCheckSection();
      });
    });
    root.querySelectorAll("[data-sch-check-field]").forEach((el) => {
      const field = el.getAttribute("data-sch-check-field");
      const evName = el.tagName === "SELECT" ? "change" : "input";
      el.addEventListener(evName, (e) => {
        if (!draft.check) draft.check = { enabled: true, mode: "github_issues", customParams: {} };
        draft.check[field] = e.target.value;
        if (field === "method") {
          rerenderCheckSection();
        } else if (field === "url" || field === "headersText" || field === "bodyText") {
          syncCustomParamsSlot();
        }
      });
    });
    bindCustomParamInputs();
  };

  const rerenderNotifyRuleSection = ({ openRuleEditor = false } = {}) => {
    const quickSlot = root.querySelector("[data-sch-notify-quick-slot]");
    const detailSlot = root.querySelector("[data-sch-notify-details-slot]");
    if (quickSlot || detailSlot) {
      if (quickSlot) {
        quickSlot.innerHTML = renderHubNotifyQuickSection(draft);
        bindNotifyRuleEvents(quickSlot);
        bindOpenAdvButtons(quickSlot);
      }
      if (detailSlot) {
        detailSlot.innerHTML = renderHubNotifyRuleDetails(draft);
        bindNotifyRuleEvents(detailSlot);
      }
      syncAdvSummary();
      if (openRuleEditor) {
        openAdvSectionAndFocus("notify", '[data-sch-notify-field="source"]');
      }
      return;
    }
    const slot = root.querySelector("[data-sch-notify-slot]");
    if (!slot) return;
    slot.innerHTML = renderHubNotifyRuleSection(draft);
    bindNotifyRuleEvents(slot);
    syncAdvSummary();
  };

  const ensureNotifyRule = () => {
    if (!draft.notifyRule || typeof draft.notifyRule !== "object") {
      draft.notifyRule = makeDefaultNotifyRule({ enabled: draft.notifyMode === "rule" });
    }
    return draft.notifyRule;
  };

  const bindNotifyRuleEvents = (scope = root) => {
    scope?.querySelectorAll?.("[data-sch-notify-mode]")?.forEach?.((btn) => {
      btn.addEventListener("click", () => {
        const mode = String(btn.getAttribute("data-sch-notify-mode") || "errors_only");
        const nr = ensureNotifyRule();
        const prevMode = resolveEffectiveNotifyMode(draft);
        draft.notifyMode = mode === "always" || mode === "receipt" || mode === "rule" ? mode : "errors_only";
        nr.enabled = draft.notifyMode === "rule";
        rerenderNotifyRuleSection({ openRuleEditor: draft.notifyMode === "rule" && prevMode !== "rule" });
      });
    });
    scope?.querySelector?.("[data-sch-notify-enabled]")?.addEventListener("change", (e) => {
      const nr = ensureNotifyRule();
      const on = Boolean(e.target.checked);
      nr.enabled = on;
      draft.notifyMode = on ? "rule" : "errors_only";
      rerenderNotifyRuleSection({ openRuleEditor: on });
    });
    scope?.querySelectorAll?.("[data-sch-notify-field]")?.forEach?.((el) => {
      const field = el.getAttribute("data-sch-notify-field");
      const evName = el.tagName === "SELECT" ? "change" : "input";
      el.addEventListener(evName, (e) => {
        const nr = ensureNotifyRule();
        nr[field] = e.target.value;
        if (field === "valueText") nr.valueTouched = true;
        if (field === "source" && e.target.value === "text") nr.field = "";
        if (field === "op") {
          if (e.target.value === "always") nr.field = "";
          if (e.target.value !== nr.initialOp) nr.valueTouched = true;
        }
        if (field === "source" || field === "op") {
          rerenderNotifyRuleSection();
        } else {
          const quickSlot = root.querySelector("[data-sch-notify-quick-slot]");
          if (quickSlot) {
            quickSlot.innerHTML = renderHubNotifyQuickSection(draft);
            bindNotifyRuleEvents(quickSlot);
            bindOpenAdvButtons(quickSlot);
          }
          syncAdvSummary();
        }
      });
    });
    scope?.querySelectorAll?.("[data-sch-notify-bark]")?.forEach?.((el) => {
      const barkKey = el.getAttribute("data-sch-notify-bark");
      const evName = el.tagName === "SELECT" || el.type === "checkbox" ? "change" : "input";
      el.addEventListener(evName, (e) => {
        const nr = ensureNotifyRule();
        if (!nr.bark || typeof nr.bark !== "object") {
          nr.bark = { level: "", sound: "", call: false, group: "", volume: "" };
        }
        if (barkKey === "call") nr.bark.call = Boolean(e.target.checked);
        else nr.bark[barkKey] = e.target.value;
        syncAdvSummary();
      });
      if (barkKey === "volume") {
        el.addEventListener("invalid", () => {
          revealHubFormValidationError(root, draft, "notify_rule.bark.volume 必须是 0 到 10 之间的整数");
        });
      }
    });
  };

  const hasSplitWhoInit = Boolean(root.querySelector("[data-sch-who-slot]"));
  bindTimeEvents();
  bindWhoSlotEvents();
  bindStepsEvents({ bindWhoInSteps: !hasSplitWhoInit || (draft.steps || []).length > 1 });
  bindCoordinatorEvents();
  syncCoordinatorUiVisibility();
  syncGoalAndSummarizeForScript();
  bindCheckEvents();
  if (root.querySelector("[data-sch-notify-quick-slot]") || root.querySelector("[data-sch-notify-details-slot]")) {
    bindNotifyRuleEvents(root.querySelector("[data-sch-notify-quick-slot]"));
    bindNotifyRuleEvents(root.querySelector("[data-sch-notify-details-slot]"));
  } else {
    bindNotifyRuleEvents(root);
  }
  bindSummarizeModelEvents();
  bindOpenAdvButtons(root);
  syncRunAfterToggle();
  syncAdvSummary();

  const advRootEl = root.querySelector("[data-sch-adv-root]");
  advRootEl?.addEventListener?.("toggle", () => {
    draft.advOpen = Boolean(advRootEl.open);
  });
  root.querySelectorAll("[data-sch-adv-section]")?.forEach?.((secEl) => {
    secEl.addEventListener?.("toggle", () => {
      const secKey = secEl.getAttribute("data-sch-adv-section");
      if (!secKey) return;
      if (!draft.advSections || typeof draft.advSections !== "object") draft.advSections = {};
      draft.advSections[secKey] = Boolean(secEl.open);
    });
  });

  root.querySelector("[data-sch-summarize-by]")?.addEventListener("change", (e) => {
    const prevSum = String(draft.summarizeBy || "").trim();
    draft.summarizeBy = e.target.value;
    if (!draft.summarizeBy || draft.summarizeBy !== prevSum) {
      draft.summarizeModel = "";
      draft.summarizeThinkingLevel = "";
    }
    root.querySelector("[data-sch-summarize-prompt-wrap]")?.classList?.toggle?.("hidden", !draft.summarizeBy);
    root.querySelector("[data-sch-summarize-adv]")?.classList?.toggle?.("hidden", !draft.summarizeBy);
    const sumSlot = root.querySelector("[data-sch-summarize-model-slot]");
    if (sumSlot) {
      sumSlot.classList?.toggle?.("hidden", !draft.summarizeBy);
      sumSlot.innerHTML = renderSummarizeModelSlotHtml(draft, agentMap);
      bindSummarizeModelEvents();
    }
    // 切换收尾人会改变最后一步是否存在后续步骤，同步刷新步骤门禁勾选框显示
    syncStepsFromDom();
    rerenderStepsEditor();
    syncAdvSummary();
  });
  root.querySelector("[data-sch-summarize-prompt]")?.addEventListener("input", (e) => {
    draft.summarizePrompt = e.target.value;
  });
  root.querySelector("[data-sch-summarize-schema]")?.addEventListener("input", (e) => {
    draft.summarizeReceiptSchemaText = e.target.value;
    syncAdvSummary();
  });
  root.querySelector("[data-sch-name-input]")?.addEventListener("input", (e) => {
    draft.name = e.target.value;
  });
  root.querySelector("[data-sch-goal-input]")?.addEventListener("input", (e) => {
    draft.inputText = e.target.value;
  });
  root.querySelectorAll("[data-sch-adv]").forEach((el) => {
    const field = el.getAttribute("data-sch-adv");
    el.addEventListener(el.tagName === "SELECT" ? "change" : "input", (e) => {
      draft[field] = e.target.value;
      if (field === "timezone") updatePreviewOnly();
      syncAdvSummary();
    });
    if (field === "timeoutSec") {
      el.addEventListener("invalid", () => {
        revealHubFormValidationError(root, draft, "超时时间必须是 10 到 3600 之间的整数秒");
      });
    }
  });
  root.querySelector("[data-sch-run-after]")?.addEventListener("change", (e) => {
    draft.runAfterSave = Boolean(e.target.checked);
  });

  // 在原生校验或上层 submit 处理器之前展开有误的事件高级设置，防止折叠区内验证错误被吞掉
  const hubForm =
    root.querySelector("#sch-drawer-hub-form") ||
    root.querySelector("#sch-modal-hub-form");
  hubForm?.addEventListener?.("submit", () => {
    revealEventTriggerValidationError(root, draft);
  });
  const submitBtn =
    root.querySelector("[data-sch-submit-btn]") ||
    hubForm?.querySelector?.('[type="submit"]');
  submitBtn?.addEventListener?.("click", () => {
    revealEventTriggerValidationError(root, draft);
  });
}

export function buildHubSchedulePayload(draft, { isCreate = false } = {}) {
  const agentsMap = new Map((store.state?.agents || []).map((a) => [a.id, a]));
  const rawStepsForGoal = Array.isArray(draft.steps) ? draft.steps : [];
  const allStepsPureScript = areAllStepsPureScript({ steps: rawStepsForGoal }, agentsMap);
  const rawInputText = String(draft.inputText || "").trim();
  if (!rawInputText && !allStepsPureScript) {
    throw new Error("请填写具体要执行的任务目标");
  }
  const isEvent = draft.triggerMode === "event";
  const inputText =
    rawInputText ||
    String(draft.name || "").trim() ||
    (isEvent ? "事件触发快捷命令" : "定时快捷命令");
  let cronCfg = null;
  let eventTriggerCfg = null;
  let customEventId = "";

  if (isEvent) {
    if (isCreate) {
      customEventId = String(draft.eventId || "").trim();
      if (customEventId && !/^[A-Za-z0-9._-]+$/.test(customEventId)) {
        throw new Error("事件触发器代号仅允许字母、数字、点、下划线和连字符");
      }
      if (
        customEventId &&
        (store.state?.schedules || []).some((s) => s && s.driver === "hub" && String(s.id || "") === customEventId)
      ) {
        throw new Error(`已存在同代号的中台任务「${customEventId}」，请更换触发器英文代号或直接编辑原任务`);
      }
    }
    const evErr = eventTriggerError(draft.eventTrigger);
    if (evErr) throw new Error(evErr.message);
    const t = readEventTrigger(draft.eventTrigger);
    eventTriggerCfg = {
      type: "event",
      debounce_sec: Number(t.debounceRaw ?? 0),
      debounce_mode: t.debounceMode,
      dedup_window_sec: Number(t.dedupRaw ?? 0),
      max_wait_sec: t.maxWaitRaw === undefined || t.maxWaitRaw === null ? 3600 : Number(t.maxWaitRaw),
      allowed_actions: t.allowCancel ? ["fire", "cancel"] : ["fire"],
    };
  } else {
    cronCfg = humanToCron(draft.human);
    if (!cronCfg.cron_expr && !cronCfg.every && !cronCfg.interval_min) {
      throw new Error("请填写有效的执行周期或 Cron 表达式");
    }
  }

  const rawSteps = Array.isArray(draft.steps) ? draft.steps : [];
  if (!rawSteps.length) throw new Error("请至少保留 1 个执行步骤");
  if (rawSteps.length > MAX_HUB_SCHEDULE_STEPS) throw new Error(`最多支持 ${MAX_HUB_SCHEDULE_STEPS} 个执行步骤`);

  const resolveAllowedStepThinking = (agentId, stepModel, rawThinking) => {
    const lv = String(rawThinking || "").trim();
    if (!lv) return "";
    const ag = agentsMap.get(agentId) || null;
    if (!ag) return lv;
    const activeModel = String(stepModel || "").trim() || effectiveAgentModel(ag);
    const tState = resolveThinkingControlState(ag, activeModel);
    if (tState.visible && tState.supported) return lv;
    // 内嵌思考档位模型（如 agy 的 *-medium）必须剥离，防止下发冲突参数
    if (tState.embedded) return "";
    // Agent 未上报模型目录且未显式声明该模型不支持思考时，保留已有值避免仅改名误清空 API 配置
    const hasCatalog = Array.isArray(ag.model_catalog) && ag.model_catalog.length > 0;
    const explicitPerModel = Boolean(activeModel && Array.isArray(ag.metadata?.model_thinking?.[activeModel]));
    if (!hasCatalog && !explicitPerModel) return lv;
    return "";
  };

  const coordEnabled = Boolean(draft.coordinator?.enabled);
  const sumBy = coordEnabled ? "" : String(draft.summarizeBy || "").trim();
  const cleanSteps = rawSteps.map((st, idx) => {
    const stepAgents = [...new Set((st?.agents || []).map((x) => String(x || "").trim()).filter(Boolean))];
    if (!stepAgents.length) throw new Error(`第 ${idx + 1} 步请至少选择 1 位执行 Agent`);
    const stepName = String(st?.name || "").trim();
    const stepInstr = String(st?.instruction || "").trim();
    const hasNextStep = idx < rawSteps.length - 1 || Boolean(sumBy);
    const isSingle = stepAgents.length === 1;
    // 并行步若原本通过 MCP/API 显式配置了同步模型或思考等级，编辑保存时原样保留，绝不静默清空
    const stepModel = String(st?.model || "").trim();
    const stepThinking = isSingle
      ? resolveAllowedStepThinking(stepAgents[0], stepModel, st?.thinking_level)
      : String(st?.thinking_level || "").trim();
    const stepWorkspace = String(st?.workspace || "").trim();
    const stepReceiptSchema = parseOptionalJsonObject(st?.receiptSchemaText, `第 ${idx + 1} 步 receipt_schema`);
    const stepGateRule = parseOptionalJsonObject(st?.gateRuleText, `第 ${idx + 1} 步 gate_rule`);
    let stepInputs = null;
    if (isSingle && st?.inputs && typeof st.inputs === "object" && !Array.isArray(st.inputs)) {
      const cleanedInputs = {};
      const singleAg = agentsMap.get(stepAgents[0]) || null;
      const schema = singleAg?.args_schema && typeof singleAg.args_schema === "object" ? singleAg.args_schema : {};
      for (const [pName, pVal] of Object.entries(st.inputs)) {
        if (pName === "__proto__" || pName === "prototype" || pName === "constructor" || pVal === undefined) continue;
        if (pVal && typeof pVal === "object" && !Array.isArray(pVal) && Object.prototype.hasOwnProperty.call(pVal, "$from")) {
          const refStr = String(pVal.$from ?? "").trim();
          if (!refStr) throw new Error(`第 ${idx + 1} 步参数「${pName}」$from 引用路径不能为空`);
          cleanedInputs[pName] = { $from: refStr };
          continue;
        }
        const spec = schema[pName];
        if (spec && (spec.type === "integer" || spec.type === "number") && typeof pVal === "string") {
          const trimmed = pVal.trim();
          if (trimmed === "") continue;
          const n = Number(trimmed);
          if (!Number.isFinite(n) || (spec.type === "integer" && !Number.isInteger(n))) {
            throw new Error(`第 ${idx + 1} 步参数「${pName}」必须是${spec.type === "integer" ? "整数" : "数字"}`);
          }
          cleanedInputs[pName] = n;
          continue;
        }
        if (typeof pVal === "string" && pVal === "") {
          if (Array.isArray(st._explicitEmptyInputKeys) && st._explicitEmptyInputKeys.includes(pName)) {
            cleanedInputs[pName] = "";
          }
          continue;
        }
        if (typeof pVal === "string" || typeof pVal === "number" || typeof pVal === "boolean") {
          cleanedInputs[pName] = pVal;
        }
      }
      if (Object.keys(cleanedInputs).length > 0) stepInputs = cleanedInputs;
    }
    return {
      ...(stepName ? { name: stepName } : {}),
      agents: stepAgents,
      ...(stepInstr ? { instruction: stepInstr } : {}),
      ...(stepModel ? { model: stepModel } : {}),
      ...(stepThinking ? { thinking_level: stepThinking } : {}),
      ...(stepWorkspace ? { workspace: stepWorkspace } : {}),
      ...(stepInputs ? { inputs: stepInputs } : {}),
      ...(stepReceiptSchema ? { receipt_schema: stepReceiptSchema } : {}),
      ...(stepGateRule ? { gate_rule: stepGateRule } : {}),
      ...(st?.gate === true && hasNextStep ? { gate: true } : {}),
    };
  });

  if (coordEnabled && (cleanSteps.length !== 1 || cleanSteps[0].agents.length !== 1)) {
    throw new Error("启用负责人异步协作时，仅支持 1 个步骤且仅选择 1 位负责人 Agent");
  }

  const name = String(draft.name || "").trim() || inputText.replace(/\s+/g, " ").slice(0, 22) || (isEvent ? "事件触发任务" : "定时任务");
  const sumPrompt = String(draft.summarizePrompt || "").trim();
  const sumModel = sumBy ? String(draft.summarizeModel || "").trim() : "";
  const sumThinking = sumBy ? resolveAllowedStepThinking(sumBy, sumModel, draft.summarizeThinkingLevel) : "";
  const sumSchema = sumBy ? parseOptionalJsonObject(draft.summarizeReceiptSchemaText, "收尾步骤 summarize_receipt_schema") : null;
  // 先剥离原前置检查占用的 params 键，保留 MCP/用户自定义的非 check 参数；再按当前模式回填
  const baseParams =
    draft._preservedTemplateFields?.params && typeof draft._preservedTemplateFields.params === "object"
      ? { ...draft._preservedTemplateFields.params }
      : {};
  for (const staleKey of Array.isArray(draft.check?._initialCheckParamKeys) ? draft.check._initialCheckParamKeys : []) {
    delete baseParams[staleKey];
  }
  if (cleanSteps.length > 1 || sumBy) {
    delete baseParams.receipt_schema;
  }
  const preservedCopy =
    draft._preservedTemplateFields && typeof draft._preservedTemplateFields === "object"
      ? { ...draft._preservedTemplateFields }
      : {};
  delete preservedCopy.model;
  delete preservedCopy.thinking_level;
  const taskTemplate = {
    ...preservedCopy,
    steps: cleanSteps,
    ...(isEvent ? { trigger: eventTriggerCfg } : {}),
    ...(sumBy ? { summarize_by: sumBy } : {}),
    ...(sumBy && sumPrompt ? { summarize_prompt: sumPrompt } : {}),
    ...(sumBy && sumModel ? { summarize_model: sumModel } : {}),
    ...(sumBy && sumThinking ? { summarize_thinking_level: sumThinking } : {}),
    ...(sumBy && sumSchema ? { summarize_receipt_schema: sumSchema } : {}),
    title: `${isEvent ? "[事件]" : "[定时]"} ${name}`,
    input_text: inputText,
  };
  const notifyMode =
    draft.notifyMode === "always" || draft.notifyMode === "receipt" || draft.notifyMode === "rule" || draft.notifyMode === "errors_only"
      ? (draft.notifyMode === "errors_only" && draft.notifyRule?.enabled ? "rule" : draft.notifyMode)
      : draft.notifyRule?.enabled
        ? "rule"
        : "errors_only";
  taskTemplate.notify_mode = notifyMode;
  if (notifyMode === "rule") {
    const nr = draft.notifyRule || makeDefaultNotifyRule({ enabled: true });
    const op = String(nr.op || "eq").trim().toLowerCase();
    const source = nr.source === "text" ? "text" : "data";
    const field = source === "data" && op !== "always" ? String(nr.field || "").trim() : "";
    const titleField = String(nr.titleField || nr.title_field || "").trim();
    const msgField = String(nr.messageField || nr.message_field || "").trim();
    const title = String(nr.title || "").trim();
    const rawBark = nr.bark && typeof nr.bark === "object" && !Array.isArray(nr.bark) ? nr.bark : {};
    const barkOut = {};
    const bLevel = String(rawBark.level || "").trim();
    if (bLevel) barkOut.level = bLevel;
    const bSound = String(rawBark.sound || "").trim();
    if (bSound) barkOut.sound = bSound;
    if (rawBark.call === true || rawBark.call === "1" || rawBark.call === 1) barkOut.call = true;
    const bGroup = String(rawBark.group || "").trim();
    if (bGroup) barkOut.group = bGroup;
    const bVolRaw = rawBark.volume;
    if (bVolRaw !== undefined && bVolRaw !== null && String(bVolRaw).trim() !== "") {
      const vol = Number(bVolRaw);
      if (!Number.isFinite(vol) || !Number.isInteger(vol) || vol < 0 || vol > 10) {
        throw new Error("notify_rule.bark.volume 必须是 0 到 10 之间的整数");
      }
      barkOut.volume = vol;
    }
    const builtRule = {
      source,
      ...(field ? { field } : {}),
      op,
      mode: nr.mode === "all" ? "all" : "any",
      ...(titleField ? { title_field: titleField } : {}),
      ...(title ? { title } : {}),
      ...(msgField ? { message_field: msgField } : {}),
      ...(Object.keys(barkOut).length > 0 ? { bark: barkOut } : {}),
    };
    if (!NOTIFY_UNARY_OPS.has(op)) {
      builtRule.value =
        !nr.valueTouched && nr.hasInitialValue && op === nr.initialOp
          ? nr.valueRaw
          : parseNotifyRuleValue(nr.valueText, op);
    }
    taskTemplate.notify_rule = builtRule;
  } else {
    delete taskTemplate.notify_rule;
  }
  if (coordEnabled) {
    const leaderId = cleanSteps[0].agents[0];
    const { maxRounds, maxSubtasks, allowedAgents } = parseCoordinatorGuardrails({
      rawRounds: draft.coordinator.maxRounds,
      rawSubtasks: draft.coordinator.maxSubtasks,
      allowedAgents: draft.coordinator.allowedAgents,
      leaderId,
    });
    if ((draft.check?.enabled || isEvent) && !allowedAgents.length) {
      throw new Error(
        isEvent
          ? "同时开启「事件推送触发」与「负责人自主拆解协作」时，请至少勾选 1 位允许总管调用的白名单 Agent"
          : "同时开启「执行前检查数据源」与「负责人自主拆解协作」时，请至少勾选 1 位允许总管调用的 Agent"
      );
    }
    const preservedDeadlineSec =
      Number.isInteger(Number(draft.coordinator.deadlineSec)) && Number(draft.coordinator.deadlineSec) >= 60
        ? Number(draft.coordinator.deadlineSec)
        : null;
    taskTemplate.coordinator = {
      enabled: true,
      max_rounds: maxRounds,
      max_subtasks: maxSubtasks,
      ...(allowedAgents.length ? { allowed_agents: allowedAgents } : {}),
      ...(preservedDeadlineSec ? { deadline_sec: preservedDeadlineSec } : {}),
    };
  } else {
    delete taskTemplate.coordinator;
  }

  if (!isEvent && draft.check?.enabled) {
    const c = draft.check;
    if (c.mode !== "custom") {
      const repo = String(c.ghRepo || "").trim();
      const [repoOwner, repoName] = repo.split("/");
      if (
        !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo) ||
        repoOwner === "." ||
        repoOwner === ".." ||
        repoName === "." ||
        repoName === ".."
      ) {
        throw new Error("请填写有效的 GitHub 仓库名，格式为 owner/repo（例如 backtomyfuture/a2a-hub）");
      }
      const label = String(c.ghLabel || "").trim();
      const token = String(c.ghToken || "").trim();
      const queryParts = ["repo:{params.repo}", "is:issue", "is:open"];
      if (label) queryParts.push("label:%22{params.label}%22");
      const headers = { Accept: "application/vnd.github+json" };
      if (token) headers.Authorization = "Bearer {secret:params.github_token}";
      taskTemplate.check = {
        type: "http",
        preset: "github_issues",
        method: "GET",
        url: `https://api.github.com/search/issues?q=${queryParts.join("+")}&sort=created&order=desc&per_page=30`,
        headers,
        pick: "$.items",
        dedup_key: "$.id",
        inject_fields: ["number", "title", "html_url", "body"],
      };
      baseParams.repo = repo;
      if (label) baseParams.label = label;
      else delete baseParams.label;
      if (token) baseParams.github_token = token;
      else delete baseParams.github_token;
    } else {
      const url = String(c.url || "").trim();
      if (!url || !url.startsWith("https://")) {
        throw new Error("自定义前置检查请填写以 https:// 开头的公网接口地址");
      }
      const method = String(c.method || "GET").trim().toUpperCase() === "POST" ? "POST" : "GET";
      let headers;
      const rawHeaders = String(c.headersText || "").trim();
      if (rawHeaders) {
        try {
          headers = JSON.parse(rawHeaders);
        } catch {
          throw new Error("前置检查 Headers 必须是合法的 JSON 对象");
        }
        if (!headers || typeof headers !== "object" || Array.isArray(headers)) {
          throw new Error("前置检查 Headers 必须是 JSON 键值对象");
        }
      }
      let body;
      const rawBody = String(c.bodyText || "").trim();
      if (method === "POST" && rawBody) {
        try {
          body = JSON.parse(rawBody);
        } catch {
          throw new Error("前置检查 POST Body 必须是合法的 JSON 对象或数组");
        }
        if (!body || typeof body !== "object") {
          throw new Error("前置检查 POST Body 必须是 JSON 对象或数组");
        }
      }
      const customRefs = extractCheckParamRefs([url, rawHeaders, method === "POST" ? rawBody : ""]);
      const customVals = c.customParams && typeof c.customParams === "object" ? c.customParams : {};
      for (const ref of customRefs) {
        const val = String(customVals[ref.key] ?? "").trim();
        if (!val) {
          throw new Error(`前置检查引用了参数 ${ref.key}，请在下方参数与密钥区填写对应值`);
        }
        baseParams[ref.key] = val;
      }
      const pick = String(c.pick || "$").trim() || "$";
      const dedupKey = String(c.dedupKey || "").trim();
      const injectFields = String(c.injectFieldsText || "")
        .split(/[,，\n]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      taskTemplate.check = {
        type: "http",
        method,
        url,
        ...(headers && Object.keys(headers).length ? { headers } : {}),
        ...(body !== undefined ? { body } : {}),
        pick,
        ...(dedupKey ? { dedup_key: dedupKey } : {}),
        ...(injectFields.length ? { inject_fields: injectFields } : {}),
      };
    }
  } else {
    delete taskTemplate.check;
  }
  if (Object.keys(baseParams).length) {
    taskTemplate.params = baseParams;
  } else {
    delete taskTemplate.params;
  }

  const timeoutRaw = String(draft.timeoutSec || "").trim();
  if (timeoutRaw !== "") {
    const t = Number(timeoutRaw);
    if (!Number.isInteger(t) || t < 10 || t > 3600) {
      throw new Error("超时时间必须是 10 到 3600 之间的整数秒");
    }
    taskTemplate.timeout_sec = t;
  }

  const tz = String(draft.timezone || resolveHubTimezone()).trim() || resolveHubTimezone();
  if (isEvent) {
    return {
      ...(customEventId ? { id: customEventId } : {}),
      name,
      driver: "hub",
      timezone: tz,
      summary: inputText.slice(0, 140),
      task_template: taskTemplate,
    };
  }

  const convertingFromEvent = !isCreate && draft._initialTriggerMode === "event";
  const init = !isCreate && draft._initialTiming ? draft._initialTiming : null;
  // 编辑既有 Hub 定时时，仅当用户实际修改了排期或时区控件才提交对应字段，防止改名/暂停机主高频定时被误拦；由事件转回 Cron 时必传周期。
  const timingModified =
    convertingFromEvent ||
    !init ||
    tz !== init.timezone ||
    String(cronCfg.cron_expr || "") !== init.cron_expr ||
    String(cronCfg.every || "") !== init.every ||
    Number(cronCfg.interval_min || 0) !== init.interval_min;

  return {
    name,
    driver: "hub",
    ...(convertingFromEvent ? { trigger: null } : {}),
    ...(timingModified
      ? {
          timezone: tz,
          cron_expr: cronCfg.cron_expr || "",
          ...(cronCfg.every ? { every: cronCfg.every } : {}),
          ...(cronCfg.interval_min ? { interval_min: cronCfg.interval_min } : {}),
        }
      : {}),
    summary: inputText.slice(0, 140),
    task_template: taskTemplate,
    ...(isCreate && draft.runAfterSave && !draft.check?.enabled ? { run: true } : {}),
  };
}
