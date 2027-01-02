// Browser ESM & Node 测试同构的零依赖国际化模块（zh-CN / en）。
// 无浏览器环境（Node 单测）下默认 zh-CN，保证既有断言向后兼容；
// 真实浏览器中自动检测 ?lang > localStorage > ah_locale Cookie > Hub 默认设置 > navigator.language。

export const DEFAULT_LOCALE = "zh-CN";
export const LOCALE_STORAGE_KEY = "ah_locale";
export const LOCALE_COOKIE_NAME = "ah_locale";

let currentLocale = DEFAULT_LOCALE;
const listeners = new Set();

export function normalizeLocale(raw) {
  const s = String(raw ?? "").trim().toLowerCase().replace(/_/g, "-");
  if (!s || s === "auto" || s === "default" || s === "system") return "";
  if (s === "en" || s.startsWith("en-") || s === "english") return "en";
  if (s === "zh" || s.startsWith("zh-") || s === "cn" || s === "chinese") return "zh-CN";
  return "";
}

export function getLocale() {
  return currentLocale;
}

export function isEn(locale = currentLocale) {
  return normalizeLocale(locale) === "en";
}

export function tr(zh, en) {
  return currentLocale === "en" ? en : zh;
}

export function trFor(locale, zh, en) {
  return isEn(locale) ? en : zh;
}

function readBrowserCookie(name) {
  try {
    if (typeof document === "undefined" || !document.cookie) return "";
    for (const part of document.cookie.split(";")) {
      const idx = part.indexOf("=");
      if (idx <= 0) continue;
      if (part.slice(0, idx).trim() === name) {
        return decodeURIComponent(part.slice(idx + 1).trim());
      }
    }
  } catch {}
  return "";
}

function writeBrowserLocalePersistence(locale) {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    }
  } catch {}
  try {
    if (typeof document !== "undefined") {
      const secure = typeof location !== "undefined" && location.protocol === "https:" ? "; Secure" : "";
      document.cookie = `${LOCALE_COOKIE_NAME}=${encodeURIComponent(locale)}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
    }
  } catch {}
}

function syncDocumentLang(locale, doc = typeof document !== "undefined" ? document : null) {
  try {
    if (doc && doc.documentElement) {
      doc.documentElement.lang = locale;
      if (doc.documentElement.dataset) {
        doc.documentElement.dataset.locale = locale;
      }
    }
  } catch {}
}

function detectBrowserNavigatorLocale() {
  try {
    if (typeof window === "undefined" || typeof navigator === "undefined") return "";
    const candidates = Array.isArray(navigator.languages) && navigator.languages.length
      ? navigator.languages
      : [navigator.language || navigator.userLanguage || ""];
    let sawNonEmpty = false;
    for (const lang of candidates) {
      const s = String(lang || "").trim();
      if (!s) continue;
      sawNonEmpty = true;
      const norm = normalizeLocale(s);
      if (norm) return norm;
    }
    // 全部偏好语种均非中文/英文时，默认使用国际通用英文（与服务端 parseAcceptLanguage 保持一致）
    if (sawNonEmpty) return "en";
  } catch {}
  return "";
}

export function initLocale({ hubDefaultLocale = "" } = {}) {
  let chosen = "";
  let shouldPersist = false;

  try {
    if (typeof location !== "undefined" && location.search) {
      const qs = new URLSearchParams(location.search);
      const qLang = normalizeLocale(qs.get("lang"));
      if (qLang) {
        chosen = qLang;
        shouldPersist = true;
      }
    }
  } catch {}

  if (!chosen) {
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        const stored = normalizeLocale(window.localStorage.getItem(LOCALE_STORAGE_KEY));
        if (stored) {
          chosen = stored;
          // 同步回 Cookie，确保服务端零 JS 落地页（OAuth / 审批短链）一致
          shouldPersist = true;
        }
      }
    } catch {}
  }

  if (!chosen) {
    const fromCookie = normalizeLocale(readBrowserCookie(LOCALE_COOKIE_NAME));
    if (fromCookie) {
      chosen = fromCookie;
    }
  }

  if (!chosen) {
    const fromHub = normalizeLocale(hubDefaultLocale);
    if (fromHub) {
      chosen = fromHub;
    }
  }

  if (!chosen) {
    const fromNav = detectBrowserNavigatorLocale();
    if (fromNav) {
      chosen = fromNav;
    }
  }

  const resolved = chosen || DEFAULT_LOCALE;
  currentLocale = resolved;
  syncDocumentLang(resolved);
  if (shouldPersist) writeBrowserLocalePersistence(resolved);
  return resolved;
}

function syncUrlLangParam(locale) {
  try {
    if (typeof window === "undefined" || !window.location?.search || typeof window.history?.replaceState !== "function") {
      return;
    }
    const url = new URL(window.location.href);
    if (!url.searchParams.has("lang")) return;
    url.searchParams.delete("lang");
    const nextHref = `${url.pathname}${url.search}${url.hash}`;
    window.history.replaceState(window.history.state, "", nextHref);
  } catch {}
}

export function setLocale(nextLocale, { persist = true, notify = true } = {}) {
  const resolved = normalizeLocale(nextLocale) || DEFAULT_LOCALE;
  const changed = resolved !== currentLocale;
  currentLocale = resolved;
  syncDocumentLang(resolved);
  if (persist) {
    writeBrowserLocalePersistence(resolved);
    syncUrlLangParam(resolved);
  }
  if (notify && changed) {
    for (const fn of listeners) {
      try {
        fn(resolved);
      } catch {}
    }
  }
  return resolved;
}

export function toggleLocale() {
  return setLocale(currentLocale === "en" ? "zh-CN" : "en", { persist: true, notify: true });
}

export function onLocaleChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// 控制台 index.html 与独立 node-ui/index.html 的静态壳层文案实时同步。
export function applyStaticShellTranslations(doc = typeof document !== "undefined" ? document : null) {
  if (!doc) return;
  const en = isEn();
  syncDocumentLang(currentLocale, doc);

  // 主控制台壳层
  const mainView = doc.getElementById?.("main-view");
  if (mainView) {
    doc.title = en ? "a2a-hub · Personal Multi-Agent Hub" : "a2a-hub · 个人多 Agent 协作中台";
    const nav = doc.getElementById?.("nav-tabs");
    if (nav) nav.setAttribute("aria-label", en ? "Primary navigation" : "主导航");

    const setTabLabel = (tab, label) => {
      const btn = doc.querySelector?.(`.nav-tab[data-tab="${tab}"]`);
      if (!btn) return;
      const labelEl = btn.querySelector?.(".nav-tab-label");
      if (labelEl) {
        labelEl.textContent = label;
      } else if (btn.firstChild && btn.firstChild.nodeType === 3) {
        btn.firstChild.nodeValue = `${label} `;
      } else {
        btn.textContent = label;
      }
    };
    setTabLabel("home", en ? "Home" : "首页");
    setTabLabel("agents", en ? "Agents & Devices" : "助手与电脑");
    setTabLabel("threads", en ? "Tasks" : "任务记录");
    setTabLabel("schedules", en ? "Automations" : "自动化");

    const livePill = doc.getElementById?.("live-pill");
    if (livePill) livePill.title = en ? "Live sync status" : "实时同步连接状态";

    const themeBtn = doc.getElementById?.("btn-theme-toggle");
    if (themeBtn) themeBtn.title = en ? "Switch light / dark theme" : "切换浅色 / 深色主题";

    const langBtn = doc.getElementById?.("btn-lang-toggle");
    if (langBtn) {
      langBtn.textContent = en ? "中文" : "EN";
      langBtn.title = en ? "Switch to Simplified Chinese" : "Switch to English";
      langBtn.setAttribute("aria-label", en ? "Switch language to Chinese" : "Switch language to English");
    }

    const settingsBtn = doc.getElementById?.("btn-open-settings");
    if (settingsBtn) {
      settingsBtn.title = en ? "Notifications, language & security settings" : "通知、语言与安全设置";
      const lbl = settingsBtn.querySelector?.(".btn-label");
      if (lbl) lbl.textContent = en ? "Settings" : "设置";
    }

    const addBtn = doc.getElementById?.("btn-open-add");
    if (addBtn) {
      const txt = en ? "Add Agent / Device" : "接入助手 / 电脑";
      addBtn.title = txt;
      addBtn.setAttribute("aria-label", txt);
      const lbl = addBtn.querySelector?.(".btn-label");
      if (lbl) lbl.textContent = txt;
    }

    const dispatchBtn = doc.getElementById?.("btn-open-dispatch");
    if (dispatchBtn) {
      const txt = en ? "New Task" : "发起任务";
      dispatchBtn.title = en ? "Dispatch a new task" : "发起新任务";
      dispatchBtn.setAttribute("aria-label", txt);
      const lbl = dispatchBtn.querySelector?.(".btn-label");
      if (lbl) lbl.textContent = txt;
    }

    const logoutBtn = doc.getElementById?.("btn-logout");
    if (logoutBtn) {
      const txt = en ? "Sign out" : "退出登录";
      logoutBtn.title = txt;
      logoutBtn.setAttribute("aria-label", txt);
    }

    const loadingBox = mainView.querySelector?.(".loading-box");
    if (loadingBox) {
      loadingBox.textContent = en ? "Connecting to a2a-hub..." : "正在连接 a2a-hub...";
    }

    // 登录弹窗
    const loginTitle = doc.getElementById?.("login-title");
    if (loginTitle) loginTitle.textContent = en ? "Sign in to a2a-hub Console" : "登录 a2a-hub 控制台";
    const loginSubtitle = doc.getElementById?.("login-subtitle");
    if (loginSubtitle) {
      loginSubtitle.textContent = en
        ? "Enter your owner access token (printed in the terminal when starting the hub)."
        : "请输入访问口令（启动终端中显示的控制台令牌）。";
    }
    const loginLabel = doc.getElementById?.("login-token-label");
    if (loginLabel) loginLabel.textContent = en ? "Access token" : "访问口令";
    const loginSubmit = doc.getElementById?.("login-submit-btn");
    if (loginSubmit) loginSubmit.textContent = en ? "Sign in" : "登录控制台";
    const loginLangBtn = doc.getElementById?.("login-lang-toggle");
    if (loginLangBtn) {
      loginLangBtn.textContent = en ? "切换到中文" : "English";
    }
  }
}

// 后端返回错误码的英文兜底映射，保证英文界面操作报错同样清晰可读，且不破坏服务端既有中文测试断言。
const ERROR_CODE_EN = {
  unauthorized: "Not signed in or invalid access token.",
  invalid_credentials: "Incorrect owner access token.",
  owner_only: "Owner permission required.",
  owner_or_leader_required: "Owner or leader permission required.",
  forbidden: "You do not have permission for this action.",
  forbidden_actor: "This actor is not permitted to perform this action.",
  forbidden_target: "Dispatching to this target agent is not permitted.",
  controller_forbidden: "Controllers cannot perform this action.",
  controller_cannot_receive_tasks: "Controller entries cannot receive tasks.",
  lease_expired: "Task lease has expired; confirmation or further commands were rejected.",
  replay_confirmation_required: "Connection was interrupted and the original task may have already executed. Verify the result before confirming a manual retry.",
  not_found: "Requested resource was not found.",
  agent_not_found: "Agent not found.",
  device_not_found: "Device not found.",
  task_not_found: "Task not found.",
  thread_not_found: "Thread not found.",
  schedule_not_found: "Schedule not found.",
  workflow_not_found: "Workflow not found.",
  playbook_removed: "Playbooks have been retired. Submit explicit steps directly when starting a multi-step workflow.",
  workflow_send_back_removed: "Arbitrary step send-back has been retired. Use current-step revision (/revise) with step_index and review_ref.",
  legacy_workflow_field_removed: "Legacy workflow override parameters are no longer supported. Submit explicit steps directly.",
  invalid_review_field: "Override fields are not allowed when confirming or revising a step.",
  conflicting_field: "Conflicting parameter aliases were provided.",
  missing_review_ref: "Missing review reference for this delivery. Refresh the page or upgrade the Hub first.",
  review_ref_mismatch: "This delivery has changed or was already processed. Refresh to review the latest version.",
  delivery_incomplete: "This delivery is incomplete or its task record is missing. Refresh or stop and retry.",
  no_reviewable_delivery: "There is no reviewable delivery available. Retry the failed item or stop the workflow.",
  invalid_step_state: "This step is not awaiting confirmation.",
  missing_feedback: "Please enter revision feedback before submitting.",
  max_rounds_exceeded: "This step has reached the maximum of 5 rounds. You can confirm or stop the workflow.",
  downstream_already_started: "A downstream step has already started; revising this step is not allowed.",
  revise_not_supported_branches: "One-click revision is unavailable for steps with heterogeneous branches. Confirm or stop and re-dispatch.",
  revise_not_supported_multi_agent: "One-click revision is unavailable for multi-agent steps. Confirm or stop and dispatch separately.",
  revise_not_supported_script: "One-click revision is unavailable for script steps. Confirm or stop and re-run.",
  revise_not_supported_approval: "One-click revision is unavailable because this step required high-risk approval. Confirm or stop and dispatch separately.",
  revise_not_supported_state: "This step task did not complete normally; use Retry, Skip, or Stop instead.",
  revise_agent_missing: "The original agent could not be found or is unavailable. Stop and re-dispatch.",
  revise_agent_mismatch: "The original agent does not match the current delivery task; cannot safely revise.",
  revise_agent_unavailable: "The original agent is unavailable (paused, misconfigured, offline, or incompatible with this step's settings).",
  hook_not_found: "Event trigger not found.",
  request_not_found: "Approval or question request not found.",
  worker_not_found: "Worker not found.",
  file_not_found: "File not found.",
  file_forbidden: "You do not have access to this file.",
  already_exists: "An item with the same ID or name already exists.",
  id_conflict: "This ID is already in use.",
  invalid_id: "Invalid ID format.",
  invalid_agent_id: "Invalid agent ID format (letters, digits, '.', '_', '-' only; '.' and '..' are forbidden).",
  invalid_device_id: "Invalid device ID format.",
  invalid_device: "Invalid device configuration.",
  missing_name: "Please enter a name.",
  missing_goal: "Please enter a task goal.",
  missing_prompt: "Please enter a prompt.",
  missing_text: "Please enter message text.",
  missing_body: "Request body cannot be empty.",
  missing_command: "Please enter a command.",
  missing_reason: "Please provide a reason.",
  missing_targets: "Please select at least one agent.",
  missing_target: "Please select a target agent.",
  missing_steps: "Please configure at least one step.",
  missing_step_agents: "Please select at least one agent for each step.",
  missing_step_name: "Please enter a step name.",
  missing_schedule_time: "Please specify a schedule cadence or cron expression.",
  empty_message: "Message cannot be empty.",
  invalid_role: "Role must be leader or worker.",
  reserved_agent_id: "This ID is reserved by the system.",
  builtin_protected: "Built-in items cannot be modified or deleted.",
  invalid_webhook_url: "Invalid webhook URL (must be a reachable public HTTP/HTTPS URL).",
  invalid_url: "Invalid URL format.",
  ssrf_blocked: "Blocked private or loopback network address.",
  ssrf_dns_failed: "Could not resolve target hostname.",
  redirect_blocked: "Redirects are not allowed for this webhook endpoint.",
  invalid_notify_on: "Invalid notification mode (must be action, all, or off).",
  invalid_notify_mode: "Invalid notification mode.",
  invalid_notify_rule: "Invalid notification rule configuration.",
  invalid_locale: "Invalid language setting (supported: auto, zh-CN, en).",
  invalid_model: "Invalid model name.",
  model_not_supported: "The selected model is not supported by this agent.",
  invalid_thinking: "Invalid thinking level (supported: off, low, medium, high, max).",
  invalid_thinking_level: "Invalid thinking level (supported: off, low, medium, high, max).",
  thinking_not_supported: "The selected thinking level is not supported by this agent.",
  thinking_requires_model: "Please select a model before setting a thinking level.",
  invalid_body: "Invalid request payload.",
  invalid_params: "Invalid request parameters.",
  invalid_decision: "Invalid approval decision.",
  invalid_cursor: "Invalid pagination cursor.",
  invalid_scope: "Invalid OAuth scope.",
  oauth_scope_forbidden: "This OAuth token does not have permission for the requested action.",
  mcp_agent_mismatch: "This OAuth token does not match the agent in the dedicated MCP URL.",
  invalid_grant: "Invalid or expired authorization grant.",
  grant_expired: "Authorization code or refresh token has expired.",
  grant_already_used: "Authorization code has already been used.",
  grant_mismatch: "Authorization grant mismatch.",
  stale_grant: "Authorization grant is no longer valid.",
  invalid_client: "Invalid OAuth client.",
  invalid_cron: "Invalid Cron expression.",
  invalid_every: "Invalid interval setting.",
  invalid_timezone: "Invalid IANA timezone.",
  invalid_schedule: "Invalid schedule configuration.",
  invalid_trigger: "Invalid event trigger configuration.",
  invalid_step: "Invalid step configuration.",
  invalid_steps: "Invalid steps list.",
  invalid_step_agents: "Invalid step agent selection.",
  invalid_step_index: "Invalid step index.",
  invalid_target: "Invalid target agent.",
  invalid_approval_policy: "Invalid approval policy.",
  invalid_args_schema: "Invalid quick-command parameter schema.",
  invalid_script_command: "Invalid quick-command executable or arguments.",
  invalid_script_input: "Invalid quick-command parameter value.",
  unknown_script_input: "Unknown quick-command parameter.",
  missing_script_input: "Missing required quick-command parameter.",
  script_dry_test_failed: "Quick-command test run failed.",
  invalid_workspace: "Invalid workspace folder.",
  invalid_workspace_root: "Invalid workspace root path.",
  workspace_required: "Please select an authorized workspace folder for the target computer.",
  workspace_not_found: "Workspace folder was not found on the device.",
  workspace_unavailable: "Workspace directory is unavailable on this device.",
  workspace_escape_forbidden: "Workspace path escapes the allowed root directory.",
  invalid_git_ref: "Invalid Git base branch or ref.",
  not_git_repo: "Selected workspace is not a Git repository.",
  invalid_settings: "Invalid device settings.",
  exec_control_key_forbidden: "Execution-control parameters cannot be passed over the network.",
  no_notifier: "Notifier is not initialized.",
  device_offline: "Device is currently offline.",
  device_paused: "This device is currently paused.",
  agent_paused: "This agent is currently paused.",
  device_settings_disabled: "Remote settings editing is disabled on this device.",
  not_t3_worker: "This tool does not support execution excerpts.",
  transcript_excerpts_unsupported: "This tool does not support execution excerpts.",
  device_upgrade_required: "This device client is outdated; run `ah update` on that computer first.",
  invalid_save_transcript_excerpts: "Execution excerpts setting must be a boolean.",
  invalid_worker_transcript_excerpts: "Invalid execution excerpts toggle payload.",
  transcript_excerpts_disabled: "Execution excerpts are disabled for this worker.",
  stale_request: "This approval or question has expired; please refresh and try again.",
  stale_claim: "Task lease expired; please retry.",
  claim_conflict: "Task has already been claimed by another worker.",
  invalid_state: "Action is not allowed in the current state.",
  terminal_thread: "This thread has already ended.",
  terminal_task: "This task has already finished or been canceled.",
  edge_self_managed: "External (edge) schedules are managed by the agent itself and cannot be edited here.",
  edge_schedule_limit_exceeded: "Each agent can register at most 20 self-managed schedules.",
  edge_interval_too_short: "Self-managed schedules must run at least 5 minutes apart.",
  edge_checkin_rate_limited: "Too many schedule check-ins (max 10 per minute). Please retry shortly.",
  edge_field_forbidden: "Non-owners cannot write internal fields on self-managed schedules.",
  conflicting_schedule_cadence: "Specify only one cadence field (cron_expr, every, or interval_min).",
  leader_interval_too_short: "Leader-created schedules must run at least 30 minutes apart.",
  schedule_already_running: "This schedule already has an active run.",
  not_triggerable: "This schedule cannot be manually triggered right now.",
  active_workflow_exists: "An active workflow is already running in this thread.",
  active_coordinator_forbidden: "An active coordinated run is already in progress in this thread.",
  coordinator_requires_standalone_leader: "Coordinated mode requires a standalone Leader agent.",
  coordinator_single_target_only: "Coordinated mode accepts only one lead agent.",
  coordinator_self_dispatch_forbidden: "A lead agent cannot delegate a subtask to itself.",
  coordinator_not_active: "This coordinated run is no longer active.",
  coordinator_stopped: "This coordinated run has already stopped.",
  summarize_requires_multiple_targets: "Auto-summary requires at least two target agents.",
  no_failed_tasks: "There are no failed tasks to retry.",
  no_active_steps: "There are no active steps.",
  obsolete_workflow_task: "This task belongs to an older workflow attempt.",
  step_still_running: "Current step is still running.",
  steer_limit_reached: "Maximum live guidance limit reached for this task.",
  steer_not_supported: "Live guidance is not supported for this agent.",
  steer_requires_owner: "Only the owner can send live guidance.",
  instruction_limit_reached: "Maximum instruction limit reached.",
  idempotency_key_conflict: "Duplicate request key with different parameters.",
  dedupe_conflict: "A matching task is already in progress.",
  hook_pending_limit_exceeded: "Too many queued events for this trigger.",
  local_control_forbidden: "Only direct local loopback requests are allowed for local node management.",
  non_loopback_bind_forbidden: "Local node UI only binds to loopback 127.0.0.1.",
  csrf_forbidden: "Session verification failed; please refresh and try again.",
  cross_site_forbidden: "Cross-site request rejected.",
  invalid_origin: "Origin mismatch; request rejected.",
  invalid_csrf: "Invalid security token; refresh the page and try again.",
  pairing_disabled: "Device pairing is disabled on this hub.",
  invalid_pair_code: "Invalid pairing code format (expected 8 characters like ABCD-EFGH).",
  missing_pair_code: "Please enter the 8-character pairing code.",
  pair_not_found: "Pairing code not found on this hub.",
  pair_expired: "This pairing code has expired; restart pairing on the computer.",
  pair_rejected: "This pairing request was rejected.",
  pair_already_processed: "This pairing request has already been processed.",
  pair_already_exchanged: "This pairing code has already been redeemed.",
  pair_mismatch: "Pairing details do not match; action rejected.",
  device_already_exists: "This device ID already exists; choose another ID or revoke the existing device first.",
  invalid_pair_secret: "Invalid pairing secret.",
  too_many_pending_pairs: "Too many pending pairing requests; confirm, reject, or wait for existing ones to expire.",
  hook_rate_limited: "Too many requests; please try again shortly.",
  rate_limited: "Too many requests; please try again shortly.",
  file_too_large: "File exceeds the maximum allowed size.",
  payload_too_large: "Request payload exceeds the maximum allowed size.",
  body_too_long: "Message content is too long.",
  query_too_long: "Search query is too long.",
  t3_pair_failed: "Failed to authorize with local T3 Code.",
  macos_permission_denied: "macOS automation permission was denied.",
  targets_not_configured: "Please configure at least one allowed recipient first.",
  target_not_allowed: "Recipient is not in the local allowlist.",
  wake_not_configured: "Local wake channel is not configured.",
  send_failed: "Failed to send message.",
  timeout: "Operation timed out.",
  unsupported_channel: "Unsupported notification or wake channel.",
  unsupported_platform: "This feature is not supported on the current operating system.",
  service_stopping: "Service is shutting down; please retry shortly.",
  disabled: "This feature is currently disabled.",
  expired: "This link or token has expired.",
  stopped: "This run has already stopped.",
  no_targets: "Please select at least one target agent.",
};

export function taskRetryWorkspaceHint(err) {
  if (!["invalid_workspace", "workspace_required", "workspace_unavailable", "workspace_not_found"].includes(err?.code)) return "";
  // 保留中台返回的可选目录，再说明如何改用其他目录。
  const hint = tr(
    "重试会沿用原目录。请新发任务选择其他目录，或在任务记录里点「···」→「接力给下一位」，从最近结束的任务继续。",
    "Retry uses the original folder. Choose another folder in a new task, or open the thread and use “⋯” → “Relay to next agent” to continue from the last task that ended."
  );
  return [err.message, hint].filter(Boolean).join(" ");
}

export function translateErrorMessage(errOrMsg, code = "") {
  const rawMsg = typeof errOrMsg === "string" ? errOrMsg : String(errOrMsg?.message || "");
  const errCode = String(code || (typeof errOrMsg === "object" ? errOrMsg?.code : "") || "").trim();
  if (!isEn()) return rawMsg || "操作失败";
  if (errCode && ERROR_CODE_EN[errCode]) return ERROR_CODE_EN[errCode];
  if (!rawMsg) return "Request failed.";
  if (!/[\u4e00-\u9fff]/.test(rawMsg)) return rawMsg;
  return errCode ? `Action failed (${errCode}).` : "Action failed. Please check your input and try again.";
}

// 将 Hub/执行端自身生成的已知中文系统审批文案在英文控制台渲染时映射为英文（保留 Agent/用户自由文本原样）。
export function localizeHubSystemText(raw) {
  const text = String(raw ?? "");
  if (!text || !isEn()) return text;
  const trimmed = text.trim();
  if (!trimmed) return text;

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

  // Hub 服务端基于结构化里程碑生成的固定中文进度模板
  m = /^子任务启动(?:[：:]\s*([\s\S]*))?$/.exec(trimmed);
  if (m) return m[1]?.trim() ? `Subagent started: ${m[1].trim()}` : "Subagent started";

  m = /^子任务完成(?:[：:]\s*([\s\S]*))?$/.exec(trimmed);
  if (m) return m[1]?.trim() ? `Subagent completed: ${m[1].trim()}` : "Subagent completed";

  m = /^子任务失败(?:[：:]\s*([\s\S]*))?$/.exec(trimmed);
  if (m) return m[1]?.trim() ? `Subagent failed: ${m[1].trim()}` : "Subagent failed";

  m = /^子任务中断(?:[：:]\s*([\s\S]*))?$/.exec(trimmed);
  if (m) return m[1]?.trim() ? `Subagent interrupted: ${m[1].trim()}` : "Subagent interrupted";

  m = /^计划进度（(\d+\/\d+)）[：:]\s*进行中「([\s\S]+)」$/.exec(trimmed);
  if (m) return `Plan progress (${m[1]}): in progress "${m[2]}"`;

  m = /^计划进度[：:]\s*已完成\s*(\d+\/\d+)\s*项$/.exec(trimmed);
  if (m) return `Plan progress: ${m[1]} completed`;

  m = /^实质进展触发提前唤醒负责人（第 (\d+)\/(\d+) 次 · 轮次 ([A-Za-z0-9._-]+)）· 执行方自报摘要：([\s\S]+)$/.exec(trimmed);
  if (m) return `Substantive progress woke leader early (${m[1]}/${m[2]} · turn ${m[3]}) · Worker-reported summary: ${m[4]}`;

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

  // 定时任务 / 事件触发派发失败、超时漏报与排队丢弃原因
  m = /^事件派发失败\(已放弃本条事件，共尝试(\d+)次\):\s*([\s\S]+)$/.exec(trimmed);
  if (m) return `Event dispatch failed (dropped after ${m[1]} attempts): ${localizeHubSystemText(m[2])}`;

  m = /^事件派发失败\(第(\d+)次，(\d+)秒后重试\):\s*([\s\S]+)$/.exec(trimmed);
  if (m) return `Event dispatch failed (attempt ${m[1]}, retrying in ${m[2]}s): ${localizeHubSystemText(m[3])}`;

  m = /^派发失败\(已重试(\d+)次，跳过本轮\):\s*([\s\S]+)$/.exec(trimmed);
  if (m) return `Dispatch failed (retried ${m[1]} times, skipped this cycle): ${localizeHubSystemText(m[2])}`;

  m = /^派发失败\(第(\d+)次，待重试\):\s*([\s\S]+)$/.exec(trimmed);
  if (m) return `Dispatch failed (attempt ${m[1]}, pending retry): ${localizeHubSystemText(m[2])}`;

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

  // 派前目标校验、模型/工作区校验、步骤门控与通用派发异常（支持可选「第 N 步（名称） · 」前缀）
  const standaloneStepName = localizeZhStepNameWeb(trimmed, { onlyKnown: true });
  if (standaloneStepName) return standaloneStepName;

  m = /^步骤「([^」]+)」所有执行 Agent 已暂停，本轮跳过$/.exec(trimmed);
  if (m) {
    const names = m[1].split("、").map((s) => localizeZhStepNameWeb(s.trim())).join(", ");
    return `Step "${names}" skipped this cycle because all target agents are paused`;
  }

  m = /^第\s*(\d+)\s*步「([^」]+)」确定性门控未通过（([\s\S]+)），已暂停等待介入$/.exec(trimmed);
  if (m) {
    return `Step ${m[1]} (${localizeZhStepNameWeb(m[2])}) failed deterministic gate (${m[3]}); paused for intervention`;
  }

  m = /^第\s*(\d+)\s*步「([^」]+)」检查关卡未收到明确放行\/停止判定 flow_action（([^）]+)），已拦截后续步骤以防误执行$/.exec(trimmed);
  if (m) {
    return `Step ${m[1]} (${localizeZhStepNameWeb(m[2])}) gate received no explicit flow_action (${m[3].replace(/、/g, ", ")}); blocked subsequent steps`;
  }

  m = /^第\s*(\d+)\s*步「([^」]+)」判定无需继续：([\s\S]+)$/.exec(trimmed);
  if (m) return `Step ${m[1]} (${localizeZhStepNameWeb(m[2])}) stopped early: ${m[3]}`;

  m = /^第\s*(\d+)\s*步「([^」]+)」判定无需继续$/.exec(trimmed);
  if (m) return `Step ${m[1]} (${localizeZhStepNameWeb(m[2])}) stopped early`;

  m = /^第\s*(\d+)\s*项不是有效的 JSON 对象$/.exec(trimmed);
  if (m) return `Entry #${m[1]} is not a valid JSON object`;
  m = /^第\s*(\d+)\s*项缺少必填别名 name$/.exec(trimmed);
  if (m) return `Entry #${m[1]} is missing required alias "name"`;
  m = /^第\s*(\d+)\s*项别名不合法 \(([^)]+)\):\s*([\s\S]+)$/.exec(trimmed);
  if (m) return `Entry #${m[1]} has invalid alias (${m[2]}): ${localizeZhWorkspaceDetailWeb(m[3])}`;
  m = /^第\s*(\d+)\s*项「([^」]+)」存在大小写不敏感重名冲突（冲突位置:\s*([^）]+)），同名项已全部跳过$/.exec(trimmed);
  if (m) return `Entry #${m[1]} "${m[2]}" has a case-insensitive duplicate alias conflict (positions: ${m[3]}); all duplicates skipped`;
  m = /^第\s*(\d+)\s*项「([^」]+)」([\s\S]+)$/.exec(trimmed);
  if (m) return `Entry #${m[1]} "${m[2]}": ${localizeZhWorkspaceDetailWeb(m[3])}`;

  if (HUB_NOTIFY_TITLES_WEB_EN[trimmed]) return HUB_NOTIFY_TITLES_WEB_EN[trimmed];
  const localizedTitle = localizeZhHubTitleWeb(trimmed);
  if (localizedTitle !== null) return localizedTitle;

  let stepPrefixEn = "";
  let bodyAfterPrefix = trimmed;
  const namedStepPrefix = /^第\s*(\d+)\s*步（([^）]+)）\s*·\s*([\s\S]+)$/.exec(trimmed);
  if (namedStepPrefix) {
    stepPrefixEn = `Step ${namedStepPrefix[1]} (${localizeZhStepNameWeb(namedStepPrefix[2])}) · `;
    bodyAfterPrefix = namedStepPrefix[3].trim();
  } else {
    const numStepPrefix = /^第\s*(\d+)\s*步\s*·\s*([\s\S]+)$/.exec(trimmed);
    if (numStepPrefix) {
      stepPrefixEn = `Step ${numStepPrefix[1]} · `;
      bodyAfterPrefix = numStepPrefix[2].trim();
    } else {
      const genericPrefix = /^([^·]+?)\s*·\s*([\s\S]+)$/.exec(trimmed);
      if (genericPrefix) {
        stepPrefixEn = `${localizeZhStepNameWeb(genericPrefix[1].trim())} · `;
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
      : m[4] === "当前终端不支持传递思考等级"
        ? "this CLI does not support passing thinking levels"
        : m[4].replace(/^可选：/, "available: ").replace(/、/g, ", ");
    return `${stepPrefixEn}Target agent "${m[1]}" (${m[2]}) does not accept thinking level "${m[3]}"; ${hint}`;
  }

  m = /^当前终端不支持传递思考等级「([^」]+)」$/.exec(bodyAfterPrefix);
  if (m) return `${stepPrefixEn}This CLI does not support passing thinking level "${m[1]}"`;

  m = /^目标 Agent「([^」]+)」\(([^)]+)\) 未上报可用工作区（([^）]+)），不能指定工作区「([^」]+)」$/.exec(bodyAfterPrefix);
  if (m) return `${stepPrefixEn}Target agent "${m[1]}" (${m[2]}) reported no available workspaces; cannot select workspace "${m[4]}"`;

  m = /^目标 Agent「([^」]+)」\(([^)]+)\) 不存在工作区「([^」]+)」，可选工作区：([\s\S]+)$/.exec(bodyAfterPrefix);
  if (m) {
    const avail = m[4].replace(/、/g, ", ").replace(/ 等共 (\d+) 个$/, " ($1 total)");
    return `${stepPrefixEn}Target agent "${m[1]}" (${m[2]}) has no workspace "${m[3]}"; available: ${avail}`;
  }

  m = /^目标 Agent「([^」]+)」\(([^)]+)\) 当前受限不可派单：([\s\S]+)$/.exec(bodyAfterPrefix);
  if (m) return `${stepPrefixEn}Target agent "${m[1]}" (${m[2]}) is currently restricted from dispatch: ${m[3]}`;

  if (namedStepPrefix) {
    return `${stepPrefixEn}${bodyAfterPrefix}`;
  }

  // 远端设备推送的缓存 Doctor 检查项中文文案在英文控制台实时投影
  return localizeZhDoctorMessage(trimmed, text);
}

const KNOWN_STEP_NAMES_WEB_EN = {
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

const HUB_NOTIFY_TITLES_WEB_EN = {
  "a2a-hub · 协作步骤出错暂停": "a2a-hub · Workflow paused on error",
  "a2a-hub · 多步协作已完成": "a2a-hub · Workflow completed",
  "a2a-hub · 协作步骤等你确认": "a2a-hub · Workflow step awaiting confirmation",
  "a2a-hub · 自动化提醒": "a2a-hub · Automation alert",
  "a2a-hub · 负责人协作已完成": "a2a-hub · Coordinated run completed",
  "a2a-hub · 负责人协作异常中止": "a2a-hub · Coordinated run failed",
  "a2a-hub · 定时任务派发失败": "a2a-hub · Scheduled dispatch failed",
  "a2a-hub · 定时任务超时未报": "a2a-hub · Schedule missed check-in",
};

function localizeZhHubTitleWeb(trimmed) {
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
    const mappedTail = localizeZhStepNameWeb(tail, { onlyKnown: true });
    if (mappedTail) {
      s = `${s.slice(0, sepIdx)} · ${mappedTail}`;
      changed = true;
    }
  }
  return changed ? s : null;
}

function localizeZhWorkspaceDetailWeb(raw) {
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

function localizeZhStepNameWeb(raw, { onlyKnown = false } = {}) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (KNOWN_STEP_NAMES_WEB_EN[s]) return KNOWN_STEP_NAMES_WEB_EN[s];
  const numM = /^第\s*(\d+)\s*步$/.exec(s);
  if (numM) return `Step ${numM[1]}`;
  return onlyKnown ? "" : s;
}

function localizeZhDoctorMessage(trimmed, original) {
  let m = /^缺少 ([\s\S]+?)，请先运行 ah up 或 ah join <url>$/.exec(trimmed);
  if (m) return `Missing ${m[1]}; run \`ah up\` or \`ah join <url>\` first`;

  m = /^已加载配置 ([\s\S]+)$/.exec(trimmed);
  if (m) return `Loaded config ${m[1]}`;

  m = /^运行模式:\s*(\S+)\s+设备\/节点 ID:\s*([\s\S]+)$/.exec(trimmed);
  if (m) return `Mode: ${m[1]}  Device/Node ID: ${m[2]}`;

  if (trimmed === "app.env 权限符合 0600 安全要求") return "app.env permissions meet 0600 security requirement";
  if (trimmed === "app.env 权限过宽，建议在本机执行 chmod 600 app.env") {
    return "app.env permissions are too open; run `chmod 600 app.env` locally";
  }
  m = /^app\.env 权限过宽，建议执行 chmod 600 ([\s\S]+)$/.exec(trimmed);
  if (m) return `app.env permissions are too open; run \`chmod 600 ${m[1]}\``;

  m = /^进程环境变量正在覆写本机配置键（优先于 app\.env，修改 app\.env 不会覆盖）:\s*([\s\S]+)$/.exec(trimmed);
  if (m) return `Process environment variables override local config keys (taking precedence over app.env): ${m[1]}`;

  if (trimmed === "未配置 AH_API_TOKEN（启动 Hub 时将自动生成机主口令）") {
    return "AH_API_TOKEN is not set (an owner token will be auto-generated when starting the Hub)";
  }
  if (trimmed === "已配置访问令牌（app.env / 环境变量）") {
    return "Access token configured (app.env / environment)";
  }
  if (trimmed === "Hub 统一密钥 server.secret 正常") return "Hub master secret server.secret is healthy";
  if (trimmed === "Hub server.secret 尚未生成（首次启动时会自动创建）") {
    return "Hub server.secret not generated yet (auto-created on first start)";
  }
  if (trimmed === "hub.db 存在且权限安全") return "hub.db exists with safe permissions";
  if (trimmed === "建议限制 hub.db 权限为 0600") return "Recommend restricting hub.db permissions to 0600";
  m = /^建议限制 hub\.db 权限为 0600 \(([\s\S]+)\)$/.exec(trimmed);
  if (m) return `Recommend restricting hub.db permissions to 0600 (${m[1]})`;
  if (trimmed === "hub.db 尚未创建（将在首次启动 Hub 后初始化）") {
    return "hub.db not created yet (initialized on first Hub start)";
  }

  m = /^远程设备设置开关已开启（([\s\S]+)）$/.exec(trimmed);
  if (m) {
    const src = m[1] === "本机 Hub 默认开启" ? "enabled by default on local Hub" : m[1].replace(/^来源:\s*/, "source: ");
    return `Remote device settings enabled (${src})`;
  }
  m = /^远程设备设置开关未开启（([\s\S]+)）$/.exec(trimmed);
  if (m) {
    const src = m[1].startsWith("远端设备默认关闭")
      ? "disabled by default on remote devices; set AH_REMOTE_DEVICE_SETTINGS=1 in app.env to enable"
      : m[1].replace(/^来源:\s*/, "source: ");
    return `Remote device settings disabled (${src})`;
  }

  if (trimmed.startsWith("本机 iMessage 任务提醒未开启")) {
    return "Local iMessage task reminders are disabled (enable in `ah setup` or set AH_IMESSAGE_WAKE=1 in app.env)";
  }
  if (trimmed.startsWith("已开启 AH_IMESSAGE_WAKE=1，但 AH_IMESSAGE_WAKE_TARGETS 为空")) {
    return "AH_IMESSAGE_WAKE=1 is enabled, but AH_IMESSAGE_WAKE_TARGETS is empty; add allowed phone numbers or Apple ID emails";
  }
  m = /^本机 iMessage 任务提醒已开启，允许接收 (\d+) 个联系人$/.exec(trimmed);
  if (m) return `Local iMessage task reminders enabled (${m[1]} allowed recipient${Number(m[1]) === 1 ? "" : "s"})`;

  m = /^workers\.json 共配置 (\d+) 个本地 Agent（启用 (\d+) 个）$/.exec(trimmed);
  if (m) return `workers.json has ${m[1]} local agents configured (${m[2]} enabled)`;

  m = /^Worker (\S+) CLI 可用(?::\s*([\s\S]+))?$/.exec(trimmed);
  if (m) return m[2] ? `Worker ${m[1]} CLI available: ${m[2]}` : `Worker ${m[1]} CLI available`;

  m = /^Worker (\S+) CLI 不可用或缺失(?::\s*([\s\S]+))?$/.exec(trimmed);
  if (m) {
    return m[2]
      ? `Worker ${m[1]} CLI unavailable or missing: ${m[2].replace("(未配置 command)", "(command not set)")}`
      : `Worker ${m[1]} CLI unavailable or missing`;
  }

  m = /^Worker (\S+) CLI 不可执行（请在本机运行 ah doctor 查看详情）$/.exec(trimmed);
  if (m) return `Worker ${m[1]} CLI not executable (run \`ah doctor\` locally for details)`;
  m = /^Worker (\S+) CLI 不可执行:\s*([\s\S]+)$/.exec(trimmed);
  if (m) return `Worker ${m[1]} CLI not executable: ${m[2]}`;

  m = /^Worker (\S+) 对应的 T3 Code 服务在线且工作区可用$/.exec(trimmed);
  if (m) return `T3 Code server for worker ${m[1]} is online and workspace is ready`;

  m = /^Worker (\S+) 对应的 T3 Code 尚未设置默认模型/.exec(trimmed);
  if (m) return `T3 Code for worker ${m[1]} has no default model set`;

  m = /^Worker (\S+) 依赖的 T3 Code 后台服务未运行或不可达/.exec(trimmed);
  if (m) return `T3 Code server required by worker ${m[1]} is not running or unreachable (open T3 Code desktop or run \`t3 up\`)`;

  m = /^Worker (\S+) 配置的工作区尚未在 T3 Code 中登记/.exec(trimmed);
  if (m) return `Workspace for worker ${m[1]} is not registered in T3 Code (open ~/.t3/scratch or run \`t3 project add <dir>\`)`;

  m = /^Worker (\S+) T3 Code 服务探活未通过（请在本机运行 ah doctor 查看详情）$/.exec(trimmed);
  if (m) return `T3 Code server probe failed for worker ${m[1]} (run \`ah doctor\` locally for details)`;
  m = /^Worker (\S+) T3 Code 服务探活未通过:\s*([\s\S]+)$/.exec(trimmed);
  if (m) return `T3 Code server probe failed for worker ${m[1]}: ${m[2] === "未知错误" ? "unknown error" : m[2]}`;

  m = /^Worker (\S+) 依赖本机 T3 Code 桌面端或后台服务在线/.exec(trimmed);
  if (m) return `Worker ${m[1]} requires local T3 Code desktop or background server to be online`;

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

  m = /^T3 原生控制已启用，凭据剩余约 ([0-9.]+) 天$/.exec(trimmed);
  if (m) return `T3 native control enabled (credentials valid for ~${m[1]} days)`;
  if (trimmed.startsWith("T3 MCP 授权将在 3 天内到期")) {
    return "T3 MCP authorization expires within 3 days; run `ah workers auth t3` to renew";
  }
  if (trimmed.startsWith("T3 MCP 授权已过期")) {
    return "T3 MCP authorization expired; run `ah workers auth t3` to restore live steer and abort";
  }
  if (trimmed.startsWith("T3 MCP 已授权但本机 T3 Code 服务当前离线")) {
    return "T3 MCP is authorized but local T3 Code server is offline (steer_mode stays none)";
  }
  if (trimmed.startsWith("当前为 CLI 基础模式")) {
    return "Running in basic CLI mode (no live steer/abort); run `ah workers auth t3` to enable native control";
  }

  m = /^T3 可信文件夹清单未配置(?: \(([^)]+)\))?/.exec(trimmed);
  if (m) return m[1] ? `T3 trusted folders list not configured (${m[1]}); falling back to workspace_root scan mode` : "T3 trusted folders list not configured; falling back to workspace_root scan mode";
  m = /^T3 可信文件夹清单已显式配置为空(?: \(([^)]+)\))?/.exec(trimmed);
  if (m) return m[1] ? `T3 trusted folders list is explicitly empty (${m[1]}); workspace exposure disabled` : "T3 trusted folders list is explicitly empty; workspace exposure disabled (no fallback to workspace_root)";
  m = /^T3 可信文件夹清单正常(?: \(([^)]+)\))?:\s*已加载 (\d+) 个工作区$/.exec(trimmed);
  if (m) return m[1] ? `T3 trusted folders list healthy (${m[1]}): loaded ${m[2]} workspace(s)` : `T3 trusted folders list healthy: loaded ${m[2]} workspace(s)`;
  m = /^T3 可信文件夹清单生效(?: \(([^)]+)\))?:\s*已加载 (\d+) 个工作区（跳过 (\d+) 条异常\/冲突项）$/.exec(trimmed);
  if (m) return m[1] ? `T3 trusted folders list active (${m[1]}): loaded ${m[2]} workspace(s) (${m[3]} skipped)` : `T3 trusted folders list active: loaded ${m[2]} workspace(s) (${m[3]} invalid/conflicting skipped)`;
  m = /^T3 可信文件夹项已跳过 \[([^\]]+)\](?::\s*([\s\S]+))?$/.exec(trimmed);
  if (m) return m[2] ? `Skipped T3 trusted folder entry [${m[1]}]: ${localizeHubSystemText(m[2])}` : `Skipped T3 trusted folder entry [${m[1]}]`;
  if (trimmed.startsWith("T3 可信文件夹清单异常")) {
    const colonIdx = trimmed.indexOf("：");
    const detail = colonIdx >= 0 ? trimmed.slice(colonIdx + 1) : "";
    if (detail === "请在本机运行 ah doctor 查看详情") {
      return "T3 trusted folders list error (fail-closed, exposing [] without fallback): run `ah doctor` locally for details";
    }
    const allFiltered = /^共 (\d+) 项但全部被过滤，请在本机修复后重试$/.exec(detail);
    if (allFiltered) {
      return `T3 trusted folders list invalid (fail-closed, exposing [] without fallback): all ${allFiltered[1]} entries were filtered out; fix locally and retry`;
    }
    return `T3 trusted folders list error (fail-closed): ${detail}`;
  }
  m = /^Worker ([\s\S]+?) 的 workspace_root 配置已被 T3 可信文件夹清单覆盖忽略/.exec(trimmed);
  if (m) return `workspace_root for worker ${m[1].replace(/、/g, ", ")} is overridden by T3 trusted folders list`;

  m = /^本地守护进程运行中 \(pid=([^)]+)\)$/.exec(trimmed);
  if (m) return `Local daemon is running (pid=${m[1]})`;
  m = /^检测到陈旧锁文件 daemon\.lock \(pid=([^)]+)\)/.exec(trimmed);
  if (m) return `Stale daemon.lock detected (pid=${m[1]}), daemon not running; run \`ah service --ensure\` to recover`;
  if (trimmed.startsWith("本地守护进程当前未运行")) {
    return "Local daemon is not running (run `ah service` or `ah daemon` to run in background)";
  }

  m = /^自启服务（([^）]+)）指向的 Node 二进制已不存在；请在本机运行 ah service 刷新$/.exec(trimmed);
  if (m) return `Autostart service (${m[1]}) points to missing Node binary; re-run \`ah service\` locally to refresh`;
  m = /^自启服务（([^）]+)）指向的 Node 二进制已不存在:\s*([^；]+)/.exec(trimmed);
  if (m) return `Autostart service (${m[1]}) points to missing Node binary: ${m[2].replace("(未解析)", "(unresolved)")}; re-run \`ah service\``;
  m = /^自启服务（([^）]+)）仍使用易失的版本化 Node 路径；建议在本机运行 ah service 刷新为稳定路径$/.exec(trimmed);
  if (m) return `Autostart service (${m[1]}) uses a versioned Node path; re-run \`ah service\` locally to switch to a stable path`;
  m = /^自启服务（([^）]+)）仍使用易失的版本化 Node 路径:\s*([^；]+)/.exec(trimmed);
  if (m) return `Autostart service (${m[1]}) uses a versioned Node path: ${m[2]}; re-run \`ah service\` to switch to a stable path`;
  m = /^自启服务（([^）]+)）使用版本管理器 Node 路径（当前未找到稳定软链入口）；切换或清理该 Node 版本后请在本机重新运行 ah service$/.exec(trimmed);
  if (m) return `Autostart service (${m[1]}) uses a version-manager Node path (no stable symlink found); re-run \`ah service\` locally after switching Node versions`;
  m = /^自启服务（([^）]+)）使用版本管理器 Node 路径:\s*([^（]+)/.exec(trimmed);
  if (m) return `Autostart service (${m[1]}) uses a version-manager Node path: ${m[2]} (no stable symlink found)`;
  m = /^自启服务（([^）]+)）Node 路径稳定$/.exec(trimmed);
  if (m) return `Autostart service (${m[1]}) Node path is stable`;
  m = /^自启服务（([^）]+)）Node 路径稳定:\s*([\s\S]+)$/.exec(trimmed);
  if (m) return `Autostart service (${m[1]}) Node path is stable: ${m[2]}`;

  m = /^Hub 健康探针可达:\s*([\s\S]+)$/.exec(trimmed);
  if (m) return `Hub health probe reachable: ${m[1]}`;
  m = /^Hub 探针返回 HTTP (\d+):\s*([\s\S]+)$/.exec(trimmed);
  if (m) return `Hub probe returned HTTP ${m[1]}: ${m[2]}`;
  m = /^Hub 暂不可达 \(([^)]+)\)(?::\s*([\s\S]+))?$/.exec(trimmed);
  if (m) return m[2] ? `Hub currently unreachable (${m[1]}): ${m[2]}` : `Hub currently unreachable (${m[1]})`;

  return original;
}

