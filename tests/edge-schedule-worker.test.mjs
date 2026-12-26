// Worker 自管 Edge 定时任务开放、隔离与安全护栏回归测试集。

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { runScheduleCommand } from "../src/client/inbox.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { getMcpToolsForRole } from "../src/core/mcp/tools.mjs";
import {
  EDGE_CHECKIN_RATE_LIMIT_PER_MIN,
  MAX_EDGE_SCHEDULES_PER_AGENT,
} from "../src/core/schedules.mjs";
import { hashToken } from "../src/store/db.mjs";
import { formatHumanSchedule } from "../src/web/cron-human.js";
import { buildEdgeQuickSnippets } from "../src/web/components/schedule-form.js";

function issueOAuthToken(store, actorId, clientName = "Edge Worker Test") {
  const client = store.createOAuthClient({
    clientName,
    redirectUris: ["http://127.0.0.1:41999/cb"],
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

function mcpCall(client, id, name, arguments_ = {}) {
  return client.post("/api/v1/mcp", {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: arguments_ },
  });
}

function sc(res) {
  return res?.result?.structuredContent || {};
}

async function waitForAlertCount(alerts, expected, { timeoutMs = 800 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (alerts.length < expected && Date.now() < deadline) {
    await new Promise((r) => setImmediate(r));
  }
  // 额外让出若干事件循环轮次确认无延迟多发
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(alerts.length, expected);
}

test("1 & 2. 角色工具矩阵、Leader wire<=38500B 与 Worker 隐藏字段/COMPAT_ALIASES/EXEC_CONTROL_KEYS 无副作用拦截", async () => {
  const leaderTools = getMcpToolsForRole("leader");
  const controllerTools = getMcpToolsForRole("controller");
  const workerTools = getMcpToolsForRole("worker");
  const unknownTools = getMcpToolsForRole("mystery");

  assert.equal(leaderTools.length, 20);
  assert.equal(controllerTools.length, 14);
  assert.equal(workerTools.length, 11);
  assert.equal(unknownTools.length, 7);
  assert.equal(getMcpToolsForRole().length, 7, "无参调用必须严格返回 7 个最小权限工具");
  assert.equal(getMcpToolsForRole(undefined).length, 7);
  assert.equal(getMcpToolsForRole(null).length, 7);
  assert.equal(getMcpToolsForRole("").length, 7);
  assert.equal(unknownTools.some((t) => t.name.includes("schedule")), false);

  const wireBytes = Buffer.byteLength(JSON.stringify({ tools: leaderTools }));
  assert.ok(wireBytes <= 37_500, `Leader tools/list 体积必须 <= 37500B，当前 ${wireBytes}B`);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-edge-matrix-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_tok" },
    withDeviceDaemon: false,
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "owner_tok" });
    await owner.post("/api/v1/agents", { id: "w1", name: "Worker 1", role: "worker" });
    const wMcp = new GatewayClient(rt.url, { token: issueOAuthToken(rt.store, "w1") });

    // EXEC_CONTROL_KEYS 在 schema 校验前优先拦截为 exec_control_key_forbidden
    const execDenied = await mcpCall(wMcp, 1, "a2a_create_schedule", {
      schedule_id: "bad-exec",
      every: "1h",
      command: "rm -rf /",
    });
    assert.equal(execDenied.result.isError, true);
    assert.equal(sc(execDenied).error, "exec_control_key_forbidden");

    const checkinExecDenied = await mcpCall(wMcp, 2, "a2a_schedule_checkin", {
      schedule_id: "bad-exec-2",
      every: "1h",
      cwd: "/etc",
    });
    assert.equal(checkinExecDenied.result.isError, true);
    assert.equal(sc(checkinExecDenied).error, "exec_control_key_forbidden");

    // Leader 专属兼容别名/隐藏字段对 Worker 一律返回 invalid_arguments 且无副作用
    for (const hiddenArg of [
      { driver: "hub" },
      { agent_id: "other" },
      { steps: [{ agents: ["w1"] }] },
      { to: ["w1"] },
      { trigger: { type: "event" } },
      { rotate_hook_token: true },
      { goal_text: "alias should be blocked" },
      { mode: "playbook" },
    ]) {
      const denied = await mcpCall(wMcp, 3, "a2a_create_schedule", {
        schedule_id: "should-not-exist",
        every: "1h",
        ...hiddenArg,
      });
      assert.equal(denied.result.isError, true, `隐藏参数 ${JSON.stringify(hiddenArg)} 应被拒绝`);
      assert.equal(sc(denied).error, "invalid_arguments");
    }

    const runDenied = await mcpCall(wMcp, 4, "a2a_run_schedule_now", { schedule_id: "should-not-exist" });
    assert.equal(runDenied.result.isError, true);
    assert.equal(sc(runDenied).error, "leader_required");

    assert.equal(rt.store.listSchedules().length, 0, "被拦截的非法调用不得留下任何副作用");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("3, 4 & 5. Worker 列表隔离不刷心跳/水位、同名 Hub 与多 Agent Edge 共存隔离、IDOR 防护与 triggerable 保护", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-edge-iso-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_tok" },
    withDeviceDaemon: false,
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "owner_tok" });
    await owner.post("/api/v1/agents", { id: "leader-a", name: "Leader A", role: "leader" });
    const w1Res = await owner.post("/api/v1/agents", { id: "w1", name: "Worker 1", role: "worker", platform: "generic-http" });
    const w2Res = await owner.post("/api/v1/agents", { id: "w2", name: "Worker 2", role: "worker", platform: "generic-http" });
    const w1Mcp = new GatewayClient(rt.url, { token: issueOAuthToken(rt.store, "w1") });
    const w2Mcp = new GatewayClient(rt.url, { token: issueOAuthToken(rt.store, "w2") });
    const leaderMcp = new GatewayClient(rt.url, { token: issueOAuthToken(rt.store, "leader-a") });
    const w1Rest = new GatewayClient(rt.url, { token: w1Res.token });
    const w2Rest = new GatewayClient(rt.store ? rt.url : "", { token: w2Res.token });

    // Worker 先创建同名 Edge "daily-sync"
    const w1Edge = await mcpCall(w1Mcp, 1, "a2a_create_schedule", {
      schedule_id: "daily-sync",
      name: "W1 同步",
      every: "1h",
    });
    assert.equal(w1Edge.result.isError, false);
    assert.equal(sc(w1Edge).schedule.driver, "edge");
    assert.equal("task_template" in sc(w1Edge).schedule, false, "MCP Worker 返回应剥离 task_template");

    const w2Edge = await mcpCall(w2Mcp, 2, "a2a_create_schedule", {
      schedule_id: "daily-sync",
      name: "W2 同步",
      every: "1h",
    });
    assert.equal(w2Edge.result.isError, false);

    // 隐式创建同名 Hub 仍保留 403 edge_self_managed
    await assert.rejects(
      () => owner.post("/api/v1/schedules", {
        id: "daily-sync",
        name: "隐式 Hub 同名",
        every: "1h",
        task_template: { to: ["w1"], input_text: "hub run" },
      }),
      (e) => e.status === 403 && e.code === "edge_self_managed"
    );

    // 显式 driver='hub' 允许与同名 Edge 共存
    const hubCreated = await owner.post("/api/v1/schedules", {
      id: "daily-sync",
      name: "Hub 同名调度",
      driver: "hub",
      every: "1h",
      task_template: { to: ["w1"], input_text: "hub run" },
    });
    assert.equal(hubCreated.schedule.driver, "hub");
    assert.equal(hubCreated.schedule.agent_id, "__hub__");

    // Leader 自身也建同名 Edge "daily-sync"，无 agent_id 删除返回 409 ambiguous_schedule_id
    const leaderEdge = await mcpCall(leaderMcp, 3, "a2a_create_schedule", {
      schedule_id: "daily-sync",
      name: "Leader 自身 Edge",
      driver: "edge",
      every: "1h",
    });
    assert.equal(leaderEdge.result.isError, false);
    const ambigDel = await mcpCall(leaderMcp, 4, "a2a_delete_schedule", { schedule_id: "daily-sync" });
    assert.equal(ambigDel.result.isError, true);
    assert.equal(sc(ambigDel).error, "ambiguous_schedule_id");

    // 先刷盘并清空 w1 内存心跳缓存与水位，验证 a2a_list_schedules 严格只读且不泄露 Hub 或 w2 定时
    rt.store.flushPresence();
    rt.store._dirtyAgents.delete("w1");
    rt.store._seenAgentCache.delete("w1");
    rt.store.stmt("UPDATE agents SET last_seen_at = NULL WHERE id = 'w1'").run();
    const w1List = await mcpCall(w1Mcp, 5, "a2a_list_schedules", {});
    assert.equal(w1List.result.isError, false);
    assert.equal(sc(w1List).count, 1);
    assert.equal(sc(w1List).schedules[0].agent_id, "w1");
    assert.equal(sc(w1List).schedules[0].driver, "edge");
    assert.equal(rt.store.getAgent("w1").last_seen_at, null, "a2a_list_schedules 不得刷新 last_seen_at");
    assert.equal(rt.store.getWatermark("w1"), 0, "a2a_list_schedules 不得推进水位");

    // Worker REST 列表也严格只返回自身 Edge，不泄露目标包含自己的 Hub 定时
    const w1RestList = await w1Rest.get("/api/v1/schedules");
    assert.equal(w1RestList.schedules.length, 1);
    assert.equal(w1RestList.schedules[0].driver, "edge");

    // 分别在 Hub 与 W1/W2 Edge 制造失败任务，确认历史与 ack 严格隔离
    const hubTrig = await owner.post("/api/v1/schedules/daily-sync/trigger", {});
    const hubTask = hubTrig.tasks[0];
    const w1Fail = await mcpCall(w1Mcp, 6, "a2a_schedule_checkin", {
      schedule_id: "daily-sync",
      outcome: "failed",
      error: "w1 failed",
    });
    const w2Fail = await mcpCall(w2Mcp, 7, "a2a_schedule_checkin", {
      schedule_id: "daily-sync",
      outcome: "failed",
      error: "w2 failed",
    });
    assert.ok(sc(w1Fail).task_id && sc(w2Fail).task_id);

    const w1History = await mcpCall(w1Mcp, 8, "a2a_list_schedules", {});
    assert.equal(sc(w1History).schedules[0].last_run.error_message, "w1 failed");

    // 确认 Hub 历史不含 Edge 失败任务
    const hubTasksOnly = rt.store.listRecentTasksByScheduleIds(["daily-sync"], 20);
    assert.equal(hubTasksOnly.some((t) => t.id === sc(w1Fail).task_id || t.id === sc(w2Fail).task_id), false);
    assert.ok(hubTasksOnly.some((t) => t.id === hubTask.id));

    // Edge triggerNow 打上 _edge_schedule 标记并隔离头态回写
    await owner.upsertSchedule("w1", "daily-sync", { triggerable: true });
    const edgeTrig = await owner.post("/api/v1/schedules/daily-sync/trigger", { agent_id: "w1" });
    assert.equal(edgeTrig.task.params._edge_schedule, 1);
    assert.equal(rt.store.getSchedule("__hub__", "daily-sync").last_task_id, hubTask.id, "Edge 反向触发不得覆写同名 Hub last_task_id");

    // 非机主更新已有 Edge 必须保留机主开启的 triggerable: true
    const w1Rename = await mcpCall(w1Mcp, 9, "a2a_create_schedule", {
      schedule_id: "daily-sync",
      name: "W1 同步改名",
    });
    assert.equal(w1Rename.result.isError, false);
    assert.equal(sc(w1Rename).schedule.triggerable, true, "非机主更新不得把机主开启的 triggerable 抹为 false");

    // 非机主 REST 写白名单拦截内部字段
    await assert.rejects(
      () => w1Rest.upsertSchedule("w1", "daily-sync", { last_task_id: hubTask.id }),
      (e) => e.status === 403 && e.code === "edge_field_forbidden"
    );
    await assert.rejects(
      () => w1Rest.upsertSchedule("w1", "daily-sync", { triggerable: false }),
      (e) => e.status === 403 && e.code === "edge_field_forbidden"
    );

    // IDOR 防护：即使库中 last_task_id 被篡改指向他人任务，listWithStatus 也不得泄露
    const secretTask = (await owner.post("/api/v1/tasks", { to: ["w2"], title: "绝密任务", input_text: "secret" })).tasks[0];
    rt.store.stmt("UPDATE schedules SET last_task_id = ? WHERE agent_id = 'w1' AND id = 'daily-sync'").run(secretTask.id);
    const afterTamper = rt.schedules.listWithStatus("w1", Date.now(), { driver: "edge" })[0];
    assert.equal((afterTamper.recent_runs || []).some((r) => r.id === secretTask.id), false, "不得通过伪造 last_task_id 泄露他人任务");

    // Hub ack 绝不消红 Edge 失败，Edge ack 绝不消红 Hub 或他人 Edge 失败（双向隔离）
    const w1Fail2 = await w1Rest.post("/api/v1/schedules/daily-sync/runs", { outcome: "failed", error: "w1 failed 2" });
    await owner.post("/api/v1/schedules/daily-sync/ack", {});
    assert.equal(rt.store.getTask(w1Fail2.task_id).resolved_at, null, "Hub ack 不得消红同名 Edge 失败");
    assert.equal(rt.store.getTask(sc(w2Fail).task_id).resolved_at, null, "Hub ack 不得消红 w2 Edge 失败");

    // 让既有同名 Hub 任务进入 failed，验证 w1 Edge ack 仅消红 w1 Edge 失败，不动 Hub 与 w2 Edge
    const claimedHub = await w1Rest.claimTask(hubTask.id);
    await w1Rest.fail(hubTask.id, { error: "hub step failed", claim_token: claimedHub.task.claim_token });
    await owner.post("/api/v1/schedules/daily-sync/ack", { agent_id: "w1" });
    assert.ok(rt.store.getTask(w1Fail2.task_id).resolved_at, "w1 Edge ack 应消红 w1 Edge 失败");
    assert.equal(rt.store.getTask(hubTask.id).resolved_at, null, "Edge ack 不得消红同名 Hub 失败");
    assert.equal(rt.store.getTask(sc(w2Fail).task_id).resolved_at, null, "w1 Edge ack 不得消红 w2 Edge 失败");
    // 清理 w2 测试客户端引用
    assert.ok(w2Rest);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("6. 方案 A 完整生命周期（含重启保留）与既有 HTTP /runs {} 兼容", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-edge-plan-a-"));
  let rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_tok" },
    withDeviceDaemon: false,
  });
  let workerToken = "";
  let workerOa = "";
  try {
    const owner = new GatewayClient(rt.url, { token: "owner_tok" });
    const wRes = await owner.post("/api/v1/agents", { id: "w-plan-a", name: "Worker A", role: "worker", platform: "generic-http" });
    workerToken = wRes.token;
    workerOa = issueOAuthToken(rt.store, "w-plan-a");
    const wMcp = new GatewayClient(rt.url, { token: workerOa });
    const wRest = new GatewayClient(rt.url, { token: workerToken });

    // 无频率且未传 enabled: false -> 400 missing_schedule_time
    const missing = await mcpCall(wMcp, 1, "a2a_create_schedule", {
      schedule_id: "adhoc-job",
      name: "未定频任务",
    });
    assert.equal(missing.result.isError, true);
    assert.equal(sc(missing).error, "missing_schedule_time");

    const missingCheckin = await mcpCall(wMcp, 2, "a2a_schedule_checkin", {
      schedule_id: "adhoc-job",
      outcome: "completed",
      summary: "oops",
    });
    assert.equal(missingCheckin.result.isError, true);
    assert.equal(sc(missingCheckin).error, "missing_schedule_time");

    // 显式 enabled: false 建档 -> _edge_unscheduled 不外泄，cadence_configured: false
    const created = await mcpCall(wMcp, 3, "a2a_schedule_checkin", {
      schedule_id: "adhoc-job",
      name: "临时打卡",
      enabled: false,
      outcome: "completed",
      summary: "first tick",
    });
    assert.equal(created.result.isError, false);
    assert.equal(sc(created).enabled, false);
    assert.equal(sc(created).cadence_configured, false);
    assert.equal(sc(created).next_expected_at, null);

    // 机主改名后仍保留 _edge_unscheduled 且对外剥离内部标记
    const edited = await owner.upsertSchedule("w-plan-a", "adhoc-job", { name: "临时打卡（改名）" });
    assert.equal(edited.schedule.cadence_configured, false);
    assert.equal("_edge_unscheduled" in (edited.schedule.task_template || {}), false);

    // 旧版 HTTP /runs {} 空体兼容建档
    const legacyRes = await wRest.post("/api/v1/schedules/legacy-http/runs", {});
    assert.equal(legacyRes.outcome, "completed");
  } finally {
    await rt.stop();
  }

  // 重启 Hub 后验证 _edge_unscheduled 持久化保留、无频率启用报错、补填频率清除标记
  rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_tok" },
    withDeviceDaemon: false,
  });
  try {
    const wMcp = new GatewayClient(rt.url, { token: workerOa });
    const afterRestart = await mcpCall(wMcp, 10, "a2a_list_schedules", {});
    const adhoc = sc(afterRestart).schedules.find((s) => s.id === "adhoc-job");
    assert.ok(adhoc);
    assert.equal(adhoc.cadence_configured, false);
    assert.equal(adhoc.next_expected_at, null);

    const enableWithoutCad = await mcpCall(wMcp, 11, "a2a_create_schedule", {
      schedule_id: "adhoc-job",
      enabled: true,
    });
    assert.equal(enableWithoutCad.result.isError, true);
    assert.equal(sc(enableWithoutCad).error, "missing_schedule_time");

    const withCad = await mcpCall(wMcp, 12, "a2a_create_schedule", {
      schedule_id: "adhoc-job",
      every: "30m",
      enabled: true,
    });
    assert.equal(withCad.result.isError, false);
    assert.equal(sc(withCad).schedule.cadence_configured, true);
    assert.ok(sc(withCad).schedule.next_expected_at > Date.now());
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("7, 8. 20 条原子配额、≥5m 下限、跨入口 10 次/分限流（幂等/非法豁免）、删除清幂等与连续失败告警去重", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-edge-guard-"));
  const alerts = [];
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: {
      AH_API_TOKEN: "owner_tok",
      AH_FEISHU_WEBHOOK: "https://open.feishu.cn/open-apis/bot/v2/hook/test",
    },
    withDeviceDaemon: false,
  });
  rt.notifier.fetchFn = async (_url, init) => {
    alerts.push(JSON.parse(init.body));
    return { ok: true, status: 200 };
  };
  try {
    const owner = new GatewayClient(rt.url, { token: "owner_tok" });
    const wRes = await owner.post("/api/v1/agents", { id: "wg", name: "Worker Guard", role: "worker", platform: "generic-http" });
    const wMcp = new GatewayClient(rt.url, { token: issueOAuthToken(rt.store, "wg") });
    const wRest = new GatewayClient(rt.url, { token: wRes.token });

    // ≥5m 下限（Cron + every + 打卡改频 + 冲突参数 + 非法 duration_ms）
    for (const badArgs of [
      { schedule_id: "fast-1", every: "4m" },
      { schedule_id: "fast-2", cron_expr: "*/2 * * * *" },
      { schedule_id: "fast-3", cron_expr: "0,3,30 * * * *" },
      { schedule_id: "bad-0", every: "0m" },
      { schedule_id: "bad-conflict", cron_expr: "0 * * * *", every: "1h" },
    ]) {
      const r = await mcpCall(wMcp, 1, "a2a_create_schedule", badArgs);
      assert.equal(r.result.isError, true, `应拦截 ${JSON.stringify(badArgs)}`);
    }

    // 20 条原子配额（显式创建 18 条 + 首次打卡建档 2 条，第 21 条拦截，删除 1 条释放名额）
    for (let i = 1; i <= MAX_EDGE_SCHEDULES_PER_AGENT - 2; i++) {
      const r = await mcpCall(wMcp, i, "a2a_create_schedule", {
        schedule_id: `quota-${i}`,
        name: `配额 ${i}`,
        every: "1h",
      });
      assert.equal(r.result.isError, false);
    }
    const q19 = await mcpCall(wMcp, 19, "a2a_schedule_checkin", {
      schedule_id: "quota-19",
      every: "1h",
      window_key: "w-19",
    });
    const q20 = await mcpCall(wMcp, 20, "a2a_schedule_checkin", {
      schedule_id: "quota-20",
      every: "1h",
      window_key: "w-20",
    });
    assert.equal(q19.result.isError, false);
    assert.equal(q20.result.isError, false);

    const q21 = await mcpCall(wMcp, 21, "a2a_create_schedule", {
      schedule_id: "quota-21",
      name: "超额",
      every: "1h",
    });
    assert.equal(q21.result.isError, true);
    assert.equal(sc(q21).error, "edge_schedule_limit_exceeded");

    // 已有条目改名不占新名额
    const renameOk = await mcpCall(wMcp, 22, "a2a_create_schedule", {
      schedule_id: "quota-1",
      name: "配额 1 改名",
    });
    assert.equal(renameOk.result.isError, false);

    // 删除释放名额，且清理幂等缓存（删除重建后同 window_key 不再返回 idempotent: true）
    const del20 = await mcpCall(wMcp, 23, "a2a_delete_schedule", { schedule_id: "quota-20" });
    assert.equal(del20.result.isError, false);
    const recreate20 = await mcpCall(wMcp, 24, "a2a_schedule_checkin", {
      schedule_id: "quota-20",
      every: "1h",
      window_key: "w-20",
    });
    assert.equal(recreate20.result.isError, false);
    assert.equal(Boolean(sc(recreate20).idempotent), false, "删除重建后应已清理旧幂等缓存");

    // 非法 duration_ms 不扣限流；共享限流跨 MCP/REST（10 次/分），幂等重放不扣额度
    rt.schedules._edgeCheckinRateMap.clear();
    const badDur = await mcpCall(wMcp, 30, "a2a_schedule_checkin", {
      schedule_id: "quota-1",
      duration_ms: 99_999_999,
    });
    assert.equal(badDur.result.isError, true);
    assert.equal(sc(badDur).error, "invalid_duration_ms");

    for (let i = 1; i <= EDGE_CHECKIN_RATE_LIMIT_PER_MIN; i++) {
      if (i % 2 === 1) {
        const ok = await mcpCall(wMcp, 40 + i, "a2a_schedule_checkin", {
          schedule_id: "quota-1",
          window_key: `rk-${i}`,
          summary: `ok-${i}`,
        });
        assert.equal(ok.result.isError, false);
      } else {
        const ok = await wRest.post("/api/v1/schedules/quota-1/runs", {
          window_key: `rk-${i}`,
          summary: `ok-${i}`,
        });
        assert.equal(ok.outcome, "completed");
      }
    }
    // 幂等重放豁免限流
    const replay = await mcpCall(wMcp, 60, "a2a_schedule_checkin", {
      schedule_id: "quota-1",
      window_key: "rk-1",
    });
    assert.equal(replay.result.isError, false);
    assert.equal(sc(replay).idempotent, true);

    // 第 11 次新打卡被限流 429
    const limited = await mcpCall(wMcp, 61, "a2a_schedule_checkin", {
      schedule_id: "quota-1",
      window_key: "rk-overflow",
    });
    assert.equal(limited.result.isError, true);
    assert.equal(sc(limited).error, "edge_checkin_rate_limited");

    // 连续失败告警去重（覆盖 paused 态；成功恢复后重置再次告警）
    rt.schedules._edgeCheckinRateMap.clear();
    alerts.length = 0;
    await owner.upsertSchedule("wg", "quota-2", { enabled: false });
    const f1 = await mcpCall(wMcp, 70, "a2a_schedule_checkin", { schedule_id: "quota-2", outcome: "failed", error: "err 1" });
    const f2 = await mcpCall(wMcp, 71, "a2a_schedule_checkin", { schedule_id: "quota-2", outcome: "failed", error: "err 2" });
    assert.ok(sc(f1).task_id && sc(f2).task_id);
    await waitForAlertCount(alerts, 1);

    // 成功打卡消红后，再次失败应立即重新推送
    await mcpCall(wMcp, 72, "a2a_schedule_checkin", { schedule_id: "quota-2", outcome: "completed", summary: "recovered" });
    await mcpCall(wMcp, 73, "a2a_schedule_checkin", { schedule_id: "quota-2", outcome: "failed", error: "err 3" });
    await waitForAlertCount(alerts, 2);

    // noop 与 ack 恢复后再次失败也应重新推送；missed 态下连续失败继续抑制
    await mcpCall(wMcp, 74, "a2a_schedule_checkin", { schedule_id: "quota-2", outcome: "noop", summary: "noop ok" });
    await mcpCall(wMcp, 75, "a2a_schedule_checkin", { schedule_id: "quota-2", outcome: "failed", error: "err 4" });
    await waitForAlertCount(alerts, 3);

    await owner.post("/api/v1/schedules/quota-2/ack", { agent_id: "wg" });
    await mcpCall(wMcp, 76, "a2a_schedule_checkin", { schedule_id: "quota-2", outcome: "failed", error: "err 5" });
    await waitForAlertCount(alerts, 4);

    // 删除后同名重建（含紧邻同毫秒重建）：旧生命周期失败不得抑制新生命周期首次失败告警
    rt.schedules._edgeCheckinRateMap.clear();
    const delRec = await mcpCall(wMcp, 77, "a2a_delete_schedule", { schedule_id: "quota-2" });
    assert.equal(delRec.result.isError, false);
    const reReg = await mcpCall(wMcp, 78, "a2a_create_schedule", { schedule_id: "quota-2", name: "重建条目", every: "1h" });
    assert.equal(reReg.result.isError, false);
    await mcpCall(wMcp, 79, "a2a_schedule_checkin", { schedule_id: "quota-2", outcome: "failed", error: "fresh lifecycle fail" });
    await waitForAlertCount(alerts, 5);

    // missed 态下连续失败仍应抑制重复推送
    rt.store.stmt("UPDATE schedules SET next_run_at = ? WHERE agent_id = 'wg' AND id = 'quota-2'").run(Date.now() - 86_400_000);
    await mcpCall(wMcp, 80, "a2a_schedule_checkin", { schedule_id: "quota-2", outcome: "failed", error: "still failing while missed" });
    await waitForAlertCount(alerts, 5);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("10. CLI register/pause/resume/delete（防误伤 Hub）与 Web MCP/HTTP 片段及仅记录打卡展示", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-edge-cli-web-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_tok" },
    withDeviceDaemon: false,
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "owner_tok" });
    await owner.post("/api/v1/agents", { id: "wcli", name: "CLI Worker", role: "worker" });
    await owner.post("/api/v1/schedules", {
      id: "hub-safe",
      name: "中台受保护定时",
      driver: "hub",
      every: "1h",
      task_template: { to: ["wcli"], input_text: "hi" },
    });

    const cliCfgDir = path.join(dir, "owner-cli");
    fs.mkdirSync(cliCfgDir, { recursive: true });
    fs.writeFileSync(
      path.join(cliCfgDir, "config.json"),
      JSON.stringify({ mode: "hub", hubUrl: rt.url, apiToken: "owner_tok" }),
      { mode: 0o600 }
    );
    const logs = [];
    const io = { log: (s) => logs.push(String(s)), error: (s) => logs.push(String(s)) };

    // 未指定 --agent 必须拒绝，绝不误操作 Hub
    await assert.rejects(
      () => runScheduleCommand(["register", "hub-safe", "--name", "误伤", "--every", "1h"], { configDir: cliCfgDir, io }),
      /--agent/
    );
    await assert.rejects(
      () => runScheduleCommand(["pause", "hub-safe"], { configDir: cliCfgDir, io }),
      /--agent/
    );
    await assert.rejects(
      () => runScheduleCommand(["delete", "hub-safe"], { configDir: cliCfgDir, io }),
      /--agent/
    );

    // pause 不存在的条目报错不新建
    await assert.rejects(
      () => runScheduleCommand(["pause", "nonexistent", "--agent", "wcli"], { configDir: cliCfgDir, io }),
      (e) => e?.code === "not_found" || /不存在|未找到|not found/i.test(String(e?.message || ""))
    );
    assert.equal(rt.store.getSchedule("wcli", "nonexistent"), null);

    // 完整 register -> pause -> resume -> delete 闭环
    await runScheduleCommand(
      ["register", "cli-edge", "--name", "CLI 定时", "--every", "15m", "--agent", "wcli"],
      { configDir: cliCfgDir, io }
    );
    assert.equal(rt.store.getSchedule("wcli", "cli-edge").enabled, true);

    await runScheduleCommand(["pause", "cli-edge", "--agent", "wcli"], { configDir: cliCfgDir, io });
    assert.equal(rt.store.getSchedule("wcli", "cli-edge").enabled, false);

    await runScheduleCommand(["resume", "cli-edge", "--agent", "wcli"], { configDir: cliCfgDir, io });
    assert.equal(rt.store.getSchedule("wcli", "cli-edge").enabled, true);

    await runScheduleCommand(["delete", "cli-edge", "--agent", "wcli"], { configDir: cliCfgDir, io });
    assert.equal(rt.store.getSchedule("wcli", "cli-edge"), null);
    assert.ok(rt.store.getSchedule("__hub__", "hub-safe"), "Hub 定时必须完好无损");

    // Web UI: MCP vs HTTP 提示词切换与「仅记录打卡」展示
    const templates = [{ id: "grok-bot", connect_mode: "mcp" }, { id: "generic-http", connect_mode: "http" }];
    const mcpSnipNew = buildEdgeQuickSnippets({
      hubUrl: "https://ah.example",
      schId: "digest",
      schName: "每日简报",
      cronExpr: "0 8 * * *",
      timezone: "Asia/Shanghai",
      agent: { id: "g1", platform: "grok-bot", kind: "cloud", oauth_grants: [{ id: "gr1" }] },
      templates,
      isExisting: false,
    });
    assert.equal(mcpSnipNew.isMcp, true);
    assert.equal(mcpSnipNew.mcpAuthorized, true);
    assert.ok(mcpSnipNew.botPrompt.includes("a2a_schedule_checkin"));
    assert.ok(mcpSnipNew.botPrompt.includes("0 8 * * *"));
    assert.ok(mcpSnipNew.botPrompt.includes("不要重复创建"));
    assert.ok(mcpSnipNew.httpPrompt.includes("/api/v1/schedules/digest/runs"));

    const mcpSnipUnauth = buildEdgeQuickSnippets({
      hubUrl: "https://ah.example",
      schId: "digest",
      schName: "每日简报",
      every: "1d",
      agent: { id: "g2", platform: "grok-bot", kind: "cloud", oauth_grants: [] },
      templates,
      isExisting: true,
    });
    assert.equal(mcpSnipUnauth.isMcp, true);
    assert.equal(mcpSnipUnauth.mcpAuthorized, false);
    assert.equal(mcpSnipUnauth.botPrompt.includes('every='), false, "已登记条目不应误拼频率");

    const httpSnip = buildEdgeQuickSnippets({
      hubUrl: "https://ah.example",
      schId: "sync",
      schName: "脚本同步",
      every: "1h",
      agent: { id: "h1", platform: "generic-http", kind: "cloud" },
      templates,
    });
    assert.equal(httpSnip.isMcp, false);
    assert.ok(httpSnip.botPrompt.includes("curl"));

    assert.equal(
      formatHumanSchedule({ driver: "edge", cadence_configured: false, interval_min: 60 }),
      "仅记录打卡"
    );

    // P1-1 端到端回归：无频率条目复制的 HTTP / CLI 片段不得含占位 every，实际按片段打卡后 cadence_configured 必须保持 false
    await owner.upsertSchedule("wcli", "unsched-web", {
      name: "仅记录任务",
      driver: "edge",
      enabled: false,
    });
    const drawerSnip = buildEdgeQuickSnippets({
      hubUrl: rt.url,
      schId: "unsched-web",
      schName: "仅记录任务",
      every: "",
      agent: { id: "wcli", platform: "generic-http", kind: "cloud" },
      templates,
      isExisting: true,
      cadenceConfigured: false,
    });
    assert.equal(drawerSnip.httpPrompt.includes('"every"'), false, "已登记/无频率 HTTP 片段严禁带占位 every");
    assert.equal(drawerSnip.cliWrap.includes("--every"), false, "已登记/无频率 CLI 片段严禁带占位 --every");
    const jsonMatch = /'([^']+)'/.exec(drawerSnip.httpPrompt);
    assert.ok(jsonMatch, "应能从 HTTP 片段解析出 JSON 示例");
    const samplePayload = JSON.parse(jsonMatch[1]);
    await owner.post("/api/v1/schedules/unsched-web/runs", { agent_id: "wcli", ...samplePayload });
    const afterUnsched = rt.schedules.listWithStatus("wcli", Date.now(), { driver: "edge" }).find((s) => s.id === "unsched-web");
    assert.equal(afterUnsched.cadence_configured, false, "按抽屉片段打卡后必须保持仅记录打卡语义");
    assert.equal(afterUnsched.enabled, false);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("11. 门禁专项回归：_edge_schedule防注入、CLI护Hub、Leader提示词、Coordinator无频率、耗时去重、旧Edge不回写Hub、空角色HTTP网关与非法ID", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-edge-gate-"));
  const alerts = [];
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: {
      AH_API_TOKEN: "owner_tok",
      AH_FEISHU_WEBHOOK: "https://open.feishu.cn/open-apis/bot/v2/hook/test-gate",
    },
    withDeviceDaemon: false,
  });
  rt.notifier.fetchFn = async (_url, opts) => {
    alerts.push(JSON.parse(opts.body));
    return { ok: true, status: 200 };
  };
  try {
    const owner = new GatewayClient(rt.url, { token: "owner_tok" });
    const lRes = await owner.post("/api/v1/agents", { id: "lead-g", name: "Leader G", role: "leader", platform: "generic-http" });
    const wRes = await owner.post("/api/v1/agents", { id: "w-g", name: "Worker G", role: "worker", platform: "generic-http" });
    const leaderMcp = new GatewayClient(rt.url, { token: issueOAuthToken(rt.store, "lead-g") });
    const leaderRest = new GatewayClient(rt.url, { token: lRes.token });
    const workerMcp = new GatewayClient(rt.url, { token: issueOAuthToken(rt.store, "w-g") });
    const workerRest = new GatewayClient(rt.url, { token: wRes.token });

    // 1) P1-1: 业务 params._edge_schedule=1 绝不能劫持 Hub workflow 归属并污染同名 Edge
    const wEdge = await mcpCall(workerMcp, 1, "a2a_create_schedule", {
      schedule_id: "spoof-job",
      name: "W Edge",
      every: "1h",
    });
    assert.equal(wEdge.result.isError, false);
    const hubSpoof = await mcpCall(leaderMcp, 2, "a2a_create_schedule", {
      schedule_id: "spoof-job",
      name: "Hub Spoof",
      driver: "hub",
      every: "1h",
      to: ["w-g"],
      input_text: "hub run",
      params: { _edge_schedule: 1, safe_key: "ok" },
    });
    assert.equal(hubSpoof.result.isError, false);
    const trigSpoof = await mcpCall(leaderMcp, 3, "a2a_run_schedule_now", { schedule_id: "spoof-job" });
    assert.equal(trigSpoof.result.isError, false);
    const hubSpoofTask = sc(trigSpoof).task;
    assert.equal(hubSpoofTask.params?._edge_schedule, undefined, "外部 params._edge_schedule 必须被剥离");
    assert.equal(rt.store.getSchedule("w-g", "spoof-job").last_task_id, null, "Hub 任务不得篡改同名 Edge last_task_id");
    const wEdgeView = rt.schedules.listWithStatus("w-g", Date.now(), { driver: "edge" }).find((s) => s.id === "spoof-job");
    assert.equal((wEdgeView.recent_runs || []).some((r) => r.id === hubSpoofTask.id), false, "Hub 任务不得串入同名 Edge 历史");

    // 2) P1-2: CLI register/pause/resume/delete 面对归属具体 Agent 的 Hub 定时一律拒绝，不得转换或误删
    await owner.upsertSchedule("w-g", "agent-owned-hub", {
      name: "归属 w-g 的 Hub 定时",
      driver: "hub",
      every: "1h",
      task_template: { to: ["w-g"], input_text: "keep hub" },
    });
    assert.equal(rt.store.getSchedule("w-g", "agent-owned-hub").driver, "hub");
    const cliCfgDir = path.join(dir, "cli-cfg");
    fs.mkdirSync(cliCfgDir, { recursive: true });
    fs.writeFileSync(
      path.join(cliCfgDir, "config.json"),
      JSON.stringify({ mode: "hub", hubUrl: rt.url, apiToken: "owner_tok" }),
      { mode: 0o600 }
    );
    const io = { log() {}, error() {} };
    for (const argv of [
      ["register", "agent-owned-hub", "--agent", "w-g", "--every", "1h"],
      ["pause", "agent-owned-hub", "--agent", "w-g"],
      ["resume", "agent-owned-hub", "--agent", "w-g"],
      ["delete", "agent-owned-hub", "--agent", "w-g"],
    ]) {
      await assert.rejects(
        () => runScheduleCommand(argv, { configDir: cliCfgDir, io }),
        (e) => e.status === 409 && e.code === "hub_schedule_managed_by_hub"
      );
    }
    assert.equal(rt.store.getSchedule("w-g", "agent-owned-hub")?.driver, "hub", "归属具体 Agent 的 Hub 定时必须毫发无损");

    // 3) P1-3: Web 为 Leader 生成的新建 Edge MCP 提示词显式带 driver="edge"，不会覆盖同名 Hub
    const templates = [{ id: "grok-bot", connect_mode: "mcp" }];
    const leaderSnip = buildEdgeQuickSnippets({
      hubUrl: rt.url,
      schId: "shared-daily",
      schName: "Leader Edge",
      every: "1d",
      agent: { id: "lead-g", role: "leader", platform: "grok-bot", kind: "cloud", oauth_grants: [{ id: "g" }] },
      templates,
      isExisting: false,
    });
    assert.ok(leaderSnip.botPrompt.includes('driver="edge"'), "Leader 新建 Edge 提示词必须显式带 driver=\"edge\"");
    const workerSnip = buildEdgeQuickSnippets({
      hubUrl: rt.url,
      schId: "shared-daily",
      schName: "Worker Edge",
      every: "1d",
      agent: { id: "w-g", role: "worker", platform: "grok-bot", kind: "cloud", oauth_grants: [{ id: "g" }] },
      templates,
      isExisting: false,
    });
    assert.equal(workerSnip.botPrompt.includes('driver="edge"'), false, "Worker 提示词应保持瘦身参数不带 driver");
    await owner.post("/api/v1/schedules", {
      id: "shared-daily",
      name: "Hub 原名",
      driver: "hub",
      every: "1h",
      task_template: { to: ["w-g"], input_text: "hub" },
    });
    const leaderEdgeRes = await mcpCall(leaderMcp, 4, "a2a_create_schedule", {
      driver: "edge",
      schedule_id: "shared-daily",
      name: "Leader Edge",
      every: "1d",
    });
    assert.equal(leaderEdgeRes.result.isError, false);
    assert.equal(rt.store.getSchedule("__hub__", "shared-daily").name, "Hub 原名");
    assert.equal(rt.store.getSchedule("__hub__", "shared-daily").interval_min, 60);
    assert.equal(rt.store.getSchedule("lead-g", "shared-daily").driver, "edge");

    // 4) P1-4: Coordinator 活跃轮次内对无频率 Edge 传 every="1h"（与占位 60m 相同）必须被 409 拦截
    const unschedEdge = await mcpCall(leaderMcp, 5, "a2a_create_schedule", {
      driver: "edge",
      schedule_id: "unsched-bound",
      name: "无频率条目",
      enabled: false,
    });
    assert.equal(unschedEdge.result.isError, false);
    const coordInit = await owner.dispatchTask({
      to: "lead-g",
      input_text: "coord round",
      coordinator: { enabled: true, max_rounds: 3 },
    });
    await leaderRest.claimTask(coordInit.tasks[0].id);
    const bypassAttempt = await mcpCall(leaderMcp, 6, "a2a_schedule_checkin", {
      schedule_id: "unsched-bound",
      outcome: "completed",
      every: "1h",
      summary: "try flip cadence",
    });
    assert.equal(bypassAttempt.result.isError, true);
    assert.equal(sc(bypassAttempt).error, "coordinator_active_round_bound");
    const stillUnsched = rt.schedules.listWithStatus("lead-g", Date.now(), { driver: "edge" }).find((s) => s.id === "unsched-bound");
    assert.equal(stillUnsched.cadence_configured, false, "活跃轮次内不得清除 _edge_unscheduled 语义");

    // 5) P1-5: 首次失败打卡带 duration_ms=30000 后连续失败必须正确去重，删除重建后带 duration_ms 首次失败必须重新推送
    alerts.length = 0;
    rt.schedules._edgeCheckinRateMap.clear();
    const d1 = await mcpCall(workerMcp, 10, "a2a_schedule_checkin", {
      schedule_id: "dur-fail",
      every: "1h",
      outcome: "failed",
      error: "timeout 1",
      duration_ms: 30_000,
    });
    const d2 = await mcpCall(workerMcp, 11, "a2a_schedule_checkin", {
      schedule_id: "dur-fail",
      outcome: "failed",
      error: "timeout 2",
      duration_ms: 30_000,
    });
    const d3 = await mcpCall(workerMcp, 12, "a2a_schedule_checkin", {
      schedule_id: "dur-fail",
      outcome: "failed",
      error: "timeout 3",
      duration_ms: 30_000,
    });
    assert.equal(d1.result.isError, false);
    assert.equal(d2.result.isError, false);
    assert.equal(d3.result.isError, false);
    await waitForAlertCount(alerts, 1);

    await mcpCall(workerMcp, 13, "a2a_delete_schedule", { schedule_id: "dur-fail" });
    await mcpCall(workerMcp, 14, "a2a_schedule_checkin", {
      schedule_id: "dur-fail",
      every: "1h",
      outcome: "failed",
      error: "recreated timeout",
      duration_ms: 30_000,
    });
    await waitForAlertCount(alerts, 2);

    // 6) P1-6: 升级前未带 _edge_schedule 标记的 Edge 反向触发 manual 任务在 Edge 删除后失败，绝不可误回写同名 Hub
    await owner.post("/api/v1/schedules", {
      id: "legacy-col",
      name: "同名 Hub",
      driver: "hub",
      every: "1h",
      task_template: { to: ["w-g"], input_text: "hub" },
    });
    const legacyTaskRes = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: ["w-g"],
      title: "旧版 Edge 手动触发",
      inputText: "legacy edge",
      source: "manual",
      scheduleId: "legacy-col",
      touchScheduleRunAt: false,
    });
    const legacyTask = legacyTaskRes.tasks[0];
    assert.equal(legacyTask.params?._edge_schedule, undefined);
    const legacyClaim = await workerRest.claimTask(legacyTask.id);
    await workerRest.fail(legacyTask.id, { error: "legacy edge fail", claim_token: legacyClaim.task.claim_token });
    const hubLegacy = rt.store.getSchedule("__hub__", "legacy-col");
    assert.equal(hubLegacy.last_task_id, null, "旧版无标记 Edge manual 任务不得回写同名 Hub last_task_id");
    assert.equal(hubLegacy.last_outcome, null, "旧版无标记 Edge manual 任务不得回写同名 Hub last_outcome");

    // 7) P1-7: 真实 HTTP OAuth MCP 网关中，空角色 Agent 严守 7 最小权限工具，绝不提权为 worker (11)
    await owner.post("/api/v1/agents", { id: "empty-role-ag", name: "Corrupt Role", role: "worker" });
    rt.store.stmt("UPDATE agents SET role = '' WHERE id = 'empty-role-ag'").run();
    const emptyRoleMcp = new GatewayClient(rt.url, { token: issueOAuthToken(rt.store, "empty-role-ag") });
    const emptyList = await emptyRoleMcp.post("/api/v1/mcp", { jsonrpc: "2.0", id: 20, method: "tools/list" });
    assert.equal((emptyList.result?.tools || []).length, 7, "HTTP MCP 网关中空角色必须严守 7 工具");
    const emptyCreate = await mcpCall(emptyRoleMcp, 21, "a2a_create_schedule", {
      schedule_id: "should-deny",
      every: "1h",
    });
    assert.equal(emptyCreate.result.isError, true);
    assert.equal(sc(emptyCreate).error, "leader_required");

    // 8) P2-1: REST POST /api/v1/schedules 拒收含非法路径字符的 schedule_id（如 "a/b"）
    await assert.rejects(
      () => workerRest.post("/api/v1/schedules", { id: "a/b", name: "Bad ID", driver: "edge", every: "1h" }),
      (e) => e.status === 400 && e.code === "invalid_schedule_id"
    );
    assert.equal(rt.store.getSchedule("w-g", "a/b"), null);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("12. 复验门禁专项回归：P1-A 禁转Hub/满配额防越界、P1-B DELETE?driver=edge护Hub、P1-C 取消重试恢复后新败必告警、P2-A 禁./..、P2-B CLI长末行截断", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-edge-recheck-"));
  const alerts = [];
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: {
      AH_API_TOKEN: "owner_tok",
      AH_FEISHU_WEBHOOK: "https://open.feishu.cn/open-apis/bot/v2/hook/test-recheck",
    },
    withDeviceDaemon: false,
  });
  rt.notifier.fetchFn = async (_url, opts) => {
    alerts.push(JSON.parse(opts.body));
    return { ok: true, status: 200 };
  };
  try {
    const owner = new GatewayClient(rt.url, { token: "owner_tok" });
    const lRes = await owner.post("/api/v1/agents", { id: "lead-r", name: "Leader R", role: "leader", platform: "generic-http" });
    const wRes = await owner.post("/api/v1/agents", { id: "w-r", name: "Worker R", role: "worker", platform: "generic-http" });
    const leaderMcp = new GatewayClient(rt.url, { token: issueOAuthToken(rt.store, "lead-r") });
    const leaderRest = new GatewayClient(rt.url, { token: lRes.token });
    const workerMcp = new GatewayClient(rt.url, { token: issueOAuthToken(rt.store, "w-r") });
    const workerRest = new GatewayClient(rt.url, { token: wRes.token });

    // P1-A: 归属 Leader 自身的 Hub 定时严禁被 Leader MCP/REST/Web Edge 登记静默转为 Edge（即使满 20 配额也不得绕过）
    await owner.upsertSchedule("lead-r", "lead-hub-daily", {
      name: "Leader 归属 Hub",
      driver: "hub",
      every: "1h",
      task_template: { to: ["w-r"], input_text: "hub work" },
    });
    for (let i = 1; i <= MAX_EDGE_SCHEDULES_PER_AGENT; i++) {
      const r = await mcpCall(leaderMcp, i, "a2a_create_schedule", {
        driver: "edge",
        schedule_id: `lead-e-${i}`,
        name: `LE ${i}`,
        every: "1h",
      });
      assert.equal(r.result.isError, false);
    }
    const mcpConvert = await mcpCall(leaderMcp, 30, "a2a_create_schedule", {
      driver: "edge",
      schedule_id: "lead-hub-daily",
      name: "企图转 Edge",
      every: "1d",
    });
    assert.equal(mcpConvert.result.isError, true);
    assert.equal(sc(mcpConvert).error, "hub_schedule_managed_by_hub");
    assert.equal(rt.store.getSchedule("lead-r", "lead-hub-daily").driver, "hub");
    assert.equal(rt.store.getSchedule("lead-r", "lead-hub-daily").interval_min, 60);
    assert.equal(rt.store.countEdgeSchedulesForAgent("lead-r"), MAX_EDGE_SCHEDULES_PER_AGENT);

    // Web 登记弹窗（机主提交 driver: "edge", expected_driver: "edge"）也必须拦截不覆盖已有 Hub
    await assert.rejects(
      () =>
        owner.upsertSchedule("lead-r", "lead-hub-daily", {
          name: "Web 误覆盖",
          driver: "edge",
          expected_driver: "edge",
          every: "1d",
        }),
      (e) => e.status === 409 && e.code === "hub_schedule_managed_by_hub"
    );
    assert.equal(rt.store.getSchedule("lead-r", "lead-hub-daily").driver, "hub");

    // P1-B: REST DELETE /api/v1/schedules/:id?driver=edge 绝不可回落误删同名 Hub
    await owner.post("/api/v1/schedules", {
      id: "hub-only-del",
      name: "纯 Hub 定时",
      driver: "hub",
      every: "1h",
      task_template: { to: ["w-r"], input_text: "keep me" },
    });
    await assert.rejects(
      () => owner.del("/api/v1/schedules/hub-only-del?driver=edge"),
      (e) => e.status === 400 && e.code === "missing_agent_id"
    );
    await assert.rejects(
      () => leaderRest.del("/api/v1/schedules/hub-only-del?driver=edge"),
      (e) => e.status === 404 && e.code === "not_found"
    );
    await assert.rejects(
      () => owner.del("/api/v1/schedules/lead-hub-daily?agent_id=lead-r&driver=edge"),
      (e) => e.status === 409 && e.code === "hub_schedule_managed_by_hub"
    );
    assert.ok(rt.store.getSchedule("__hub__", "hub-only-del"), "DELETE?driver=edge 绝不能误删 Hub");
    assert.ok(rt.store.getSchedule("lead-r", "lead-hub-daily"), "带 agent_id 的 DELETE?driver=edge 绝不能误删具体 Agent 归属的 Hub");

    // P1-C: 失败 -> 机主重试 -> 机主取消重试(留未解决 canceled) -> Edge completed 恢复 healthy -> 再次失败必须告警
    alerts.length = 0;
    const f1 = await mcpCall(workerMcp, 40, "a2a_schedule_checkin", {
      schedule_id: "cancel-recover",
      every: "1h",
      outcome: "failed",
      error: "first fail",
    });
    assert.equal(f1.result.isError, false);
    const f1TaskId = sc(f1).task_id;
    await waitForAlertCount(alerts, 1);

    const retried = await owner.post(`/api/v1/tasks/${f1TaskId}/retry`, {});
    const retryTaskId = retried.tasks[0].id;
    await owner.post(`/api/v1/tasks/${retryTaskId}/cancel`, { reason: "owner canceled retry" });
    assert.equal(rt.store.getTask(retryTaskId).state, "canceled");
    assert.equal(rt.store.getTask(retryTaskId).resolved_at, null);

    const okRec = await mcpCall(workerMcp, 41, "a2a_schedule_checkin", {
      schedule_id: "cancel-recover",
      outcome: "completed",
      summary: "back to healthy",
    });
    assert.equal(okRec.result.isError, false);
    assert.equal(rt.store.getTask(retryTaskId).resolved_at, null, "canceled 重试记录保留待机主显式 ack");

    const f2 = await mcpCall(workerMcp, 42, "a2a_schedule_checkin", {
      schedule_id: "cancel-recover",
      outcome: "failed",
      error: "new independent fail",
    });
    assert.equal(f2.result.isError, false);
    await waitForAlertCount(alerts, 2);

    // 紧接着的连续失败仍应被抑制（累计保持 2 条）
    const f3 = await mcpCall(workerMcp, 43, "a2a_schedule_checkin", {
      schedule_id: "cancel-recover",
      outcome: "failed",
      error: "consecutive fail",
    });
    assert.equal(f3.result.isError, false);
    await waitForAlertCount(alerts, 2);

    // P2-A: 特殊路径段 "." 与 ".." 跨 REST / MCP 全部拒收 400 invalid_schedule_id
    for (const badId of [".", ".."]) {
      await assert.rejects(
        () => workerRest.post("/api/v1/schedules", { id: badId, name: "Dot", driver: "edge", every: "1h" }),
        (e) => e.status === 400 && e.code === "invalid_schedule_id"
      );
      const mcpBadCreate = await mcpCall(workerMcp, 50, "a2a_create_schedule", {
        schedule_id: badId,
        name: "Dot",
        every: "1h",
      });
      assert.equal(mcpBadCreate.result.isError, true);
      assert.equal(sc(mcpBadCreate).error, "invalid_schedule_id");
      const mcpBadCheckin = await mcpCall(workerMcp, 51, "a2a_schedule_checkin", {
        schedule_id: badId,
        every: "1h",
        outcome: "completed",
      });
      assert.equal(mcpBadCheckin.result.isError, true);
      assert.equal(sc(mcpBadCheckin).error, "invalid_schedule_id");
    }

    // P2-B: CLI `ah schedule run` 被包裹命令末行超过 600 字符时主动截断并成功打卡，不因 invalid_summary 漏打卡
    const cliCfgDir = path.join(dir, "worker-cli");
    fs.mkdirSync(cliCfgDir, { recursive: true });
    fs.writeFileSync(
      path.join(cliCfgDir, "config.json"),
      JSON.stringify({ mode: "agent", hubUrl: rt.url, agentId: "w-r", agentToken: wRes.token }),
      { mode: 0o600 }
    );
    const cliErrs = [];
    const cliIo = { log() {}, error: (s) => cliErrs.push(String(s)), stdout: { write() {} }, stderr: { write() {} } };
    const exitCode = await runScheduleCommand(
      [
        "run",
        "cli-long-line",
        "--every",
        "1h",
        "--",
        process.execPath,
        "-e",
        "console.log('X'.repeat(900))",
      ],
      { configDir: cliCfgDir, io: cliIo }
    );
    assert.equal(exitCode, 0);
    assert.equal(cliErrs.length, 0, `超长末行不应导致上报失败: ${cliErrs.join("; ")}`);
    const longLineSch = rt.store.getSchedule("w-r", "cli-long-line");
    assert.ok(longLineSch && longLineSch.last_outcome === "completed");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
