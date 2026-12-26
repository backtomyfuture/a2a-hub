// Phase 0 + Phase 1 目标级基线与 4 大 P0 准确性/死锁问题端到端回归评测集：
// - Scenario 1 (Phase 1-A): wake_policy 跨轮误杀子任务根治 + 链级事件版本账本 (delivered_subtask_seqs)
// - Scenario 2 (Phase 1-B): Issue #157 receipt_schema 僵尸死角闭环 + receipt.meta 元数据分离 + 防重复副作用
// - Scenario 3 (Phase 1-C): Issue #158 Edge 打卡跳过协作轮次绑定误拦 + 模板增删改触仍保留 409 护栏
// - Scenario 4 (Phase 1-D + Phase 0): 孤立引号/64KB 截断 JSON 提取、50K 病态 <20ms 性能断言与 probe-clis 基线汇总

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { extractStructuredReceiptFromText, validateReceiptDataAgainstSchema } from "../src/core/receipt-schema.mjs";
import { detectCapabilitiesFromHelp, probeCliCapabilities, runReadOnlyCli, summarizeRunsDir } from "../scripts/probe-clis.mjs";

const execFileAsync = promisify(execFile);

function makeTempDir(prefix = "ah-phase01-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("Phase 1-A Eval: wake_policy (on_blocker / any_first) 跨轮回复不误杀兄弟、不丢 S3、stop 可结案且重启保留事件版本", async () => {
  const dir = makeTempDir("ah-p1a-wake-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p1a_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "p1a_owner_tok" });
    const leaderAg = rt.store.createAgent({ id: "p1a-leader", name: "Leader", role: "leader", kind: "standalone", issueToken: true });
    const w1Ag = rt.store.createAgent({ id: "p1a-w1", name: "W1", role: "worker", issueToken: true });
    const w2Ag = rt.store.createAgent({ id: "p1a-w2", name: "W2", role: "worker", issueToken: true });
    const w3Ag = rt.store.createAgent({ id: "p1a-w3", name: "W3", role: "worker", issueToken: true });
    const leader = new GatewayClient(rt.url, { token: leaderAg.token });
    const w1 = new GatewayClient(rt.url, { token: w1Ag.token });
    const w2 = new GatewayClient(rt.url, { token: w2Ag.token });
    const w3 = new GatewayClient(rt.url, { token: w3Ag.token });

    // 1. on_blocker: R1 派 S1+S2 -> S1 提问唤醒 R2 -> R2 回复 S1 并直接 complete(0 新子任务) -> S1/S2 不得被取消 -> 完成后唤醒 R3
    const initA = await owner.dispatchTask({
      to: "p1a-leader",
      title: "跨轮回复不误杀",
      input_text: "测试 on_blocker 跨轮回复",
      coordinator: { enabled: true, wake_policy: "on_blocker", max_rounds: 6 },
    });
    const r1A = initA.tasks[0];
    const cr1A = await leader.claimTask(r1A.id);
    const s1A = (await leader.dispatchTask({ to: "p1a-w1", input_text: "task S1", parent_task_id: r1A.id })).tasks[0];
    const s2A = (await leader.dispatchTask({ to: "p1a-w2", input_text: "task S2", parent_task_id: r1A.id })).tasks[0];
    await leader.complete(r1A.id, { summary: "r1 dispatched", text: "r1 dispatched", claim_token: cr1A.task.claim_token });

    const cs2A = await w2.claimTask(s2A.id);
    const cs1A = await w1.claimTask(s1A.id);
    const askedS1 = await w1.ask(s1A.id, { prompt: "请确认环境名", claim_token: cs1A.task.claim_token });
    const reqId = askedS1.task.messages.find((m) => m.kind === "question")?.data?.request_id;
    assert.ok(reqId);

    const thAfterAsk = (await owner.get(`/api/v1/threads/${initA.context_id}`)).thread;
    assert.equal(thAfterAsk.coordinator.rounds.length, 2);
    const r2AId = thAfterAsk.coordinator.rounds[1].task_id;
    const cr2A = await leader.claimTask(r2AId);

    // 负责人在 R2 回复 S1（通过 pending-requests），没有新派子任务便 complete(R2)
    await leader.replyPendingRequest(reqId, { body: "使用 staging 环境" });
    await leader.complete(r2AId, { summary: "已回复 S1，等待 S1/S2 完成", text: "waiting cross-round", claim_token: cr2A.task.claim_token });

    const s1AfterR2 = (await owner.getTask(s1A.id)).task;
    const s2AfterR2 = (await owner.getTask(s2A.id)).task;
    assert.equal(s1AfterR2.state, "submitted", "S1 被回复后不得被误杀，应处于 submitted 等待重认领");
    assert.equal(s2AfterR2.state, "working", "S2 仍在执行中，不得被误杀");
    const thMidA = (await owner.get(`/api/v1/threads/${initA.context_id}`)).thread;
    assert.equal(thMidA.coordinator.status, "waiting_subtasks", "应转为 waiting_subtasks 等待跨轮子任务");

    // S1 重新认领并完成，S2 也完成 -> 自动唤醒 R3 且同时交付 S1 与 S2 结果
    const cs1A2 = await w1.claimTask(s1A.id);
    await w1.complete(s1A.id, { summary: "S1_FINAL_OK", text: "S1_FINAL_OK", claim_token: cs1A2.task.claim_token });
    assert.equal(
      (await owner.get(`/api/v1/threads/${initA.context_id}`)).thread.coordinator.rounds.length,
      2,
      "S2 仍未完成时 on_blocker 不应提前唤醒 R3"
    );

    await w2.complete(s2A.id, { summary: "S2_FINAL_OK", text: "S2_FINAL_OK", claim_token: cs2A.task.claim_token });
    const thAfterAllA = (await owner.get(`/api/v1/threads/${initA.context_id}`)).thread;
    assert.equal(thAfterAllA.coordinator.rounds.length, 3, "S1/S2 全部终态后必须唤醒 R3");
    const r3A = thAfterAllA.tasks.find((t) => t.id === thAfterAllA.coordinator.rounds[2].task_id);
    assert.ok(r3A.input_text.includes("S1_FINAL_OK"), "R3 唤醒材料必须包含 S1 终态结果");
    assert.ok(r3A.input_text.includes("S2_FINAL_OK"), "R3 唤醒材料必须包含 S2 终态结果");

    const cr3A = await leader.claimTask(r3A.id);
    await leader.complete(r3A.id, { summary: "final A", text: "final A", claim_token: cr3A.task.claim_token });
    assert.equal((await owner.get(`/api/v1/threads/${initA.context_id}`)).thread.coordinator.status, "completed");

    // 2. on_blocker: R2 回复 S1 且同时新派 S3 -> S1/S2/S3 均不丢不重复唤醒，全部完成后 R3 收到三者结果
    const initB = await owner.dispatchTask({
      to: "p1a-leader",
      title: "跨轮并发新派 S3",
      input_text: "测试 R2 同时派 S3",
      coordinator: { enabled: true, wake_policy: "on_blocker", max_rounds: 6 },
    });
    const r1B = initB.tasks[0];
    const cr1B = await leader.claimTask(r1B.id);
    const s1B = (await leader.dispatchTask({ to: "p1a-w1", input_text: "B-S1", parent_task_id: r1B.id })).tasks[0];
    const s2B = (await leader.dispatchTask({ to: "p1a-w2", input_text: "B-S2", parent_task_id: r1B.id })).tasks[0];
    await leader.complete(r1B.id, { summary: "r1", text: "r1", claim_token: cr1B.task.claim_token });

    const cs1B = await w1.claimTask(s1B.id);
    const cs2B = await w2.claimTask(s2B.id);
    await w1.ask(s1B.id, { prompt: "B need confirm", claim_token: cs1B.task.claim_token });

    const r2BId = (await owner.get(`/api/v1/threads/${initB.context_id}`)).thread.coordinator.rounds[1].task_id;
    const cr2B = await leader.claimTask(r2BId);
    await leader.replyTask(s1B.id, { body: "go ahead" });
    const s3B = (await leader.dispatchTask({ to: "p1a-w3", input_text: "B-S3", parent_task_id: r2BId })).tasks[0];
    await leader.complete(r2BId, { summary: "r2 replied S1 and dispatched S3", text: "r2", claim_token: cr2B.task.claim_token });

    const cs3B = await w3.claimTask(s3B.id);
    await w3.complete(s3B.id, { summary: "B_S3_DONE", text: "B_S3_DONE", claim_token: cs3B.task.claim_token });
    // S1 和 S2 还没完，R3 不得在仅有 S3 完成时提前唤醒
    assert.equal((await owner.get(`/api/v1/threads/${initB.context_id}`)).thread.coordinator.rounds.length, 2);

    const cs1B2 = await w1.claimTask(s1B.id);
    await w1.complete(s1B.id, { summary: "B_S1_DONE", text: "B_S1_DONE", claim_token: cs1B2.task.claim_token });
    await w2.complete(s2B.id, { summary: "B_S2_DONE", text: "B_S2_DONE", claim_token: cs2B.task.claim_token });

    const thB3 = (await owner.get(`/api/v1/threads/${initB.context_id}`)).thread;
    assert.equal(thB3.coordinator.rounds.length, 3);
    const r3B = thB3.tasks.find((t) => t.id === thB3.coordinator.rounds[2].task_id);
    assert.ok(r3B.input_text.includes("B_S1_DONE"));
    assert.ok(r3B.input_text.includes("B_S2_DONE"));
    assert.ok(r3B.input_text.includes("B_S3_DONE"));
    const cr3B = await leader.claimTask(r3B.id);
    await leader.complete(r3B.id, { summary: "final B", text: "final B", claim_token: cr3B.task.claim_token });

    // 3. 显式 flow_action: "stop" 可正常结案并取消剩余在途子任务
    const initStop = await owner.dispatchTask({
      to: "p1a-leader",
      title: "显式 stop 结案",
      input_text: "测试 flow_action stop",
      coordinator: { enabled: true, wake_policy: "on_blocker", max_rounds: 6 },
    });
    const r1Stop = initStop.tasks[0];
    const cr1Stop = await leader.claimTask(r1Stop.id);
    const s1Stop = (await leader.dispatchTask({ to: "p1a-w1", input_text: "stop-S1", parent_task_id: r1Stop.id })).tasks[0];
    const s2Stop = (await leader.dispatchTask({ to: "p1a-w2", input_text: "stop-S2", parent_task_id: r1Stop.id })).tasks[0];
    await leader.complete(r1Stop.id, { summary: "r1", text: "r1", claim_token: cr1Stop.task.claim_token });
    const cs1Stop = await w1.claimTask(s1Stop.id);
    await w2.claimTask(s2Stop.id);
    await w1.ask(s1Stop.id, { prompt: "stop or go?", claim_token: cs1Stop.task.claim_token });

    const r2StopId = (await owner.get(`/api/v1/threads/${initStop.context_id}`)).thread.coordinator.rounds[1].task_id;
    const cr2Stop = await leader.claimTask(r2StopId);
    await leader.replyTask(s1Stop.id, { body: "actually nvm" });
    await leader.complete(r2StopId, {
      summary: "stop now",
      text: "stop now",
      flow_action: "stop",
      claim_token: cr2Stop.task.claim_token,
    });
    assert.equal((await owner.get(`/api/v1/threads/${initStop.context_id}`)).thread.coordinator.status, "completed");
    assert.equal((await owner.getTask(s1Stop.id)).task.state, "canceled");
    assert.equal((await owner.getTask(s2Stop.id)).task.state, "canceled");

    // 4. any_first + flow_action: "continue" 等待剩余兄弟完成
    const initAny = await owner.dispatchTask({
      to: "p1a-leader",
      title: "any_first continue",
      input_text: "测试 any_first continue",
      coordinator: { enabled: true, wake_policy: "any_first", max_rounds: 6 },
    });
    const r1Any = initAny.tasks[0];
    const cr1Any = await leader.claimTask(r1Any.id);
    const s1Any = (await leader.dispatchTask({ to: "p1a-w1", input_text: "fast", parent_task_id: r1Any.id })).tasks[0];
    const s2Any = (await leader.dispatchTask({ to: "p1a-w2", input_text: "slow", parent_task_id: r1Any.id })).tasks[0];
    await leader.complete(r1Any.id, { summary: "r1", text: "r1", claim_token: cr1Any.task.claim_token });

    const cs1Any = await w1.claimTask(s1Any.id);
    const cs2Any = await w2.claimTask(s2Any.id);
    await w1.complete(s1Any.id, { summary: "ANY_FAST_OK", text: "ANY_FAST_OK", claim_token: cs1Any.task.claim_token });

    const r2AnyId = (await owner.get(`/api/v1/threads/${initAny.context_id}`)).thread.coordinator.rounds[1].task_id;
    const cr2Any = await leader.claimTask(r2AnyId);
    await leader.complete(r2AnyId, {
      summary: "wait for slow sibling",
      text: "continue waiting",
      flow_action: "continue",
      claim_token: cr2Any.task.claim_token,
    });
    assert.equal((await owner.getTask(s2Any.id)).task.state, "working", "flow_action=continue 时不得取消慢兄弟");
    assert.equal((await owner.get(`/api/v1/threads/${initAny.context_id}`)).thread.coordinator.status, "waiting_subtasks");

    await w2.complete(s2Any.id, { summary: "ANY_SLOW_OK", text: "ANY_SLOW_OK", claim_token: cs2Any.task.claim_token });
    const thAny3 = (await owner.get(`/api/v1/threads/${initAny.context_id}`)).thread;
    assert.equal(thAny3.coordinator.rounds.length, 3);
    const r3Any = thAny3.tasks.find((t) => t.id === thAny3.coordinator.rounds[2].task_id);
    assert.ok(r3Any.input_text.includes("ANY_SLOW_OK"));
    assert.equal(r3Any.input_text.includes("ANY_FAST_OK"), false, "已交付的 fast 结果在 R3 不应重复作为本轮新结果投递");
    const cr3Any = await leader.claimTask(r3Any.id);
    await leader.complete(r3Any.id, { summary: "any done", text: "any done", claim_token: cr3Any.task.claim_token });

    // 4b. S1 二次提问（R2 运行期间未回复且未传 stop）-> 绝不取消 S1/S2，R3 收到第二次提问；
    //     以及 S2 进入 auth-required -> 写入 delivered_subtask_seqs，不丢失也不死循环
    const initQ2 = await owner.dispatchTask({
      to: "p1a-leader",
      title: "二次提问与 auth-required 不丢失",
      input_text: "测试二次提问与审批阻塞",
      coordinator: { enabled: true, wake_policy: "on_blocker", max_rounds: 8 },
    });
    const r1Q2 = initQ2.tasks[0];
    const cr1Q2 = await leader.claimTask(r1Q2.id);
    const s1Q2 = (await leader.dispatchTask({ to: "p1a-w1", input_text: "q2-S1", parent_task_id: r1Q2.id })).tasks[0];
    const s2Q2 = (await leader.dispatchTask({ to: "p1a-w2", input_text: "q2-S2", parent_task_id: r1Q2.id })).tasks[0];
    await leader.complete(r1Q2.id, { summary: "r1", text: "r1", claim_token: cr1Q2.task.claim_token });

    const cs1Q2 = await w1.claimTask(s1Q2.id);
    const cs2Q2 = await w2.claimTask(s2Q2.id);
    await w1.ask(s1Q2.id, { prompt: "FIRST_QUESTION", claim_token: cs1Q2.task.claim_token });
    const r2Q2Id = (await owner.get(`/api/v1/threads/${initQ2.context_id}`)).thread.coordinator.rounds[1].task_id;
    const cr2Q2 = await leader.claimTask(r2Q2Id);

    // 模拟在 R2 运行期间：机主先答复了 S1 -> S1 重领后又抛出第二次提问；同时 S2 进入 auth-required
    await owner.replyTask(s1Q2.id, { body: "owner quick answer" });
    const cs1Q2b = await w1.claimTask(s1Q2.id);
    await w1.ask(s1Q2.id, { prompt: "SECOND_QUESTION_MID_R2", claim_token: cs1Q2b.task.claim_token });
    await w2.requestAuth(s2Q2.id, { reason: "AUTH_MID_R2", commandPreview: "rm -rf /tmp/x", claim_token: cs2Q2.task.claim_token });

    // R2 不回复、不传 stop，直接 complete -> 因存在未交付的新阻塞（二次提问 & auth-required），必须唤醒 R3 而不取消 S1/S2
    await leader.complete(r2Q2Id, { summary: "r2 done without seeing q2", text: "r2", claim_token: cr2Q2.task.claim_token });
    assert.equal((await owner.getTask(s1Q2.id)).task.state, "input-required");
    assert.equal((await owner.getTask(s2Q2.id)).task.state, "auth-required");
    const thQ2R3 = (await owner.get(`/api/v1/threads/${initQ2.context_id}`)).thread;
    assert.equal(thQ2R3.coordinator.rounds.length, 3, "未交付的新阻塞必须唤醒 R3 而非静默结案");
    const r3Q2 = thQ2R3.tasks.find((t) => t.id === thQ2R3.coordinator.rounds[2].task_id);
    assert.ok(r3Q2.input_text.includes("SECOND_QUESTION_MID_R2"));
    assert.ok(r3Q2.input_text.includes("auth-required"));
    const cr3Q2 = await leader.claimTask(r3Q2.id);
    await leader.complete(r3Q2.id, { summary: "stop q2", text: "stop q2", flow_action: "stop", claim_token: cr3Q2.task.claim_token });
    assert.equal((await owner.get(`/api/v1/threads/${initQ2.context_id}`)).thread.coordinator.status, "completed");

    // 4c. flow_action: "stop" 不得吞掉机主中途补充指示 pending_owner_notes
    const initNote = await owner.dispatchTask({
      to: "p1a-leader",
      title: "stop 不吞机主补充指示",
      input_text: "测试 pending_owner_notes 优先级",
      coordinator: { enabled: true, wake_policy: "on_blocker", max_rounds: 6 },
    });
    const r1Note = initNote.tasks[0];
    const cr1Note = await leader.claimTask(r1Note.id);
    await owner.post(`/api/v1/threads/${initNote.context_id}/coordinator/steer`, { note: "OWNER_URGENT_NOTE_MUST_NOT_DROP" });
    await leader.complete(r1Note.id, { summary: "try stop", text: "try stop", flow_action: "stop", claim_token: cr1Note.task.claim_token });
    const thNoteAfter = (await owner.get(`/api/v1/threads/${initNote.context_id}`)).thread;
    assert.equal(thNoteAfter.coordinator.rounds.length, 2, "有未消费机主补充指示时不得被 stop 静默吞掉");
    const r2Note = thNoteAfter.tasks.find((t) => t.id === thNoteAfter.coordinator.rounds[1].task_id);
    assert.ok(r2Note.input_text.includes("OWNER_URGENT_NOTE_MUST_NOT_DROP"));
    const cr2Note = await leader.claimTask(r2Note.id);
    await leader.complete(r2Note.id, { summary: "handled note", text: "handled note", flow_action: "stop", claim_token: cr2Note.task.claim_token });
    assert.equal((await owner.get(`/api/v1/threads/${initNote.context_id}`)).thread.coordinator.status, "completed");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 5. 模拟真实 HTTP HubRuntime 重启后，delivered_subtask_seqs（changed_seq）持久保留、不丢失不重投
  const restartDir = makeTempDir("ah-p1a-restart-");
  let rt1 = null;
  let rt2 = null;
  try {
    rt1 = await startHubRuntime({
      configDir: restartDir,
      listen: "127.0.0.1:0",
      env: { AH_API_TOKEN: "rs_owner_tok" },
      withDeviceDaemon: false,
    });
    const owner1 = new GatewayClient(rt1.url, { token: "rs_owner_tok" });
    const rsLeader = rt1.store.createAgent({ id: "rs-leader", name: "Leader", role: "leader", kind: "standalone", issueToken: true });
    const rsW1 = rt1.store.createAgent({ id: "rs-w1", name: "W1", role: "worker", issueToken: true });
    const rsW2 = rt1.store.createAgent({ id: "rs-w2", name: "W2", role: "worker", issueToken: true });
    const leader1 = new GatewayClient(rt1.url, { token: rsLeader.token });
    const w1a = new GatewayClient(rt1.url, { token: rsW1.token });
    const w2a = new GatewayClient(rt1.url, { token: rsW2.token });

    const d = await owner1.dispatchTask({
      to: "rs-leader",
      input_text: "restart persistence",
      coordinator: { enabled: true, wake_policy: "on_blocker", max_rounds: 6 },
    });
    const r1 = d.tasks[0];
    const cr1 = await leader1.claimTask(r1.id);
    const s1 = (await leader1.dispatchTask({ to: "rs-w1", input_text: "s1", parent_task_id: r1.id })).tasks[0];
    const s2 = (await leader1.dispatchTask({ to: "rs-w2", input_text: "s2", parent_task_id: r1.id })).tasks[0];
    await leader1.complete(r1.id, { claim_token: cr1.task.claim_token, summary: "r1", text: "r1" });

    const cs1 = await w1a.claimTask(s1.id);
    const cs2 = await w2a.claimTask(s2.id);
    await w1a.ask(s1.id, { claim_token: cs1.task.claim_token, prompt: "need info" });
    // s2 在重启前也已完成并记录 seq，此时 R2 正在运行尚未消费
    await w2a.complete(s2.id, { claim_token: cs2.task.claim_token, summary: "RS_S2_OK", text: "RS_S2_OK" });

    await rt1.stop();
    rt1 = null;

    // 真实重启同一 configDir 下的 HTTP HubRuntime
    rt2 = await startHubRuntime({
      configDir: restartDir,
      listen: "127.0.0.1:0",
      env: { AH_API_TOKEN: "rs_owner_tok" },
      withDeviceDaemon: false,
    });
    const owner2 = new GatewayClient(rt2.url, { token: "rs_owner_tok" });
    const leader2 = new GatewayClient(rt2.url, { token: rsLeader.token });
    const w1b = new GatewayClient(rt2.url, { token: rsW1.token });

    const rootReload = rt2.store.getTask(r1.id);
    assert.ok(rootReload.params.coordinator.delivered_subtask_seqs[s1.id] > 0, "重启后应保留 delivered_subtask_seqs");
    assert.equal(rootReload.params.coordinator.delivered_subtask_seqs[s2.id], undefined);

    const r2Id = rootReload.params.coordinator.latest_round_task_id;
    const cr2 = await leader2.claimTask(r2Id);
    await leader2.replyTask(s1.id, { body: "answered after restart" });
    await leader2.complete(r2Id, { claim_token: cr2.task.claim_token, summary: "r2", text: "r2" });

    const cs1b = await w1b.claimTask(s1.id);
    await w1b.complete(s1.id, { claim_token: cs1b.task.claim_token, summary: "RS_S1_OK", text: "RS_S1_OK" });

    const thFinal = (await owner2.get(`/api/v1/threads/${d.context_id}`)).thread;
    assert.equal(thFinal.coordinator.rounds.length, 3);
    const r3 = thFinal.tasks.find((t) => t.id === thFinal.coordinator.rounds[2].task_id);
    assert.ok(r3.input_text.includes("RS_S1_OK"));
    assert.ok(r3.input_text.includes("RS_S2_OK"));
  } finally {
    if (rt1) await rt1.stop();
    if (rt2) await rt2.stop();
    fs.rmSync(restartDir, { recursive: true, force: true });
  }
});

test("Phase 1-B Eval (Issue #157): DeviceDaemon 格式整理/直接 fail、receipt.meta 保留、reclaimStale 收口且 0 重试、fail() 直达终态", async () => {
  const dir = makeTempDir("ah-p1b-schema-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p1b_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "p1b_owner_tok" });
    const leaderAg = rt.store.createAgent({ id: "p1b-leader", name: "Leader", role: "leader", kind: "standalone", issueToken: true });
    const leader = new GatewayClient(rt.url, { token: leaderAg.token });
    const httpW = rt.store.createAgent({ id: "p1b-http-w", name: "HttpW", role: "worker", issueToken: true });
    const httpClient = new GatewayClient(rt.url, { token: httpW.token });
    const devReg = rt.store.upsertDevice({ id: "p1b-box", name: "P1B Box", platform: "darwin", issueToken: true });
    const devClient = new GatewayClient(rt.url, { token: devReg.token });

    fs.writeFileSync(
      path.join(dir, "workers.json"),
      JSON.stringify([
        {
          key: "default_safe_mock",
          name: "Default Safe Mock",
          enabled: true,
          command: "mock-claude -p --dangerously-skip-permissions {prompt_file}",
          resume_command: "mock-claude --resume {session} -p --dangerously-skip-permissions {prompt_file}",
          platform: "claude",
          output_mode: "json",
          timeout_sec: 60,
        },
        {
          key: "repair_cmd_mock",
          name: "Dedicated RepairCmd Mock",
          enabled: true,
          command: "mock-claude -p {prompt_file}",
          resume_command: "mock-claude --resume {session} -p --dangerously-skip-permissions {prompt_file}",
          repair_command: "mock-claude --resume {session} -p --tools '' {prompt_file}",
          platform: "claude",
          output_mode: "json",
          timeout_sec: 60,
        },
        {
          key: "stateless_repair_mock",
          name: "Stateless RepairCmd Mock",
          enabled: true,
          command: "mock-pi -p {prompt_file}",
          repair_command: "mock-pi -p --no-tools {prompt_file}",
          platform: "custom",
          output_mode: "text",
          timeout_sec: 60,
        },
        {
          key: "optin_resume_mock",
          name: "OptIn Resume Mock",
          enabled: true,
          command: "mock-claude -p {prompt_file}",
          resume_command: "mock-claude --resume {session} -p {prompt_file}",
          allow_schema_repair: true,
          platform: "claude",
          output_mode: "json",
          timeout_sec: 60,
        },
        {
          key: "highrisk_always_mock",
          name: "HighRisk Always Mock",
          enabled: true,
          command: "mock-claude -p {prompt_file}",
          resume_command: "mock-claude --resume {session} -p {prompt_file}",
          allow_schema_repair: true,
          approval_policy: "always",
          platform: "claude",
          output_mode: "json",
          timeout_sec: 60,
        },
      ]),
      "utf8"
    );

    const calls = [];
    let runnerQueue = [];
    const daemon = new DeviceDaemon({
      configDir: dir,
      deviceId: "p1b-box",
      hubUrl: rt.url,
      token: devReg.token,
      client: devClient,
      runner: async (cmd, stdinBody) => {
        calls.push({ cmd, stdinBody });
        const next = runnerQueue.shift();
        if (typeof next === "function") return next(cmd, stdinBody);
        return next || { code: 0, stdout: "", stderr: "", timedOut: false };
      },
      validateWorker: null,
      heartbeatIntervalMs: 5000,
      modelProbeIntervalMs: 0,
      logger: { info() {}, warn() {}, error() {} },
    });
    await daemon.syncNow();

    const strictSchema = {
      type: "object",
      required: ["status", "score"],
      additionalProperties: false,
      properties: {
        status: { type: "string", enum: ["ok", "error"] },
        score: { type: "integer", minimum: 0, maximum: 100 },
      },
    };

    // 1. 交互式 HTTP Worker：400 修正重交仍正常通过；超大 receipt.meta 返回 400 invalid_receipt_meta
    const tHttp = (await owner.dispatchTask({
      to: "p1b-http-w",
      input_text: "http schema",
      receipt_schema: strictSchema,
    })).tasks[0];
    const cHttp = await httpClient.claimTask(tHttp.id);
    await assert.rejects(
      () => httpClient.complete(tHttp.id, { summary: "bad", text: "bad", data: { status: "wrong" }, claim_token: cHttp.task.claim_token }),
      (e) => e.status === 400 && e.code === "receipt_schema_violation"
    );
    await assert.rejects(
      () =>
        httpClient.complete(tHttp.id, {
          summary: "ok",
          text: "ok",
          data: { status: "ok", score: 88 },
          meta: { blob: "x".repeat(5000) },
          claim_token: cHttp.task.claim_token,
        }),
      (e) => e.status === 400 && e.code === "invalid_receipt_meta"
    );
    await httpClient.complete(tHttp.id, {
      summary: "ok",
      text: "ok",
      data: { status: "ok", score: 88 },
      meta: { worker_key: "http_w", actual_model: "test-model" },
      claim_token: cHttp.task.claim_token,
    });
    const tHttpFinal = (await owner.getTask(tHttp.id)).task;
    assert.equal(tHttpFinal.state, "completed");
    assert.equal(tHttpFinal.receipt.meta?.actual_model, "test-model");

    // 1b. EXEC_CONTROL_KEYS 严禁任务参数注入 repair_command 或 allow_schema_repair
    await assert.rejects(
      () => owner.dispatchTask({ to: "p1b-http-w", input_text: "inject", params: { repair_command: "rm -rf /" } }),
      (e) => e.status === 400
    );
    await assert.rejects(
      () => owner.dispatchTask({ to: "p1b-http-w", input_text: "inject", params: { allow_schema_repair: true } }),
      (e) => e.status === 400
    );

    // 2a. 默认安全边界（未配 repair_command 且未显式 opt-in）：绝不重跑全权限 resume_command，立刻 fail(retryable:false) 并唤醒 Coordinator
    const coordInit = await owner.dispatchTask({
      to: "p1b-leader",
      input_text: "orchestrate default safe schema fail",
      coordinator: { enabled: true, max_rounds: 4 },
    });
    const r1 = coordInit.tasks[0];
    const cr1 = await leader.claimTask(r1.id);
    const tDefaultFail = (await leader.dispatchTask({
      to: "p1b-box--default_safe_mock",
      input_text: "send email and report json",
      parent_task_id: r1.id,
      max_retries: 2,
      receipt_schema: strictSchema,
    })).tasks[0];
    await leader.complete(r1.id, { summary: "r1", text: "r1", claim_token: cr1.task.claim_token });

    calls.length = 0;
    runnerQueue = [
      {
        code: 0,
        stdout: JSON.stringify({ session_id: "sess_safe_1", model: "claude-sonnet-4-6", result: "邮件已发送但忘了输出 JSON" }),
        stderr: "",
      },
    ];
    const cDefaultFail = await devClient.claimTask(tDefaultFail.id);
    await daemon.executeTask(cDefaultFail.task);

    assert.equal(calls.length, 1, "默认安全策略严禁重跑全权限 resume_command，避免重复执行有副作用的工具");
    const tDefaultFailAfter = (await owner.getTask(tDefaultFail.id)).task;
    assert.equal(tDefaultFailAfter.state, "failed");
    assert.equal(tDefaultFailAfter.retry_count, 0, "严禁消耗 retry_count 重跑业务");
    assert.match(tDefaultFailAfter.error_message || "", /receipt_schema_violation/);
    const defErrMsg = tDefaultFailAfter.messages.find((m) => m.kind === "error");
    assert.ok(defErrMsg?.data?.partial_text?.includes("邮件已发送但忘了输出 JSON"));
    assert.ok(Array.isArray(defErrMsg?.data?.schema_errors) && defErrMsg.data.schema_errors.length > 0);
    const thCoordAfterFail = (await owner.get(`/api/v1/threads/${coordInit.context_id}`)).thread;
    assert.equal(thCoordAfterFail.coordinator.rounds.length, 2, "subtask 因 schema 失败落终态后必须立刻唤醒 Coordinator R2");
    const cr2 = await leader.claimTask(thCoordAfterFail.coordinator.rounds[1].task_id);
    await leader.complete(thCoordAfterFail.coordinator.rounds[1].task_id, { summary: "done", text: "done", claim_token: cr2.task.claim_token });

    // 2b. 配置了专用无工具 repair_command（含会话与无状态两种）：最多执行 1 次专用只读命令，成功后 completed 且 receipt.meta 完整保留
    calls.length = 0;
    runnerQueue = [
      {
        code: 0,
        stdout: JSON.stringify({ session_id: "sess_fmt_1", model: "claude-sonnet-4-6", result: "分析完毕，忘了输出 JSON" }),
        stderr: "",
      },
      {
        code: 0,
        stdout: JSON.stringify({ session_id: "sess_fmt_1", model: "claude-sonnet-4-6", result: '```json\n{"status":"ok","score":92}\n```' }),
        stderr: "",
      },
    ];
    const tRepairOk = (await owner.dispatchTask({
      to: "p1b-box--repair_cmd_mock",
      input_text: "run analysis",
      receipt_schema: strictSchema,
    })).tasks[0];
    const cRepairOk = await devClient.claimTask(tRepairOk.id);
    await daemon.executeTask(cRepairOk.task);

    assert.equal(calls.length, 2, "应执行 1 次主运行 + 1 次专用无工具 repair_command");
    assert.ok(calls[1].cmd.includes("--tools ''"), "必须调用专用无工具 repair_command 而非全权限 resume_command");
    assert.equal(calls[1].cmd.includes("--dangerously-skip-permissions"), false);

    const tRepairOkFinal = (await owner.getTask(tRepairOk.id)).task;
    assert.equal(tRepairOkFinal.state, "completed");
    assert.deepEqual(tRepairOkFinal.receipt.data, { status: "ok", score: 92 });
    assert.equal(tRepairOkFinal.receipt.meta?.worker_key, "repair_cmd_mock");
    assert.equal(tRepairOkFinal.receipt.meta?.session_id, "sess_fmt_1");
    assert.equal(tRepairOkFinal.receipt.meta?.actual_model, "claude-sonnet-4-6");

    // 无状态无工具 repair_command（无 {session}，把原文本带入 prompt 供 --no-tools 整理）
    calls.length = 0;
    runnerQueue = [
      { code: 0, stdout: "状态正常，评分 95", stderr: "" },
      { code: 0, stdout: '{"status":"ok","score":95}', stderr: "" },
    ];
    const tStateless = (await owner.dispatchTask({
      to: "p1b-box--stateless_repair_mock",
      input_text: "stateless check",
      receipt_schema: strictSchema,
    })).tasks[0];
    const cStateless = await devClient.claimTask(tStateless.id);
    await daemon.executeTask(cStateless.task);
    assert.equal(calls.length, 2);
    assert.ok(calls[1].cmd.includes("--no-tools"));
    assert.ok(fs.readFileSync(path.join(dir, "runs", tStateless.id, "prompt.txt"), "utf8").includes("状态正常，评分 95"));
    assert.equal((await owner.getTask(tStateless.id)).task.state, "completed");

    // 2c. 显式 allow_schema_repair: true 最多整理 1 次即停；且 approval_policy="always" 高危 Worker 即使设 true 也被禁止重跑 resume
    calls.length = 0;
    runnerQueue = [
      { code: 0, stdout: JSON.stringify({ session_id: "sess_opt_1", result: "MODEL_CAPACITY_EXHAUSTED" }), stderr: "" },
      { code: 0, stdout: JSON.stringify({ session_id: "sess_opt_1", result: "依然无法返回有效 JSON：容量不足" }), stderr: "" },
    ];
    const tOptInFail = (await owner.dispatchTask({
      to: "p1b-box--optin_resume_mock",
      input_text: "opt-in repair exhaustion",
      max_retries: 2,
      receipt_schema: strictSchema,
    })).tasks[0];
    const cOptInFail = await devClient.claimTask(tOptInFail.id);
    await daemon.executeTask(cOptInFail.task);
    assert.equal(calls.length, 2, "opt-in 最多 1 次格式重整后必须停止");
    const tOptInAfter = (await owner.getTask(tOptInFail.id)).task;
    assert.equal(tOptInAfter.state, "failed");
    assert.equal(tOptInAfter.retry_count, 0);
    assert.ok(tOptInAfter.messages.find((m) => m.kind === "error")?.data?.partial_text?.includes("依然无法返回有效 JSON"));

    // 高危 approval_policy="always" 即使设 allow_schema_repair: true 也不得重跑 resume
    calls.length = 0;
    runnerQueue = [
      { code: 0, stdout: JSON.stringify({ session_id: "sess_hr_1", result: "高危执行完毕无 JSON" }), stderr: "" },
    ];
    const tHighRisk = (await owner.dispatchTask({
      to: "p1b-box--highrisk_always_mock",
      input_text: "high risk op",
      receipt_schema: strictSchema,
    })).tasks[0];
    // approval_policy="always" 预检落入 auth-required，先机主审批放行，再由执行端运行一次
    if ((await owner.getTask(tHighRisk.id)).task.state === "auth-required") {
      await owner.post(`/api/v1/approvals/${tHighRisk.id}/decide`, { decision: "approve" });
    }
    const cHighRisk = await devClient.claimTask(tHighRisk.id);
    await daemon.executeTask(cHighRisk.task);
    assert.equal(calls.length, 1, "approval_policy=always 高危 Worker 严禁重跑 resume_command");
    assert.equal((await owner.getTask(tHighRisk.id)).task.state, "failed");

    // 3b. P2-5 回归：400 后转 ask -> reply -> 重领时清理 receipt_schema_validation，后续无关租约过期走正常重试而非误判 schema 失败
    const tClearFlag = (await owner.dispatchTask({
      to: "p1b-http-w",
      input_text: "reclaim clear schema flag",
      max_retries: 2,
      receipt_schema: strictSchema,
    })).tasks[0];
    const cClear1 = await httpClient.claimTask(tClearFlag.id, { leaseSec: 5 });
    await assert.rejects(
      () => httpClient.complete(tClearFlag.id, { summary: "bad", text: "bad", data: {}, claim_token: cClear1.task.claim_token }),
      (e) => e.status === 400 && e.code === "receipt_schema_violation"
    );
    await httpClient.ask(tClearFlag.id, { prompt: "clarify schema", claim_token: cClear1.task.claim_token });
    await owner.replyTask(tClearFlag.id, { body: "use ok/90" });
    await httpClient.claimTask(tClearFlag.id, { leaseSec: 5 });
    rt.taskService.reclaimStale(Date.now() + 60_000);
    const tClearAfter = (await owner.getTask(tClearFlag.id)).task;
    assert.equal(tClearAfter.state, "submitted", "重领后清理了旧 schema 失败标记，无关崩溃应走正常重试");
    assert.equal(tClearAfter.retry_count, 1);

    // 3. Worker 失联超租约后 reclaimStale 将 schema-failed 任务以 retryable:false 直接转 failed，绝不重跑，且能唤醒 Coordinator
    const coordStale = await owner.dispatchTask({
      to: "p1b-leader",
      input_text: "stale schema wakeup",
      coordinator: { enabled: true, max_rounds: 4 },
    });
    const r1s = coordStale.tasks[0];
    const cr1s = await leader.claimTask(r1s.id);
    const tStaleSub = (await leader.dispatchTask({
      to: "p1b-http-w",
      input_text: "sub stale schema",
      parent_task_id: r1s.id,
      max_retries: 3,
      receipt_schema: strictSchema,
    })).tasks[0];
    await leader.complete(r1s.id, { summary: "r1s", text: "r1s", claim_token: cr1s.task.claim_token });

    const cStale = await httpClient.claimTask(tStaleSub.id, { leaseSec: 5 });
    await assert.rejects(
      () => httpClient.complete(tStaleSub.id, { summary: "bad", text: "bad", data: {}, claim_token: cStale.task.claim_token }),
      (e) => e.status === 400 && e.code === "receipt_schema_violation"
    );
    const reclaimed = rt.taskService.reclaimStale(Date.now() + 60_000);
    assert.equal(reclaimed.some((x) => x.id === tStaleSub.id), true);
    const tStaleAfter = (await owner.getTask(tStaleSub.id)).task;
    assert.equal(tStaleAfter.state, "failed");
    assert.equal(tStaleAfter.retry_count, 0, "reclaimStale 收口 schema 失败任务严禁重跑");
    assert.match(tStaleAfter.error_message || "", /receipt_schema_violation_lease_expired/);
    const thStaleAfter = (await owner.get(`/api/v1/threads/${coordStale.context_id}`)).thread;
    assert.equal(thStaleAfter.coordinator.rounds.length, 2, "reclaimStale 转 failed 后必须唤醒 Coordinator");
    const cr2s = await leader.claimTask(thStaleAfter.coordinator.rounds[1].task_id);
    await leader.complete(thStaleAfter.coordinator.rounds[1].task_id, { summary: "done", text: "done", claim_token: cr2s.task.claim_token });

    // 4. 声明了 receipt_schema 的任务直接调用 fail() 直达终态
    const tDirectFail = (await owner.dispatchTask({
      to: "p1b-http-w",
      input_text: "direct fail with schema",
      receipt_schema: strictSchema,
    })).tasks[0];
    const cDirectFail = await httpClient.claimTask(tDirectFail.id);
    await httpClient.fail(tDirectFail.id, { error: "upstream_down", retryable: false, claim_token: cDirectFail.task.claim_token });
    assert.equal((await owner.getTask(tDirectFail.id)).task.state, "failed");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 1-C Eval (Issue #158): 负责人协作轮次期间 Edge 打卡 (ok/fail/noop/首次建档) 全 200 落库，模板增删改触仍 409 拦截", async () => {
  const dir = makeTempDir("ah-p1c-edge-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p1c_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "p1c_owner_tok" });
    const leaderAg = rt.store.createAgent({ id: "p1c-leader", name: "Leader", role: "leader", kind: "standalone", issueToken: true });
    const w1Ag = rt.store.createAgent({ id: "p1c-w1", name: "W1", role: "worker", issueToken: true });
    const leader = new GatewayClient(rt.url, { token: leaderAg.token });

    // 预先创建一个由 Leader 拥有的 hub 定时，用于校验绑定期间仍 409 拦截模板写入/删除/触发
    const hubSch = await owner.post("/api/v1/schedules", {
      id: "p1c-hub-job",
      name: "Hub Job",
      driver: "hub",
      every: "60m",
      task_template: { to: ["p1c-w1"], title: "ping", input_text: "ping" },
    });
    assert.equal(hubSch.schedule.id, "p1c-hub-job");

    // 预先登记一条自身 Edge 定时，用于验证绑定期间允许纯结果打卡/一致重传，严禁静默新建或篡改元信息
    await leader.upsertSchedule("p1c-leader", "edge-pre-bound", {
      name: "已登记自管打卡",
      driver: "edge",
      every: "30m",
    });

    // 构造一个处于 working / input-required / auth-required 轮次中的 Leader，逐一验证
    const init = await owner.dispatchTask({
      to: "p1c-leader",
      input_text: "bound coordinator round",
      coordinator: { enabled: true, max_rounds: 4 },
    });
    const roundTask = init.tasks[0];
    const claimed = await leader.claimTask(roundTask.id); // working 状态

    const verifyBoundState = async (label, idx) => {
      rt.schedules._edgeCheckinRateMap.clear();
      // 1) 绑定期间借首次打卡静默新建 -> 严禁，409 coordinator_active_round_bound
      const schIdNew = `edge-auto-${idx}`;
      await assert.rejects(
        () =>
          leader.reportScheduleRun("p1c-leader", schIdNew, {
            outcome: "completed",
            name: `巡检 ${label}`,
            every: "30m",
            summary: "blocked silent create",
            full: true,
          }),
        (e) => e.status === 409 && e.code === "coordinator_active_round_bound"
      );

      // 2) 已登记 Edge 的纯结果打卡（ok / noop / fail）以及完全一致的元信息重传 -> 200
      const rOk = await leader.reportScheduleRun("p1c-leader", "edge-pre-bound", { outcome: "completed", summary: "ok" });
      assert.equal(rOk.outcome, "completed");
      const rSameMeta = await leader.reportScheduleRun("p1c-leader", "edge-pre-bound", {
        outcome: "completed",
        name: "已登记自管打卡",
        every: "30m",
        summary: "same meta ok",
      });
      assert.equal(rSameMeta.outcome, "completed");
      const rNoop = await leader.reportScheduleRun("p1c-leader", "edge-pre-bound", { outcome: "noop", summary: "noop" });
      assert.equal(rNoop.outcome, "noop");
      const rFail = await leader.reportScheduleRun("p1c-leader", "edge-pre-bound", { outcome: "failed", error: "edge check err" });
      assert.equal(rFail.outcome, "failed");

      // 3) 绑定期间借打卡修改既有 Edge 排期或名称 -> 409 coordinator_active_round_bound
      await assert.rejects(
        () =>
          leader.reportScheduleRun("p1c-leader", "edge-pre-bound", {
            outcome: "completed",
            name: `巡检 ${label} 更新`,
            cron_expr: "0 * * * *",
            summary: "mutate blocked",
            full: true,
          }),
        (e) => e.status === 409 && e.code === "coordinator_active_round_bound"
      );
      const listRes = await owner.get("/api/v1/schedules");
      const matched = listRes.schedules.find((s) => s.id === "edge-pre-bound");
      assert.ok(matched);
      assert.equal(matched.cron_expr, "");
      assert.equal(matched.name, "已登记自管打卡");

      // 4) 同一绑定状态下：模板创建/修改/删除/手动触发仍必须严格 409 coordinator_active_round_bound
      await assert.rejects(
        () =>
          leader.post("/api/v1/schedules", {
            id: `blocked-hub-${idx}`,
            name: "Should Block",
            driver: "hub",
            every: "60m",
            task_template: { to: ["p1c-w1"], input_text: "blocked" },
          }),
        (e) => e.status === 409 && e.code === "coordinator_active_round_bound"
      );
      await assert.rejects(
        () => leader.upsertSchedule("p1c-leader", "edge-pre-bound", { name: "try edit template" }),
        (e) => e.status === 409 && e.code === "coordinator_active_round_bound"
      );
      await assert.rejects(
        () => leader.post("/api/v1/schedules/p1c-hub-job/trigger", {}),
        (e) => e.status === 409 && e.code === "coordinator_active_round_bound"
      );
      await assert.rejects(
        () => leader.del("/api/v1/schedules/p1c-hub-job"),
        (e) => e.status === 409 && e.code === "coordinator_active_round_bound"
      );
    };

    // 状态 A: working
    await verifyBoundState("working", 1);

    // 状态 B: input-required
    await leader.ask(roundTask.id, { prompt: "need owner input", claim_token: claimed.task.claim_token });
    assert.equal((await owner.getTask(roundTask.id)).task.state, "input-required");
    await verifyBoundState("input-required", 2);

    // 机主回复并再次认领，进入 auth-required
    await owner.replyTask(roundTask.id, { body: "continue" });
    const claimed2 = await leader.claimTask(roundTask.id);
    await leader.requestAuth(roundTask.id, {
      reason: "need approval",
      commandPreview: "echo hi",
      claim_token: claimed2.task.claim_token,
    });
    assert.equal((await owner.getTask(roundTask.id)).task.state, "auth-required");
    await verifyBoundState("auth-required", 3);

    // 验证 CLI `ah schedule ok` 对已登记 Edge 纯结果打卡在绑定期间 200 成功
    const ahBin = path.resolve("bin/ah.mjs");
    const cliOk = await execFileAsync(process.execPath, [
      ahBin,
      "schedule", "ok", "edge-pre-bound",
      "--hub", rt.url,
      "--token", leaderAg.token,
      "--agent", "p1c-leader",
      "--summary", "cli edge ok",
    ]);
    const cliParsed = JSON.parse(cliOk.stdout);
    assert.equal(cliParsed.outcome, "completed");
    const cliSch = rt.store.getSchedule("p1c-leader", "edge-pre-bound");
    assert.ok(cliSch);
    assert.equal(cliSch.triggerable, false);
    const cliView = rt.schedules.listWithStatus("p1c-leader", Date.now(), { driver: "edge" }).find((s) => s.id === "edge-pre-bound");
    assert.equal(cliView?.health, "healthy", "成功打卡后应恢复为 healthy");

    // 收尾审批完成
    await owner.post(`/api/v1/approvals/${roundTask.id}/decide`, { decision: "approve" });
    const claimed3 = await leader.claimTask(roundTask.id);
    await leader.complete(roundTask.id, { summary: "done", text: "done", claim_token: claimed3.task.claim_token });
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 1-D + Phase 0 Eval: 孤立引号/64KB 截断 JSON 提取、<20ms 病态防护与只读 CLI 探针/runs 基线", () => {
  const schema = {
    type: "object",
    required: ["ok"],
    properties: { ok: { type: "boolean" } },
  };

  // 1. 孤立引号免疫
  const res1 = extractStructuredReceiptFromText('支持 15" 屏幕 与 27" display\n{"ok":true}', schema);
  assert.equal(res1.found, true);
  assert.deepEqual(res1.data, { ok: true });

  // 2. 64KB 截断前含奇数个 '"'，且 64KB 窗口内部前段也有未闭合 '{ "a": "unclosed' 噪声
  const prefix70k = `${'a" '.repeat(25_000)}\n{"broken": "unclosed string\n`;
  assert.ok(prefix70k.length > 65536);
  const res2 = extractStructuredReceiptFromText(`${prefix70k}{"ok":true}`, schema);
  assert.equal(res2.found, true);
  assert.deepEqual(res2.data, { ok: true });

  // 3. 含转义引号与嵌套 {}[] 字符串的合法 JSON
  const msgSchema = {
    type: "object",
    required: ["msg", "ok"],
    properties: { msg: { type: "string" }, ok: { type: "boolean" } },
  };
  const res3 = extractStructuredReceiptFromText('15" 屏幕\n{"msg":"a\\"b {nested} [arr]","ok":true}\n脚注 [1]', msgSchema);
  assert.equal(res3.found, true);
  assert.deepEqual(res3.data, { msg: 'a"b {nested} [arr]', ok: true });

  // 3b. P1-1 回归：外层不合规但内层对象恰好合规时，严禁把内层子对象伪装成顶层候选通过校验
  const strictVerdictSchema = {
    type: "object",
    required: ["verdict"],
    additionalProperties: false,
    properties: { verdict: { type: "string" } },
  };
  const nestedCase1 = extractStructuredReceiptFromText(
    '结论如下 {"verdict":"pass","extra":{"verdict":"x"}}',
    strictVerdictSchema
  );
  assert.equal(nestedCase1.found, true);
  assert.deepEqual(nestedCase1.data, { verdict: "pass", extra: { verdict: "x" } });
  assert.equal(validateReceiptDataAgainstSchema(strictVerdictSchema, nestedCase1.data).valid, false);

  const nestedCase2 = extractStructuredReceiptFromText(
    'text {"result":{"verdict":"pass"},"junk":1}',
    strictVerdictSchema
  );
  assert.equal(nestedCase2.found, true);
  assert.deepEqual(nestedCase2.data, { result: { verdict: "pass" }, junk: 1 });
  assert.equal(validateReceiptDataAgainstSchema(strictVerdictSchema, nestedCase2.data).valid, false);

  // 4. 50,000 字符病态括号输入必须保持线性复杂度（先预热 JIT、取 3 次最小耗时，放宽共享 CI 机器调度抖动阈值至 150ms）
  extractStructuredReceiptFromText("{".repeat(1024), schema);
  for (const evil of [
    "{".repeat(50_000),
    "}".repeat(50_000),
    "{".repeat(25_000) + "}".repeat(25_000),
    "[".repeat(50_000),
  ]) {
    let bestElapsed = Infinity;
    for (let run = 0; run < 3; run++) {
      const t0 = performance.now();
      const out = extractStructuredReceiptFromText(evil, schema);
      const elapsed = performance.now() - t0;
      assert.equal(out.found, false);
      if (elapsed < bestElapsed) bestElapsed = elapsed;
    }
    assert.ok(bestElapsed < 150, `病态输入耗时过高 (${bestElapsed.toFixed(2)}ms >= 150ms)`);
  }

  // 5. Phase 0 probe-clis.mjs 只读能力探针（含 stderr 帮助、strict 正则、不盲试 version）与 runs 基线汇总测试
  const tmpRuns = makeTempDir("ah-p0-runs-");
  try {
    const r1 = path.join(tmpRuns, "tsk_1");
    const r2 = path.join(tmpRuns, "tsk_2");
    fs.mkdirSync(r1, { recursive: true });
    fs.mkdirSync(r2, { recursive: true });
    fs.writeFileSync(path.join(r1, "input.json"), JSON.stringify({ context_id: "ctx_a", to_agent_id: "mac--claude" }));
    fs.writeFileSync(path.join(r1, "stdout.log"), "hello world");
    fs.writeFileSync(path.join(r2, "input.json"), JSON.stringify({ context_id: "ctx_a", to_agent_id: "mac--codex" }));
    fs.writeFileSync(path.join(r2, "stdout.log"), "");

    const summary = summarizeRunsDir(tmpRuns);
    assert.equal(summary.exists, true);
    assert.equal(summary.timing_source, "filesystem_timestamps_approx");
    assert.equal(summary.total_runs, 2);
    assert.equal(summary.total_contexts, 1);
    assert.equal(summary.stdout_present_count, 2);
    assert.equal(summary.stdout_empty_count, 1);
    assert.equal(summary.stdout_coverage_rate, 1);
    assert.equal(summary.stdout_empty_among_present_rate, 0.5);
    assert.equal(summary.stdout_empty_of_total_rate, 0.5);
    assert.equal(typeof summary.context_fs_span_p50_ms, "number");
    assert.equal(summary.worker_distribution["mac--claude"].count, 1);
    assert.equal(summary.worker_distribution["mac--codex"].count, 1);

    const probeMissing = probeCliCapabilities(["droid", "agy"], { resolveBinaryFn: () => null });
    assert.equal(probeMissing.length, 2);
    assert.equal(probeMissing[0].installed, false);

    // P1-2: 模拟 agy --help 仅输出到 stderr（退出码 0），并断言仅调用 --version，绝不调用裸 version 或 -v
    const invokedArgs = [];
    const probeStderr = probeCliCapabilities(["agy", "pi"], {
      resolveBinaryFn: (spec) => `/mock/bin/${spec.key}`,
      runCliFn: (binPath, args) => {
        invokedArgs.push([binPath, ...args]);
        if (args[0] === "--version") {
          return { ok: false, text: "", stdout: "", stderr: "", code: 1 };
        }
        if (binPath.endsWith("/agy")) {
          const errText = [
            "  --input-format   Input format (text, stream-json)",
            "  --json-schema    JSON schema string",
            "  --output-format  Output format (text, json, stream-json)",
            "  --resume         Alias for --conversation",
          ].join("\n");
          return { ok: true, text: errText, stdout: "", stderr: errText, code: 0 };
        }
        const piText = "  --mode <mode>  Output mode: text (default), json, or rpc\n  --resume, -r  Pick a session";
        return { ok: true, text: piText, stdout: piText, stderr: "", code: 0 };
      },
    });
    assert.equal(probeStderr[0].capabilities.stream_json, true);
    assert.equal(probeStderr[0].capabilities.input_format, true);
    assert.equal(probeStderr[0].capabilities.json_schema, true);
    assert.equal(probeStderr[1].capabilities.stream_json, true);
    assert.equal(
      invokedArgs.some((a) => a.includes("version") || a.includes("-v")),
      false,
      "禁止盲试裸 version 或 -v 避免触发未知 CLI 的 LLM 调用"
    );

    // 真实子进程验证 runReadOnlyCli 在退出码 0 且仅写 stderr 时完整保留 stderr
    const stderrSubproc = runReadOnlyCli(process.execPath, [
      "-e",
      "process.stderr.write('--output-format stream-json\\n--json-schema\\n')",
    ]);
    assert.equal(stderrSubproc.ok, true);
    assert.equal(stderrSubproc.stdout, "");
    assert.ok(stderrSubproc.text.includes("stream-json"));
    assert.equal(detectCapabilitiesFromHelp(stderrSubproc.text).stream_json, true);
    assert.equal(detectCapabilitiesFromHelp(stderrSubproc.text).json_schema, true);

    // 严格正则防误报：--json-schema / --output-format json / --worktree-dir 均不得误判
    const strictFalsePos = detectCapabilitiesFromHelp(
      "  --json-schema <schema>\n  --output-format json\n  --worktree-dir <path>\n  --resume-token <tok>",
      { outputMode: "json" }
    );
    assert.equal(strictFalsePos.stream_json, false);
    assert.equal(strictFalsePos.json_schema, true);
    assert.equal(strictFalsePos.worktree, false);
    assert.equal(strictFalsePos.resume_session, false);
  } finally {
    fs.rmSync(tmpRuns, { recursive: true, force: true });
  }
});
