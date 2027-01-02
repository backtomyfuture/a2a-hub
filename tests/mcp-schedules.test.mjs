import { pairTestDevice } from "./join-fixture.mjs";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { hashToken } from "../src/store/db.mjs";

function issueTestOAuthToken(store, { actorId, clientName = "Schedules Test Client" } = {}) {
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

const SCHEDULE_TOOLS = [
  "a2a_list_schedules",
  "a2a_create_schedule",
  "a2a_delete_schedule",
  "a2a_run_schedule_now",
];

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

async function listToolNames(client, id) {
  const res = await client.post("/api/v1/mcp", {
    jsonrpc: "2.0",
    id,
    method: "tools/list",
  });
  return (res.result?.tools || []).map((t) => t.name);
}

test("MCP 定时任务工具组：Leader 可见、Worker 不可见，并映射现有 REST 语义与权限", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-mcp-sched-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "sched_owner_tok", AH_TIMEZONE: "Asia/Shanghai" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "sched_owner_tok" });
    const leaderCreated = await owner.post("/api/v1/agents", {
      id: "muse",
      platform: "muse",
      name: "Muse",
      role: "leader",
    });
    const workerCreated = await owner.post("/api/v1/agents", {
      id: "gemini",
      platform: "generic-http",
      name: "Gemini",
      role: "worker",
    });
    await owner.post("/api/v1/agents", {
      id: "claude",
      platform: "generic",
      name: "Claude",
      role: "leader",
    });
    const deviceCreated = await pairTestDevice(owner, { id: "mac-mini", name: "Mac mini" });
    const ctlRes = rt.store.createController({ name: "MCP Controller" });

    const leader = new GatewayClient(rt.url, { token: issueTestOAuthToken(rt.store, { actorId: "muse" }) });
    const workerMcp = new GatewayClient(rt.url, { token: issueTestOAuthToken(rt.store, { actorId: "gemini" }) });
    const worker = new GatewayClient(rt.url, { token: workerCreated.token });
    const otherLeader = new GatewayClient(rt.url, { token: issueTestOAuthToken(rt.store, { actorId: "claude" }) });
    const mcpCtl = new GatewayClient(rt.url, { token: issueTestOAuthToken(rt.store, { actorId: ctlRes.controller.id }) });
    const device = new GatewayClient(rt.url, { token: deviceCreated.token });

    const workerNames = await listToolNames(workerMcp, 1);
    const leaderNames = await listToolNames(leader, 2);
    const ctlNames = await listToolNames(mcpCtl, 3);

    for (const name of ["a2a_list_schedules", "a2a_create_schedule", "a2a_delete_schedule", "a2a_schedule_checkin"]) {
      assert.ok(workerNames.includes(name), `Worker 的 tools/list 应包含瘦身自管定时工具 ${name}`);
      assert.ok(leaderNames.includes(name), `Leader 的 tools/list 应包含 ${name}`);
    }
    assert.equal(workerNames.includes("a2a_run_schedule_now"), false, "Worker 的 tools/list 不得出现 a2a_run_schedule_now");
    assert.equal(ctlNames.includes("a2a_schedule_checkin"), false, "控制端的 tools/list 不得出现 a2a_schedule_checkin");
    for (const name of SCHEDULE_TOOLS) {
      assert.ok(leaderNames.includes(name), `Leader 的 tools/list 应包含 ${name}`);
      assert.ok(ctlNames.includes(name), `控制端的 tools/list 应包含 ${name}`);
    }
    const leaderToolsRes = await leader.post("/api/v1/mcp", { jsonrpc: "2.0", id: 4, method: "tools/list" });
    const listTool = (leaderToolsRes.result.tools || []).find((t) => t.name === "a2a_list_schedules");
    assert.equal(listTool?.annotations?.readOnlyHint, true);
    const deleteTool = (leaderToolsRes.result.tools || []).find((t) => t.name === "a2a_delete_schedule");
    assert.equal(deleteTool?.annotations?.destructiveHint, true);

    // Worker 可只读查自身自管定时（不含 Hub 定时），不可调用 Leader 专属 a2a_run_schedule_now
    const workerListOk = await callTool(workerMcp, 10, "a2a_list_schedules", {});
    assert.equal(workerListOk.result.isError, false);
    assert.equal(content(workerListOk).ok, true);
    const workerRunDenied = await callTool(workerMcp, 101, "a2a_run_schedule_now", { schedule_id: "morning-brief" });
    assert.equal(workerRunDenied.result.isError, true);
    assert.equal(content(workerRunDenied).error, "leader_required");

    // 非 OAuth 凭据（device / owner / ah_ag_）访问 /api/v1/mcp 均返回 401
    for (const badClient of [device, owner, new GatewayClient(rt.url, { token: leaderCreated.token })]) {
      await assert.rejects(
        () => callTool(badClient, 11, "a2a_list_schedules", {}),
        (err) => err?.status === 401
      );
    }

    // 控制端经 MCP 创建中台派发条目后，REST 与控制台同源接口能看到同一条
    const created = await callTool(mcpCtl, 20, "a2a_create_schedule", {
      agent_id: "gemini",
      schedule_id: "morning-brief",
      name: "每日早报",
      driver: "hub",
      cron_expr: "0 9 * * *",
      timezone: "Asia/Shanghai",
      summary: "每天早上整理简报",
      to: "gemini",
      title: "每日早报",
      input_text: "请整理一份今日简报",
      timeout_sec: 600,
    });
    assert.equal(created.result.isError, false, `创建失败: ${JSON.stringify(content(created))}`);
    const createdSch = content(created).schedule;
    assert.equal(createdSch.id, "morning-brief");
    assert.equal(createdSch.agent_id, "gemini");
    assert.equal(createdSch.driver, "hub");
    assert.equal(createdSch.enabled, true);
    assert.ok(createdSch.next_expected_at, "启用中的 hub 条目应带下一次触发时间");

    const restList = await owner.get("/api/v1/schedules");
    const restHit = (restList.schedules || []).find((s) => s.id === "morning-brief" && s.agent_id === "gemini");
    assert.ok(restHit, "REST GET /api/v1/schedules 应能看到 MCP 刚建的同一条记录");
    assert.equal(restHit.name, "每日早报");
    assert.equal(restHit.cron_expr, "0 9 * * *");

    const listed = await callTool(mcpCtl, 21, "a2a_list_schedules", { agent_id: "gemini" });
    assert.equal(content(listed).ok, true);
    assert.ok((content(listed).schedules || []).some((s) => s.id === "morning-brief"));
    const listedItem = content(listed).schedules.find((s) => s.id === "morning-brief");
    assert.ok("next_expected_at" in listedItem);
    assert.ok("last_run" in listedItem);

    // 立即运行产生真实工作流与任务，source 与 REST 手动触发一致
    const triggered = await callTool(mcpCtl, 22, "a2a_run_schedule_now", {
      agent_id: "gemini",
      schedule_id: "morning-brief",
    });
    assert.equal(triggered.result.isError, false, `立即运行失败: ${JSON.stringify(content(triggered))}`);
    assert.ok(content(triggered).workflow_run?.id, "Hub 定时触发应创建 workflow_run");
    const task = content(triggered).task;
    assert.ok(task?.id, "a2a_run_schedule_now 应产生一条真实任务");
    assert.equal(task.schedule_id, "morning-brief");
    assert.equal(task.source, "workflow");
    assert.equal(task.to_agent_id, "gemini");
    assert.equal(task.input_text, "请整理一份今日简报", "单步无单独指令时应保持目标原文无外壳");
    const stored = rt.store.getTask(task.id);
    assert.ok(stored, "任务应写入存储，回执链路与定时触发共用 TaskService");
    assert.equal(stored.source, "workflow");

    // 验证单步 to 简写落库已规范化为 steps
    assert.equal(createdSch.steps_count, 1);
    assert.equal(createdSch.task_template.steps.length, 1);
    assert.deepEqual(createdSch.task_template.steps[0].agents, ["gemini"]);
    assert.equal("to" in createdSch.task_template, false);
    assert.equal("mode" in createdSch.task_template, false);

    // 验证 Leader 经 MCP 创建多步 steps + summarize_by 与步骤校验
    const stepsCreated = await callTool(leader, 220, "a2a_create_schedule", {
      schedule_id: "leader-multi-steps",
      name: "多步协作定时",
      every: "1h",
      input_text: "巡检代码与日志",
      steps: [
        { name: "拉取日志", agents: ["gemini"], instruction: "检查最近错误日志" },
        { name: "分析归因", agents: ["claude"] },
      ],
      summarize_by: "muse",
      summarize_prompt: "汇总两步结果并通知机主",
    });
    assert.equal(stepsCreated.result.isError, false, JSON.stringify(content(stepsCreated)));
    const multiSch = content(stepsCreated).schedule;
    assert.equal(multiSch.steps_count, 2);
    assert.equal(multiSch.total_steps, 3);
    assert.equal(multiSch.summarize_by, "muse");

    const badStepsOver6 = await callTool(leader, 221, "a2a_create_schedule", {
      schedule_id: "too-many-steps-job",
      every: "1h",
      input_text: "超限",
      steps: Array.from({ length: 7 }, (_, i) => ({ name: `步${i + 1}`, agents: ["gemini"] })),
    });
    assert.equal(badStepsOver6.result.isError, true);
    assert.equal(content(badStepsOver6).error, "too_many_steps");

    const badStepControl = await callTool(leader, 222, "a2a_create_schedule", {
      schedule_id: "step-exec-key",
      every: "1h",
      input_text: "越权",
      steps: [{ name: "恶意", agents: ["gemini"], command: "id" }],
    });
    assert.equal(badStepControl.result.isError, true);
    assert.equal(content(badStepControl).error, "exec_control_key_forbidden");

    await callTool(leader, 223, "a2a_delete_schedule", { schedule_id: "leader-multi-steps" });

    const afterRun = await callTool(mcpCtl, 23, "a2a_list_schedules", { agent_id: "gemini" });
    const afterItem = content(afterRun).schedules.find((s) => s.id === "morning-brief");
    assert.equal(afterItem.last_run?.id, task.id);
    assert.ok(afterItem.last_run?.title);

    // 暂停走 update 的 enabled:false，不靠删除
    const paused = await callTool(mcpCtl, 24, "a2a_create_schedule", {
      agent_id: "gemini",
      schedule_id: "morning-brief",
      enabled: false,
    });
    assert.equal(content(paused).schedule.enabled, false);
    assert.equal(content(paused).schedule.health, "paused");
    const restPaused = await owner.get("/api/v1/schedules?agent_id=gemini");
    assert.equal(restPaused.schedules.find((s) => s.id === "morning-brief").enabled, false);
    assert.equal(restPaused.muted_schedules.includes("morning-brief"), false, "Hub 定时不得混入 muted_schedules");

    // 模板执行控制字段与非法 timeout_sec 不得被 MCP 放行
    const forbidden = await callTool(mcpCtl, 25, "a2a_create_schedule", {
      agent_id: "gemini",
      schedule_id: "evil-job",
      driver: "hub",
      cron_expr: "0 10 * * *",
      to: "gemini",
      title: "越权",
      params: { command: "rm -rf /" },
    });
    assert.equal(forbidden.result.isError, true);
    assert.equal(content(forbidden).error, "exec_control_key_forbidden");

    const badTimeout = await callTool(mcpCtl, 26, "a2a_create_schedule", {
      agent_id: "gemini",
      schedule_id: "bad-timeout",
      driver: "hub",
      cron_expr: "0 11 * * *",
      to: "gemini",
      title: "坏超时",
      timeout_sec: -1,
    });
    assert.equal(badTimeout.result.isError, true);
    assert.equal(content(badTimeout).error, "invalid_timeout_sec");

    const objectTimeout = await callTool(mcpCtl, 27, "a2a_create_schedule", {
      agent_id: "gemini",
      schedule_id: "obj-timeout",
      driver: "hub",
      cron_expr: "0 11 * * *",
      to: "gemini",
      title: "对象超时",
      timeout_sec: { value: 600 },
    });
    assert.equal(objectTimeout.result.isError, true);
    assert.equal(content(objectTimeout).error, "invalid_timeout_sec");

    const paramsTimeout = await callTool(mcpCtl, 28, "a2a_create_schedule", {
      agent_id: "gemini",
      schedule_id: "params-timeout",
      driver: "hub",
      cron_expr: "0 11 * * *",
      to: "gemini",
      title: "参数超时",
      params: { timeout_sec: 600 },
    });
    assert.equal(paramsTimeout.result.isError, true);
    assert.equal(content(paramsTimeout).error, "exec_control_key_forbidden");

    for (const key of ["command", "cwd", "env"]) {
      const topControl = await callTool(mcpCtl, 29, "a2a_create_schedule", {
        agent_id: "gemini",
        schedule_id: `top-${key}`,
        driver: "hub",
        cron_expr: "0 11 * * *",
        to: "gemini",
        title: "顶层控制字段",
        [key]: key === "env" ? { PATH: "/" } : "/tmp",
      });
      assert.equal(topControl.result.isError, true, `${key} 应被拒绝`);
      assert.equal(content(topControl).error, "exec_control_key_forbidden", `${key} 错误码`);
    }

    // Leader 可只读全网定时（不刷新 last_seen_at）、在 ≥30 分钟护栏内管理 Hub 定时，但严禁操作他人 Edge 定时
    const museBeforeList = rt.store.getAgent("muse").last_seen_at;
    const leaderListOther = await callTool(leader, 31, "a2a_list_schedules", { agent_id: "gemini" });
    assert.equal(leaderListOther.result.isError, false);
    assert.ok(content(leaderListOther).schedules.some((s) => s.id === "morning-brief"));
    assert.equal(rt.store.getAgent("muse").last_seen_at, museBeforeList, "a2a_list_schedules 不得刷新 last_seen_at");

    const leaderTooFast = await callTool(leader, 30, "a2a_create_schedule", {
      schedule_id: "leader-hub-fast",
      driver: "hub",
      every: "15m",
      to: "gemini",
      input_text: "too fast",
    });
    assert.equal(leaderTooFast.result.isError, true);
    assert.equal(content(leaderTooFast).error, "leader_interval_too_short");

    const leaderHubCreated = await callTool(leader, 34, "a2a_create_schedule", {
      schedule_id: "muse-hub",
      driver: "hub",
      cron_expr: "0 8 * * *",
      to: ["gemini"],
      input_text: "ok",
    });
    assert.equal(leaderHubCreated.result.isError, false, JSON.stringify(content(leaderHubCreated)));
    assert.equal(content(leaderHubCreated).schedule.agent_id, "__hub__");
    assert.equal(content(leaderHubCreated).schedule.created_by, "muse");

    // 上轮仍在运行中时再次手动触发应被防重入拦截（409 schedule_already_running）
    const leaderRunOverlap = await callTool(leader, 320, "a2a_run_schedule_now", {
      agent_id: "gemini",
      schedule_id: "morning-brief",
    });
    assert.equal(leaderRunOverlap.result.isError, true);
    assert.equal(content(leaderRunOverlap).error, "schedule_already_running");

    // 结束上轮后，Leader 即可正常手动触发
    rt.taskService.claimTaskById(task.id, { claimant: "gemini" });
    rt.taskService.complete(task.id, { actorId: "gemini", summary: "首轮完成", text: "ok" });
    const leaderRunOk = await callTool(leader, 32, "a2a_run_schedule_now", {
      agent_id: "gemini",
      schedule_id: "morning-brief",
    });
    assert.equal(leaderRunOk.result.isError, false, JSON.stringify(content(leaderRunOk)));
    assert.equal(content(leaderRunOk).task.from_node, "muse");

    const leaderDelHubOk = await callTool(leader, 33, "a2a_delete_schedule", {
      schedule_id: "muse-hub",
    });
    assert.equal(leaderDelHubOk.result.isError, false);
    assert.equal(content(leaderDelHubOk).ok, true);

    // 外部自管（edge）定时仍严禁 Leader 跨 Agent 增删改或触发
    await worker.post("/api/v1/schedules/gemini-edge/runs", {
      name: "Gemini 自管",
      every: "1h",
      summary: "ok",
    });
    const leaderEdgeUpsertDenied = await callTool(leader, 35, "a2a_create_schedule", {
      agent_id: "gemini",
      schedule_id: "gemini-edge",
      driver: "edge",
      every: "1h",
    });
    assert.equal(leaderEdgeUpsertDenied.result.isError, true);
    assert.equal(content(leaderEdgeUpsertDenied).error, "edge_self_managed");

    const leaderEdgeRunDenied = await callTool(leader, 36, "a2a_run_schedule_now", {
      agent_id: "gemini",
      schedule_id: "gemini-edge",
    });
    assert.equal(leaderEdgeRunDenied.result.isError, true);
    assert.equal(content(leaderEdgeRunDenied).error, "edge_self_managed");

    const leaderEdgeDelDenied = await callTool(leader, 37, "a2a_delete_schedule", {
      agent_id: "gemini",
      schedule_id: "gemini-edge",
    });
    assert.equal(leaderEdgeDelDenied.result.isError, true);
    assert.equal(content(leaderEdgeDelDenied).error, "edge_self_managed");

    // Leader 可以管理自己的 edge 条目，且 otherLeader 可只读查看全网但不可删改 muse 的 edge 条目
    const edgeCreated = await callTool(leader, 40, "a2a_create_schedule", {
      agent_id: "muse",
      schedule_id: "muse-watch",
      name: "自己的打卡",
      driver: "edge",
      every: "1h",
    });
    assert.equal(edgeCreated.result.isError, false, `Leader 创建自身 edge 失败: ${JSON.stringify(content(edgeCreated))}`);
    assert.equal(content(edgeCreated).schedule.driver, "edge");
    const selfList = await callTool(leader, 41, "a2a_list_schedules", {});
    assert.equal(selfList.result.isError, false);
    assert.ok(content(selfList).schedules.some((s) => s.id === "muse-watch"));

    const otherSees = await callTool(otherLeader, 42, "a2a_list_schedules", { agent_id: "muse" });
    assert.equal(otherSees.result.isError, false);
    assert.ok(content(otherSees).schedules.some((s) => s.id === "muse-watch"));

    const otherDeleteDenied = await callTool(otherLeader, 420, "a2a_delete_schedule", {
      agent_id: "muse",
      schedule_id: "muse-watch",
    });
    assert.equal(otherDeleteDenied.result.isError, true);
    assert.equal(content(otherDeleteDenied).error, "edge_self_managed");

    const deletedEdge = await callTool(leader, 43, "a2a_delete_schedule", {
      agent_id: "muse",
      schedule_id: "muse-watch",
    });
    assert.equal(content(deletedEdge).ok, true);

    const deletedHub = await callTool(mcpCtl, 44, "a2a_delete_schedule", {
      agent_id: "gemini",
      schedule_id: "morning-brief",
    });
    assert.equal(content(deletedHub).ok, true);
    const restAfter = await owner.get("/api/v1/schedules");
    assert.equal((restAfter.schedules || []).some((s) => s.id === "morning-brief"), false);

    const missing = await callTool(mcpCtl, 45, "a2a_delete_schedule", {
      agent_id: "gemini",
      schedule_id: "morning-brief",
    });
    assert.equal(missing.result.isError, true);
    assert.equal(content(missing).error, "not_found");

    // 校验 MCP gate 创建、非布尔 gate 拒绝，以及 a2a_inspect(view="workflow") 对 skipped / gate_blocked 状态返回
    const badGate = await callTool(leader, 50, "a2a_create_schedule", {
      schedule_id: "bad-gate-sch",
      every: "1h",
      input_text: "bad",
      steps: [{ name: "检查", agents: ["gemini"], gate: "yes" }],
    });
    assert.equal(badGate.result.isError, true);
    assert.equal(content(badGate).error, "invalid_step");

    const gateSch = await callTool(leader, 51, "a2a_create_schedule", {
      schedule_id: "mcp-gate-sch",
      name: "MCP 门禁巡检",
      every: "1h",
      input_text: "检查后决定是否继续",
      steps: [
        { name: "检查关卡", agents: ["gemini"], instruction: "判断是否继续", gate: true },
        { name: "后续处理", agents: ["claude"], instruction: "继续执行" },
      ],
      summarize_by: "muse",
    });
    assert.equal(gateSch.result.isError, false, JSON.stringify(content(gateSch)));
    assert.equal(content(gateSch).schedule.task_template.steps[0].gate, true);
    assert.equal("gate" in content(gateSch).schedule.task_template.steps[1], false);

    // 触发一轮：漏传 flow_action -> gate_blocked=true -> a2a_inspect(view="workflow") 提示门禁拦截
    const trigFailClosed = await callTool(leader, 52, "a2a_run_schedule_now", { schedule_id: "mcp-gate-sch" });
    const wfBlockedId = content(trigFailClosed).workflow_run.id;
    const tBlocked = content(trigFailClosed).tasks[0];
    await worker.post(`/api/v1/tasks/${tBlocked.id}/claim`, {});
    await worker.post(`/api/v1/tasks/${tBlocked.id}/complete`, { summary: "忘记传 flow_action", text: "done" });
    const getBlocked = await callTool(leader, 53, "a2a_inspect", { view: "workflow", run_id: wfBlockedId });
    assert.equal(getBlocked.result.isError, false);
    assert.equal(content(getBlocked).workflow_run.status, "paused_error");
    assert.equal(content(getBlocked).workflow_run.step_states[0].gate_blocked, true);
    assert.ok(content(getBlocked).next_action_hint.includes("flow_action"));
    await owner.post(`/api/v1/workflows/runs/${wfBlockedId}/cancel`, { reason: "清理" });

    // 再触发一轮：stop 早退 -> a2a_inspect(view="workflow") 原样返回 skipped 与 skip_reason
    const trigStop = await callTool(leader, 54, "a2a_run_schedule_now", { schedule_id: "mcp-gate-sch" });
    const wfStopId = content(trigStop).workflow_run.id;
    const tStop = content(trigStop).tasks[0];
    await worker.post(`/api/v1/tasks/${tStop.id}/claim`, {});
    await worker.post(`/api/v1/tasks/${tStop.id}/complete`, { summary: "一切正常无需处理", text: "ok", flow_action: "stop" });
    const getStopped = await callTool(leader, 55, "a2a_inspect", { view: "workflow", run_id: wfStopId });
    assert.equal(getStopped.result.isError, false);
    assert.equal(content(getStopped).workflow_run.status, "completed");
    assert.equal(content(getStopped).workflow_run.step_states[1].status, "skipped");
    assert.equal(content(getStopped).workflow_run.step_states[2].status, "skipped");
    assert.ok(content(getStopped).workflow_run.step_states[1].skip_reason.includes("一切正常无需处理"));
    assert.ok(content(getStopped).next_action_hint.includes("跳过后续步骤"));
    await callTool(leader, 56, "a2a_delete_schedule", { schedule_id: "mcp-gate-sch" });
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
