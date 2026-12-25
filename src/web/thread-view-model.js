// 纯前端任务记录视图模型（零 DOM 依赖，可供 Node 单元测试直接导入验证）。
// 负责把底层线程/任务/活动原始数据投影为三层阅读深度：
// Depth 1（协作概览）、Depth 2（节点内联详情）、Depth 3（原始执行日志）。

const TERMINAL_STATES = new Set(["completed", "failed", "canceled", "rejected"]);
const FAILED_STATES = new Set(["failed", "rejected"]);
const ACTIVE_COORD_STATUSES = new Set(["running", "waiting_subtasks"]);
// 仅 running 算活跃推进；waiting_confirm / paused_error 需机主决策，不算进行中但仍禁止删除线程
const RUNNING_WF_STATUSES = new Set(["running"]);
const NON_TERMINAL_WF_STATUSES = new Set(["running", "waiting_confirm", "paused_error"]);

// 执行器自动写入的运行元数据键，不代表业务回执产出（与后端 task-present.mjs 对齐）。
const RECEIPT_META_DATA_KEYS = new Set([
  "worker_key",
  "session_id",
  "requested_model",
  "actual_model",
  "thinking_level",
  "effective_thinking",
  "workspace",
]);

// 前端脱敏规则（零依赖纯函数，线性时间安全正则，仅用于技术区/原始日志/失败证据的数据卫生兜底）。
const REDACT_KV_KEY_INNER = String.raw`(?:[A-Za-z0-9]{1,24}[_-]){0,6}(?:api[_-]?key|access[_-]?key(?:[_-]?id)?|secret(?:[_-](?:access[_-]?)?key|[_-]?token|[_-]?value)?|password|passwd|private[_-]?key|(?:access|auth|refresh|session|api|bearer|client)[_-]?token|token|authorization|(?:set[_-])?cookie)`;
const REDACT_KV_KEY_SRC = String.raw`(?<![A-Za-z0-9_-])(["']?${REDACT_KV_KEY_INNER}["']?)`;
const REDACT_KV_DQ_RE = new RegExp(`${REDACT_KV_KEY_SRC}(\\s*[:=：]\\s*)"([^"\\\\\\r\\n]*(?:\\\\.[^"\\\\\\r\\n]*)*)"`, "gi");
const REDACT_KV_SQ_RE = new RegExp(`${REDACT_KV_KEY_SRC}(\\s*[:=：]\\s*)'([^'\\\\\\r\\n]*(?:\\\\.[^'\\\\\\r\\n]*)*)'`, "gi");
const REDACT_KV_UNCLOSED_DQ_RE = new RegExp(`${REDACT_KV_KEY_SRC}(\\s*[:=：]\\s*)"([^"\\\\\\r\\n]*(?:\\\\.[^"\\\\\\r\\n]*)*\\\\?)$`, "gim");
const REDACT_KV_UNCLOSED_SQ_RE = new RegExp(`${REDACT_KV_KEY_SRC}(\\s*[:=：]\\s*)'([^'\\\\\\r\\n]*(?:\\\\.[^'\\\\\\r\\n]*)*\\\\?)$`, "gim");
const REDACT_QUERY_KV_RE = new RegExp(`([?&])(${REDACT_KV_KEY_INNER})(\\s*=\\s*)([^\\s"',}&#]{8,})`, "gi");
const REDACT_COOKIE_ARRAY_OPEN_RE =
  /(?<![A-Za-z0-9_-])(["']?(?:set[_-])?cookie["']?)([ \t]*:[ \t]*)\[/gi;
const MAX_REDACT_COOKIE_ARRAY_SCAN_LEN = 8192;
const REDACT_COOKIE_QUOTED_MULTI_RE =
  /(?<![A-Za-z0-9_"'`-])((?:set[_-])?cookie)([ \t]*:[ \t]*)(?=["'])([^\r\n]+)/gi;
const REDACT_COOKIE_HEADER_RE =
  /(?<![A-Za-z0-9_"'`-])((?:set[_-])?cookie)([ \t]*:[ \t]*)(?!["'{[\r\n]|\[REDACTED\])([^\r\n]+)/gi;
const REDACT_COOKIE_EQ_MULTI_RE =
  /(?<![A-Za-z0-9_-])((?:set[_-])?cookie)([ \t]*=[ \t]*)(?!\[REDACTED\])([^\r\n]+)/gi;
const REDACT_KV_BARE_RE = new RegExp(`(?<![A-Za-z0-9_?&-])(["']?${REDACT_KV_KEY_INNER}["']?)(\\s*[:=：]\\s*)(?!\\[REDACTED\\]@)([^\\s"',}]{8,})`, "gi");

function redactCookieArraysVM(text) {
  if (!text || !text.includes("[")) return text;
  REDACT_COOKIE_ARRAY_OPEN_RE.lastIndex = 0;
  let out = "";
  let cursor = 0;
  let m;
  while ((m = REDACT_COOKIE_ARRAY_OPEN_RE.exec(text)) !== null) {
    const openBracketIdx = m.index + m[0].length - 1;
    const scanStart = openBracketIdx + 1;
    const scanLimit = Math.min(text.length, scanStart + MAX_REDACT_COOKIE_ARRAY_SCAN_LEN);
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
    REDACT_COOKIE_ARRAY_OPEN_RE.lastIndex = endIdx;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

const REDACT_ZH_KEY_SRC = String.raw`(["']?(?:数据库|登录|管理|接口|访问|鉴权|服务|用户|账号|账户)?(?:密码|口令|令牌|密钥)["']?)`;
const REDACT_ZH_DQ_RE = new RegExp(`${REDACT_ZH_KEY_SRC}(\\s*[:=：]\\s*)"([^"\\\\\\r\\n]*(?:\\\\.[^"\\\\\\r\\n]*)*)"`, "g");
const REDACT_ZH_SQ_RE = new RegExp(`${REDACT_ZH_KEY_SRC}(\\s*[:=：]\\s*)'([^'\\\\\\r\\n]*(?:\\\\.[^'\\\\\\r\\n]*)*)'`, "g");
const REDACT_ZH_CN_DQ_RE = new RegExp(`${REDACT_ZH_KEY_SRC}(\\s*[:=：]\\s*)“([\\x20-\\x7e]*)”`, "g");
const REDACT_ZH_CN_CORNER_RE = new RegExp(`${REDACT_ZH_KEY_SRC}(\\s*[:=：]\\s*)「([\\x20-\\x7e]*)」`, "g");
const REDACT_ZH_UNCLOSED_DQ_RE = new RegExp(`${REDACT_ZH_KEY_SRC}(\\s*[:=：]\\s*)"([^"\\\\\\r\\n]*(?:\\\\.[^"\\\\\\r\\n]*)*\\\\?)$`, "gm");
const REDACT_ZH_UNCLOSED_SQ_RE = new RegExp(`${REDACT_ZH_KEY_SRC}(\\s*[:=：]\\s*)'([^'\\\\\\r\\n]*(?:\\\\.[^'\\\\\\r\\n]*)*\\\\?)$`, "gm");
const REDACT_ZH_UNCLOSED_CN_DQ_RE = new RegExp(`${REDACT_ZH_KEY_SRC}(\\s*[:=：]\\s*)“([\\x20-\\x7e]*)$`, "gm");
const REDACT_ZH_UNCLOSED_CN_CORNER_RE = new RegExp(`${REDACT_ZH_KEY_SRC}(\\s*[:=：]\\s*)「([\\x20-\\x7e]*)$`, "gm");
const REDACT_ZH_BARE_RE = new RegExp(`${REDACT_ZH_KEY_SRC}(\\s*[:=：]\\s*)(?!\\[REDACTED\\]@)([A-Za-z0-9._~+/=!@$%^*#:-]{8,})`, "g");
const REDACT_ZH_QUOTED_SECRET_RE = /^[\x20-\x7e]{4,}$/;
const REDACT_HTTP_URL_RE = /^https?:\/\//i;

function isZhQuotedSecretVM(val) {
  const trimmed = String(val || "").trim();
  return (
    trimmed.length >= 4 &&
    REDACT_ZH_QUOTED_SECRET_RE.test(val) &&
    /[A-Za-z0-9]/.test(trimmed) &&
    !REDACT_HTTP_URL_RE.test(trimmed)
  );
}

// 脱敏技术区、失败原始证据与原始执行日志中的常见凭据模式（保留 hub://files/<hex> 引用与常规文本）。
export function redactSensitiveDisplayText(input) {
  const raw = String(input ?? "");
  if (!raw) return "";
  const step1 = raw
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/gi, "[REDACTED]")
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
    .replace(/\b([a-z][a-z0-9+.-]{0,15}:\/\/[^:\s/@?#"'<>]*:)([^\s/?#"'<>]+)(@[^@\s/?#"'<>]+)/gi, "$1[REDACTED]$3")
    .replace(/\b(Authorization\s*[:=：]\s*(?:Bearer|Basic|Token)\s+)([^\s"',}]{8,})/gi, "$1[REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/gi, "Bearer [REDACTED]");
  return redactCookieArraysVM(step1)
    .replace(REDACT_COOKIE_QUOTED_MULTI_RE, (m, key, sep, val) =>
      /^["'][^\r\n"']*["'][ \t]*;/.test(val) ? `${key}${sep}[REDACTED]` : m
    )
    .replace(REDACT_COOKIE_HEADER_RE, (m, key, sep, val) => {
      const trimmed = val.trim();
      if (
        trimmed.includes("=") ||
        (!/\s/.test(trimmed) && trimmed.length >= 12 && /[0-9_~+/=-]/.test(trimmed))
      ) {
        return `${key}${sep}[REDACTED]`;
      }
      return m;
    })
    .replace(REDACT_COOKIE_EQ_MULTI_RE, (m, key, sep, val) =>
      val.includes(";") ? `${key}${sep}[REDACTED]` : m
    )
    .replace(REDACT_KV_DQ_RE, (m, key, sep, val) => (val.length >= 4 ? `${key}${sep}"[REDACTED]"` : m))
    .replace(REDACT_KV_SQ_RE, (m, key, sep, val) => (val.length >= 4 ? `${key}${sep}'[REDACTED]'` : m))
    .replace(REDACT_KV_UNCLOSED_DQ_RE, (m, key, sep, val) => (val.length >= 4 ? `${key}${sep}"[REDACTED]` : m))
    .replace(REDACT_KV_UNCLOSED_SQ_RE, (m, key, sep, val) => (val.length >= 4 ? `${key}${sep}'[REDACTED]'` : m))
    .replace(REDACT_QUERY_KV_RE, "$1$2$3[REDACTED]")
    .replace(REDACT_KV_BARE_RE, (m, key, sep, val) => {
      const rawKey = key.replace(/^["']|["']$/g, "").toLowerCase();
      const isCookieKey = rawKey === "cookie" || rawKey === "set-cookie" || rawKey === "set_cookie";
      if (isCookieKey && !sep.includes("=") && /^[a-z]+$/.test(val)) {
        return m;
      }
      return `${key}${sep}[REDACTED]`;
    })
    .replace(REDACT_ZH_DQ_RE, (m, key, sep, val) => (isZhQuotedSecretVM(val) ? `${key}${sep}"[REDACTED]"` : m))
    .replace(REDACT_ZH_SQ_RE, (m, key, sep, val) => (isZhQuotedSecretVM(val) ? `${key}${sep}'[REDACTED]'` : m))
    .replace(REDACT_ZH_CN_DQ_RE, (m, key, sep, val) => (isZhQuotedSecretVM(val) ? `${key}${sep}“[REDACTED]”` : m))
    .replace(REDACT_ZH_CN_CORNER_RE, (m, key, sep, val) => (isZhQuotedSecretVM(val) ? `${key}${sep}「[REDACTED]」` : m))
    .replace(REDACT_ZH_UNCLOSED_DQ_RE, (m, key, sep, val) => (isZhQuotedSecretVM(val) ? `${key}${sep}"[REDACTED]` : m))
    .replace(REDACT_ZH_UNCLOSED_SQ_RE, (m, key, sep, val) => (isZhQuotedSecretVM(val) ? `${key}${sep}'[REDACTED]'` : m))
    .replace(REDACT_ZH_UNCLOSED_CN_DQ_RE, (m, key, sep, val) => (isZhQuotedSecretVM(val) ? `${key}${sep}“[REDACTED]` : m))
    .replace(REDACT_ZH_UNCLOSED_CN_CORNER_RE, (m, key, sep, val) => (isZhQuotedSecretVM(val) ? `${key}${sep}「[REDACTED]` : m))
    .replace(REDACT_ZH_BARE_RE, (m, key, sep, val) => (REDACT_HTTP_URL_RE.test(val) ? m : `${key}${sep}[REDACTED]`));
}

// 仅提取具有业务含义的回执结构化字段（剔除运行元数据键），保护无正文但有结构化结果的完成任务。
export function extractStructuredReceiptVM(task) {
  const r = task?.receipt || {};
  const hasDeclaredSchema = Boolean(task?.params?.receipt_schema && typeof task.params.receipt_schema === "object");
  let businessData = null;
  if (Array.isArray(r.data) && r.data.length > 0) {
    businessData = r.data;
  } else if (r.data && typeof r.data === "object") {
    const filtered = {};
    let count = 0;
    for (const [k, v] of Object.entries(r.data)) {
      if (RECEIPT_META_DATA_KEYS.has(k)) continue;
      if (v === undefined || v === null) continue;
      if (typeof v === "string" && !v.trim()) continue;
      if (Array.isArray(v) && v.length === 0) continue;
      if (typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0) continue;
      filtered[k] = v;
      count += 1;
    }
    if (count > 0) businessData = filtered;
  } else if (hasDeclaredSchema && r.data !== undefined) {
    businessData = r.data;
  }

  const transfer =
    r.transfer &&
    typeof r.transfer === "object" &&
    !Array.isArray(r.transfer) &&
    (String(r.transfer.summary || "").trim() ||
      (Array.isArray(r.transfer.artifacts) && r.transfer.artifacts.length > 0) ||
      (Array.isArray(r.transfer.open_questions) && r.transfer.open_questions.length > 0) ||
      (r.transfer.data && typeof r.transfer.data === "object" && Object.keys(r.transfer.data).length > 0))
      ? r.transfer
      : null;

  if (businessData === null && !transfer) return null;
  return {
    ...(businessData !== null ? { data: businessData } : {}),
    ...(transfer ? { transfer } : {}),
  };
}

// 明确旧错误码 → 通俗说明与建议。严格不猜测 #218 额度/限流/登录失效/恢复时间。
export function explainFailureVM(rawError, { state = "", agent = null, agentName = "", schemaValidation = null } = {}) {
  const errStr = String(rawError || "").trim();
  const redactedRaw = errStr ? redactSensitiveDisplayText(errStr) : "";
  const schemaErrors = Array.isArray(schemaValidation?.errors)
    ? schemaValidation.errors.map((e) => redactSensitiveDisplayText(String(e || ""))).filter(Boolean)
    : [];
  const prefixLabel = agentName ? `${agentName}：` : "";

  if (state === "rejected") {
    return {
      code: "rejected",
      known: true,
      summary: `${prefixLabel}操作未获审批通过`,
      suggestion: "如仍需执行，请核对操作影响后重新发起并完成审批。",
      rawEvidence: redactedRaw,
    };
  }
  if (/^receipt_schema_violation_lease_expired\b/i.test(errStr)) {
    return {
      code: "receipt_schema_violation_lease_expired",
      known: true,
      summary: `${prefixLabel}返回结果格式不符合要求，且已超过等待时间`,
      suggestion: "系统未自动重试（避免重复执行副作用）。可展开技术细节核对格式问题后再决定是否重新发起。",
      rawEvidence: redactedRaw || schemaErrors.join("\n"),
    };
  }
  if (/^receipt_schema_violation\b/i.test(errStr) || (schemaValidation?.status === "failed" && !errStr)) {
    return {
      code: "receipt_schema_violation",
      known: true,
      summary: `${prefixLabel}返回结果格式不符合要求`,
      suggestion: "可展开技术细节查看缺失或不符合要求的字段，调整要求后重试。",
      rawEvidence: redactedRaw || schemaErrors.join("\n"),
    };
  }
  if (/\btask_lease_expired\b/i.test(errStr)) {
    return {
      code: "task_lease_expired",
      known: true,
      summary: `${prefixLabel}执行超时，长时间未收到结果回报`,
      suggestion: "可先在助手与电脑页确认对应助手是否在线，再决定是否重试。",
      rawEvidence: redactedRaw,
    };
  }
  if (/\b(?:coordinator_deadline_exceeded|deadline_exceeded)\b/i.test(errStr)) {
    return {
      code: "deadline_exceeded",
      known: true,
      summary: `${prefixLabel}已超过本次协作的总时限，已停止继续推进`,
      suggestion: "可先查看已保留的阶段产出，如需继续请点击「继续推进」。",
      rawEvidence: redactedRaw,
    };
  }
  if (/\bunanswered_question_timeout\b/i.test(errStr)) {
    return {
      code: "unanswered_question_timeout",
      known: true,
      summary: `${prefixLabel}等待补充回复超时，协作已结束`,
      suggestion: "如需继续处理，请点击「继续推进」并补充说明。",
      rawEvidence: redactedRaw,
    };
  }
  if (/\b(?:coordinator_max_rounds_reached|max_rounds_reached_all_subtasks_terminal|max_rounds_exhausted_undelivered|max_rounds_exceeded)\b/i.test(errStr)) {
    return {
      code: "max_rounds_reached",
      known: true,
      summary: `${prefixLabel}已达到本次协作的轮次上限`,
      suggestion: "如目标尚未完成，可点击「继续推进」追加轮次。",
      rawEvidence: redactedRaw,
    };
  }
  if (/\bcoordinator_max_subtasks_reached\b/i.test(errStr)) {
    return {
      code: "max_subtasks_reached",
      known: true,
      summary: `${prefixLabel}已达到本次协作的子任务数量上限`,
      suggestion: "可先查看已保留的阶段产出，如需继续可点击「继续推进」追加额度。",
      rawEvidence: redactedRaw,
    };
  }
  if (/\bno_completed_output_to_skip\b/i.test(errStr)) {
    return {
      code: "no_completed_output_to_skip",
      known: true,
      summary: `${prefixLabel}当前步骤尚无已完成产出，无法直接带结果跳过`,
      suggestion: "建议先重试失败项，或核对风险后决定强制跳过或终止流程。",
      rawEvidence: redactedRaw,
    };
  }
  if (/\b(?:worker_offline|device_offline)\b/i.test(errStr)) {
    return {
      code: "offline",
      known: true,
      summary: `${prefixLabel}执行助手或关联电脑当前离线`,
      suggestion: "请等待对应电脑或助手恢复上线后再重试。",
      rawEvidence: redactedRaw,
    };
  }
  if (/^快捷命令执行超时/.test(errStr)) {
    return {
      code: "script_timeout",
      known: true,
      summary: `${prefixLabel}快捷命令执行超时`,
      suggestion: "可确认命令耗时是否超出限制，调整后重试。",
      rawEvidence: redactedRaw,
    };
  }
  if (/^本地未找到 Worker 配置/.test(errStr)) {
    return {
      code: "worker_config_missing",
      known: true,
      summary: `${prefixLabel}执行电脑上未找到对应的本地工具配置`,
      suggestion: "请在对应电脑检查工具配置并同步后重试。",
      rawEvidence: redactedRaw,
    };
  }
  if (/^审批超时/.test(errStr)) {
    return {
      code: "approval_timeout",
      known: true,
      summary: `${prefixLabel}等待审批超时，操作未执行`,
      suggestion: "如仍需执行，请重新发起并在有效期内完成审批。",
      rawEvidence: redactedRaw,
    };
  }
  if (/^审批无效或未批准/.test(errStr)) {
    return {
      code: "approval_invalid",
      known: true,
      summary: `${prefixLabel}未通过机主审批校验，任务未执行`,
      suggestion: "请重新发起任务并由机主本人审批放行。",
      rawEvidence: redactedRaw,
    };
  }
  if (agent && agent.online === false) {
    return {
      code: "agent_offline",
      known: true,
      summary: `${agentName || "对应助手"} 当前离线`,
      suggestion: "可等待对方恢复上线后再重试，或在助手与电脑页查看连接状态。",
      rawEvidence: redactedRaw,
    };
  }
  // 未知错误码与空错误均诚实返回「未收到明确失败原因」，绝不猜测额度/限流/登录失效或恢复时间。
  return {
    code: "unknown",
    known: false,
    summary: `${prefixLabel}未收到明确失败原因`,
    suggestion: redactedRaw
      ? "可展开下方脱敏技术证据查看原始返回信息，再决定是否重试。"
      : "未附带错误详情，可展开技术细节检查记录后再决定是否重试。",
    rawEvidence: redactedRaw || schemaErrors.join("\n"),
  };
}

function isParallelOrDagWorkflow(wf) {
  if (!wf || typeof wf !== "object") return false;
  if (wf.is_dag === true || wf.mode === "parallel" || wf.mode === "dag") return true;
  const steps = Array.isArray(wf.steps) ? wf.steps : [];
  if (steps.some((st) => Array.isArray(st?.depends_on))) return true;
  const stepStates = Array.isArray(wf.step_states) ? wf.step_states : [];
  if (stepStates.filter((ss) => ss?.status === "running").length > 1) return true;
  return false;
}

export function getReliableWorkflowStepTotal(wf) {
  if (!wf || isParallelOrDagWorkflow(wf)) return null;
  if (Array.isArray(wf.steps) && wf.steps.length > 0) return wf.steps.length;
  // 列表摘要通常不带 steps/step_states：仅当明确声明非 DAG/串行时，total_steps 才是可靠分母；
  // 缺少结构证据时绝不把 DAG 流程伪造成「第 X/Y 步」。
  if (wf.is_dag === false || wf.mode === "serial") {
    const total = Number(wf.total_steps);
    if (Number.isInteger(total) && total > 0) return total;
  }
  return null;
}

function hasMeaningfulReceiptData(data, { hasDeclaredSchema = false } = {}) {
  if (hasDeclaredSchema && data !== undefined && (data === null || typeof data !== "object")) {
    return true;
  }
  if (Array.isArray(data)) return data.length > 0;
  if (!data || typeof data !== "object") return false;
  for (const [k, v] of Object.entries(data)) {
    if (RECEIPT_META_DATA_KEYS.has(k)) continue;
    if (v === undefined || v === null) continue;
    if (typeof v === "string" && !v.trim()) continue;
    if (Array.isArray(v) && v.length === 0) continue;
    if (typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0) continue;
    return true;
  }
  return false;
}

// 兼容旧数据或精简回执：若 receipt.text 为空，则回退取任务消息流中最新一条 receipt 消息正文。
function getTaskReceiptText(task) {
  const direct = String(task?.receipt?.text || "").trim();
  if (direct) return direct;
  const msgs = Array.isArray(task?.messages) ? task.messages : [];
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i];
    if (m?.kind === "receipt" && String(m.body || "").trim()) {
      return String(m.body).trim();
    }
  }
  return "";
}

export function evaluateReceiptQualityVM(task) {
  if (!task || task.state !== "completed") return null;
  if (task.receipt_quality) return task.receipt_quality;
  const r = task.receipt || {};
  const summary = String(r.summary || "").trim();
  const text = getTaskReceiptText(task);
  const hasAtts = Array.isArray(r.attachments) && r.attachments.length > 0;
  const hasDelivs =
    (Array.isArray(task.deliverables) && task.deliverables.length > 0) ||
    (Array.isArray(r.deliverables) && r.deliverables.length > 0);
  const hasDeclaredSchema = Boolean(task.params?.receipt_schema && typeof task.params.receipt_schema === "object");
  const hasData = hasMeaningfulReceiptData(r.data, { hasDeclaredSchema });
  const hasTransfer = Boolean(
    r.transfer &&
      typeof r.transfer === "object" &&
      !Array.isArray(r.transfer) &&
      (String(r.transfer.summary || "").trim() ||
        (Array.isArray(r.transfer.artifacts) && r.transfer.artifacts.length > 0) ||
        (Array.isArray(r.transfer.open_questions) && r.transfer.open_questions.length > 0) ||
        (r.transfer.data && typeof r.transfer.data === "object" && Object.keys(r.transfer.data).length > 0))
  );
  if (!summary && !text && !hasAtts && !hasDelivs && !hasData && !hasTransfer) return "empty";
  if (summary && !text && !hasAtts && !hasDelivs && !hasData && !hasTransfer) return "summary_only";
  return "verified";
}

// 剥离中台自动附加的负责人协作指引、不可信回执围栏与协议标记，让主视图只呈现人话需求或结论。
export function stripProtocolNoise(rawText, task = null) {
  let s = String(rawText || "");
  if (!s) return "";
  const coord = task?.params?.coordinator;
  if (coord && Number.isInteger(coord.guide_offset) && coord.guide_offset >= 0 && coord.guide_offset <= s.length) {
    s = s.slice(0, coord.guide_offset);
  }
  // 兜底去除系统注入的协议指引与围栏；对协议标签仅剥壳保留业务正文，避免误删用户内容
  // 注意：不可加 /m 标志，否则 $ 会在指引首行末尾提前截断匹配
  s = s
    .replace(/\n*---\s*\n+(?:##\s*)?【负责人(?:异步)?协作指引[\s\S]*?(?=\n---\n|$)/, "")
    .replace(/\n*(?:##\s*)?【负责人(?:异步)?协作指引[\s\S]*?(?=\n---\n|$)/, "")
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "")
    .replace(/&lt;system-reminder&gt;[\s\S]*?&lt;\/system-reminder&gt;/gi, "")
    .replace(/<\/?(?:coordinator-[a-z0-9_-]+|a2a-[a-z0-9_-]+|untrusted-[a-z0-9_-]+|external-check-data)(?:\s+[^>]*)?>/gi, "")
    .replace(/\[A2A_FLOW:\s*(?:CONTINUE|STOP)\]/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return s;
}

export function isCoordinatorTaskVM(task) {
  return Boolean(task?.params?.coordinator?.enabled);
}

export function isCoordinatorSubtaskVM(task) {
  return task?.source === "coordinator_subtask" || Boolean(task?.params?._coord_subtask?.root_task_id);
}

export function isZeroActionProactiveTurn(task, { directSubtaskCount = 0, sentInstructionCount = 0, finalTaskIds = null } = {}) {
  if (!isCoordinatorTaskVM(task)) return false;
  const c = task.params?.coordinator || {};
  if (c.wake_kind !== "proactive" && c.wake_reason !== "proactive") return false;
  if (task.state !== "completed") return false;
  if (directSubtaskCount > 0) return false;
  if (sentInstructionCount > 0) return false;
  if (finalTaskIds && finalTaskIds.has(task.id)) return false;
  return true;
}

export function splitAttachmentsByRole(attachments, fallbackRole = "user_input") {
  const userInput = [];
  const deliverables = [];
  const workerArtifacts = [];
  const internalHandoffs = [];
  for (const att of Array.isArray(attachments) ? attachments : []) {
    if (!att) continue;
    const role = typeof att === "object" && att.attachment_role ? String(att.attachment_role) : fallbackRole;
    if (role === "internal_handoff") internalHandoffs.push(att);
    else if (role === "deliverable") deliverables.push(att);
    else if (role === "worker_artifact") workerArtifacts.push(att);
    else userInput.push(att);
  }
  return { userInput, deliverables, workerArtifacts, internalHandoffs };
}

// 全站统一发起人/成员/设备/控制端展示映射（供 utils.js 与视图模型共用，避免两处文案分叉）。
export const SPECIAL_ACTOR_LABELS = Object.freeze({
  owner: "我",
  console: "控制台",
  hub: "中台",
  "hub:cron": "定时触发",
  "hub:event": "事件触发",
  "hub-stale-reaper": "系统超时检测",
  "hub-approval-timeout": "审批超时处理",
});

export function formatActorDisplayName(
  actorId,
  agentMap = null,
  controllerMap = null,
  { emptyLabel = "我", maskUnknownController = false } = {}
) {
  const raw = String(actorId ?? "").trim();
  if (!raw) return emptyLabel;
  if (Object.prototype.hasOwnProperty.call(SPECIAL_ACTOR_LABELS, raw)) {
    return SPECIAL_ACTOR_LABELS[raw];
  }
  const ctl = controllerMap && typeof controllerMap.get === "function"
    ? controllerMap.get(raw)
    : controllerMap?.[raw];
  if (ctl) {
    const ctlName = String(ctl.name || "").trim();
    if (ctlName) return ctlName;
    return maskUnknownController ? "外部控制台" : raw;
  }
  if (maskUnknownController && raw.startsWith("ctl_")) return "外部控制台";
  const ag = agentMap && typeof agentMap.get === "function"
    ? agentMap.get(raw)
    : agentMap?.[raw];
  if (ag) {
    const name = String(ag.name || raw).trim();
    const dev = String(ag.device_name || ag.device_id || "").trim();
    if ((ag.kind === "device-worker" || dev) && dev && !name.startsWith(`${dev} · `)) {
      return `${dev} · ${name}`;
    }
    return name;
  }
  return raw;
}

function getActorDisplayName(actorId, agentMap, controllerMap = null) {
  return formatActorDisplayName(actorId, agentMap, controllerMap, {
    emptyLabel: "未知成员",
    maskUnknownController: true,
  });
}

function formatTaskProgressText(progress) {
  if (!progress || typeof progress !== "object") return "";
  const parts = [];
  if (progress.stage && String(progress.stage).trim()) parts.push(String(progress.stage).trim());
  const detailText = String(progress.detail || progress.message || "").trim();
  if (detailText) parts.push(detailText);
  const rawPct = progress.pct ?? progress.percent;
  if (typeof rawPct === "number" && Number.isFinite(rawPct)) {
    const clamped = Math.max(0, Math.min(100, Math.round(rawPct)));
    parts.push(`${clamped}%`);
  }
  return parts.join(" · ");
}

const FAILURE_LABELS_VM = {
  quota_exhausted: "额度阻塞",
  rate_limited: "暂时限流",
  auth_expired: "需重新登录",
  provider_error: "服务暂不可用",
  task_error: "执行失败",
  unknown: "执行失败",
};

function formatResetShortVM(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "";
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${min}`;
}

// 统一解析任务失败视图（优先 #223 结构化字段，缺失或 unknown 时回退 #222 explainFailureVM，绝不从原文猜测额度/恢复时间）。
export function resolveTaskFailureInfo(task, { agent = null, agentName = "", schemaValidation = null, includeAgentPrefix = false } = {}) {
  if (!task || typeof task !== "object") return null;
  const f = task.failure && typeof task.failure === "object" ? task.failure : null;
  const meta = task.receipt?.meta && typeof task.receipt.meta === "object" ? task.receipt.meta : null;
  const rawClass = String(f?.error_class || meta?.error_class || "").trim().toLowerCase();
  if (!rawClass && !FAILED_STATES.has(task.state)) return null;
  const hasStructuredClass = rawClass in FAILURE_LABELS_VM && rawClass !== "unknown";
  const redactedRaw = task.error_message ? redactSensitiveDisplayText(String(task.error_message).trim()) : "";
  if (!hasStructuredClass) {
    const legacy = explainFailureVM(task.error_message, {
      state: task.state,
      agent,
      agentName: includeAgentPrefix ? agentName : "",
      schemaValidation,
    });
    const rawMetaErr = String(f?.error_text ?? meta?.error_text ?? "").trim();
    const redactedMetaErr = rawMetaErr ? redactSensitiveDisplayText(rawMetaErr) : "";
    const errorProvider = String(f?.error_provider || meta?.error_provider || "").trim();
    const label = task.state === "rejected" ? "审批被拒" : "执行失败";
    return {
      error_class: rawClass in FAILURE_LABELS_VM ? rawClass : "unknown",
      error_provider: errorProvider,
      reset_at: null,
      estimated: false,
      error_text: redactedMetaErr,
      rawEvidence: redactedMetaErr || legacy.rawEvidence,
      label,
      summary: legacy.summary,
      suggestion: legacy.suggestion,
      code: legacy.code,
      known: legacy.known,
      leader_hint: f?.leader_hint ? redactSensitiveDisplayText(String(f.leader_hint).trim()) : "",
      isCapacityBlocked: false,
      isAuthExpired: false,
      canDirectRetry: true,
    };
  }
  const errorClass = rawClass;
  const errorProvider = String(f?.error_provider || meta?.error_provider || "").trim();
  const isEstimated = Boolean(f?.estimated ?? meta?.estimated);
  const rawResetAt = f?.reset_at || meta?.reset_at || null;
  const resetAt = !isEstimated && errorClass !== "auth_expired" ? rawResetAt : null;
  const rawErrText = String(f?.error_text ?? meta?.error_text ?? "").trim();
  const errorText = rawErrText ? redactSensitiveDisplayText(rawErrText) : "";
  const label = String(f?.label || FAILURE_LABELS_VM[errorClass] || "执行失败");
  const isCapacityBlocked = errorClass === "quota_exhausted" || errorClass === "rate_limited";
  const isAuthExpired = errorClass === "auth_expired";
  const canDirectRetry = !isCapacityBlocked && !isAuthExpired;
  const provPart = errorProvider ? `（${errorProvider}）` : "";
  const resetPart = resetAt ? formatResetShortVM(resetAt) : "";
  let summary = "";
  let suggestion = "";
  let code = errorClass;
  let known = true;
  let rawEvidence = errorText || redactedRaw;

  if (errorClass === "quota_exhausted") {
    const candidate = !isEstimated && f?.summary ? redactSensitiveDisplayText(String(f.summary).trim()) : "";
    // 无明确 reset_at 时绝不透传可能夹带估算恢复时间的摘要文案。
    const rawSummary = candidate && (Boolean(resetPart) || !candidate.includes("预计")) ? candidate : "";
    summary = rawSummary || `额度阻塞${provPart}${resetPart ? `，预计 ${resetPart} 恢复` : "，暂无法确认恢复时间"}`;
    suggestion = resetPart
      ? "当前渠道额度暂不可用，请等待预计恢复时间后再试，或改派其他可用模型/助手。"
      : "当前渠道额度暂不可用，未提供明确恢复时间；请等待额度重置，或改派其他可用模型/助手。";
  } else if (errorClass === "rate_limited") {
    const candidate = !isEstimated && f?.summary ? redactSensitiveDisplayText(String(f.summary).trim()) : "";
    const rawSummary = candidate && (Boolean(resetPart) || !candidate.includes("预计")) ? candidate : "";
    summary = rawSummary || `暂时限流${provPart}${resetPart ? `，预计 ${resetPart} 恢复` : "，暂无法确认恢复时间"}`;
    suggestion = resetPart
      ? "请求触发限流，请等待预计恢复时间后再试，或改派其他可用模型/助手。"
      : "请求触发限流，未提供明确恢复时间；请稍后再试，或改派其他可用模型/助手。";
  } else if (errorClass === "auth_expired") {
    const rawSummary = f?.summary ? redactSensitiveDisplayText(String(f.summary).trim()) : "";
    summary = rawSummary || `登录已过期${provPart}，请在本机重新登录或授权`;
    suggestion = "该渠道登录或授权已失效，直接重试无法恢复；请先在本机重新登录或授权，或改派其他可用渠道/助手。";
  } else if (errorClass === "provider_error") {
    const rawSummary = f?.summary ? redactSensitiveDisplayText(String(f.summary).trim()) : "";
    summary = rawSummary || `上游 AI 服务暂时不可用${provPart}`;
    suggestion = "上游服务暂时异常，可稍后重试或改派其他助手。";
  } else {
    const legacy = explainFailureVM(task.error_message, {
      state: task.state,
      agent,
      agentName: "",
      schemaValidation,
    });
    if (legacy.known) {
      code = legacy.code;
      summary = legacy.summary;
      suggestion = legacy.suggestion;
      rawEvidence = errorText || legacy.rawEvidence;
    } else if (f?.summary && String(f.summary).trim()) {
      summary = redactSensitiveDisplayText(String(f.summary).trim());
      suggestion = rawEvidence
        ? "可展开下方脱敏技术证据查看原始返回信息，再决定是否重试。"
        : "可检查任务详情后再决定是否重试。";
    } else {
      known = false;
      code = legacy.code;
      summary = legacy.summary;
      suggestion = legacy.suggestion;
      rawEvidence = errorText || legacy.rawEvidence;
    }
  }

  const finalSummary = includeAgentPrefix && agentName && summary && !summary.startsWith(`${agentName}：`)
    ? `${agentName}：${summary}`
    : summary;
  return {
    error_class: errorClass,
    error_provider: errorProvider,
    reset_at: resetAt,
    estimated: isEstimated,
    error_text: errorText,
    rawEvidence,
    label,
    summary: finalSummary,
    suggestion,
    code,
    known,
    leader_hint: f?.leader_hint ? redactSensitiveDisplayText(String(f.leader_hint).trim()) : "",
    isCapacityBlocked,
    isAuthExpired,
    canDirectRetry,
  };
}

function resolveWorkflowFailureInfoVM(workflowRun, tasks = [], { agentMap = null, controllerMap = null } = {}) {
  if (workflowRun?.failure && typeof workflowRun.failure === "object" && workflowRun.failure.error_class) {
    return resolveTaskFailureInfo(
      { state: "failed", failure: workflowRun.failure, error_message: workflowRun.error_message },
      { agentName: workflowRun.playbook_name || "" }
    );
  }
  const curIdx = Number(workflowRun?.current_step_index ?? 0);
  const curTaskIds = Array.isArray(workflowRun?.step_states?.[curIdx]?.task_ids)
    ? new Set(workflowRun.step_states[curIdx].task_ids)
    : null;
  const candidateTasks = (Array.isArray(tasks) ? tasks : []).filter((t) => {
    if (!t || !FAILED_STATES.has(t.state)) return false;
    if (curTaskIds && curTaskIds.size > 0) return curTaskIds.has(t.id);
    return Boolean(workflowRun?.id && t.run_id === workflowRun.id);
  });
  if (candidateTasks.length > 0) {
    const infos = candidateTasks
      .map((t) => {
        const ag = agentMap instanceof Map ? agentMap.get(t.to_agent_id) : agentMap?.[t.to_agent_id];
        const agName = getActorDisplayName(t.to_agent_id, agentMap, controllerMap);
        return resolveTaskFailureInfo(t, { agent: ag, agentName: agName });
      })
      .filter(Boolean);
    if (infos.length === candidateTasks.length && infos.every((info) => info.canDirectRetry === false)) {
      return infos[0];
    }
  }
  return explainFailureVM(workflowRun?.error_message, { agentName: workflowRun?.playbook_name || "" });
}

function getAttentionFailCount(th) {
  if (th?.needs_attention_fail_count !== undefined && th?.needs_attention_fail_count !== null) {
    return Number(th.needs_attention_fail_count) || 0;
  }
  return Number(th?.unresolved_failed_count || 0);
}

// 左侧列表单条线程摘要投影：极简双行卡片（标题+时间 / 状态点+诚实一句进展+最多3个头像）。
export function buildThreadListItem(th, { agentMap = null, controllerMap = null } = {}) {
  const st = th?.states || {};
  const workingCount = Number(st.working || 0);
  const submittedCount = Number(st.submitted || 0);
  const activeTaskCount = workingCount + submittedCount;
  const pendingCount =
    Number(th?.pending_action_count || 0) +
    (th?.workflow?.status === "waiting_confirm" || th?.workflow?.status === "paused_error" ? 1 : 0);
  const attentionFailCount = getAttentionFailCount(th);
  const capacityBlockedCount = Number(th?.capacity_blocked_count || 0);
  const authBlockedCount = Number(th?.auth_blocked_count || 0);
  const wfStatus = th?.workflow?.status || "";
  const coordStatus = th?.coordinator?.status || "";
  const isCoordActive = ACTIVE_COORD_STATUSES.has(coordStatus);
  const isWfActive = RUNNING_WF_STATUSES.has(wfStatus);
  const isActive = activeTaskCount > 0 || isCoordActive || isWfActive;
  const isAbnormal =
    attentionFailCount > 0 ||
    coordStatus === "failed";
  const isStopped =
    !isActive &&
    !pendingCount &&
    !isAbnormal &&
    (coordStatus === "stopped" ||
      wfStatus === "canceled" ||
      (Number(st.canceled || 0) > 0 && Number(st.completed || 0) === 0));

  let overallStatus = "completed";
  let statusDotTone = "green";
  let subtitle = "已完成";

  if (pendingCount > 0) {
    overallStatus = "pending";
    statusDotTone = "amber";
    if (th?.workflow?.status === "waiting_confirm") {
      subtitle = "待你确认进入下一步";
    } else if (th?.workflow?.status === "paused_error") {
      subtitle = "流程受阻 · 待你处理";
    } else if ((st["auth-required"] || 0) > 0 && (st["input-required"] || 0) > 0) {
      subtitle = `待你审批与回复（${pendingCount} 项）`;
    } else if ((st["auth-required"] || 0) > 0) {
      subtitle = `待你审批${(st["auth-required"] || 0) > 1 ? `（${st["auth-required"]} 项）` : ""}`;
    } else {
      subtitle = `待你回复${(st["input-required"] || 0) > 1 ? `（${st["input-required"]} 项）` : ""}`;
    }
  } else if (isActive) {
    overallStatus = "active";
    statusDotTone = "blue";
    if (th?.workflow && isWfActive) {
      const totalSteps = getReliableWorkflowStepTotal(th.workflow);
      const rawStepIdx = Number(th.workflow.current_step_index ?? 0);
      const stepName = String(th.workflow.current_step_name || "").trim();
      if (totalSteps !== null && Number.isFinite(rawStepIdx)) {
        const stepNum = Math.min(Math.max(Math.trunc(rawStepIdx) + 1, 1), totalSteps);
        subtitle = `第 ${stepNum}/${totalSteps} 步${stepName ? ` · ${stepName}` : ""}`;
      } else {
        subtitle = stepName ? `进行中 · ${stepName}` : "进行中";
      }
    } else if (th?.coordinator && isCoordActive) {
      if (workingCount > 0 && submittedCount > 0) {
        subtitle = `协作中 · ${workingCount} 项执行中，${submittedCount} 项排队`;
      } else if (workingCount > 0) {
        subtitle = `协作中 · ${workingCount} 项执行中`;
      } else if (submittedCount > 0) {
        subtitle = `协作中 · ${submittedCount} 项排队等待开始`;
      } else {
        subtitle = "协作中 · 暂未收到阶段进展";
      }
    } else if (workingCount > 0) {
      subtitle = workingCount > 1 ? `${workingCount} 项正在处理` : "正在处理，暂未收到阶段进展";
    } else {
      subtitle = "排队等待开始";
    }
  } else if (isAbnormal) {
    overallStatus = "abnormal";
    statusDotTone = "red";
    if (coordStatus === "failed") {
      subtitle = "协作未完成 · 需处理";
    } else if (authBlockedCount > 0 && authBlockedCount === attentionFailCount) {
      subtitle = `需重新登录${authBlockedCount > 1 ? `（${authBlockedCount} 项）` : ""}`;
    } else {
      subtitle = `执行异常${attentionFailCount > 1 ? `（${attentionFailCount} 项）` : ""}`;
    }
  } else if (capacityBlockedCount > 0 && coordStatus !== "completed" && wfStatus !== "completed") {
    overallStatus = "capacity_blocked";
    statusDotTone = "amber";
    subtitle = `额度阻塞${capacityBlockedCount > 1 ? `（${capacityBlockedCount} 项）` : ""}`;
  } else if (isStopped) {
    overallStatus = "stopped";
    statusDotTone = "gray";
    subtitle =
      coordStatus === "stopped"
        ? "已停止"
        : wfStatus === "canceled"
          ? "已终止"
          : "已取消";
  } else {
    overallStatus = "completed";
    statusDotTone = "green";
    if (th?.coordinator?.status === "completed") {
      subtitle = `协作完成 · ${th.coordinator.total_subtasks || th.task_count || 1} 项记录`;
    } else if (th?.workflow?.status === "completed") {
      subtitle = "流程已完成";
    } else {
      subtitle = "已完成";
    }
  }

  const isEvent = Boolean(th?.is_event);
  const isCron = Boolean(th?.is_cron);
  const isScheduled = Boolean(th?.is_scheduled || isCron || isEvent);
  // 仅依据服务端可信调度元数据生成轻标识，绝不根据标题前缀猜测；
  // 已有显式 is_cron / is_event 字段时按真实归属展示，不把未知继承 schedule_id 强行归为「定时」。
  const hasExplicitKind = th?.is_cron !== undefined || th?.is_event !== undefined;
  const originBadges = [];
  if (isCron || (!hasExplicitKind && isScheduled && !isEvent)) originBadges.push("定时");
  if (isEvent) originBadges.push("事件");
  const isRoutineScheduled = isScheduled && (overallStatus === "completed" || overallStatus === "stopped");
  const agents = [...new Set((Array.isArray(th?.agents) ? th.agents : []).filter(Boolean))];

  const hasNonTerminalWf = NON_TERMINAL_WF_STATUSES.has(wfStatus);
  const cancelKind = isCoordActive
    ? "coordinator"
    : hasNonTerminalWf
      ? "workflow"
      : activeTaskCount > 0 || pendingCount > 0
        ? "task"
        : "";
  const canCancel = Boolean(cancelKind);
  const cancelLabel =
    cancelKind === "coordinator"
      ? "停止"
      : cancelKind === "workflow"
        ? "终止"
        : cancelKind === "task"
          ? "取消"
          : "";
  const cancelTitle =
    cancelKind === "coordinator"
      ? "停止协作并取消在途任务"
      : cancelKind === "workflow"
        ? "终止该协作流程"
        : cancelKind === "task"
          ? (workingCount === 0 && submittedCount > 0 ? "取消排队中的任务" : "取消任务")
          : "";
  const cancelPhase =
    cancelKind === "task" && workingCount === 0 && submittedCount > 0 && pendingCount === 0
      ? "queued"
      : "active";

  return {
    context_id: th.context_id,
    title: th.title || th.context_id,
    updated_at: Number(th.updated_at || 0),
    created_at: Number(th.created_at || 0),
    from_node: th.from_node || "",
    fromName: getActorDisplayName(th.from_node || "owner", agentMap, controllerMap),
    agents,
    visibleAgents: agents.slice(0, 3).map((id) => ({ id, name: getActorDisplayName(id, agentMap, controllerMap) })),
    extraAgentCount: Math.max(0, agents.length - 3),
    overallStatus,
    statusDotTone,
    subtitle,
    isScheduled,
    isCron,
    isEvent,
    originBadges,
    isRoutineScheduled,
    isActive,
    canCancel,
    cancelKind,
    cancelLabel,
    cancelTitle,
    cancelPhase,
    cancelWorkflowId: cancelKind === "workflow" ? String(th?.workflow?.id || "") : "",
    cancelCoordRootId: cancelKind === "coordinator" ? String(th?.coordinator?.root_task_id || "") : "",
    pendingCount,
    attentionFailCount,
    capacityBlockedCount,
    authBlockedCount,
    raw: th,
  };
}

// 构建左侧列表视图模型：4 个筛选 Tab（全部/进行中/待处理/异常）。
// 「全部」包含手动、定时、事件触发的正常完成、已停止和异常记录，不再折叠排除例行完成的自动化；
// 首页仍可通过 item.isRoutineScheduled 过滤例行完成记录。
export function buildThreadListModel(
  threads,
  {
    filter = "all",
    agentMap = null,
    controllerMap = null,
    attentionHasMore = false,
  } = {}
) {
  const allItems = (Array.isArray(threads) ? threads : []).map((th) => buildThreadListItem(th, { agentMap, controllerMap }));

  const counts = {
    all: allItems.length,
    active: allItems.filter((item) => item.overallStatus === "active").length,
    pending: allItems.filter((item) => item.overallStatus === "pending").length,
    abnormal: allItems.filter((item) => item.overallStatus === "abnormal").length,
  };

  let visibleItems = allItems;
  if (filter === "active") {
    visibleItems = allItems.filter((item) => item.overallStatus === "active");
  } else if (filter === "pending") {
    visibleItems = allItems.filter((item) => item.overallStatus === "pending");
  } else if (filter === "abnormal") {
    visibleItems = allItems.filter((item) => item.overallStatus === "abnormal");
  }

  return {
    filter,
    counts,
    attentionHasMore: Boolean(attentionHasMore),
    visibleItems,
  };
}

function buildTextPreview(text, maxLines = 4, maxChars = 320) {
  const clean = String(text || "").trim();
  if (!clean) return { preview: "", isLong: false };
  const lines = clean.split(/\r?\n/);
  const clippedLines = lines.slice(0, maxLines).join("\n");
  if (lines.length > maxLines || clippedLines.length > maxChars) {
    const base = clippedLines.length > maxChars ? clippedLines.slice(0, maxChars) : clippedLines;
    return { preview: `${base.trimEnd()}…`, isLong: true };
  }
  return { preview: clean, isLong: false };
}

function isRedundantWithTitle(title, reqText) {
  const t = String(title || "").replace(/\s+/g, " ").trim();
  const r = String(reqText || "").replace(/\s+/g, " ").trim();
  if (!r) return true;
  if (!t) return false;
  if (t === r) return true;
  return r.length <= 100 && r.startsWith(t) && r.length - t.length <= 16;
}

function collectFailureItems(tasks, { agentMap = null, controllerMap = null, coordinator = null, workflowRun = null } = {}) {
  const items = [];
  const seenKey = new Set();
  const push = (item) => {
    const key = `${item.code}|${item.agentName}|${item.summary}|${item.rawEvidence}`;
    if (seenKey.has(key)) return;
    seenKey.add(key);
    items.push(item);
  };
  if (coordinator?.status === "failed" && coordinator?.error_message) {
    const agentName = getActorDisplayName(coordinator.agent_id, agentMap, controllerMap);
    const info = explainFailureVM(coordinator.error_message, { agentName });
    push({ taskId: coordinator.final_task_id || coordinator.root_task_id || "", agentName, state: "failed", ...info });
  }
  if (workflowRun?.status === "paused_error" && workflowRun?.error_message) {
    const info = resolveWorkflowFailureInfoVM(workflowRun, tasks, { agentMap, controllerMap });
    push({ taskId: "", agentName: workflowRun.playbook_name || "协作流程", state: "failed", ...info });
  }
  const failedTasks = tasks.filter((t) => FAILED_STATES.has(t.state));
  for (const t of failedTasks) {
    const ag = agentMap instanceof Map ? agentMap.get(t.to_agent_id) : agentMap?.[t.to_agent_id];
    const agName = getActorDisplayName(t.to_agent_id, agentMap, controllerMap);
    const schemaValidation = t.receipt_schema_validation || t.progress?.receipt_schema_validation || null;
    const info = resolveTaskFailureInfo(t, { agent: ag, agentName: agName, schemaValidation, includeAgentPrefix: true });
    push({ taskId: t.id, agentName: agName, state: t.state, ...info });
  }
  if (!items.length) {
    push({
      taskId: "",
      agentName: "",
      state: "failed",
      code: "unknown",
      known: false,
      summary: "未收到明确失败原因",
      suggestion: "未附带错误详情，可展开技术细节检查记录后再决定是否重试。",
      rawEvidence: "",
    });
  }
  return items;
}

function inferVerifiableFailureReason(tasks, opts = {}) {
  const items = collectFailureItems(tasks, opts);
  return items.slice(0, 3).map((it) => it.summary).join("；");
}

function collectUniqueDeliverables(tasks) {
  const byKey = new Map();
  for (const t of tasks) {
    for (const d of Array.isArray(t?.deliverables) ? t.deliverables : []) {
      const k = String(d?.url || d?.uri || "");
      if (k && !byKey.has(k)) byKey.set(k, { kind: "link", ...d, task_id: t.id, agent_id: t.to_agent_id });
    }
    const { deliverables } = splitAttachmentsByRole(t?.receipt?.attachments, "deliverable");
    for (const att of deliverables) {
      const k = String(att?.id || att?.file_id || att?.uri || att?.url || att?.name || "");
      if (k && !byKey.has(k)) byKey.set(k, { kind: "attachment", ...att, task_id: t.id, agent_id: t.to_agent_id });
    }
  }
  return [...byKey.values()];
}

// 收集非 internal_handoff 的有效回执附件（含 worker_artifact），避免无正文单任务/终态任务丢失交付附件。
function collectResultAttachments(tasks, existingDeliverables = []) {
  const seen = new Set(
    existingDeliverables
      .filter((d) => d?.kind === "attachment")
      .map((d) => String(d?.id || d?.file_id || d?.uri || d?.url || d?.name || ""))
      .filter(Boolean)
  );
  const out = [];
  for (const t of tasks) {
    const split = splitAttachmentsByRole(t?.receipt?.attachments, "worker_artifact");
    for (const att of [...split.deliverables, ...split.workerArtifacts, ...split.userInput]) {
      const k = String(att?.id || att?.file_id || att?.uri || att?.url || att?.name || "");
      if (k && seen.has(k)) continue;
      if (k) seen.add(k);
      out.push(att);
    }
  }
  return out;
}

export function parseMixedTimestampMs(raw) {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === "string") {
    const s = raw.trim();
    if (!s) return null;
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      return Number.isFinite(n) && n > 0 ? n : null;
    }
    const parsed = Date.parse(s);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function buildNodeTimeline(task, taskActivities = []) {
  const items = [];
  let idx = 0;
  for (const act of Array.isArray(taskActivities) ? taskActivities : []) {
    const timeMs = parseMixedTimestampMs(act?.created_at);
    items.push({
      source: "activity",
      kind: act.kind || "progress",
      source_type: act.source_type || "",
      actor: act.actor_id || task.to_agent_id,
      body: act.body || "",
      evidence: Array.isArray(act.evidence) ? act.evidence : [],
      created_at: timeMs !== null ? timeMs : (act.created_at || ""),
      timeMs,
      seq: typeof act?.transcript_meta?.seq === "number" ? act.transcript_meta.seq : null,
      id: act.id,
      origIndex: idx++,
      raw: act,
    });
  }
  // 从 messages 中提取人机/上下游交互事件（排除纯 status 噪声与重复 dispatch/receipt）
  for (const m of Array.isArray(task?.messages) ? task.messages : []) {
    if (!m || !["question", "answer", "auth_request", "auth_decision", "steer", "instruction", "error", "retry", "cancel"].includes(m.kind)) {
      continue;
    }
    const timeMs = parseMixedTimestampMs(m.created_at);
    items.push({
      source: "message",
      kind: m.kind,
      source_type: "",
      actor: m.from_node || "",
      body: m.body || "",
      data: m.data || {},
      attachments: Array.isArray(m.attachments) ? m.attachments : [],
      created_at: timeMs !== null ? timeMs : (m.created_at || ""),
      timeMs,
      seq: null,
      id: m.id,
      origIndex: idx++,
      raw: m,
    });
  }
  items.sort((a, b) => {
    const aValid = a.timeMs !== null;
    const bValid = b.timeMs !== null;
    if (aValid && bValid && a.timeMs !== b.timeMs) return a.timeMs - b.timeMs;
    if (aValid !== bValid) return aValid ? -1 : 1;
    // 同时间稳定排序：若均为摘录按顺序 seq，否则按消息/活动来源、主键 id、原始索引。
    if (a.source_type === "runtime_transcript" && b.source_type === "runtime_transcript") {
      if (a.seq !== null && b.seq !== null && a.seq !== b.seq) return a.seq - b.seq;
    }
    if (a.source !== b.source) return a.source === "message" ? -1 : 1;
    const aId = Number(a.id);
    const bId = Number(b.id);
    if (Number.isFinite(aId) && Number.isFinite(bId) && aId !== bId) return aId - bId;
    return a.origIndex - b.origIndex;
  });
  return items;
}

function buildProcessNode(task, { agentMap = null, controllerMap = null, activitiesByTask = null, followUps = [], triggerActivity = null, roleLabel = "", now = Date.now() } = {}) {
  const taskActs = activitiesByTask instanceof Map
    ? (activitiesByTask.get(task.id) || [])
    : (activitiesByTask?.[task.id] || []);
  const quality = evaluateReceiptQualityVM(task);
  const isActive = task.state === "working" || task.state === "submitted";
  const isTerminal = TERMINAL_STATES.has(task.state);
  const cleanInput = stripProtocolNoise(task.input_text, task);
  const receiptText = getTaskReceiptText(task);
  const receiptSummary = String(task.receipt?.summary || "").trim();
  const structuredResult = extractStructuredReceiptVM(task);
  const progressText = formatTaskProgressText(task.progress);
  const agObj = agentMap instanceof Map ? agentMap.get(task.to_agent_id) : agentMap?.[task.to_agent_id];
  const agentName = getActorDisplayName(task.to_agent_id, agentMap, controllerMap);
  const schemaValidation = task.receipt_schema_validation || task.progress?.receipt_schema_validation || null;
  const failureInfo = FAILED_STATES.has(task.state)
    ? resolveTaskFailureInfo(task, { agent: agObj, agentName: "", schemaValidation })
    : null;

  const inputAttSplit = splitAttachmentsByRole(task.attachments, "user_input");
  const receiptAttSplit = splitAttachmentsByRole(task.receipt?.attachments, "worker_artifact");
  const businessAttachments = [
    ...inputAttSplit.userInput,
    ...receiptAttSplit.deliverables,
    ...receiptAttSplit.workerArtifacts,
  ];
  const receiptBusinessAttCount = receiptAttSplit.deliverables.length + receiptAttSplit.workerArtifacts.length;
  const internalHandoffs = [
    ...inputAttSplit.internalHandoffs,
    ...receiptAttSplit.internalHandoffs,
  ];

  const completedFallbackResult = () => {
    if (receiptSummary) return receiptSummary;
    if (receiptText) return receiptText.split(/\r?\n/)[0];
    if (receiptBusinessAttCount > 0) return `已返回 ${receiptBusinessAttCount} 个附件（无正文）`;
    if (Array.isArray(task.deliverables) && task.deliverables.length > 0) return `已返回 ${task.deliverables.length} 项交付物（无正文）`;
    if (structuredResult) return "已返回结构化结果（无正文）";
    if (quality === "empty") return "未收到有效交付内容（空回执）";
    return "已完成";
  };

  const shortResult =
    task.state === "completed"
      ? completedFallbackResult().slice(0, 120)
      : FAILED_STATES.has(task.state)
        ? String(failureInfo?.summary || "未收到明确失败原因").slice(0, 120)
        : task.state === "canceled"
          ? "已取消"
          : task.state === "auth-required"
            ? "等待机主审批"
            : task.state === "input-required"
              ? "等待补充回复"
              : task.state === "working"
                ? (progressText || (taskActs.length ? String(taskActs[taskActs.length - 1].body || "正在处理，暂未收到阶段进展").slice(0, 120) : "正在处理，暂未收到阶段进展"))
                : "排队等待开始";

  const createdAtMs = Number(task.created_at || 0);
  const claimedAtMs = Number(task.claimed_at || 0);
  const completedAtMs = Number(task.completed_at || task.updated_at || task.created_at || 0);
  const durationMs =
    createdAtMs && (task.completed_at || isTerminal)
      ? Math.max(0, completedAtMs - createdAtMs)
      : null;

  // 排队等待与实际执行分开计算（仅在存在可靠 claimed_at 时拆分，不伪造）。
  let timingPhase = isTerminal ? "terminal" : (task.state === "working" ? "working" : (task.state === "submitted" ? "queued" : "pending"));
  let queueWaitMs = null;
  let execDurationMs = null;
  if (task.state === "submitted" && createdAtMs > 0) {
    queueWaitMs = Math.max(0, now - createdAtMs);
  } else if (task.state === "working") {
    if (claimedAtMs > 0) {
      if (createdAtMs > 0 && claimedAtMs >= createdAtMs) queueWaitMs = claimedAtMs - createdAtMs;
      execDurationMs = Math.max(0, now - claimedAtMs);
    } else if (createdAtMs > 0) {
      execDurationMs = Math.max(0, now - createdAtMs);
    }
  } else if (isTerminal && claimedAtMs > 0) {
    if (createdAtMs > 0 && claimedAtMs >= createdAtMs) queueWaitMs = claimedAtMs - createdAtMs;
    if (completedAtMs >= claimedAtMs) execDurationMs = completedAtMs - claimedAtMs;
  }

  const recentActivities = isActive ? taskActs.slice(-3) : [];
  const t3Pulse = task.progress?.t3_pulse && typeof task.progress.t3_pulse === "object" ? task.progress.t3_pulse : null;
  const receiptMeta = task.receipt?.meta && typeof task.receipt.meta === "object" ? task.receipt.meta : null;
  const receiptData = task.receipt?.data && typeof task.receipt.data === "object" ? task.receipt.data : null;
  const t3ThreadLink = String(receiptMeta?.thread_link || receiptData?.thread_link || t3Pulse?.thread_link || "").trim();
  const t3ThreadId = String(t3Pulse?.thread_id || receiptMeta?.session_id || receiptData?.session_id || "").trim();
  const t3SourceDeviceId = String(t3Pulse?.source_device_id || "").trim();
  const t3ThreadStatus = String(receiptMeta?.thread_status || receiptData?.thread_status || t3Pulse?.thread_status || "").trim();
  const t3Info = (t3Pulse || t3ThreadLink || t3ThreadStatus)
    ? {
        thread_link: t3ThreadLink,
        thread_id: t3ThreadId,
        source_device_id: t3SourceDeviceId,
        thread_status: t3ThreadStatus,
      }
    : null;

  return {
    task,
    taskId: task.id,
    agentId: task.to_agent_id,
    agentName,
    roleLabel,
    state: task.state,
    isActive,
    isTerminal,
    canCancel: !isTerminal,
    isCoordinatorSubtask: isCoordinatorSubtaskVM(task),
    resolvedAt: task.resolved_at || null,
    failureInfo,
    receiptQuality: quality,
    actualModel: String(receiptMeta?.actual_model || receiptData?.actual_model || "").trim(),
    schemaValidation,
    structuredResult,
    progressText,
    title: task.title || cleanInput.slice(0, 60) || task.id,
    shortResult,
    durationMs,
    timingPhase,
    queueWaitMs,
    execDurationMs,
    recentActivities,
    allActivities: taskActs,
    timeline: buildNodeTimeline(task, taskActs),
    cleanInput,
    receiptText,
    receiptSummary,
    deliverables: Array.isArray(task.deliverables) ? task.deliverables : [],
    businessAttachments,
    internalHandoffs,
    triggerActivity,
    followUps,
    t3Info,
    runtimeInfo: {
      model: task.model || "",
      thinkingLevel: task.thinking_level || String(task.receipt?.data?.effective_thinking || "").trim(),
      workspace: task.workspace ? redactSensitiveDisplayText(task.workspace) : "",
      retryCount: Number(task.retry_count || 0),
      maxRetries: Number(task.max_retries || 0),
      createdAt: task.created_at,
      claimedAt: task.claimed_at || null,
      completedAt: task.completed_at,
      claimedBy: task.claimed_by || "",
    },
  };
}

// 构建右侧线程详情完整三层阅读深度视图模型。
export function buildThreadViewModel(detail, { agentMap = null, controllerMap = null, activitiesByTask = null, activities = null, now = Date.now() } = {}) {
  if (!activitiesByTask && Array.isArray(activities) && activities.length > 0) {
    const map = new Map();
    for (const act of activities) {
      const tid = String(act?.task_id || "").trim();
      if (!tid) continue;
      if (!map.has(tid)) map.set(tid, []);
      map.get(tid).push(act);
    }
    activitiesByTask = map;
  }
  const rawTasks = Array.isArray(detail?.tasks) ? detail.tasks : [];
  // 节点去重：保留同一 task.id 唯一实例（如重跑/分页合并产生重复条目时以最后一条为准）。
  const tasksMap = new Map();
  for (const t of rawTasks) {
    if (!t || !t.id) continue;
    tasksMap.set(t.id, t);
  }
  const tasks = [...tasksMap.values()];
  const coordinators = Array.isArray(detail?.coordinators) && detail.coordinators.length
    ? detail.coordinators
    : (detail?.coordinator ? [detail.coordinator] : []);
  const latestCoordinator = coordinators.length ? coordinators[coordinators.length - 1] : null;
  const activeCoordinator = coordinators.find((c) => ACTIVE_COORD_STATUSES.has(c.status)) || null;
  const workflowRun = detail?.workflow_run || null;

  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const cancelableTasks = tasks.filter((t) => !TERMINAL_STATES.has(t.state));
  const hasActiveTasks = tasks.some((t) => t.state === "working" || t.state === "submitted");
  const hasPendingTasks = tasks.some((t) => t.state === "auth-required" || t.state === "input-required");
  const hasActiveWorkflow = Boolean(workflowRun && RUNNING_WF_STATUSES.has(workflowRun.status));
  const hasNonTerminalWorkflow = Boolean(workflowRun && NON_TERMINAL_WF_STATUSES.has(workflowRun.status));
  const hasActiveCoord = Boolean(activeCoordinator);
  const isActive = hasActiveTasks || hasActiveWorkflow || hasActiveCoord;
  const canDelete = !hasActiveTasks && !hasPendingTasks && !hasNonTerminalWorkflow && !hasActiveCoord;

  // 判定线程编排模式：coordinator / workflow / fanout / direct
  const rootTasks = tasks.filter((t) => !t.parent_task_id);
  let threadMode = "direct";
  if (coordinators.length > 0) threadMode = "coordinator";
  else if (workflowRun) threadMode = "workflow";
  else if (rootTasks.length >= 2) threadMode = "fanout";

  // 1. 原始需求（严格使用 detail.origin，确保长线程分页切片不会把中间任务当成首条需求）
  const originSrc = detail?.origin || tasks[0] || null;
  const originTaskObj = originSrc?.task_id ? (taskById.get(originSrc.task_id) || originSrc) : originSrc;
  const rawReqText = stripProtocolNoise(originSrc?.input_text || "", originTaskObj);
  const reqPreview = buildTextPreview(rawReqText, 3, 220);
  const originAttSplit = splitAttachmentsByRole(originSrc?.attachments || [], "user_input");
  const requirement = {
    taskId: originSrc?.task_id || originSrc?.id || "",
    fromNode: originSrc?.from_node || detail?.from_node || "",
    fromName: getActorDisplayName(originSrc?.from_node || detail?.from_node || "owner", agentMap, controllerMap),
    createdAt: Number(originSrc?.created_at || tasks[0]?.created_at || 0),
    text: rawReqText,
    previewText: reqPreview.preview,
    isLong: reqPreview.isLong,
    redundantWithTitle: isRedundantWithTitle(detail?.title, rawReqText),
    attachments: originAttSplit.userInput,
  };

  // 2. 责任分级「待你处理」行动区（唯一交互源，保证每个 auth/input 任务在页面上仅渲染 1 个表单 DOM）
  const coordByRootId = new Map(coordinators.map((c) => [c.root_task_id, c]));
  const actionItems = [];
  const handledActionTaskIds = new Set();

  for (const t of tasks) {
    if (t.state === "auth-required") {
      handledActionTaskIds.add(t.id);
      actionItems.push({ kind: "auth", key: `auth:${t.id}`, taskId: t.id, task: t, severity: "action" });
    } else if (t.state === "input-required") {
      handledActionTaskIds.add(t.id);
      actionItems.push({ kind: "input", key: `input:${t.id}`, taskId: t.id, task: t, severity: "action" });
    }
  }
  if (workflowRun?.status === "waiting_confirm") {
    actionItems.push({ kind: "workflow_confirm", key: `wf_confirm:${workflowRun.id}`, runId: workflowRun.id, run: workflowRun, severity: "action" });
  } else if (workflowRun?.status === "paused_error") {
    // 流程暂停报错需机主决定重试/跳过/终止，归类为待你处理而非进行中
    const wfFailureInfo = resolveWorkflowFailureInfoVM(workflowRun, tasks, { agentMap, controllerMap });
    actionItems.push({ kind: "workflow_error", key: `wf_error:${workflowRun.id}`, runId: workflowRun.id, run: workflowRun, failureInfo: wfFailureInfo, severity: "action" });
  }

  for (const t of tasks) {
    if (handledActionTaskIds.has(t.id)) continue;
    const isUnresolvedFail = FAILED_STATES.has(t.state) && !t.resolved_at;
    const isEmptyCompleted = t.state === "completed" && evaluateReceiptQualityVM(t) === "empty";
    if (!isUnresolvedFail && !isEmptyCompleted) continue;

    // 关键责任分级：属于协作链子任务的失败，若所属协作链仍在运行或已成功收口，由负责人吸收，绝不置顶报错。
    if (isCoordinatorSubtaskVM(t)) {
      const rootId = t.params?._coord_subtask?.root_task_id;
      const chain = rootId ? coordByRootId.get(rootId) : latestCoordinator;
      if (chain && (ACTIVE_COORD_STATUSES.has(chain.status) || chain.status === "completed")) {
        continue;
      }
    }
    // 协作轮次自身的空回执若不是最终收口轮次，也不误报
    if (isCoordinatorTaskVM(t) && isEmptyCompleted) {
      const rootId = t.params?.coordinator?.root_task_id;
      const chain = rootId ? coordByRootId.get(rootId) : latestCoordinator;
      if (chain && chain.final_task_id !== t.id) continue;
    }
    if (workflowRun && workflowRun.status === "paused_error" && t.run_id === workflowRun.id) {
      // 已由 workflow_error 卡片统一承接
      continue;
    }
    const agObj = agentMap instanceof Map ? agentMap.get(t.to_agent_id) : agentMap?.[t.to_agent_id];
    const agName = getActorDisplayName(t.to_agent_id, agentMap, controllerMap);
    const schemaValidation = t.receipt_schema_validation || t.progress?.receipt_schema_validation || null;
    const failureInfo = isUnresolvedFail
      ? resolveTaskFailureInfo(t, { agent: agObj, agentName: agName, schemaValidation })
      : null;
    actionItems.push({
      kind: isUnresolvedFail ? "failed" : "empty_receipt",
      key: `${isUnresolvedFail ? "fail" : "empty"}:${t.id}`,
      taskId: t.id,
      task: t,
      severity: isUnresolvedFail ? (failureInfo?.isCapacityBlocked ? "warn" : "error") : "warn",
      ...(failureInfo ? { failureInfo } : {}),
    });
  }

  if (latestCoordinator?.status === "failed" && !actionItems.some((a) => a.kind === "failed" && a.taskId === latestCoordinator.final_task_id)) {
    const coordAgentName = getActorDisplayName(latestCoordinator.agent_id, agentMap, controllerMap);
    actionItems.push({
      kind: "coordinator_failed",
      key: `coord_failed:${latestCoordinator.root_task_id}`,
      coordinator: latestCoordinator,
      failureInfo: explainFailureVM(latestCoordinator.error_message, { agentName: coordAgentName }),
      severity: "error",
    });
  }

  // 若协作链已完成，但仍有未成功的子任务（失败/取消），给出温和中性局限提示而非红色报警
  let partialLimitationNotice = "";
  if (latestCoordinator?.status === "completed") {
    const chainSubtasks = tasks.filter(
      (t) => isCoordinatorSubtaskVM(t) && t.params?._coord_subtask?.root_task_id === latestCoordinator.root_task_id
    );
    const failedSubtasks = chainSubtasks.filter((t) => FAILED_STATES.has(t.state) || t.state === "canceled");
    if (failedSubtasks.length > 0) {
      const names = [...new Set(failedSubtasks.map((t) => getActorDisplayName(t.to_agent_id, agentMap, controllerMap)))].join("、");
      partialLimitationNotice = `注：协作过程中有 ${failedSubtasks.length} 项子任务未成功完成（${names}），负责人已基于其余已完成结果完成汇总。`;
    }
  }

  // 3. 整体唯一状态
  let overallStatus = "completed";
  let overallStatusLabel = "已完成";
  let overallStatusTone = "green";
  if (actionItems.some((a) => a.severity === "action")) {
    overallStatus = "pending";
    overallStatusLabel = "待你处理";
    overallStatusTone = "amber";
  } else if (isActive) {
    overallStatus = "active";
    overallStatusLabel = "进行中";
    overallStatusTone = "blue";
  } else if (actionItems.some((a) => a.severity === "error")) {
    overallStatus = "incomplete";
    overallStatusLabel = "未完成";
    overallStatusTone = "red";
  } else if (actionItems.some((a) => a.kind === "failed" && a.failureInfo?.isCapacityBlocked)) {
    const capItems = actionItems.filter((a) => a.kind === "failed" && a.failureInfo?.isCapacityBlocked);
    const allRateLimited = capItems.every((a) => a.failureInfo?.error_class === "rate_limited");
    overallStatus = "capacity_blocked";
    overallStatusLabel = allRateLimited ? "暂时限流" : "额度阻塞";
    overallStatusTone = "amber";
  } else if (latestCoordinator?.status === "stopped" || workflowRun?.status === "canceled" || (tasks.length > 0 && tasks.every((t) => t.state === "canceled"))) {
    overallStatus = "stopped";
    overallStatusLabel =
      latestCoordinator?.status === "stopped"
        ? "已停止"
        : workflowRun?.status === "canceled"
          ? "已终止"
          : "已取消";
    overallStatusTone = "gray";
  } else if (actionItems.some((a) => a.kind === "empty_receipt") && threadMode !== "fanout") {
    overallStatus = "needs_review";
    overallStatusLabel = "空回执 · 待核实";
    overallStatusTone = "amber";
  } else if (partialLimitationNotice) {
    overallStatus = "partial";
    overallStatusLabel = "部分完成";
    overallStatusTone = "teal";
  }

  const totalDurationMs =
    tasks.length > 0
      ? Math.max(
          0,
          (isActive ? now : Math.max(...tasks.map((t) => Number(t.completed_at || t.updated_at || t.created_at || 0)))) -
            Math.min(...tasks.map((t) => Number(t.created_at || now)))
        )
      : 0;

  const header = {
    contextId: detail?.context_id || "",
    title: detail?.title || detail?.context_id || "",
    overallStatus,
    overallStatusLabel,
    overallStatusTone,
    fromName: requirement.fromName,
    createdAt: requirement.createdAt,
    updatedAt: Number(detail?.updated_at || 0),
    totalDurationMs,
    isActive,
    canDelete,
    cancelableTasks,
    canCancelTasks: cancelableTasks.length > 0,
    singleCancelableTask: cancelableTasks.length === 1 ? cancelableTasks[0] : null,
    activeCoordinator,
    latestCoordinator,
    workflowRun,
    threadMode,
  };

  // 4. 诚实实时进度条（仅活跃态）
  let liveProgress = null;
  if (isActive) {
    const activeTasks = tasks.filter((t) => t.state === "working" || t.state === "submitted");
    const workingTasks = activeTasks.filter((t) => t.state === "working");
    const offlineTasks = activeTasks.filter((t) => {
      const ag = agentMap instanceof Map ? agentMap.get(t.to_agent_id) : agentMap?.[t.to_agent_id];
      return ag && ag.online === false;
    });

    // 收集活跃任务的最新业务活动（finding 优先）与结构化 progress
    const activeActs = [];
    for (const t of workingTasks) {
      const list = activitiesByTask instanceof Map ? (activitiesByTask.get(t.id) || []) : (activitiesByTask?.[t.id] || []);
      for (const act of list) {
        activeActs.push({ ...act, task_id: t.id, agent_name: getActorDisplayName(t.to_agent_id, agentMap, controllerMap) });
      }
    }
    activeActs.sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0));
    const latestFinding = activeActs.find((a) => a.kind === "finding") || null;
    const latestAct = latestFinding || activeActs[0] || null;
    const taskWithProgress = workingTasks.find((t) => formatTaskProgressText(t.progress));
    const taskProgressLine = taskWithProgress ? formatTaskProgressText(taskWithProgress.progress) : "";

    let signalType = "lease";
    let headline = "";
    let detailLine = "";
    const isWfSerial = threadMode === "workflow" && getReliableWorkflowStepTotal(workflowRun) !== null;
    const isWfParallel = threadMode === "workflow" && !isWfSerial;
    const wfStepTotal = isWfSerial ? getReliableWorkflowStepTotal(workflowRun) : null;
    const wfStepIndex = isWfSerial
      ? Math.min(Math.max(Math.trunc(Number(workflowRun?.current_step_index ?? 0)) + 1, 1), wfStepTotal)
      : null;
    const wfStepName = threadMode === "workflow"
      ? String(workflowRun?.steps?.[Math.max(0, Number(workflowRun?.current_step_index ?? 0))]?.name || "").trim()
      : "";

    const progressMode = isWfSerial
      ? "workflow_serial"
      : isWfParallel
        ? "workflow_parallel"
        : threadMode === "coordinator"
          ? "coordinator"
          : threadMode === "fanout"
            ? "fanout"
            : "direct";

    // 排队等待与实际执行耗时分开计算（仅在存在可靠 claimed_at 时拆分）
    let queueWaitMs = null;
    let execDurationMs = null;
    if (workingTasks.length > 0) {
      const firstWorking = workingTasks[0];
      const cAt = Number(firstWorking.created_at || 0);
      const clAt = Number(firstWorking.claimed_at || 0);
      if (clAt > 0) {
        if (cAt > 0 && clAt >= cAt) queueWaitMs = clAt - cAt;
        execDurationMs = Math.max(0, now - clAt);
      } else if (cAt > 0) {
        execDurationMs = Math.max(0, now - cAt);
      }
    } else if (activeTasks.length > 0) {
      const oldestQueued = Math.min(...activeTasks.map((t) => Number(t.created_at || now)));
      queueWaitMs = Math.max(0, now - oldestQueued);
    }

    // 实际进行中项与已完成项（动态/并行绝不绘制未知分母或未来步骤）
    const currentItems = activeTasks.map((t) => ({
      taskId: t.id,
      agentName: getActorDisplayName(t.to_agent_id, agentMap, controllerMap),
      label: String(t.title || "").trim() || getActorDisplayName(t.to_agent_id, agentMap, controllerMap),
      state: t.state,
    }));
    const completedProgressTasks = threadMode === "coordinator"
      ? tasks.filter((t) => isCoordinatorSubtaskVM(t) && t.state === "completed")
      : threadMode === "workflow"
        ? []
        : tasks.filter((t) => t.state === "completed");
    const completedItems =
      threadMode === "workflow"
        ? (Array.isArray(workflowRun?.steps) ? workflowRun.steps : [])
            .map((step, idx) => ({
              taskId: "",
              agentName: "",
              label: String(step?.name || `步骤 ${idx + 1}`).trim(),
              status: workflowRun?.step_states?.[idx]?.status || "pending",
            }))
            .filter((it) => it.status === "completed")
        : completedProgressTasks.map((t) => ({
            taskId: t.id,
            agentName: getActorDisplayName(t.to_agent_id, agentMap, controllerMap),
            label: String(t.title || "").trim() || getActorDisplayName(t.to_agent_id, agentMap, controllerMap),
          }));

    const leaderName = activeCoordinator
      ? getActorDisplayName(activeCoordinator.agent_id, agentMap, controllerMap)
      : "";

    if (offlineTasks.length > 0 && offlineTasks.length === activeTasks.length) {
      signalType = "offline";
      const names = [...new Set(offlineTasks.map((t) => getActorDisplayName(t.to_agent_id, agentMap, controllerMap)))].join("、");
      headline = `${names} 当前离线，等待恢复上线后继续`;
    } else if (latestAct) {
      signalType = "activity";
      headline = isWfSerial
        ? `第 ${wfStepIndex}/${wfStepTotal} 步${wfStepName ? ` · ${wfStepName}` : ""} · ${latestAct.agent_name} ${latestAct.kind === "finding" ? "发现新线索" : "最新进展"}`
        : `${latestAct.agent_name} ${latestAct.kind === "finding" ? "发现新线索" : "最新进展"}`;
      detailLine = String(latestAct.body || "").slice(0, 160);
    } else if (taskProgressLine) {
      signalType = "activity";
      headline = isWfSerial
        ? `第 ${wfStepIndex}/${wfStepTotal} 步${wfStepName ? ` · ${wfStepName}` : ""}`
        : `${getActorDisplayName(taskWithProgress.to_agent_id, agentMap, controllerMap)} 执行进展`;
      detailLine = taskProgressLine;
    } else if (isWfSerial) {
      signalType = workingTasks.length > 0 ? "lease" : "waiting";
      headline = `第 ${wfStepIndex}/${wfStepTotal} 步${wfStepName ? ` · ${wfStepName}` : ""}`;
      detailLine = workingTasks.length > 0 ? "正在处理，暂未收到阶段进展" : "排队等待开始";
    } else if (activeCoordinator?.status === "waiting_subtasks") {
      signalType = workingTasks.length > 0 ? "lease" : "waiting";
      const workerNames = [...new Set(workingTasks.map((t) => getActorDisplayName(t.to_agent_id, agentMap, controllerMap)))];
      const queuedNames = [...new Set(activeTasks.filter((t) => t.state === "submitted").map((t) => getActorDisplayName(t.to_agent_id, agentMap, controllerMap)))];
      headline = workerNames.length
        ? `${leaderName} 正在协调 · 等待 ${workerNames.join("、")} 回报`
        : queuedNames.length
          ? `${leaderName} 正在协调 · ${queuedNames.join("、")} 排队等待开始`
          : `${leaderName} 正在协调 · 等待成员回报`;
      detailLine = workingTasks.length > 0 ? "正在处理，暂未收到阶段进展" : "排队等待开始";
    } else if (workingTasks.length > 0) {
      signalType = "lease";
      const names = [...new Set(workingTasks.map((t) => getActorDisplayName(t.to_agent_id, agentMap, controllerMap)))].join("、");
      headline = `${names} 正在处理，暂未收到阶段进展`;
      detailLine = "仅收到在线存活信号，暂不推测具体动作";
    } else {
      signalType = "waiting";
      const names = [...new Set(activeTasks.map((t) => getActorDisplayName(t.to_agent_id, agentMap, controllerMap)))].join("、");
      headline = names ? `已派发给 ${names}，排队等待开始` : "排队等待开始";
    }

    const pendingNotes = Array.isArray(activeCoordinator?.pending_owner_notes)
      ? activeCoordinator.pending_owner_notes
      : (Array.isArray(activeCoordinator?.pending_notes) ? activeCoordinator.pending_notes : []);
    const isFinalRound = Boolean(
      activeCoordinator &&
        Number(activeCoordinator.max_rounds || 0) > 0 &&
        Number(activeCoordinator.business_round ?? activeCoordinator.current_round ?? 0) >= Number(activeCoordinator.max_rounds || 0)
    );

    liveProgress = {
      signalType,
      headline,
      detailLine,
      latestActivityAt: latestAct ? Number(latestAct.created_at || 0) : 0,
      workingCount: workingTasks.length,
      queuedCount: activeTasks.length - workingTasks.length,
      canSteerCoordinator: Boolean(activeCoordinator),
      isFinalRound,
      pendingNotes,
      activeCoordinatorRootId: activeCoordinator?.root_task_id || "",
      progressMeta: {
        mode: progressMode,
        stepIndex: wfStepIndex,
        stepTotal: wfStepTotal,
        stepName: wfStepName,
        leaderName,
        currentItems,
        completedItems,
        queueWaitMs,
        execDurationMs,
      },
    };
  }

  // 5. 成果与答复区（按模式分治）
  let resultSection = null;
  if (!isActive) {
    // 扇出模式只要存在已完成成员（即便个别失败），也保留完整成员意见卡与一键综合按钮，避免成果被压缩截断
    if (threadMode === "fanout" && overallStatus !== "stopped" && tasks.some((t) => t.state === "completed")) {
      // 按执行成员折叠重试历史，每位成员只保留最新一条终态意见，避免重试后把同一成员展示两遍。
      const latestByAgent = new Map();
      for (const t of tasks) {
        if (t.state === "completed" || FAILED_STATES.has(t.state)) {
          latestByAgent.set(t.to_agent_id || t.id, t);
        }
      }
      const opinionTasks = [...latestByAgent.values()];
      resultSection = {
        mode: "fanout_opinions",
        canSummarize: opinionTasks.filter((t) => t.state === "completed").length >= 2,
        opinions: opinionTasks.map((t) => {
          const agObj = agentMap instanceof Map ? agentMap.get(t.to_agent_id) : agentMap?.[t.to_agent_id];
          const agName = getActorDisplayName(t.to_agent_id, agentMap, controllerMap);
          const delivs = collectUniqueDeliverables([t]);
          const resultAttachments = collectResultAttachments([t], delivs);
          const structuredResult = extractStructuredReceiptVM(t);
          const isFailed = FAILED_STATES.has(t.state);
          const failureInfo = isFailed
            ? resolveTaskFailureInfo(t, {
                agent: agObj,
                agentName: "",
                schemaValidation: t.receipt_schema_validation || t.progress?.receipt_schema_validation || null,
              })
            : null;
          return {
            taskId: t.id,
            agentId: t.to_agent_id,
            agentName: agName,
            state: t.state,
            receiptQuality: evaluateReceiptQualityVM(t),
            text: isFailed ? "" : String(getTaskReceiptText(t) || t.receipt?.summary || "").trim(),
            failureInfo,
            deliverables: delivs,
            resultAttachments,
            structuredResult,
          };
        }),
      };
    } else if (overallStatus === "incomplete" || overallStatus === "stopped") {
      const completedTasks = tasks.filter((t) => t.state === "completed" && evaluateReceiptQualityVM(t) !== "empty");
      const partialDeliverables = collectUniqueDeliverables(completedTasks);
      const partialAttachments = collectResultAttachments(completedTasks, partialDeliverables);
      const failureItems = overallStatus === "stopped"
        ? []
        : collectFailureItems(tasks, { agentMap, controllerMap, coordinator: latestCoordinator, workflowRun });
      const latestCanceledTask = [...tasks].reverse().find((t) => t.state === "canceled") || null;
      const rawTaskCancelReason = String(latestCanceledTask?.error_message || "").trim();
      const friendlyTaskCancelReason =
        rawTaskCancelReason && rawTaskCancelReason.toLowerCase() !== "canceled"
          ? redactSensitiveDisplayText(rawTaskCancelReason)
          : "任务已手动取消，不会再派给成员执行。";
      const stoppedKind =
        latestCoordinator?.status === "stopped"
          ? "coordinator"
          : workflowRun?.status === "canceled"
            ? "workflow"
            : "task";
      const stoppedTitle =
        stoppedKind === "coordinator"
          ? "协作已停止"
          : stoppedKind === "workflow"
            ? "流程已终止"
            : "任务已取消";
      const cause = overallStatus === "stopped"
        ? (stoppedKind === "coordinator"
            ? redactSensitiveDisplayText(latestCoordinator?.stop_reason || "协作已由机主手动停止")
            : stoppedKind === "workflow"
              ? redactSensitiveDisplayText(workflowRun?.error_message || "协作流程已终止")
              : friendlyTaskCancelReason)
        : inferVerifiableFailureReason(tasks, { agentMap, controllerMap, coordinator: latestCoordinator, workflowRun });
      resultSection = {
        mode: "incomplete",
        stopped: overallStatus === "stopped",
        stoppedKind,
        stoppedTitle,
        cause,
        failureItems,
        partialCount: completedTasks.length,
        partialDeliverables,
        partialAttachments,
        partialOutputs: completedTasks.slice(-3).map((t) => ({
          taskId: t.id,
          agentName: getActorDisplayName(t.to_agent_id, agentMap, controllerMap),
          summary: String(
            t.receipt?.summary ||
            getTaskReceiptText(t) ||
            (collectResultAttachments([t], collectUniqueDeliverables([t])).length ? "已返回附件（无正文）" : "") ||
            (extractStructuredReceiptVM(t) ? "已返回结构化结果（无正文）" : "")
          ).trim().slice(0, 200),
        })),
      };
    } else if (threadMode === "coordinator" && latestCoordinator?.status === "completed") {
      const finalTask = (latestCoordinator.final_task_id && taskById.get(latestCoordinator.final_task_id)) ||
        [...tasks].reverse().find((t) => isCoordinatorTaskVM(t) && t.state === "completed");
      const quality = evaluateReceiptQualityVM(finalTask);
      const authorName = getActorDisplayName(finalTask?.to_agent_id || latestCoordinator.agent_id, agentMap, controllerMap);
      if (finalTask && quality === "empty") {
        resultSection = {
          mode: "empty_receipt",
          authorName,
          taskId: finalTask.id,
          receiptQuality: "empty",
          limitationNotice: partialLimitationNotice,
        };
      } else {
        const fullText = String(getTaskReceiptText(finalTask) || finalTask?.receipt?.summary || "").trim();
        const preview = buildTextPreview(fullText, 5, 360);
        const deliverables = collectUniqueDeliverables(finalTask ? [finalTask] : []);
        const resultAttachments = collectResultAttachments(finalTask ? [finalTask] : [], deliverables);
        const structuredResult = finalTask ? extractStructuredReceiptVM(finalTask) : null;
        resultSection = {
          mode: "orchestrated_final",
          authorName,
          taskId: finalTask?.id || "",
          receiptQuality: quality,
          fullText,
          previewText: preview.preview,
          isLong: preview.isLong,
          deliverables,
          resultAttachments,
          structuredResult,
          limitationNotice: partialLimitationNotice,
        };
      }
    } else if (threadMode === "workflow" && workflowRun?.status === "completed") {
      const lastStep = workflowRun.step_states?.[workflowRun.step_states.length - 1];
      const finalTasks = [...new Set(lastStep?.task_ids || [])].map((id) => taskById.get(id)).filter(Boolean);
      const primaryTask = finalTasks[0] || [...tasks].reverse().find((t) => t.state === "completed");
      const targetTasks = finalTasks.length ? finalTasks : (primaryTask ? [primaryTask] : []);
      const fullText = String(workflowRun.final_summary || getTaskReceiptText(primaryTask) || primaryTask?.receipt?.summary || "").trim();
      const preview = buildTextPreview(fullText, 5, 360);
      const deliverables = collectUniqueDeliverables(targetTasks);
      const resultAttachments = collectResultAttachments(targetTasks, deliverables);
      const structuredResult = primaryTask ? extractStructuredReceiptVM(primaryTask) : null;
      const authorName = workflowRun.playbook_name || getActorDisplayName(primaryTask?.to_agent_id, agentMap, controllerMap);
      if (!fullText && !deliverables.length && !resultAttachments.length && !structuredResult) {
        resultSection = {
          mode: "empty_receipt",
          authorName,
          taskId: primaryTask?.id || "",
          receiptQuality: "empty",
          limitationNotice: "",
        };
      } else {
        resultSection = {
          mode: "orchestrated_final",
          authorName,
          taskId: primaryTask?.id || "",
          receiptQuality: primaryTask ? evaluateReceiptQualityVM(primaryTask) : "verified",
          fullText,
          previewText: preview.preview,
          isLong: preview.isLong,
          deliverables,
          resultAttachments,
          structuredResult,
          limitationNotice: "",
        };
      }
    } else {
      const latestCompleted = [...tasks].reverse().find((t) => t.state === "completed");
      if (latestCompleted) {
        const quality = evaluateReceiptQualityVM(latestCompleted);
        const authorName = getActorDisplayName(latestCompleted.to_agent_id, agentMap, controllerMap);
        if (quality === "empty") {
          resultSection = {
            mode: "empty_receipt",
            authorName,
            taskId: latestCompleted.id,
            receiptQuality: "empty",
            limitationNotice: "",
          };
        } else {
          const fullText = String(getTaskReceiptText(latestCompleted) || latestCompleted.receipt?.summary || "").trim();
          const deliverables = collectUniqueDeliverables([latestCompleted]);
          const resultAttachments = collectResultAttachments([latestCompleted], deliverables);
          const structuredResult = extractStructuredReceiptVM(latestCompleted);
          resultSection = {
            mode: "direct_reply",
            authorName,
            taskId: latestCompleted.id,
            receiptQuality: quality,
            fullText,
            deliverables,
            resultAttachments,
            structuredResult,
          };
        }
      }
    }
  }

  // 6. 协作记录骨架（支持多委托链分层、零动作 proactive 过滤、triggered_by_activity_id 因果嵌套）
  const finalTaskIds = new Set(coordinators.map((c) => c.final_task_id).filter(Boolean));
  const activityById = new Map();
  if (activitiesByTask instanceof Map) {
    for (const list of activitiesByTask.values()) {
      for (const act of list || []) activityById.set(Number(act.id), act);
    }
  } else if (activitiesByTask && typeof activitiesByTask === "object") {
    for (const list of Object.values(activitiesByTask)) {
      for (const act of list || []) activityById.set(Number(act.id), act);
    }
  }

  let hiddenProactiveCount = 0;
  const chains = [];

  if (coordinators.length > 0) {
    const usedTaskIds = new Set();
    coordinators.forEach((coord, idx) => {
      const rootId = coord.root_task_id;
      const chainIsActive = ACTIVE_COORD_STATUSES.has(coord.status);
      const roundTasks = tasks
        .filter((t) => isCoordinatorTaskVM(t) && t.params?.coordinator?.root_task_id === rootId && !usedTaskIds.has(t.id))
        .sort((a, b) => Number(a.created_at || 0) - Number(b.created_at || 0));
      const roundTaskIdSet = new Set(roundTasks.map((t) => t.id));
      const allSubtasks = tasks
        .filter((t) => isCoordinatorSubtaskVM(t) && t.params?._coord_subtask?.root_task_id === rootId && !usedTaskIds.has(t.id) && !roundTaskIdSet.has(t.id))
        .sort((a, b) => Number(a.created_at || 0) - Number(b.created_at || 0));

      for (const t of [...roundTasks, ...allSubtasks]) usedTaskIds.add(t.id);

      // 建立 triggered_by_activity_id -> followUp 子任务的因果映射（防重复与环引用）
      const followUpsByParentTaskId = new Map();
      const nestedSubtaskIds = new Set();
      const subIdSet = new Set(allSubtasks.map((s) => s.id));
      for (const sub of allSubtasks) {
        const trigId = Number(sub.params?._coord_subtask?.triggered_by_activity_id || sub.params?.triggered_by_activity_id || 0);
        if (trigId > 0) {
          const act = activityById.get(trigId);
          const sourceTaskId = act?.task_id || "";
          if (sourceTaskId && sourceTaskId !== sub.id && subIdSet.has(sourceTaskId) && !nestedSubtaskIds.has(sub.id)) {
            if (!followUpsByParentTaskId.has(sourceTaskId)) followUpsByParentTaskId.set(sourceTaskId, []);
            followUpsByParentTaskId.get(sourceTaskId).push({ task: sub, triggerActivity: act });
            nestedSubtaskIds.add(sub.id);
          }
        }
      }

      // 检测并断开异常环引用：任何未被根轮次覆盖的孤立子任务回挂到顶层
      const reachableIds = new Set();
      const markReachable = (id) => {
        if (reachableIds.has(id)) return;
        reachableIds.add(id);
        for (const ch of followUpsByParentTaskId.get(id) || []) markReachable(ch.task.id);
      };
      for (const sub of allSubtasks) {
        if (!nestedSubtaskIds.has(sub.id)) markReachable(sub.id);
      }
      for (const sub of allSubtasks) {
        if (!reachableIds.has(sub.id)) {
          nestedSubtaskIds.delete(sub.id);
          markReachable(sub.id);
        }
      }

      const subtasksByParentRound = new Map();
      for (const sub of allSubtasks) {
        if (nestedSubtaskIds.has(sub.id)) continue;
        const pid = sub.parent_task_id || rootId;
        if (!subtasksByParentRound.has(pid)) subtasksByParentRound.set(pid, []);
        subtasksByParentRound.get(pid).push(sub);
      }

      const countSentInstructionsForTurn = (rt) => {
        const rtStart = Number(rt.created_at || 0);
        const rtEnd = Number(rt.completed_at || rt.updated_at || 0) || Infinity;
        let count = 0;
        for (const sub of allSubtasks) {
          for (const m of Array.isArray(sub.messages) ? sub.messages : []) {
            if (!m || m.kind !== "instruction") continue;
            const srcTid = m.data?.source_task_id || m.data?.coordinator_task_id || m.data?.from_task_id || "";
            if (srcTid && srcTid === rt.id) {
              count += 1;
              continue;
            }
            const fromMatch = !m.from_node || m.from_node === rt.to_agent_id || m.from_node === coord.agent_id;
            const mTime = Number(m.created_at || 0);
            if (fromMatch && mTime > 0 && mTime >= rtStart && mTime <= rtEnd) {
              count += 1;
            }
          }
        }
        return count;
      };

      const stages = [];
      let stageOrder = 0;
      for (const rt of roundTasks) {
        const directSubs = subtasksByParentRound.get(rt.id) || [];
        const rawDirectSubtaskCount = allSubtasks.filter((s) => s.parent_task_id === rt.id).length;
        const sentInstructionCount = countSentInstructionsForTurn(rt);
        if (isZeroActionProactiveTurn(rt, { directSubtaskCount: rawDirectSubtaskCount, sentInstructionCount, finalTaskIds })) {
          hiddenProactiveCount += 1;
          continue;
        }
        stageOrder += 1;
        const isFinalRound = coord.final_task_id === rt.id;
        const stageKind = (directSubs.length > 0 || rawDirectSubtaskCount > 0)
          ? "dispatch"
          : (isFinalRound ? "summary" : "coord_step");
        const stageLabel =
          stageKind === "dispatch"
            ? (stageOrder === 1 ? "分配任务" : `补充跟进`)
            : (stageKind === "summary" ? "汇总与结论" : "协调评估");

        const leaderNode = buildProcessNode(rt, {
          agentMap,
          controllerMap,
          activitiesByTask,
          roleLabel: "负责人",
          now,
        });

        const visitedSubIds = new Set();
        const buildSubNodeWithFollowUps = (subTask, triggerAct = null) => {
          visitedSubIds.add(subTask.id);
          const rawChildren = (followUpsByParentTaskId.get(subTask.id) || []).filter((ch) => !visitedSubIds.has(ch.task.id));
          const children = rawChildren.map((ch) => buildSubNodeWithFollowUps(ch.task, ch.triggerActivity));
          return buildProcessNode(subTask, {
            agentMap,
            controllerMap,
            activitiesByTask,
            triggerActivity: triggerAct,
            followUps: children,
            roleLabel: triggerAct ? "线索追派" : "执行成员",
            now,
          });
        };

        const workerNodes = directSubs.map((sub) => buildSubNodeWithFollowUps(sub, null));
        stages.push({
          id: rt.id,
          kind: stageKind,
          label: stageLabel,
          leaderNode,
          workerNodes,
        });
      }

      chains.push({
        rootTaskId: rootId,
        agentId: coord.agent_id,
        agentName: getActorDisplayName(coord.agent_id, agentMap, controllerMap),
        status: coord.status,
        isActive: chainIsActive,
        subtaskCount: allSubtasks.length,
        collapsedByDefault: !chainIsActive && idx < coordinators.length - 1,
        stages,
      });
    });

    // 额外不属于任何协调链的普通任务（例如同线程内后续直派或接力）
    const extraTasks = tasks.filter((t) => !usedTaskIds.has(t.id));
    if (extraTasks.length > 0) {
      chains.push({
        rootTaskId: `extra:${extraTasks[0].id}`,
        agentId: "",
        agentName: "独立补充记录",
        status: extraTasks.some((t) => !TERMINAL_STATES.has(t.state)) ? "running" : "completed",
        isActive: extraTasks.some((t) => !TERMINAL_STATES.has(t.state)),
        subtaskCount: extraTasks.length,
        collapsedByDefault: false,
        stages: [
          {
            id: `extra_stage:${extraTasks[0].id}`,
            kind: "direct",
            label: "后续任务",
            leaderNode: null,
            workerNodes: extraTasks.map((t) => buildProcessNode(t, { agentMap, controllerMap, activitiesByTask, now })),
          },
        ],
      });
    }
  } else if (workflowRun && Array.isArray(workflowRun.steps) && workflowRun.steps.length > 0) {
    const isWfSerial = getReliableWorkflowStepTotal(workflowRun) !== null;
    const totalSteps = workflowRun.steps.length;
    const seenWfTaskIds = new Set();
    const stages = workflowRun.steps.map((step, idx) => {
      const ss = workflowRun.step_states?.[idx] || {};
      const stepTasks = [];
      for (const id of Array.isArray(ss.task_ids) ? ss.task_ids : []) {
        if (!id || seenWfTaskIds.has(id)) continue;
        const t = taskById.get(id);
        if (!t) continue;
        seenWfTaskIds.add(id);
        stepTasks.push(t);
      }
      const baseName = step.name || `步骤 ${idx + 1}`;
      const label = isWfSerial ? `第 ${idx + 1}/${totalSteps} 步 · ${baseName}` : baseName;
      return {
        id: `wf_step:${idx}`,
        kind: isWfSerial ? "workflow_step" : "workflow_parallel_step",
        label,
        stepStatus: ss.status || "pending",
        skipReason: ss.skip_reason || "",
        leaderNode: null,
        workerNodes: stepTasks.map((t) => buildProcessNode(t, { agentMap, controllerMap, activitiesByTask, now })),
      };
    });
    const extraWfTasks = tasks.filter((t) => !seenWfTaskIds.has(t.id));
    if (extraWfTasks.length > 0) {
      stages.push({
        id: "wf_extra_stage",
        kind: "direct",
        label: "补充任务",
        leaderNode: null,
        workerNodes: extraWfTasks.map((t) => buildProcessNode(t, { agentMap, controllerMap, activitiesByTask, now })),
      });
    }
    chains.push({
      rootTaskId: `wf:${workflowRun.id}`,
      agentId: "",
      agentName: workflowRun.playbook_name || "协作流程",
      status: workflowRun.status,
      isActive: hasActiveWorkflow,
      subtaskCount: tasks.length,
      collapsedByDefault: false,
      stages,
    });
  } else {
    chains.push({
      rootTaskId: `direct:${detail?.context_id || "root"}`,
      agentId: "",
      agentName: threadMode === "fanout" ? "并行成员执行" : "执行记录",
      status: isActive ? "running" : "completed",
      isActive,
      subtaskCount: tasks.length,
      collapsedByDefault: false,
      stages: [
        {
          id: "direct_stage",
          kind: "direct",
          label: threadMode === "fanout" ? "成员独立执行" : "执行步骤",
          leaderNode: null,
          workerNodes: tasks.map((t) => buildProcessNode(t, { agentMap, controllerMap, activitiesByTask, now })),
        },
      ],
    });
  }

  return {
    header,
    requirement,
    actionItems,
    actionTaskIds: new Set(actionItems.map((a) => a.taskId).filter(Boolean)),
    liveProgress,
    resultSection,
    processModel: {
      chains,
      hiddenProactiveCount,
    },
    pagination: detail?.pagination || null,
    rawTasks: tasks,
  };
}
