import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { HTTP_CONTROLLER_LEASE_MS } from "../src/core/controller-presence.mjs";
import { isControlPlaneLeader } from "../src/core/control-plane.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { buildHubBrief, HubHealthMonitor } from "../src/core/hub-health.mjs";
import { agentsInOnlineCount, isControlPlaneLeader as webIsControlPlaneLeader, onlineFractionLabel } from "../src/web/utils.js";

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

    // 控制端不能改 hub 调度、不能当机主改设置
    const hubSched = content(await callTool(ctlB, 10, "a2a_create_schedule", {
      agent_id: "worker-1",
      schedule_id: "morning",
      name: "中台派发",
      driver: "hub",
      cron_expr: "0 9 * * *",
      task_template: { title: "早报", input_text: "写早报" },
    }));
    assert.equal(hubSched.ok, false);
    assert.equal(hubSched.error, "forbidden");

    const trigger = content(await callTool(ctlB, 11, "a2a_run_schedule_now", {
      agent_id: "worker-1",
      schedule_id: "morning",
    }));
    assert.equal(trigger.ok, false);
    assert.equal(trigger.error, "owner_required");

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
    assert.equal(isControlPlaneLeader(museAgent), true);
    assert.equal(webIsControlPlaneLeader(museAgent), true);
    assert.equal(isControlPlaneLeader(worker), false);
    const countable = agentsInOnlineCount([museAgent, { ...worker, enabled: true }]);
    assert.equal(countable.some((a) => a.id === "muse"), false);
    assert.ok(countable.some((a) => a.id === worker.id));
    assert.equal(onlineFractionLabel([museAgent]), "");
    assert.equal(onlineFractionLabel([museAgent, { ...worker, enabled: false }]), "已暂停");

    const brief = buildHubBrief({ store: rt.store, broker: rt.broker, now: Date.now() });
    assert.equal(brief.counts.agents_total, 1);
    assert.equal(brief.counts.agents_total === listedAgents.length, false);

    rt.store.touchAgentSeen("muse", Date.now() - 2 * 60 * 60_000, 0);
    const mon = new HubHealthMonitor({
      store: rt.store,
      broker: rt.broker,
      envResolver: () => ({ AH_ORPHAN_TASK_MIN: "0", AH_OFFLINE_ALERT_MIN: "15" }),
    });
    const evs = mon.tick(Date.now());
    assert.equal(evs.some((e) => e.type === "agent.offline" && e.agentId === "muse"), false);
  });
});
