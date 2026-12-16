// 外部机主告警通知器（飞书自定义群机器人 / Bark / Telegram / 通用 Webhook）。
// 默认仅在需要机主介入（auth-required / input-required / failed）时主动推送，避免完成态轰炸。

import { validateWebhookUrl } from "./webhooks.mjs";
import { BROWSER_USER_AGENT } from "./config.mjs";
import { BARK_CONTROL_CHARS_RE, MAX_NOTIFY_BARK_GROUP_LEN, MAX_NOTIFY_TITLE_LEN } from "./playbooks.mjs";

const COORD_TASK_SOURCES = new Set(["coordinator", "coordinator_wakeup", "coordinator_subtask"]);

// 纯文本去 Markdown（内置于 core，不反向依赖 web/markdown.js），保护标识符下划线不被剥离。
function stripMarkdownText(raw) {
  let s = String(raw ?? "").replace(/\r\n?/g, "\n").replace(/\u0000/g, "");
  if (!s.trim()) return "";
  s = s.replace(/^ {0,3}(?:`{3,}|~{3,})[^\n]*$/gm, " ");
  s = s.replace(/^ {0,3}([-*_])(?:\s*\1){2,}\s*$/gm, " ");
  s = s.replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/gm, " ");
  s = s.replace(/^ {0,3}#{1,6}\s+/gm, "");
  s = s.replace(/^ {0,3}>\s?/gm, "");
  s = s.replace(/^ {0,6}[-*+]\s+\[[ xX]\]\s+/gm, "");
  s = s.replace(/^ {0,6}(?:[-*+]|\d{1,9}[.)])\s+/gm, "");
  s = s.replace(/\|/g, " ");
  s = s.replace(/!\[([^\]\n]*)\]\([^)\s\n]+(?:\([^)\s\n]*\)[^)\s\n]*)*\)/g, "$1");
  s = s.replace(/\[([^\]\n]+)\]\([^)\s\n]+(?:\([^)\s\n]*\)[^)\s\n]*)*\)/g, "$1");
  s = s.replace(/(`+)([^\n]*?)\1/g, "$2");
  s = s.replace(/(?<!\*)\*\*\*(?!\s|\*)([^*\n]+?)(?<!\s|\*)\*\*\*(?!\*)/g, "$1");
  s = s.replace(/(?<!\*)\*\*(?!\s|\*)([^*\n]+?)(?<!\s|\*)\*\*(?!\*)/g, "$1");
  s = s.replace(/(?<![A-Za-z0-9_])__(?!\s|_)([^_\n]+?)(?<!\s|_)__(?![A-Za-z0-9_])/g, (m, inner) =>
    /^[a-z][a-z0-9]*$/.test(inner) ? m : inner
  );
  s = s.replace(/~~(?!\s|~)([^~\n]+?)(?<!\s|~)~~/g, "$1");
  s = s.replace(/(?<!\*)\*(?!\s|\*)([^*\n]+?)(?<!\s|\*)\*(?!\*)/g, "$1");
  s = s.replace(/(?<![A-Za-z0-9_])_(?!\s|_)([^_\n]+?)(?<!\s|_)_(?![A-Za-z0-9_])/g, "$1");
  return s.replace(/\s+/g, " ").trim();
}

// 推送外部通知前先做凭据脱敏，再清理 Markdown 格式符号、压平单行并截断，
// 防止 stderr 中的 Token 外发到飞书/Telegram，也避免手机推送露出裸 ** / ### / | 符号。
export function sanitizeAlertDetail(raw, maxLen = 160) {
  const redacted = String(raw || "")
    .replace(/\r\n?/g, "\n")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\bah_[A-Za-z0-9_-]+/g, "ah_[REDACTED]")
    .replace(/([?&](?:token|access_token|api_key|key|secret|password)=)[^&\s]+/gi, "$1[REDACTED]")
    .replace(/((?:token|api_key|secret|password)\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]");
  const flat = stripMarkdownText(redacted);
  if (flat.length <= maxLen) return flat;
  return `${flat.slice(0, maxLen)}…`;
}

export class ExternalNotifier {
  constructor(env = {}, { fetchFn = globalThis.fetch, hubUrlResolver = null, approvalLinkResolver = null, logger = console } = {}) {
    this.env = env;
    this.fetchFn = fetchFn;
    this.hubUrlResolver = hubUrlResolver;
    // (event) => 一次性审批链接 URL 或空串；未开启审批链接时返回空串
    this.approvalLinkResolver = approvalLinkResolver;
    this.logger = logger;
    this._dedupe = new Map();
  }

  _dispatchAlert(opts) {
    void this.sendAlert(opts)
      .then((res) => {
        if (res && Number(res.total || 0) > 0 && !res.ok) {
          this.logger?.warn?.(`[notifier] 告警推送全部通道失败 (${opts.title || opts.event?.type || "alert"})`);
        }
      })
      .catch((err) => {
        this.logger?.warn?.(`[notifier] 告警推送异常 (${opts.title || opts.event?.type || "alert"}): ${err?.message || err}`);
      });
  }

  updateEnv(nextEnv = {}) {
    this.env = { ...this.env, ...nextEnv };
  }

  _remember(key, ttlMs = 30_000) {
    const now = Date.now();
    const prev = this._dedupe.get(key);
    if (prev && now - prev < ttlMs) return false;
    this._dedupe.set(key, now);
    if (this._dedupe.size > 1000) {
      const first = this._dedupe.keys().next().value;
      if (first) this._dedupe.delete(first);
    }
    return true;
  }

  _deepLink(event) {
    const base = typeof this.hubUrlResolver === "function" ? String(this.hubUrlResolver() || "").replace(/\/+$/, "") : "";
    if (!base) return "";
    const qs = new URLSearchParams();
    if (event.contextId) qs.set("thread", event.contextId);
    if (event.taskId) qs.set("task", event.taskId);
    return `${base}/?${qs.toString()}`;
  }

  configuredChannels() {
    const e = this.env;
    return {
      feishu: Boolean(e.AH_FEISHU_WEBHOOK),
      bark: Boolean(e.AH_BARK_URL),
      telegram: Boolean(e.AH_TELEGRAM_BOT_TOKEN && e.AH_TELEGRAM_CHAT_ID),
      webhook: Boolean(e.AH_NOTIFY_WEBHOOK),
      notify_on: String(e.AH_NOTIFY_ON || "action").toLowerCase(),
    };
  }

  async sendAlert({ title, body, link = "", approvalUrl = "", bark = null, event = {} } = {}) {
    const e = this.env;
    const tasks = [];
    const textLines = [body];
    if (approvalUrl) textLines.push(`一键审批：${approvalUrl}`);
    if (link) textLines.push(`处理链接：${link}`);
    const fullText = textLines.join("\n");

    if (e.AH_FEISHU_WEBHOOK) {
      const v = validateWebhookUrl(e.AH_FEISHU_WEBHOOK);
      if (v.ok) {
        tasks.push(this._postJson(v.url, {
          msg_type: "text",
          content: { text: `【${title}】\n${fullText}` },
        }));
      } else {
        this.logger?.warn?.(`[notifier] 已跳过非法 AH_FEISHU_WEBHOOK: ${v.error || "invalid_url"}`);
      }
    }

    if (e.AH_BARK_URL) {
      const v = validateWebhookUrl(e.AH_BARK_URL);
      if (v.ok) {
        const url = v.url.replace(/\/+$/, "");
        // 手机上点通知直接打开审批确认页
        const tapUrl = approvalUrl || link;
        const barkExtras = bark && typeof bark === "object" && !Array.isArray(bark) ? bark : {};
        const groupVal =
          typeof barkExtras.group === "string" && !BARK_CONTROL_CHARS_RE.test(barkExtras.group)
            ? barkExtras.group.trim()
            : "";
        const validGroup = groupVal && groupVal.length <= MAX_NOTIFY_BARK_GROUP_LEN ? groupVal : "";
        const hasVolume =
          typeof barkExtras.volume === "number" &&
          Number.isFinite(barkExtras.volume) &&
          Number.isInteger(barkExtras.volume) &&
          barkExtras.volume >= 0 &&
          barkExtras.volume <= 10;
        tasks.push(this._postJson(url, {
          title,
          body: fullText,
          ...(tapUrl ? { url: tapUrl } : {}),
          ...(typeof barkExtras.sound === "string" && barkExtras.sound ? { sound: barkExtras.sound } : {}),
          ...(typeof barkExtras.level === "string" && barkExtras.level ? { level: barkExtras.level } : {}),
          ...(barkExtras.call === true || barkExtras.call === "1" || barkExtras.call === 1 ? { call: "1" } : {}),
          ...(validGroup ? { group: validGroup } : {}),
          ...(hasVolume ? { volume: barkExtras.volume } : {}),
        }));
      } else {
        this.logger?.warn?.(`[notifier] 已跳过非法 AH_BARK_URL: ${v.error || "invalid_url"}`);
      }
    }

    if (e.AH_TELEGRAM_BOT_TOKEN && e.AH_TELEGRAM_CHAT_ID) {
      const tgUrl = `https://api.telegram.org/bot${e.AH_TELEGRAM_BOT_TOKEN}/sendMessage`;
      tasks.push(this._postJson(tgUrl, {
        chat_id: e.AH_TELEGRAM_CHAT_ID,
        // 不用 Markdown 解析：令牌里的 "_" 和任务标题会被当成格式符，导致链接被截断或发送失败
        text: `${title}\n${fullText}`,
      }));
    }

    if (e.AH_NOTIFY_WEBHOOK) {
      const v = validateWebhookUrl(e.AH_NOTIFY_WEBHOOK);
      if (v.ok) {
        tasks.push(this._postJson(v.url, {
          title,
          body,
          link,
          ...(approvalUrl ? { approval_url: approvalUrl } : {}),
          event,
          timestamp: Date.now(),
        }));
      } else {
        this.logger?.warn?.(`[notifier] 已跳过非法 AH_NOTIFY_WEBHOOK: ${v.error || "invalid_url"}`);
      }
    }

    if (!tasks.length) return { ok: true, sent: 0 };
    const results = await Promise.allSettled(tasks);
    const okCount = results.filter((r) => r.status === "fulfilled" && r.value).length;
    return { ok: okCount > 0, sent: okCount, total: tasks.length };
  }

  async _postJson(url, payload) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    if (typeof timer.unref === "function") timer.unref();
    try {
      const res = await this.fetchFn(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": BROWSER_USER_AGENT,
        },
        body: JSON.stringify(payload),
        redirect: "manual",
        signal: controller.signal,
      });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  handleEvent(event) {
    if (!event) return;
    if (event.type === "schedule.leader_changed") {
      const dedupeKey = `schedule.leader_changed:${event.scheduleId || ""}:${event.action || ""}:${event.seq || 0}`;
      if (!this._remember(dedupeKey)) return;
      const actionVerbMap = {
        created: "新建了",
        updated: "修改了",
        paused: "暂停了",
        resumed: "恢复了",
        deleted: "删除了",
        rotated_hook_token: "轮换了事件令牌",
      };
      const verb = actionVerbMap[event.action] || "变更了";
      const base = typeof this.hubUrlResolver === "function" ? String(this.hubUrlResolver() || "").replace(/\/+$/, "") : "";
      const title =
        event.action === "rotated_hook_token"
          ? "a2a-hub · 总管轮换了事件触发器令牌"
          : `a2a-hub · 总管${verb}定时任务`;
      const actorLabel = sanitizeAlertDetail(event.actorName || event.actorId || "-", 60);
      const schLabel = sanitizeAlertDetail(event.scheduleName || event.scheduleId || "-", 80);
      const descLabel = sanitizeAlertDetail(event.scheduleDesc || "-", 120);
      const body = `总管: ${actorLabel}\n定时: ${schLabel}\n周期: ${descLabel}`;
      this._dispatchAlert({ title, body, link: base ? `${base}/` : "", event });
      return;
    }
    if (event.type === "schedule.missed") {
      const dedupeKey = `schedule.missed:${event.agentId || ""}:${event.scheduleId || ""}:${event.seq || 0}`;
      if (!this._remember(dedupeKey)) return;
      const base = typeof this.hubUrlResolver === "function" ? String(this.hubUrlResolver() || "").replace(/\/+$/, "") : "";
      const title = "a2a-hub · 定时任务超时未报";
      const detail = sanitizeAlertDetail(event.reason || "超过预期调度窗口仍未打卡或执行", 160);
      const body = `Agent: ${event.agentName || event.agentId || "-"}\n定时: ${event.scheduleName || event.scheduleId || "-"}\n详情: ${detail}`;
      this._dispatchAlert({ title, body, link: base ? `${base}/` : "", event });
      return;
    }
    if (event.type === "schedule.failed") {
      const dedupeKey = `schedule.failed:${event.agentId || ""}:${event.scheduleId || ""}:${event.seq || 0}`;
      if (!this._remember(dedupeKey)) return;
      const base = typeof this.hubUrlResolver === "function" ? String(this.hubUrlResolver() || "").replace(/\/+$/, "") : "";
      const title = "a2a-hub · 定时任务派发失败";
      const detail = sanitizeAlertDetail(event.reason || event.error || "定时派发异常", 160);
      const body = `Agent: ${event.agentName || event.agentId || "-"}\n定时: ${event.scheduleName || event.scheduleId || "-"}\n详情: ${detail}`;
      this._dispatchAlert({ title, body, link: base ? `${base}/` : "", event });
      return;
    }
    if (event.type === "workflow.confirm_required") {
      const dedupeKey = `workflow.confirm_required:${event.runId || ""}:${event.stepIndex ?? 0}:${event.seq || 0}`;
      if (!this._remember(dedupeKey)) return;
      const title = "a2a-hub · 协作步骤等你确认";
      const detail = sanitizeAlertDetail(event.summary || `第 ${(event.stepIndex ?? 0) + 1} 步已完成，等待确认进入下一步`, 160);
      const body = `协作: ${event.title || event.runId || "-"}\n步骤: ${event.stepName || `第 ${(event.stepIndex ?? 0) + 1} 步`}\n详情: ${detail}`;
      const link = this._deepLink(event);
      this._dispatchAlert({ title, body, link, event });
      return;
    }
    if (event.type === "workflow.paused_error") {
      const dedupeKey = `workflow.paused_error:${event.runId || ""}:${event.stepIndex ?? 0}:${event.seq || 0}`;
      if (!this._remember(dedupeKey)) return;
      const title = "a2a-hub · 协作步骤出错暂停";
      const detail = sanitizeAlertDetail(event.error || "某一步执行失败", 160);
      const body = `协作: ${event.title || event.runId || "-"}\n步骤: ${event.stepName || `第 ${(event.stepIndex ?? 0) + 1} 步`}\n原因: ${detail}`;
      const link = this._deepLink(event);
      const errGroupRaw = event.notify_bark?.group;
      const errGroup =
        typeof errGroupRaw === "string" && !BARK_CONTROL_CHARS_RE.test(errGroupRaw)
          ? errGroupRaw.trim()
          : "";
      const errBark = errGroup && errGroup.length <= MAX_NOTIFY_BARK_GROUP_LEN ? { group: errGroup } : null;
      this._dispatchAlert({ title, body, link, ...(errBark ? { bark: errBark } : {}), event });
      return;
    }
    if (event.type === "workflow.completed") {
      // 检查关卡主动早退属正常静默结束，即使 AH_NOTIFY_ON=all 也不打扰机主
      if (event.early_stopped === true) return;
      const mode = String(this.env.AH_NOTIFY_ON || "action").toLowerCase();
      if (mode === "off" || mode === "none") return;
      const forced = event.notify_matched === true;
      if (mode !== "all" && !forced) return;
      const dedupeKey = `workflow.completed:${event.runId || ""}:${event.seq || 0}`;
      if (!this._remember(dedupeKey)) return;
      const customTitle = forced && event.notify_title ? sanitizeAlertDetail(event.notify_title, MAX_NOTIFY_TITLE_LEN) : "";
      const title = forced
        ? (customTitle || `a2a-hub · ${sanitizeAlertDetail(event.title || "自动化提醒", 60)}`)
        : "a2a-hub · 多步协作已完成";
      const rawDetail = forced
        ? (event.notify_message || event.summary || event.title || event.runId)
        : (event.summary || event.title || event.runId);
      const detail = sanitizeAlertDetail(rawDetail, forced ? 240 : 160);
      const body = forced ? detail : `协作: ${event.title || event.runId || "-"}\n结论: ${detail}`;
      const link = this._deepLink(event);
      this._dispatchAlert({ title, body, link, ...(forced && event.notify_bark ? { bark: event.notify_bark } : {}), event });
      return;
    }
    if (event.type === "coordinator.failed" || event.type === "coordinator.wakeup_failed") {
      const dedupeKey = `${event.type}:${event.rootTaskId || ""}:${event.seq || 0}`;
      if (!this._remember(dedupeKey)) return;
      const title = "a2a-hub · 负责人协作异常中止";
      const coordLabel = sanitizeAlertDetail(event.title || event.rootTaskId || "-", 80);
      const agentLabel = sanitizeAlertDetail(event.agentName || event.agentId || "-", 60);
      const reason = sanitizeAlertDetail(event.error || event.summary || "负责人协作异常中止", 160);
      const roundLabel = Number(event.round || 1);
      const body = `协作: ${coordLabel}\n负责人: ${agentLabel}\n轮次: 第 ${roundLabel} 轮\n原因: ${reason}`;
      const link = this._deepLink({ ...event, taskId: event.taskId || event.rootTaskId });
      this._dispatchAlert({ title, body, link, event });
      return;
    }
    if (event.type === "coordinator.completed") {
      const mode = String(this.env.AH_NOTIFY_ON || "action").toLowerCase();
      if (mode === "off" || mode === "none") return;
      const forced = event.notify_matched === true;
      if (mode !== "all" && !forced) return;
      const dedupeKey = `coordinator.completed:${event.rootTaskId || ""}:${event.seq || 0}`;
      if (!this._remember(dedupeKey)) return;
      const customTitle = forced && event.notify_title ? sanitizeAlertDetail(event.notify_title, MAX_NOTIFY_TITLE_LEN) : "";
      const title = forced
        ? (customTitle || `a2a-hub · ${sanitizeAlertDetail(event.title || "自动化提醒", 60)}`)
        : "a2a-hub · 负责人协作已完成";
      const coordLabel = sanitizeAlertDetail(event.title || event.rootTaskId || "-", 80);
      const agentLabel = sanitizeAlertDetail(event.agentName || event.agentId || "-", 60);
      const rawDetail = forced
        ? (event.notify_message || event.summary || event.title || event.rootTaskId)
        : (event.summary || event.title || event.rootTaskId);
      const detail = sanitizeAlertDetail(rawDetail, forced ? 240 : 160);
      const roundLabel = Number(event.round || 1);
      const body = forced
        ? detail
        : `协作: ${coordLabel}\n负责人: ${agentLabel}\n轮次: 共 ${roundLabel} 轮\n结论: ${detail}`;
      const link = this._deepLink({ ...event, taskId: event.taskId || event.finalTaskId || event.rootTaskId });
      this._dispatchAlert({ title, body, link, ...(forced && event.notify_bark ? { bark: event.notify_bark } : {}), event });
      return;
    }
    if (event.type === "coordinator.stopped") {
      return;
    }
    if (event.type === "device.offline") {
      const dedupeKey = `device.offline:${event.deviceId || ""}`;
      if (!this._remember(dedupeKey, 300_000)) return;
      const base = typeof this.hubUrlResolver === "function" ? String(this.hubUrlResolver() || "").replace(/\/+$/, "") : "";
      const title = "a2a-hub · 电脑设备失联";
      const detail = sanitizeAlertDetail(event.reason || "设备已长时间未上报心跳", 160);
      const body = `设备: ${event.deviceName || event.deviceId || "-"}\n详情: ${detail}`;
      this._dispatchAlert({ title, body, link: base ? `${base}/` : "", event });
      return;
    }
    if (event.type === "agent.offline") {
      const dedupeKey = `agent.offline:${event.agentId || ""}`;
      if (!this._remember(dedupeKey, 300_000)) return;
      const base = typeof this.hubUrlResolver === "function" ? String(this.hubUrlResolver() || "").replace(/\/+$/, "") : "";
      const title = "a2a-hub · 主控 Leader 失联";
      const detail = sanitizeAlertDetail(event.reason || "Leader 长时间未巡检", 160);
      const body = `Agent: ${event.agentName || event.agentId || "-"}\n详情: ${detail}`;
      this._dispatchAlert({ title, body, link: base ? `${base}/` : "", event });
      return;
    }
    if (event.type === "task.orphan_submitted") {
      const dedupeKey = `task.orphan_submitted:${event.agentId || ""}:${event.taskId || ""}`;
      if (!this._remember(dedupeKey, 300_000)) return;
      const title = "a2a-hub · 任务排队超时未认领";
      const detail = sanitizeAlertDetail(event.reason || "任务长时间未被目标节点认领", 160);
      const body = `Agent: ${event.agentId || "-"}\n任务: ${event.title || event.taskId || "-"}\n详情: ${detail}`;
      this._dispatchAlert({ title, body, link: this._deepLink(event), event });
      return;
    }
    if (!event.taskId) return;
    // 属于协作流或负责人异步协作的任务终态由各自整链级事件统一推送，避免中间子任务/轮次刷屏（阻塞审批与追问照常推送）
    if ((event.type === "task.failed" || event.type === "task.completed") && (event.runId || COORD_TASK_SOURCES.has(event.source))) {
      return;
    }
    const mode = String(this.env.AH_NOTIFY_ON || "action").toLowerCase();
    const actionable = ["task.auth_required", "task.input_required", "task.failed"].includes(event.type);
    const completed = event.type === "task.completed";
    if (!actionable && !(mode === "all" && completed)) return;

    const dedupeKey = `${event.type}:${event.taskId}:${event.seq || 0}`;
    if (!this._remember(dedupeKey)) return;

    const labelMap = {
      "task.auth_required": "待审批确认",
      "task.input_required": "Agent 向你追问",
      "task.failed": "任务执行失败",
      "task.completed": "任务已完成",
    };
    const title = `a2a-hub · ${labelMap[event.type] || event.type}`;
    const rawDetail = event.prompt || event.reason || event.error || event.summary || event.title || event.taskId;
    const detail = sanitizeAlertDetail(rawDetail, 160);
    const body = `Agent: ${event.agentId || "-"}\n任务: ${event.title || event.taskId}\n详情: ${detail}`;
    const link = this._deepLink(event);
    let approvalUrl = "";
    if (event.type === "task.auth_required" && typeof this.approvalLinkResolver === "function") {
      try {
        approvalUrl = String(this.approvalLinkResolver(event) || "");
      } catch {}
    }
    this._dispatchAlert({ title, body, link, approvalUrl, event });
  }
}
