import { pairTestDevice } from "./join-fixture.mjs";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { TaskService } from "../src/core/task-service.mjs";
import { WebhookDispatcher } from "../src/core/webhooks.mjs";
import { HubStore, hashToken } from "../src/store/db.mjs";

const mkTmp = (p = "ah-p0-acc-") => fs.mkdtempSync(path.join(os.tmpdir(), p));

function mintOAuthToken(store, actorId) {
  const client = store.createOAuthClient({
    clientName: `P0-${actorId}`,
    redirectUris: ["http://127.0.0.1:42999/cb"],
  });
  const now = Date.now();
  const tok = `ah_oa_${crypto.randomBytes(24).toString("base64url")}`;
  store.createOAuthGrant({
    clientId: client.client_id,
    clientName: `P0-${actorId}`,
    actorId,
    accessTokenHash: hashToken(tok),
    accessTokenExpiresAt: now + 3600_000,
    refreshTokenHash: hashToken(`ah_or_${crypto.randomBytes(24).toString("base64url")}`),
    refreshTokenExpiresAt: now + 86400_000,
    now,
  });
  return tok;
}

const callMcp = (client, id, name, args = {}) =>
  client.post("/api/v1/mcp", {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });

const parseMcp = (res) =>
  res?.result?.structuredContent ?? JSON.parse(res?.result?.content?.[0]?.text || "{}");

test("P0-1: buildContextHistory 在超过 50 条任务的长线程中返回最新窗口 #56-#65 且含 changed_seq/to_agent_id", () => {
  const dir = mkTmp();
  const store = new HubStore(path.join(dir, "hub.db"));
  try {
    store.createAgent({ id: "leader", name: "Leader", role: "leader" });
    store.createAgent({ id: "w1", name: "W1", role: "worker" });
    store.createAgent({ id: "w2", name: "W2", role: "worker" });
    const svc = new TaskService(store);

    const ctxId = "ctx_65_tasks";
    const baseAt = Date.now() - 100_000;
    const taskIds = [];
    for (let i = 1; i <= 65; i++) {
      const target = i % 2 === 0 ? "w2" : "w1";
      const res = svc.dispatchTasks({
        fromNode: "leader",
        to: target,
        contextId: ctxId,
        title: `Task #${i}`,
        inputText: `Step ${i}`,
      });
      const tid = res.tasks[0].id;
      taskIds.push(tid);
      svc.claimTaskById(tid, { claimant: target });
      svc.complete(tid, { actorId: target, summary: `done ${i}`, text: `result #${i}` });
      store.db
        .prepare("UPDATE tasks SET created_at = ?, updated_at = ? WHERE id = ?")
        .run(baseAt + i * 100, baseAt + i * 100 + 10, tid);
    }

    const hist = svc.buildContextHistory(ctxId);
    assert.equal(hist.length, 10);
    assert.deepEqual(
      hist.map((h) => h.title),
      Array.from({ length: 10 }, (_, idx) => `Task #${56 + idx}`)
    );
    for (const item of hist) {
      assert.ok(Number(item.changed_seq) > 0, "history item 必须携带 changed_seq");
      assert.ok(item.to_agent_id === "w1" || item.to_agent_id === "w2", "history item 必须携带 to_agent_id");
    }

    // 同毫秒并发扇出必须按严格插入 rowid 顺序返回（不得被倒序翻转）
    const tieCtx = "ctx_same_ms_ties";
    const sameTs = Date.now();
    for (let k = 1; k <= 4; k++) {
      const agId = `wtie_${k}`;
      store.createAgent({ id: agId, name: agId, role: "worker" });
      const d = svc.dispatchTasks({ fromNode: "leader", to: agId, contextId: tieCtx, title: `Tie-${k}`, inputText: `x${k}` });
      const tid = d.tasks[0].id;
      svc.claimTaskById(tid, { claimant: agId });
      svc.complete(tid, { actorId: agId, summary: `s${k}`, text: `r${k}` });
      store.db.prepare("UPDATE tasks SET created_at = ?, updated_at = ? WHERE id = ?").run(sameTs, sameTs, tid);
    }
    const tieHist = svc.buildContextHistory(tieCtx);
    assert.deepEqual(
      tieHist.map((h) => h.title),
      ["Tie-1", "Tie-2", "Tie-3", "Tie-4"],
      "同毫秒任务必须保持严格创建插入顺序"
    );
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-2: workflow 与 relay 任务认领时跳过冗余 context_history，显式直查仍保留", async () => {
  const dir = mkTmp();
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p0_owner_tok" },
    withDeviceDaemon: false,
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "p0_owner_tok" });
    const w1Res = await owner.post("/api/v1/agents", { id: "w1", name: "W1", role: "worker", platform: "generic-http" });
    const w2Res = await owner.post("/api/v1/agents", { id: "w2", name: "W2", role: "worker", platform: "generic-http" });
    const w1 = new GatewayClient(rt.url, { token: w1Res.token });
    const w2 = new GatewayClient(rt.url, { token: w2Res.token });

    const wf = await owner.post("/api/v1/workflows/runs", {
      title: "两步流去重",
      goal_text: "测试去重",
      steps: [
        { key: "s1", name: "步1", agents: ["w1"] },
        { key: "s2", name: "步2", agents: ["w2"] },
      ],
    });
    const s1Task = wf.tasks[0];
    const c1 = await w1.claimTask(s1Task.id);
    await w1.complete(s1Task.id, { summary: "s1 done", text: "STEP1_UNIQUE_OUTPUT", claim_token: c1.task.claim_token });
    await new Promise((r) => setTimeout(r, 30));

    const wfAfter = await owner.get(`/api/v1/workflows/runs/${wf.workflow_run.id}`);
    const s2TaskId = wfAfter.run.step_states[1].task_ids[0];
    const c2 = await w2.claimTask(s2TaskId);
    assert.deepEqual(c2.task.context_history, [], "workflow 认领时已内嵌上一步产出，context_history 应为空");
    assert.ok(c2.task.input_text.includes("STEP1_UNIQUE_OUTPUT"));

    const explicitDetail = rt.taskService.getTaskDetail(s2TaskId, { includeContextHistory: true });
    assert.equal(explicitDetail.context_history.length, 1, "显式直查 includeContextHistory=true 时仍应返回");

    await w2.complete(s2TaskId, { summary: "s2 done", text: "STEP2_RELAY_SOURCE", claim_token: c2.task.claim_token });
    const relayed = await owner.relayTask(s2TaskId, { to: ["w1"], instruction: "继续整理" });
    const cRelay = await w1.claimTask(relayed.tasks[0].id);
    assert.deepEqual(cRelay.task.context_history, [], "relay 认领时已内嵌被接力产出，context_history 应为空");
    assert.ok(cRelay.task.input_text.includes("STEP2_RELAY_SOURCE"));
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-3: retry_count > 0 任务经 HTTP/MCP 省略或错传 claim_token 一律返回 409 stale_claim", async () => {
  const dir = mkTmp();
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p0_fence_tok" },
    withDeviceDaemon: false,
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "p0_fence_tok" });
    const wHttpRes = await owner.post("/api/v1/agents", { id: "w-http", name: "WH", role: "worker", platform: "muse" });
    await owner.post("/api/v1/agents", { id: "w-mcp", name: "WM", role: "worker", platform: "gemini" });
    const wHttp = new GatewayClient(rt.url, { token: wHttpRes.token });
    const wMcp = new GatewayClient(rt.url, { token: mintOAuthToken(rt.store, "w-mcp") });

    // A) HTTP 全部 5 个 worker 写接口（heartbeat/ask/auth/fail/complete）在 retry_count > 0 省略 claim_token 时一律 409 stale_claim
    const tid1 = (await owner.dispatchTask({ to: "w-http", input_text: "http retry", max_retries: 2 })).tasks[0].id;
    const c1 = await wHttp.claimTask(tid1, { leaseSec: 30 });
    assert.equal(rt.taskService.reclaimStale(c1.task.lease_until + 1000).length, 1);
    const c2 = await wHttp.claimTask(tid1, { leaseSec: 30 });
    assert.equal(c2.task.retry_count, 1);

    await assert.rejects(
      () => wHttp.heartbeat(tid1, { progress: { stage: "running" } }),
      (e) => e?.status === 409 && e?.code === "stale_claim"
    );
    await assert.rejects(
      () => wHttp.ask(tid1, { prompt: "omit token ask" }),
      (e) => e?.status === 409 && e?.code === "stale_claim"
    );
    await assert.rejects(
      () => wHttp.requestAuth(tid1, { reason: "omit token auth" }),
      (e) => e?.status === 409 && e?.code === "stale_claim"
    );
    await assert.rejects(
      () => wHttp.fail(tid1, { error: "omit token fail" }),
      (e) => e?.status === 409 && e?.code === "stale_claim"
    );
    await assert.rejects(
      () => wHttp.complete(tid1, { summary: "omit token", text: "should reject" }),
      (e) => e?.status === 409 && e?.code === "stale_claim"
    );
    await assert.rejects(
      () => wHttp.complete(tid1, { claimToken: c1.task.claim_token, summary: "old token", text: "should reject" }),
      (e) => e?.status === 409 && e?.code === "stale_claim"
    );
    const okHb = await wHttp.heartbeat(tid1, { claimToken: c2.task.claim_token, progress: { stage: "running" } });
    assert.equal(okHb.task.state, "working");
    const okHttp = await wHttp.complete(tid1, { claimToken: c2.task.claim_token, summary: "ok", text: "fresh ok" });
    assert.equal(okHttp.task.state, "completed");

    // B) MCP a2a_submit_receipt: reclaimed task (retry_count = 1) omitting claim_token -> isError stale_claim
    const tid2 = (await owner.dispatchTask({ to: "w-mcp", input_text: "mcp retry", max_retries: 2 })).tasks[0].id;
    const mc1 = parseMcp(await callMcp(wMcp, 1, "a2a_claim_task", { task_id: tid2, lease_sec: 30 }));
    assert.equal(rt.taskService.reclaimStale(mc1.task.lease_until + 1000).length, 1);
    const mc2 = parseMcp(await callMcp(wMcp, 2, "a2a_claim_task", { task_id: tid2, lease_sec: 30 }));

    const omitMcp = await callMcp(wMcp, 3, "a2a_submit_receipt", {
      task_id: tid2,
      status: "completed",
      summary: "omit",
      text: "should reject",
    });
    assert.equal(omitMcp.result?.isError, true);
    assert.match(omitMcp.result?.content?.[0]?.text || "", /stale_claim|claim_token/);

    const okMcp = await callMcp(wMcp, 4, "a2a_submit_receipt", {
      task_id: tid2,
      claim_token: mc2.task.claim_token,
      status: "completed",
      summary: "ok",
      text: "mcp fresh ok",
    });
    assert.equal(okMcp.result?.isError, false);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-4: 同协调轮次（不同毫秒分次派发）与同工作流步骤内兄弟完成绝不误消失败兄弟的 resolved_at", async () => {
  const dir = mkTmp();
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p0_fanout_tok" },
    withDeviceDaemon: false,
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "p0_fanout_tok" });
    const lRes = await owner.post("/api/v1/agents", { id: "lead", name: "Lead", role: "leader", platform: "muse" });
    const w1Res = await owner.post("/api/v1/agents", { id: "w1", name: "W1", role: "worker", platform: "generic-http" });
    const w2Res = await owner.post("/api/v1/agents", { id: "w2", name: "W2", role: "worker", platform: "generic-http" });
    const lead = new GatewayClient(rt.url, { token: lRes.token });
    const w1 = new GatewayClient(rt.url, { token: w1Res.token });
    const w2 = new GatewayClient(rt.url, { token: w2Res.token });

    // A) Coordinator same round, separate API calls (t1 < t2)
    const init = await owner.dispatchTask({
      to: "lead",
      input_text: "fanout sibling resolve guard",
      coordinator: { enabled: true, max_rounds: 3, max_subtasks: 6 },
    });
    const r1 = init.tasks[0];
    const cr1 = await lead.claimTask(r1.id);
    const s1 = (await lead.dispatchTask({ to: "w1", input_text: "s1", parent_task_id: r1.id, max_retries: 0 })).tasks[0];
    await new Promise((r) => setTimeout(r, 15));
    const s2 = (await lead.dispatchTask({ to: "w2", input_text: "s2", parent_task_id: r1.id, max_retries: 0 })).tasks[0];
    assert.ok(s1.created_at < s2.created_at);
    await lead.complete(r1.id, { summary: "r1", text: "r1", claim_token: cr1.task.claim_token });

    const cs1 = await w1.claimTask(s1.id);
    await w1.fail(s1.id, { error: "s1_failed", retryable: false, claim_token: cs1.task.claim_token });
    const cs2 = await w2.claimTask(s2.id);
    await w2.complete(s2.id, { summary: "s2 ok", text: "s2 ok", claim_token: cs2.task.claim_token });
    assert.equal(rt.store.getTask(s1.id).resolved_at, null, "同协调轮次更晚创建的兄弟成功不得误消更早失败的兄弟");

    // B) Same workflow step (run_id + step_index equal, t1 < t2)
    const wf = await owner.post("/api/v1/workflows/runs", {
      title: "同步骤错峰扇出",
      goal_text: "test",
      steps: [{ key: "par", name: "并行步", agents: ["w1", "w2"] }],
    });
    const [wt1, wt2] = wf.tasks;
    rt.store.db.prepare("UPDATE tasks SET created_at = created_at - 100 WHERE id = ?").run(wt1.id);
    const cwt1 = await w1.claimTask(wt1.id);
    await w1.fail(wt1.id, { error: "wt1_failed", retryable: false, claim_token: cwt1.task.claim_token });
    const cwt2 = await w2.claimTask(wt2.id);
    await w2.complete(wt2.id, { summary: "wt2 ok", text: "wt2 ok", claim_token: cwt2.task.claim_token });
    assert.equal(rt.store.getTask(wt1.id).resolved_at, null, "同工作流步骤内兄弟完成不得误消失败兄弟");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-5: Coordinator 全量手递 handoff、第3轮速览保留结论、传输感知指引、约束展示与双链不误绑", async () => {
  const dir = mkTmp();
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p0_coord_tok" },
    withDeviceDaemon: false,
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "p0_coord_tok" });
    const museRes = await owner.post("/api/v1/agents", {
      id: "muse-lead",
      name: "Muse",
      role: "leader",
      platform: "muse",
    });
    const mcpRes = await owner.post("/api/v1/agents", {
      id: "gemini-lead",
      name: "Gemini Lead",
      role: "leader",
      platform: "gemini",
    });
    const w1Res = await owner.post("/api/v1/agents", {
      id: "w1",
      name: "W1",
      role: "worker",
      platform: "generic-http",
      tools: ["git", "pytest"],
    });
    const wBlockedRes = await owner.post("/api/v1/agents", {
      id: "w-blocked",
      name: "Blocked Worker",
      role: "worker",
      platform: "generic-http",
      constraints: [{ code: "quota", message: "额度暂满", severity: "blocking" }],
    });
    const muse = new GatewayClient(rt.url, { token: museRes.token });
    const mcpLead = new GatewayClient(rt.url, { token: mintOAuthToken(rt.store, "gemini-lead") });
    const w1 = new GatewayClient(rt.url, { token: w1Res.token });

    // 1) Transport-aware guidance: muse (http/CLI) must NOT see MCP tool names, and sees blocking constraint & tools
    const initMuse = await owner.dispatchTask({
      to: "muse-lead",
      input_text: "请统筹 3 轮任务",
      coordinator: { enabled: true, max_rounds: 4, max_subtasks: 12, allowed_agents: ["w1", "w-blocked"] },
    });
    const r1 = initMuse.tasks[0];
    assert.equal(r1.input_text.includes("a2a_dispatch_task"), false, "HTTP/CLI leader 不得收到 MCP 工具名");
    assert.equal(r1.input_text.includes("a2a_inspect"), false);
    assert.ok(r1.input_text.includes("ah task create"), "HTTP/CLI leader 应收到 CLI 派单示例");
    assert.ok(r1.input_text.includes("git, pytest"), "R1 应展示可用节点 tools");
    assert.ok(r1.input_text.includes("额度暂满"), "R1 应展示 blocking 约束提醒");

    // MCP leader (gemini) gets concise MCP guidance without redundant CLI/REST blocks
    const initMcp = await owner.dispatchTask({
      to: "gemini-lead",
      input_text: "MCP leader test",
      coordinator: { enabled: true, max_rounds: 3, max_subtasks: 4, allowed_agents: ["w1"] },
    });
    const r1Mcp = initMcp.tasks[0];
    assert.ok(r1Mcp.input_text.includes("a2a_dispatch_task"));
    assert.equal(r1Mcp.input_text.includes("ah task create"), false, "MCP leader 不应冗余灌入 CLI 示例");

    // 2) Full handoff file: 5 subtasks x 2500 chars -> coord_round_1_handoff.md contains ALL full 2500-char bodies (not 400-char stubs)
    const cr1 = await muse.claimTask(r1.id);
    const subsR1 = [];
    for (let k = 0; k < 5; k++) {
      const s = (
        await muse.dispatchTask({
          to: "w1",
          input_text: `sub ${k + 1}`,
          parent_task_id: r1.id,
        })
      ).tasks[0];
      subsR1.push(s);
    }
    await muse.complete(r1.id, {
      summary: "R1_LEADER_SUMMARY_ANCHOR",
      text: "R1_CONCLUSION_CORE: 确认 5 路并行",
      claim_token: cr1.task.claim_token,
    });

    for (let k = 0; k < subsR1.length; k++) {
      const cs = await w1.claimTask(subsR1[k].id);
      const body = `SUB_${k + 1}_START_${"M".repeat(2460)}_SUB_${k + 1}_TAIL_TOKEN`;
      await w1.complete(subsR1[k].id, {
        summary: `sub${k + 1} done`,
        text: body,
        claim_token: cs.task.claim_token,
      });
    }

    let th = (await owner.get(`/api/v1/threads/${initMuse.context_id}`)).thread;
    const r2 = th.tasks.find((t) => t.id === th.coordinator.rounds[1].task_id);
    assert.equal(r2.input_text.includes("a2a_list_agents"), false, "R2 HTTP/CLI leader 不得出现 a2a_list_agents");
    assert.ok(r2.input_text.includes("ah agents list"), "R2 HTTP/CLI leader 应展示 ah agents list");

    const handoff1 = (r2.attachments || []).find((a) => a.name === "coord_round_1_handoff.md");
    assert.ok(handoff1, "5x2500 字总和 > 6000 应生成 coord_round_1_handoff.md");
    const handoff1Text = rt.fileStore.readBuffer(handoff1.id)?.buffer?.toString("utf8") || "";
    for (let k = 0; k < 5; k++) {
      assert.ok(
        handoff1Text.includes(`SUB_${k + 1}_TAIL_TOKEN`),
        `coord_round_1_handoff.md 必须包含第 ${k + 1} 项的完整尾部正文，绝不能是 400 字截断残片`
      );
    }

    // 3) Multi-chain contention: while muse is working on R2 of Chain 1, dispatch Chain 2 (submitted, unclaimed) to muse;
    // muse omitting parent_task_id must NOT fail with 409 coordinator_parent_required!
    const cr2 = await muse.claimTask(r2.id);
    const chain2 = await owner.dispatchTask({
      to: "muse-lead",
      input_text: "第二条独立协作链",
      coordinator: { enabled: true, max_rounds: 3, max_subtasks: 3 },
    });
    assert.equal(chain2.tasks[0].state, "submitted");

    const subR2 = (
      await muse.dispatchTask({
        to: "w1",
        input_text: "R2 subtask without parent_task_id",
      })
    ).tasks[0];
    assert.equal(subR2.parent_task_id, r2.id, "第二链处于未认领 submitted 时，已认领 working 的第一链必须能自动归属，不报 409");

    await muse.complete(r2.id, { summary: "r2", text: "R2_OK", claim_token: cr2.task.claim_token });
    const csR2 = await w1.claimTask(subR2.id);
    await w1.complete(subR2.id, { summary: "r2 sub ok", text: "r2 sub ok", claim_token: csR2.task.claim_token });

    // 4) Round 3 【历史轮次速览】 retains Round 1 takeaway snippet & uses CLI/HTTP inspect hint
    th = (await owner.get(`/api/v1/threads/${initMuse.context_id}`)).thread;
    const r3 = th.tasks.find((t) => t.id === th.coordinator.rounds[2].task_id);
    const ledgerStart = r3.input_text.indexOf("【历史轮次速览】");
    assert.ok(ledgerStart >= 0);
    const ledgerText = r3.input_text.slice(ledgerStart, r3.input_text.indexOf("【你上一轮的进度记录】"));
    assert.ok(ledgerText.includes("R1_CONCLUSION_CORE"), "第 3 轮【历史轮次速览】应保留第 1 轮结论摘要");
    assert.equal(ledgerText.includes("a2a_inspect"), false, "HTTP/CLI leader 速览尾部不得泄露 a2a_inspect");

    // cleanup unclaimed chain2 & r1Mcp references
    const claimedMcp = parseMcp(await callMcp(mcpLead, 1, "a2a_claim_task", { task_id: r1Mcp.id }));
    assert.equal(claimedMcp.task.id, r1Mcp.id);
    assert.ok(wBlockedRes.agent.id);
    assert.ok(mcpRes.agent.id);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-6: WebhookDispatcher 为 coordinatorSubtask 放行 task.input_required/auth_required 同时继续屏蔽 task.completed/failed", async () => {
  const dir = mkTmp();
  const store = new HubStore(path.join(dir, "hub.db"));
  try {
    store.createAgent({
      id: "leader-wh",
      name: "LeaderWH",
      role: "leader",
      webhook_url: "https://hooks.example.test/leader",
    });
    const delivered = [];
    const dispatcher = new WebhookDispatcher(store, {
      hubUrlResolver: () => "https://hub.example.test",
      fetchFn: async (_url, opts) => {
        delivered.push(JSON.parse(opts.body));
        return { ok: true, status: 200 };
      },
    });

    dispatcher.handleEvent({
      type: "task.completed",
      seq: 1,
      taskId: "tsk_sub_1",
      contextId: "ctx_1",
      fromNode: "leader-wh",
      agentId: "w1",
      state: "completed",
      coordinatorSubtask: true,
    });
    dispatcher.handleEvent({
      type: "task.failed",
      seq: 2,
      taskId: "tsk_sub_2",
      contextId: "ctx_1",
      fromNode: "leader-wh",
      agentId: "w1",
      state: "failed",
      coordinatorSubtask: true,
    });
    dispatcher.handleEvent({
      type: "task.input_required",
      seq: 3,
      taskId: "tsk_sub_3",
      contextId: "ctx_1",
      fromNode: "leader-wh",
      agentId: "w1",
      state: "input-required",
      coordinatorSubtask: true,
    });
    dispatcher.handleEvent({
      type: "task.auth_required",
      seq: 4,
      taskId: "tsk_sub_4",
      contextId: "ctx_1",
      fromNode: "leader-wh",
      agentId: "w1",
      state: "auth-required",
      coordinatorSubtask: true,
    });
    await new Promise((r) => setTimeout(r, 30));

    assert.deepEqual(
      delivered.map((d) => d.event),
      ["task.input_required", "task.auth_required"]
    );
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-7: 暂停设备长轮询不空转（timeout>0 挂起）与 Agent poll exclude_ids 过滤已知待办不空转", async () => {
  const dir = mkTmp();
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p0_poll_tok" },
    withDeviceDaemon: false,
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "p0_poll_tok" });
    const devReg = await pairTestDevice(owner, { id: "dev-paused", name: "PausedMac" });
    await owner.patch("/api/v1/devices/dev-paused", { enabled: false });
    const devClient = new GatewayClient(rt.url, { token: devReg.token });

    // timeout=0 returns immediately
    const tFastStart = Date.now();
    const fastRes = await devClient.get("/api/v1/devices/dev-paused/poll?timeout=0");
    assert.equal(fastRes.paused, true);
    assert.ok(Date.now() - tFastStart < 500, "timeout=0 应立即返回");

    // timeout=1 holds instead of immediate 200 spin
    const tHoldStart = Date.now();
    const holdRes = await devClient.get("/api/v1/devices/dev-paused/poll?timeout=1");
    assert.equal(holdRes.paused, true);
    assert.ok(Date.now() - tHoldStart >= 850, `暂停设备 timeout=1 应挂起等待，实际 ${Date.now() - tHoldStart}ms`);

    // Agent poll exclude_ids skips known submitted task and wakes on new task
    const museReg = await owner.post("/api/v1/agents", { id: "muse-poll", name: "Muse", role: "leader", platform: "muse" });
    const museClient = new GatewayClient(rt.url, { token: museReg.token });
    const known = (await owner.dispatchTask({ to: "muse-poll", input_text: "old pending" })).tasks[0];

    setTimeout(() => {
      void owner.dispatchTask({ to: "muse-poll", input_text: "brand new task" });
    }, 150);
    const tPollStart = Date.now();
    const pollRes = await museClient.get(`/api/v1/agents/muse-poll/poll?exclude_ids=${encodeURIComponent(known.id)}&timeout=3`);
    const elapsed = Date.now() - tPollStart;
    assert.ok(elapsed >= 120 && elapsed < 1500, `应阻塞直到新任务到来，实际 ${elapsed}ms`);
    assert.equal(pollRes.tasks.length, 1);
    assert.notEqual(pollRes.tasks[0].id, known.id);
    assert.equal(pollRes.tasks[0].input_text, "brand new task");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-8: MCP a2a_check_updates/a2a_poll_inbox 抗空唤醒，且 a2a_list_threads({}) 返回紧凑摘要不倾倒巨型正文", async () => {
  const dir = mkTmp();
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p0_mcp_tok" },
    withDeviceDaemon: false,
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "p0_mcp_tok" });
    await owner.post("/api/v1/agents", { id: "lead-mcp", name: "LeadMCP", role: "leader", platform: "gemini" });
    const wRes = await owner.post("/api/v1/agents", { id: "w-mcp", name: "WM", role: "worker", platform: "generic-http" });
    const leadMcp = new GatewayClient(rt.url, { token: mintOAuthToken(rt.store, "lead-mcp") });
    const worker = new GatewayClient(rt.url, { token: wRes.token });

    // Dispatch a task from lead-mcp to w-mcp; worker claims at 60ms (task.working) and completes at 220ms
    const dispatched = parseMcp(
      await callMcp(leadMcp, 1, "a2a_dispatch_task", {
        to: "w-mcp",
        title: "Wait accuracy",
        input_text: "X".repeat(20_000),
      })
    );
    const tid = dispatched.tasks[0].id;
    // Drain initial seq if any
    await callMcp(leadMcp, 2, "a2a_check_updates", { advance: true });

    setTimeout(async () => {
      const c = await worker.claimTask(tid);
      setTimeout(async () => {
        await worker.complete(tid, {
          summary: "done",
          text: "Y".repeat(25_000),
          claim_token: c.task.claim_token,
        });
      }, 160);
    }, 60);

    const tWaitStart = Date.now();
    const updRes = parseMcp(await callMcp(leadMcp, 3, "a2a_check_updates", { wait_sec: 2 }));
    const waitElapsed = Date.now() - tWaitStart;
    assert.equal(updRes.updates.length, 1, "60ms 的 task.working 不得导致提前空返回");
    assert.equal(updRes.updates[0].id, tid);
    assert.equal(updRes.updates[0].state, "completed");
    assert.ok(waitElapsed >= 180 && waitElapsed < 1500, `应在完成后立刻唤醒，实际 ${waitElapsed}ms`);

    // a2a_poll_inbox on role=leader must NOT wake empty when a child task completes, and must wake when direct task arrives
    const childD = parseMcp(
      await callMcp(leadMcp, 4, "a2a_dispatch_task", { to: "w-mcp", title: "child", input_text: "child work" })
    );
    const childId = childD.tasks[0].id;
    setTimeout(async () => {
      const cc = await worker.claimTask(childId);
      await worker.complete(childId, { summary: "child ok", text: "child ok", claim_token: cc.task.claim_token });
      setTimeout(async () => {
        await owner.dispatchTask({ to: "lead-mcp", title: "direct inbox", input_text: "for leader inbox" });
      }, 120);
    }, 50);

    const tInboxStart = Date.now();
    const inboxRes = parseMcp(await callMcp(leadMcp, 5, "a2a_poll_inbox", { wait_sec: 2 }));
    const inboxElapsed = Date.now() - tInboxStart;
    assert.equal(inboxRes.pending_count, 1, "子任务变更不得让 Leader poll_inbox 空唤醒");
    assert.equal(inboxRes.tasks[0].title, "direct inbox");
    assert.ok(inboxElapsed >= 140 && inboxElapsed < 1500);

    // a2a_list_threads({}) must NOT dump 20KB input_text / 25KB receipt.text
    const listRes = await callMcp(leadMcp, 6, "a2a_list_threads", {});
    assert.equal(listRes.result?.isError, false);
    const rawJson = JSON.stringify(listRes.result.structuredContent);
    assert.equal(rawJson.includes("X".repeat(200)), false, "a2a_list_threads 不得倾倒完整 input_text");
    assert.equal(rawJson.includes("Y".repeat(200)), false, "a2a_list_threads 不得倾倒完整 receipt.text");
    assert.ok(rawJson.length < 10_000, `a2a_list_threads 回包应保持紧凑，实际 ${rawJson.length} 字节`);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
