import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { saveWorkersJson } from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { getMcpToolsForRole } from "../src/core/mcp/tools.mjs";
import { hashToken } from "../src/store/db.mjs";

const execFileAsync = promisify(execFile);

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function issueOAuthToken(store, actorId) {
  const client = store.createOAuthClient({
    clientName: `mcp-${actorId}`,
    redirectUris: ["http://127.0.0.1:41999/callback"],
  });
  const now = Date.now();
  const accessToken = `ah_oa_${crypto.randomBytes(24).toString("base64url")}`;
  const refreshToken = `ah_or_${crypto.randomBytes(24).toString("base64url")}`;
  store.createOAuthGrant({
    clientId: client.client_id,
    clientName: `mcp-${actorId}`,
    actorId,
    accessTokenHash: hashToken(accessToken),
    accessTokenExpiresAt: now + 3600_000,
    refreshTokenHash: hashToken(refreshToken),
    refreshTokenExpiresAt: now + 30 * 86400_000,
    now,
  });
  return accessToken;
}

async function callMcpTool(mcpClient, name, args, id = 1) {
  const res = await mcpClient.post("/api/v1/mcp", {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
  assert.equal(res.jsonrpc, "2.0");
  assert.ok(!res.error, `MCP tool ${name} failed: ${JSON.stringify(res.error)}`);
  assert.ok(!res.result?.isError, `MCP tool ${name} returned isError: ${JSON.stringify(res.result)}`);
  return res.result.structuredContent ?? JSON.parse(res.result.content[0].text);
}

async function waitFor(fn, { timeoutMs = 4000, intervalMs = 25, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw lastErr || new Error(`Timed out waiting for ${label}`);
}

function setupActors(rt, { ownerTok = "coord_m2_owner" } = {}) {
  const owner = new GatewayClient(rt.url, { token: ownerTok });
  const muse = rt.store.createAgent({ id: "muse", name: "Muse", role: "leader", steer_mode: "none" });
  const workerA = rt.store.createAgent({ id: "worker-a", name: "WorkerA", role: "worker", steer_mode: "none" });
  const workerB = rt.store.createAgent({ id: "worker-b", name: "WorkerB", role: "worker", steer_mode: "none" });
  const outsider = rt.store.createAgent({ id: "outsider", name: "Outsider", role: "worker", steer_mode: "none" });
  return {
    owner,
    muse,
    workerA,
    workerB,
    outsider,
    museClient: new GatewayClient(rt.url, { token: muse.token }),
    clientA: new GatewayClient(rt.url, { token: workerA.token }),
    clientB: new GatewayClient(rt.url, { token: workerB.token }),
    outsiderClient: new GatewayClient(rt.url, { token: outsider.token }),
  };
}

function countCoordTurns(rt, rootTaskId) {
  return rt.store.db
    .prepare(
      `SELECT id, state, source, params_json, claimed_by, claim_token, retry_count
       FROM tasks
       WHERE source IN ('coordinator', 'coordinator_wakeup')
         AND (id = ? OR json_extract(params_json, '$.coordinator.root_task_id') = ?)
       ORDER BY created_at ASC`
    )
    .all(rootTaskId, rootTaskId);
}

test("M2 I1-I5 & dispatch guards: 单活跃 Turn、stale_claim、invalid_activity_id、约束继承与终态防复活", async () => {
  const dir = makeTempDir("ah-m2-inv-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "coord_m2_owner", AH_FINDING_COALESCE_MS: "80" },
    withDeviceDaemon: false,
  });
  try {
    const { owner, museClient, clientA } = setupActors(rt);

    // 启用 params.require_approval=true 校验单调审批继承 + allowed_agents + max_rounds=3 + max_subtasks=4
    const rootRes = await owner.dispatchTask({
      to: "muse",
      context_id: "ctx_m2_inv",
      input_text: "I1-I5 不变量测试",
      params: { require_approval: true },
      max_retries: 1,
      coordinator: {
        enabled: true,
        max_rounds: 3,
        max_subtasks: 4,
        allowed_agents: ["worker-a", "worker-b"],
        deadline_sec: 7200,
      },
    });
    const rootId = rootRes.tasks[0].id;
    const ownerCid = rootRes.tasks[0].context_id;
    assert.equal(rootRes.tasks[0].state, "auth-required");

    // 机主批准 Round 1 使 muse 可认领
    await owner.decideApproval(rootId, { decision: "approve", note: "ok" });

    // Round 1 认领
    const r1Claim = await museClient.claimTask(rootId);
    const r1Token1 = r1Claim.task.claim_token;
    assert.ok(r1Token1, "首次认领应签发 claim_token");

    // 过期/错误 claim_token 必须返回 409 stale_claim
    await assert.rejects(
      () =>
        museClient.dispatchTask({
          to: "worker-a",
          parent_task_id: rootId,
          claim_token: "ct_wrong_or_expired",
          input_text: "should fail stale_claim",
        }),
      (err) => err.status === 409 && err.code === "stale_claim"
    );

    // 越权 triggered_by_activity_id / 不存在的 activity_id 返回 400 invalid_activity_id
    await assert.rejects(
      () =>
        museClient.dispatchTask({
          to: "worker-a",
          parent_task_id: rootId,
          claim_token: r1Token1,
          triggered_by_activity_id: 999999,
          input_text: "bad activity id",
        }),
      (err) => err.status === 400 && err.code === "invalid_activity_id"
    );

    // 白名单拦截 (I4)
    await assert.rejects(
      () =>
        museClient.dispatchTask({
          to: "outsider",
          parent_task_id: rootId,
          claim_token: r1Token1,
          input_text: "disallowed agent",
        }),
      (err) => err.status === 403 && err.code === "coordinator_agent_not_allowed"
    );

    // 模拟租约过期回收重领（now + 1800s > 300s 租约，且 < 7200s 链总时限），旧 claim_token 必须被拒绝，且未传 claim_token 在 retry_count > 0 后也报 409 stale_claim
    rt.taskService.reclaimStale(Date.now() + 1800_000);
    const r1Reclaim = await museClient.claimTask(rootId);
    const r1Token2 = r1Reclaim.task.claim_token;
    assert.notEqual(r1Token2, r1Token1);

    await assert.rejects(
      () =>
        museClient.dispatchTask({
          to: "worker-a",
          parent_task_id: rootId,
          claim_token: r1Token1,
          input_text: "old instance dispatch",
        }),
      (err) => err.status === 409 && err.code === "stale_claim"
    );
    await assert.rejects(
      () =>
        museClient.dispatchTask({
          to: "worker-a",
          parent_task_id: rootId,
          input_text: "missing token after reclaim",
        }),
      (err) => err.status === 409 && err.code === "stale_claim"
    );

    // 使用新令牌成功派单子任务 A，并检查 I4 约束继承（require_approval 单调继承、deadline_at、context_id）
    const subARes = await museClient.dispatchTask({
      to: "worker-a",
      parent_task_id: rootId,
      claim_token: r1Token2,
      params: { require_approval: false }, // 试图降级应被单调审批覆盖
      input_text: "子任务 A",
    });
    const subA = subARes.tasks[0];
    const rootCoordBefore = rt.store.getTask(rootId).params.coordinator;
    assert.ok(rootCoordBefore.deadline_at > Date.now(), "I4: 主链应记录总时限 deadline_at");
    assert.equal(subA.state, "auth-required", "I4: 子任务必须继承主链审批约束，禁止降级");
    assert.equal(subA.params?.require_approval, true, "I4: 子任务 params.require_approval 应保持 true");
    assert.equal(subA.context_id, ownerCid, "I4: 子任务必须继承主链 context_id");
    assert.equal(subA.params?._coord_subtask?.root_task_id, rootId, "I4: 子任务应绑定主链 root_task_id");

    // 批复 A 后认领并完成 R1 交接
    await owner.decideApproval(subA.id, { decision: "approve", note: "ok" });
    const aClaim = await clientA.claimTask(subA.id);
    await museClient.complete(rootId, { summary: "R1 等待 A", text: "waiting A", claim_token: r1Token2 });

    // A 上报 finding，同时验证 I1：在未终结 Turn 处于 submitted/working 时，getActiveLeaderTurnInTx 正确命中且不会再创建第二个 Turn
    await clientA.reportActivity(subA.id, {
      kind: "finding",
      body: "发现关键分支",
      dedupe_key: "inv_f1",
      claim_token: aClaim.task.claim_token,
    });
    const wakeTurn = await waitFor(
      () => countCoordTurns(rt, rootId).find((t) => t.id !== rootId && t.state !== "completed"),
      { label: "proactive wake turn" }
    );
    assert.equal(wakeTurn.state, "auth-required", "继承 rootRequireApproval 时唤醒 Turn 也应为 auth-required");
    // I1: auth-required 属于活跃 Turn，再次触发 evaluateChainWake 不得产生第二个 Turn
    await rt.taskService.coordinatorService.evaluateChainWake(rootId, { now: Date.now() + 500 });
    assert.equal(countCoordTurns(rt, rootId).length, 2, "I1: 活跃 auth-required Turn 期间不得创建第二个 Turn");

    // 机主停止整链，随后迟到事件/evaluateChainWake 不得复活协作链 (I5)
    await owner.stopCoordinator(ownerCid, { reason: "owner abort" });
    await rt.taskService.coordinatorService.evaluateChainWake(rootId, { now: Date.now() + 1000 });
    const finalCoord = rt.store.getTask(rootId).params.coordinator;
    assert.equal(finalCoord.stopped, true);
    assert.equal(countCoordTurns(rt, rootId).length, 2, "I5: stop 后迟到信号不得创建新 Turn");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("M2 T1 & 实验 B (克制不介入): Muse 提前醒来不干预直接结束，A 继续跑且不重复唤醒，唯一收尾交付", async () => {
  const dir = makeTempDir("ah-m2-t1-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "coord_m2_owner", AH_FINDING_COALESCE_MS: "60" },
    withDeviceDaemon: false,
  });
  try {
    const { owner, museClient, clientA } = setupActors(rt);
    const rootRes = await owner.dispatchTask({
      to: "muse",
      context_id: "ctx_exp_b",
      input_text: "实验 B: 克制不介入",
      coordinator: { enabled: true, max_rounds: 5 },
    });
    const rootId = rootRes.tasks[0].id;

    // R1 派出 A
    const r1Claim = await museClient.claimTask(rootId);
    const subA = (
      await museClient.dispatchTask({
        to: "worker-a",
        parent_task_id: rootId,
        claim_token: r1Claim.task.claim_token,
        input_text: "执行主分析任务 A",
      })
    ).tasks[0];
    await museClient.complete(rootId, { summary: "派出 A", text: "dispatched A", claim_token: r1Claim.task.claim_token });

    // A 执行中上报次要 finding（测试默认不传 flow_action，并在第二轮测试 flow_action="continue"）
    const aClaim = await clientA.claimTask(subA.id);
    const rep1 = await clientA.reportActivity(subA.id, {
      kind: "finding",
      body: "次要噪音：第3页格式轻微不一致，不影响主体分析",
      dedupe_key: "minor_1",
      claim_token: aClaim.task.claim_token,
    });
    assert.ok(rep1.activity.id > 0);

    const turn2 = await waitFor(
      () => countCoordTurns(rt, rootId).find((t) => t.id !== rootId && t.state === "submitted"),
      { label: "proactive turn 2" }
    );
    const t2Claim = await museClient.claimTask(turn2.id);
    assert.equal(t2Claim.task.params.coordinator.wake_kind, "proactive");
    assert.ok(t2Claim.task.input_text.includes("次要噪音"), "唤醒 Turn 应包含 finding 内容");
    assert.ok(t2Claim.task.input_text.includes("<untrusted-subtask-output"), "应包含防注入围栏");
    assert.deepEqual(t2Claim.task.params.coordinator.claimed_activity_ids, [rep1.activity.id]);

    // T1: 不传 flow_action 直接 complete 表示无需调整、继续等待
    await museClient.complete(turn2.id, {
      summary: "评估为次要噪音，无需调整继续等待",
      text: "no action needed",
      claim_token: t2Claim.task.claim_token,
    });

    // 验证：A 仍在 working（未被误取消），链状态回到 waiting_subtasks（未被误收尾），finding 已标记消费
    assert.equal(rt.store.getTask(subA.id).state, "working");
    assert.equal(rt.store.getTask(rootId).params.coordinator.status, "waiting_subtasks");
    assert.equal(rt.store.getTask(rootId).params.coordinator.proactive_wake_used, 1);
    assert.equal(rt.store.getTask(rootId).params.coordinator.business_round, 1, "proactive 不得挤占 business_round");
    const act1 = rt.store.getTaskActivityById(rep1.activity.id);
    assert.equal(act1.consumed_by_turn_id, turn2.id, "finding 必须标记被 turn2 消费");
    assert.equal(rt.store.listUnconsumedFindingActivities(rootId).length, 0);

    // 再发一条 finding，测试显式 flow_action: "continue"
    const rep2 = await clientA.reportActivity(subA.id, {
      kind: "finding",
      body: "次要噪音2：日志行尾多一个空格",
      dedupe_key: "minor_2",
      claim_token: aClaim.task.claim_token,
    });
    const turn3 = await waitFor(
      () => countCoordTurns(rt, rootId).find((t) => t.id !== rootId && t.id !== turn2.id && t.state === "submitted"),
      { label: "proactive turn 3" }
    );
    const t3Claim = await museClient.claimTask(turn3.id);
    await museClient.complete(turn3.id, {
      summary: "显式 continue 不干预",
      text: "continue waiting",
      flow_action: "continue",
      claim_token: t3Claim.task.claim_token,
    });
    assert.equal(rt.store.getTask(subA.id).state, "working");
    assert.equal(rt.store.getTaskActivityById(rep2.activity.id).consumed_by_turn_id, turn3.id);

    // 确认不会重复唤醒
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(countCoordTurns(rt, rootId).length, 3);

    // A 完成 -> 触发收尾 Turn（business_round 升为 2）
    await clientA.complete(subA.id, {
      summary: "A 分析全部完成",
      text: "A final analysis output",
      claim_token: aClaim.task.claim_token,
    });
    const finalTurn = await waitFor(
      () =>
        countCoordTurns(rt, rootId).find(
          (t) => t.id !== rootId && t.id !== turn2.id && t.id !== turn3.id && t.state === "submitted"
        ),
      { label: "final turn" }
    );
    const fClaim = await museClient.claimTask(finalTurn.id);
    assert.equal(fClaim.task.params.coordinator.wake_kind, "final");
    assert.equal(fClaim.task.params.coordinator.business_round, 2);

    await museClient.complete(finalTurn.id, {
      summary: "实验B最终交付完成",
      text: "唯一最终报告：基于 A final analysis output 汇总完成",
      claim_token: fClaim.task.claim_token,
    });
    const coordEnd = rt.store.getTask(rootId).params.coordinator;
    assert.equal(coordEnd.status, "completed");
    assert.equal(coordEnd.final_task_id, finalTurn.id);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("M2 T2 (持久化恢复) & 合并窗口: 窗内多条 finding 仅唤醒一次，Hub 重启后仍可靠唤醒一次", async () => {
  const dir = makeTempDir("ah-m2-t2-");
  // 使用足够长的窗口 (350ms) 确保在重启前定时器未到期
  let rt1 = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "coord_m2_owner", AH_FINDING_COALESCE_MS: "350" },
    withDeviceDaemon: false,
  });
  let rt2 = null;
  try {
    const { owner, museClient, clientA } = setupActors(rt1);
    const rootRes = await owner.dispatchTask({
      to: "muse",
      context_id: "ctx_m2_t2",
      input_text: "T2 持久化和合并窗口测试",
      coordinator: { enabled: true, max_rounds: 5 },
    });
    const rootId = rootRes.tasks[0].id;
    const r1Claim = await museClient.claimTask(rootId);
    const subA = (
      await museClient.dispatchTask({
        to: "worker-a",
        parent_task_id: rootId,
        claim_token: r1Claim.task.claim_token,
        input_text: "Worker A 持续汇报",
      })
    ).tasks[0];
    await museClient.complete(rootId, { summary: "R1 done", text: "ok", claim_token: r1Claim.task.claim_token });
    const aClaim = await clientA.claimTask(subA.id);

    // 连续上报两条 finding（间隔 40ms < 350ms）
    const f1 = await clientA.reportActivity(subA.id, {
      kind: "finding",
      body: "发现 1：接口超时",
      dedupe_key: "t2_f1",
      claim_token: aClaim.task.claim_token,
    });
    await new Promise((r) => setTimeout(r, 40));
    const f2 = await clientA.reportActivity(subA.id, {
      kind: "finding",
      body: "发现 2：备用节点可用",
      dedupe_key: "t2_f2",
      claim_token: aClaim.task.claim_token,
    });
    assert.equal(countCoordTurns(rt1, rootId).length, 1, "窗口内不得立即唤醒");

    // 模拟 Hub 在 3~5 秒合并窗内重启
    await rt1.stop();
    rt1 = null;

    rt2 = await startHubRuntime({
      configDir: dir,
      listen: "127.0.0.1:0",
      env: { AH_API_TOKEN: "coord_m2_owner", AH_FINDING_COALESCE_MS: "150" },
      withDeviceDaemon: false,
    });
    const wakeTurn = await waitFor(
      () => countCoordTurns(rt2, rootId).find((t) => t.id !== rootId),
      { timeoutMs: 3000, label: "wake turn after hub restart" }
    );
    assert.equal(countCoordTurns(rt2, rootId).length, 2, "重启后合并窗到期只唤醒一次");

    const museClient2 = new GatewayClient(rt2.url, { token: museClient.token });
    const claim2 = await museClient2.claimTask(wakeTurn.id);
    assert.ok(claim2.task.input_text.includes("发现 1：接口超时"));
    assert.ok(claim2.task.input_text.includes("发现 2：备用节点可用"));
    assert.deepEqual(claim2.task.params.coordinator.claimed_activity_ids, [f1.activity.id, f2.activity.id]);
  } finally {
    if (rt1) await rt1.stop();
    if (rt2) await rt2.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("M2 T3 (submitted 原地合流收尾): 提前唤醒 Turn 尚未认领时全员终结，原地升级为 final Turn", async () => {
  const dir = makeTempDir("ah-m2-t3-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "coord_m2_owner", AH_FINDING_COALESCE_MS: "50" },
    withDeviceDaemon: false,
  });
  try {
    const { owner, museClient, clientA } = setupActors(rt);
    const rootRes = await owner.dispatchTask({
      to: "muse",
      context_id: "ctx_m2_t3",
      input_text: "T3 submitted 原地合流测试",
      coordinator: { enabled: true, max_rounds: 5 },
    });
    const rootId = rootRes.tasks[0].id;
    const r1Claim = await museClient.claimTask(rootId);
    const subA = (
      await museClient.dispatchTask({
        to: "worker-a",
        parent_task_id: rootId,
        claim_token: r1Claim.task.claim_token,
        input_text: "Worker A",
      })
    ).tasks[0];
    await museClient.complete(rootId, { summary: "R1", text: "ok", claim_token: r1Claim.task.claim_token });
    const aClaim = await clientA.claimTask(subA.id);

    // A 报 finding，等到 proactive Turn 处于 submitted（不认领！）
    const rep = await clientA.reportActivity(subA.id, {
      kind: "finding",
      body: "提前发现：关键统计完成 80%",
      dedupe_key: "t3_f1",
      claim_token: aClaim.task.claim_token,
    });
    const wakeTurn = await waitFor(
      () => countCoordTurns(rt, rootId).find((t) => t.id !== rootId && t.state === "submitted"),
      { label: "submitted proactive turn" }
    );
    assert.equal(rt.store.getTask(rootId).params.coordinator.proactive_wake_used, 1);

    // 在 Muse 认领前，A 又报了一条 finding2，并且立刻 complete 全部完成
    const rep2 = await clientA.reportActivity(subA.id, {
      kind: "finding",
      body: "补充发现：临近结束附加数据",
      dedupe_key: "t3_f2",
      claim_token: aClaim.task.claim_token,
    });
    await clientA.complete(subA.id, {
      summary: "A 全部完成",
      text: "A final payload for T3",
      claim_token: aClaim.task.claim_token,
    });

    // 验证：绝不新建第 3 个 Turn，而是把 wakeTurn 原地合流升级为 final Turn
    const turns = countCoordTurns(rt, rootId);
    assert.equal(turns.length, 2, "T3: 只能保留原地升级后的单个 Turn");
    const upgraded = rt.store.getTask(wakeTurn.id);
    assert.equal(upgraded.params.coordinator.wake_kind, "final");
    assert.equal(upgraded.params.coordinator.merged_final, true);
    assert.equal(upgraded.params.coordinator.business_round, 2);

    const coordMid = rt.store.getTask(rootId).params.coordinator;
    assert.equal(coordMid.proactive_wake_used, 0, "原地升级为收尾后应退回 proactive_wake_used 配额");

    const claimFinal = await museClient.claimTask(wakeTurn.id);
    assert.ok(claimFinal.task.input_text.includes("A final payload for T3"), "应包含全员终态结果");
    assert.ok(claimFinal.task.input_text.includes("提前发现：关键统计完成 80%"), "应保留原 finding");
    assert.ok(claimFinal.task.input_text.includes("补充发现：临近结束附加数据"), "应合并增量 finding");
    assert.deepEqual(claimFinal.task.params.coordinator.claimed_activity_ids, [rep.activity.id, rep2.activity.id]);

    await museClient.complete(wakeTurn.id, {
      summary: "合流收尾完成",
      text: "final merged delivery",
      claim_token: claimFinal.task.claim_token,
    });
    assert.equal(rt.store.getTask(rootId).params.coordinator.status, "completed");
    assert.equal(rt.store.getTaskActivityById(rep.activity.id).consumed_by_turn_id, wakeTurn.id);
    assert.equal(rt.store.getTaskActivityById(rep2.activity.id).consumed_by_turn_id, wakeTurn.id);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("M2 T4 (异常退出不丢动态不重复派单): 租约回收重领 & proactive Turn 失败恢复", async () => {
  const dir = makeTempDir("ah-m2-t4-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "coord_m2_owner", AH_FINDING_COALESCE_MS: "50" },
    withDeviceDaemon: false,
  });
  try {
    const { owner, museClient, clientA, clientB } = setupActors(rt);
    const rootRes = await owner.dispatchTask({
      to: "muse",
      context_id: "ctx_m2_t4",
      input_text: "T4 异常退出恢复测试",
      coordinator: { enabled: true, max_rounds: 5 },
    });
    const rootId = rootRes.tasks[0].id;
    const r1Claim = await museClient.claimTask(rootId);
    const subA = (
      await museClient.dispatchTask({
        to: "worker-a",
        parent_task_id: rootId,
        claim_token: r1Claim.task.claim_token,
        input_text: "长耗时子任务 A",
      })
    ).tasks[0];
    await museClient.complete(rootId, { summary: "R1", text: "ok", claim_token: r1Claim.task.claim_token });
    const aClaim = await clientA.claimTask(subA.id);

    // 场景 1: proactive Turn 认领后派出 B，但未提交决策即遭遇租约回收重领
    const f1 = await clientA.reportActivity(subA.id, {
      kind: "finding",
      body: "需要增派 B 协同",
      dedupe_key: "t4_f1",
      claim_token: aClaim.task.claim_token,
    });
    const turn2 = await waitFor(
      () => countCoordTurns(rt, rootId).find((t) => t.id !== rootId && t.state === "submitted"),
      { label: "turn 2 submitted" }
    );
    // 场景 1: Turn 2 认领并冻结 f1，但尚未派单也不提交即发生租约过期回收 -> finding 仍为 NULL，claimed_activity_ids 清空以便重新认领
    const t2Claim1 = await museClient.claimTask(turn2.id);
    assert.deepEqual(t2Claim1.task.params.coordinator.claimed_activity_ids, [f1.activity.id]);

    rt.store.db.prepare("UPDATE tasks SET lease_until = ?, max_retries = 1 WHERE id = ?").run(Date.now() - 1000, turn2.id);
    rt.taskService.reclaimStale(Date.now());
    assert.equal(rt.store.getTask(turn2.id).state, "submitted");
    assert.equal(rt.store.getTaskActivityById(f1.activity.id).consumed_by_turn_id, null, "回收后不得误标已消费");

    // 期间又来了 f1b
    const f1b = await clientA.reportActivity(subA.id, {
      kind: "finding",
      body: "回收窗口期间新增发现",
      dedupe_key: "t4_f1b",
      claim_token: aClaim.task.claim_token,
    });

    // 场景 2: 新实例重新认领 Turn 2（旧 token 无法再派单），补齐 f1+f1b，派出 B 后 Turn 2 发生不可恢复崩溃 (fail retryable=false)
    const t2Claim2 = await museClient.claimTask(turn2.id);
    assert.deepEqual(t2Claim2.task.params.coordinator.claimed_activity_ids, [f1.activity.id, f1b.activity.id]);
    assert.ok(t2Claim2.task.input_text.includes("回收窗口期间新增发现"), "重领应补齐新到的 finding");

    // 旧实例想再用旧 token 派单被 409 stale_claim 拦下，确保不会重复派发
    await assert.rejects(
      () =>
        museClient.dispatchTask({
          to: "worker-b",
          parent_task_id: turn2.id,
          claim_token: t2Claim1.task.claim_token,
          input_text: "duplicate dispatch from crashed turn",
        }),
      (err) => err.status === 409 && err.code === "stale_claim"
    );

    const subB = (
      await museClient.dispatchTask({
        to: "worker-b",
        parent_task_id: turn2.id,
        claim_token: t2Claim2.task.claim_token,
        triggered_by_activity_id: f1.activity.id,
        input_text: "协同子任务 B",
      })
    ).tasks[0];
    assert.equal(subB.params._coord_subtask.triggered_by_activity_id, f1.activity.id);

    await museClient.fail(turn2.id, {
      message: "Muse 临时推理超时崩溃",
      code: "muse_crash",
      retryable: false,
      claim_token: t2Claim2.task.claim_token,
    });

    // 验证：因链上仍有在途 A 和 B (in_flight > 0)，整链不得死亡，A 和 B 保持 working，f1/f1b 保持未消费
    assert.equal(rt.store.getTask(rootId).params.coordinator.status, "waiting_subtasks", "proactive fail 后链应回退 waiting_subtasks");
    assert.equal(rt.store.getTask(subA.id).state, "working");
    assert.equal(rt.store.getTask(subB.id).state, "submitted");
    assert.equal(rt.store.getTaskActivityById(f1.activity.id).consumed_by_turn_id, null);
    assert.equal(rt.store.getTaskActivityById(f1b.activity.id).consumed_by_turn_id, null);

    // A 和 B 先后完成 -> 收尾 Turn 自动接管并一次性消费 f1, f1b，B 物理上只存在一次且成果汇入最终 Turn
    const bClaim = await clientB.claimTask(subB.id);
    await clientB.complete(subB.id, { summary: "B 完成", text: "B output ok", claim_token: bClaim.task.claim_token });
    await clientA.complete(subA.id, { summary: "A 完成", text: "A output ok", claim_token: aClaim.task.claim_token });

    const finalTurn = await waitFor(
      () => countCoordTurns(rt, rootId).find((t) => t.id !== rootId && t.id !== turn2.id && t.state === "submitted"),
      { label: "recovery final turn" }
    );
    const fClaim = await museClient.claimTask(finalTurn.id);
    assert.equal(fClaim.task.params.coordinator.wake_kind, "final");
    assert.ok(fClaim.task.input_text.includes("B output ok"));
    assert.ok(fClaim.task.input_text.includes("A output ok"), `missing A output ok in:\n${fClaim.task.input_text}`);
    assert.ok(fClaim.task.input_text.includes("需要增派 B 协同"));
    assert.deepEqual(fClaim.task.params.coordinator.claimed_activity_ids, [f1.activity.id, f1b.activity.id]);

    await museClient.complete(finalTurn.id, {
      summary: "故障后正常收尾",
      text: "final after T4",
      claim_token: fClaim.task.claim_token,
    });
    assert.equal(rt.store.getTask(rootId).params.coordinator.status, "completed");
    assert.equal(rt.store.getTaskActivityById(f1.activity.id).consumed_by_turn_id, finalTurn.id);
    assert.equal(rt.store.getTaskActivityById(f1b.activity.id).consumed_by_turn_id, finalTurn.id);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("M2 T5 & 预算配额隔离: 提前唤醒耗尽后交由收尾 Turn 吞并，末轮期间新 finding 不致死循环", async () => {
  const dir = makeTempDir("ah-m2-t5-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "coord_m2_owner", AH_FINDING_COALESCE_MS: "40" },
    withDeviceDaemon: false,
  });
  try {
    const { owner, museClient, clientA } = setupActors(rt);
    const rootRes = await owner.dispatchTask({
      to: "muse",
      context_id: "ctx_m2_t5",
      input_text: "T5 预算隔离与末轮收敛测试",
      coordinator: { enabled: true, max_rounds: 2, max_proactive_wakes: 2 },
    });
    const rootId = rootRes.tasks[0].id;
    const r1Claim = await museClient.claimTask(rootId);
    const subA = (
      await museClient.dispatchTask({
        to: "worker-a",
        parent_task_id: rootId,
        claim_token: r1Claim.task.claim_token,
        input_text: "任务 A",
      })
    ).tasks[0];
    await museClient.complete(rootId, { summary: "R1", text: "ok", claim_token: r1Claim.task.claim_token });
    const aClaim = await clientA.claimTask(subA.id);

    // 消耗第 1 次和第 2 次 proactive_wake（max_proactive_wakes = 2）
    for (let i = 1; i <= 2; i++) {
      await clientA.reportActivity(subA.id, {
        kind: "finding",
        body: `提前发现 #${i}`,
        dedupe_key: `t5_f${i}`,
        claim_token: aClaim.task.claim_token,
      });
      const wake = await waitFor(
        () => countCoordTurns(rt, rootId).find((t) => t.id !== rootId && t.state === "submitted"),
        { label: `proactive #${i}` }
      );
      const wc = await museClient.claimTask(wake.id);
      await museClient.complete(wake.id, {
        summary: `ack #${i}`,
        text: "continue",
        claim_token: wc.task.claim_token,
      });
    }
    assert.equal(rt.store.getTask(rootId).params.coordinator.proactive_wake_used, 2);
    assert.equal(rt.store.getTask(rootId).params.coordinator.business_round, 1, "2 次提前唤醒后 business_round 仍为 1");

    // 第 3 次 finding 到达：配额已耗尽，不得再提前唤醒
    const f3 = await clientA.reportActivity(subA.id, {
      kind: "finding",
      body: "配额耗尽后的第 3 条发现",
      dedupe_key: "t5_f3",
      claim_token: aClaim.task.claim_token,
    });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(countCoordTurns(rt, rootId).length, 3, "proactive_wake_used 耗尽后不得新建提前唤醒 Turn");

    // A 完成 -> 收尾 Turn 无条件唤醒（business_round = 2 == max_rounds）并吞并 f3
    await clientA.complete(subA.id, {
      summary: "A finished",
      text: "A result",
      claim_token: aClaim.task.claim_token,
    });
    const finalTurn = await waitFor(
      () => countCoordTurns(rt, rootId).find((t) => t.state === "submitted"),
      { label: "final turn after budget exhaust" }
    );
    const fClaim = await museClient.claimTask(finalTurn.id);
    assert.equal(fClaim.task.params.coordinator.wake_kind, "final");
    assert.equal(fClaim.task.params.coordinator.business_round, 2);
    assert.ok(fClaim.task.input_text.includes("配额耗尽后的第 3 条发现"), "收尾 Turn 必须一次性吞并剩余 finding");

    // 在末轮执行期间再上报一条新发现，测试 T5 防无限收尾
    const lateRep = await museClient.reportActivity(finalTurn.id, {
      kind: "finding",
      body: "末轮期间产生的新发现（留存归档）",
      dedupe_key: "t5_late_in_final",
      claim_token: fClaim.task.claim_token,
    });
    const lateRow = lateRep.activity;

    await museClient.complete(finalTurn.id, {
      summary: "末轮正式交付",
      text: "final report T5",
      claim_token: fClaim.task.claim_token,
    });

    // 手动再调一次 evaluateChainWake 验证绝不复活/无限收尾，且 lateRow 留在 task_activities 可查
    await rt.taskService.coordinatorService.evaluateChainWake(rootId, { now: Date.now() + 500 });
    assert.equal(rt.store.getTask(rootId).params.coordinator.status, "completed");
    assert.equal(countCoordTurns(rt, rootId).length, 4, "T5: 末轮完成后绝不再创建 Turn");
    assert.equal(rt.store.getTaskActivityById(f3.activity.id).consumed_by_turn_id, finalTurn.id);
    const persistedLate = rt.store.getTaskActivityById(lateRow.id);
    assert.equal(persistedLate.body, "末轮期间产生的新发现（留存归档）");
    assert.equal(persistedLate.consumed_by_turn_id, null);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("M2 双向指示通道: native steer 去重、restart/none piggyback、显式 ack、审批限制、MCP 与 ah report --ack", async () => {
  const dir = makeTempDir("ah-m2-inst-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "coord_m2_owner", AH_FINDING_COALESCE_MS: "500" },
    withDeviceDaemon: false,
  });
  try {
    rt.store.upsertDevice({ id: "dev_mock", name: "MockDevice", platform: "darwin", issueToken: true });
    const owner = new GatewayClient(rt.url, { token: "coord_m2_owner" });
    const muse = rt.store.createAgent({ id: "muse", name: "Muse", role: "leader", metadata: { steer_mode: "none" } });
    const wNative = rt.store.createAgent({
      id: "w-native",
      name: "NativeW",
      role: "worker",
      device_id: "dev_mock",
      metadata: { steer_mode: "native" },
    });
    const wRestart = rt.store.createAgent({
      id: "w-restart",
      name: "RestartW",
      role: "worker",
      device_id: "dev_mock",
      metadata: { steer_mode: "restart" },
    });
    const wNone = rt.store.createAgent({ id: "w-none", name: "NoneW", role: "worker", metadata: { steer_mode: "none" } });

    const museClient = new GatewayClient(rt.url, { token: muse.token });
    const nativeClient = new GatewayClient(rt.url, { token: wNative.token });
    const restartClient = new GatewayClient(rt.url, { token: wRestart.token });
    const noneClient = new GatewayClient(rt.url, { token: wNone.token });
    const museMcp = new GatewayClient(rt.url, { token: issueOAuthToken(rt.store, "muse") });
    const noneMcp = new GatewayClient(rt.url, { token: issueOAuthToken(rt.store, "w-none") });

    // 1) native 节点：sendTaskInstruction 路由至 steer，不进 pending_instructions
    const tNat = (await owner.dispatchTask({ to: "w-native", input_text: "native run" })).tasks[0];
    await nativeClient.claimTask(tNat.id);
    const natRes = await owner.sendTaskInstruction(tNat.id, { text: "优先输出 JSON", idempotencyKey: "k_nat_1" });
    assert.equal(natRes.channel, "native_steer");
    assert.equal(natRes.task.progress.pending_steers?.length, 1);
    assert.equal(natRes.task.progress.pending_instructions, undefined);

    // 2) restart 节点：绝不触发破坏性 restart，仅入 pending_instructions
    const tRst = (await museClient.dispatchTask({ to: "w-restart", input_text: "restart run" })).tasks[0];
    const rstClaim = await restartClient.claimTask(tRst.id);
    const rstRes = await museClient.sendTaskInstruction(tRst.id, { text: "改用中文总结", idempotencyKey: "k_rst_1" });
    assert.equal(rstRes.channel, "report_piggyback");
    assert.equal(rstRes.task.state, "working");
    assert.equal(rstRes.task.progress.pending_steers, undefined, "不得写入 pending_steers 触发 restart");
    assert.equal(rstRes.task.progress.pending_instructions?.length, 1);

    // 未 ack 前连续两次上报都返回该 pending_instructions
    const repRst1 = await restartClient.reportActivity(tRst.id, {
      kind: "progress",
      body: "正在处理 30%",
      claim_token: rstClaim.task.claim_token,
    });
    assert.equal(repRst1.pending_instructions.length, 1);
    assert.equal(repRst1.pending_instructions[0].instruction_id, rstRes.instruction_id);
    assert.equal(repRst1.pending_instructions[0].status, "sent");

    const repRst2 = await restartClient.reportActivity(tRst.id, {
      kind: "progress",
      body: "正在处理 50%",
      claim_token: rstClaim.task.claim_token,
    });
    assert.equal(repRst2.pending_instructions.length, 1, "未显式 ack 前绝不推断已读");

    // 显式 ack 后转为 acked，不再返回
    const repRst3 = await restartClient.reportActivity(tRst.id, {
      kind: "progress",
      body: "已按新要求调整",
      ack_instruction_ids: [rstRes.instruction_id],
      claim_token: rstClaim.task.claim_token,
    });
    assert.equal(repRst3.pending_instructions.length, 0, "显式 ack 后应从待确认列表中移除");
    const savedProgress = rt.store.getTask(tRst.id).progress;
    assert.equal(savedProgress.pending_instructions[0].status, "acked");
    assert.ok(savedProgress.pending_instructions[0].acked_at > 0);

    // 3) none 节点 + MCP (a2a_reply_task action="instruct" & a2a_report ack_instruction_ids) + CLI ah report --ack
    const tNone = (await museClient.dispatchTask({ to: "w-none", input_text: "none run" })).tasks[0];
    const noneClaim = await noneClient.claimTask(tNone.id);
    const mcpIns = await callMcpTool(
      museMcp,
      "a2a_reply_task",
      { action: "instruct", task_id: tNone.id, body: "补充检查边界条件" },
      10
    );
    assert.equal(mcpIns.ok, true);
    const insId = mcpIns.instruction_id;
    assert.match(insId, /^ins_/);

    // MCP a2a_report 不带 ack 收到待确认指示
    const mcpRep1 = await callMcpTool(
      noneMcp,
      "a2a_report",
      { task_id: tNone.id, kind: "progress", text: "检查中", claim_token: noneClaim.task.claim_token },
      11
    );
    assert.equal(mcpRep1.pending_instructions.length, 1);
    assert.equal(mcpRep1.pending_instructions[0].instruction_id, insId);

    // 启动轻量 loopback 代理验证 CLI `ah report --ack <id>` 打印与确认闭环
    const loopSrv = http.createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw || "{}");
      const out = await noneClient.reportActivity(tNone.id, {
        ...body,
        claim_token: noneClaim.task.claim_token,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(out));
    });
    await new Promise((resolve) => loopSrv.listen(0, "127.0.0.1", resolve));
    const loopPort = loopSrv.address().port;
    try {
      const cliOut1 = await execFileAsync(
        process.execPath,
        [path.resolve("bin/ah.mjs"), "report", "进度汇报"],
        { env: { ...process.env, AH_REPORT_URL: `http://127.0.0.1:${loopPort}/report`, AH_REPORT_TOKEN: "t" } }
      );
      assert.ok(cliOut1.stdout.includes(`[${insId}]`), "ah report 收到未确认指示应打印 [instruction_id]");
      assert.ok(cliOut1.stdout.includes("补充检查边界条件"));

      const cliOut2 = await execFileAsync(
        process.execPath,
        [path.resolve("bin/ah.mjs"), "report", "--ack", insId],
        { env: { ...process.env, AH_REPORT_URL: `http://127.0.0.1:${loopPort}/report`, AH_REPORT_TOKEN: "t" } }
      );
      assert.ok(!cliOut2.stdout.includes("待确认指示"), "ack 后不再提示待确认指示");
    } finally {
      await new Promise((resolve) => loopSrv.close(resolve));
    }

    // 4) 审批任务安全边界：非 owner 禁止发指示 (403 steer_requires_owner)
    const tAppr = (await museClient.dispatchTask({ to: "w-none", input_text: "approval needed", params: { require_approval: true } })).tasks[0];
    assert.equal(tAppr.state, "auth-required");
    await owner.decideApproval(tAppr.id, { decision: "approve", note: "ok" });
    await noneClient.claimTask(tAppr.id);
    await assert.rejects(
      () => museClient.sendTaskInstruction(tAppr.id, { text: "non-owner bypass" }),
      (err) => err.status === 403 && err.code === "steer_requires_owner"
    );
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("M2 实验 A (需要介入) 端到端闭环: A 上报 finding 唤醒 Muse -> 派 B (triggered_by_activity_id) + 发指示 -> A/B 并行完成唯一收尾", async () => {
  const dir = makeTempDir("ah-m2-exp-a-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "coord_m2_owner", AH_FINDING_COALESCE_MS: "60" },
    withDeviceDaemon: false,
  });
  try {
    const { owner, museClient, clientA, clientB } = setupActors(rt);

    // 1. 机主发起协作链
    const rootRes = await owner.dispatchTask({
      to: "muse",
      context_id: "ctx_exp_a",
      input_text: "实验 A：代码安全与性能联动分析",
      coordinator: { enabled: true, max_rounds: 5, max_proactive_wakes: 4 },
    });
    const rootId = rootRes.tasks[0].id;

    // 2. Round 1 Muse 派出 Worker A
    const r1Claim = await museClient.claimTask(rootId);
    const subA = (
      await museClient.dispatchTask({
        to: "worker-a",
        parent_task_id: rootId,
        claim_token: r1Claim.task.claim_token,
        input_text: "A 扫描仓库代码安全漏洞",
      })
    ).tasks[0];
    await museClient.complete(rootId, { summary: "R1 已派 A", text: "dispatched A", claim_token: r1Claim.task.claim_token });

    // 3. A 认领并上报关键 finding
    const aClaim = await clientA.claimTask(subA.id);
    const findingRes = await clientA.reportActivity(subA.id, {
      kind: "finding",
      body: "发现 SQL 拼接逻辑位于 auth-query 模块，需要额外由 B 专项审计数据库权限边界",
      evidence: [{ type: "note", label: "module", value: "auth-query" }],
      dedupe_key: "exp_a_sqli",
      claim_token: aClaim.task.claim_token,
    });

    // 4. 合并窗到期唤醒 Muse (Round 2 proactive)
    const wakeTurn = await waitFor(
      () => countCoordTurns(rt, rootId).find((t) => t.id !== rootId && t.state === "submitted"),
      { label: "exp A proactive turn" }
    );
    const wClaim = await museClient.claimTask(wakeTurn.id);
    assert.equal(wClaim.task.params.coordinator.wake_kind, "proactive");
    assert.ok(wClaim.task.input_text.includes("发现 SQL 拼接逻辑位于 auth-query 模块"));

    // Muse 决策：派出 B（携带 triggered_by_activity_id）并顺带给 A 发双向指示
    const subB = (
      await museClient.dispatchTask({
        to: "worker-b",
        parent_task_id: wakeTurn.id,
        claim_token: wClaim.task.claim_token,
        triggered_by_activity_id: findingRes.activity.id,
        input_text: "B 专项审计 auth-query 数据库权限与调用面",
      })
    ).tasks[0];
    const insRes = await museClient.sendTaskInstruction(subA.id, { text: "auth-query 已分派 B，A 继续扫描剩余模块" });
    await museClient.complete(wakeTurn.id, {
      summary: "已依据 finding 增派 B 并通知 A 继续",
      text: "spawned B & instructed A",
      claim_token: wClaim.task.claim_token,
    });

    // 5. A 通过上报收到指示并 ack，随后 A 与 B 均完成
    const aRepIns = await clientA.reportActivity(subA.id, {
      kind: "progress",
      body: "继续扫完剩余 50%",
      claim_token: aClaim.task.claim_token,
    });
    assert.equal(aRepIns.pending_instructions.length, 1);
    assert.equal(aRepIns.pending_instructions[0].instruction_id, insRes.instruction_id);

    const aRepAck = await clientA.reportActivity(subA.id, {
      kind: "progress",
      body: "收到指示，已完成剩余模块",
      ack_instruction_ids: [insRes.instruction_id],
      claim_token: aClaim.task.claim_token,
    });
    assert.equal(aRepAck.pending_instructions.length, 0);

    await clientA.complete(subA.id, {
      summary: "A 完成：auth-query 注入点已标注，其余模块安全",
      text: "A deliverable: auth-query findings + rest clean",
      claim_token: aClaim.task.claim_token,
    });

    // A 完成但 B 仍在途 -> 仍不应收尾（wake_policy="all"）
    assert.equal(rt.store.getTask(rootId).params.coordinator.status, "waiting_subtasks");

    const bClaim = await clientB.claimTask(subB.id);
    await clientB.complete(subB.id, {
      summary: "B 完成：确认最小权限已隔离但需参数化绑定",
      text: "B deliverable: parameterized binding patch required",
      claim_token: bClaim.task.claim_token,
    });

    // 6. 全员终结 -> 唯一收尾 Turn
    const finalTurn = await waitFor(
      () => countCoordTurns(rt, rootId).find((t) => t.id !== rootId && t.id !== wakeTurn.id && t.state === "submitted"),
      { label: "exp A final turn" }
    );
    const fClaim = await museClient.claimTask(finalTurn.id);
    assert.equal(fClaim.task.params.coordinator.wake_kind, "final");
    assert.equal(fClaim.task.params.coordinator.business_round, 2);
    assert.ok(fClaim.task.input_text.includes("A deliverable: auth-query findings + rest clean"));
    assert.ok(fClaim.task.input_text.includes("B deliverable: parameterized binding patch required"));

    await museClient.complete(finalTurn.id, {
      summary: "实验A最终报告：A与B联合排查结论",
      text: "Final report combining A + B",
      claim_token: fClaim.task.claim_token,
    });

    const rootEnd = rt.store.getTask(rootId);
    assert.equal(rootEnd.params.coordinator.status, "completed");
    assert.equal(rootEnd.params.coordinator.final_task_id, finalTurn.id);

    // 7. 活动时间线与因果链完整还原
    const chainActs = await owner.get(`/api/v1/tasks/${encodeURIComponent(rootId)}/activities?scope=chain&limit=50`);
    assert.ok(chainActs.activities.length >= 3);
    const persistedFinding = chainActs.activities.find((a) => a.id === findingRes.activity.id);
    assert.equal(persistedFinding.consumed_by_turn_id, wakeTurn.id);
    assert.equal(subB.params._coord_subtask.triggered_by_activity_id, findingRes.activity.id);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("M2 评审回归 P1-1: finding 携带 hub://files 证据在常规唤醒与 T3 原地升级时均向非机主负责人授权", async () => {
  const dir = makeTempDir("ah-m2-p1-1-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "coord_m2_owner", AH_FINDING_COALESCE_MS: "40" },
    withDeviceDaemon: false,
  });
  try {
    const { owner, museClient, clientA, clientB } = setupActors(rt);
    const museMcp = new GatewayClient(rt.url, { token: issueOAuthToken(rt.store, "muse") });

    const rootRes = await owner.dispatchTask({
      to: "muse",
      context_id: "ctx_p1_1_evidence",
      input_text: "验证 finding 证据文件跨 Turn 授权",
      coordinator: { enabled: true, max_rounds: 4, max_proactive_wakes: 3 },
    });
    const rootId = rootRes.tasks[0].id;
    const r1Claim = await museClient.claimTask(rootId);
    const subA = (
      await museClient.dispatchTask({
        to: "worker-a",
        parent_task_id: rootId,
        claim_token: r1Claim.task.claim_token,
        input_text: "A 上传证据并上报 finding",
      })
    ).tasks[0];
    const subB = (
      await museClient.dispatchTask({
        to: "worker-b",
        parent_task_id: rootId,
        claim_token: r1Claim.task.claim_token,
        input_text: "B 延迟上传证据并触发 T3 合流",
      })
    ).tasks[0];
    await museClient.complete(rootId, { summary: "R1", text: "ok", claim_token: r1Claim.task.claim_token });

    const aClaim = await clientA.claimTask(subA.id);
    const bClaim = await clientB.claimTask(subB.id);

    // 1) 常规合并窗唤醒（_triggerNextRoundInTx）：A 上传新文件 f1 并挂入 finding.evidence
    const f1 = (await clientA.uploadFile({
      name: "a-evidence.txt",
      mime: "text/plain",
      buffer: Buffer.from("evidence-from-A-round-wake"),
    })).file;
    await clientA.reportActivity(subA.id, {
      kind: "finding",
      body: "A 发现关键证据 f1",
      evidence: [{ type: "file", uri: `hub://files/${f1.id}`, label: "a-evidence.txt" }],
      dedupe_key: "p1_1_f1",
      claim_token: aClaim.task.claim_token,
    });

    const wakeTurn = await waitFor(
      () => countCoordTurns(rt, rootId).find((t) => t.id !== rootId && t.state === "submitted"),
      { label: "proactive turn for f1" }
    );
    // 非机主负责人直接通过 MCP a2a_read_file 读取 f1 必须成功（不得 403 file_forbidden）
    const readF1 = await callMcpTool(museMcp, "a2a_read_file", { file_id: f1.id }, 20);
    assert.equal(readF1.ok, true);
    assert.equal(readF1.content, "evidence-from-A-round-wake");

    // 2) T3 原地升级（_upgradeSubmittedTurnToFinalInTx）：在 wakeTurn 仍处于 submitted 未认领时，
    // B 上传新文件 f2 写入 finding，随后 A/B 全部终结触发原地升级 final
    const f2 = (await clientB.uploadFile({
      name: "b-evidence.txt",
      mime: "text/plain",
      buffer: Buffer.from("evidence-from-B-t3-upgrade"),
    })).file;
    await clientB.reportActivity(subB.id, {
      kind: "finding",
      body: "B 发现关键证据 f2",
      evidence: [{ type: "file", uri: `hub://files/${f2.id}`, label: "b-evidence.txt" }],
      dedupe_key: "p1_1_f2",
      claim_token: bClaim.task.claim_token,
    });
    await clientA.complete(subA.id, { summary: "A done", text: "A ok", claim_token: aClaim.task.claim_token });
    await clientB.complete(subB.id, { summary: "B done", text: "B ok", claim_token: bClaim.task.claim_token });

    await waitFor(
      () => rt.store.getTask(wakeTurn.id)?.params?.coordinator?.merged_final === true,
      { label: "wakeTurn upgraded in-place to final" }
    );
    const readF2 = await callMcpTool(museMcp, "a2a_read_file", { file_id: f2.id }, 21);
    assert.equal(readF2.ok, true);
    assert.equal(readF2.content, "evidence-from-B-t3-upgrade");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("M2 评审回归 P1-2: requestAuth 必须清理 pending_instructions / pending_steers，审批重领后旧指示不得复燃", async () => {
  const dir = makeTempDir("ah-m2-p1-2-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "coord_m2_owner" },
    withDeviceDaemon: false,
  });
  try {
    const { owner, clientA } = setupActors(rt);
    const task = (await owner.dispatchTask({ to: "worker-a", input_text: "高危操作前接收指示" })).tasks[0];
    const c1 = await clientA.claimTask(task.id);

    // 1. 机主在 working 期下发一条挂起指示
    const ins = await owner.sendTaskInstruction(task.id, { text: "旧执行周期的过时指示" });
    assert.equal(ins.channel, "report_piggyback");
    assert.equal(rt.store.getTask(task.id).progress.pending_instructions?.length, 1);

    // 2. 执行端在读取指示前触发高危动作并调用 requestAuth -> auth-required
    await clientA.requestAuth(task.id, {
      reason: "需要审批高危命令",
      command_preview: "rm -rf build",
      claim_token: c1.task.claim_token,
    });
    const afterAuth = rt.store.getTask(task.id);
    assert.equal(afterAuth.state, "auth-required");
    assert.equal(afterAuth.progress?.pending_instructions, undefined, "requestAuth 必须清空 pending_instructions");
    assert.equal(afterAuth.progress?.pending_steers, undefined, "requestAuth 必须清空 pending_steers");

    // 3. 机主放行 -> 新实例重领 -> 首次 reportActivity 不得收到审批前的旧指示
    await owner.decideApproval(task.id, { decision: "approve", note: "允许执行" });
    const c2 = await clientA.claimTask(task.id);
    const rep = await clientA.reportActivity(task.id, {
      kind: "progress",
      body: "审批后重新开始执行",
      claim_token: c2.task.claim_token,
    });
    assert.deepEqual(rep.pending_instructions, [], "审批重领后的新实例不得幽灵复燃旧指示");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("M2 评审回归 P1-3 & P2-1 & P2-3: MCP 体积安全水位、时钟回拨封顶与 delivery_hint 提示", async () => {
  // 1) P1-3: MCP tools/list 安全余量 <= 37,500 B，且 a2a_dispatch_task 不再暴露冗余 parent_claim_token
  const leaderTools = getMcpToolsForRole("leader");
  const wireBytes = Buffer.byteLength(JSON.stringify({ tools: leaderTools }), "utf8");
  assert.ok(wireBytes <= 37_500, `tools/list Leader 体积应 <= 37500 B 留出余量，实际 ${wireBytes}`);
  const dispatchTool = leaderTools.find((t) => t.name === "a2a_dispatch_task");
  assert.ok(dispatchTool?.inputSchema?.properties?.claim_token, "MCP 应保留 claim_token");
  assert.equal(
    Object.prototype.hasOwnProperty.call(dispatchTool?.inputSchema?.properties || {}, "parent_claim_token"),
    false,
    "MCP Schema 不应重复暴露 parent_claim_token"
  );

  const dir = makeTempDir("ah-m2-p2-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "coord_m2_owner", AH_FINDING_COALESCE_MS: "60" },
    withDeviceDaemon: false,
  });
  try {
    rt.store.upsertDevice({ id: "dev_p2", name: "DevP2", platform: "darwin", issueToken: true });
    const { owner, museClient, clientA } = setupActors(rt);
    const wNative = rt.store.createAgent({
      id: "w-native-p2",
      name: "NativeP2",
      role: "worker",
      device_id: "dev_p2",
      metadata: { steer_mode: "native" },
    });
    const nativeClient = new GatewayClient(rt.url, { token: wNative.token });
    const museMcp = new GatewayClient(rt.url, { token: issueOAuthToken(rt.store, "muse") });

    // HTTP 路由仍兼容 parent_claim_token 别名
    const rootRes = await owner.dispatchTask({
      to: "muse",
      context_id: "ctx_p2_checks",
      input_text: "验证时钟回拨与 delivery_hint",
      coordinator: { enabled: true, max_rounds: 4, max_proactive_wakes: 3 },
    });
    const rootId = rootRes.tasks[0].id;
    const r1Claim = await museClient.claimTask(rootId);
    const subA = (
      await museClient.post("/api/v1/tasks", {
        to: "worker-a",
        parent_task_id: rootId,
        parent_claim_token: r1Claim.task.claim_token,
        input_text: "子任务 A",
      })
    ).tasks[0];
    await museClient.complete(rootId, { summary: "R1", text: "ok", claim_token: r1Claim.task.claim_token });
    const aClaim = await clientA.claimTask(subA.id);

    // 2) P2-3: 尚未上报过动态时，report_piggyback 返回 delivery_hint（且通过 MCP outputSchema）；上报后再发则省略
    const hintRes = await callMcpTool(
      museMcp,
      "a2a_reply_task",
      { action: "instruct", task_id: subA.id, note: "先检查核心边界" },
      30
    );
    assert.equal(hintRes.ok, true);
    assert.equal(hintRes.channel, "report_piggyback");
    assert.ok(typeof hintRes.delivery_hint === "string" && hintRes.delivery_hint.includes("尚未上报"), "未上报动态前应附带 delivery_hint");

    // native_steer 不附带 delivery_hint
    const tNat = (await owner.dispatchTask({ to: "w-native-p2", input_text: "native" })).tasks[0];
    await nativeClient.claimTask(tNat.id);
    const natRes = await owner.sendTaskInstruction(tNat.id, { text: "实时纠偏" });
    assert.equal(natRes.channel, "native_steer");
    assert.equal(natRes.delivery_hint, undefined);

    // 3) P2-1: 模拟 NTP 墙钟向后回拨 60 秒（finding.created_at 在未来 60 秒），合并窗必须封顶于 findingCoalesceMs 且按时唤醒
    const rep = await clientA.reportActivity(subA.id, {
      kind: "finding",
      body: "时钟回拨测试 finding",
      dedupe_key: "clock_rollback_1",
      claim_token: aClaim.task.claim_token,
    });
    // 上报过动态后再发指示，不再附带“尚未上报”提示
    const noHintRes = await museClient.sendTaskInstruction(subA.id, { text: "继续排查" });
    assert.equal(noHintRes.delivery_hint, undefined, "目标已有动态记录后应省略 delivery_hint");

    const coordSvc = rt.taskService.coordinatorService;
    coordSvc._clearFindingTimer(rootId);
    const futureIso = new Date(Date.now() + 60_000).toISOString();
    rt.store.db.prepare("UPDATE task_activities SET created_at = ? WHERE id = ?").run(futureIso, rep.activity.id);

    const tStart = Date.now();
    const rec = coordSvc.scheduleFindingEvaluation(rootId, { now: tStart });
    assert.ok(rec, "应成功挂载受封顶保护的定时器");
    assert.ok(rec.dueAt - tStart <= coordSvc.findingCoalesceMs + 10, `延迟应封顶在 ${coordSvc.findingCoalesceMs}ms 内，实际 ${rec.dueAt - tStart}ms`);

    const wakeTurn = await waitFor(
      () => countCoordTurns(rt, rootId).find((t) => t.id !== rootId && t.state === "submitted"),
      { timeoutMs: 1500, label: "wake after NTP backward clock jump" }
    );
    assert.equal(rt.store.getTask(wakeTurn.id).params.coordinator.wake_kind, "proactive");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("M2 跨进程端到端闭环: 真实 DeviceDaemon loopback /report + ah report --finding -> 唤醒 Leader -> instruct -> ah report --ack", async () => {
  const hubDir = makeTempDir("ah-m2-e2e-hub-");
  const devDir = makeTempDir("ah-m2-e2e-dev-");
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "e2e_owner_tok", AH_FINDING_COALESCE_MS: "50" },
    withDeviceDaemon: false,
  });
  let daemon = null;
  try {
    const owner = new GatewayClient(rt.url, { token: "e2e_owner_tok" });
    const muse = rt.store.createAgent({ id: "muse", name: "Muse", role: "leader", metadata: { steer_mode: "none" } });
    const museClient = new GatewayClient(rt.url, { token: muse.token });
    const museMcp = new GatewayClient(rt.url, { token: issueOAuthToken(rt.store, "muse") });

    // 注册真实远程设备与外部脚本 Worker（运行真实子进程调用 bin/ah.mjs report）
    const devRow = rt.store.upsertDevice({ id: "dev_e2e", name: "E2EDevice", platform: process.platform, issueToken: true });
    const devClient = new GatewayClient(rt.url, { token: devRow.token });

    const ahBin = path.resolve("bin/ah.mjs");
    const workerScript = path.join(devDir, "stub-worker.mjs");
    const workerScriptBody = `
import { execFileSync } from "node:child_process";

const ahBin = ${JSON.stringify(ahBin)};
function runAh(args) {
  const out = execFileSync(process.execPath, [ahBin, ...args], {
    env: process.env,
    encoding: "utf8",
  });
  return JSON.parse(out.trim());
}

// 1) 通过真实 DeviceDaemon loopback 代理上报关键 finding
const r1 = runAh(["report", "--finding", "发现核心边界缺陷，等待总管指示", "--dedupe", "e2e_f1", "--json"]);
if (!r1.ok) throw new Error("finding report failed");

// 2) 轮询上报 progress 等待总管中途发来 instruct
let received = null;
const deadline = Date.now() + 15_000;
while (Date.now() < deadline) {
  const r2 = runAh(["report", "继续执行并检查指示", "--json"]);
  if (Array.isArray(r2.pending_instructions) && r2.pending_instructions.length > 0) {
    received = r2.pending_instructions[0];
    break;
  }
  await new Promise((r) => setTimeout(r, 80));
}
if (!received) throw new Error("timed out waiting for pending_instructions");

// 3) 显式 ack 该指示并确认队列清空
const r3 = runAh(["report", "已按指示补齐单测", "--ack", received.instruction_id, "--json"]);
if (Array.isArray(r3.pending_instructions) && r3.pending_instructions.length > 0) {
  throw new Error("instruction still pending after ack");
}

// 4) 输出合法回执
process.stdout.write(JSON.stringify({
  summary: "跨进程闭环执行完成",
  text: "acked=" + received.instruction_id + " note=" + received.text,
}));
`;
    fs.writeFileSync(workerScript, workerScriptBody, "utf8");

    const posixExec = process.execPath.replace(/\\/g, "/");
    const posixScript = workerScript.replace(/\\/g, "/");
    saveWorkersJson(devDir, [
      {
        key: "e2e-cli",
        name: "E2E CLI",
        command: `"${posixExec}" "${posixScript}"`,
        approval_policy: "never",
        kind: "cli",
        enabled: true,
      },
    ]);

    daemon = new DeviceDaemon({
      client: devClient,
      deviceId: "dev_e2e",
      deviceName: "E2EDevice",
      configDir: devDir,
      pollIntervalMs: 60,
      heartbeatIntervalMs: 500,
      logger: { info() {}, warn() {}, error() {}, debug() {} },
    });
    await daemon.syncNow();
    const cliAgent = rt.store.listAgents().find((a) => a.device_id === "dev_e2e" && a.worker_key === "e2e-cli");
    assert.ok(cliAgent, "DeviceDaemon syncNow 应注册 e2e-cli 节点");

    // 1. 发起协作链并由 Muse 派单给真实 DeviceDaemon 上的 e2e-cli
    const rootRes = await owner.dispatchTask({
      to: "muse",
      context_id: "ctx_m2_cross_proc_e2e",
      input_text: "跨进程真实闭环验证",
      coordinator: { enabled: true, max_rounds: 4, max_proactive_wakes: 3 },
    });
    const rootId = rootRes.tasks[0].id;
    const r1Claim = await museClient.claimTask(rootId);
    const subTask = (
      await museClient.dispatchTask({
        to: cliAgent.id,
        parent_task_id: rootId,
        claim_token: r1Claim.task.claim_token,
        input_text: "运行跨进程脚本",
      })
    ).tasks[0];
    await museClient.complete(rootId, { summary: "R1 已派单", text: "dispatched", claim_token: r1Claim.task.claim_token });

    // 2. 启动真实 DeviceDaemon 认领并异步执行该子任务
    const claimedSub = await devClient.post("/api/v1/tasks/claim", {
      device_id: "dev_e2e",
      agent_ids: [cliAgent.id],
    });
    assert.equal(claimedSub.task.id, subTask.id);
    const execPromise = daemon.executeTask(claimedSub.task);

    // 3. 等待真实子进程通过 ah report --finding 触发 Coordinator proactive Turn
    const wakeTurn = await waitFor(
      () => countCoordTurns(rt, rootId).find((t) => t.id !== rootId && t.state === "submitted"),
      { timeoutMs: 8000, label: "leader proactive wake from real ah report --finding" }
    );
    const wClaim = await museClient.claimTask(wakeTurn.id);
    assert.equal(wClaim.task.params.coordinator.wake_kind, "proactive");
    assert.ok(wClaim.task.input_text.includes("发现核心边界缺陷，等待总管指示"));

    // 4. Muse 通过 MCP a2a_reply_task(action="instruct") 向运行中的真实子进程发指示，然后继续等待
    const insRes = await callMcpTool(
      museMcp,
      "a2a_reply_task",
      { action: "instruct", task_id: subTask.id, note: "请优先补齐边界单测" },
      40
    );
    assert.equal(insRes.ok, true);
    assert.equal(insRes.channel, "report_piggyback");
    assert.equal(insRes.delivery_hint, undefined, "子进程刚上报过 finding，不应出现未上报警告");
    await museClient.complete(wakeTurn.id, {
      summary: "已向子进程下发补充指示",
      text: "continue waiting",
      claim_token: wClaim.task.claim_token,
    });

    // 5. 等待真实子进程收到指示、执行 ah report --ack 并提交终态回执
    await execPromise;
    const finishedSub = rt.store.getTask(subTask.id);
    assert.equal(finishedSub.state, "completed", `子进程执行失败: ${finishedSub.error_message || ""}`);
    assert.ok(finishedSub.receipt?.text?.includes(`acked=${insRes.instruction_id}`));
    assert.ok(finishedSub.receipt?.text?.includes("请优先补齐边界单测"));

    // 6. 唯一收尾 Turn 唤醒并完成整链
    const finalTurn = await waitFor(
      () => countCoordTurns(rt, rootId).find((t) => t.id !== rootId && t.id !== wakeTurn.id && t.state === "submitted"),
      { timeoutMs: 5000, label: "final turn after real child completion" }
    );
    const fClaim = await museClient.claimTask(finalTurn.id);
    assert.equal(fClaim.task.params.coordinator.wake_kind, "final");
    await museClient.complete(finalTurn.id, {
      summary: "跨进程端到端闭环完成",
      text: "all done",
      claim_token: fClaim.task.claim_token,
    });
    assert.equal(rt.store.getTask(rootId).params.coordinator.status, "completed");
  } finally {
    if (daemon) await daemon.stop();
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(devDir, { recursive: true, force: true });
  }
});
