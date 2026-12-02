// 平台模板、Agent 注册与名片、接入引导、收件箱与水位拉取。

import { loadWorkersJson, sanitizeSlug, saveWorkersJson } from "../../core/config.mjs";
import { serializeOAuthGrantSummary } from "../../store/db.mjs";
import {
  buildAgentMcpOnboarding,
  buildAgentOnboardingPrompt,
  findTemplate,
  loadAgentTemplates,
} from "../../core/templates.mjs";
import { validateWebhookUrl } from "../../core/webhooks.mjs";
import {
  readJsonBody,
  requireOwner,
  requireSelfOrOwner,
  sendError,
  sendJson,
} from "./helpers.mjs";

export async function handleAgentRoutes(ctx) {
  const {
    req, res, url, method, pathname, actor,
    store, taskService, workflowService, broker, fileStore, webhooks, notifier, schedules,
    approvalPublicKey, approvalPrivateKey, feishuApproval,
    configDir, hubDeviceId, getOwnerToken, getHubUrl, curOwnerToken,
    enrichStateSnapshot, formatAgentsPublicList, loggedDeprecatedKit,
  } = ctx;
  let m;
  if (method === "GET" && pathname === "/api/v1/templates") {
    if (!requireOwner(res, actor)) return true;
    return sendJson(res, 200, { ok: true, templates: loadAgentTemplates(configDir) });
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
    const platform = String(body.platform || "generic-poll").trim();
    const tpl = findTemplate(configDir, platform);
    const id = sanitizeSlug(body.id || name, "agent");
    if (id === "__hub__") {
      return sendError(res, 400, "Agent ID 不能使用系统保留标识 __hub__", "reserved_agent_id");
    }
    const webhookUrl = String(body.webhook_url || "").trim();
    if (webhookUrl) {
      const chk = validateWebhookUrl(webhookUrl);
      if (!chk.ok) return sendError(res, 400, chk.error, "invalid_webhook_url");
    }

    const { agent, token } = store.createAgent({
      id,
      kind: body.kind === "independent" ? "independent" : "cloud",
      name,
      role: body.role || tpl.role || "worker",
      platform: tpl.id,
      summary: String(body.summary || tpl.summary_hint || ""),
      note: String(body.note || ""),
      skills: Array.isArray(body.skills) ? body.skills : [],
      tools: Array.isArray(body.tools) ? body.tools : [],
      models: Array.isArray(body.models) ? body.models : [],
      default_model: String(body.default_model || ""),
      approval_policy: ["never", "always", "risk"].includes(body.approval_policy) ? body.approval_policy : "never",
      transport: body.transport || tpl.transport || "poll",
      poll_interval_min: Number(body.poll_interval_min || tpl.poll_interval_min || 5),
      webhook_url: webhookUrl,
      webhook_secret: String(body.webhook_secret || ""),
      webhook_header: String(body.webhook_header || tpl.webhook_header || "X-A2A-Signature"),
      enabled: body.enabled !== undefined ? Boolean(body.enabled) : true,
      issueToken: true,
    });

    const onboarding_prompt = buildAgentOnboardingPrompt({
      hubUrl: getHubUrl(),
      agent,
      token,
      template: tpl,
    });
    const mcp_onboarding = buildAgentMcpOnboarding({
      hubUrl: getHubUrl(),
      agent,
      token,
      template: tpl,
    });

    return sendJson(res, 201, {
      ok: true,
      agent,
      token,
      hub_url: getHubUrl(),
      onboarding_prompt,
      mcp_onboarding,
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
    if (Array.isArray(body.skills)) patch.skills = body.skills;
    if (Array.isArray(body.tools)) patch.tools = body.tools;
    if (Array.isArray(body.models)) patch.models = body.models;
    if (body.default_model !== undefined) patch.default_model = String(body.default_model);
    if (body.metadata && typeof body.metadata === "object") {
      patch.metadata = { ...(existing.metadata || {}), ...body.metadata };
    }
    const wasOnline = broker.isAgentOnline(existing);
    const updated = store.updateAgent(targetId, patch);
    store.touchAgentSeen(targetId, Date.now(), 0);
    const mutedSchedules = store.listMutedScheduleIds(targetId);
    if (!wasOnline && updated.updated_at === existing.updated_at) {
      const seq = store.nextSeq();
      store.emitChange({ type: "agent.updated", seq, agentId: targetId, deviceId: existing.device_id });
    }
    return sendJson(res, 200, {
      ok: true,
      agent: store.getAgent(updated.id),
      approval_public_key: approvalPublicKey,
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
      return sendJson(res, 200, {
        ok: true,
        agent: oauthGrants ? { ...ag, oauth_grants: oauthGrants } : ag,
      });
    }
    if (method === "PATCH") {
      if (!requireOwner(res, actor)) return true;
      const body = await readJsonBody(req);
      if (body.webhook_url) {
        const chk = validateWebhookUrl(body.webhook_url);
        if (!chk.ok) return sendError(res, 400, chk.error, "invalid_webhook_url");
      }
      const existing = store.getAgent(agentId);
      if (!existing) return sendError(res, 404, "Agent 不存在", "not_found");
      const updated = store.updateAgent(agentId, body);
      if (hubDeviceId && existing.kind === "device-worker" && existing.device_id === hubDeviceId) {
        const workers = loadWorkersJson(configDir);
        const idx = workers.findIndex((w) => w && w.key === existing.worker_key);
        if (idx >= 0) {
          const cur = workers[idx];
          if (body.name !== undefined) cur.name = String(body.name);
          if (body.summary !== undefined) cur.summary = String(body.summary);
          if (body.role !== undefined) cur.role = String(body.role);
          if (Array.isArray(body.skills)) cur.skills = body.skills;
          if (body.default_model !== undefined) cur.default_model = String(body.default_model);
          if (body.approval_policy !== undefined) cur.approval_policy = String(body.approval_policy);
          if (body.enabled !== undefined) cur.enabled = Boolean(body.enabled);
          if (body.command !== undefined && String(body.command).trim()) cur.command = String(body.command).trim();
          if (body.resume_command !== undefined) cur.resume_command = String(body.resume_command).trim();
          if (body.cwd !== undefined && String(body.cwd).trim()) cur.cwd = String(body.cwd).trim();
          if (body.model_flag !== undefined) cur.model_flag = String(body.model_flag).trim();
          if (body.timeout_sec !== undefined && Number(body.timeout_sec) > 0) cur.timeout_sec = Number(body.timeout_sec);
          saveWorkersJson(configDir, workers);
        }
      }
      return sendJson(res, 200, { ok: true, agent: updated });
    }
    if (method === "DELETE") {
      if (!requireOwner(res, actor)) return true;
      const existing = store.getAgent(agentId);
      const ok = store.deleteAgent(agentId);
      if (!ok) return sendError(res, 404, "Agent 不存在", "not_found");
      ctx.oauthService?.clearGraceCacheForActor?.("agent", agentId);
      if (hubDeviceId && existing?.kind === "device-worker" && existing.device_id === hubDeviceId) {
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
    if (!ag) return sendError(res, 404, "Agent 不存在", "not_found");
    const grant = store.getOAuthGrant(grantId);
    if (!grant || grant.actor_kind !== "agent" || grant.actor_id !== agentId) {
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
    const rotated = store.rotateAgentToken(m[1]);
    if (!rotated) return sendError(res, 404, "Agent 不存在", "not_found");
    ctx.oauthService?.clearGraceCacheForActor?.("agent", m[1]);
    const tpl = findTemplate(configDir, rotated.agent.platform);
    const onboarding_prompt = buildAgentOnboardingPrompt({
      hubUrl: getHubUrl(),
      agent: rotated.agent,
      token: rotated.token,
      template: tpl,
    });
    const mcp_onboarding = buildAgentMcpOnboarding({
      hubUrl: getHubUrl(),
      agent: rotated.agent,
      token: rotated.token,
      template: tpl,
    });
    return sendJson(res, 200, { ok: true, ...rotated, onboarding_prompt, mcp_onboarding });
  }

  m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)\/onboarding$/.exec(pathname);
  if (method === "GET" && m) {
    if (!requireOwner(res, actor)) return true;
    const ag = store.getAgent(m[1]);
    if (!ag) return sendError(res, 404, "Agent 不存在", "not_found");
    const tpl = findTemplate(configDir, ag.platform);
    const placeholderTok = `<使用已有 Token(${ag.token_prefix})；若遗忘请点击「重新生成 Token」>`;
    const onboarding_prompt = buildAgentOnboardingPrompt({
      hubUrl: getHubUrl(),
      agent: ag,
      token: placeholderTok,
      template: tpl,
    });
    const mcp_onboarding = buildAgentMcpOnboarding({
      hubUrl: getHubUrl(),
      agent: ag,
      token: placeholderTok,
      template: tpl,
    });
    return sendJson(res, 200, { ok: true, agent: ag, onboarding_prompt, mcp_onboarding });
  }

  m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)\/webhook-test$/.exec(pathname);
  if (method === "POST" && m) {
    if (!requireOwner(res, actor)) return true;
    const resTest = await webhooks.testAgentWebhook(m[1]);
    return sendJson(res, resTest.ok ? 200 : 400, { ok: resTest.ok, result: resTest });
  }

  m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)\/check$/.exec(pathname);
  if (method === "GET" && m) {
    const agentId = m[1];
    if (!requireSelfOrOwner(res, actor, agentId, "无权检查其他 Agent 的收件箱")) return true;
    const checked = taskService.checkAgentInbox(agentId);
    if (!checked) return sendError(res, 404, "Agent 不存在", "not_found");
    store.touchAgentSeen(agentId);
    return sendJson(res, 200, checked);
  }

  m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)\/poll$/.exec(pathname);
  if ((method === "GET" || method === "POST") && m) {
    const agentId = m[1];
    if (!requireSelfOrOwner(res, actor, agentId, "无权轮询其他 Agent")) return true;
    const ag = store.getAgent(agentId);
    if (!ag) return sendError(res, 404, "Agent 不存在", "not_found");
    store.touchAgentSeen(agentId);
    const since = Number(url.searchParams.get("since") || 0);
    const timeout = Number(url.searchParams.get("timeout") || 30);

    const pendingNow = ag.enabled ? store.listTasks({ to_agent_id: agentId, state: "submitted", order: "asc", limit: 30 }) : [];
    if (pendingNow.length > 0 || timeout <= 0) {
      return sendJson(res, 200, {
        ok: true,
        seq: broker.currentSeq(),
        woke: pendingNow.length > 0,
        paused: !ag.enabled,
        tasks: pendingNow,
      });
    }

    const ac = new AbortController();
    const onAbort = () => ac.abort();
    req.once("close", onAbort);
    let waitRes;
    try {
      waitRes = await broker.waitForChange({
        scope: "agent",
        sinceSeq: since,
        timeoutSec: timeout,
        agentId,
        signal: ac.signal,
      });
    } finally {
      req.off("close", onAbort);
    }
    if (waitRes.aborted || ac.signal.aborted || res.destroyed || res.writableEnded) return true;
    store.touchAgentSeen(agentId);
    const refreshed = store.getAgent(agentId);
    const tasksAfter = refreshed?.enabled
      ? store.listTasks({ to_agent_id: agentId, state: "submitted", order: "asc", limit: 30 })
      : [];
    return sendJson(res, 200, {
      ok: true,
      ...waitRes,
      paused: !refreshed?.enabled,
      tasks: tasksAfter,
    });
  }

  m = /^\/api\/v1\/agents\/([A-Za-z0-9._-]+)\/inbox$/.exec(pathname);
  if (method === "GET" && m) {
    const agentId = m[1];
    if (!requireSelfOrOwner(res, actor, agentId, "无权读取其他 Agent 的收件箱")) return true;
    const ag = store.getAgent(agentId);
    if (!ag) return sendError(res, 404, "Agent 不存在", "not_found");
    store.touchAgentSeen(agentId);
    const tasks = store.listTasks({ to_agent_id: agentId, limit: 100 });
    return sendJson(res, 200, { ok: true, agent: ag, tasks });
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
    const resUpd = taskService.getLeaderUpdates(agentId, {
      sinceSeq: since,
      ackSeq: ack,
      advance,
      full,
      includeWorking,
    });
    return sendJson(res, 200, { ok: true, ...resUpd });
  }
  return false;
}
