// 共享服务端与 CLI 零依赖国际化内核（支持简体中文 zh-CN 与英文 en）。
// 设计原则：
// 1. 零外部依赖，纯 ESM；
// 2. 无显式偏好与 Accept-Language 时默认回退 zh-CN，保障既有部署与自动化测试 100% 兼容；
// 3. 浏览器/国际客户端访问时按 ?lang > X-AH-Locale > ah_locale Cookie > AH_LOCALE > Accept-Language 自动匹配。

import path from "node:path";
import { readEnvFileCached } from "./config.mjs";

export const DEFAULT_LOCALE = "zh-CN";
export const SUPPORTED_LOCALES = Object.freeze(["zh-CN", "en"]);
export const LOCALE_COOKIE_NAME = "ah_locale";

export function normalizeLocale(raw) {
  const s = String(raw ?? "").trim().toLowerCase().replace(/_/g, "-");
  if (!s || s === "auto" || s === "default" || s === "system") return "";
  if (s === "en" || s.startsWith("en-") || s === "english") return "en";
  if (s === "zh" || s.startsWith("zh-") || s === "cn" || s === "chinese") return "zh-CN";
  return "";
}

export function isEnLocale(locale) {
  return normalizeLocale(locale) === "en";
}

export function pickLocaleText(locale, zh, en) {
  return isEnLocale(locale) ? en : zh;
}

export function parseAcceptLanguage(header) {
  const raw = String(header || "").trim();
  if (!raw) return "";
  const items = [];
  let idx = 0;
  for (const part of raw.split(",")) {
    const seg = part.trim();
    if (!seg) continue;
    const [rawTag, ...params] = seg.split(";").map((x) => x.trim());
    const tag = String(rawTag || "").toLowerCase();
    if (!tag || tag === "*") continue;
    let q = 1;
    for (const p of params) {
      const m = /^q=([0-9.]+)$/i.exec(p);
      if (m) {
        const parsed = Number(m[1]);
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    if (q <= 0) continue;
    items.push({ tag, q, idx: idx++ });
  }
  if (!items.length) return "";
  items.sort((a, b) => (b.q !== a.q ? b.q - a.q : a.idx - b.idx));

  // 先看用户最偏好的语言是否明确命中支持列表；若首位为其他非中文语种（如 ja/fr/de），
  // 英文作为国际通用语言优先呈现，除非在列表中明确出现更高或同权的 zh。
  for (const item of items) {
    const matched = normalizeLocale(item.tag);
    if (matched) return matched;
  }
  return "en";
}

function readCookieMap(req) {
  const raw = String(req?.headers?.cookie || "");
  if (!raw) return {};
  const out = {};
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

export function resolveConfiguredHubLocale({ env = null, configDir = null, processEnv = null } = {}) {
  const procVal = normalizeLocale(processEnv?.AH_LOCALE);
  if (procVal) return procVal;
  if (configDir) {
    try {
      const fileEnv = readEnvFileCached(path.join(configDir, "app.env"));
      const fileVal = normalizeLocale(fileEnv?.AH_LOCALE);
      if (fileVal) return fileVal;
    } catch {}
  }
  const envVal = normalizeLocale(env?.AH_LOCALE);
  if (envVal) return envVal;
  return "";
}

export function resolveHubLocale({ env = null, configDir = null, processEnv = null } = {}) {
  return resolveConfiguredHubLocale({ env, configDir, processEnv }) || DEFAULT_LOCALE;
}

export function resolveRequestLocale(req, { url = null, env = null, configDir = null, processEnv = null } = {}) {
  const queryLang = normalizeLocale(url?.searchParams?.get("lang"));
  if (queryLang) return queryLang;

  const headerLang = normalizeLocale(req?.headers?.["x-ah-locale"]);
  if (headerLang) return headerLang;

  const cookies = readCookieMap(req);
  const cookieLang = normalizeLocale(cookies[LOCALE_COOKIE_NAME]);
  if (cookieLang) return cookieLang;

  const hubConfigured = resolveConfiguredHubLocale({ env, configDir, processEnv });
  if (hubConfigured) return hubConfigured;

  const acceptLang = parseAcceptLanguage(req?.headers?.["accept-language"]);
  if (acceptLang) return acceptLang;

  return DEFAULT_LOCALE;
}

export function resolveCliLocale({ flags = null, env = process.env, configDir = null } = {}) {
  const flagLang = normalizeLocale(flags?.lang);
  if (flagLang) return flagLang;
  const envLang = normalizeLocale(env?.AH_LOCALE);
  if (envLang) return envLang;
  if (configDir) {
    try {
      const fileEnv = readEnvFileCached(path.join(configDir, "app.env"));
      const fileLang = normalizeLocale(fileEnv?.AH_LOCALE);
      if (fileLang) return fileLang;
    } catch {}
  }
  return DEFAULT_LOCALE;
}

export function buildLocaleCookieHeader(req, locale, { secure = null } = {}) {
  const norm = normalizeLocale(locale) || DEFAULT_LOCALE;
  const parts = [
    `${LOCALE_COOKIE_NAME}=${encodeURIComponent(norm)}`,
    "Path=/",
    "SameSite=Lax",
    "Max-Age=31536000",
  ];
  const isHttps =
    secure !== null
      ? Boolean(secure)
      : Boolean(
          req?.socket?.encrypted ||
            String(req?.headers?.["x-forwarded-proto"] || "")
              .split(",")[0]
              .trim()
              .toLowerCase() === "https"
        );
  if (isHttps) parts.push("Secure");
  return parts.join("; ");
}

function localizeZhAgo(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (s === "从未上线") return "never seen";
  if (s === "刚刚") return "just now";
  let m = /^(\d+)\s*分钟前$/.exec(s);
  if (m) return `${m[1]} min ago`;
  m = /^([0-9.]+)\s*小时前$/.exec(s);
  if (m) return `${m[1]} hr ago`;
  m = /^([0-9.]+)\s*天前$/.exec(s);
  if (m) return `${m[1]} days ago`;
  return s;
}

// 将 Hub/执行端自身生成的已知中文系统文案（审批原因、命令预览、健康告警）在英文模式下映射为英文，
// 同时原样保留用户或 Agent 撰写的自由文本，不破坏既有中文持久化格式与测试契约。
export function localizeHubSystemText(raw, locale = DEFAULT_LOCALE) {
  const text = String(raw ?? "");
  if (!text || !isEnLocale(locale)) return text;

  const trimmed = text.trim();
  if (!trimmed) return text;

  // 1) 审批预检、策略、快捷命令、风险词与补答重审原因/正文
  if (trimmed === "执行前需机主签名确认") {
    return "Owner approval signature required before execution";
  }
  let m = /^执行前需机主签名确认（参数：([\s\S]+)）$/.exec(trimmed);
  if (m) return `Owner approval signature required before execution (params: ${m[1]})`;

  m = /^预检审批策略（approval_policy=([^）]+)）$/.exec(trimmed);
  if (m) return `Pre-flight approval policy (approval_policy=${m[1]})`;

  if (trimmed === "任务显式要求执行前审批（require_approval）") {
    return "Task explicitly requires pre-execution approval (require_approval)";
  }
  if (trimmed === "该任务要求执行前需机主审批（require_approval）") {
    return "This task requires owner approval before execution (require_approval)";
  }
  if (trimmed === "高危操作需要机主审批") {
    return "High-risk action requires owner approval";
  }
  if (trimmed === "任务文本或补充回复命中高危命令关键词，等待机主确认放行") {
    return "Task text or follow-up reply matched high-risk command keywords; awaiting owner approval";
  }
  m = /^发起方（([^）]+)）对需审批任务补充了新内容，需机主重新确认放行$/.exec(trimmed);
  if (m) return `Requester (${m[1]}) added new content to an approval-gated task; owner re-approval required`;

  m = /^Agent「([^」]+)」配置为执行前需机主审批$/.exec(trimmed);
  if (m) return `Agent "${m[1]}" is configured to require owner approval before execution`;

  m = /^快捷命令「([^」]+)」配置为每次执行前确认（approval_policy=([^）]+)）$/.exec(trimmed);
  if (m) return `Quick command "${m[1]}" is configured to require confirmation before every run (approval_policy=${m[2]})`;

  m = /^快捷命令「([^」]+)」配置为执行前需机主审批（无额外参数）$/.exec(trimmed);
  if (m) return `Quick command "${m[1]}" requires owner approval before execution (no extra parameters)`;

  m = /^快捷命令「([^」]+)」配置为执行前需机主审批（参数：([\s\S]+)）$/.exec(trimmed);
  if (m) return `Quick command "${m[1]}" requires owner approval before execution (params: ${m[2]})`;

  if (trimmed === "该快捷命令任务要求执行前需机主审批（无额外参数）") {
    return "This quick command task requires owner approval before execution (no extra parameters)";
  }
  m = /^该快捷命令任务要求执行前需机主审批（参数：([\s\S]+)）$/.exec(trimmed);
  if (m) return `This quick command task requires owner approval before execution (params: ${m[1]})`;

  m = /^快捷命令「([^」]+)」要求机主确认后执行（无额外参数）$/.exec(trimmed);
  if (m) return `Quick command "${m[1]}" requires owner confirmation before execution (no extra parameters)`;

  m = /^快捷命令「([^」]+)」要求机主确认后执行（参数：([\s\S]+)）$/.exec(trimmed);
  if (m) return `Quick command "${m[1]}" requires owner confirmation before execution (params: ${m[2]})`;

  m = /^本地 Worker「([^」]+)」要求机主确认后执行$/.exec(trimmed);
  if (m) return `Local worker "${m[1]}" requires owner confirmation before execution`;

  m = /^快捷命令「([^」]+)」参数：([\s\S]+)$/.exec(trimmed);
  if (m) return `Quick command "${m[1]}" params: ${m[2]}`;

  m = /^快捷命令「([^」]+)」（无额外参数）$/.exec(trimmed);
  if (m) return `Quick command "${m[1]}" (no extra parameters)`;

  m = /^快捷命令:\s*([^（]+)（无额外参数）$/.exec(trimmed);
  if (m) return `Quick command: ${m[1].trim()} (no extra parameters)`;

  m = /^参数:\s*([\s\S]+)$/.exec(trimmed);
  if (m) return `Params: ${m[1]}`;

  if (trimmed === "机主拒绝审批") return "Owner denied approval";
  m = /^飞书审批（([^）]+)）$/.exec(trimmed);
  if (m) return `Feishu approval (${m[1]})`;
  if (trimmed === "超时自动拒绝" || trimmed === "审批超时自动拒绝") {
    return "Automatically denied after approval timeout";
  }

  m = /^已中断上一轮，正在按补充要求继续（不代表助手已采纳）。(?:（方式：([a-z0-9_]+)）)?$/.exec(trimmed);
  if (m) {
    return m[1]
      ? `Interrupted the previous round and continuing with your updated instructions (does not mean the assistant has adopted them yet). (via: ${m[1]})`
      : "Interrupted the previous round and continuing with your updated instructions (does not mean the assistant has adopted them yet).";
  }

  m = /^实质进展触发提前唤醒负责人（第 (\d+)\/(\d+) 次 · 轮次 ([A-Za-z0-9._-]+)）· 执行方自报摘要：([\s\S]+)$/.exec(trimmed);
  if (m) {
    return `Substantive progress woke leader early (${m[1]}/${m[2]} · turn ${m[3]}) · Worker-reported summary: ${m[4]}`;
  }

  // PR 1 严格 Claude/Codex 失败安全双语文案（零自由文本外泄）
  const EXACT_CLI_FAIL_EN = {
    "CLI 输出不是合法的 JSONL 事件流，未交付任何内容。": "CLI output is not a valid JSONL event stream; no content was delivered.",
    "CLI 输出不是合法的 JSON 对象，未交付任何内容。": "CLI output is not valid JSON; no content was delivered.",
    "CLI 输出包含损坏的终态事件，未交付任何内容。": "CLI output contained a corrupted terminal event; no content was delivered.",
    "CLI 输出包含超长帧，流已不可信，未交付任何内容。": "CLI output contained an oversized frame; the stream is untrusted and no content was delivered.",
    "CLI 输出混杂了不兼容的协议终帧，未交付任何内容。": "CLI output mixed incompatible protocol terminal frames; no content was delivered.",
    "CLI 在轮次结束后才返回终稿，未交付任何内容。": "CLI emitted final output after the turn had already completed; no content was delivered.",
    "CLI 开启了新轮次但未正常结束，未交付任何内容。": "CLI started a new turn without completing it; no content was delivered.",
    "CLI 未返回主会话成功终帧，未交付任何内容。": "CLI did not return a primary session success terminal frame; no content was delivered.",
    "CLI 未返回有效的最终结果正文，未交付任何内容。": "CLI did not return valid final result text; no content was delivered.",
    "执行失败（未返回具体错误详情）": "Execution failed (no error details returned).",
    "上游 AI 服务暂时不可用": "Upstream AI service is temporarily unavailable.",
    "CLI 执行超时": "CLI execution timed out.",
    "连接中断，任务可能已执行。请先核对结果，再决定是否重试": "Connection interrupted; the task may have already executed. Check the result before deciding to retry.",
    "task_lease_expired: 连接中断，任务可能已执行。请先核对结果，再决定是否重试": "task_lease_expired: Connection interrupted; the task may have already executed. Check the result before deciding to retry.",
  };
  if (EXACT_CLI_FAIL_EN[trimmed]) return EXACT_CLI_FAIL_EN[trimmed];
  m = /^上游 AI 服务暂时不可用（([^）]+)）$/.exec(trimmed);
  if (m) return `Upstream AI service is temporarily unavailable (${m[1]}).`;
  m = /^stdin 写入中断（([A-Z0-9_]+)）$/.exec(trimmed);
  if (m) return `stdin write interrupted (${m[1]}).`;
  m = /^CLI 执行超时（(SIG[A-Z0-9]+)）$/.exec(trimmed);
  if (m) return `CLI execution timed out (${m[1]}).`;
  m = /^CLI 执行被信号中断（(SIG[A-Z0-9]+)）$/.exec(trimmed);
  if (m) return `CLI execution terminated by signal (${m[1]}).`;
  m = /^CLI 执行失败（exit_code=(-?\d+)）$/.exec(trimmed);
  if (m) return `CLI execution failed (exit_code=${m[1]}).`;
  m = /^额度已用完(?:（([^）]+)）)?，预计 ([^ ]+ [^ ]+) 恢复$/.exec(trimmed);
  if (m) return m[1] ? `Quota exhausted (${m[1]}), expected to reset at ${m[2]}.` : `Quota exhausted, expected to reset at ${m[2]}.`;
  m = /^额度已用完(?:（([^）]+)）)?，请等待额度重置或切换其他模型$/.exec(trimmed);
  if (m) return m[1] ? `Quota exhausted (${m[1]}), please wait for reset or switch models.` : "Quota exhausted; please wait for reset or switch models.";
  m = /^请求太频繁，暂时被限流(?:（([^）]+)）)?，预计 ([^ ]+ [^ ]+) 恢复$/.exec(trimmed);
  if (m) return m[1] ? `Rate limited (${m[1]}), expected to reset at ${m[2]}.` : `Rate limited, expected to reset at ${m[2]}.`;
  m = /^请求太频繁，暂时被限流(?:（([^）]+)）)?，请稍后再试$/.exec(trimmed);
  if (m) return m[1] ? `Rate limited (${m[1]}), please try again later.` : "Rate limited; please try again later.";
  m = /^登录或授权已过期(?:（([^）]+)）)?，需重新登录$/.exec(trimmed);
  if (m) return m[1] ? `Authentication expired (${m[1]}); please sign in again.` : "Authentication expired; please sign in again.";

  m = /^(Claude Code|Codex CLI|CLI)(?: \(#(\d+)\))? 登录状态：(已登录|需登录|暂无法确认)(?:[（；。][\s\S]*)?$/.exec(trimmed);
  if (m) {
    const [, rawLabel, rawSlot, zhStatus] = m;
    const slotNum = rawSlot ? Number(rawSlot) : 0;
    const slotSuffix = Number.isInteger(slotNum) && slotNum >= 2 && slotNum <= 50 ? ` (#${slotNum})` : "";
    const label = `${rawLabel}${slotSuffix}`;
    if (zhStatus === "已登录") {
      return `${label} login status: Signed in (signed-in status does not guarantee available quota).`;
    }
    if (zhStatus === "需登录") {
      const hint = rawLabel === "Claude Code"
        ? "Run `claude auth login` in a local terminal"
        : rawLabel === "Codex CLI"
          ? "Run `codex login` in a local terminal"
          : "Sign in again in a local terminal and retry";
      return `${label} login status: Sign-in required. ${hint} (signed-in status does not guarantee available quota).`;
    }
    const hint = rawLabel === "Claude Code"
      ? "Check that the local CLI supports `auth status` and retry in a local terminal"
      : rawLabel === "Codex CLI"
        ? "Check that the local CLI supports `login status` and retry in a local terminal"
        : "Check login status in a local terminal";
    return `${label} login status: Unable to confirm. ${hint} (signed-in status does not guarantee available quota).`;
  }

  // 2) Hub 健康监控告警原因
  m = /^电脑设备「([^」]+)」已失联（上次心跳：([^）]+)）$/.exec(trimmed);
  if (m) return `Device "${m[1]}" is offline (last heartbeat: ${localizeZhAgo(m[2])})`;

  m = /^主调度 Leader「([^」]+)」已失联（上次活跃：([^）]+)）$/.exec(trimmed);
  if (m) return `Leader "${m[1]}" is offline (last active: ${localizeZhAgo(m[2])})`;

  m = /^(共 (\d+) 个任务（最早「([^」]+)」）|任务)(失败重试后重新排队|已排队) (\d+) 分钟，([\s\S]+)$/.exec(trimmed);
  if (m) {
    const [, prefix, countStr, oldestTitle, stage, waitMin, tail] = m;
    const headEn = prefix === "任务"
      ? (stage === "失败重试后重新排队" ? `Task re-queued after retry for ${waitMin}m` : `Task queued for ${waitMin}m`)
      : (stage === "失败重试后重新排队"
          ? `${countStr} tasks (oldest "${oldestTitle}") re-queued after retry for ${waitMin}m`
          : `${countStr} tasks (oldest "${oldestTitle}") queued for ${waitMin}m`);
    let tailEn = tail;
    let tm = /^所属电脑「([^」]+)」尚未上线连接，任务无法认领$/.exec(tail);
    if (tm) {
      tailEn = `host computer "${tm[1]}" has never connected, so it cannot be claimed`;
    } else if ((tm = /^(.+?) 当前已离线（上次活跃：([^）]+)），排队中任务无法认领，可在控制台一键取消或改派$/.exec(tail))) {
      tailEn = `${tm[1]} is offline (last active: ${localizeZhAgo(tm[2])}); queued tasks cannot be claimed (cancel or reassign in console)`;
    } else if ((tm = /^(.+?) 当前在线但有其他任务正在执行，队列出现积压$/.exec(tail))) {
      tailEn = `${tm[1]} is online but busy with other tasks, causing a queue backlog`;
    } else if ((tm = /^仍未被 (.+?) 认领，请检查目标节点是否在线$/.exec(tail))) {
      tailEn = `still unclaimed by ${tm[1]}; check whether the target agent is online`;
    }
    return `${headEn}: ${tailEn}`;
  }

  // 3) 定时任务 / 事件触发派发失败、超时漏报与排队丢弃原因
  m = /^事件派发失败\(已放弃本条事件，共尝试(\d+)次\):\s*([\s\S]+)$/.exec(trimmed);
  if (m) return `Event dispatch failed (dropped after ${m[1]} attempts): ${localizeHubSystemText(m[2], locale)}`;

  m = /^事件派发失败\(第(\d+)次，(\d+)秒后重试\):\s*([\s\S]+)$/.exec(trimmed);
  if (m) return `Event dispatch failed (attempt ${m[1]}, retrying in ${m[2]}s): ${localizeHubSystemText(m[3], locale)}`;

  m = /^派发失败\(已重试(\d+)次，跳过本轮\):\s*([\s\S]+)$/.exec(trimmed);
  if (m) return `Dispatch failed (retried ${m[1]} times, skipped this cycle): ${localizeHubSystemText(m[2], locale)}`;

  m = /^派发失败\(第(\d+)次，待重试\):\s*([\s\S]+)$/.exec(trimmed);
  if (m) return `Dispatch failed (attempt ${m[1]}, pending retry): ${localizeHubSystemText(m[2], locale)}`;

  m = /^已超过预期完成窗口 (\d+) 分钟未收到状态上报（排期:\s*([^）]+)）$/.exec(trimmed);
  if (m) {
    const rawSched = m[2].trim();
    const schedEn = /^每 (\d+) 分钟$/.test(rawSched)
      ? rawSched.replace(/^每 (\d+) 分钟$/, "every $1m")
      : rawSched;
    return `Missed expected completion window by ${m[1]} min without status report (schedule: ${schedEn})`;
  }

  m = /^等待上轮流程超时（active_run=([^）]+)），共丢弃 (\d+) 条事件$/.exec(trimmed);
  if (m) return `Timed out waiting for previous run (active_run=${m[1]}); dropped ${m[2]} events`;

  m = /^等待上轮流程超时（active_run=([^）]+)），已丢弃事件$/.exec(trimmed);
  if (m) return `Timed out waiting for previous run (active_run=${m[1]}); event dropped`;

  // 4) 派前目标校验、模型/工作区校验、步骤门控与通用派发异常（支持可选「第 N 步（名称） · 」前缀）
  const standaloneStepName = localizeZhStepName(trimmed, { onlyKnown: true });
  if (standaloneStepName) return standaloneStepName;

  m = /^步骤「([^」]+)」所有执行 Agent 已暂停，本轮跳过$/.exec(trimmed);
  if (m) {
    const names = m[1].split("、").map((s) => localizeZhStepName(s.trim())).join(", ");
    return `Step "${names}" skipped this cycle because all target agents are paused`;
  }

  m = /^第\s*(\d+)\s*步「([^」]+)」确定性门控未通过（([\s\S]+)），已暂停等待介入$/.exec(trimmed);
  if (m) {
    return `Step ${m[1]} (${localizeZhStepName(m[2])}) failed deterministic gate (${m[3]}); paused for intervention`;
  }

  m = /^第\s*(\d+)\s*步「([^」]+)」检查关卡未收到明确放行\/停止判定 flow_action（([^）]+)），已拦截后续步骤以防误执行$/.exec(trimmed);
  if (m) {
    return `Step ${m[1]} (${localizeZhStepName(m[2])}) gate received no explicit flow_action (${m[3].replace(/、/g, ", ")}); blocked subsequent steps`;
  }

  m = /^第\s*(\d+)\s*步「([^」]+)」判定无需继续：([\s\S]+)$/.exec(trimmed);
  if (m) return `Step ${m[1]} (${localizeZhStepName(m[2])}) stopped early: ${m[3]}`;

  m = /^第\s*(\d+)\s*步「([^」]+)」判定无需继续$/.exec(trimmed);
  if (m) return `Step ${m[1]} (${localizeZhStepName(m[2])}) stopped early`;

  // T3 可信文件夹明细告警
  m = /^第\s*(\d+)\s*项不是有效的 JSON 对象$/.exec(trimmed);
  if (m) return `Entry #${m[1]} is not a valid JSON object`;
  m = /^第\s*(\d+)\s*项缺少必填别名 name$/.exec(trimmed);
  if (m) return `Entry #${m[1]} is missing required alias "name"`;
  m = /^第\s*(\d+)\s*项别名不合法 \(([^)]+)\):\s*([\s\S]+)$/.exec(trimmed);
  if (m) return `Entry #${m[1]} has invalid alias (${m[2]}): ${localizeZhWorkspaceDetail(m[3])}`;
  m = /^第\s*(\d+)\s*项「([^」]+)」存在大小写不敏感重名冲突（冲突位置:\s*([^）]+)），同名项已全部跳过$/.exec(trimmed);
  if (m) return `Entry #${m[1]} "${m[2]}" has a case-insensitive duplicate alias conflict (positions: ${m[3]}); all duplicates skipped`;
  m = /^第\s*(\d+)\s*项「([^」]+)」([\s\S]+)$/.exec(trimmed);
  if (m) return `Entry #${m[1]} "${m[2]}": ${localizeZhWorkspaceDetail(m[3])}`;

  // Hub 通知审计与系统标题（a2a-hub · ...、[定时调度] ...、[事件] ... 及尾随默认步骤名）
  if (HUB_NOTIFY_TITLES_EN[trimmed]) return HUB_NOTIFY_TITLES_EN[trimmed];
  const localizedTitle = localizeZhHubTitle(trimmed);
  if (localizedTitle !== null) return localizedTitle;

  let stepPrefixEn = "";
  let bodyAfterPrefix = trimmed;
  const namedStepPrefix = /^第\s*(\d+)\s*步（([^）]+)）\s*·\s*([\s\S]+)$/.exec(trimmed);
  if (namedStepPrefix) {
    stepPrefixEn = `Step ${namedStepPrefix[1]} (${localizeZhStepName(namedStepPrefix[2])}) · `;
    bodyAfterPrefix = namedStepPrefix[3].trim();
  } else {
    const numStepPrefix = /^第\s*(\d+)\s*步\s*·\s*([\s\S]+)$/.exec(trimmed);
    if (numStepPrefix) {
      stepPrefixEn = `Step ${numStepPrefix[1]} · `;
      bodyAfterPrefix = numStepPrefix[2].trim();
    } else {
      const genericPrefix = /^([^·]+?)\s*·\s*([\s\S]+)$/.exec(trimmed);
      if (genericPrefix) {
        stepPrefixEn = `${localizeZhStepName(genericPrefix[1].trim())} · `;
        bodyAfterPrefix = genericPrefix[2].trim();
      }
    }
  }

  if (bodyAfterPrefix === "定时派发异常") return `${stepPrefixEn}Scheduled dispatch failed`;
  if (bodyAfterPrefix === "请至少指定 1 位目标 Agent") return `${stepPrefixEn}Please specify at least 1 target agent`;

  m = /^目标 Agent 不存在:\s*([\s\S]+)$/.exec(bodyAfterPrefix);
  if (m) return `${stepPrefixEn}Target agent not found: ${m[1]}`;

  m = /^控制端不可接收任务:\s*([\s\S]+)$/.exec(bodyAfterPrefix);
  if (m) return `${stepPrefixEn}Controller cannot receive tasks: ${m[1]}`;

  m = /^目标 Agent 已暂停:\s*([\s\S]+)$/.exec(bodyAfterPrefix);
  if (m) return `${stepPrefixEn}Target agent is paused: ${m[1]}`;

  m = /^目标设备已暂停:\s*([\s\S]+)$/.exec(bodyAfterPrefix);
  if (m) return `${stepPrefixEn}Target device is paused: ${m[1]}`;

  m = /^目标 Agent 配置异常，无法执行任务（([^）]+)）：([\s\S]+)$/.exec(bodyAfterPrefix);
  if (m) {
    const detail = m[2] === "本地启动命令配置异常，请联系机主在所属电脑运行 ah doctor 检查修复"
      ? "Local command configuration is invalid; ask the owner to run `ah doctor` on that computer"
      : m[2];
    return `${stepPrefixEn}Target agent configuration error (${m[1]}): ${detail}`;
  }

  m = /^非法模型参数:\s*([\s\S]+)$/.exec(bodyAfterPrefix);
  if (m) return `${stepPrefixEn}Invalid model parameter: ${m[1]}`;

  m = /^快捷命令「([^」]+)」\(([^)]+)\) 不使用 LLM 模型或思考等级，请留空 model \/ thinking_level$/.exec(bodyAfterPrefix);
  if (m) return `${stepPrefixEn}Quick command "${m[1]}" (${m[2]}) does not use an LLM model or thinking level; leave model/thinking_level empty`;

  m = /^目标 Agent「([^」]+)」\(([^)]+)\) 不支持模型「([^」]+)」，可选模型：([\s\S]+)$/.exec(bodyAfterPrefix);
  if (m) {
    const avail = m[4].replace(/、/g, ", ").replace(/ 等共 (\d+) 个$/, " ($1 total)");
    return `${stepPrefixEn}Target agent "${m[1]}" (${m[2]}) does not support model "${m[3]}"; available: ${avail}`;
  }

  m = /^目标 Agent「([^」]+)」\(([^)]+)\) 不支持([^的]+)的模型「([^」]+)」，可用模型：([\s\S]+)$/.exec(bodyAfterPrefix);
  if (m) {
    const avail = m[5]
      .replace(/；请机主在控制台修改该 Agent 默认模型或切回「跟随终端默认」，或在派单时显式指定可用模型$/, '; update this agent default model in the console or switch back to "Follow CLI default"')
      .replace(/ 等共 (\d+) 个/, " ($1 total)");
    return `${stepPrefixEn}Target agent "${m[1]}" (${m[2]}) does not support model "${m[4]}"; available: ${avail}`;
  }

  m = /^目标 Agent「([^」]+)」\(([^)]+)\) 是 T3 Code，指定思考等级时必须同时指定模型$/.exec(bodyAfterPrefix);
  if (m) return `${stepPrefixEn}Target agent "${m[1]}" (${m[2]}) is T3 Code; you must specify a model when setting a thinking level`;

  m = /^目标 Agent「([^」]+)」\(([^)]+)\) 不接受思考等级「([^」]+)」，([\s\S]+)$/.exec(bodyAfterPrefix);
  if (m) {
    const hint = m[4] === "该模型不支持思考等级"
      ? "this model does not support thinking levels"
      : m[4].replace(/^可选：/, "available: ").replace(/、/g, ", ");
    return `${stepPrefixEn}Target agent "${m[1]}" (${m[2]}) does not accept thinking level "${m[3]}"; ${hint}`;
  }

  m = /^目标 Agent「([^」]+)」\(([^)]+)\) 未上报可用工作区（([^）]+)），不能指定工作区「([^」]+)」$/.exec(bodyAfterPrefix);
  if (m) return `${stepPrefixEn}Target agent "${m[1]}" (${m[2]}) reported no available workspaces; cannot select workspace "${m[4]}"`;

  m = /^目标 Agent「([^」]+)」\(([^)]+)\) 不存在工作区「([^」]+)」，可选工作区：([\s\S]+)$/.exec(bodyAfterPrefix);
  if (m) {
    const avail = m[4].replace(/、/g, ", ").replace(/ 等共 (\d+) 个$/, " ($1 total)");
    return `${stepPrefixEn}Target agent "${m[1]}" (${m[2]}) has no workspace "${m[3]}"; available: ${avail}`;
  }

  m = /^目标 Agent「([^」]+)」\(([^)]+)\) 当前受限不可派单：([\s\S]+)$/.exec(bodyAfterPrefix);
  if (m) return `${stepPrefixEn}Target agent "${m[1]}" (${m[2]}) is currently restricted from dispatch: ${m[3]}`;

  // 5) 定时周期摘要（schedule.leader_changed 的 scheduleDesc）
  m = /^事件触发 · 防抖 (\d+)s \(v(\d+)\)$/.exec(trimmed);
  if (m) return `Event trigger · debounce ${m[1]}s (v${m[2]})`;

  m = /^事件触发 · 即时 \(v(\d+)\)$/.exec(trimmed);
  if (m) return `Event trigger · immediate (v${m[1]})`;

  const cronSuffixMatch = /^([\s\S]+?)( \([^()]+\))$/.exec(trimmed);
  const cadenceHead = cronSuffixMatch ? cronSuffixMatch[1].trim() : trimmed;
  const cadenceSuffix = cronSuffixMatch ? cronSuffixMatch[2] : "";
  const localizedCadence = localizeZhCronSummaryHead(cadenceHead);
  if (localizedCadence !== null) return `${localizedCadence}${cadenceSuffix}`;

  // 若仅有步骤前缀而内层文本为自由/英文文本，仍转换步骤前缀避免中英混排
  if (namedStepPrefix) {
    return `${stepPrefixEn}${bodyAfterPrefix}`;
  }

  return text;
}

const KNOWN_STEP_NAMES_EN = {
  执行任务: "Run task",
  多方并行执行: "Parallel execution",
  收尾汇总: "Final summary",
  汇总结果: "Summarize results",
  "HTTP 检查": "HTTP check",
  自定义多步协作: "Custom Workflow",
  深度调研与汇总: "Deep Research & Synthesis",
  软件功能开发: "Feature Development",
  多视角方案评审: "Multi-Perspective Review",
  内容创作与润色: "Content Writing & Polish",
  多方并行调研: "Parallel Research",
  综合汇总报告: "Synthesis Report",
  需求调研与技术方案: "Requirements & Technical Plan",
  界面与交互设计: "UI & Interaction Design",
  编码实现: "Implementation",
  独立测试与验收: "Independent Testing & Verification",
  多方独立评审: "Independent Reviews",
  优缺点对比与拍板建议: "Trade-off Comparison & Decision",
  素材整理与初稿撰写: "Research & First Draft",
  事实核查与润色终稿: "Fact-Check & Final Polish",
};

const HUB_NOTIFY_TITLES_EN = {
  "a2a-hub · 协作步骤出错暂停": "a2a-hub · Workflow paused on error",
  "a2a-hub · 多步协作已完成": "a2a-hub · Workflow completed",
  "a2a-hub · 协作步骤等你确认": "a2a-hub · Workflow step awaiting confirmation",
  "a2a-hub · 自动化提醒": "a2a-hub · Automation alert",
  "a2a-hub · 负责人协作已完成": "a2a-hub · Coordinated run completed",
  "a2a-hub · 负责人协作异常中止": "a2a-hub · Coordinated run failed",
  "a2a-hub · 定时任务派发失败": "a2a-hub · Scheduled dispatch failed",
  "a2a-hub · 定时任务超时未报": "a2a-hub · Schedule missed check-in",
};

function localizeZhHubTitle(trimmed) {
  let changed = false;
  let s = trimmed;
  if (s.startsWith("[定时调度] ")) {
    s = `[Scheduled] ${s.slice("[定时调度] ".length)}`;
    changed = true;
  } else if (s.startsWith("[事件触发] ")) {
    s = `[Event] ${s.slice("[事件触发] ".length)}`;
    changed = true;
  } else if (s.startsWith("[事件] ")) {
    s = `[Event] ${s.slice("[事件] ".length)}`;
    changed = true;
  }
  const sepIdx = s.lastIndexOf(" · ");
  if (sepIdx > 0) {
    const tail = s.slice(sepIdx + 3).trim();
    const mappedTail = localizeZhStepName(tail, { onlyKnown: true });
    if (mappedTail) {
      s = `${s.slice(0, sepIdx)} · ${mappedTail}`;
      changed = true;
    }
  }
  return changed ? s : null;
}

function localizeZhWorkspaceDetail(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (/[\u4e00-\u9fff]/.test(s)) {
    if (s.includes("名称") || s.includes("别名") || s.includes("子目录名")) return "invalid workspace alias format";
    if (s.includes("相对路径")) return "path must be absolute (relative paths are not allowed)";
    if (s.includes("环境变量")) return "path must not contain environment variables";
    if (s.includes("不存在")) return "directory does not exist";
    if (s.includes("不是目录")) return "path is not a directory";
    if (s.includes("符号链接") || s.includes("软链")) return "symlink target is not allowed";
    if (s.includes("根目录") || s.includes("主目录")) return "root or home directory cannot be used directly";
    return "invalid trusted folder entry";
  }
  return s;
}

function localizeZhStepName(raw, { onlyKnown = false } = {}) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (KNOWN_STEP_NAMES_EN[s]) return KNOWN_STEP_NAMES_EN[s];
  const numM = /^第\s*(\d+)\s*步$/.exec(s);
  if (numM) return `Step ${numM[1]}`;
  return onlyKnown ? "" : s;
}

const DOW_ZH_TO_EN = { 日: "Sun", 一: "Mon", 二: "Tue", 三: "Wed", 四: "Thu", 五: "Fri", 六: "Sat" };

function localizeZhCronSummaryHead(head) {
  if (head === "每天") return "Daily";
  let m = /^每 (\d+) 天$/.exec(head);
  if (m) return Number(m[1]) === 1 ? "Daily" : `Every ${m[1]} days`;
  m = /^每 (\d+) 小时$/.exec(head);
  if (m) return Number(m[1]) === 1 ? "Every hour" : `Every ${m[1]} hours`;
  m = /^每 (\d+) 分钟$/.exec(head);
  if (m) return Number(m[1]) === 1 ? "Every minute" : `Every ${m[1]} minutes`;
  m = /^每天 (\d{2}:\d{2})$/.exec(head);
  if (m) return `Daily at ${m[1]}`;
  m = /^工作日 (\d{2}:\d{2})$/.exec(head);
  if (m) return `Weekdays at ${m[1]}`;
  m = /^每周([日一二三四五六、]+) (\d{2}:\d{2})$/.exec(head);
  if (m) {
    const days = m[1].split("、").map((d) => DOW_ZH_TO_EN[d]).filter(Boolean);
    if (days.length) return `Weekly (${days.join(", ")}) at ${m[2]}`;
  }
  m = /^每月 (\d+) 日 (\d{2}:\d{2})$/.exec(head);
  if (m) return `Monthly on day ${m[1]} at ${m[2]}`;
  return null;
}

export function localizeHubEventTitle(raw, locale = DEFAULT_LOCALE) {
  const text = String(raw ?? "");
  if (!text || !isEnLocale(locale)) return text;
  const m = /^([\s\S]+?) 等 (\d+) 个任务$/.exec(text.trim());
  if (m) return `${m[1]} (${m[2]} tasks)`;
  return text;
}

const SERVER_ERROR_CODE_EN = {
  unauthorized: "Not signed in or invalid access token.",
  invalid_credentials: "Incorrect owner access token.",
  owner_only: "Owner permission required.",
  forbidden: "Permission denied.",
  not_found: "Requested resource was not found.",
  task_not_found: "Task not found.",
  agent_not_found: "Agent not found.",
  device_not_found: "Device not found.",
  invalid_state: "This task no longer requires approval or is in an incompatible state.",
  stale_request: "This approval request has been superseded by a newer request.",
  invalid_decision: "Invalid approval decision.",
  missing_reason: "Approval reason is required.",
  payload_too_large: "Request payload is too large.",
  invalid_body: "Invalid request payload.",
  invalid_output_mode: "Invalid output_mode value.",
  terminal_task: "Completed or canceled tasks cannot be modified.",
  lease_expired: "Task lease has expired; confirmation or further commands were rejected.",
  replay_confirmation_required: "Connection was interrupted and the original task may have already executed. Verify the result and pass confirm_replay=true before retrying.",
};

export function localizeHttpError(err, locale = DEFAULT_LOCALE, fallbackEn = "Internal server error") {
  const rawMsg = typeof err === "string" ? err : String(err?.message || "");
  if (!isEnLocale(locale)) return rawMsg || "服务器内部错误";
  const code = typeof err === "object" && err ? String(err.code || "").trim() : "";
  if (code && SERVER_ERROR_CODE_EN[code]) return SERVER_ERROR_CODE_EN[code];
  if (rawMsg && !/[\u4e00-\u9fff]/.test(rawMsg)) return rawMsg;
  return fallbackEn;
}
