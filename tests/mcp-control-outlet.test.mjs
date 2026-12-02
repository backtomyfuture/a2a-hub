import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import {
  ControllerPresence,
  HTTP_CONTROLLER_LEASE_MS,
  MAX_SESSIONS_PER_CONTROLLER,
} from "../src/core/controller-presence.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { buildHubBrief, HubHealthMonitor } from "../src/core/hub-health.mjs";
import { runMcpStdioCommand } from "../src/core/mcp-server.mjs";
import { agentsInOnlineCount } from "../src/web/utils.js";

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

async function withHub(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-ctl-outlet-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "ctl_owner_tok", AH_TIMEZONE: "Asia/Shanghai" },
    withDeviceDaemon: false,
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "ctl_owner_tok" });
    const workerCreated = await owner.post("/api/v1/agents", {
      id: "worker-1",
      platform: "generic",
      name: "Worker One",
      role: "worker",
    });
    await fn({ rt, owner, workerToken: workerCreated.token, dir });
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("控制出口阶段 A：签发后派单、水位隔离、撤销、在场租约与权限红线", async () => {
  await withHub(async ({ rt, owner }) => {
    const createdA = await owner.post("/api/v1/admin/controllers", { name: "书房的 Claude Code" });
    assert.equal(createdA.ok, true);
    assert.match(createdA.token, /^ah_ctl_/);
    assert.equal(createdA.controller.name, "书房的 Claude Code");
    assert.ok(createdA.mcp_onboarding.cli_commands.claude.includes(createdA.token));
    assert.ok(createdA.mcp_onboarding.cli_commands.ah_mcp.includes("--token"));
    assert.doesNotMatch(createdA.mcp_onboarding.http_json, /\?token=/);

    const createdB = await owner.post("/api/v1/admin/controllers", { name: "办公室 Cursor" });
    assert.equal(createdB.ok, true);
    assert.notEqual(createdB.controller.id, "owner");
    assert.match(createdB.token, /^ah_ctl_/);

    await assert.rejects(
      () => owner.post("/api/v1/admin/controllers", { name: "恶意自选", id: "owner" }),
      (err) => err.status === 400 && err.code === "invalid_id"
    );
    await assert.rejects(
      () => owner.post("/api/v1/admin/controllers", { name: "冲突自选", id: "worker-1" }),
      (err) => err.status === 400 && err.code === "invalid_id"
    );
    await assert.rejects(
      () => owner.post("/api/v1/admin/controllers", { name: "非法自选", id: "../x" }),
      (err) => err.status === 400 && err.code === "invalid_id"
    );
    assert.throws(() => rt.store.createController({ name: "直接指定机主", id: "owner" }));
    assert.throws(() => rt.store.createController({ name: "直接指定助手", id: "worker-1" }));

    const ctlA = new GatewayClient(rt.url, { token: createdA.token });
    const ctlB = new GatewayClient(rt.url, { token: createdB.token });

    const namesA = await listToolNames(ctlA, 1);
    assert.equal(namesA.includes("a2a_register"), false);
    assert.ok(namesA.includes("a2a_dispatch_task"));
    assert.ok(namesA.includes("a2a_check_updates"));
    assert.equal(namesA.includes("a2a_poll_inbox"), false);

    const dispatchedA = content(await callTool(ctlA, 2, "a2a_dispatch_task", {
      to: "worker-1",
      title: "由书房派出",
      input_text: "请处理 A",
    }));
    assert.equal(dispatchedA.ok, true);
    assert.equal(dispatchedA.from_node, createdA.controller.id);
    assert.equal(dispatchedA.from_node_name, "书房的 Claude Code");
    assert.equal(dispatchedA.tasks[0].from_node, createdA.controller.id);

    const dispatchedB = content(await callTool(ctlB, 3, "a2a_dispatch_task", {
      to: "worker-1",
      title: "由办公室派出",
      input_text: "请处理 B",
    }));
    assert.equal(dispatchedB.from_node, createdB.controller.id);
    assert.equal(dispatchedB.from_node_name, "办公室 Cursor");

    const listed = await owner.get("/api/v1/admin/controllers");
    assert.equal(listed.sessions.length >= 1, true);
    assert.ok(listed.sessions.some((s) => s.controller_id === createdA.controller.id));
    assert.ok(listed.mcp_url.endsWith("/api/v1/mcp"));

    // 推进 A 的水位不应碰到 B 的回执（两边都还没有非 submitted 更新，watermark 仍按 actor 隔离）
    const updA1 = content(await callTool(ctlA, 4, "a2a_check_updates", { advance: true }));
    const updB1 = content(await callTool(ctlB, 5, "a2a_check_updates", { advance: true }));
    assert.equal(updA1.actor_id, createdA.controller.id);
    assert.equal(updB1.actor_id, createdB.controller.id);
    const wmA = updA1.watermark;
    const wmB = updB1.watermark;

    const taskA = dispatchedA.tasks[0].id;
    await owner.post(`/api/v1/tasks/${taskA}/claim`, {});
    await owner.post(`/api/v1/tasks/${taskA}/complete`, { summary: "A 完成", text: "done A" });

    const updA2 = content(await callTool(ctlA, 6, "a2a_check_updates", { advance: true }));
    const updB2 = content(await callTool(ctlB, 7, "a2a_check_updates", { advance: true }));
    assert.ok(updA2.updates.some((u) => u.id === taskA || u.task_id === taskA));
    assert.equal(updB2.updates.some((u) => u.id === taskA || u.task_id === taskA), false);
    assert.ok(updA2.watermark > wmA);
    assert.equal(updB2.watermark, wmB);

    // 撤销 A 后立即 401；B 不受影响
    const revoked = await owner.post(`/api/v1/admin/controllers/${encodeURIComponent(createdA.controller.id)}/revoke`, {});
    assert.equal(revoked.controller.revoked, true);
    await assert.rejects(
      () => callTool(ctlA, 8, "a2a_hub_status", {}),
      (err) => err.status === 401
    );
    const stillB = content(await callTool(ctlB, 9, "a2a_hub_status", {}));
    assert.equal(stillB.ok, true);

    const afterRevoke = await owner.get("/api/v1/admin/controllers");
    assert.equal(afterRevoke.sessions.some((s) => s.controller_id === createdA.controller.id), false);

    // 控制端与 Leader 同权：可在 ≥30 分钟护栏内管理 Hub 定时（审计记 controller:<id>），不能改他人 Edge、不能当机主改设置
    const hubTooFast = content(await callTool(ctlB, 10, "a2a_create_schedule", {
      schedule_id: "morning-fast",
      name: "过频派发",
      driver: "hub",
      every: "10m",
      to: ["worker-1"],
      input_text: "fast",
    }));
    assert.equal(hubTooFast.ok, false);
    assert.equal(hubTooFast.error, "leader_interval_too_short");

    const hubSched = content(await callTool(ctlB, 100, "a2a_create_schedule", {
      schedule_id: "morning",
      name: "中台派发",
      driver: "hub",
      cron_expr: "0 9 * * *",
      to: ["worker-1"],
      input_text: "写早报",
    }));
    assert.equal(hubSched.ok, true, JSON.stringify(hubSched));
    assert.equal(hubSched.schedule.created_by, `controller:${createdB.controller.id}`);

    const trigger = content(await callTool(ctlB, 11, "a2a_run_schedule_now", {
      schedule_id: "morning",
    }));
    assert.equal(trigger.ok, true, JSON.stringify(trigger));
    assert.equal(trigger.task.from_node, createdB.controller.id);

    const delHub = content(await callTool(ctlB, 110, "a2a_delete_schedule", {
      schedule_id: "morning",
    }));
    assert.equal(delHub.ok, true);

    const selfEdge = content(await callTool(ctlB, 20, "a2a_create_schedule", {
      agent_id: createdB.controller.id,
      schedule_id: "evening-check",
      name: "晚间检查",
      driver: "edge",
      every: "30m",
    }));
    assert.equal(selfEdge.ok, true, JSON.stringify(selfEdge));
    assert.equal(selfEdge.schedule.driver, "edge");

    const listedSelf = content(await callTool(ctlB, 21, "a2a_list_schedules", {}));
    assert.equal(listedSelf.ok, true);
    assert.ok((listedSelf.schedules || []).some((s) => s.id === "evening-check"));

    const otherEdge = content(await callTool(ctlB, 22, "a2a_create_schedule", {
      agent_id: "worker-1",
      schedule_id: "worker-edge",
      name: "他人条目",
      driver: "edge",
      every: "15m",
    }));
    assert.equal(otherEdge.ok, false);
    assert.equal(otherEdge.error, "forbidden");

    const deletedEdge = content(await callTool(ctlB, 23, "a2a_delete_schedule", {
      agent_id: createdB.controller.id,
      schedule_id: "evening-check",
    }));
    assert.equal(deletedEdge.ok, true);

    await owner.post("/api/v1/agents", { id: "tmp-sched", name: "临时", role: "worker" });
    rt.schedules.upsertForAgent("tmp-sched", "tmp", { name: "临", driver: "edge", every: "1h" });
    assert.ok(rt.store.getSchedule("tmp-sched", "tmp"));
    assert.equal(rt.store.deleteAgent("tmp-sched"), true);
    assert.equal(rt.store.getSchedule("tmp-sched", "tmp"), null);

    await assert.rejects(
      () => ctlB.post("/api/v1/admin/settings", { notify_on: "all" }),
      (err) => err.status === 403
    );

    // 既有 ah_ag_ Leader 与机主 Token 过渡期仍能连 MCP
    const leaderCreated = await owner.post("/api/v1/agents", {
      id: "muse",
      platform: "muse",
      name: "Muse",
      role: "leader",
    });
    const leader = new GatewayClient(rt.url, { token: leaderCreated.token });
    const leaderNames = await listToolNames(leader, 12);
    assert.ok(leaderNames.includes("a2a_dispatch_task"));
    assert.ok(leaderNames.includes("a2a_register"));
    const ownerNames = await listToolNames(owner, 13);
    assert.ok(ownerNames.includes("a2a_dispatch_task"));
    assert.ok(ownerNames.includes("a2a_register"));
    const ownerDispatch = content(await callTool(owner, 14, "a2a_dispatch_task", {
      to: "worker-1",
      title: "机主派出",
      input_text: "仍可用",
    }));
    assert.equal(ownerDispatch.ok, true);
  });
});

test("控制出口阶段 A：HTTP 3 分钟在场租约、DELETE 立即离场，且不计入助手在线", async () => {
  await withHub(async ({ rt, owner }) => {
    const created = await owner.post("/api/v1/admin/controllers", { name: "租约测试" });
    const ctl = new GatewayClient(rt.url, { token: created.token });
    await callTool(ctl, 1, "a2a_hub_status", {});

    const listed = await owner.get("/api/v1/admin/controllers");
    const sess = listed.sessions.find((s) => s.controller_id === created.controller.id);
    assert.ok(sess, "HTTP 请求后应出现在当前控制端");
    assert.equal(sess.transport, "http");
    assert.equal(sess.status, "刚刚在用");

    const presence = rt.controllerPresence;
    const started = sess.last_active_at;
    presence.setNow(() => started + HTTP_CONTROLLER_LEASE_MS + 1);
    const expired = await owner.get("/api/v1/admin/controllers");
    assert.equal(expired.sessions.some((s) => s.controller_id === created.controller.id), false);
    presence.setNow(() => Date.now());

    await callTool(ctl, 2, "a2a_hub_status", {});
    const back = await owner.get("/api/v1/admin/controllers");
    assert.ok(back.sessions.some((s) => s.controller_id === created.controller.id));

    await ctl.del("/api/v1/mcp");
    const afterDelete = await owner.get("/api/v1/admin/controllers");
    assert.equal(afterDelete.sessions.some((s) => s.controller_id === created.controller.id), false);

    // 控制端不出现在助手名单与首页在线分母
    const publicAgents = (await owner.get("/api/v1/agents")).agents;
    assert.equal(publicAgents.some((a) => a.id === created.controller.id), false);

    await owner.post("/api/v1/agents", {
      id: "muse",
      platform: "muse",
      name: "Muse",
      role: "leader",
    });
    const listedAgents = (await owner.get("/api/v1/agents")).agents;
    const worker = listedAgents.find((a) => a.id === "worker-1");
    const museAgent = listedAgents.find((a) => a.id === "muse");
    assert.ok(worker && museAgent);
    const countable = agentsInOnlineCount([museAgent, { ...worker, enabled: true }]);
    assert.ok(countable.some((a) => a.id === "muse"));
    assert.ok(countable.some((a) => a.id === worker.id));

    const brief = buildHubBrief({ store: rt.store, broker: rt.broker, now: Date.now() });
    assert.equal(brief.counts.agents_total, listedAgents.length);
    assert.ok(listedAgents.some((a) => a.id === "muse"));

    rt.store.touchAgentSeen("muse", Date.now() - 2 * 60 * 60_000, 0);
    const mon = new HubHealthMonitor({
      store: rt.store,
      broker: rt.broker,
      envResolver: () => ({ AH_ORPHAN_TASK_MIN: "0", AH_OFFLINE_ALERT_MIN: "15" }),
    });
    const evs = mon.tick(Date.now());
    assert.equal(evs.some((e) => e.type === "agent.offline" && e.agentId === "muse"), true);
  });
});

test("控制端 REST 锁定 from_node，scope=mine / 协作流越权与认领均守住", async () => {
  await withHub(async ({ rt, owner }) => {
    await owner.post("/api/v1/agents", { id: "muse", name: "Muse", role: "leader" });
    const created = await owner.post("/api/v1/admin/controllers", { name: "REST 控制端" });
    const ctl = new GatewayClient(rt.url, { token: created.token });
    const ctlId = created.controller.id;

    await assert.rejects(
      () => ctl.post("/api/v1/tasks", { to: "worker-1", title: "冒充", input_text: "x", from_node: "muse" }),
      (err) => err.status === 403 && err.code === "impersonation_forbidden"
    );
    const dispatched = await ctl.post("/api/v1/tasks", { to: "worker-1", title: "自己的单", input_text: "请处理" });
    assert.equal(dispatched.ok, true);
    assert.equal(dispatched.tasks[0].from_node, ctlId);

    const ownerTask = await owner.post("/api/v1/tasks", { to: "worker-1", title: "机主的单", input_text: "机主" });
    const ownerTaskId = ownerTask.tasks[0].id;
    const mine = await ctl.get("/api/v1/tasks?scope=mine");
    const mineIds = (mine.tasks || []).map((t) => t.id);
    assert.ok(mineIds.includes(dispatched.tasks[0].id));
    assert.equal(mineIds.includes(ownerTaskId), false, "scope=mine 不应看到他人任务");

    await assert.rejects(
      () => ctl.post("/api/v1/tasks/claim", {}),
      (err) => err.status === 403 && err.code === "forbidden"
    );

    const ownerWf = await owner.post("/api/v1/workflows/runs", {
      title: "机主协作",
      goal_text: "他人流程",
      steps: [{ name: "一步", agents: ["worker-1"] }],
    });
    const ownerRunId = ownerWf.workflow_run?.id || ownerWf.run?.id;
    assert.ok(ownerRunId);
    const listedWf = await ctl.get("/api/v1/workflows/runs");
    assert.equal((listedWf.runs || []).some((r) => r.id === ownerRunId), false);
    await assert.rejects(
      () => ctl.get(`/api/v1/workflows/runs/${ownerRunId}`),
      (err) => err.status === 403 && err.code === "forbidden"
    );

    await assert.rejects(
      () => ctl.post("/api/v1/workflows/runs", {
        title: "冒充协作",
        goal_text: "伪造",
        from_node: "muse",
        steps: [{ name: "一步", agents: ["worker-1"] }],
      }),
      (err) => err.status === 403 && err.code === "impersonation_forbidden"
    );

    const ownWf = await ctl.post("/api/v1/workflows/runs", {
      title: "自己的协作",
      goal_text: "两步推进",
      steps: [
        { name: "第一步", agents: ["worker-1"] },
        { name: "第二步", agents: ["worker-1"] },
      ],
    });
    assert.equal(ownWf.ok, true);
    const ownRun = ownWf.workflow_run || ownWf.run;
    assert.equal(ownRun.from_node, ctlId);
    const firstTask = (ownWf.tasks || []).find((t) => t.to_agent_id === "worker-1");
    assert.ok(firstTask);
    await owner.post(`/api/v1/tasks/${firstTask.id}/claim`, {});
    await owner.post(`/api/v1/tasks/${firstTask.id}/complete`, { summary: "第一步完成", text: "ok" });
    const afterStep = await ctl.get(`/api/v1/workflows/runs/${ownRun.id}`);
    assert.equal(afterStep.run.from_node, ctlId);
    assert.ok((afterStep.tasks || []).length >= 2, "第二步应继续以控制端身份推进");
    assert.ok((afterStep.tasks || []).every((t) => t.from_node === ctlId));

    const cancelled = await ctl.post(`/api/v1/workflows/runs/${ownRun.id}/cancel`, { reason: "测完了" });
    assert.equal(cancelled.ok, true);

    const hijack = content(await callTool(ctl, 30, "a2a_start_workflow", {
      goal_text: "挂他人线程",
      context_id: ownerWf.workflow_run?.context_id || ownerWf.run?.context_id || ownerTask.tasks[0].context_id,
      steps: [{ name: "一步", agents: ["worker-1"] }],
    }));
    assert.equal(hijack.ok, false);
    assert.equal(hijack.error, "forbidden");
  });
});

test("控制端可给自己的 edge 条目打卡，且不会误触助手在线", async () => {
  await withHub(async ({ rt, owner }) => {
    const created = await owner.post("/api/v1/admin/controllers", { name: "打卡控制端" });
    const ctl = new GatewayClient(rt.url, { token: created.token });
    const ctlId = created.controller.id;
    const beforeWorker = rt.store.getAgent("worker-1").last_seen_at;

    const createdEdge = content(await callTool(ctl, 1, "a2a_create_schedule", {
      agent_id: ctlId,
      schedule_id: "evening-check",
      name: "晚间检查",
      driver: "edge",
      every: "30m",
    }));
    assert.equal(createdEdge.ok, true, JSON.stringify(createdEdge));

    const shortPath = await ctl.post("/api/v1/schedules/evening-check/runs", {
      outcome: "completed",
      summary: "已检查",
    });
    assert.equal(shortPath.ok, true);
    assert.equal(shortPath.outcome, "completed");

    const longPath = await ctl.post(`/api/v1/agents/${encodeURIComponent(ctlId)}/schedules/evening-check/runs?full=1`, {
      outcome: "completed",
      summary: "再打一次",
    });
    assert.equal(longPath.ok, true);
    assert.equal(longPath.outcome, "completed");

    assert.equal(rt.store.getAgent(ctlId), null);
    assert.equal(rt.store.getAgent("worker-1").last_seen_at, beforeWorker);
    const view = rt.schedules.listWithStatus(ctlId);
    const row = view.find((s) => s.id === "evening-check");
    assert.ok(row);
    assert.equal(row.agent_name, "打卡控制端");
    assert.equal(row.agent_kind, "controller");
  });
});

test("轮换 Token 清旧会话；协议错误不续租；stdio 忽略旧 agentId 并在 SIGTERM 离场", async () => {
  await withHub(async ({ rt, owner, dir }) => {
    const created = await owner.post("/api/v1/admin/controllers", { name: "会话收口" });
    const ctl = new GatewayClient(rt.url, { token: created.token });

    await ctl.post("/api/v1/mcp", { id: 1, method: "initialize" });
    let listed = await owner.get("/api/v1/admin/controllers");
    assert.equal(listed.sessions.some((s) => s.controller_id === created.controller.id), false, "缺 jsonrpc 的协议错误不应登记在场");

    await ctl.post("/api/v1/mcp", { jsonrpc: "2.0", id: 2, method: "no-such-method" });
    listed = await owner.get("/api/v1/admin/controllers");
    assert.equal(listed.sessions.some((s) => s.controller_id === created.controller.id), false, "未知方法不应登记在场");

    await callTool(ctl, 3, "a2a_hub_status", {});
    listed = await owner.get("/api/v1/admin/controllers");
    assert.ok(listed.sessions.some((s) => s.controller_id === created.controller.id));

    const rotated = await owner.post(`/api/v1/admin/controllers/${encodeURIComponent(created.controller.id)}/rotate`, {});
    assert.equal(rotated.ok, true);
    listed = await owner.get("/api/v1/admin/controllers");
    assert.equal(listed.sessions.some((s) => s.controller_id === created.controller.id), false, "轮换后应清掉旧会话");

    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ agentId: "worker-1", hubUrl: rt.url }));
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const outLines = [];
    stdout.on("data", (chunk) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (line.trim()) outLines.push(JSON.parse(line));
      }
    });
    const signals = new EventEmitter();
    const stdioDone = runMcpStdioCommand(
      ["--hub", rt.url, "--token", rotated.token],
      {
        configDir: dir,
        stdin,
        stdout,
        env: { AH_AGENT: "worker-1", AH_AGENT_ID: "worker-1" },
        signals,
      }
    );
    stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 10, method: "initialize" }) + "\n");
    const waitUntil = Date.now() + 5_000;
    while (outLines.length === 0 && Date.now() < waitUntil) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    listed = await owner.get("/api/v1/admin/controllers");
    assert.ok(listed.sessions.some((s) => s.controller_id === created.controller.id && s.transport === "stdio"));
    assert.equal(outLines[0]?.error, undefined, JSON.stringify(outLines[0]));
    assert.equal(outLines[0]?.result?.serverInfo?.name, "a2a-hub");

    signals.emit("SIGTERM");
    const code = await stdioDone;
    assert.equal(code, 0);
    listed = await owner.get("/api/v1/admin/controllers");
    assert.equal(listed.sessions.some((s) => s.controller_id === created.controller.id), false, "SIGTERM 后应立即离场");

    await assert.rejects(
      () => runMcpStdioCommand(
        ["--hub", rt.url, "--token", rotated.token, "--agent", "worker-1"],
        { configDir: dir, stdin: new PassThrough(), stdout: new PassThrough(), env: {}, signals: new EventEmitter() }
      ),
      (err) => /不需要 --agent/.test(err.message)
    );
  });
});

test("ControllerPresence.touch 先 prune 并限制会话数量", () => {
  let now = 1_000;
  const presence = new ControllerPresence({ now: () => now });
  presence.touch({ controllerId: "c1", sessionId: "old", transport: "http" });
  now += HTTP_CONTROLLER_LEASE_MS + 1;
  presence.touch({ controllerId: "c1", sessionId: "fresh", transport: "http" });
  const afterPrune = presence.list();
  assert.equal(afterPrune.length, 1);
  assert.equal(afterPrune[0].session_id, "fresh");

  for (let i = 0; i < MAX_SESSIONS_PER_CONTROLLER + 8; i++) {
    presence.touch({ controllerId: "c1", sessionId: `s${i}`, transport: "http" });
  }
  const mine = presence.list().filter((s) => s.controller_id === "c1");
  assert.equal(mine.length, MAX_SESSIONS_PER_CONTROLLER);
});

test("删除设备会清掉所属助手的定时条目；助手/电脑 id 不可与控制端冲突；撤销控制端会发出变更", async () => {
  await withHub(async ({ rt }) => {
    const created = rt.store.createController({ name: "冲突探针", id: "ctl-conflict" });
    assert.throws(
      () => rt.store.createAgent({ id: "ctl-conflict", name: "撞车助手", role: "worker" }),
      (err) => err.statusCode === 409 && err.code === "id_conflict"
    );
    assert.throws(
      () => rt.store.upsertDevice({ id: "ctl-conflict", name: "撞车电脑" }),
      (err) => err.statusCode === 409 && err.code === "id_conflict"
    );

    rt.store.upsertDevice({ id: "pc-1", name: "测试电脑", issueToken: true });
    rt.store.createAgent({
      id: "pc-1--w1",
      kind: "device-worker",
      device_id: "pc-1",
      worker_key: "w1",
      name: "本机工人",
      issueToken: false,
    });
    rt.schedules.upsertForAgent("pc-1--w1", "job", { name: "设备条目", driver: "edge", every: "1h" });
    assert.ok(rt.store.getSchedule("pc-1--w1", "job"));
    assert.equal(rt.store.deleteDevice("pc-1"), true);
    assert.equal(rt.store.getAgent("pc-1--w1"), null);
    assert.equal(rt.store.getSchedule("pc-1--w1", "job"), null);

    const { controller } = created;
    rt.schedules.upsertForAgent(controller.id, "ctl-job", { name: "控制端条目", driver: "edge", every: "1h" });
    const seqBefore = rt.store.currentSeq();
    const events = [];
    const prevHook = rt.store.changeHook;
    rt.store.setChangeHook((ev) => {
      events.push(ev);
      if (typeof prevHook === "function") prevHook(ev);
    });
    try {
      const revoked = rt.store.revokeController(controller.id);
      assert.equal(revoked.revoked, true);
      assert.equal(rt.store.getSchedule(controller.id, "ctl-job"), null);
      assert.ok(rt.store.currentSeq() > seqBefore);
      assert.ok(events.some((ev) => ev.type === "schedule.deleted" && ev.agentId === controller.id));
    } finally {
      rt.store.setChangeHook(prevHook);
    }
  });
});
