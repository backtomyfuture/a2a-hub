import { pairTestDevice } from "./pair-fixture.mjs";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { hashToken } from "../src/store/db.mjs";

function issueTestOAuthToken(store, { actorId, clientName = "Inspect Test Client" } = {}) {
  const client = store.createOAuthClient({
    clientName,
    redirectUris: ["http://127.0.0.1:41999/callback"],
  });
  const now = Date.now();
  const accessToken = `ah_oa_${crypto.randomBytes(24).toString("base64url")}`;
  const refreshToken = `ah_or_${crypto.randomBytes(24).toString("base64url")}`;
  store.createOAuthGrant({
    clientId: client.client_id,
    clientName,
    actorId,
    accessTokenHash: hashToken(accessToken),
    accessTokenExpiresAt: now + 3600_000,
    refreshTokenHash: hashToken(refreshToken),
    refreshTokenExpiresAt: now + 30 * 86400_000,
    now,
  });
  return accessToken;
}

function callTool(client, id, name, arguments_) {
  return client.post("/api/v1/mcp", {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: arguments_ },
  });
}

function content(res) {
  return res?.result?.structuredContent || {};
}

test("MCP a2a_inspect: overview/task/context 聚合、跨 Leader 脱敏、权限隔离与非法参数", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-mcp-inspect-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "inspect_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "inspect_owner_tok" });
    const museRes = await owner.post("/api/v1/agents", { id: "muse", name: "Muse", role: "leader", platform: "generic-http" });
    const claudeRes = await owner.post("/api/v1/agents", { id: "claude-code", name: "Claude Code", role: "leader", platform: "generic-http" });
    const workerRes = await owner.post("/api/v1/agents", { id: "worker-a", name: "Worker A", role: "worker", platform: "generic-http" });
    const devRes = await pairTestDevice(owner, { id: "mac-inspect", name: "Mac" });
    const museRest = new GatewayClient(rt.url, { token: museRes.token });
    const worker = new GatewayClient(rt.url, { token: workerRes.token });
    const muse = new GatewayClient(rt.url, { token: issueTestOAuthToken(rt.store, { actorId: "muse" }) });
    const claude = new GatewayClient(rt.url, { token: issueTestOAuthToken(rt.store, { actorId: "claude-code" }) });
    const workerMcp = new GatewayClient(rt.url, { token: issueTestOAuthToken(rt.store, { actorId: "worker-a" }) });
    const device = new GatewayClient(rt.url, { token: devRes.token });

    // 非 OAuth 凭据访问 /api/v1/mcp 一律 401 + WWW-Authenticate
    for (const [label, tok] of [
      ["owner", "inspect_owner_tok"],
      ["ah_ag_", museRes.token],
      ["ah_dev_", devRes.token],
    ]) {
      const denyRes = await fetch(`${rt.url}/api/v1/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.equal(denyRes.status, 401, `${label} 访问 /api/v1/mcp 必须返回 401`);
      assert.ok(String(denyRes.headers.get("www-authenticate") || "").includes("resource_metadata="));
    }
    const queryDenyRes = await fetch(`${rt.url}/api/v1/mcp?token=${encodeURIComponent(muse.token)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(queryDenyRes.status, 401, "?token= 访问 /api/v1/mcp 必须返回 401");

    const museTools = await muse.post("/api/v1/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.ok(museTools.result.tools.some((t) => t.name === "a2a_inspect"));
    const workerTools = await workerMcp.post("/api/v1/mcp", { jsonrpc: "2.0", id: 3, method: "tools/list" });
    assert.equal(workerTools.result.tools.some((t) => t.name === "a2a_inspect"), false, "执行员工具列表不得出现 a2a_inspect");

    const ownDisp = await museRest.dispatchTask({
      to: "worker-a",
      title: "Muse 的调研",
      input_text: "先整理要点",
    });
    const museTask = ownDisp.tasks[0];
    await worker.claimTask(museTask.id);
    await worker.complete(museTask.id, { summary: "调研完成", text: "结论已写好" });

    const authDisp = await museRest.dispatchTask({
      to: "worker-a",
      title: "需要审批的操作",
      input_text: "准备执行高危命令",
    });
    const authTask = authDisp.tasks[0];
    await worker.claimTask(authTask.id);
    await worker.requestAuth(authTask.id, { reason: "要删除过期缓存", commandPreview: "rm -rf /tmp/cache" });

    const childDisp = await museRest.dispatchTask({
      to: "worker-a",
      title: "子任务跟进",
      input_text: "在原调研基础上补一节",
      context_id: museTask.context_id,
      parent_task_id: museTask.id,
    });
    const childTask = childDisp.tasks[0];

    const summed = await museRest.dispatchTask({
      to: ["worker-a", "claude-code"],
      title: "Muse 的协作流",
      input_text: "两路一起做",
      summarize_by: "muse",
    });
    const workflowTask = summed.tasks[0];

    const wmMuseBefore = rt.store.getWatermark("muse");
    const wmClaudeBefore = rt.store.getWatermark("claude-code");
    const museSeenBefore = rt.store.getAgent("muse")?.last_seen_at ?? null;

    const overview = await callTool(muse, 10, "a2a_inspect", {});
    assert.equal(overview.result.isError, false);
    const ov = content(overview);
    assert.equal(ov.ok, true);
    assert.equal(ov.view, "overview");
    assert.ok(ov.agents && Number.isFinite(ov.agents.total));
    assert.ok(ov.devices && Number.isFinite(ov.devices.total));
    assert.ok(Array.isArray(ov.active_tasks));
    assert.ok(ov.active_tasks.some((t) => t.id === authTask.id && t.state === "auth-required"));
    assert.ok(ov.pending_approvals.some((t) => t.id === authTask.id && t.mine === true));
    assert.ok(ov.unread && ov.unread.actor_id === "muse");
    assert.ok(ov.unread.count >= 1, "完成回执应计入当前调用方未读数");
    assert.equal(rt.store.getWatermark("muse"), wmMuseBefore, "overview 不得推进水位");
    assert.equal(rt.store.getAgent("muse")?.last_seen_at ?? null, museSeenBefore, "inspect 不得刷新 last_seen");

    const defaultOverview = await callTool(muse, 11, "a2a_inspect", { view: "overview" });
    assert.equal(content(defaultOverview).view, "overview");

    const taskView = await callTool(muse, 12, "a2a_inspect", { view: "task", task_id: authTask.id });
    assert.equal(taskView.result.isError, false);
    const tv = content(taskView);
    assert.equal(tv.view, "task");
    assert.equal(tv.state, "auth-required");
    assert.equal(tv.mine, true);
    assert.equal(tv.from_node, "muse");
    assert.equal("messages" in tv, false, "task 视图不应重复返回顶层 messages");
    assert.ok(Array.isArray(tv.task.messages) && tv.task.messages.some((m) => m.kind === "auth_request"));
    assert.ok(Array.isArray(tv.approvals) && tv.approvals.some((m) => m.kind === "auth_request"));
    assert.ok(tv.approvals.some((m) => String(m.body || m.data?.reason || "").includes("删除过期缓存")));

    const parentView = await callTool(muse, 13, "a2a_inspect", { view: "task", task_id: museTask.id });
    const pv = content(parentView);
    assert.equal(pv.state, "completed");
    assert.equal(pv.receipt_text, "结论已写好");
    assert.equal("messages" in pv, false);
    assert.ok(pv.task.messages.some((m) => m.kind === "receipt" || m.kind === "dispatch"));
    assert.ok(pv.subtasks.some((t) => t.id === childTask.id && t.parent_task_id === museTask.id));

    const ctxView = await callTool(muse, 14, "a2a_inspect", { view: "context", context_id: museTask.context_id });
    assert.equal(ctxView.result.isError, false);
    const cv = content(ctxView);
    assert.equal(cv.view, "context");
    assert.equal(cv.thread.context_id, museTask.context_id);
    assert.ok(cv.tasks.some((t) => t.id === museTask.id));
    assert.ok(cv.tasks.some((t) => t.id === childTask.id));
    assert.ok(Array.isArray(cv.timeline) && cv.timeline.some((ev) => ev.type === "task_created" && ev.task_id === museTask.id));
    assert.ok(cv.timeline.some((ev) => ev.type === "message"));
    assert.ok(cv.timeline.some((ev) => ev.type === "task_completed" && ev.task_id === museTask.id));

    {
      const crossTask = await callTool(claude, 20, "a2a_inspect", { view: "task", task_id: workflowTask.id });
      assert.equal(crossTask.result.isError, false);
      const xt = content(crossTask);
      assert.equal(xt.mine, false);
      assert.equal(xt.from_node, "muse");
      if (xt.workflow_run) {
        assert.equal(xt.workflow_run.from_node, "muse");
        assert.equal("goal_text" in xt.workflow_run, false);
        assert.equal("steps" in xt.workflow_run, false);
      }
      const crossCtx = await callTool(claude, 21, "a2a_inspect", { view: "context", context_id: workflowTask.context_id });
      assert.equal(crossCtx.result.isError, false);
      const xc = content(crossCtx);
      assert.equal(xc.thread.mine, false);
      if (xc.thread.workflow_run) {
        assert.equal("steps" in xc.thread.workflow_run, false);
        assert.equal("goal_text" in xc.thread.workflow_run, false);
      }
    }

    const claudeOverview = await callTool(claude, 22, "a2a_inspect", { view: "overview" });
    assert.equal(content(claudeOverview).ok, true);
    assert.ok(content(claudeOverview).active_tasks.some((t) => t.id === authTask.id && t.mine === false));
    assert.equal(rt.store.getWatermark("muse"), wmMuseBefore, "其他总管的 inspect 不得改写 Muse 水位");
    assert.equal(rt.store.getWatermark("claude-code"), wmClaudeBefore, "inspect 不得推进 Claude 自己的水位");

    const workerDenied = await callTool(workerMcp, 30, "a2a_inspect", { view: "overview" });
    assert.equal(workerDenied.result.isError, true);
    assert.equal(content(workerDenied).error, "leader_required");

    const workerTaskDenied = await callTool(workerMcp, 31, "a2a_inspect", { view: "task", task_id: museTask.id });
    assert.equal(content(workerTaskDenied).error, "leader_required");

    await assert.rejects(
      () => callTool(device, 32, "a2a_inspect", { view: "context", context_id: museTask.context_id }),
      (err) => err?.status === 401
    );

    const badView = await callTool(muse, 40, "a2a_inspect", { view: "secret" });
    assert.equal(badView.result.isError, true);
    assert.equal(content(badView).error, "invalid_view");

    const missingTask = await callTool(muse, 41, "a2a_inspect", { view: "task" });
    assert.equal(content(missingTask).error, "missing_task_id");

    const missingCtx = await callTool(muse, 42, "a2a_inspect", { view: "context" });
    assert.equal(content(missingCtx).error, "missing_context_id");

    const notFoundTask = await callTool(muse, 43, "a2a_inspect", { view: "task", task_id: "tsk_missing" });
    assert.equal(content(notFoundTask).error, "not_found");

    const notFoundCtx = await callTool(muse, 44, "a2a_inspect", { view: "context", context_id: "ctx_missing" });
    assert.equal(content(notFoundCtx).error, "not_found");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP a2a_inspect: pending_approvals 不受 50 条活跃上限截断，跨 Leader 无条件脱敏且附件 403", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-mcp-inspect-x-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "inspect_owner_tok2" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "inspect_owner_tok2" });
    const museRes = await owner.post("/api/v1/agents", { id: "muse", name: "Muse", role: "leader", platform: "generic-http" });
    const claudeRes = await owner.post("/api/v1/agents", { id: "claude-code", name: "Claude Code", role: "leader", platform: "generic-http" });
    const workerRes = await owner.post("/api/v1/agents", { id: "worker-a", name: "Worker A", role: "worker", platform: "generic-http" });
    await owner.post("/api/v1/agents", { id: "worker-b", name: "Worker B", role: "worker", platform: "generic-http" });
    const museRest = new GatewayClient(rt.url, { token: museRes.token });
    const muse = new GatewayClient(rt.url, { token: issueTestOAuthToken(rt.store, { actorId: "muse" }) });
    const claude = new GatewayClient(rt.url, { token: issueTestOAuthToken(rt.store, { actorId: "claude-code" }) });
    const worker = new GatewayClient(rt.url, { token: workerRes.token });

    const authDisp = await museRest.dispatchTask({
      to: "worker-a",
      title: "较早的待审批",
      input_text: "SECRET_APPROVAL_GOAL",
    });
    const earlyAuth = authDisp.tasks[0];
    await worker.claimTask(earlyAuth.id);
    await worker.requestAuth(earlyAuth.id, { reason: "需要机主确认", commandPreview: "rm -rf /tmp/cache" });

    for (let i = 0; i < 50; i++) {
      await museRest.dispatchTask({
        to: "worker-a",
        title: `填充活跃任务 ${i}`,
        input_text: "占位",
      });
    }

    const ov = content(await callTool(muse, 50, "a2a_inspect", { view: "overview" }));
    assert.equal(ov.pending_approvals.some((t) => t.id === earlyAuth.id), true, "待审批不得因活跃任务上限被漏掉");

    const up = await fetch(`${rt.url}/api/v1/files`, {
      method: "POST",
      headers: { Authorization: `Bearer ${museRes.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "secret-brief.txt",
        mime: "text/plain",
        content: "LEADER_A_PRIVATE_ATTACHMENT",
      }),
    });
    assert.equal(up.status, 201);
    const file = (await up.json()).file;
    assert.ok(file?.id);

    const summed = await museRest.dispatchTask({
      to: ["worker-a", "worker-b"],
      title: "带附件的协作流",
      input_text: "SECRET_WORKFLOW_GOAL",
      attachments: [{ uri: file.uri || `hub://files/${file.id}` }],
      summarize_by: "muse",
    });
    const wfTask = summed.tasks[0];
    assert.ok(wfTask?.id);
    assert.ok(wfTask.run_id || summed.workflow_run?.id, "应真实创建带 workflow_run 的任务");

    const seenBefore = rt.store.getAgent("claude-code")?.last_seen_at ?? null;
    const cross = await callTool(claude, 51, "a2a_inspect", { view: "task", task_id: wfTask.id });
    assert.equal(cross.result.isError, false);
    const xt = content(cross);
    assert.ok(xt.workflow_run && xt.workflow_run.id, "跨 Leader 必须返回已脱敏的 workflow_run");
    assert.equal(xt.workflow_run.from_node, "muse");
    assert.equal("goal_text" in xt.workflow_run, false, "不得泄露协作流目标");
    assert.equal("steps" in xt.workflow_run, false, "不得泄露协作流步骤");
    assert.equal("step_states" in xt.workflow_run, false);
    assert.equal("params" in xt.workflow_run, false);
    assert.equal("confirm" in xt.workflow_run, false);
    const runDump = JSON.stringify(xt.workflow_run);
    assert.equal(runDump.includes("SECRET_WORKFLOW_GOAL"), false, "workflow_run 摘要不得带出协作流目标正文");
    const dump = JSON.stringify(xt);
    assert.equal(dump.includes("LEADER_A_PRIVATE_ATTACHMENT"), false, "inspect 不得带出附件正文");
    assert.equal(rt.store.getAgent("claude-code")?.last_seen_at ?? null, seenBefore, "只读 inspect 不得刷新 last_seen");

    const dl = await fetch(`${rt.url}/api/v1/files/${file.id}`, {
      headers: { Authorization: `Bearer ${claudeRes.token}` },
    });
    assert.equal(dl.status, 403, "未参与任务的 Leader 下载附件仍应 403");

    // 6) view="workflow" 支持 id / run_id / context_id 定位发起方自己的协作流，并拒绝非发起 Leader 403
    const ownRunId = wfTask.run_id || summed.workflow_run?.id;
    const ownContextId = summed.workflow_run?.context_id || wfTask.context_id;
    const byId = await callTool(muse, 60, "a2a_inspect", { view: "workflow", id: ownRunId });
    assert.equal(byId.result.isError, false);
    assert.equal(content(byId).view, "workflow");
    assert.equal(content(byId).workflow_run.id, ownRunId);
    assert.ok(Array.isArray(content(byId).tasks) && content(byId).tasks.length >= 1);

    const byCtx = await callTool(muse, 61, "a2a_inspect", { view: "workflow", context_id: ownContextId });
    assert.equal(byCtx.result.isError, false);
    assert.equal(content(byCtx).view, "workflow");
    assert.equal(content(byCtx).workflow_run.id, ownRunId);

    const crossWf = await callTool(claude, 62, "a2a_inspect", { view: "workflow", id: ownRunId });
    assert.equal(crossWf.result.isError, true);
    assert.equal(content(crossWf).error, "forbidden");

    const missingWfParam = await callTool(muse, 63, "a2a_inspect", { view: "workflow" });
    assert.equal(missingWfParam.result.isError, true);
    assert.equal(content(missingWfParam).error, "missing_id");

    const unknownWf = await callTool(muse, 64, "a2a_inspect", { view: "workflow", id: "wfr_missing" });
    assert.equal(unknownWf.result.isError, true);
    assert.equal(content(unknownWf).error, "not_found");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
