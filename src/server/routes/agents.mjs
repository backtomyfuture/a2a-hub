// 平台模板、Agent 注册与名片、接入引导、收件箱与水位拉取。

import { RESERVED_AGENT_IDS, isValidAgentId } from "../../core/access.mjs";
import { loadWorkersJson, sanitizeSlug, saveWorkersJson } from "../../core/config.mjs";
import { isEnLocale, resolveRequestLocale } from "../../core/i18n.mjs";
import { serializeOAuthGrantSummary } from "../../store/db.mjs";
import {
  buildAgentMcpOnboarding,
  buildAgentOnboardingPrompt,
  findTemplate,
  loadAgentTemplates,
  resolveTemplateConnectMode,
} from "../../templates/index.mjs";
import { assertCapabilityDispatch } from "../../core/capability-card.mjs";
import { isValidModelInput, normalizeThinkingLevel, normalizeThinkingLevelsList } from "../../core/thinking.mjs";
import { isScriptWorker, normalizeScriptApprovalPolicy } from "../../core/script-worker.mjs";
import { validateWebhookUrl } from "../../core/webhooks.mjs";
import { normalizeWakeConfig } from "../../core/wake-channels.mjs";
import { changedDeviceSyncedFields, DEVICE_SYNCED_FIELDS, isRemoteDeviceWorker } from "../../core/device-sync-fields.mjs";
import {
  readJsonBody,
  requireOwner,
  requireSelfOrOwner,
  sendError,
  sendJson,
} from "./helpers.mjs";

const PROTECTED_SELF_METADATA_KEYS = new Set([
  "worker_kind",
  "args_schema",
  "output_mode",
  "approval_policy",
  "command",
  "wake",
  "__proto__",
  "prototype",
  "constructor",
]);

// 旧豆包助手允许先保留原配置，创建或修改接单方式时必须接通飞书门铃。
function invalidDoubaoWake(body, url) {
  const wake = body.wake !== undefined ? body.wake : body.metadata?.wake;
  return !String(url || "").trim() ||
    (body.transport !== undefined && body.transport !== "webhook") ||
    (wake && wake.enabled !== false && wake.type !== "webhook");
}

function buildOnboardingResponseFields({ hubUrl, agent, token, template, locale = "zh-CN", outboundEnabled = true }) {
  const promptTemplate = !outboundEnabled && (template.id === "chatgpt-dot" || template.transport === "webhook")
    ? findTemplate("", "generic", { locale })
    : template;
  const promptAgent = outboundEnabled ? agent : { ...agent, transport: "poll" };
  const connect_mode = resolveTemplateConnectMode(template);
  const onboarding_prompt = buildAgentOnboardingPrompt({
    hubUrl,
    agent: promptAgent,
    token,
    template: promptTemplate,
    mode: connect_mode,
    locale,
    outboundEnabled,
  });
  const mcp_onboarding =
    connect_mode === "mcp"
      ? buildAgentMcpOnboarding({
          hubUrl,
          agent: promptAgent,
          token,
          template: promptTemplate,
          locale,
          outboundEnabled,
        })
      : null;
  return { connect_mode, onboarding_prompt, mcp_onboarding };
}

export async function handleAgentRoutes(ctx) {
  const {
    req, res, url, method, pathname, actor,
    store, taskService, broker, webhooks, wakeChannels, mcpEvents, configDir, hubDeviceId, getHubUrl, formatAgentsPublicList,
    env, processEnv, hosted = false, hostedOutboundEnabled = true,
  } = ctx;
  const reqLocale = resolveRequestLocale(req, { url, env, configDir, processEnv });
  let m;
  if (method === "GET" && pathname === "/api/v1/templates") {
    if (!requireOwner(res, actor)) return true;
    const templates = loadAgentTemplates(configDir, { locale: reqLocale });
    return sendJson(res, 200, {
      ok: true,
      templates: hosted && !hostedOutboundEnabled
        ? templates.filter((t) => t.id !== "chatgpt-dot" && t.transport !== "webhook")
        : templates,
    });
  }


  if (method === "GET" && pathname === "/api/v1/agents") {
    const onlyEnabled = url.searchParams.get("enabled") === "1" || url.searchParams.get("enabled") === "true";
    const onlyOnline = url.searchParams.get("online") === "1" || url.searchParams.get("online") === "true";
    return sendJson(res, 200, {
      ok: true,
      agents: formatAgentsPublicList(actor, { onlyEnabled, onlyOnline }),
    });
  }

  if (method === "POST" && pathname === "/api/v1/agents") {
    if (!requireOwner(res, actor)) return true;
    const body = await readJsonBody(req);
    const name = String(body.name || body.id || "").trim();
    if (!name) return sendError(res, 400, "请填写 Agent 名称 name", "missing_name");
    if (body.role !== undefined && body.role !== "leader" && body.role !== "worker") {
      return sendError(res, 400, "Agent role 仅允许设置为 leader 或 worker", "invalid_role");
    }
    const platform = String(body.platform || "generic").trim();
    const tpl = findTemplate(configDir, platform);
    const connectMode = resolveTemplateConnectMode(tpl);
    if (hosted && connectMode !== "mcp") {
      return sendError(
        res,
        403,
        "托管模式下不支持直接签发 HTTP Agent 长期令牌，请通过配对流程接入",
        "hosted_pairing_required"
      );
    }
    if (body.id != null && typeof body.id !== "string") {
      return sendError(res, 400, "Agent ID 必须是字符串", "invalid_agent_id");
    }
    const rawId = body.id?.trim() || "";
    let id = sanitizeSlug(rawId || name, rawId ? "" : "agent");
    if (rawId && RESERVED_AGENT_IDS.has(id)) {
      return sendError(res, 400, `Agent ID 不能使用系统保留标识 ${id}`, "reserved_agent_id");
    }
    if (rawId && !isValidAgentId(id)) {
      return sendError(res, 400, "Agent ID 仅允许字母、数字、点、下划线和短横线，不能单独使用 . 或 ..", "invalid_agent_id");
    }
    // 只为自动生成或模板预填的代号顺延。手输冲突仍由 createAgent 返回 409。
    if (!rawId || (body.id_is_default === true && rawId === tpl.default_id)) {
      const base = isValidAgentId(id) ? id : "agent";
      id = base;
      for (let n = 2; store.getAgent(id) || store.getDevice(id); n++) id = `${base}-${n}`;
    }
    const webhookUrl = String(body.webhook_url || "").trim();
    if (hosted && !hostedOutboundEnabled && (webhookUrl || ["webhook", "mcp_events"].includes(body.transport))) {
      return sendError(res, 403, "托管服务未开放外发门铃或 MCP Events，请使用轮询", "hosted_outbound_disabled");
    }
    if (tpl.id === "doubao" && invalidDoubaoWake(body, webhookUrl)) {
      return sendError(res, 400, "豆包仅支持飞书群即时唤醒，请填写多维表格自动化接收网址", "doubao_webhook_required");
    }
    if (webhookUrl) {
      const chk = validateWebhookUrl(webhookUrl);
      if (!chk.ok) return sendError(res, 400, chk.error, "invalid_webhook_url");
    }
    const rawWakeInput = body.wake !== undefined ? body.wake : body.metadata?.wake;
    let initialMetadata = body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata) ? { ...body.metadata } : {};
    if (rawWakeInput !== undefined) {
      const wakeChk = normalizeWakeConfig(rawWakeInput, {
        store,
        webhookUrl,
      });
      if (!wakeChk.ok) return sendError(res, 400, wakeChk.error, wakeChk.code || "invalid_wake_config");
      if (hosted && wakeChk.value?.type === "imessage") {
        return sendError(res, 403, "托管模式已禁用 iMessage 提醒通道", "hosted_feature_disabled");
      }
      if (wakeChk.value) initialMetadata.wake = wakeChk.value;
      else delete initialMetadata.wake;
    }
    if (body.default_model !== undefined && !isValidModelInput(body.default_model)) {
      return sendError(res, 400, `非法模型参数: ${String(body.default_model).slice(0, 40)}`, "invalid_model");
    }
    if (body.detected_model !== undefined && !isValidModelInput(body.detected_model)) {
      return sendError(res, 400, `非法模型参数: ${String(body.detected_model).slice(0, 40)}`, "invalid_model");
    }
    const defaultThinking = normalizeThinkingLevel(body.default_thinking ?? "", { strict: true });
    const thinkingLevels = body.thinking_levels !== undefined ? normalizeThinkingLevelsList(body.thinking_levels) : [];

    const { agent, token } = store.createAgent({
      id,
      kind: body.kind === "independent" ? "independent" : "cloud",
      name,
      role: body.role || tpl.role || "worker",
      platform: tpl.id,
      summary: String(body.summary || tpl.summary_hint || ""),
      note: String(body.note || ""),
      tools: Array.isArray(body.tools) ? body.tools : [],
      ...(Array.isArray(body.models) ? { models: body.models } : {}),
      ...(Array.isArray(body.model_catalog) ? { model_catalog: body.model_catalog } : {}),
      ...(Array.isArray(body.runtime_modes) ? { runtime_modes: body.runtime_modes } : {}),
      ...(Array.isArray(body.constraints) ? { constraints: body.constraints } : {}),
      ...(body.capabilities_reported !== undefined ? { capabilities_reported: Boolean(body.capabilities_reported) } : {}),
      default_model: String(body.default_model || "").trim(),
      detected_model: String(body.detected_model || "").trim(),
      default_thinking: defaultThinking,
      thinking_levels: thinkingLevels,
      approval_policy: ["never", "always", "risk"].includes(body.approval_policy) ? body.approval_policy : "never",
      transport: body.transport || tpl.transport || "poll",
      poll_interval_min: Number(body.poll_interval_min || tpl.poll_interval_min || 5),
      webhook_url: webhookUrl,
      webhook_secret: String(body.webhook_secret || ""),
      webhook_header: String(body.webhook_header || tpl.webhook_header || "X-A2A-Signature"),
      ...(Object.keys(initialMetadata).length > 0 ? { metadata: initialMetadata } : {}),
      enabled: body.enabled !== undefined ? Boolean(body.enabled) : true,
      issueToken: connectMode !== "mcp",
    });

    const onboardingFields = buildOnboardingResponseFields({
      hubUrl: getHubUrl(),
      agent,
      token: token ?? "",
      template: tpl,
      locale: reqLocale,
      outboundEnabled: !hosted || hostedOutboundEnabled,
    });

    return sendJson(res, 201, {
      ok: true,
      agent,
      token: token ?? null,
      hub_url: getHubUrl(),
      ...onboardingFields,
    });
  }

  if (method === "POST" && pathname === "/api/v1/agents/register") {
    if (actor.kind !== "agent" && actor.kind !== "owner") {
      return sendError(res, 403, "仅独立 Agent 或机主可调用 register", "forbidden");
    }
    const body = await readJsonBody(req);
    const requestedId = String(body.id || body.node || "").trim();
    if (actor.kind === "agent" && requestedId && requestedId !== actor.id) {
      return sendError(res, 403, `禁止冒充其他 Agent (${requestedId})`, "impersonation_forbidden");
    }
    const targetId = actor.kind === "agent" ? actor.id : requestedId;
    if (!targetId) return sendError(res, 400, "缺少 agent id", "missing_id");
    const existing = store.getAgent(targetId);
    if (!existing) return sendError(res, 404, "Agent 尚未在 Hub 创建，请先在控制台添加", "not_found");

    const patch = {};
    if (body.name) patch.name = String(body.name);
    if (body.summary !== undefined) patch.summary = String(body.summary);
    if (Array.isArray(body.tools)) patch.tools = body.tools;
    if (Array.isArray(body.models)) patch.models = body.models;
    if (Array.isArray(body.model_catalog)) patch.model_catalog = body.model_catalog;
    if (Array.isArray(body.runtime_modes)) patch.runtime_modes = body.runtime_modes;
    if (Array.isArray(body.constraints)) patch.constraints = body.constraints;
    if (body.capabilities_reported !== undefined) patch.capabilities_reported = Boolean(body.capabilities_reported);
    const isOwnerActor = actor.kind === "owner";
    let reportedDetectedModel;
    if (body.detected_model !== undefined) {
      if (!isValidModelInput(body.detected_model)) {
        return sendError(res, 400, `非法模型参数: ${String(body.detected_model).slice(0, 40)}`, "invalid_model");
      }
      reportedDetectedModel = String(body.detected_model ?? "").trim();
    }
    if (body.default_model !== undefined) {
      if (!isValidModelInput(body.default_model)) {
        return sendError(res, 400, `非法模型参数: ${String(body.default_model).slice(0, 40)}`, "invalid_model");
      }
      const normModel = String(body.default_model ?? "").trim();
      // SSOT 边界：Agent 自身 register 仅上报能力与探测事实，绝不覆写机主在中台设置的 default_model
      if (isOwnerActor) {
        patch.default_model = normModel;
      } else if (reportedDetectedModel === undefined && normModel) {
        reportedDetectedModel = normModel;
      }
    }
    if (reportedDetectedModel !== undefined) {
      patch.detected_model = reportedDetectedModel;
    }

    let reportedDetectedThinking;
    if (body.detected_thinking !== undefined) {
      reportedDetectedThinking = normalizeThinkingLevel(body.detected_thinking, { strict: true });
    }
    if (body.default_thinking !== undefined) {
      const normThinking = normalizeThinkingLevel(body.default_thinking, { strict: true });
      // SSOT 边界：Agent 自身 register 绝不覆写机主在中台设置的 default_thinking，仅作探测事实参考
      if (isOwnerActor) {
        patch.default_thinking = normThinking;
      } else if (reportedDetectedThinking === undefined && normThinking) {
        reportedDetectedThinking = normThinking;
      }
    }
    if (body.thinking_levels !== undefined) {
      patch.thinking_levels = normalizeThinkingLevelsList(body.thinking_levels);
    }
    if ((body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata)) || reportedDetectedThinking !== undefined) {
      const incomingMeta =
        body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata) ? body.metadata : {};
      const safeIncomingMeta = {};
      for (const [k, v] of Object.entries(incomingMeta)) {
        // 安全边界：非机主 Agent 自行 register 时禁止注入/覆盖执行器身份与快捷命令控制字段（如 worker_kind="script"）
        if (!isOwnerActor && PROTECTED_SELF_METADATA_KEYS.has(k)) continue;
        if (k === "__proto__" || k === "prototype" || k === "constructor") continue;
        safeIncomingMeta[k] = v;
      }
      if (isOwnerActor && Object.prototype.hasOwnProperty.call(safeIncomingMeta, "wake")) {
        const normWake = normalizeWakeConfig(safeIncomingMeta.wake, {
          store,
          webhookUrl: existing.webhook_url || "",
        });
        if (!normWake.ok) {
          return sendError(res, 400, normWake.error, normWake.code || "invalid_wake_config");
        }
        if (normWake.value === null) {
          delete safeIncomingMeta.wake;
        } else {
          safeIncomingMeta.wake = normWake.value;
        }
      }
      const nextMeta = {
        ...(existing.metadata || {}),
        ...safeIncomingMeta,
      };
      if (isOwnerActor && Object.prototype.hasOwnProperty.call(incomingMeta, "wake") && (incomingMeta.wake === null || incomingMeta.wake === false)) {
        delete nextMeta.wake;
      }
      if (reportedDetectedThinking !== undefined) {
        if (reportedDetectedThinking) nextMeta.detected_thinking = reportedDetectedThinking;
        else delete nextMeta.detected_thinking;
      }
      patch.metadata = nextMeta;
    }
    const wasOnline = broker.isAgentOnline(existing);
    const updated = store.updateAgent(targetId, patch);
    store.touchAgentSeen(targetId, Date.now(), 0);
    wakeChannels?.onAgentSeen?.(targetId);
    const mutedSchedules = store.listMutedScheduleIds(targetId);
    if (!wasOnline && updated.updated_at === existing.updated_at) {
      const seq = store.nextSeq();
      store.emitChange({ type: "agent.updated", seq, agentId: targetId, deviceId: existing.device_id });
    }
    return sendJson(res, 200, {
      ok: true,
      agent: store.getAgent(updated.id),
      muted_schedules: mutedSchedules,
    });
  }

  m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)$/.exec(pathname);
  if (m) {
    const agentId = m[1];
    if (method === "GET") {
      if (!requireSelfOrOwner(res, actor, agentId, "无权查看该 Agent 详情")) return true;
      const ag = store.getAgent(agentId);
      if (!ag) return sendError(res, 404, "Agent 不存在", "not_found");
      const oauthGrants =
        actor.kind === "owner" && ag.kind !== "device-worker" && typeof store.listOAuthGrants === "function"
          ? store.listOAuthGrants({ actorKind: "agent", actorId: ag.id }).map(serializeOAuthGrantSummary)
          : undefined;
      let safeAgent = ag;
      if (actor.kind !== "owner" && ag.metadata?.wake && typeof ag.metadata.wake === "object" && ag.metadata.wake.target) {
        safeAgent = {
          ...ag,
          metadata: {
            ...ag.metadata,
            wake: { ...ag.metadata.wake, target: "***" },
          },
        };
      }
      return sendJson(res, 200, {
        ok: true,
        agent: oauthGrants ? { ...safeAgent, oauth_grants: oauthGrants } : safeAgent,
      });
    }
    if (method === "PATCH") {
      if (!requireOwner(res, actor)) return true;
      const body = await readJsonBody(req);
      if (body.role !== undefined && body.role !== "leader" && body.role !== "worker") {
        return sendError(res, 400, "Agent role 仅允许设置为 leader 或 worker", "invalid_role");
      }
      if (body.webhook_url) {
        const chk = validateWebhookUrl(body.webhook_url);
        if (!chk.ok) return sendError(res, 400, chk.error, "invalid_webhook_url");
      }
      if (body.default_model !== undefined && !isValidModelInput(body.default_model)) {
        return sendError(res, 400, `非法模型参数: ${String(body.default_model).slice(0, 40)}`, "invalid_model");
      }
      if (body.detected_model !== undefined && !isValidModelInput(body.detected_model)) {
        return sendError(res, 400, `非法模型参数: ${String(body.detected_model).slice(0, 40)}`, "invalid_model");
      }
      const patch = { ...body };
      delete patch.skills;
      delete patch.wake;
      if (patch.default_model !== undefined) patch.default_model = String(patch.default_model ?? "").trim();
      if (patch.detected_model !== undefined) patch.detected_model = String(patch.detected_model ?? "").trim();
      if (patch.default_thinking !== undefined) {
        patch.default_thinking = normalizeThinkingLevel(patch.default_thinking, { strict: true });
      }
      if (patch.thinking_levels !== undefined) {
        patch.thinking_levels = normalizeThinkingLevelsList(patch.thinking_levels);
      }
      if (patch.capabilities_reported !== undefined) {
        patch.capabilities_reported = Boolean(patch.capabilities_reported);
      }
      const existing = store.getAgent(agentId);
      if (!existing) return sendError(res, 404, "Agent 不存在", "not_found");
      const hasWakePatch =
        body.wake !== undefined ||
        (body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata) && Object.prototype.hasOwnProperty.call(body.metadata, "wake"));
      if (existing.platform === "doubao" && (hasWakePatch || body.webhook_url !== undefined || body.transport !== undefined)) {
        const url = body.webhook_url === undefined ? existing.webhook_url : body.webhook_url;
        if (invalidDoubaoWake(body, url)) {
          return sendError(res, 400, "豆包仅支持飞书群即时唤醒，请填写多维表格自动化接收网址", "doubao_webhook_required");
        }
        patch.transport = "webhook";
      }
      if (hasWakePatch) {
        const rawWake = body.wake !== undefined ? body.wake : body.metadata.wake;
        const effectiveWebhookUrl = patch.webhook_url !== undefined ? String(patch.webhook_url || "").trim() : String(existing.webhook_url || "").trim();
        const wakeChk = normalizeWakeConfig(rawWake, {
          store,
          webhookUrl: effectiveWebhookUrl,
        });
        if (!wakeChk.ok) return sendError(res, 400, wakeChk.error, wakeChk.code || "invalid_wake_config");
        if (hosted && wakeChk.value?.type === "imessage") {
          return sendError(res, 403, "托管模式已禁用 iMessage 提醒通道", "hosted_feature_disabled");
        }
        const incomingMeta = body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata) ? body.metadata : {};
        const nextMeta = { ...(existing.metadata || {}), ...incomingMeta };
        if (wakeChk.value) nextMeta.wake = wakeChk.value;
        else delete nextMeta.wake;
        patch.metadata = nextMeta;
      }
      if (existing.kind === "controller") {
        return sendError(res, 400, "控制端请通过撤销授权接口管理，不可修改配置", "controller_forbidden");
      }
      if (isScriptWorker(existing) && patch.approval_policy !== undefined) {
        try {
          patch.approval_policy = normalizeScriptApprovalPolicy(patch.approval_policy, {
            strict: true,
            allowEmpty: false,
          });
        } catch (err) {
          return sendError(res, err.statusCode || 400, err.message, err.code || "invalid_approval_policy");
        }
      }
      if (existing.kind === "device-worker" && (patch.default_model !== undefined || patch.default_thinking !== undefined)) {
        const prevModel = String(existing.default_model || "").trim();
        const prevThinking = normalizeThinkingLevel(existing.default_thinking || "", { strict: false });
        const nextModel = patch.default_model !== undefined ? patch.default_model : prevModel;
        const nextThinking = patch.default_thinking !== undefined ? patch.default_thinking : prevThinking;
        // 仅改备注或提交与库中完全一致的默认值时不阻塞，避免临时目录变化锁死常规编辑。
        if (nextModel !== prevModel || nextThinking !== prevThinking) {
          try {
            assertCapabilityDispatch(existing, { model: nextModel, thinkingLevel: nextThinking });
          } catch (err) {
            return sendError(res, err.statusCode || 400, err.message, err.code || "invalid_dispatch");
          }
        }
      }
      // 远端 device-worker 的设备同步字段只读：实质变更返回 409 并列出字段；同值 no-op 放行（兼容旧前端全量 PATCH）。
      if (isRemoteDeviceWorker(existing, hubDeviceId)) {
        const changedFields = changedDeviceSyncedFields(existing, patch);
        if (changedFields.length) {
          return sendJson(res, 409, {
            ok: false,
            error: "readonly_fields",
            message: `远端电脑的 Agent 字段由该电脑 workers.json 管理，中台不可修改：${changedFields.join(", ")}。请在对应电脑上修改。`,
            readonly_fields: changedFields,
          });
        }
        for (const field of DEVICE_SYNCED_FIELDS) delete patch[field];
      }
      const localWorkerPatch = Boolean(!hosted && hubDeviceId && existing.kind === "device-worker" && existing.device_id === hubDeviceId);
      const updated = store.updateAgent(agentId, patch);
      // SSOT 边界：default_model / default_thinking 仅写中台 agents 表，不再回写本机 workers.json，消除本机与远端分裂。
      if (localWorkerPatch) {
        const workers = loadWorkersJson(configDir);
        const idx = workers.findIndex((w) => w && w.key === existing.worker_key);
        if (idx >= 0) {
          const cur = workers[idx];
          let localChanged = false;
          if (patch.name !== undefined) { cur.name = String(patch.name); localChanged = true; }
          if (patch.summary !== undefined) { cur.summary = String(patch.summary); localChanged = true; }
          if (patch.role !== undefined) { cur.role = String(patch.role); localChanged = true; }
          if (Array.isArray(patch.models)) { cur.models = updated.models; localChanged = true; }
          if (patch.thinking_levels !== undefined) { cur.thinking_levels = updated.thinking_levels; localChanged = true; }
          if (patch.approval_policy !== undefined) { cur.approval_policy = String(patch.approval_policy); localChanged = true; }
          if (patch.enabled !== undefined) { cur.enabled = Boolean(patch.enabled); localChanged = true; }
          if (patch.command !== undefined && String(patch.command).trim()) { cur.command = String(patch.command).trim(); localChanged = true; }
          if (patch.resume_command !== undefined) { cur.resume_command = String(patch.resume_command).trim(); localChanged = true; }
          if (patch.cwd !== undefined && String(patch.cwd).trim()) { cur.cwd = String(patch.cwd).trim(); localChanged = true; }
          if (patch.model_flag !== undefined) { cur.model_flag = String(patch.model_flag).trim(); localChanged = true; }
          if (patch.timeout_sec !== undefined && Number(patch.timeout_sec) > 0) { cur.timeout_sec = Number(patch.timeout_sec); localChanged = true; }
          if (localChanged) {
            // workers.json 写失败时回滚中台表到 PATCH 前的值，避免“内存已改、文件未改”的半成功状态。
            try {
              saveWorkersJson(configDir, workers);
            } catch (err) {
              const rollback = {};
              for (const key of Object.keys(patch)) {
                if (key in existing) rollback[key] = existing[key];
              }
              store.updateAgent(agentId, rollback);
              return sendError(res, 500, `写入本机 workers.json 失败，未保存：${err.message}`, "workers_write_failed");
            }
          }
        }
      }
      return sendJson(res, 200, { ok: true, agent: updated });
    }
    if (method === "DELETE") {
      if (!requireOwner(res, actor)) return true;
      const existing = store.getAgent(agentId);
      if (existing?.kind === "controller") {
        return sendError(res, 400, "控制端请通过撤销授权接口管理，不可直接删除", "controller_forbidden");
      }
      const ok = store.deleteAgent(agentId);
      if (!ok) return sendError(res, 404, "Agent 不存在", "not_found");
      broker.deleteAgentState?.(agentId);
      ctx.oauthService?.clearGraceCacheForActor?.(agentId);
      wakeChannels?.cleanupAgent?.(agentId);
      if (!hosted && hubDeviceId && existing?.kind === "device-worker" && existing.device_id === hubDeviceId) {
        const workers = loadWorkersJson(configDir).filter((w) => w && w.key !== existing.worker_key);
        saveWorkersJson(configDir, workers);
      }
      return sendJson(res, 200, { ok: true });
    }
  }

  m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)\/oauth-grants\/([A-Za-z0-9._-]+)(?:\/revoke)?$/.exec(pathname);
  if (m && ((method === "POST" && pathname.endsWith("/revoke")) || (method === "DELETE" && !pathname.endsWith("/revoke")))) {
    if (!requireOwner(res, actor)) return true;
    const [, agentId, grantId] = m;
    const ag = store.getAgent(agentId);
    if (!ag || ag.kind === "controller") return sendError(res, 404, "Agent 不存在", "not_found");
    const grant = store.getOAuthGrant(grantId);
    if (!grant || grant.actor_id !== agentId) {
      return sendError(res, 404, "OAuth 授权连接不存在", "not_found");
    }
    const revoked = ctx.oauthService
      ? ctx.oauthService.revokeGrantById(grantId)
      : store.revokeOAuthGrant(grantId);
    return sendJson(res, 200, { ok: true, grant: revoked });
  }

  m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)\/rotate-token$/.exec(pathname);
  if (method === "POST" && m) {
    if (!requireOwner(res, actor)) return true;
    if (hosted) {
      return sendError(
        res,
        403,
        "托管模式下不支持轮换 Agent 长期令牌，请撤销后重新配对或使用 OAuth 2.1",
        "hosted_token_rotation_disabled"
      );
    }
    const existing = store.getAgent(m[1]);
    if (!existing) return sendError(res, 404, "Agent 不存在", "not_found");
    if (existing.kind === "controller") {
      return sendError(res, 400, "控制端请使用 OAuth 授权，不支持静态 Token 轮换", "controller_forbidden");
    }
    const tpl = findTemplate(configDir, existing.platform);
    if (resolveTemplateConnectMode(tpl) === "mcp") {
      return sendError(
        res,
        400,
        "MCP Agent 已统一使用 OAuth 2.1 授权，不支持静态 Token，请在客户端重新发起 OAuth 登录",
        "oauth_only_agent"
      );
    }
    const rotated = store.rotateAgentToken(m[1]);
    if (!rotated) return sendError(res, 404, "Agent 不存在", "not_found");
    ctx.oauthService?.clearGraceCacheForActor?.(m[1]);
    const onboardingFields = buildOnboardingResponseFields({
      hubUrl: getHubUrl(),
      agent: rotated.agent,
      token: rotated.token,
      template: tpl,
      locale: reqLocale,
      outboundEnabled: !hosted || hostedOutboundEnabled,
    });
    return sendJson(res, 200, { ok: true, ...rotated, ...onboardingFields });
  }

  m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)\/onboarding$/.exec(pathname);
  if (method === "GET" && m) {
    if (!requireOwner(res, actor)) return true;
    const ag = store.getAgent(m[1]);
    if (!ag || ag.kind === "controller") return sendError(res, 404, "Agent 不存在", "not_found");
    const tpl = findTemplate(configDir, ag.platform, { locale: reqLocale });
    const connectMode = resolveTemplateConnectMode(tpl);
    if (hosted && connectMode !== "mcp") {
      return sendError(
        res,
        403,
        "托管模式已禁用包含长期令牌的旧接入提示词，请使用配对流程",
        "hosted_legacy_onboarding_disabled"
      );
    }
    const placeholderTok =
      connectMode === "mcp"
        ? ""
        : isEnLocale(reqLocale)
          ? `<Use existing token (${ag.token_prefix}); click "Regenerate Token" if forgotten>`
          : `<使用已有 Token(${ag.token_prefix})；若遗忘请点击「重新生成 Token」>`;
    const onboardingFields = buildOnboardingResponseFields({
      hubUrl: getHubUrl(),
      agent: ag,
      token: placeholderTok,
      template: tpl,
      locale: reqLocale,
      outboundEnabled: !hosted || hostedOutboundEnabled,
    });
    return sendJson(res, 200, { ok: true, agent: ag, ...onboardingFields });
  }

  m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)\/webhook-test$/.exec(pathname);
  if (method === "POST" && m) {
    if (!requireOwner(res, actor)) return true;
    if (hosted && !hostedOutboundEnabled) {
      return sendError(res, 403, "托管模式默认关闭未隔离出站 Webhook 测试", "hosted_outbound_disabled");
    }
    const resTest = await webhooks.testAgentWebhook(m[1]);
    return sendJson(res, resTest.ok ? 200 : 400, { ok: resTest.ok, result: resTest });
  }

  m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)\/wake-test$/.exec(pathname);
  if (method === "POST" && m) {
    if (!requireOwner(res, actor)) return true;
    if (hosted && !hostedOutboundEnabled) {
      return sendError(res, 403, "托管模式默认关闭未隔离出站提醒测试", "hosted_outbound_disabled");
    }
    const resTest =
      wakeChannels && typeof wakeChannels.testAgentWake === "function"
        ? await wakeChannels.testAgentWake(m[1])
        : await webhooks.testAgentWebhook(m[1]);
    return sendJson(res, resTest.ok ? 200 : 400, {
      ok: resTest.ok,
      ...(resTest.ok
        ? {}
        : {
            message: resTest.error || resTest.error_code || "提醒测试失败",
            error: resTest.error_code || "wake_test_failed",
            error_code: resTest.error_code || "wake_test_failed",
          }),
      result: resTest,
    });
  }

  m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)\/check$/.exec(pathname);
  if (method === "GET" && m) {
    const agentId = m[1];
    if (!requireSelfOrOwner(res, actor, agentId, "无权检查其他 Agent 的收件箱")) return true;
    const checked = taskService.checkAgentInbox(agentId);
    if (!checked) return sendError(res, 404, "Agent 不存在", "not_found");
    store.touchAgentSeen(agentId);
    wakeChannels?.onAgentSeen?.(agentId);
    return sendJson(res, 200, checked);
  }

  m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)\/poll$/.exec(pathname);
  if ((method === "GET" || method === "POST") && m) {
    const agentId = m[1];
    if (!requireSelfOrOwner(res, actor, agentId, "无权轮询其他 Agent")) return true;
    const ag = store.getAgent(agentId);
    if (!ag) return sendError(res, 404, "Agent 不存在", "not_found");
    store.touchAgentSeen(agentId);
    wakeChannels?.onAgentSeen?.(agentId);
    const since = Number(url.searchParams.get("since") || 0);
    const rawTimeout = url.searchParams.get("timeout");
    const timeout = rawTimeout === null || rawTimeout === "" ? 30 : Math.max(0, Number(rawTimeout) || 0);
    const rawExclude = String(url.searchParams.get("exclude_ids") || "").trim();
    const excludeSet = new Set(rawExclude ? rawExclude.split(",").map((s) => s.trim()).filter(Boolean) : []);
    const rawMinSeq = url.searchParams.get("min_seq");
    const minSeq = rawMinSeq !== null && rawMinSeq !== "" && Number.isFinite(Number(rawMinSeq))
      ? Number(rawMinSeq)
      : null;

    const listFilteredPending = (enabled) => {
      if (!enabled) return [];
      const scanLimit = excludeSet.size > 0 ? Math.min(200, 30 + excludeSet.size) : 30;
      const rows = store.listTasks({ to_agent_id: agentId, state: "submitted", order: "asc", limit: scanLimit });
      return rows
        .filter((t) => !excludeSet.has(t.id) && (minSeq === null || Number(t.changed_seq || 0) > minSeq))
        .slice(0, 30);
    };

    const pendingNow = listFilteredPending(ag.enabled);
    if (pendingNow.length > 0 || timeout <= 0) {
      return sendJson(res, 200, {
        ok: true,
        seq: broker.currentSeq(),
        woke: pendingNow.length > 0,
        paused: !ag.enabled,
        tasks: pendingNow,
      });
    }

    // 暂停或带 exclude_ids / min_seq 过滤的保活轮询：对齐当前 seq 避免因旧任务未认领导致无意义立即唤醒空转
    const waitSinceSeq = !ag.enabled
      ? broker.currentSeq()
      : excludeSet.size > 0 || minSeq !== null
        ? Math.max(since, minSeq ?? 0, broker.currentSeq())
        : since;
    const waitTimeoutSec = !ag.enabled ? Math.min(timeout, 15) : timeout;

    const ac = new AbortController();
    const unregPoll = typeof ctx.registerLongPoll === "function" ? ctx.registerLongPoll(ac) : () => {};
    const onAbort = () => ac.abort();
    req.once("close", onAbort);
    let waitRes;
    try {
      waitRes = await broker.waitForChange({
        scope: "agent",
        sinceSeq: waitSinceSeq,
        timeoutSec: waitTimeoutSec,
        agentId,
        signal: ac.signal,
      });
    } finally {
      unregPoll();
      req.off("close", onAbort);
    }
    if (waitRes.aborted || ac.signal.aborted) {
      if (!res.destroyed && !res.writableEnded) {
        if (req.destroyed || req.aborted) return true;
        return sendJson(
          res,
          503,
          { ok: false, error: "runtime_draining", message: "租户运行时正在排空，请稍后重试" },
          { "Retry-After": "1" }
        );
      }
      return true;
    }
    if (res.destroyed || res.writableEnded) return true;
    if (waitRes.deleted) return sendError(res, 404, "Agent 不存在", "not_found");
    const refreshed = store.getAgent(agentId);
    if (!refreshed) return sendError(res, 404, "Agent 不存在", "not_found");
    store.touchAgentSeen(agentId);
    const tasksAfter = listFilteredPending(Boolean(refreshed?.enabled));
    return sendJson(res, 200, {
      ok: true,
      ...waitRes,
      paused: !refreshed?.enabled,
      tasks: tasksAfter,
    });
  }

  m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)\/updates$/.exec(pathname);
  if (method === "GET" && m) {
    const agentId = m[1];
    if (actor.kind !== "owner") {
      if (actor.kind !== "agent" || actor.id !== agentId) {
        return sendError(res, 403, "无权读取其他 Leader 的增量更新", "forbidden");
      }
      if (actor.role !== "leader") {
        return sendError(res, 403, "仅 Leader 角色可使用 updates 水位增量拉取", "leader_required");
      }
    }
    const since = url.searchParams.get("since");
    const ack = url.searchParams.get("ack");
    const advance = url.searchParams.get("new") === "1" || url.searchParams.get("advance") === "1";
    const full = url.searchParams.get("full") === "1" || url.searchParams.get("full") === "true";
    const includeWorking = url.searchParams.get("include_working") === "1" || url.searchParams.get("include_working") === "true";
    store.touchAgentSeen(agentId);
    wakeChannels?.onAgentSeen?.(agentId);
    const resUpd = taskService.getLeaderUpdates(agentId, {
      sinceSeq: since,
      ackSeq: ack,
      advance,
      full,
      includeWorking,
    });
    mcpEvents?.onLeaderUpdatesConsumed?.(agentId, {
      grantId: actor?.oauthGrantId || "",
      seenSeq: resUpd.next_seq,
      watermark: resUpd.watermark,
      hasCustomSinceSeq: since !== null && since !== undefined && String(since).trim() !== "",
    });
    return sendJson(res, 200, { ok: true, ...resUpd });
  }
  return false;
}
