// 中台定时表单与外部打卡片段共用辅助（被 schedule-drawer.js 与 schedule-modal.js 复用）。

import {
  cronToHumanState,
  humanToCron,
  previewNextRunText,
} from "../cron-human.js";
import { isEn, localizeHubSystemText, tr } from "../i18n.js";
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
  resolveThinkingControlState,
  SAVED_THINKING_CONFLICT_VALUE,
  showToast,
  sortAgentsForDisplay,
} from "../utils.js";
import { renderScriptInputsFields } from "./script-inputs.js";
import { renderAgentPills } from "./agent-picker.js";
import {
  renderWorkspaceFieldContent,
  resolveWorkspaceFieldPolicy,
  validateWorkspacePolicyValue,
} from "./workspace-picker.js";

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

function getFreqOptions() {
  return [
    { id: "daily", label: tr("每天", "Daily") },
    { id: "weekdays", label: tr("工作日", "Weekdays") },
    { id: "weekly", label: tr("每周", "Weekly") },
    { id: "monthly", label: tr("每月", "Monthly") },
    { id: "interval", label: tr("固定间隔", "Interval") },
    { id: "custom", label: tr("高级 Cron", "Cron") },
  ];
}

function getWeekdayButtons() {
  return [
    { val: 1, label: tr("一", "Mon") },
    { val: 2, label: tr("二", "Tue") },
    { val: 3, label: tr("三", "Wed") },
    { val: 4, label: tr("四", "Thu") },
    { val: 5, label: tr("五", "Fri") },
    { val: 6, label: tr("六", "Sat") },
    { val: 0, label: tr("日", "Sun") },
  ];
}

export const EDGE_EVERY_PRESETS = [
  { id: "15m", min: 15, get label() { return tr("每 15 分钟", "Every 15 minutes"); } },
  { id: "1h", min: 60, get label() { return tr("每小时", "Every hour"); } },
  { id: "1d", min: 1440, get label() { return tr("每天一次", "Once a day"); } },
  { id: "6d", min: 8640, get label() { return tr("每 6 天一次", "Every 6 days"); } },
  { id: "7d", min: 10080, get label() { return tr("每周一次", "Once a week"); } },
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

export function isMcpEdgeAgent(agent, templates = []) {
  if (!agent || agent.kind === "device-worker") return false;
  const tplList = Array.isArray(templates) ? templates : [];
  const tpl = tplList.find((t) => t && t.id === agent.platform);
  return Boolean(
    tpl?.connect_mode === "mcp" ||
      (Array.isArray(agent.oauth_grants) && agent.oauth_grants.length > 0)
  );
}

export function buildEdgeQuickSnippets({
  hubUrl,
  schId,
  schName,
  every,
  agent = null,
  templates = null,
  cronExpr = "",
  timezone = "",
  isExisting = false,
  cadenceConfigured = true,
} = {}) {
  const base = String(hubUrl || globalThis.location?.origin || "http://127.0.0.1:8787").replace(/\/+$/, "");
  const safeId = /^[A-Za-z0-9._-]+$/.test(String(schId || "").trim())
    ? String(schId).trim()
    : slugifyScheduleId(schId || schName, "my-job");
  const safeName = String(schName || safeId).trim() || safeId;
  const cleanCron = String(cronExpr || "").trim();
  const cleanTz = String(timezone || "").trim();
  const hasExplicitEvery = String(every || "").trim() !== "";
  const safeEvery = hasExplicitEvery ? String(every).trim() : "1d";
  // 已登记条目或未配置频率的「仅记录打卡」条目严禁在示例里携带占位 every，避免打卡时意外覆盖排期或清除仅记录打卡语义。
  const omitCadence = Boolean(isExisting || cadenceConfigured === false);

  const cadenceArgs = omitCadence
    ? {}
    : cleanCron
      ? { name: safeName, cron_expr: cleanCron, ...(cleanTz ? { timezone: cleanTz } : {}) }
      : { name: safeName, every: safeEvery };
  const okJson = JSON.stringify({ ...cadenceArgs, summary: tr("简短结果", "Brief result") });
  const errJson = JSON.stringify({ ...cadenceArgs, error: tr("失败原因", "Failure reason") });

  const httpPrompt = isEn()
    ? `After each run of "${safeName}", POST once with curl to ${base}/api/v1/schedules/${safeId}/runs (with your existing Authorization header). On success send ${shellQuote(okJson)}; on failure send ${shellQuote(errJson)}. No need to wait for or handle the response.`
    : `每次执行完「${safeName}」后，顺手用 curl POST 一次 ${base}/api/v1/schedules/${safeId}/runs （带上你原有的 Authorization 头），成功传 ${shellQuote(okJson)}，失败传 ${shellQuote(errJson)}，不用等待或处理返回。`;

  const tplList = Array.isArray(templates) ? templates : store.templates || [];
  const isMcp = isMcpEdgeAgent(agent, tplList);
  const mcpAuthorized = Boolean(isMcp && Array.isArray(agent?.oauth_grants) && agent.oauth_grants.length > 0);

  let mcpPrompt = "";
  if (isMcp) {
    if (isExisting) {
      mcpPrompt = isEn()
        ? `After each run of "${safeName}", call a2a_schedule_checkin with schedule_id="${safeId}", outcome="completed"|"failed"|"noop", and a brief summary or error. Do not create a duplicate external scheduled job.`
        : `每次执行完「${safeName}」后，调用 MCP 工具 a2a_schedule_checkin 上报结果（schedule_id="${safeId}"，outcome="completed"|"failed"|"noop"，附简短 summary 或 error），不要重复创建外部定时任务。`;
    } else {
      const cadenceClauseEn = cadenceConfigured === false
        ? "enabled=false"
        : cleanCron
          ? `cron_expr="${cleanCron}"${cleanTz ? `, timezone="${cleanTz}"` : ""}`
          : `every="${safeEvery}"`;
      const cadenceClauseZh = cadenceConfigured === false
        ? "enabled=false（仅记录打卡）"
        : cleanCron
          ? `cron_expr="${cleanCron}"${cleanTz ? `、timezone="${cleanTz}"` : ""}`
          : `every="${safeEvery}"`;
      // Leader 调 a2a_create_schedule 默认走 Hub 语义，新建自身 Edge 定时必须显式指定 driver="edge" 防止覆盖同名 Hub；Worker 瘦身 Schema 自动锁死 Edge。
      const isLeaderAgent = agent?.role === "leader";
      const driverClauseEn = isLeaderAgent ? 'driver="edge", ' : "";
      const driverClauseZh = isLeaderAgent ? 'driver="edge"，' : "";
      mcpPrompt = isEn()
        ? `Register "${safeName}" on a2a-hub via a2a_create_schedule (or a2a_schedule_checkin on first run) using ${driverClauseEn}schedule_id="${safeId}", name="${safeName}", ${cadenceClauseEn}, and report outcome="completed"|"failed"|"noop" with a brief summary or error after each run. Do not create a duplicate external scheduled job.`
        : `请通过 MCP 工具 a2a_create_schedule（或首次执行后用 a2a_schedule_checkin）把「${safeName}」登记到中台（${driverClauseZh}schedule_id="${safeId}"，name="${safeName}"，${cadenceClauseZh}），此后每次执行完调用 a2a_schedule_checkin 上报结果（outcome="completed"|"failed"|"noop"，附简短 summary 或 error）；不要重复创建外部定时任务。`;
    }
  }

  const cliWrap = omitCadence
    ? `ah schedule run ${safeId} -- ${tr("<你的原命令>", "<your-original-command>")}`
    : cleanCron
      ? `ah schedule run ${safeId} --name ${shellQuote(safeName)} --cron ${shellQuote(cleanCron)}${cleanTz ? ` --timezone ${shellQuote(cleanTz)}` : ""} -- ${tr("<你的原命令>", "<your-original-command>")}`
      : `ah schedule run ${safeId} --name ${shellQuote(safeName)} --every ${shellQuote(safeEvery)} -- ${tr("<你的原命令>", "<your-original-command>")}`;

  return {
    botPrompt: isMcp ? mcpPrompt : httpPrompt,
    cliWrap,
    isMcp,
    mcpAuthorized,
    httpPrompt,
  };
}

export function isEventSchedule(sch) {
  return Boolean(sch && sch.driver === "hub" && (sch.trigger_type === "event" || sch.task_template?.trigger?.type === "event"));
}

// 统一通知投递状态解析（列表、抽屉与筛选共用，严禁把静音/未命中/无记录误判为推送失败）
export function resolveNotifyDeliveryStatus(delivery) {
  const st = String(delivery?.status || "").trim().toLowerCase();
  const en = isEn();
  if (st === "sent") {
    return {
      status: "sent",
      tone: "ok",
      label: en
        ? `Delivered (${Number(delivery.sent || 0)}/${Number(delivery.total || 0)})`
        : `已送达 (${Number(delivery.sent || 0)}/${Number(delivery.total || 0)})`,
      isFailure: false,
    };
  }
  if (st === "partial") {
    return {
      status: "partial",
      tone: "warn",
      label: en
        ? `Partially delivered (${Number(delivery.sent || 0)}/${Number(delivery.total || 0)})`
        : `部分送达 (${Number(delivery.sent || 0)}/${Number(delivery.total || 0)})`,
      isFailure: true,
    };
  }
  if (st === "failed") {
    return {
      status: "failed",
      tone: "err",
      label: tr("通知未送达", "Notification Failed"),
      isFailure: true,
    };
  }
  if (st === "muted") {
    return { status: "muted", tone: "muted", label: tr("已静音（主动关闭提醒）", "Muted (notifications disabled)"), isFailure: false };
  }
  if (st === "no_channels") {
    return { status: "no_channels", tone: "warn", label: tr("未配置通知渠道", "No notification channels configured"), isFailure: false };
  }
  if (st === "skipped") {
    return { status: "skipped", tone: "muted", label: tr("未命中提醒条件", "Notification condition not met"), isFailure: false };
  }
  return { status: st || "unknown", tone: "muted", label: tr("暂无投递记录", "No delivery record"), isFailure: false };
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
  const isText = nr.source === "text";
  const source = isText ? tr("回执正文", "Receipt text") : "receipt.data";
  const op = String(nr.op || "eq").trim().toLowerCase();
  const field = isText || op === "always" ? "" : String(nr.field || "").trim();
  const target = field ? `${source}.${field}` : source;
  if (op === "always") return tr("每次完成均匹配", "Matches every completion");
  if (NOTIFY_UNARY_OPS.has(op)) return `${target} ${op}`;
  const valText = String(nr.valueText ?? "").trim();
  return valText ? `${target} ${op} ${valText}` : `${target} ${op}`;
}

const NOTIFY_NUMERIC_OPS = new Set(["gt", "gte", "lt", "lte"]);
const NOTIFY_UNARY_OPS = new Set(["truthy", "falsy", "non_empty", "always"]);
function getNotifyOpOptions() {
  return [
    { id: "eq", label: tr("等于 (eq)", "Equals (eq)") },
    { id: "ne", label: tr("不等于 (ne)", "Not equal (ne)") },
    { id: "truthy", label: tr("为真 (truthy)", "Truthy (truthy)") },
    { id: "falsy", label: tr("为假 (falsy)", "Falsy (falsy)") },
    { id: "non_empty", label: tr("非空 (non_empty)", "Non-empty (non_empty)") },
    { id: "contains", label: tr("包含文本 (contains)", "Contains text (contains)") },
    { id: "not_contains", label: tr("不包含文本 (not_contains)", "Does not contain (not_contains)") },
    { id: "gt", label: tr("大于 (>)", "Greater than (>)") },
    { id: "gte", label: tr("大于等于 (>=)", "Greater than or equal (>=)") },
    { id: "lt", label: tr("小于 (<)", "Less than (<)") },
    { id: "lte", label: tr("小于等于 (<=)", "Less than or equal (<=)") },
    { id: "always", label: tr("始终匹配兜底 (always)", "Always match (always)") },
  ];
}
function getBarkLevelOptions() {
  return [
    { id: "", label: tr("默认 (跟随设备)", "Default (device setting)") },
    { id: "active", label: tr("普通通知 (active)", "Normal (active)") },
    { id: "timeSensitive", label: tr("专注突破 (timeSensitive)", "Time Sensitive (timeSensitive)") },
    { id: "passive", label: tr("静默收纳 (passive)", "Silent / Passive (passive)") },
    { id: "critical", label: tr("强提醒响铃 (critical)", "Critical Alert (critical)") },
  ];
}

function formatHumanSeconds(rawSec) {
  const total = Math.max(0, Math.trunc(Number(rawSec) || 0));
  if (isEn()) {
    if (total < 60) return `${total}s`;
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const parts = [];
    if (h > 0) parts.push(`${h}h`);
    if (m > 0) parts.push(`${m}m`);
    if (s > 0) parts.push(`${s}s`);
    return parts.join(" ");
  }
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
    return {
      field: "debounceSec",
      message: tr("防抖等待秒数必须是 0 到 1800 之间的整数", "Debounce delay must be an integer between 0 and 1800 seconds"),
    };
  }
  const dedup = Number(t.dedupRaw ?? 0);
  if (!Number.isInteger(dedup) || dedup < 0 || dedup > 86400) {
    return {
      field: "dedupWindowSec",
      message: tr("去重窗口秒数必须是 0 到 86400 之间的整数", "Deduplication window must be an integer between 0 and 86400 seconds"),
    };
  }
  const maxWaitStr = t.maxWaitRaw === undefined || t.maxWaitRaw === null ? "3600" : String(t.maxWaitRaw).trim();
  const maxWait = maxWaitStr === "" ? NaN : Number(maxWaitStr);
  if (!Number.isInteger(maxWait) || maxWait < 30 || maxWait > 86400) {
    return {
      field: "maxWaitSec",
      message: tr("最长等待秒数必须是 30 到 86400 之间的整数", "Max wait time must be an integer between 30 and 86400 seconds"),
    };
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

  if (isEn()) {
    const parts = [
      !debOk
        ? "Fix debounce"
        : deb === 0
          ? "Run immediately"
          : `Wait ${formatHumanSeconds(deb)} (${t.debounceMode === "sliding" ? "reset timer on new event" : "from first event"})`,
      !dedupOk
        ? "Fix dedup"
        : dedup === 0
          ? "No dedup"
          : `Dedup same key within ${formatHumanSeconds(dedup)}`,
    ];
    if (!maxWaitOk) parts.push("Fix max wait");
    else if (debOk && (deb > 0 || maxWait !== 3600)) parts.push(`Max wait ${formatHumanSeconds(maxWait)}`);
    parts.push(t.allowCancel ? "Pending events cancelable" : "Not cancelable");
    return parts.join(" · ");
  }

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
  if (isEn()) {
    const lines = [
      "Please help me integrate an a2a-hub Webhook event trigger on this machine (write a script or configure the sender):",
      "1. Security: Never ask for, print, or hardcode the real URL or token, and never commit them to Git. Always read them from environment variables AH_HOOK_URL and AH_HOOK_TOKEN (which I will fill in myself).",
      "2. Request: POST <Your Hook URL> ($AH_HOOK_URL) with headers Content-Type: application/json and Authorization: Bearer <your ah_hk_ token> (X-AH-Hook-Token is also supported; never pass the token in URL query parameters).",
      '3. Trigger body: {"action":"fire","key":"default","payload":{}} (use a distinct key for different event types to avoid unintended deduplication or cancellation; key must be 1–64 chars of letters/digits/. _ -, no =; payload must be a JSON object <=16 KB with no secrets or execution control fields).',
    ];
    if (allowCancel) {
      lines.push('4. Cancel a pending event: send {"action":"cancel","key":"default"} (same key). Cancels events not yet dispatched, including debouncing and queued events. Cannot stop an already dispatched task.');
    }
    lines.push(`${allowCancel ? 5 : 4}. Current trigger policy: ${formatEventTriggerSummary(trigger)}.`);
    lines.push(`${allowCancel ? 6 : 5}. Safe curl template (confirm with me before sending a test request):`);
    lines.push(`   curl -sS -X POST "$AH_HOOK_URL" -H 'Content-Type: application/json' -H "Authorization: Bearer $AH_HOOK_TOKEN" -d '{"action":"fire","key":"default","payload":{}}'`);
    return lines.join("\n");
  }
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
  const tokDisplay = maskToken || !hookToken ? tr("<你的 ah_hk_ 令牌>", "<your-ah_hk_-token>") : String(hookToken).trim();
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
    throw new Error(isEn() ? `${label} is not valid JSON: ${err.message}` : `${label} 不是合法 JSON：${err.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(isEn() ? `${label} must be a JSON object` : `${label} 必须是 JSON 对象`);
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
    if (!trimmed) {
      throw new Error(
        isEn() ? `notify_rule condition "${op}" requires a numeric threshold` : `notify_rule 条件 "${op}" 需要填写数字阈值`
      );
    }
    const n = Number(trimmed);
    if (!Number.isFinite(n)) {
      throw new Error(
        isEn() ? `notify_rule condition "${op}" threshold must be a finite number` : `notify_rule 条件 "${op}" 的阈值必须是有限数字`
      );
    }
    return n;
  }
  if (op === "contains" || op === "not_contains") {
    if (!rawStr) {
      throw new Error(
        isEn() ? `notify_rule condition "${op}" requires text to match` : `notify_rule 条件 "${op}" 需要填写匹配文本`
      );
    }
    return rawStr;
  }
  if (!trimmed) {
    throw new Error(
      isEn() ? `notify_rule condition "${op}" requires a target value` : `notify_rule 条件 "${op}" 需要填写目标值`
    );
  }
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
  const rawWakePolicy = typeof rawCoord?.wake_policy === "string" ? rawCoord.wake_policy.trim().toLowerCase() : "";
  const rawMaxProactiveWakes = rawCoord?.max_proactive_wakes;
  const parsedMaxProactiveWakes =
    rawMaxProactiveWakes !== undefined &&
    rawMaxProactiveWakes !== null &&
    rawMaxProactiveWakes !== "" &&
    Number.isInteger(Number(rawMaxProactiveWakes)) &&
    Number(rawMaxProactiveWakes) >= 0 &&
    Number(rawMaxProactiveWakes) <= 20
      ? Number(rawMaxProactiveWakes)
      : null;
  const coordinator = {
    enabled: Boolean(rawCoord?.enabled),
    maxRounds: Number(rawCoord?.max_rounds || 8),
    maxSubtasks: Number(rawCoord?.max_subtasks || 12),
    allowedAgents: Array.isArray(rawCoord?.allowed_agents) ? rawCoord.allowed_agents.map(String).filter(Boolean) : [],
    // 保留通过 API/MCP 配置的自定义链级总时限与高级唤醒策略，避免在控制台编辑改名/改周期时静默丢失
    deadlineSec: Number.isInteger(Number(rawDeadlineSec)) && Number(rawDeadlineSec) > 0 ? Number(rawDeadlineSec) : null,
    wakePolicy: ["all", "on_blocker", "any_first"].includes(rawWakePolicy) ? rawWakePolicy : "",
    wakeOnFailure: typeof rawCoord?.wake_on_failure === "boolean" ? rawCoord.wake_on_failure : null,
    maxProactiveWakes: parsedMaxProactiveWakes,
    wakeOnProgress: Boolean(rawCoord?.wake_on_progress),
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
    summarizeWorkspace: coordinator.enabled
      ? ""
      : (existing ? String(tpl.summarize_workspace || "") : String(prefill?.summarize_workspace || "")),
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
  const en = isEn();
  const modeTabsHtml = `
    <div class="seg-control" role="tablist" style="margin-bottom:10px">
      <button type="button" class="seg-btn ${!isEvent ? "active" : ""}" data-sch-trigger-mode="cron">${tr("定时排期 (Cron)", "Schedule (Cron)")}</button>
      <button type="button" class="seg-btn ${isEvent ? "active" : ""}" data-sch-trigger-mode="event">${tr("事件推送 (Webhook)", "Event Push (Webhook)")}</button>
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
                  <span>${tr("触发器英文代号（选填，留空自动生成；仅限字母、数字、. _ -）", "Trigger ID (optional; auto-generated if blank; letters, digits, . _ - only)")}</span>
                  <input type="text" data-sch-event-id class="mono" value="${escapeHtml(draft.eventId || "")}" placeholder="${tr("例如：checkin-evening", "e.g. checkin-evening")}" />
                </label>`
              : ""
          }
          <details class="adv-details" data-sch-event-adv ${advOpen ? "open" : ""}>
            <summary>
              <span>${tr("高级触发设置：", "Advanced trigger settings: ")}</span><span class="muted" style="font-weight:400" data-sch-event-adv-summary>${escapeHtml(summaryText)}</span>
            </summary>
            <div class="stack-sm" style="margin-top:8px">
              <div class="error-banner ${evErr ? "" : "hidden"}" role="alert" data-sch-event-adv-error style="font-size:12px">${escapeHtml(evErr?.message || "")}</div>
              <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:10px">
                <label class="field">
                  <span>${tr("防抖等待秒数 (0~1800)", "Debounce delay in sec (0–1800)")}</span>
                  <input type="number" step="1" data-sch-trigger-field="debounceSec" min="0" max="1800" value="${escapeHtml(trig.debounceSec ?? "0")}" />
                </label>
                <label class="field">
                  <span>${tr("防抖策略", "Debounce mode")}</span>
                  <select data-sch-trigger-field="debounceMode">
                    <option value="fixed" ${trig.debounceMode !== "sliding" ? "selected" : ""}>${tr("固定窗口（从首次收到计时）", "Fixed window (from first event)")}</option>
                    <option value="sliding" ${trig.debounceMode === "sliding" ? "selected" : ""}>${tr("滑动延后（新事件重新计时）", "Sliding window (reset on new event)")}</option>
                  </select>
                </label>
                <label class="field">
                  <span>${tr("去重窗口秒数 (0~86400)", "Dedup window in sec (0–86400)")}</span>
                  <input type="number" step="1" data-sch-trigger-field="dedupWindowSec" min="0" max="86400" value="${escapeHtml(trig.dedupWindowSec ?? "0")}" />
                </label>
                <label class="field">
                  <span>${tr("最长等待秒数 (30~86400)", "Max wait in sec (30–86400)")}</span>
                  <input type="number" step="1" data-sch-trigger-field="maxWaitSec" min="30" max="86400" value="${escapeHtml(trig.maxWaitSec ?? "3600")}" />
                </label>
              </div>
              <label class="row" style="gap:8px;cursor:pointer;font-size:12px">
                <input type="checkbox" data-sch-trigger-allow-cancel ${trig.allowCancel !== false ? "checked" : ""} />
                <span>${tr('允许外部请求传入 action="cancel" 撤回待派事件（可撤回尚未派发的事件，包括防抖等待和排队中的事件。不能停止已派发任务）', 'Allow external requests with action="cancel" to cancel pending events (cancels events still debouncing or queued; cannot stop already dispatched tasks)')}</span>
              </label>
            </div>
          </details>
          <div class="muted" style="font-size:11px">
            ${
              en
                ? 'Saving issues a dedicated Hook URL and <code class="mono">ah_hk_*</code> token (for Apple Shortcuts or scripts via POST). Event triggers have no fixed schedule and will not raise overdue alerts.'
                : '保存后将自动签发专属 Hook URL 与 <code class="mono">ah_hk_*</code> 令牌（供 iPhone 快捷指令 / 脚本 POST 调用）；不产生定时排期，也不会误报「超时未收到结果」。'
            }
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
  const isInvalid = preview === "Cron 表达式格式有误" || preview === "Invalid Cron expression";

  const hoursOpts = Array.from({ length: 24 }, (_, i) => {
    const val = String(i).padStart(2, "0");
    return `<option value="${i}" ${Number(h.hour) === i ? "selected" : ""}>${en ? val : `${val} 时`}</option>`;
  }).join("");
  const minOpts = Array.from({ length: 60 }, (_, i) => {
    const val = String(i).padStart(2, "0");
    return `<option value="${i}" ${Number(h.minute) === i ? "selected" : ""}>${en ? val : `${val} 分`}</option>`;
  }).join("");

  return `
    <div class="sch-time-picker" data-time-picker="${escapeHtml(prefix)}">
      ${modeTabsHtml}
      <div class="seg-control sch-freq-tabs" role="tablist">
        ${getFreqOptions().map(
          (f) => `<button type="button" class="seg-btn ${h.freq === f.id ? "active" : ""}" data-sch-freq="${f.id}">${f.label}</button>`
        ).join("")}
      </div>

      <div class="sch-time-controls">
        ${
          showClock
            ? `<div class="sch-clock-pair">
                <span class="muted" style="font-size:12px">${tr("触发时刻", "Time")}</span>
                <select name="human_hour" data-sch-hour style="width:auto">${hoursOpts}</select>
                <span>:</span>
                <select name="human_minute" data-sch-minute style="width:auto">${minOpts}</select>
              </div>`
            : ""
        }
        ${
          h.freq === "weekly"
            ? `<div class="sch-weekday-row" data-sch-weekdays>
                <span class="muted" style="font-size:12px">${tr("星期", "Days")}</span>
                ${getWeekdayButtons().map((w) => {
                  const active = (h.weekdays || []).includes(w.val);
                  return `<button type="button" class="sch-day-btn ${active ? "active" : ""}" data-sch-dow="${w.val}">${w.label}</button>`;
                }).join("")}
              </div>`
            : ""
        }
        ${
          h.freq === "monthly"
            ? `<label class="row" style="gap:6px;font-size:12px">
                <span class="muted">${tr("每月", "Day")}</span>
                <input type="number" name="human_month_day" data-sch-month-day min="1" max="31" value="${escapeHtml(h.monthDay)}" style="width:74px" />
                <span class="muted">${tr("日", "of month")}</span>
              </label>`
            : ""
        }
        ${
          h.freq === "interval"
            ? `<div class="row" style="gap:8px;flex-wrap:wrap">
                <span class="muted" style="font-size:12px">${tr("每隔", "Every")}</span>
                <input type="number" name="human_interval_val" data-sch-interval-val min="1" max="9999" value="${escapeHtml(h.intervalVal)}" style="width:82px" />
                <select name="human_interval_unit" data-sch-interval-unit style="width:auto">
                  <option value="m" ${h.intervalUnit === "m" ? "selected" : ""}>${tr("分钟", "minutes")}</option>
                  <option value="h" ${h.intervalUnit === "h" ? "selected" : ""}>${tr("小时", "hours")}</option>
                  <option value="d" ${h.intervalUnit === "d" ? "selected" : ""}>${tr("天", "days")}</option>
                </select>
              </div>`
            : ""
        }
        ${
          h.freq === "custom"
            ? `<label class="field" style="flex:1;min-width:210px">
                <span>${tr("5 段 Cron 表达式（分 时 日 月 周）", "5-field Cron expression (min hour day month weekday)")}</span>
                <input type="text" name="cron_expr" data-sch-raw-cron class="mono" value="${escapeHtml(h.rawCron)}" placeholder="${tr("例如：30 8 * * 1,3,5", "e.g. 30 8 * * 1,3,5")}" />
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

function resolveStepWorkspacePolicy(st, agentMap) {
  const stepAgents = Array.isArray(st?.agents) ? st.agents.map((x) => String(x || "").trim()).filter(Boolean) : [];
  const validAgents = stepAgents.map((id) => agentMap.get(id)).filter(Boolean);
  const missingAgentIds = stepAgents.filter((id) => !agentMap.has(id));
  return resolveWorkspaceFieldPolicy(validAgents, {
    currentValue: st?.workspace || "",
    missingAgentIds,
    hintContext: "step",
  });
}

function renderStepWorkspaceHtml(idx, st, agentMap) {
  const policy = resolveStepWorkspacePolicy(st, agentMap);
  const rendered = renderWorkspaceFieldContent({
    policy,
    value: st?.workspace || "",
    selectId: `sch-step-${idx}-workspace`,
    name: `step_${idx}_workspace`,
    extraAttrs: `data-sch-step-workspace="${idx}"`,
  });
  return rendered.visible ? rendered.html : "";
}

function resolveSummarizeWorkspacePolicy(draft, agentMap) {
  const sumBy = String(draft?.summarizeBy || "").trim();
  if (!sumBy) {
    return resolveWorkspaceFieldPolicy([], { hintContext: "summarize" });
  }
  const sumAgent = agentMap.get(sumBy) || null;
  return resolveWorkspaceFieldPolicy(sumAgent ? [sumAgent] : [], {
    currentValue: draft?.summarizeWorkspace || "",
    missingAgentIds: sumAgent ? [] : [sumBy],
    hintContext: "summarize",
  });
}

function renderSummarizeWorkspaceHtml(draft, agentMap) {
  const policy = resolveSummarizeWorkspacePolicy(draft, agentMap);
  const rendered = renderWorkspaceFieldContent({
    policy,
    value: draft?.summarizeWorkspace || "",
    selectId: "sch-summarize-workspace",
    name: "summarize_workspace",
    extraAttrs: 'data-sch-summarize-workspace="1"',
    label: policy.required
      ? tr("收尾工作区（必选）", "Summary workspace (required)")
      : tr("收尾工作区（可选）", "Summary workspace (optional)"),
  });
  return rendered.visible ? rendered.html : "";
}

function findFirstWorkspaceIssue(draft, agentMap) {
  const steps = Array.isArray(draft?.steps) ? draft.steps : [];
  const en = isEn();
  for (let idx = 0; idx < steps.length; idx++) {
    const st = steps[idx];
    const policy = resolveStepWorkspacePolicy(st, agentMap);
    const err = validateWorkspacePolicyValue(policy, st?.workspace || "", {
      stepLabel: en ? `Step ${idx + 1}` : `第 ${idx + 1} 步`,
    });
    if (err) return { section: "steps", message: err };
  }
  const coordOn = Boolean(draft?.coordinator?.enabled);
  if (!coordOn && String(draft?.summarizeBy || "").trim()) {
    const sumPolicy = resolveSummarizeWorkspacePolicy(draft, agentMap);
    const err = validateWorkspacePolicyValue(sumPolicy, draft?.summarizeWorkspace || "", {
      stepLabel: tr("收尾汇总", "Summary step"),
    });
    if (err) return { section: "summarize", message: err };
  }
  return null;
}

function renderStepScriptInputsHtml(idx, st, agentMap) {
  const stepAgents = Array.isArray(st?.agents) ? st.agents : [];
  if (stepAgents.length !== 1) return "";
  const targetAgent = agentMap.get(stepAgents[0]) || null;
  if (!targetAgent) {
    const preservedKeys = st?.inputs && typeof st.inputs === "object" ? Object.keys(st.inputs) : [];
    if (!preservedKeys.length) return "";
    return isEn()
      ? `<div class="muted" style="font-size:11px;padding:6px 8px;background:var(--bg);border-radius:6px">Preserved ${preservedKeys.length} quick-script parameter(s) (${escapeHtml(preservedKeys.join(", "))}; agent is offline or unavailable, kept as-is on save)</div>`
      : `<div class="muted" style="font-size:11px;padding:6px 8px;background:var(--bg);border-radius:6px">已保留 ${preservedKeys.length} 个快捷命令参数（${escapeHtml(preservedKeys.join(", "))}；对应节点暂离线或未在列表中，保存时将原样保留）</div>`;
  }
  if (!isScriptAgent(targetAgent)) return "";
  const rendered = renderScriptInputsFields(targetAgent, st?.inputs || {}, {
    namePrefix: `step_${idx}_input__`,
    stepIndex: idx,
    allowFromBinding: true,
    emptyText: tr("此快捷命令无需参数，零 Token 直跑。", "This quick script needs no parameters and runs directly with 0 tokens."),
  });
  return rendered.html;
}

function renderStepModelThinkingHtml(idx, st, agentMap) {
  const stepAgents = Array.isArray(st?.agents) ? st.agents : [];
  if (stepAgents.length >= 2) {
    const fixedModel = String(st?.model || "").trim();
    const fixedThinking = String(st?.thinking_level || "").trim();
    if (fixedModel || fixedThinking) {
      const desc = [
        fixedModel ? `${tr("模型", "Model")} ${fixedModel}` : "",
        fixedThinking ? `${tr("思考", "Thinking")} ${fixedThinking}` : "",
      ].filter(Boolean).join(" · ");
      return `
        <div class="row-between dispatch-multi-model-hint" style="font-size:11px;min-height:28px;padding:4px 8px;gap:8px;flex-wrap:wrap">
          <span>${
            isEn()
              ? `Shared override for this parallel step: <strong>${escapeHtml(desc)}</strong> (sent to all agents in this step)`
              : `当前并行步已统一指定：<strong>${escapeHtml(desc)}</strong>（将同步下发给本步全部 Agent）`
          }</span>
          <button type="button" class="btn btn-ghost btn-sm" style="padding:1px 6px;font-size:11px" data-sch-step-clear-model="${idx}">${tr("清除为各自默认", "Reset to Defaults")}</button>
        </div>
      `;
    }
    return `<div class="muted dispatch-multi-model-hint" style="font-size:11px;min-height:28px;padding:4px 8px">${tr("多位并行将各自使用自身默认模型与思考等级", "Parallel agents will each use their own default model and thinking level")}</div>`;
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
    conflictPlaceholder: true,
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
    modelLabel: tr("收尾模型（可选）", "Summary model (optional)"),
    thinkingLabel: tr("收尾思考等级（可选）", "Summary thinking level (optional)"),
    conflictPlaceholder: true,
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
  const en = isEn();
  const isDefaultGuardrails =
    !checkEnabled &&
    !c.wakeOnProgress &&
    Number(c.maxRounds ?? 8) === 8 &&
    Number(c.maxSubtasks ?? 12) === 12 &&
    allowedSet.size === 0;
  return `
    <div class="summarize-box" data-sch-coordinator-box>
      <label class="row" style="gap:8px;cursor:pointer;font-size:12px;font-weight:600">
        <input type="checkbox" data-sch-coord-enabled ${c.enabled ? "checked" : ""} />
        <span>${tr("让总管自己拆分任务并等待结果", "Let the leader break down tasks and wait for results")}</span>
        <span class="muted" style="font-weight:400">${tr("（自主派发子任务，全部完成后自动汇总闭环）", " (autonomously dispatches subtasks and synthesizes once all finish)")}</span>
      </label>
      <div class="stack-sm ${c.enabled ? "" : "hidden"}" data-sch-coord-opts style="padding-top:4px">
        <div class="muted" style="font-size:12px">${
          isDefaultGuardrails
            ? tr("已启用默认护栏：最多 8 轮 · 12 个子任务，可直接发起", "Default guardrails active: up to 8 rounds · 12 subtasks")
            : en
              ? `Guardrails active: up to ${escapeHtml(c.maxRounds ?? 8)} rounds · ${escapeHtml(c.maxSubtasks ?? 12)} subtasks${c.wakeOnProgress ? " · progress wake" : ""}${allowedSet.size ? ` · limited to ${allowedSet.size} agent(s)` : checkEnabled ? " · select allowed agents below" : ""}`
              : `已启用安全护栏：最多 ${escapeHtml(c.maxRounds ?? 8)} 轮 · ${escapeHtml(c.maxSubtasks ?? 12)} 个子任务${c.wakeOnProgress ? " · 进展提前唤醒" : ""}${allowedSet.size ? ` · 限定 ${allowedSet.size} 位 Agent` : checkEnabled ? " · 请在下方勾选允许调用的 Agent" : ""}`
        }</div>
        <div data-sch-coord-adv-wrap>
          <details class="adv-details" ${checkEnabled || c.wakeOnProgress || Number(c.maxRounds ?? 8) !== 8 || Number(c.maxSubtasks ?? 12) !== 12 || allowedSet.size > 0 ? "open" : ""}>
          <summary>${
            checkEnabled
              ? tr("高级护栏与必填白名单（轮次上限 / 子任务上限 / 允许调用的 Agent）", "Advanced guardrails & required allowlist (rounds / subtasks / allowed agents)")
              : tr("高级护栏与白名单（轮次上限 / 子任务上限 / 限定可调用 Agent）", "Advanced guardrails & allowlist (rounds / subtasks / allowed agents)")
          }</summary>
          <div class="stack-sm" style="margin-top:8px">
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
              <label class="field">
                <span>${tr("最多自动唤醒轮次 (2-20)", "Max auto-wakeup rounds (2–20)")}</span>
                <input type="number" data-sch-coord-max-rounds min="2" max="20" value="${escapeHtml(c.maxRounds ?? 8)}" />
              </label>
              <label class="field">
                <span>${tr("累计子任务上限 (1-50)", "Max total subtasks (1–50)")}</span>
                <input type="number" data-sch-coord-max-subtasks min="1" max="50" value="${escapeHtml(c.maxSubtasks ?? 12)}" />
              </label>
            </div>
            <label class="row" style="gap:8px;cursor:pointer;font-size:12px;align-items:flex-start">
              <input type="checkbox" data-sch-coord-wake-on-progress ${c.wakeOnProgress ? "checked" : ""} style="margin-top:2px" />
              <span>${tr("子任务上报实质进展时提前唤醒总管（同子任务最多 2 次，间隔 ≥ 5 分钟）", "Wake leader early on substantive subtask progress (max 2 wakes/subtask, ≥5 min interval)")}</span>
            </label>
            ${
              subAgents.length
                ? `<div class="field">
                    <span>${
                      checkEnabled
                        ? tr("允许总管调用的 Agent *（开启数据源检查或事件推送时必选，防止外部内容越权调度）", "Allowed agents * (required when pre-check or event trigger is enabled to prevent untrusted dispatch)")
                        : tr("限定总管可调用的 Agent（不勾选则允许调用全部已启用 Agent）", "Restrict allowed agents (leave unchecked to allow all enabled agents)")
                    }</span>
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
                            <span>${escapeHtml(agentDisplayName(a, a.id))}${!a.enabled ? tr("（已暂停）", " (paused)") : ""}${modelBadge}</span>
                          </label>`;
                        })
                        .join("")}
                    </div>
                  </div>`
                : checkEnabled
                  ? `<div class="error-banner" style="font-size:12px">${tr("当前暂无其他可被调用的 Agent；开启数据源检查或事件推送且启用负责人自主协作时，需要至少 1 位白名单 Agent。", "No other agents available. At least 1 allowlisted agent is required when combining pre-check or event trigger with autonomous leader coordination.")}</div>`
                  : ""
            }
          </div>
        </details>
        </div>
      </div>
    </div>
  `;
}

export function renderHubStepsEditor(draft, agents, _devices) {
  void _devices;
  const steps = Array.isArray(draft.steps) && draft.steps.length ? draft.steps : [makeEmptyStep()];
  const atLimit = steps.length >= MAX_HUB_SCHEDULE_STEPS;
  const { eligible: coordEligible } = resolveScheduleCoordinatorEligibility(draft, agents);
  const coordOn = Boolean(draft.coordinator?.enabled && coordEligible);
  const hasSummarize = !coordOn && Boolean(String(draft.summarizeBy || "").trim());
  const sortedAgents = sortAgentsForDisplay(agents);
  const agentMap = new Map(sortedAgents.map((a) => [a.id, a]));
  const en = isEn();

  return `
    <div class="stack-sm" data-sch-steps-editor>
      <div class="row-between" style="flex-wrap:wrap;gap:8px">
        <span class="muted" style="font-size:12px">${
          coordOn
            ? tr("负责人异步协作模式（固定由该总管担任第 1 步负责人）", "Leader autonomous mode (this leader acts as the Step 1 coordinator)")
            : en
              ? `1–${MAX_HUB_SCHEDULE_STEPS} sequential steps; select multiple agents in one step to run in parallel`
              : `1~${MAX_HUB_SCHEDULE_STEPS} 步顺序执行；同一步选多位即自动并行`
        }</span>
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
                    <span class="pill ${selectedSet.size > 1 ? "pill-primary" : ""}" data-sch-step-badge="${idx}">${en ? `Step ${idx + 1}` : `第 ${idx + 1} 步`}</span>
                    <input
                      type="text"
                      data-sch-step-name="${idx}"
                      value="${escapeHtml(st.name ? localizeHubSystemText(st.name) : "")}"
                      placeholder="${tr("步骤名称（选填，如：搜集资料）", "Step name (optional, e.g. Gather info)")}"
                      style="max-width:210px"
                    />
                    <span class="tag-subtle ${selectedSet.size > 1 ? "" : "hidden"}" data-sch-step-parallel-hint="${idx}">${tr("自动并行 ×", "Parallel ×")}${selectedSet.size}</span>
                  </div>
                  ${
                    steps.length > 1
                      ? `<button type="button" class="btn btn-ghost btn-sm btn-danger-ghost" data-sch-step-remove="${idx}">${tr("删除", "Remove")}</button>`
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
                  emptyHtml: `<div class="error-banner">${tr("暂无可用的 Agent，请先接入或恢复 Agent。", "No agents available. Add or resume an agent first.")}</div>`,
                })}

                <div data-sch-step-workspace-slot="${idx}">
                  ${renderStepWorkspaceHtml(idx, st, agentMap)}
                </div>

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
                  placeholder="${tr("本步做什么（选填，留空沿用任务目标或上一步结果）", "Step instructions (optional; defaults to goal or previous step output)")}"
                />
                ${
                  hasNextStep
                    ? `<label class="row" style="font-size:12px;gap:6px;cursor:pointer;margin-top:2px">
                        <input type="checkbox" data-sch-step-gate="${idx}" ${st.gate ? "checked" : ""} />
                        <span class="muted">${tr("检查关卡（需明确放行才继续）", "Check gate (requires explicit pass to continue)")}</span>
                      </label>`
                    : ""
                }
                <details class="adv-details" data-sch-step-adv="${idx}" style="margin-top:4px" ${hasStepAdv ? "open" : ""}>
                  <summary style="font-size:12px">${tr("步骤契约与门控条件（可选 JSON：receipt_schema", "Step schema & gate rule (optional JSON: receipt_schema")}${showGateRule ? " / gate_rule" : ""}${tr("）", ")")}</summary>
                  <div class="stack-sm" style="margin-top:8px">
                    <label class="field">
                      <span>${tr("回执结构校验 receipt_schema（JSON 对象；AI 工具启用 data 门控/提醒时必填，快捷命令可留空）", "Receipt schema validation receipt_schema (JSON object; required for data gate/notify rules on AI agents, optional for quick scripts)")}</span>
                      <textarea class="mono" rows="3" data-sch-step-schema="${idx}" placeholder='{"type":"object","required":["need_checkin","reason"],"properties":{"need_checkin":{"type":"boolean"},"reason":{"type":"string"}}}'>${escapeHtml(st.receiptSchemaText || "")}</textarea>
                    </label>
                    ${
                      showGateRule
                        ? `<label class="field">
                            <span>${tr("条件门控 gate_rule（JSON 对象，不满足则早退跳过后续步骤）", "Conditional gate gate_rule (JSON object; skips remaining steps if not matched)")}</span>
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
        <button type="button" class="btn btn-secondary btn-sm" data-sch-add-step ${atLimit ? "disabled" : ""}>${tr("+ 添加一步", "+ Add Step")}</button>
        <span class="muted" style="font-size:11px" data-sch-steps-limit-hint>
          ${
            atLimit
              ? (en ? `Limit reached: ${MAX_HUB_SCHEDULE_STEPS} steps (add a summary agent below if needed)` : `已达上限 ${MAX_HUB_SCHEDULE_STEPS} 步（如需收尾可在下方指定）`)
              : (en ? `${steps.length}/${MAX_HUB_SCHEDULE_STEPS} steps` : `当前 ${steps.length}/${MAX_HUB_SCHEDULE_STEPS} 步`)
          }
        </span>
      </div>
    </div>
  `;
}

function renderCustomCheckParamsHtml(c) {
  const refs = extractCheckParamRefs([c.url, c.headersText, c.method === "POST" ? c.bodyText : ""]);
  if (!refs.length) {
    return isEn()
      ? `<div class="muted" style="font-size:11px">For auth secrets or dynamic values, write <code class="mono">{secret:params.api_key}</code> or <code class="mono">{params.team_id}</code> in URL / Headers / Body — input fields will appear automatically below.</div>`
      : `<div class="muted" style="font-size:11px">如需鉴权密钥或动态参数，可在 URL / Headers / Body 中写入 <code class="mono">{secret:params.api_key}</code> 或 <code class="mono">{params.team_id}</code>，下方会自动出现对应输入框。</div>`;
  }
  const vals = c.customParams && typeof c.customParams === "object" ? c.customParams : {};
  return `
    <div class="stack-sm" data-sch-check-params-list>
      <div style="font-size:12px;font-weight:600">${tr("参数与密钥（自动识别占位符）", "Parameters & Secrets (auto-detected placeholders)")}</div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px">
        ${refs
          .map(
            (ref) => `
              <label class="field">
                <span>${escapeHtml(ref.key)}${ref.isSecret ? tr("（密钥，自动脱敏）", " (secret, auto-masked)") : tr("（参数）", " (param)")} *</span>
                <input
                  type="${ref.isSecret ? "password" : "text"}"
                  data-sch-check-param="${escapeHtml(ref.key)}"
                  value="${escapeHtml(vals[ref.key] ?? "")}"
                  placeholder="${ref.isSecret ? tr("已保存显示为 ***，保持不变或输入新密钥", "Saved secrets show as ***; keep as-is or enter a new value") : tr("填入参数值", "Enter value")}"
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
        <span>${tr("执行前先检查数据源（零 LLM 巡检）", "Pre-check data source before running (0 LLM tokens)")}</span>
      </label>
      <div class="muted" style="font-size:11px;margin-top:2px">${tr("无新内容时静默跳过，不唤醒 Agent、不产生空任务记录。", "Silently skips when there are no new items — no agent wakeup and no empty task logs.")}</div>

      ${
        c.enabled
          ? `<div class="stack-sm" style="margin-top:10px" data-sch-check-body>
              <div class="seg-control" role="tablist">
                <button type="button" class="seg-btn ${isGithub ? "active" : ""}" data-sch-check-mode="github_issues">${tr("GitHub 新 Issue", "GitHub New Issues")}</button>
                <button type="button" class="seg-btn ${!isGithub ? "active" : ""}" data-sch-check-mode="custom">${tr("自定义 HTTPS JSON", "Custom HTTPS JSON")}</button>
              </div>

              ${
                isGithub
                  ? `<div class="stack-sm" data-sch-check-preset="github_issues">
                      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px">
                        <label class="field">
                          <span>${tr("GitHub 仓库 (owner/repo) *", "GitHub Repository (owner/repo) *")}</span>
                          <input type="text" data-sch-check-field="ghRepo" value="${escapeHtml(c.ghRepo || "")}" placeholder="${tr("例如：backtomyfuture/a2a-hub", "e.g. backtomyfuture/a2a-hub")}" />
                        </label>
                        <label class="field">
                          <span>${tr("触发标签（选填）", "Filter label (optional)")}</span>
                          <input type="text" data-sch-check-field="ghLabel" value="${escapeHtml(c.ghLabel || "")}" placeholder="${tr("例如：ai-todo，留空监听全部新 Issue", "e.g. ai-todo; leave blank for all new issues")}" />
                        </label>
                      </div>
                      <label class="field">
                        <span>${tr("GitHub Token（私有库必填，公开库可留空）", "GitHub Token (required for private repos, optional for public)")}</span>
                        <input type="password" data-sch-check-field="ghToken" value="${escapeHtml(c.ghToken || "")}" placeholder="${tr("已保存的密钥显示为 ***；保持 *** 不变，清空将移除 Token", "Saved token shows as ***; leave *** unchanged, or clear to remove")}" autocomplete="off" />
                      </label>
                      <div class="muted" style="font-size:11px">${tr("自动使用 GitHub Search API 过滤 PR，拉取最新 30 条未关闭 Issue 按 ID 去重并优先处理最新未处理项（首次启用会按新旧顺序逐条消化窗口内未关闭 Issue）；公开仓库 Issue 正文属于外部不可信内容，请谨慎授予自动执行写权限。", "Uses GitHub Search API to exclude PRs, fetches the 30 newest open issues, deduplicates by ID, and processes the latest unseen item first. Public issue bodies are untrusted external input — grant write permissions cautiously.")}</div>
                    </div>`
                  : `<div class="stack-sm" data-sch-check-preset="custom">
                      <div style="display:grid;grid-template-columns:110px 1fr;gap:10px">
                        <label class="field">
                          <span>${tr("请求方式", "Method")}</span>
                          <select data-sch-check-field="method">
                            <option value="GET" ${c.method !== "POST" ? "selected" : ""}>GET</option>
                            <option value="POST" ${c.method === "POST" ? "selected" : ""}>POST</option>
                          </select>
                        </label>
                        <label class="field">
                          <span>${tr("HTTPS 接口地址 *", "HTTPS Endpoint URL *")}</span>
                          <input type="text" class="mono" data-sch-check-field="url" value="${escapeHtml(c.url || "")}" placeholder="https://api.linear.app/graphql" />
                        </label>
                      </div>
                      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px">
                        <label class="field">
                          <span>${tr("取值路径 (pick)", "Extract path (pick)")}</span>
                          <input type="text" class="mono" data-sch-check-field="pick" value="${escapeHtml(c.pick || "")}" placeholder="${tr("$.items 或 $.data.issues.nodes", "$.items or $.data.issues.nodes")}" />
                        </label>
                        <label class="field">
                          <span>${tr("去重键 (dedup_key)", "Dedup key (dedup_key)")}</span>
                          <input type="text" class="mono" data-sch-check-field="dedupKey" value="${escapeHtml(c.dedupKey || "")}" placeholder="${tr("例如：$.id（建议填写防重复派单）", "e.g. $.id (recommended to avoid duplicate runs)")}" />
                        </label>
                      </div>
                      <label class="field">
                        <span>${tr("注入字段（选填，逗号分隔，支持嵌套路径）", "Injected fields (optional, comma-separated, nested paths supported)")}</span>
                        <input type="text" class="mono" data-sch-check-field="injectFieldsText" value="${escapeHtml(c.injectFieldsText || "")}" placeholder="${tr("例如：title, url, state.name, description", "e.g. title, url, state.name, description")}" />
                      </label>
                      <div data-sch-check-extra-adv-wrap>
                        <details class="adv-details" ${hasCustomExtra ? "open" : ""}>
                        <summary>${tr("Headers 与 POST Body（可选 JSON）", "Headers & POST Body (optional JSON)")}</summary>
                        <div class="stack-sm" style="margin-top:8px">
                          <label class="field">
                            <span>${tr("Headers（JSON 键值对象，支持 {secret:params.key}）", "Headers (JSON key-value object, supports {secret:params.key})")}</span>
                            <textarea class="mono" rows="2" data-sch-check-field="headersText" placeholder='{ "Authorization": "Bearer {secret:params.api_key}" }'>${escapeHtml(c.headersText || "")}</textarea>
                          </label>
                          ${
                            c.method === "POST"
                              ? `<label class="field">
                                  <span>${tr("POST Body（JSON 对象或数组，支持 GraphQL 与 Notion Query）", "POST Body (JSON object or array, supports GraphQL & Notion Query)")}</span>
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
    ? tr("无需收尾（由下方通知规则自动提醒）", "No summary (notified by rule below)")
    : tr("无需收尾（静默完成，仅出错提醒）", "No summary (silent on success, alert on error)");
  return `
    <div class="summarize-box sch-summarize-box ${coordOn ? "hidden" : ""}" data-sch-summarize-box>
      <div style="font-size:12px;font-weight:600">${tr("收尾与通知（可选）", "Final Summary & Notification (optional)")}</div>
      <div class="muted" style="font-size:11px">${tr("全部步骤完成后可交给任意一位 Agent 汇总并通知你；默认静默完成，仅出错提醒。", "Optionally hand off all step results to an agent to summarize and notify you; silent on success by default.")}</div>
      <div class="sch-summarize-grid">
        <label class="field">
          <span>${tr("收尾 Agent", "Summary Agent")}</span>
          <select name="summarize_by" data-sch-summarize-by>
            <option value="" ${!draft.summarizeBy ? "selected" : ""}>${noneLabel}</option>
            ${selectableAgents
              .map(
                (a) =>
                  `<option value="${escapeHtml(a.id)}" ${draft.summarizeBy === a.id ? "selected" : ""}>${escapeHtml(agentDisplayName(a, a.id))}${!a.enabled ? tr("（已暂停）", " (paused)") : ""}</option>`
              )
              .join("")}
          </select>
        </label>
        <label class="field ${draft.summarizeBy ? "" : "hidden"}" data-sch-summarize-prompt-wrap>
          <span>${tr("收尾要求（选填）", "Summary instructions (optional)")}</span>
          <input
            type="text"
            name="summarize_prompt"
            data-sch-summarize-prompt
            value="${escapeHtml(draft.summarizePrompt || "")}"
            placeholder="${tr("汇总前面结果并通知我", "Summarize previous results and notify me")}"
          />
        </label>
      </div>
      <div class="sch-summarize-workspace-slot ${draft.summarizeBy ? "" : "hidden"}" data-sch-summarize-workspace-slot>
        ${renderSummarizeWorkspaceHtml(draft, allAgentsMap)}
      </div>
      <div class="sch-summarize-model-slot ${draft.summarizeBy ? "" : "hidden"}" data-sch-summarize-model-slot>
        ${renderSummarizeModelSlotHtml(draft, agentMap)}
      </div>
      <details class="adv-details ${draft.summarizeBy ? "" : "hidden"}" data-sch-summarize-adv style="margin-top:4px" ${String(draft.summarizeReceiptSchemaText || "").trim() ? "open" : ""}>
        <summary style="font-size:12px">${tr("汇总格式要求（可选 JSON：summarize_receipt_schema）", "Summary output schema (optional JSON: summarize_receipt_schema)")}</summary>
        <div class="stack-sm" style="margin-top:6px">
          <label class="field">
            <span>${tr("汇总步骤回执结构校验 summarize_receipt_schema（JSON 对象）", "Summary step schema validation summarize_receipt_schema (JSON object)")}</span>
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
  const en = isEn();

  if (steps.length > 1) items.push(en ? `${steps.length} steps` : `${steps.length} 个步骤`);
  if (steps.some((st) => (Array.isArray(st?.agents) ? st.agents.filter(Boolean).length : 0) > 1)) {
    items.push(tr("并行执行", "Parallel"));
  }
  const hasStepExtras = steps.some((st) => {
    const singleAg = Array.isArray(st?.agents) && st.agents.length === 1 ? agentMap.get(st.agents[0]) || null : null;
    const hasInstr = !isScriptAgent(singleAg) && Boolean(String(st?.instruction || "").trim());
    return Boolean(String(st?.name || "").trim() || hasInstr || st?.gate || String(st?.workspace || "").trim());
  });
  if (hasStepExtras && steps.length <= 1) items.push(tr("步骤细则", "Step options"));
  if (steps.some((st) => Boolean(String(st?.receiptSchemaText || "").trim()))) items.push(tr("格式校验", "Receipt schema"));
  if (steps.some((st) => Boolean(String(st?.gateRuleText || "").trim()))) items.push(tr("条件门控", "Gate rule"));
  if (
    steps.some((st) => Boolean(String(st?.model || "").trim() || String(st?.thinking_level || "").trim())) ||
    Boolean(draft?.summarizeBy && (String(draft?.summarizeModel || "").trim() || String(draft?.summarizeThinkingLevel || "").trim()))
  ) {
    items.push(tr("指定模型", "Custom model"));
  }
  if (coordOn) items.push(tr("负责人协作", "Leader mode"));
  if (draft?.triggerMode !== "event" && draft?.check?.enabled) items.push(tr("数据源检查", "Pre-check"));
  if (!coordOn && String(draft?.summarizeBy || "").trim()) items.push(tr("收尾汇总", "Summary step"));
  if (!coordOn && String(draft?.summarizeBy || "").trim() && String(draft?.summarizeWorkspace || "").trim()) {
    items.push(tr("收尾工作区", "Summary workspace"));
  }
  if (!coordOn && String(draft?.summarizeBy || "").trim() && String(draft?.summarizeReceiptSchemaText || "").trim()) {
    items.push(tr("汇总格式校验", "Summary schema"));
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
    items.push(hasBark ? tr("条件提醒（含 Bark）", "Conditional alert (Bark)") : tr("条件提醒", "Conditional alert"));
  }
  if (draft?.timezone && String(draft.timezone).trim() && String(draft.timezone).trim() !== defaultTz) {
    items.push(tr("自定义时区", "Custom timezone"));
  }
  if (String(draft?.timeoutSec || "").trim()) items.push(tr("自定义超时", "Custom timeout"));

  return {
    items,
    summaryText: items.length
      ? (en ? `Enabled: ${items.join(", ")}` : `已启用：${items.join("、")}`)
      : tr("默认单步、仅出错提醒、无数据源检查（按需展开）", "Single step, errors-only alerts, no pre-check (expand as needed)"),
  };
}

// 问题 3「谁来做」：单步时直接渲染助手选择与快捷命令参数（必填项就地展示）；多步时仅展示摘要，避免重复 DOM 控件。
export function renderHubWhoSection(draft, agents = [], _devices = []) {
  void _devices;
  const steps = Array.isArray(draft?.steps) && draft.steps.length ? draft.steps : [makeEmptyStep()];
  const sortedAgents = sortAgentsForDisplay(agents);
  const agentMap = new Map(sortedAgents.map((a) => [a.id, a]));
  const en = isEn();

  if (steps.length > 1) {
    const names = steps.map((st, idx) => {
      const ids = (Array.isArray(st?.agents) ? st.agents : []).map(String).filter(Boolean);
      if (!ids.length) return en ? `Step ${idx + 1} (unset)` : `第 ${idx + 1} 步(未选)`;
      return ids.map((id) => agentDisplayName(agentMap.get(id) || { id }, id)).join("+");
    });
    const sumBy = !draft?.coordinator?.enabled ? String(draft?.summarizeBy || "").trim() : "";
    if (sumBy) names.push(`${agentDisplayName(agentMap.get(sumBy) || { id: sumBy }, sumBy)}${tr("(收尾)", " (Summary)")}`);
    const wsIssue = findFirstWorkspaceIssue(draft, agentMap);
    return `
      <div class="auto-who-summary" data-sch-who-multi>
        <div style="min-width:0;flex:1">
          <strong>${en ? `${steps.length} steps configured` : `当前已配置 ${steps.length} 个步骤`}</strong>
          <div class="muted" style="font-size:12px;margin-top:2px;overflow-wrap:anywhere">${escapeHtml(names.join(" → "))}</div>
          ${wsIssue ? `<div class="agent-limit-note is-warning" style="font-size:11px;margin-top:4px" data-sch-who-ws-warn>${escapeHtml(wsIssue.message)}</div>` : ""}
        </div>
        <button type="button" class="btn btn-secondary btn-sm" data-sch-open-adv="${wsIssue?.section === "summarize" ? "summarize" : "steps"}">${wsIssue?.section === "summarize" ? tr("去选收尾目录", "Select Summary Folder") : tr("调整步骤", "Edit Steps")}</button>
      </div>
    `;
  }

  const st = steps[0];
  const selectedIds = Array.isArray(st?.agents) ? st.agents : [];
  const sumWsIssue = (() => {
    const coordOn = Boolean(draft?.coordinator?.enabled);
    if (coordOn || !String(draft?.summarizeBy || "").trim()) return null;
    const sumPolicy = resolveSummarizeWorkspacePolicy(draft, agentMap);
    const err = validateWorkspacePolicyValue(sumPolicy, draft?.summarizeWorkspace || "", {
      stepLabel: tr("收尾汇总", "Summary step"),
    });
    return err ? { section: "summarize", message: err } : null;
  })();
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
        emptyHtml: `<div class="error-banner">${tr("暂无可用的 Agent，请先接入或恢复 Agent。", "No agents available. Add or resume an agent first.")}</div>`,
      })}
      <div class="tag-subtle ${selectedIds.length > 1 ? "" : "hidden"}" data-sch-step-parallel-hint="0" style="align-self:flex-start">
        ${tr("自动并行 ×", "Parallel ×")}${selectedIds.length}
      </div>
      <div data-sch-step-workspace-slot="0">
        ${renderStepWorkspaceHtml(0, st, agentMap)}
      </div>
      ${
        sumWsIssue
          ? `<div class="row-between" style="gap:8px;flex-wrap:wrap" data-sch-who-sum-ws-warn>
              <div class="agent-limit-note is-warning" style="font-size:11px;flex:1;min-width:180px">${escapeHtml(sumWsIssue.message)}</div>
              <button type="button" class="btn btn-secondary btn-sm" data-sch-open-adv="summarize">${tr("去选收尾目录", "Select Summary Folder")}</button>
            </div>`
          : ""
      }
      <div data-sch-step-inputs-slot="0">
        ${renderStepScriptInputsHtml(0, st, agentMap)}
      </div>
    </div>
  `;
}

// 高级区「步骤与模型」：单步时只渲染第 1 步扩展项（零重复控件）；多步时渲染完整步骤编辑器。
export function renderHubStepExtrasOrFullEditor(draft, agents = [], devices = []) {
  const steps = Array.isArray(draft?.steps) && draft.steps.length ? draft.steps : [makeEmptyStep()];
  if (steps.length > 1) {
    return renderHubStepsEditor(draft, agents, devices);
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
  const en = isEn();

  return `
    <div class="stack-sm" data-sch-steps-editor>
      <div class="row-between" style="flex-wrap:wrap;gap:8px">
        <span class="muted" style="font-size:12px">${
          coordOn
            ? tr("负责人异步协作模式（由第 1 步总管自行拆分）", "Leader autonomous mode (Step 1 leader delegates tasks)")
            : tr("当前为单步任务；如需多步协作、指定模型或校验回执格式可在此配置", "Single-step task; configure multi-step workflows, custom models, or receipt schemas here")
        }</span>
      </div>

      <label class="field">
        <span>${tr("步骤名称（选填）", "Step name (optional)")}</span>
        <input type="text" data-sch-step-name="0" value="${escapeHtml(st.name ? localizeHubSystemText(st.name) : "")}" placeholder="${tr("例如：搜集资料", "e.g. Gather info")}" />
      </label>

      <div data-sch-step-model-slot="0">
        ${renderStepModelThinkingHtml(0, st, agentMap)}
      </div>

      <label class="field ${isSingleScript ? "hidden" : ""}">
        <span>${tr("补充指令（选填，留空直接使用上方任务目标）", "Extra instructions (optional; uses task goal above if blank)")}</span>
        <input type="text" data-sch-step-instr="0" value="${escapeHtml(st.instruction || "")}" placeholder="${tr("本步额外说明（选填）", "Additional notes for this step (optional)")}" />
      </label>

      ${
        hasSummarize
          ? `<label class="row" style="font-size:12px;gap:6px;cursor:pointer">
              <input type="checkbox" data-sch-step-gate="0" ${st.gate ? "checked" : ""} />
              <span class="muted">${tr("检查关卡（需明确放行才进入收尾汇总）", "Check gate (requires explicit pass before summary)")}</span>
            </label>`
          : ""
      }

      <details class="adv-details" data-sch-step-adv="0" ${hasStepAdv ? "open" : ""}>
        <summary style="font-size:12px">${tr("步骤契约与门控条件（可选 JSON：receipt_schema", "Step schema & gate rule (optional JSON: receipt_schema")}${showGateRule ? " / gate_rule" : ""}${tr("）", ")")}</summary>
        <div class="stack-sm" style="margin-top:8px">
          <label class="field">
            <span>${tr("回执结构校验 receipt_schema（JSON 对象；AI 工具启用 data 门控/提醒时必填，快捷命令可留空）", "Receipt schema validation receipt_schema (JSON object; required for data gate/notify rules on AI agents, optional for quick scripts)")}</span>
            <textarea class="mono" rows="3" data-sch-step-schema="0" placeholder='{"type":"object","required":["need_checkin","reason"],"properties":{"need_checkin":{"type":"boolean"},"reason":{"type":"string"}}}'>${escapeHtml(st.receiptSchemaText || "")}</textarea>
          </label>
          ${
            showGateRule
              ? `<label class="field">
                  <span>${tr("条件门控 gate_rule（JSON 对象，不满足则早退跳过后续步骤）", "Conditional gate gate_rule (JSON object; skips remaining steps if not matched)")}</span>
                  <textarea class="mono" rows="2" data-sch-step-gate-rule="0" placeholder='{"source":"data","field":"need_checkin","op":"eq","value":true}'>${escapeHtml(st.gateRuleText || "")}</textarea>
                </label>`
              : ""
          }
        </div>
      </details>

      <div class="row-between ${coordOn ? "hidden" : ""}" style="flex-wrap:wrap;gap:8px;padding-top:2px" data-sch-add-step-row>
        <button type="button" class="btn btn-secondary btn-sm" data-sch-add-step>${tr("+ 添加一步（升级为多步）", "+ Add Step (Multi-step)")}</button>
        <span class="muted" style="font-size:11px">${en ? `1/${MAX_HUB_SCHEDULE_STEPS} steps` : `当前 1/${MAX_HUB_SCHEDULE_STEPS} 步`}</span>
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
  const en = isEn();
  return `
    <div class="auto-notify-quick" data-sch-notify-quick-box>
      <input type="checkbox" class="hidden" data-sch-notify-enabled ${enabled ? "checked" : ""} aria-hidden="true" tabindex="-1" />
      <div class="seg-control" role="tablist" style="flex-wrap:wrap">
        <button type="button" class="seg-btn ${notifyMode === "errors_only" ? "active" : ""}" data-sch-notify-mode="errors_only">${tr("仅出错提醒", "Errors Only")}</button>
        <button type="button" class="seg-btn ${notifyMode === "always" ? "active" : ""}" data-sch-notify-mode="always">${tr("每次完成都提醒", "Every Run")}</button>
        <button type="button" class="seg-btn ${notifyMode === "receipt" ? "active" : ""}" data-sch-notify-mode="receipt">${tr("按回执自动提醒", "From Receipt")}</button>
        <button type="button" class="seg-btn ${notifyMode === "rule" ? "active" : ""}" data-sch-notify-mode="rule">${tr("条件提醒", "Conditional")}</button>
      </div>
      ${
        notifyMode === "errors_only"
          ? `<div class="muted" style="font-size:11px">${tr("仅在执行失败或异常暂停时通知你，正常完成保持静默。", "Notifies only on failure or error pause; stays silent on normal completion.")}</div>`
          : notifyMode === "always"
            ? `<div class="muted" style="font-size:11px">${tr("每次正常完成或出错都会通知你并附带结果入口；早退静默不打扰。", "Notifies on every completion or failure with a direct link to the result; stays silent on early exit.")}</div>`
            : notifyMode === "receipt"
              ? `<div class="muted" style="font-size:11px">${
                  en
                    ? 'Reads <span class="mono">receipt.data.notify</span> to decide whether to notify and its urgency — ideal for quick scripts and multi-branch alerts.'
                    : '读取回执中的 <span class="mono">receipt.data.notify</span> 决定是否推送及紧急度，适合快捷命令与多分支分级提醒。'
                }</div>`
              : `<div class="auto-notify-rule-hint">
                  <span style="min-width:0;flex:1;overflow-wrap:anywhere">${
                    en
                      ? `Conditional rule active: <strong class="mono">${escapeHtml(formatNotifyRuleSummary(draft))}</strong> (preserved when renaming)`
                      : `已配置条件提醒：<strong class="mono">${escapeHtml(formatNotifyRuleSummary(draft))}</strong>（不会因改名被覆盖）`
                  }</span>
                  <button type="button" class="btn btn-secondary btn-sm" data-sch-open-adv="notify">${tr("调整条件", "Edit Rule")}</button>
                </div>`
      }
      ${
        notifyMode === "rule" && draft?.legacyNotifyArrayTruncated
          ? `<div class="muted" style="font-size:11px;color:var(--warn,#b45309)" data-sch-legacy-notify-warn>${tr("检测到旧版多分支通知规则，当前仅保留首条；保存后其余分支不会保留，多分支提醒请改用「按回执自动提醒」。", "Legacy multi-branch notify rules detected; only the first rule is kept and others will be dropped on save. Use \"From Receipt\" for multi-branch alerts.")}</div>`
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
    const curModeLabel =
      notifyMode === "always"
        ? tr("每次完成都提醒", "Every Run")
        : notifyMode === "receipt"
          ? tr("按回执自动提醒", "From Receipt")
          : tr("仅出错提醒", "Errors Only");
    return `
      <div class="row-between" style="gap:8px;flex-wrap:wrap">
        <span class="muted" style="font-size:12px">${
          isEn()
            ? `Current mode is "${curModeLabel}"; single conditional rule is not enabled.`
            : `当前为「${curModeLabel}」，未启用单条条件规则。`
        }</span>
        <button type="button" class="btn btn-secondary btn-sm" data-sch-notify-mode="rule">${tr("启用单条条件规则", "Enable Conditional Rule")}</button>
      </div>
    `;
  }

  return `
    <div class="stack-sm" data-sch-notify-body>
      ${
        draft?.legacyNotifyArrayTruncated
          ? `<div class="muted" style="font-size:11px;color:var(--warn,#b45309)" data-sch-legacy-notify-warn>${tr("检测到旧版多分支通知规则，当前仅保留首条；保存后其余分支不会保留，多分支提醒请改用「按回执自动提醒」。", "Legacy multi-branch notify rules detected; only the first rule is kept and others will be dropped on save. Use \"From Receipt\" for multi-branch alerts.")}</div>`
          : ""
      }
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px">
        <label class="field">
          <span>${tr("检查来源", "Source")}</span>
          <select data-sch-notify-field="source">
            <option value="data" ${!isTextSource ? "selected" : ""}>${tr("结构化回执 (receipt.data)", "Structured receipt (receipt.data)")}</option>
            <option value="text" ${isTextSource ? "selected" : ""}>${tr("回执正文 (receipt.text)", "Receipt text (receipt.text)")}</option>
          </select>
        </label>
        ${
          showFieldInput
            ? `<label class="field">
                <span>${tr("字段路径（选填，留空检查根值）", "Field path (optional; checks root value if blank)")}</span>
                <input type="text" class="mono" data-sch-notify-field="field" value="${escapeHtml(nr.field || "")}" placeholder="need_checkin" />
              </label>`
            : ""
        }
        <label class="field">
          <span>${tr("判断条件", "Condition")}</span>
          <select data-sch-notify-field="op">
            ${getNotifyOpOptions().map(
              (o) => `<option value="${o.id}" ${opVal === o.id ? "selected" : ""}>${escapeHtml(o.label)}</option>`
            ).join("")}
          </select>
        </label>
        ${
          showValueInput
            ? `<label class="field">
                <span>${tr("对比值", "Compare value")}</span>
                <input type="text" class="mono" data-sch-notify-field="valueText" value="${escapeHtml(nr.valueText ?? "")}" placeholder="${tr("true / 1 / 异常", "true / 1 / alert")}" />
              </label>`
            : ""
        }
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:10px">
        <label class="field">
          <span>${tr("多目标匹配模式", "Multi-target match mode")}</span>
          <select data-sch-notify-field="mode">
            <option value="any" ${nr.mode !== "all" ? "selected" : ""}>${tr("任一完成即提醒 (any)", "Notify if any matches (any)")}</option>
            <option value="all" ${nr.mode === "all" ? "selected" : ""}>${tr("全部完成均命中才提醒 (all)", "Notify only if all match (all)")}</option>
          </select>
        </label>
        <label class="field">
          <span>${tr("推送标题（选填）", "Notification title (optional)")}</span>
          <input type="text" data-sch-notify-field="title" value="${escapeHtml(nr.title || "")}" placeholder="${tr("例如：⚠️ 打卡提醒", "e.g. ⚠️ Check-in Reminder")}" />
        </label>
        <label class="field">
          <span>${tr("摘要取自 data 字段（选填）", "Message from data field (optional)")}</span>
          <input type="text" class="mono" data-sch-notify-field="messageField" value="${escapeHtml(nr.messageField || "")}" placeholder="reason" />
        </label>
      </div>
      <details class="adv-details" data-sch-notify-bark-adv ${barkLevel || barkCall || hasBarkAdv ? "open" : ""}>
        <summary style="font-size:11px">${tr("Bark 提醒参数（可选）", "Bark notification options (optional)")}</summary>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin-top:8px;align-items:end">
          <label class="field">
            <span>${tr("提醒级别", "Alert level")}</span>
            <select data-sch-notify-bark="level">
              ${getBarkLevelOptions().map(
                (opt) => `<option value="${opt.id}" ${barkLevel === opt.id ? "selected" : ""}>${escapeHtml(opt.label)}</option>`
              ).join("")}
            </select>
          </label>
          <label class="field">
            <span>${tr("通知分组 (group)", "Group (group)")}</span>
            <input type="text" data-sch-notify-bark="group" value="${escapeHtml(barkGroup)}" placeholder="${tr("例如：打卡", "e.g. Check-in")}" maxlength="48" />
          </label>
          <label class="field">
            <span>${tr("铃声 (sound)", "Sound (sound)")}</span>
            <input type="text" class="mono" data-sch-notify-bark="sound" value="${escapeHtml(barkSound)}" placeholder="${tr("例如：alarm", "e.g. alarm")}" maxlength="48" />
          </label>
          <label class="field">
            <span>${tr("音量 (0-10)", "Volume (0–10)")}</span>
            <input type="number" min="0" max="10" step="1" data-sch-notify-bark="volume" value="${escapeHtml(barkVolume)}" placeholder="${tr("默认", "Default")}" />
          </label>
          <label class="row" style="gap:6px;font-size:12px;cursor:pointer;padding-bottom:6px">
            <input type="checkbox" data-sch-notify-bark="call" ${barkCall ? "checked" : ""} />
            <span>${tr("持续响铃 (call)", "Repeat ringtone (call)")}</span>
          </label>
        </div>
      </details>
    </div>
  `;
}

export function renderHubAdvancedWorkspace(draft, { agents = [], devices = [], isCreate = false } = {}) {
  const { summaryText } = summarizeHubAdvancedConfig(draft, agents);
  const secs = draft?.advSections || {};
  const isEvent = draft?.triggerMode === "event";
  const { eligible: coordEligible } = resolveScheduleCoordinatorEligibility(draft, agents);
  const coordOn = Boolean(draft?.coordinator?.enabled && coordEligible);
  const notifyRuleOn = resolveEffectiveNotifyMode(draft) === "rule";
  const stepsCount = Array.isArray(draft?.steps) ? draft.steps.length : 1;
  const en = isEn();

  return `
    <details class="auto-adv-root" data-sch-adv-root ${draft?.advOpen ? "open" : ""}>
      <summary>
        <span>${tr("高级设置", "Advanced Settings")}</span>
        <span class="auto-adv-summary-text" data-sch-adv-summary>${escapeHtml(summaryText)}</span>
      </summary>
      <div class="auto-adv-body">
        <details class="auto-adv-sub" data-sch-adv-section="steps" ${secs.steps ? "open" : ""}>
          <summary>
            <span>${tr("步骤、模型与格式要求", "Steps, Models & Schemas")}</span>
            <span class="muted" style="font-size:11px;font-weight:400">${stepsCount > 1 ? (en ? `${stepsCount} steps` : `${stepsCount} 个步骤`) : tr("单步扩展 / 升级多步", "Single-step options / Multi-step")}</span>
          </summary>
          <div class="auto-adv-sub-body" data-sch-steps-slot>
            ${renderHubStepExtrasOrFullEditor(draft, agents, devices)}
          </div>
        </details>

        <details class="auto-adv-sub ${coordEligible ? "" : "hidden"}" data-sch-adv-section="coordinator" data-sch-coord-section ${secs.coordinator ? "open" : ""}>
          <summary>
            <span>${tr("负责人自主协作", "Leader Autonomous Mode")}</span>
            <span class="muted" style="font-size:11px;font-weight:400">${coordOn ? tr("已启用", "Enabled") : tr("按需开启", "Optional")}</span>
          </summary>
          <div class="auto-adv-sub-body" data-sch-coordinator-slot>
            ${renderHubCoordinatorSection(draft, agents)}
          </div>
        </details>

        <details class="auto-adv-sub ${isEvent ? "hidden" : ""}" data-sch-adv-section="check" data-sch-check-section ${secs.check ? "open" : ""}>
          <summary>
            <span>${tr("数据源检查（执行前巡检）", "Pre-check Data Source")}</span>
            <span class="muted" style="font-size:11px;font-weight:400">${draft?.check?.enabled ? tr("已启用", "Enabled") : tr("未启用", "Off")}</span>
          </summary>
          <div class="auto-adv-sub-body" data-sch-check-slot>
            ${renderHubCheckSection(draft)}
          </div>
        </details>

        <details class="auto-adv-sub ${coordOn ? "hidden" : ""}" data-sch-adv-section="summarize" data-sch-summarize-section ${secs.summarize ? "open" : ""}>
          <summary>
            <span>${tr("收尾汇总与汇总格式", "Final Summary & Schema")}</span>
            <span class="muted" style="font-size:11px;font-weight:400">${!coordOn && draft?.summarizeBy ? tr("已启用", "Enabled") : tr("未启用", "Off")}</span>
          </summary>
          <div class="auto-adv-sub-body" data-sch-summarize-slot>
            ${renderHubSummarizeSection(draft, agents)}
          </div>
        </details>

        <details class="auto-adv-sub" data-sch-adv-section="notify" ${secs.notify ? "open" : ""}>
          <summary>
            <span>${tr("条件提醒规则与 Bark 参数", "Conditional Rule & Bark Options")}</span>
            <span class="muted" style="font-size:11px;font-weight:400">${notifyRuleOn ? tr("已启用", "Enabled") : tr("未启用", "Off")}</span>
          </summary>
          <div class="auto-adv-sub-body" data-sch-notify-details-slot>
            ${renderHubNotifyRuleDetails(draft)}
          </div>
        </details>

        <details class="auto-adv-sub" data-sch-adv-section="runtime" ${secs.runtime ? "open" : ""}>
          <summary>
            <span>${tr("时区与超时", "Timezone & Timeout")}</span>
            <span class="muted" style="font-size:11px;font-weight:400">${escapeHtml(draft?.timezone || resolveHubTimezone())}${draft?.timeoutSec ? ` · ${escapeHtml(draft.timeoutSec)}s` : ""}</span>
          </summary>
          <div class="auto-adv-sub-body">
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px">
              <label class="field">
                <span>${tr("时区", "Timezone")}</span>
                <input type="text" name="timezone" data-sch-adv="timezone" value="${escapeHtml(draft.timezone)}" />
              </label>
              <label class="field">
                <span>${tr("超时时间（秒，10~3600，留空用默认）", "Timeout (seconds, 10–3600; blank for default)")}</span>
                <input type="number" name="timeout_sec" data-sch-adv="timeoutSec" min="10" max="3600" value="${escapeHtml(draft.timeoutSec)}" placeholder="${tr("默认 600", "Default 600")}" />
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

  if (msg.includes("任务目标") || msg.includes("task goal")) {
    return { message: msg, openAdvRoot: false, section: "", details: [], fieldSelector: "[data-sch-goal-input]" };
  }
  if (
    msg.includes("事件触发器代号") ||
    msg.includes("同代号的中台任务") ||
    msg.includes("Event trigger ID") ||
    msg.includes("same ID")
  ) {
    return { message: msg, openAdvRoot: false, section: "", details: [], fieldSelector: "[data-sch-event-id]" };
  }
  if (msg.includes("防抖等待秒数") || msg.includes("Debounce delay")) {
    return { message: msg, openAdvRoot: false, section: "event", details: ["[data-sch-event-adv]"], fieldSelector: '[data-sch-trigger-field="debounceSec"]' };
  }
  if (msg.includes("去重窗口秒数") || msg.includes("Deduplication window")) {
    return { message: msg, openAdvRoot: false, section: "event", details: ["[data-sch-event-adv]"], fieldSelector: '[data-sch-trigger-field="dedupWindowSec"]' };
  }
  if (msg.includes("最长等待秒数") || msg.includes("Max wait time")) {
    return { message: msg, openAdvRoot: false, section: "event", details: ["[data-sch-event-adv]"], fieldSelector: '[data-sch-trigger-field="maxWaitSec"]' };
  }
  if (msg.includes("Cron") || msg.includes("执行周期") || msg.includes("schedule interval")) {
    return { message: msg, openAdvRoot: false, section: "", details: [], fieldSelector: "[data-sch-raw-cron]" };
  }
  const stepSchemaM = /第\s*(\d+)\s*步\s*receipt_schema/.exec(msg) || /Step\s*(\d+)\s*receipt_schema/i.exec(msg);
  if (stepSchemaM) {
    const idx = Math.max(0, Number(stepSchemaM[1]) - 1);
    return openSec("steps", [`[data-sch-step-adv="${idx}"]`], `[data-sch-step-schema="${idx}"]`);
  }
  const stepGateM = /第\s*(\d+)\s*步\s*gate_rule/.exec(msg) || /Step\s*(\d+)\s*gate_rule/i.exec(msg);
  if (stepGateM) {
    const idx = Math.max(0, Number(stepGateM[1]) - 1);
    return openSec("steps", [`[data-sch-step-adv="${idx}"]`], `[data-sch-step-gate-rule="${idx}"]`);
  }
  const stepParamM = /第\s*(\d+)\s*步参数「([^」]+)」/.exec(msg) || /Step\s*(\d+)\s*parameter\s*"([^"]+)"/i.exec(msg);
  if (stepParamM) {
    const idx = Math.max(0, Number(stepParamM[1]) - 1);
    const paramName = stepParamM[2];
    const inWho = idx === 0 && stepsCount <= 1;
    return inWho
      ? { message: msg, openAdvRoot: false, section: "", details: [], fieldSelector: `[data-sch-step-input="${idx}"][data-sch-input-name="${paramName}"]` }
      : openSec("steps", [], `[data-sch-step-input="${idx}"][data-sch-input-name="${paramName}"]`);
  }
  const stepAgentM = /第\s*(\d+)\s*步请至少选择/.exec(msg) || /Step\s*(\d+)\s*requires at least/i.exec(msg);
  if (stepAgentM) {
    const idx = Math.max(0, Number(stepAgentM[1]) - 1);
    return idx === 0 && stepsCount <= 1
      ? { message: msg, openAdvRoot: false, section: "", details: [], fieldSelector: '[data-sch-step-agent="0"]' }
      : openSec("steps", [], `[data-sch-step-agent="${idx}"]`);
  }
  const sumWsM =
    /(收尾汇总|收尾助手).*(工作区|授权目录|授权不可用)/.test(msg) ||
    /Summary step.*(workspace|authorized folder|Authorization)/i.test(msg);
  if (sumWsM) {
    return openSec("summarize", [], "[data-sch-summarize-workspace]");
  }
  const stepWsM =
    /第\s*(\d+)\s*步.*(工作区|授权目录|没有共同的可用目录名|无法共享同一目录|授权不可用)/.exec(msg) ||
    /Step\s*(\d+).*(workspace|authorized folder|folder name in common|separate steps|Authorization)/i.exec(msg);
  if (stepWsM) {
    const idx = Math.max(0, Number(stepWsM[1]) - 1);
    return idx === 0 && stepsCount <= 1
      ? { message: msg, openAdvRoot: false, section: "", details: [], fieldSelector: '[data-sch-step-workspace="0"]' }
      : openSec("steps", [], `[data-sch-step-workspace="${idx}"]`);
  }
  if (msg.includes("执行步骤") || msg.includes("execution step")) {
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
  if (msg.includes("最多自动唤醒轮次") || msg.includes("Max auto-wakeup rounds")) {
    return openSec("coordinator", ["[data-sch-coord-adv-wrap] details"], "[data-sch-coord-max-rounds]");
  }
  if (msg.includes("累计子任务上限") || msg.includes("Max total subtasks")) {
    return openSec("coordinator", ["[data-sch-coord-adv-wrap] details"], "[data-sch-coord-max-subtasks]");
  }
  if (
    msg.includes("负责人自主拆解协作") ||
    msg.includes("白名单") ||
    msg.includes("allowlisted") ||
    msg.includes("autonomous leader")
  ) {
    return openSec("coordinator", ["[data-sch-coord-adv-wrap] details"], "[data-sch-coord-allowed]");
  }
  if (msg.includes("GitHub 仓库名") || msg.includes("GitHub repository")) {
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
  const checkParamM = /前置检查引用了参数\s*([A-Za-z0-9_.-]+)/.exec(msg) || /Pre-check references parameter\s*([A-Za-z0-9_.-]+)/i.exec(msg);
  if (checkParamM) {
    return openSec("check", [], `[data-sch-check-param="${checkParamM[1]}"]`);
  }
  if (msg.includes("超时时间") || msg.includes("Timeout must be")) {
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
  if (!target && loc.fieldSelector === "[data-sch-summarize-workspace]") {
    target = root?.querySelector?.("[data-sch-summarize-by]");
  }
  if (!target && /^\[data-sch-step-workspace="(\d+)"\]$/.test(loc.fieldSelector)) {
    const idx = /^\[data-sch-step-workspace="(\d+)"\]$/.exec(loc.fieldSelector)[1];
    target = root?.querySelector?.(`[data-sch-step-agent="${idx}"]`);
  }
  target?.focus?.();
  return true;
}

export function renderHubNotifyRuleSection(draft) {
  return `
    <div class="summarize-box" data-sch-notify-box>
      <div class="row-between" style="gap:8px;flex-wrap:wrap;margin-bottom:6px">
        <span style="font-size:12px;font-weight:600">${tr("完成推送策略", "Completion Notification Policy")}</span>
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
      <summary>${tr("高级选项（时区 / 超时）", "Advanced Options (Timezone / Timeout)")}</summary>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px;margin-top:8px">
        <label class="field">
          <span>${tr("时区", "Timezone")}</span>
          <input type="text" name="timezone" data-sch-adv="timezone" value="${escapeHtml(draft.timezone)}" />
        </label>
        <label class="field">
          <span>${tr("超时时间（秒，留空用默认）", "Timeout (seconds, blank for default)")}</span>
          <input type="number" name="timeout_sec" data-sch-adv="timeoutSec" min="10" max="3600" value="${escapeHtml(draft.timeoutSec)}" placeholder="${tr("默认 600", "Default 600")}" />
        </label>
      </div>
    </details>
  `;
}

export function bindHubFormEvents(root, draft, { agents = [], devices = [], isCreate = false } = {}) {
  if (!root || typeof root.querySelector !== "function") return;

  const updatePreviewOnly = () => {
    const previewEl = root.querySelector("[data-sch-preview-text]");
    if (!previewEl) return;
    const cronCfg = humanToCron(draft.human);
    const tz = String(draft.timezone || resolveHubTimezone()).trim() || resolveHubTimezone();
    const txt = previewNextRunText(cronCfg, tz);
    previewEl.classList?.toggle?.("is-err", txt === "Cron 表达式格式有误" || txt === "Invalid Cron expression");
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
      stepsSummary.textContent = cnt > 1 ? (isEn() ? `${cnt} steps` : `${cnt} 个步骤`) : tr("单步扩展 / 升级多步", "Single-step options / Multi-step");
    }
    const checkSummary = root.querySelector('[data-sch-adv-section="check"] > summary .muted');
    if (checkSummary) {
      checkSummary.textContent = draft?.check?.enabled ? tr("已启用", "Enabled") : tr("未启用", "Off");
    }
    const coordSummary = root.querySelector('[data-sch-adv-section="coordinator"] > summary .muted');
    if (coordSummary) {
      coordSummary.textContent = coordOn ? tr("已启用", "Enabled") : tr("按需开启", "Optional");
    }
    const sumSummary = root.querySelector('[data-sch-adv-section="summarize"] > summary .muted');
    if (sumSummary) {
      sumSummary.textContent = !coordOn && draft?.summarizeBy ? tr("已启用", "Enabled") : tr("未启用", "Off");
    }
    const notifySummary = root.querySelector('[data-sch-adv-section="notify"] > summary .muted');
    if (notifySummary) {
      notifySummary.textContent = resolveEffectiveNotifyMode(draft) === "rule" ? tr("已启用", "Enabled") : tr("未启用", "Off");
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
            ? (nextMode === "event" ? tr("创建事件触发器", "Create Event Trigger") : tr("开启定时任务", "Create Automation"))
            : tr("保存修改", "Save Changes");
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
      if (tEl && !tEl.disabled) {
        const nextThinking = String(tEl.value || "").trim();
        if (nextThinking !== SAVED_THINKING_CONFLICT_VALUE) st.thinking_level = nextThinking;
      }
      const wsEl = root.querySelector(`[data-sch-step-workspace="${idx}"]`);
      if (wsEl) st.workspace = String(wsEl.value || "").trim();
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
        ? tr("无需收尾（由下方通知规则自动提醒）", "No summary (notified by rule below)")
        : tr("无需收尾（静默完成，仅出错提醒）", "No summary (silent on success, alert on error)");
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

  const syncWhoMultiWarning = () => {
    const whoSlot = root.querySelector("[data-sch-who-slot]");
    if (!whoSlot || (draft.steps || []).length <= 1) return;
    whoSlot.innerHTML = renderHubWhoSection(draft, effectiveAgents, devices);
    bindOpenAdvButtons(whoSlot);
  };

  const bindOneStepWorkspaceEvents = (idx) => {
    root.querySelector(`[data-sch-step-workspace="${idx}"]`)?.addEventListener("change", (e) => {
      if (draft.steps[idx]) draft.steps[idx].workspace = String(e.target.value || "").trim();
      syncWhoMultiWarning();
      syncAdvSummary();
    });
  };

  const bindSummarizeWorkspaceEvents = () => {
    root.querySelector("[data-sch-summarize-workspace]")?.addEventListener("change", (e) => {
      draft.summarizeWorkspace = String(e.target.value || "").trim();
      syncWhoMultiWarning();
      syncAdvSummary();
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
      thinkingLabel: tr("收尾思考等级（可选）", "Summary thinking level (optional)"),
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
        showToast(tr("负责人自主协作仅支持 1 步且仅选 1 位总管，已自动切回常规步骤模式", "Autonomous leader mode only supports 1 step with 1 leader; switched back to standard steps"));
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
      revealHubFormValidationError(root, draft, tr("最多自动唤醒轮次必须是 2 到 20 之间的整数", "Max auto-wakeup rounds must be an integer between 2 and 20"));
    });
    root.querySelector("[data-sch-coord-max-subtasks]")?.addEventListener("input", (e) => {
      if (!draft.coordinator) draft.coordinator = { enabled: true, maxRounds: 8, maxSubtasks: 12, allowedAgents: [] };
      draft.coordinator.maxSubtasks = e.target.value;
    });
    root.querySelector("[data-sch-coord-max-subtasks]")?.addEventListener("invalid", () => {
      revealHubFormValidationError(root, draft, tr("累计子任务上限必须是 1 到 50 之间的整数", "Max total subtasks must be an integer between 1 and 50"));
    });
    root.querySelector("[data-sch-coord-wake-on-progress]")?.addEventListener("change", (e) => {
      if (!draft.coordinator) draft.coordinator = { enabled: true, maxRounds: 8, maxSubtasks: 12, allowedAgents: [] };
      draft.coordinator.wakeOnProgress = Boolean(e.target.checked);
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
        const nextWsPolicy = resolveStepWorkspacePolicy(st, agentMap);
        if (
          !nextAgents.length ||
          (nextWsPolicy.mode !== "preserved_unknown" &&
            (nextWsPolicy.automatic ||
              nextWsPolicy.blocked ||
              nextWsPolicy.mode === "hidden" ||
              (st.workspace && !nextWsPolicy.workspaces.includes(st.workspace))))
        ) {
          st.workspace = "";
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
          hintEl.textContent = `${tr("自动并行 ×", "Parallel ×")}${nextAgents.length}`;
          hintEl.classList?.toggle?.("hidden", nextAgents.length <= 1);
        }
        const wsSlot = root.querySelector(`[data-sch-step-workspace-slot="${idx}"]`);
        if (wsSlot) {
          wsSlot.innerHTML = renderStepWorkspaceHtml(idx, draft.steps[idx], agentMap);
          bindOneStepWorkspaceEvents(idx);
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
      bindOneStepWorkspaceEvents(0);
      bindOneStepInputsEvents(0);
    }
  };

  const rerenderWhoSection = () => {
    const whoSlot = root.querySelector("[data-sch-who-slot]");
    if (!whoSlot) return;
    whoSlot.innerHTML = renderHubWhoSection(draft, effectiveAgents, devices);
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
        ? renderHubStepExtrasOrFullEditor(draft, effectiveAgents, devices)
        : renderHubStepsEditor(draft, effectiveAgents, devices);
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
        bindOneStepWorkspaceEvents(idx);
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
          revealHubFormValidationError(root, draft, tr("notify_rule.bark.volume 必须是 0 到 10 之间的整数", "notify_rule.bark.volume must be an integer between 0 and 10"));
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
  bindSummarizeWorkspaceEvents();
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
      draft.summarizeWorkspace = "";
    }
    root.querySelector("[data-sch-summarize-prompt-wrap]")?.classList?.toggle?.("hidden", !draft.summarizeBy);
    root.querySelector("[data-sch-summarize-adv]")?.classList?.toggle?.("hidden", !draft.summarizeBy);
    const sumWsSlot = root.querySelector("[data-sch-summarize-workspace-slot]");
    if (sumWsSlot) {
      sumWsSlot.classList?.toggle?.("hidden", !draft.summarizeBy);
      sumWsSlot.innerHTML = renderSummarizeWorkspaceHtml(draft, agentMap);
      bindSummarizeWorkspaceEvents();
    }
    const sumSlot = root.querySelector("[data-sch-summarize-model-slot]");
    if (sumSlot) {
      sumSlot.classList?.toggle?.("hidden", !draft.summarizeBy);
      sumSlot.innerHTML = renderSummarizeModelSlotHtml(draft, agentMap);
      bindSummarizeModelEvents();
    }
    // 切换收尾人会改变最后一步是否存在后续步骤，同步刷新步骤门禁勾选框显示
    syncStepsFromDom();
    rerenderStepsEditor();
    syncWhoMultiWarning();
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
        revealHubFormValidationError(root, draft, tr("超时时间必须是 10 到 3600 之间的整数秒", "Timeout must be an integer between 10 and 3600 seconds"));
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
  const en = isEn();
  if (!rawInputText && !allStepsPureScript) {
    throw new Error(tr("请填写具体要执行的任务目标", "Please enter a task goal"));
  }
  const isEvent = draft.triggerMode === "event";
  const inputText =
    rawInputText ||
    String(draft.name || "").trim() ||
    (isEvent ? tr("事件触发快捷命令", "Event-triggered quick script") : tr("定时快捷命令", "Scheduled quick script"));
  let cronCfg = null;
  let eventTriggerCfg = null;
  let customEventId = "";

  if (isEvent) {
    if (isCreate) {
      customEventId = String(draft.eventId || "").trim();
      if (customEventId && !/^[A-Za-z0-9._-]+$/.test(customEventId)) {
        throw new Error(tr("事件触发器代号仅允许字母、数字、点、下划线和连字符", "Event trigger ID may only contain letters, digits, dots, underscores, and hyphens"));
      }
      if (
        customEventId &&
        (store.state?.schedules || []).some((s) => s && s.driver === "hub" && String(s.id || "") === customEventId)
      ) {
        throw new Error(
          en
            ? `A hub automation with the same ID "${customEventId}" already exists. Choose another ID or edit the existing one.`
            : `已存在同代号的中台任务「${customEventId}」，请更换触发器英文代号或直接编辑原任务`
        );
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
      throw new Error(tr("请填写有效的执行周期或 Cron 表达式", "Please enter a valid schedule interval or Cron expression"));
    }
  }

  const rawSteps = Array.isArray(draft.steps) ? draft.steps : [];
  if (!rawSteps.length) throw new Error(tr("请至少保留 1 个执行步骤", "At least 1 execution step is required"));
  if (rawSteps.length > MAX_HUB_SCHEDULE_STEPS) {
    throw new Error(
      en
        ? `At most ${MAX_HUB_SCHEDULE_STEPS} execution steps are supported`
        : `最多支持 ${MAX_HUB_SCHEDULE_STEPS} 个执行步骤`
    );
  }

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
    if (!stepAgents.length) {
      throw new Error(en ? `Step ${idx + 1} requires at least 1 agent` : `第 ${idx + 1} 步请至少选择 1 位执行 Agent`);
    }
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
    const wsPolicy = resolveStepWorkspacePolicy({ ...st, agents: stepAgents, workspace: stepWorkspace }, agentsMap);
    const wsErr = validateWorkspacePolicyValue(wsPolicy, stepWorkspace, {
      stepLabel: en ? `Step ${idx + 1}` : `第 ${idx + 1} 步`,
    });
    if (wsErr) {
      throw new Error(wsErr);
    }
    const stepReceiptSchema = parseOptionalJsonObject(
      st?.receiptSchemaText,
      en ? `Step ${idx + 1} receipt_schema` : `第 ${idx + 1} 步 receipt_schema`
    );
    const stepGateRule = parseOptionalJsonObject(
      st?.gateRuleText,
      en ? `Step ${idx + 1} gate_rule` : `第 ${idx + 1} 步 gate_rule`
    );
    let stepInputs = null;
    if (isSingle && st?.inputs && typeof st.inputs === "object" && !Array.isArray(st.inputs)) {
      const cleanedInputs = {};
      const singleAg = agentsMap.get(stepAgents[0]) || null;
      const schema = singleAg?.args_schema && typeof singleAg.args_schema === "object" ? singleAg.args_schema : {};
      for (const [pName, pVal] of Object.entries(st.inputs)) {
        if (pName === "__proto__" || pName === "prototype" || pName === "constructor" || pVal === undefined) continue;
        if (pVal && typeof pVal === "object" && !Array.isArray(pVal) && Object.prototype.hasOwnProperty.call(pVal, "$from")) {
          const refStr = String(pVal.$from ?? "").trim();
          if (!refStr) {
            throw new Error(
              en
                ? `Step ${idx + 1} parameter "${pName}" $from reference cannot be empty`
                : `第 ${idx + 1} 步参数「${pName}」$from 引用路径不能为空`
            );
          }
          cleanedInputs[pName] = { $from: refStr };
          continue;
        }
        const spec = schema[pName];
        if (spec && (spec.type === "integer" || spec.type === "number") && typeof pVal === "string") {
          const trimmed = pVal.trim();
          if (trimmed === "") continue;
          const n = Number(trimmed);
          if (!Number.isFinite(n) || (spec.type === "integer" && !Number.isInteger(n))) {
            throw new Error(
              en
                ? `Step ${idx + 1} parameter "${pName}" must be ${spec.type === "integer" ? "an integer" : "a number"}`
                : `第 ${idx + 1} 步参数「${pName}」必须是${spec.type === "integer" ? "整数" : "数字"}`
            );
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
    throw new Error(tr("启用负责人异步协作时，仅支持 1 个步骤且仅选择 1 位负责人 Agent", "Autonomous leader mode only supports 1 step with 1 leader agent"));
  }

  const name =
    String(draft.name || "").trim() ||
    inputText.replace(/\s+/g, " ").slice(0, 22) ||
    (isEvent ? tr("事件触发任务", "Event Automation") : tr("定时任务", "Scheduled Task"));
  const sumPrompt = String(draft.summarizePrompt || "").trim();
  const sumModel = sumBy ? String(draft.summarizeModel || "").trim() : "";
  const sumThinking = sumBy ? resolveAllowedStepThinking(sumBy, sumModel, draft.summarizeThinkingLevel) : "";
  const sumWorkspace = sumBy ? String(draft.summarizeWorkspace || "").trim() : "";
  if (sumBy) {
    const sumWsPolicy = resolveSummarizeWorkspacePolicy({ ...draft, summarizeBy: sumBy, summarizeWorkspace: sumWorkspace }, agentsMap);
    const sumWsErr = validateWorkspacePolicyValue(sumWsPolicy, sumWorkspace, {
      stepLabel: tr("收尾汇总", "Summary step"),
    });
    if (sumWsErr) {
      throw new Error(sumWsErr);
    }
  }
  const sumSchema = sumBy
    ? parseOptionalJsonObject(draft.summarizeReceiptSchemaText, tr("收尾步骤 summarize_receipt_schema", "Summary step summarize_receipt_schema"))
    : null;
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
    ...(sumBy && sumWorkspace ? { summarize_workspace: sumWorkspace } : {}),
    ...(sumBy && sumSchema ? { summarize_receipt_schema: sumSchema } : {}),
    title: `${isEvent ? tr("[事件]", "[Event]") : tr("[定时]", "[Scheduled]")} ${name}`,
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
        throw new Error(tr("notify_rule.bark.volume 必须是 0 到 10 之间的整数", "notify_rule.bark.volume must be an integer between 0 and 10"));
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
          ? tr("同时开启「事件推送触发」与「负责人自主拆解协作」时，请至少勾选 1 位允许总管调用的白名单 Agent", "When combining Event Trigger with autonomous leader mode, select at least 1 allowlisted agent")
          : tr("同时开启「执行前检查数据源」与「负责人自主拆解协作」时，请至少勾选 1 位允许总管调用的 Agent", "When combining Pre-check Data Source with autonomous leader mode, select at least 1 allowlisted agent")
      );
    }
    const preservedDeadlineSec =
      Number.isInteger(Number(draft.coordinator.deadlineSec)) && Number(draft.coordinator.deadlineSec) >= 60
        ? Number(draft.coordinator.deadlineSec)
        : null;
    const preservedWakePolicy =
      typeof draft.coordinator.wakePolicy === "string" &&
      ["all", "on_blocker", "any_first"].includes(draft.coordinator.wakePolicy)
        ? draft.coordinator.wakePolicy
        : "";
    const preservedWakeOnFailure =
      typeof draft.coordinator.wakeOnFailure === "boolean" ? draft.coordinator.wakeOnFailure : null;
    const rawPreservedProactive = draft.coordinator.maxProactiveWakes;
    const preservedMaxProactiveWakes =
      rawPreservedProactive !== undefined &&
      rawPreservedProactive !== null &&
      rawPreservedProactive !== "" &&
      Number.isInteger(Number(rawPreservedProactive)) &&
      Number(rawPreservedProactive) >= 0 &&
      Number(rawPreservedProactive) <= 20
        ? Number(rawPreservedProactive)
        : null;
    taskTemplate.coordinator = {
      enabled: true,
      max_rounds: maxRounds,
      max_subtasks: maxSubtasks,
      ...(allowedAgents.length ? { allowed_agents: allowedAgents } : {}),
      ...(preservedDeadlineSec ? { deadline_sec: preservedDeadlineSec } : {}),
      ...(preservedWakePolicy ? { wake_policy: preservedWakePolicy } : {}),
      ...(preservedWakeOnFailure !== null ? { wake_on_failure: preservedWakeOnFailure } : {}),
      ...(preservedMaxProactiveWakes !== null ? { max_proactive_wakes: preservedMaxProactiveWakes } : {}),
      ...(draft.coordinator.wakeOnProgress ? { wake_on_progress: true } : {}),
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
        throw new Error(tr("请填写有效的 GitHub 仓库名，格式为 owner/repo（例如 backtomyfuture/a2a-hub）", "Please enter a valid GitHub repository in owner/repo format (e.g. backtomyfuture/a2a-hub)"));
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
        throw new Error(tr("自定义前置检查请填写以 https:// 开头的公网接口地址", "Custom pre-check requires a public endpoint URL starting with https://"));
      }
      const method = String(c.method || "GET").trim().toUpperCase() === "POST" ? "POST" : "GET";
      let headers;
      const rawHeaders = String(c.headersText || "").trim();
      if (rawHeaders) {
        try {
          headers = JSON.parse(rawHeaders);
        } catch {
          throw new Error(tr("前置检查 Headers 必须是合法的 JSON 对象", "Pre-check Headers must be a valid JSON object"));
        }
        if (!headers || typeof headers !== "object" || Array.isArray(headers)) {
          throw new Error(tr("前置检查 Headers 必须是 JSON 键值对象", "Pre-check Headers must be a JSON key-value object"));
        }
      }
      let body;
      const rawBody = String(c.bodyText || "").trim();
      if (method === "POST" && rawBody) {
        try {
          body = JSON.parse(rawBody);
        } catch {
          throw new Error(tr("前置检查 POST Body 必须是合法的 JSON 对象或数组", "Pre-check POST Body must be a valid JSON object or array"));
        }
        if (!body || typeof body !== "object") {
          throw new Error(tr("前置检查 POST Body 必须是 JSON 对象或数组", "Pre-check POST Body must be a JSON object or array"));
        }
      }
      const customRefs = extractCheckParamRefs([url, rawHeaders, method === "POST" ? rawBody : ""]);
      const customVals = c.customParams && typeof c.customParams === "object" ? c.customParams : {};
      for (const ref of customRefs) {
        const val = String(customVals[ref.key] ?? "").trim();
        if (!val) {
          throw new Error(
            en
              ? `Pre-check references parameter ${ref.key}; please fill in its value below`
              : `前置检查引用了参数 ${ref.key}，请在下方参数与密钥区填写对应值`
          );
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
      throw new Error(tr("超时时间必须是 10 到 3600 之间的整数秒", "Timeout must be an integer between 10 and 3600 seconds"));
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
