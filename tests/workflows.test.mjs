import { pairTestDevice } from "./pair-fixture.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { controlKeysIn } from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { ExternalNotifier } from "../src/core/notifier.mjs";
import { WebhookDispatcher, signWebhookPayload } from "../src/core/webhooks.mjs";
import { generateToken, hashToken, HubStore } from "../src/store/db.mjs";

const execFileAsync = promisify(execFile);

function mintOAuthToken(store, actorId) {
  const client = store.createOAuthClient({ clientName: `WF-${actorId}`, redirectUris: ["http://127.0.0.1:9999/cb"] });
  const accessToken = generateToken("ah_oa_");
  const now = Date.now();
  store.createOAuthGrant({
    clientId: client.client_id,
    clientName: `WF-${actorId}`,
    actorId,
    accessTokenHash: hashToken(accessToken),
    accessTokenExpiresAt: now + 3600_000,
    refreshTokenHash: hashToken(generateToken("ah_or_")),
    refreshTokenExpiresAt: now + 86400_000,
    now,
  });
  return accessToken;
}

async function claimAndComplete(client, agentId, { summary, text, attachments = [] }) {
  const claimed = await client.claimNext(agentId);
  assert.ok(claimed.task, `${agentId} 应能认领到待办任务`);
  const done = await client.complete(claimed.task.id, {
    node_id: agentId,
    summary,
    text,
    attachments,
  });
  return { claimedTask: claimed.task, completedTask: done.task || done };
}

async function callMcp(baseUrl, token, body) {
  const resp = await fetch(`${baseUrl}/api/v1/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(body),
  });
  const text = await resp.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    const dataLine = text
      .split(/\r?\n/)
      .find((l) => l.startsWith("data:"));
    if (dataLine) parsed = JSON.parse(dataLine.slice(5).trim());
  }
  return { status: resp.status, json: parsed, raw: text };
}

async function getReviewRef(owner, runId, stepIndex) {
  const res = await owner.getWorkflow(runId);
  const st = res.run?.step_states?.[stepIndex];
  assert.equal(typeof st?.review_ref, "string", `步骤 ${stepIndex} 应返回 review_ref`);
  assert.ok(st.review_ref.length > 0, `步骤 ${stepIndex} 的 review_ref 不能为空`);
  return { ref: st.review_ref, state: st, run: res.run };
}

test("横向并行+自动汇总 (summarize_by) 与 >6000 字自动 .md 附件跨节点下载", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-sum-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "sum_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "sum_owner_tok" });
    const rA = await owner.post("/api/v1/agents", { id: "res-a", name: "调研 A", platform: "generic-http", summary: "中文资料" });
    const rB = await owner.post("/api/v1/agents", { id: "res-b", name: "调研 B", platform: "generic-http", summary: "英文资料" });
    const rSum = await owner.post("/api/v1/agents", { id: "muse-sum", name: "Muse 汇总", role: "leader", platform: "muse", summary: "汇总" });

    const clientA = new GatewayClient(rt.url, { token: rA.token });
    const clientB = new GatewayClient(rt.url, { token: rB.token });
    const clientSum = new GatewayClient(rt.url, { token: rSum.token });

    const dispatched = await owner.dispatchTask({
      to: ["res-a", "res-b"],
      title: "AI Agent 框架对比",
      input_text: "请调研 2026 年主流个人 Agent 中台方案。",
      summarize_by: "muse-sum",
      summarize_prompt: "对比两份结果并输出决策表。",
    });
    assert.equal(dispatched.tasks.length, 2);
    assert.ok(dispatched.workflow_run, "传入 summarize_by 应自动创建两步 workflow_run");
    const runId = dispatched.workflow_run.id;

    // 并行阶段未全部结束前，汇总者不得提前收到任务
    assert.equal((await clientSum.claimNext("muse-sum")).task, null);

    // 调研 A 上传一个附件并返回 >6000 字超长正文
    const upA = await clientA.post("/api/v1/files", {
      name: "source-a.txt",
      content: "Raw research evidence from A",
    });
    assert.equal(upA.ok, true);
    const longTextA = `调研 A 结论开头\n${"细节条目与数据论证。".repeat(700)}\n调研 A 结论结尾`;
    assert.ok(longTextA.length > 6000);

    await claimAndComplete(clientA, "res-a", {
      summary: "调研 A 完成",
      text: longTextA,
      attachments: [{ uri: upA.file.uri, name: upA.file.name }],
    });
    // A 完成但 B 未完成，汇总者仍不得提前触发
    assert.equal((await clientSum.claimNext("muse-sum")).task, null);

    await claimAndComplete(clientB, "res-b", {
      summary: "调研 B 完成",
      text: "调研 B 核心发现：强调 A2A 轻量接入与人工拍板确认。",
    });

    // B 完成后，中台 0-Token 自动将第 2 步派发给 muse-sum
    const sumClaim = await clientSum.claimNext("muse-sum");
    assert.ok(sumClaim.task, "并行节点全部完成后应自动派发给汇总者");
    assert.equal(sumClaim.task.context_id, dispatched.context_id);
    assert.match(sumClaim.task.input_text, /对比两份结果并输出决策表/);
    assert.match(sumClaim.task.input_text, /step_1_handoff\.md/);
    assert.ok(sumClaim.task.attachments.length >= 2, "汇总任务应同时携带调研 A 上传的附件与自动生成的 .md 交接附件");

    const handoffAtt = sumClaim.task.attachments.find((a) => a.name === "step_1_handoff.md");
    assert.ok(handoffAtt && handoffAtt.id);
    // 校验 Muse 可实际下载上游附件和自动生成的 .md 交接附件
    const dlOrig = await fetch(`${rt.url}/api/v1/files/${upA.file.id}`, {
      headers: { Authorization: `Bearer ${rSum.token}` },
    });
    assert.equal(dlOrig.status, 200);
    assert.equal(await dlOrig.text(), "Raw research evidence from A");

    const dlMd = await fetch(`${rt.url}/api/v1/files/${handoffAtt.id}`, {
      headers: { Authorization: `Bearer ${rSum.token}` },
    });
    assert.equal(dlMd.status, 200);
    const mdContent = await dlMd.text();
    assert.ok(mdContent.includes("调研 A 结论结尾") && mdContent.includes("调研 B 核心发现"));

    await clientSum.complete(sumClaim.task.id, {
      node_id: "muse-sum",
      summary: "汇总结论已出",
      text: "# 最终对比报告\n推荐采用极简步骤编排 + 人工确认门控。",
    });

    const runRes = await owner.getWorkflow(runId);
    assert.equal(runRes.run.status, "completed");
    assert.equal(runRes.workflow_run, undefined);
    assert.match(runRes.run.final_summary, /最终对比报告/);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("显式多步协作：confirm 权限边界、禁止跨步退回、当前步修改 (revise) 与全历史保留", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-fdev-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "fdev_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "fdev_owner_tok" });
    const cLead = await owner.post("/api/v1/agents", { id: "lead", name: "Muse", role: "leader", platform: "muse", summary: "总管" });
    const cPlan = await owner.post("/api/v1/agents", { id: "planner", name: "方案助手", platform: "generic-http", summary: "出方案" });
    const cCode = await owner.post("/api/v1/agents", { id: "coder", name: "编码助手", platform: "generic-http", summary: "写代码" });
    const cQa = await owner.post("/api/v1/agents", { id: "qa", name: "测试助手", platform: "generic-http", summary: "测功能" });

    const leaderClient = new GatewayClient(rt.url, { token: cLead.token });
    const planClient = new GatewayClient(rt.url, { token: cPlan.token });
    const codeClient = new GatewayClient(rt.url, { token: cCode.token });
    const qaClient = new GatewayClient(rt.url, { token: cQa.token });

    const started = await leaderClient.startWorkflow({
      goal_text: "新增导出报告按钮",
      steps: [
        { key: "plan", name: "方案", agents: ["planner"], instruction: "输出技术方案", confirm_after: true },
        { key: "code", name: "编码", agents: ["coder"], instruction: "按确认方案实现" },
        { key: "verify", name: "验收", agents: ["qa"], instruction: "独立测试与审查", confirm_after: true },
      ],
    });
    assert.equal(started.ok, true);
    const runId = started.workflow_run.id;
    const ctxId = started.context_id;
    assert.deepEqual(started.workflow_run.steps.map((s) => s.key), ["plan", "code", "verify"]);

    // 1) 方案完成 -> 进入 waiting_confirm
    await claimAndComplete(planClient, "planner", {
      summary: "方案：顶部新增导出按钮",
      text: "1. 添加按钮组件\n2. 导出 Markdown 文件",
    });

    const stateAtConfirm = await owner.get("/api/v1/state");
    assert.equal(stateAtConfirm.pending_confirms.length, 1);
    assert.equal(stateAtConfirm.pending_confirms[0].id, runId);

    const { ref: planRef, state: planStepState } = await getReviewRef(owner, runId, 0);
    assert.equal(planStepState.can_revise, true);

    // Leader 读取单流程时不得泄露机主操作标识 review_ref / can_revise
    const leaderView = await leaderClient.getWorkflow(runId);
    assert.equal(leaderView.run.step_states[0].review_ref, undefined);
    assert.equal(leaderView.run.step_states[0].can_revise, undefined);

    // 权限校验：Leader 不得代机主拍板确认或修改当前步
    await assert.rejects(
      () => leaderClient.confirmWorkflow(runId, { step_index: 0, review_ref: planRef, note: "越权批准" }),
      (err) => err.status === 403 || /仅机主|权限/.test(err.message)
    );
    await assert.rejects(
      () => leaderClient.reviseWorkflow(runId, { step_index: 0, review_ref: planRef, feedback: "越权修改" }),
      (err) => err.status === 403 || /仅机主|权限/.test(err.message)
    );
    await assert.rejects(
      () => leaderClient.post(`/api/v1/workflows/runs/${runId}/send-back`, { target_step_index: 0, feedback: "越权旧退回" }),
      (err) => err.status === 403
    );

    // 2) 机主拍板 -> 推进到编码实现
    const confirmedPlan = await owner.confirmWorkflow(runId, {
      step_index: 0,
      review_ref: planRef,
      note: "按钮放在右上角，兼容浅色主题",
    });
    assert.equal(confirmedPlan.workflow_run.status, "running");
    assert.equal(confirmedPlan.workflow_run.current_step_index, 1);

    const codeRound1 = await claimAndComplete(codeClient, "coder", {
      summary: "初版编码完成",
      text: "已修改 header.js 新增导出按钮。",
    });
    assert.match(codeRound1.claimedTask.input_text, /按钮放在右上角/);

    // 3) 独立验收测试完成后进入 verify waiting_confirm
    const verifyRound1 = await claimAndComplete(qaClient, "qa", {
      summary: "发现移动端换行问题",
      text: "问题：屏幕小于 480px 时导出按钮遮挡标题。",
    });
    assert.match(verifyRound1.claimedTask.input_text, /已修改 header\.js/);

    const { ref: verifyRef1, state: verifyState1, run: atVerifyGate } = await getReviewRef(owner, runId, 2);
    assert.equal(atVerifyGate.status, "waiting_confirm");
    assert.equal(atVerifyGate.current_step_index, 2);
    assert.equal(verifyState1.can_revise, true);

    // 旧跨步 /send-back 接口已下线返回 410，且不得改动状态或新增任务
    const taskCountBeforeReject = rt.store.listTasks({ run_id: runId, limit: 50 }).length;
    await assert.rejects(
      () => owner.post(`/api/v1/workflows/runs/${runId}/send-back`, { target_step_index: 1, feedback: "试图跨步打回 code" }),
      (err) => err.status === 410
    );
    await assert.rejects(
      () => owner.post(`/api/v1/workflows/runs/${runId}/revise`, { step_index: 2, review_ref: verifyRef1, target_step_index: 1, feedback: "非法覆盖" }),
      (err) => err.status === 400
    );
    await assert.rejects(
      () => owner.post(`/api/v1/workflows/runs/${runId}/revise`, { step_index: 2, review_ref: verifyRef1, agents: ["coder"], feedback: "非法改派" }),
      (err) => err.status === 400
    );
    await assert.rejects(
      () => owner.post(`/api/v1/workflows/runs/${runId}/revise`, { step_index: 2, review_ref: verifyRef1, force: true, feedback: "非法 force" }),
      (err) => err.status === 400
    );
    assert.equal(rt.store.listTasks({ run_id: runId, limit: 50 }).length, taskCountBeforeReject);

    // 4) 仅将当前待确认步 verify (index=2) 交还原助手 qa 修改；不得重置上游 code
    const revised = await owner.reviseWorkflow(runId, {
      step_index: 2,
      review_ref: verifyRef1,
      feedback: "请补充 375px 与 480px 两组截图说明后重新交付验收结论。",
    });
    assert.equal(revised.workflow_run.status, "running");
    assert.equal(revised.workflow_run.current_step_index, 2);
    assert.equal(revised.workflow_run.context_id, ctxId, "当前步修改必须保留同一 context_id");
    assert.equal(revised.workflow_run.step_states[1].status, "completed", "上游 code 步骤不得被重置");
    assert.equal(revised.workflow_run.step_states[1].round, 1);
    assert.equal(revised.workflow_run.step_states[2].round, 2);
    assert.equal(revised.workflow_run.step_states[2].all_task_ids.length, 2);

    const verifyRound2 = await claimAndComplete(qaClient, "qa", {
      summary: "已补充小屏验收结论",
      text: "375px 与 480px 均无遮挡，验收通过。",
    });
    assert.match(verifyRound2.claimedTask.input_text, /请补充 375px 与 480px/);
    assert.match(verifyRound2.claimedTask.input_text, /导出按钮遮挡标题/);

    // 第一版 review_ref 在第二版交付后必须失效 (409)
    await assert.rejects(
      () => owner.confirmWorkflow(runId, { step_index: 2, review_ref: verifyRef1, note: "误用旧版确认" }),
      (err) => err.status === 409
    );
    await assert.rejects(
      () => owner.reviseWorkflow(runId, { step_index: 2, review_ref: verifyRef1, feedback: "误用旧版修改" }),
      (err) => err.status === 409
    );

    // 取新版 review_ref 确认收尾
    const { ref: verifyRef2 } = await getReviewRef(owner, runId, 2);
    assert.notEqual(verifyRef2, verifyRef1);
    const finalRes = await owner.confirmWorkflow(runId, {
      step_index: 2,
      review_ref: verifyRef2,
      note: "验收确认发布",
    });
    assert.equal(finalRes.workflow_run.status, "completed");
    assert.match(finalRes.workflow_run.final_summary, /验收通过/);

    // 校验 Thread 详情保留完整 workflow_run 与两轮验收任务历史
    const threadDetail = await owner.get(`/api/v1/threads/${ctxId}`);
    assert.equal(threadDetail.thread.workflow_run.id, runId);
    assert.equal(threadDetail.thread.workflow_run.step_states[2].all_task_ids.length, 2);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Workflow 异常与恢复：中途目标暂停不回滚上游、retry/skip、task retry 联动与线程删除 409 守卫", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-wferr-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "wferr_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "wferr_owner_tok" });
    const c1 = await owner.post("/api/v1/agents", { id: "step-a", name: "助手 A", platform: "generic-http", summary: "第一步" });
    const c2 = await owner.post("/api/v1/agents", { id: "step-b", name: "助手 B", platform: "generic-http", summary: "第二步" });
    const clientA = new GatewayClient(rt.url, { token: c1.token });
    const clientB = new GatewayClient(rt.url, { token: c2.token });

    // 场景 A：第 1 步完成后，第 2 步目标中途被暂停 -> 上游保持 completed，流程停在 paused_error
    const wf1 = await owner.startWorkflow({
      title: "中途暂停测试",
      goal_text: "先查后写",
      steps: [
        { key: "s1", name: "收集", agents: ["step-a"] },
        { key: "s2", name: "整理", agents: ["step-b"] },
      ],
    });
    const run1Id = wf1.workflow_run.id;
    const claimA = await clientA.claimNext("step-a");
    // 暂停 B
    await owner.patch("/api/v1/agents/step-b", { enabled: false });
    await clientA.complete(claimA.task.id, {
      node_id: "step-a",
      summary: "第一步产出",
      text: "收集到的资料 123",
    });

    const afterPause = await owner.getWorkflow(run1Id);
    assert.equal(afterPause.run.status, "paused_error");
    assert.equal(afterPause.run.step_states[0].status, "completed", "上游已完成步骤绝对不得回滚");
    assert.equal(afterPause.run.current_step_index, 1);

    // 启用 B 并点重试这一步 -> 正常派发并完成
    await owner.patch("/api/v1/agents/step-b", { enabled: true });
    const retried1 = await owner.retryWorkflow(run1Id);
    assert.equal(retried1.workflow_run.status, "running");
    const claimB1 = await clientB.claimNext("step-b");
    assert.match(claimB1.task.input_text, /收集到的资料 123/);

    // 场景 B：进行中/paused_error 时删除线程必须 409 拒绝；取消后即可正常删线程
    await assert.rejects(
      () => owner.del(`/api/v1/threads/${wf1.context_id}`),
      (err) => err.status === 409 || /取消|协作流程/.test(err.message)
    );
    const canceled = await owner.cancelWorkflow(run1Id, { reason: "人工取消" });
    assert.equal(canceled.workflow_run.status, "canceled");
    const delThread = await owner.del(`/api/v1/threads/${wf1.context_id}`);
    assert.equal(delThread.ok, true);

    // 场景 C：步骤执行失败 -> 直接通过单任务 /api/v1/tasks/:id/retry 也能联动唤醒 workflow_run
    const wf2 = await owner.startWorkflow({
      title: "单任务重试联动测试",
      goal_text: "重试继续",
      steps: [
        { key: "s1", name: "执行", agents: ["step-a"] },
        { key: "s2", name: "收尾", agents: ["step-b"] },
      ],
    });
    const claimFail = await clientA.claimNext("step-a");
    await clientA.post(`/api/v1/tasks/${claimFail.task.id}/fail`, { node_id: "step-a", error: "网络超时", retryable: false });

    const run2Err = await owner.getWorkflow(wf2.workflow_run.id);
    assert.equal(run2Err.run.status, "paused_error");

    // 调用旧的 task retry 入口
    const taskRetryRes = await owner.post(`/api/v1/tasks/${claimFail.task.id}/retry`, {});
    assert.equal(taskRetryRes.ok, true);
    const run2Resumed = await owner.getWorkflow(wf2.workflow_run.id);
    assert.equal(run2Resumed.run.status, "running");
    assert.equal(run2Resumed.run.step_states[0].task_ids[0], taskRetryRes.task.id);

    await claimAndComplete(clientA, "step-a", { summary: "重试成功", text: "第一步恢复完成" });
    await claimAndComplete(clientB, "step-b", { summary: "第二步完成", text: "全部完成" });
    assert.equal((await owner.getWorkflow(wf2.workflow_run.id)).run.status, "completed");

    // 场景 D：失败后跳过异常继续 (/skip)
    const wf3 = await owner.startWorkflow({
      title: "跳过失败测试",
      goal_text: "测试 skip",
      steps: [
        { key: "s1", name: "可能失败步", agents: ["step-a"] },
        { key: "s2", name: "收尾步", agents: ["step-b"] },
      ],
    });
    const c3 = await clientA.claimNext("step-a");
    await clientA.post(`/api/v1/tasks/${c3.task.id}/fail`, { node_id: "step-a", error: "次要数据源不可用", retryable: false });
    await assert.rejects(
      () => owner.skipWorkflow(wf3.workflow_run.id, { note: "忽略并继续" }),
      (e) => e.status === 409
    );
    const skipped = await owner.skipWorkflow(wf3.workflow_run.id, { note: "忽略并继续", force: true });
    assert.equal(skipped.workflow_run.status, "running");
    assert.equal(skipped.workflow_run.current_step_index, 1);
    // 被跳过的失败任务应自动标记 resolved_at（消红）
    assert.ok(rt.store.getTask(c3.task.id).resolved_at);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("事后临时接力 (POST /api/v1/tasks/:id/relay)、Leader MCP 工具与 ah CLI 端到端", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-relay-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "relay_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "relay_owner_tok" });
    await owner.post("/api/v1/agents", { id: "muse-mcp", name: "Muse", role: "leader", summary: "调度总管" });
    const cW1 = await owner.post("/api/v1/agents", { id: "worker-1", name: "员工 1", role: "worker", platform: "generic-http", summary: "检索" });
    const cW2 = await owner.post("/api/v1/agents", { id: "worker-2", name: "员工 2", role: "worker", platform: "generic-http", summary: "写作" });

    const leadOa = mintOAuthToken(rt.store, "muse-mcp");
    const w1Oa = mintOAuthToken(rt.store, "worker-1");
    const w1Client = new GatewayClient(rt.url, { token: cW1.token });
    const w2Client = new GatewayClient(rt.url, { token: cW2.token });

    // 1) Worker 1 执行普通单任务并产出附件 -> 通过 HTTP 接力交给 Worker 2
    const standalone = await owner.dispatchTask({
      to: "worker-1",
      title: "初稿调研",
      input_text: "先整理材料",
    });
    const up = await w1Client.post("/api/v1/files", { name: "notes.txt", content: "重要笔记正文" });
    await claimAndComplete(w1Client, "worker-1", {
      summary: "调研好了",
      text: "核心发现 X 与 Y。",
      attachments: [{ uri: up.file.uri, name: "notes.txt" }],
    });

    const relayed = await owner.relayTask(standalone.tasks[0].id, {
      to: ["worker-2"],
      instruction: "把这份调研改成一页简报",
    });
    assert.equal(relayed.ok, true);
    assert.equal(relayed.tasks.length, 1);
    assert.equal(relayed.tasks[0].context_id, standalone.context_id);
    assert.match(relayed.tasks[0].input_text, /核心发现 X 与 Y/);
    assert.match(relayed.tasks[0].input_text, /把这份调研改成一页简报/);

    // 确认 worker-2 能合法下载上游 worker-1 上传的附件并完成接力任务
    const dlW2 = await fetch(`${rt.url}/api/v1/files/${up.file.id}`, {
      headers: { Authorization: `Bearer ${cW2.token}` },
    });
    assert.equal(dlW2.status, 200);
    assert.equal(await dlW2.text(), "重要笔记正文");
    await claimAndComplete(w2Client, "worker-2", { summary: "简报完成", text: "一页简报最终稿" });

    // 2) Leader 通过 MCP 发起显式多步协作、查询进度、发起接力与并行+汇总；确认旧模板工具与资源已下线
    const mcpTools = await callMcp(rt.url, leadOa, {
      jsonrpc: "2.0",
      id: 101,
      method: "tools/list",
      params: {},
    });
    assert.equal(mcpTools.status, 200);
    assert.equal(
      mcpTools.json.result.tools.some((t) => t.name === "a2a_list_playbooks"),
      false,
      "MCP tools/list 不得再暴露 a2a_list_playbooks"
    );

    const mcpResources = await callMcp(rt.url, leadOa, {
      jsonrpc: "2.0",
      id: 102,
      method: "resources/list",
      params: {},
    });
    assert.equal(mcpResources.status, 200);
    assert.equal(
      (mcpResources.json.result?.resources || []).some((r) => r.uri === "hub://playbooks"),
      false,
      "MCP resources/list 不得再暴露 hub://playbooks"
    );

    const mcpPb = await callMcp(rt.url, leadOa, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "a2a_list_playbooks", arguments: {} },
    });
    assert.equal(mcpPb.status, 200);
    assert.ok(
      mcpPb.json?.error && [-32601, -32602].includes(mcpPb.json.error.code),
      "旧 a2a_list_playbooks 调用应返回协议错误且不返回模板列表"
    );

    const runsBeforeLegacyMcp = rt.store.listWorkflowRuns({ limit: 50 }).length;
    const mcpLegacyStart = await callMcp(rt.url, leadOa, {
      jsonrpc: "2.0",
      id: 103,
      method: "tools/call",
      params: {
        name: "a2a_start_workflow",
        arguments: {
          playbook_id: "content-pipeline",
          goal_text: "旧参数应被拒绝",
          step_agents: { draft: ["worker-1"], polish: ["worker-2"] },
        },
      },
    });
    assert.equal(mcpLegacyStart.json?.result?.isError, true);
    assert.equal(rt.store.listWorkflowRuns({ limit: 50 }).length, runsBeforeLegacyMcp, "MCP 旧参数失败不得创建运行");

    const mcpStart = await callMcp(rt.url, leadOa, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "a2a_start_workflow",
        arguments: {
          goal_text: "写一份版本更新说明",
          steps: [
            { key: "draft", name: "起草", agents: ["worker-1"], instruction: "起草版本说明" },
            { key: "polish", name: "润色", agents: ["worker-2"], instruction: "润色并整理格式" },
          ],
        },
      },
    });
    assert.equal(mcpStart.status, 200);
    const startParsed = JSON.parse(mcpStart.json.result.content[0].text);
    const mcpRunId = startParsed.workflow_run.id;

    const mcpGet = await callMcp(rt.url, leadOa, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "a2a_inspect", arguments: { view: "workflow", run_id: mcpRunId } },
    });
    assert.equal(JSON.parse(mcpGet.json.result.content[0].text).workflow_run.id, mcpRunId);

    // Leader 可以接力他人（含机主）已终态任务；新任务归当前 Leader，源任务与双方水位不动。
    // 回复他人任务仍然拒绝。
    const ownerWmBefore = rt.store.getWatermark("owner");
    const leadWmBefore = rt.store.getWatermark("muse-mcp");
    const mcpRelayCross = await callMcp(rt.url, leadOa, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "a2a_dispatch_task",
        arguments: {
          relay_from_task_id: standalone.tasks[0].id,
          to: ["worker-2"],
          instruction: "接力机主已完成的任务",
        },
      },
    });
    assert.equal(mcpRelayCross.json?.result?.isError, false);
    const crossRelayBody = JSON.parse(mcpRelayCross.json.result.content[0].text);
    assert.equal(crossRelayBody.tasks[0].from_node, "muse-mcp");
    assert.equal(crossRelayBody.tasks[0].context_id, standalone.context_id);
    const srcAfterCross = rt.store.getTask(standalone.tasks[0].id);
    assert.equal(srcAfterCross.from_node, "owner");
    assert.equal(srcAfterCross.state, "completed");
    assert.equal(rt.store.getWatermark("owner"), ownerWmBefore);
    assert.equal(rt.store.getWatermark("muse-mcp"), leadWmBefore);

    const replyOthers = await callMcp(rt.url, leadOa, {
      jsonrpc: "2.0",
      id: 44,
      method: "tools/call",
      params: {
        name: "a2a_reply_task",
        arguments: { task_id: standalone.tasks[0].id, action: "cancel", body: "试图取消机主的任务" },
      },
    });
    assert.equal(replyOthers.json?.result?.isError, true);
    assert.equal(replyOthers.json?.result?.structuredContent?.error, "forbidden");

    // Leader 先完成前面 MCP 流程第 1 步中的 worker-1 任务 -> 验证步 1 完成推进到步 2，同时 Leader 用 a2a_dispatch_task 派发并接力自己的任务
    await claimAndComplete(w1Client, "worker-1", { summary: "MCP 流程初稿", text: "初稿正文" });
    const mcpLeadDispatch = await callMcp(rt.url, leadOa, {
      jsonrpc: "2.0",
      id: 41,
      method: "tools/call",
      params: {
        name: "a2a_dispatch_task",
        arguments: {
          to: ["worker-1"],
          title: "Leader 自派任务",
          input_text: "调研 A",
        },
      },
    });
    const leadTaskId = JSON.parse(mcpLeadDispatch.json.result.content[0].text).tasks[0].id;
    await claimAndComplete(w1Client, "worker-1", { summary: "调研 A 完毕", text: "给 Leader 的调研产出" });

    const mcpRelay = await callMcp(rt.url, leadOa, {
      jsonrpc: "2.0",
      id: 42,
      method: "tools/call",
      params: {
        name: "a2a_dispatch_task",
        arguments: {
          relay_from_task_id: leadTaskId,
          to: ["worker-2"],
          instruction: "MCP 发起再次接力",
        },
      },
    });
    assert.equal(mcpRelay.status, 200);
    assert.equal(mcpRelay.json?.result?.isError, false);
    assert.equal(JSON.parse(mcpRelay.json.result.content[0].text).tasks.length, 1);

    // Leader A 接力 Leader B 已完成的任务：新任务 from_node 归 A，B 的任务和水位不变。
    await owner.post("/api/v1/agents", {
      id: "claude-code",
      name: "Claude Code",
      role: "leader",
      summary: "电脑端总管",
    });
    const claudeOa = mintOAuthToken(rt.store, "claude-code");
    const museWm = rt.store.getWatermark("muse-mcp");
    const claudeWm = rt.store.getWatermark("claude-code");
    const srcLead = rt.store.getTask(leadTaskId);
    const crossLeader = await callMcp(rt.url, claudeOa, {
      jsonrpc: "2.0",
      id: 45,
      method: "tools/call",
      params: {
        name: "a2a_dispatch_task",
        arguments: {
          relay_from_task_id: leadTaskId,
          to: ["worker-2"],
          instruction: "Claude Code 接力 Muse 的终态任务",
        },
      },
    });
    assert.equal(crossLeader.json?.result?.isError, false);
    const crossLeaderTask = JSON.parse(crossLeader.json.result.content[0].text).tasks[0];
    assert.equal(crossLeaderTask.from_node, "claude-code");
    assert.notEqual(crossLeaderTask.id, leadTaskId);
    const srcLeadAfter = rt.store.getTask(leadTaskId);
    assert.equal(srcLeadAfter.from_node, srcLead.from_node);
    assert.equal(srcLeadAfter.state, "completed");
    assert.equal(rt.store.getWatermark("muse-mcp"), museWm);
    assert.equal(rt.store.getWatermark("claude-code"), claudeWm);

    // 验证 a2a_dispatch_task 支持 summarize_by 参数
    const mcpParallelSum = await callMcp(rt.url, leadOa, {
      jsonrpc: "2.0",
      id: 43,
      method: "tools/call",
      params: {
        name: "a2a_dispatch_task",
        arguments: {
          to: ["worker-1", "worker-2"],
          title: "MCP 并行加汇总",
          input_text: "双路核查并由 Muse 汇总",
          summarize_by: "muse-mcp",
        },
      },
    });
    assert.equal(mcpParallelSum.json?.result?.isError, false);
    assert.ok(JSON.parse(mcpParallelSum.json.result.content[0].text).workflow_run?.id);

    // Worker 不得调用 Leader 专属流程工具，且旧模板工具同样不可用
    const workerDenied = await callMcp(rt.url, w1Oa, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "a2a_start_workflow",
        arguments: {
          goal_text: "越权发起流程",
          steps: [{ key: "s1", name: "步1", agents: ["worker-1"] }],
        },
      },
    });
    assert.equal(workerDenied.json?.result?.isError, true, "普通 Worker 不得调用 Leader 的 a2a_start_workflow 工具");
    assert.equal(workerDenied.json?.result?.structuredContent?.error, "leader_required");

    const workerPbDenied = await callMcp(rt.url, w1Oa, {
      jsonrpc: "2.0",
      id: 51,
      method: "tools/call",
      params: { name: "a2a_list_playbooks", arguments: {} },
    });
    assert.ok(
      Boolean(workerPbDenied.json?.error) || workerPbDenied.json?.result?.isError === true,
      "Worker 调用已下线的 a2a_list_playbooks 必须失败"
    );

    // 3) CLI `ah workflow start --steps`（内联与 @文件）及旧命令/参数拒绝、`ah task relay` 端到端
    fs.writeFileSync(path.join(dir, "app.env"), `AH_API_TOKEN=relay_owner_tok\nAH_PUBLIC_URL=${rt.url}\n`, "utf8");
    const cliEnv = { ...process.env, AH_HOME: dir, AH_HUB_URL: rt.url, AH_API_TOKEN: "relay_owner_tok" };
    const runsBeforeCli = rt.store.listWorkflowRuns({ limit: 50 }).length;
    const tasksBeforeCli = rt.store.listTasks({ limit: 200 }).length;

    for (const badArgs of [
      ["workflow", "playbooks", "--config", dir, "--hub", rt.url],
      ["workflow", "templates", "--config", dir, "--hub", rt.url],
      ["workflow", "start", "content-pipeline", "--config", dir, "--hub", rt.url, "--goal", "旧位置参数"],
      ["workflow", "start", "--config", dir, "--hub", rt.url, "--playbook", "content-pipeline", "--goal", "旧参数"],
      ["workflow", "start", "--config", dir, "--hub", rt.url, "--goal", "旧 step-agents", "--step-agents", JSON.stringify({ draft: ["worker-1"] })],
      ["workflow", "start", "--config", dir, "--hub", rt.url, "--goal", "旧 skip", "--skip", "polish", "--steps", JSON.stringify([{ key: "draft", name: "起草", agents: ["worker-1"] }])],
    ]) {
      await assert.rejects(
        () => execFileAsync(process.execPath, [path.resolve("bin/ah.mjs"), ...badArgs], { env: cliEnv }),
        (err) => err.code !== 0,
        `旧 CLI 调用应非零退出: ${badArgs.join(" ")}`
      );
    }
    assert.equal(rt.store.listWorkflowRuns({ limit: 50 }).length, runsBeforeCli, "CLI 旧命令/参数失败不得创建运行");
    assert.equal(rt.store.listTasks({ limit: 200 }).length, tasksBeforeCli, "CLI 旧命令/参数失败不得创建任务");

    const explicitSteps = [
      { key: "draft", name: "起草", agents: ["worker-1"] },
      { key: "polish", name: "润色", agents: ["worker-2"] },
    ];
    const { stdout: wfStartOut } = await execFileAsync(
      process.execPath,
      [
        path.resolve("bin/ah.mjs"),
        "workflow",
        "start",
        "--config",
        dir,
        "--hub",
        rt.url,
        "--goal",
        "CLI 发起协作",
        "--steps",
        JSON.stringify(explicitSteps),
        "--json",
      ],
      { env: cliEnv }
    );
    const cliRun = JSON.parse(wfStartOut);
    assert.ok(cliRun.workflow_run.id);

    const stepsFile = path.join(dir, "explicit-steps.json");
    fs.writeFileSync(stepsFile, JSON.stringify(explicitSteps), "utf8");
    const { stdout: wfStartFileOut } = await execFileAsync(
      process.execPath,
      [
        path.resolve("bin/ah.mjs"),
        "flow",
        "start",
        "--config",
        dir,
        "--hub",
        rt.url,
        "--goal",
        "CLI 文件发起协作",
        "--steps",
        `@${stepsFile}`,
        "--json",
      ],
      { env: cliEnv }
    );
    const cliFileRun = JSON.parse(wfStartFileOut);
    assert.ok(cliFileRun.workflow_run.id);
    assert.deepEqual(cliFileRun.workflow_run.steps.map((s) => s.key), ["draft", "polish"]);

    const { stdout: relayOut } = await execFileAsync(
      process.execPath,
      [
        path.resolve("bin/ah.mjs"),
        "task",
        "relay",
        standalone.tasks[0].id,
        "--config",
        dir,
        "--hub",
        rt.url,
        "--to",
        "worker-2",
        "--text",
        "CLI 发起接力",
        "--json",
      ],
      { env: cliEnv }
    );
    const cliRelay = JSON.parse(relayOut);
    assert.equal(cliRelay.relayed_from, standalone.tasks[0].id);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Notifier & WebhookDispatcher: 流程确认卡点、异常暂停与完成事件推送信道与签名分发", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-wfnotify-"));
  try {
    // 1) ExternalNotifier: action 模式推送 confirm_required & paused_error，仅 all 模式推送 completed
    const actionSent = [];
    const nAction = new ExternalNotifier(
      {
        AH_BARK_URL: "https://api.day.app/testkey",
        AH_NOTIFY_ON: "action",
      },
      {
        fetchFn: async (url, opts) => {
          actionSent.push({ url, body: JSON.parse(opts.body) });
          return { ok: true, status: 200 };
        },
        hubUrlResolver: () => "https://hub.example.test",
      }
    );
    nAction.handleEvent({
      type: "workflow.completed",
      seq: 1,
      runId: "wf_done",
      contextId: "ctx_1",
      title: "完成任务",
      summary: "OK",
    });
    nAction.handleEvent({
      type: "workflow.confirm_required",
      seq: 2,
      runId: "wf_conf",
      contextId: "ctx_2",
      stepIndex: 0,
      stepName: "技术方案",
      title: "需要拍板",
      summary: "请选择方案 A",
    });
    nAction.handleEvent({
      type: "workflow.paused_error",
      seq: 3,
      runId: "wf_err",
      contextId: "ctx_3",
      stepIndex: 1,
      stepName: "编码实现",
      title: "执行中断",
      error: "Agent 已暂停",
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(actionSent.length, 2, "action 模式下只应发送 confirm_required 和 paused_error");
    assert.ok(actionSent[0].body.url.includes("thread=ctx_2"));
    assert.ok(actionSent[1].body.url.includes("thread=ctx_3"));

    const allSent = [];
    const nAll = new ExternalNotifier(
      {
        AH_BARK_URL: "https://api.day.app/testkey",
        AH_NOTIFY_ON: "all",
      },
      {
        fetchFn: async (url, opts) => {
          allSent.push({ url, body: JSON.parse(opts.body) });
          return { ok: true, status: 200 };
        },
        hubUrlResolver: () => "https://hub.example.test",
      }
    );
    nAll.handleEvent({
      type: "workflow.completed",
      seq: 4,
      runId: "wf_done_all",
      contextId: "ctx_4",
      title: "报告好了",
      summary: "最终总结完成",
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(allSent.length, 1);

    // 2) WebhookDispatcher: workflow.* 事件投递给非 owner 的 Webhook Leader 并携带正确 HMAC 签名，忽略 owner
    const store = new HubStore(path.join(dir, "hub.db"));
    store.createAgent({
      id: "leader-wh",
      name: "Webhook Leader",
      role: "leader",
      transport: "webhook",
      webhook_url: "https://leader.example.test/hook",
      webhook_secret: "sec_wf_99",
    });

    const whCalls = [];
    const dispatcher = new WebhookDispatcher(store, {
      fetchFn: async (url, opts) => {
        whCalls.push({ url, opts });
        return { ok: true, status: 200 };
      },
      hubUrlResolver: () => "https://hub.example.test",
    });

    dispatcher.handleEvent({
      type: "workflow.completed",
      seq: 10,
      runId: "wf_owner",
      contextId: "ctx_o",
      fromNode: "owner",
      title: "机主发起的流程",
      summary: "ok",
    });
    dispatcher.handleEvent({
      type: "workflow.completed",
      seq: 11,
      runId: "wf_leader",
      contextId: "ctx_l",
      fromNode: "leader-wh",
      title: "Leader 发起的流程",
      summary: "done",
    });
    dispatcher.handleEvent({
      type: "workflow.confirm_required",
      seq: 12,
      runId: "wf_leader2",
      contextId: "ctx_l2",
      fromNode: "leader-wh",
      stepIndex: 0,
      stepName: "方案",
      title: "待拍板",
      summary: "draft",
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(whCalls.length, 2, "owner 发起的流程不发 webhook，leader-wh 发起的两条事件均应投递");
    assert.equal(
      whCalls[0].opts.headers["X-A2A-Signature"],
      signWebhookPayload("sec_wf_99", whCalls[0].opts.body)
    );
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("安全边界回归：device/worker 权限封堵、回执异上下文附件夹带拦截、递归 EXEC 键拦截与非法上下文挂载拒绝", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-wfsec-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "sec_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "sec_owner_tok" });
    const devCreated = await pairTestDevice(owner, { id: "dev-box", name: "测试电脑" });
    const devClient = new GatewayClient(rt.url, { token: devCreated.token });

    const cLead = await owner.post("/api/v1/agents", { id: "lead-sec", name: "Muse", role: "leader", platform: "muse", summary: "总管" });
    const cSmug = await owner.post("/api/v1/agents", { id: "smug-w", name: "Smuggler", role: "worker", platform: "generic-http", summary: "工人" });
    const cDown = await owner.post("/api/v1/agents", { id: "down-w", name: "Downstream", role: "worker", platform: "generic-http", summary: "下游" });

    const leadOa = mintOAuthToken(rt.store, "lead-sec");
    const smugOa = mintOAuthToken(rt.store, "smug-w");
    const leadClient = new GatewayClient(rt.url, { token: cLead.token });
    const smugClient = new GatewayClient(rt.url, { token: cSmug.token });

    // 1) device 与 worker 不可越权调用 Playbooks / Workflows HTTP 与 MCP 接口（权限校验优先于 410；device / 静态 token 访 /api/v1/mcp 均返回 401）
    await assert.rejects(() => devClient.post("/api/v1/workflows/runs", { goal_text: "越权" }), (e) => e.status === 403);
    await assert.rejects(() => devClient.get("/api/v1/playbooks"), (e) => e.status === 403);
    await assert.rejects(() => smugClient.get("/api/v1/playbooks"), (e) => e.status === 403);
    // 已授权角色访问已下线 /api/v1/playbooks 及子路径统一返回 410
    await assert.rejects(() => owner.get("/api/v1/playbooks"), (e) => e.status === 410);
    await assert.rejects(() => leadClient.get("/api/v1/playbooks"), (e) => e.status === 410);
    await assert.rejects(() => owner.put("/api/v1/playbooks/research-synth", { steps: [] }), (e) => e.status === 410);
    await assert.rejects(() => owner.del("/api/v1/playbooks/custom"), (e) => e.status === 410);
    await assert.rejects(() => owner.post("/api/v1/playbooks/research-synth/reset", {}), (e) => e.status === 410);

    const leadWf = await leadClient.startWorkflow({
      goal_text: "合法协作",
      steps: [{ key: "s1", name: "步1", agents: ["smug-w"] }],
    });
    const devMcpGet = await callMcp(rt.url, devCreated.token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "a2a_inspect", arguments: { view: "workflow", run_id: leadWf.workflow_run.id } },
    });
    assert.equal(devMcpGet.status, 401);

    const wMcpGet = await callMcp(rt.url, smugOa, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "a2a_inspect", arguments: { view: "workflow", run_id: leadWf.workflow_run.id } },
    });
    assert.equal(wMcpGet.json?.result?.isError, true);

    const wMcpDispatch = await callMcp(rt.url, smugOa, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "a2a_dispatch_task", arguments: { to: ["down-w"], input_text: "越权派单" } },
    });
    assert.equal(wMcpDispatch.json?.result?.isError, true);

    // 先取消 leadWf，避免 FIFO 队列干扰下文独立任务认领
    await owner.cancelWorkflow(leadWf.workflow_run.id, "清理");

    // 2) 回执附件异上下文夹带与外部 URL 注入防护
    const taskX = await owner.dispatchTask({ to: "smug-w", title: "保密任务X", input_text: "看秘密文件" });
    const secretUp = await owner.post("/api/v1/files", {
      name: "secret-x.txt",
      content: "TOP SECRET FROM CONTEXT X",
      task_id: taskX.tasks[0].id,
    });
    await smugClient.claimTask(taskX.tasks[0].id);
    await smugClient.complete(taskX.tasks[0].id, { node_id: "smug-w", summary: "已完成非法前置", text: "ok" });

    const wfY = await owner.startWorkflow({
      goal_text: "独立上下文Y",
      steps: [
        { key: "s1", name: "起草", agents: ["smug-w"] },
        { key: "s2", name: "审核", agents: ["down-w"] },
      ],
    });
    const claimY1 = await smugClient.claimNext("smug-w");
    assert.equal(claimY1.task.context_id, wfY.context_id);

    // 合法本任务上传的附件应能正常交接
    const legitUp = await smugClient.post("/api/v1/files", {
      name: "legit-y.txt",
      content: "LEGIT OUTPUT IN Y",
      task_id: claimY1.task.id,
    });

    await smugClient.complete(claimY1.task.id, {
      node_id: "smug-w",
      summary: "带附件完成",
      text: "这是上下文 Y 的内容",
      attachments: [
        { uri: legitUp.file.uri, name: "legit-y.txt" },
        { uri: secretUp.file.uri, name: "secret-x.txt" },
        { url: "https://evil.example.test/steal.txt", name: "evil" },
      ],
    });

    const downClient = new GatewayClient(rt.url, { token: cDown.token });
    const claimY2 = await downClient.claimNext("down-w");
    assert.ok(claimY2.task, "下步审核应收到任务");
    const downAttNames = (claimY2.task.attachments || []).map((a) => a.name);
    assert.ok(downAttNames.includes("legit-y.txt"), "合法本上下文回执附件必须正常交给下游");
    assert.ok(!downAttNames.includes("secret-x.txt"), "异上下文夹带文件绝不能放行给下游");
    assert.ok(!downAttNames.includes("evil"), "回执中的外部 URI 绝不能放行给下游");

    const stealRes = await fetch(`${rt.url}/api/v1/files/${secretUp.file.id}`, {
      headers: { Authorization: `Bearer ${cDown.token}` },
    });
    assert.equal(stealRes.status, 403, "下游 Agent 直接请求夹带文件 ID 必须 403");
    await owner.cancelWorkflow(wfY.workflow_run.id, "结束测试");

    // 3) Leader 不得向他人 context_id 挂载协作，也不得引用未授权 file_id
    await assert.rejects(
      () => leadClient.startWorkflow({ goal_text: "盗用上下文", context_id: taskX.context_id, steps: [{ name: "a", agents: ["smug-w"] }] }),
      (e) => e.status === 403
    );
    await assert.rejects(
      () => leadClient.startWorkflow({ goal_text: "盗用文件", attachments: [{ uri: secretUp.file.uri }], steps: [{ name: "a", agents: ["smug-w"] }] }),
      (e) => e.status === 403
    );

    // 4) 递归 EXEC_CONTROL_KEYS 拦截覆盖 dispatch / summarize HTTP / summarize MCP / startWorkflow / playbooks
    const nestedEvil = { wrapper: [{ command: "rm -rf /" }] };
    await assert.rejects(
      () => owner.dispatchTask({ to: "smug-w", input_text: "t", params: nestedEvil }),
      (e) => e.status === 400
    );
    await assert.rejects(
      () => owner.dispatchTask({ to: ["smug-w", "down-w"], summarize_by: "lead-sec", input_text: "t", params: nestedEvil }),
      (e) => e.status === 400
    );
    const mcpNestedSum = await callMcp(rt.url, leadOa, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "a2a_dispatch_task", arguments: { to: ["smug-w", "down-w"], summarize_by: "lead-sec", input_text: "t", params: nestedEvil } },
    });
    assert.equal(mcpNestedSum.json?.result?.isError, true);
    await assert.rejects(
      () => owner.startWorkflow({ goal_text: "t", steps: [{ name: "s", agents: ["smug-w"], params: nestedEvil }] }),
      (e) => e.status === 400
    );
    await assert.rejects(
      () => owner.post("/api/v1/playbooks", { name: "恶模板", steps: [{ name: "s", agents: ["smug-w"], params: nestedEvil }] }),
      (e) => e.status === 410
    );

    // 5) summarize_by 单目标明确报错（HTTP 与 MCP）+ require_approval 参数透传生效
    await assert.rejects(
      () => owner.dispatchTask({ to: ["smug-w"], summarize_by: "lead-sec", input_text: "单人不应静默忽略汇总" }),
      (e) => e.status === 400
    );
    const mcpSingleSum = await callMcp(rt.url, leadOa, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "a2a_dispatch_task", arguments: { to: ["smug-w"], summarize_by: "lead-sec", input_text: "t" } },
    });
    assert.equal(mcpSingleSum.json?.result?.isError, true);

    const sumAuth = await owner.dispatchTask({
      to: ["smug-w", "down-w"],
      summarize_by: "lead-sec",
      input_text: "高危汇总测试",
      params: { require_approval: true },
    });
    assert.equal(sumAuth.tasks[0].state, "auth-required");
    assert.equal(sumAuth.tasks[1].state, "auth-required");
    for (const t of sumAuth.tasks) {
      await owner.decideApproval(t.id, { decision: "approve", note: "批准测试" });
    }
    await claimAndComplete(smugClient, "smug-w", { summary: "smug ok", text: "第一部分" });
    await claimAndComplete(downClient, "down-w", { summary: "down ok", text: "第二部分" });
    const leadSumClaim = await leadClient.claimNext("lead-sec");
    assert.ok(leadSumClaim.task && leadSumClaim.task.context_id === sumAuth.context_id);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("原子性与一致性回归：SAVEPOINT 回滚无孤儿、钩子隔离与巡检恢复、并发 run 409、旧轮次禁重派与文件豁免", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-wfatom-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "atom_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "atom_owner_tok" });
    const c1 = await owner.post("/api/v1/agents", { id: "a1", name: "一号", platform: "generic-http", summary: "一" });
    const c2 = await owner.post("/api/v1/agents", { id: "a2", name: "二号", platform: "generic-http", summary: "二" });
    const client1 = new GatewayClient(rt.url, { token: c1.token });
    const client2 = new GatewayClient(rt.url, { token: c2.token });

    // 1) SQLite SAVEPOINT 嵌套回滚验证
    rt.store.transaction(() => {
      rt.store.createAgent({ id: "outer-agent", name: "外层保留", summary: "ok" });
      try {
        rt.store.transaction(() => {
          rt.store.createAgent({ id: "inner-agent", name: "内层应回滚", summary: "no" });
          throw new Error("inner_abort");
        });
      } catch {}
    });
    assert.ok(rt.store.getAgent("outer-agent"));
    assert.equal(rt.store.getAgent("inner-agent"), null, "嵌套 SAVEPOINT 抛错后内层写必须回滚且不破坏外层");

    // 2) _dispatchStep 故障注入：updateWorkflowRun 抛错时无孤儿任务且后续重试只创建 1 条
    const wfFault = await owner.startWorkflow({
      goal_text: "故障注入原子性",
      steps: [
        { key: "s1", name: "步1", agents: ["a1"] },
        { key: "s2", name: "步2", agents: ["a2"] },
      ],
    });
    const origUpdate = rt.store.updateWorkflowRun.bind(rt.store);
    let failStep2Once = true;
    rt.store.updateWorkflowRun = (id, patch) => {
      if (failStep2Once && id === wfFault.workflow_run.id && patch.status === "running" && patch.current_step_index === 1) {
        failStep2Once = false;
        throw new Error("simulated_db_glitch");
      }
      return origUpdate(id, patch);
    };
    await claimAndComplete(client1, "a1", { summary: "s1 ok", text: "第一步顺利完成" });
    rt.store.updateWorkflowRun = origUpdate;

    const afterGlitch = await owner.getWorkflow(wfFault.workflow_run.id);
    assert.equal(afterGlitch.run.status, "paused_error");
    assert.equal(rt.store.listTasks({ run_id: wfFault.workflow_run.id, step_index: 1 }).length, 0, "回滚后不得遗留步 2 孤儿任务");

    await owner.retryWorkflow(wfFault.workflow_run.id);
    assert.equal(rt.store.listTasks({ run_id: wfFault.workflow_run.id, step_index: 1 }).length, 1, "重试只能生成 1 条步 2 任务");
    await owner.cancelWorkflow(wfFault.workflow_run.id, "清理");

    // 3) 后置钩子异常绝不回滚 Agent 已完成的任务，且 reconcileRunningRuns 能自动推进
    const wfRec = await owner.startWorkflow({
      goal_text: "钩子容错与巡检对账",
      steps: [
        { key: "s1", name: "第一步", agents: ["a1"] },
        { key: "s2", name: "第二步", agents: ["a2"] },
      ],
    });
    const origHandleAfterCommit = rt.runRuntime.handleTransitionAfterCommit.bind(rt.runRuntime);
    rt.runRuntime.handleTransitionAfterCommit = () => {
      throw new Error("hook_crashed");
    };
    const hookClaim = await client1.claimNext("a1");
    await client1.complete(hookClaim.task.id, { node_id: "a1", summary: "已提交", text: "正文保留" });
    assert.equal(rt.store.getTask(hookClaim.task.id).state, "completed", "钩子失败不得回滚 Agent 完成结果");

    rt.runRuntime.handleTransitionAfterCommit = origHandleAfterCommit;
    const reconciledCount = rt.workflowService.reconcileRunningRuns();
    assert.ok(reconciledCount >= 1);
    const recAfter = await owner.getWorkflow(wfRec.workflow_run.id);
    assert.equal(recAfter.run.current_step_index, 1, "reconcileRunningRuns 应自动推进至第 2 步");

    // 4) reclaimStale 过期回收触发流程进入 paused_error
    const s2Claim = await client2.claimNext("a2");
    rt.store.db.prepare("UPDATE tasks SET lease_until = ? WHERE id = ?").run(Date.now() - 5000, s2Claim.task.id);
    rt.taskService.reclaimStale(Date.now());
    // s2 任务 max_retries 默认 > 0，再耗尽一次租约直到进入 failed
    let guard = 0;
    while (rt.store.getWorkflowRun(wfRec.workflow_run.id).status === "running" && guard++ < 5) {
      const c = await client2.claimNext("a2");
      if (c.task) {
        rt.store.db.prepare("UPDATE tasks SET lease_until = ? WHERE id = ?").run(Date.now() - 5000, c.task.id);
        rt.taskService.reclaimStale(Date.now());
      }
    }
    assert.equal(rt.store.getWorkflowRun(wfRec.workflow_run.id).status, "paused_error");
    await owner.cancelWorkflow(wfRec.workflow_run.id, "清理");

    // 5) 并行部分失败 skip 标注，全部失败 skip 409
    const wfSkipAll = await owner.startWorkflow({
      goal_text: "并行全败禁止跳过",
      steps: [
        { key: "p", name: "并行", agents: ["a1", "a2"] },
        { key: "s", name: "汇总", agents: ["a1"] },
      ],
    });
    const sa1 = await client1.claimNext("a1");
    const sa2 = await client2.claimNext("a2");
    await client1.post(`/api/v1/tasks/${sa1.task.id}/fail`, { node_id: "a1", error: "err1", retryable: false });
    await client2.post(`/api/v1/tasks/${sa2.task.id}/fail`, { node_id: "a2", error: "err2", retryable: false });
    await assert.rejects(() => owner.skipWorkflow(wfSkipAll.workflow_run.id), (e) => e.status === 409);
    await owner.cancelWorkflow(wfSkipAll.workflow_run.id, "清理");

    const wfSkipPartial = await owner.startWorkflow({
      goal_text: "并行部分失败标注缺失节点",
      steps: [
        { key: "p", name: "并行调研", agents: ["a1", "a2"] },
        { key: "s", name: "汇总", agents: ["a1"] },
      ],
    });
    const sp1 = await client1.claimNext("a1");
    const sp2 = await client2.claimNext("a2");
    await client1.complete(sp1.task.id, { node_id: "a1", summary: "a1 ok", text: "一号正常产出" });
    await client2.post(`/api/v1/tasks/${sp2.task.id}/fail`, { node_id: "a2", error: "二号超时", retryable: false });
    await owner.skipWorkflow(wfSkipPartial.workflow_run.id);
    const nextClaim = await client1.claimNext("a1");
    assert.match(nextClaim.task.input_text, /二号 \(a2\)/, "跳过部分失败后必须向下游明确标注缺失哪位 Agent");
    await client1.complete(nextClaim.task.id, { node_id: "a1", summary: "总结", text: "基于部分数据结论" });

    // 6) 同 context 并发 run 409、多条 run 激活态优先排序一致，以及退回后淘汰旧任务禁止单独 retry
    const ctxSame = wfSkipPartial.context_id;
    const wfSecond = await owner.startWorkflow({
      context_id: ctxSame,
      goal_text: "同上下文第二轮协作",
      steps: [
        { key: "c", name: "编码", agents: ["a1"], confirm_after: false },
        { key: "v", name: "验收", agents: ["a2"], confirm_after: true },
      ],
    });
    // 活跃状态拦截同上下文新起流程或 relay
    await assert.rejects(
      () => owner.startWorkflow({ context_id: ctxSame, goal_text: "第三个冲突流程", steps: [{ name: "a", agents: ["a1"] }] }),
      (e) => e.status === 409
    );
    await assert.rejects(
      () => owner.relayTask(sp1.task.id, { to: ["a2"], instruction: "不准中途分叉" }),
      (e) => e.status === 409
    );

    await claimAndComplete(client1, "a1", { summary: "v1代码", text: "第一版实现" });
    const oldVerifyClaim = await claimAndComplete(client2, "a2", { summary: "有问题", text: "发现缺陷" });
    // 不允许跨步退回或携带目标步骤覆盖参数；只能修改当前待确认步 v (index=1)
    const { ref: secondRef1 } = await getReviewRef(owner, wfSecond.workflow_run.id, 1);
    await assert.rejects(
      () => owner.post(`/api/v1/workflows/runs/${wfSecond.workflow_run.id}/send-back`, { target_step_index: 0, feedback: "修复问题" }),
      (e) => e.status === 410
    );
    await assert.rejects(
      () => owner.post(`/api/v1/workflows/runs/${wfSecond.workflow_run.id}/revise`, { step_index: 0, review_ref: secondRef1, feedback: "非法改历史步" }),
      (e) => e.status === 409 || e.status === 400
    );
    await owner.reviseWorkflow(wfSecond.workflow_run.id, {
      step_index: 1,
      review_ref: secondRef1,
      feedback: "修复验收说明",
    });
    await claimAndComplete(client2, "a2", { summary: "通过", text: "ok" });
    const { ref: secondRef2 } = await getReviewRef(owner, wfSecond.workflow_run.id, 1);
    await owner.confirmWorkflow(wfSecond.workflow_run.id, {
      step_index: 1,
      review_ref: secondRef2,
      note: "通过",
    });

    // 已完成流程不得重开；修改淘汰的旧任务与旧失败任务均禁止单独 retry
    await assert.rejects(
      () => owner.reviseWorkflow(wfSkipPartial.workflow_run.id, { step_index: 0, review_ref: secondRef2, feedback: "试图重开已完成流程" }),
      (e) => e.status === 409
    );
    await assert.rejects(
      () => owner.post(`/api/v1/tasks/${oldVerifyClaim.claimedTask.id}/retry`, {}),
      (e) => e.status === 409
    );
    await assert.rejects(
      () => owner.post(`/api/v1/tasks/${sp2.task.id}/retry`, {}),
      (e) => e.status === 409
    );

    // 同上下文新起活跃流程 -> 列表/详情/Latest 查询必须一致优先指向活跃流程
    const wfActiveInCtx = await owner.startWorkflow({
      context_id: ctxSame,
      goal_text: "同上下文第三轮活跃协作",
      steps: [{ key: "s", name: "进行中", agents: ["a1"] }],
    });
    const latestRun = rt.store.getLatestWorkflowRunByContext(ctxSame);
    const threadObj = (await owner.get(`/api/v1/threads/${ctxSame}`)).thread;
    const listObj = (await owner.get("/api/v1/threads")).threads.find((t) => t.context_id === ctxSame);
    assert.equal(latestRun.id, wfActiveInCtx.workflow_run.id);
    assert.equal(threadObj.workflow_run.id, wfActiveInCtx.workflow_run.id);
    assert.equal(listObj.workflow.id, wfActiveInCtx.workflow_run.id);
    assert.ok(threadObj.workflow_runs.length >= 3);
    await owner.cancelWorkflow(wfActiveInCtx.workflow_run.id, "结束");

    // 7) 交接 .md 活跃期豁免过期清理 + sha256 去重 + 丢失转 paused_error + /api/v1/state 裁剪体积
    const wfLong = await owner.startWorkflow({
      goal_text: "超长交接生命周期与状态体积",
      steps: [
        { key: "s1", name: "生成长文", agents: ["a1"], confirm_after: true },
        { key: "s2", name: "接收长文", agents: ["a2"] },
      ],
    });
    const bigBody = `长文开头\n${"详细技术对比说明文档段落内容。".repeat(450)}\n长文结尾`;
    const cLong1 = await client1.claimNext("a1");
    await client1.complete(cLong1.task.id, { node_id: "a1", summary: "长文就绪", text: bigBody });

    // sha256 去重校验
    const trustedA = new Set();
    const pkg1 = rt.workflowService._buildHandoffPackage({ handoffText: bigBody, filename: "step_1_handoff.md", sourceTaskId: cLong1.task.id, trustedIds: trustedA });
    const pkg2 = rt.workflowService._buildHandoffPackage({ handoffText: bigBody, filename: "step_1_handoff.md", sourceTaskId: cLong1.task.id, trustedIds: trustedA });
    assert.equal(pkg1.extraAttachment.id, pkg2.extraAttachment.id, "同内容交接 .md 应按 sha256 复用，不重复落盘");

    // 验证 /state 轻量投影（不再下发 playbooks，且大正文被截断/不内联）
    const stateRes = await owner.get("/api/v1/state");
    assert.equal(stateRes.playbooks, undefined, "/api/v1/state 不再下发 playbooks");
    const slimWf = stateRes.workflow_runs.find((r) => r.id === wfLong.workflow_run.id);
    assert.equal(slimWf.final_summary, undefined);
    assert.equal(slimWf.goal_text, undefined);
    const confirmItem = stateRes.pending_confirms.find((r) => r.id === wfLong.workflow_run.id);
    assert.equal(confirmItem.step_tasks[0].receipt.text_truncated, true);
    assert.ok(confirmItem.step_tasks[0].receipt.text.length <= 2400);
    assert.equal(typeof confirmItem.step_states[0].review_ref, "string");
    assert.ok(confirmItem.step_states[0].review_ref.length > 0);

    // 把交接文件 expires_at 调成过去，但流程仍未终局 -> sweepExpired 不得删除它！
    rt.store.db.prepare("UPDATE files SET expires_at = ? WHERE id = ?").run(Date.now() - 10_000, pkg1.extraAttachment.id);
    rt.fileStore.sweepExpired(Date.now());
    assert.ok(rt.store.getFileMeta(pkg1.extraAttachment.id), "未终局协作流程关联的交接文件应豁免过期清理");

    // 确认进入第 2 步后拿到交接附件，且测试修改轮次上限保护 (MAX_STEP_ROUNDS=5，禁止 force 越限)
    const { ref: longRef } = await getReviewRef(owner, wfLong.workflow_run.id, 0);
    await owner.confirmWorkflow(wfLong.workflow_run.id, { step_index: 0, review_ref: longRef, note: "继续" });
    const cLong2 = await client2.claimNext("a2");
    const handoffAtt2 = cLong2.task.attachments.find((a) => a.name === "step_1_handoff.md");
    assert.ok(handoffAtt2, "第 2 步应拿到第 1 步交接附件");
    await client2.complete(cLong2.task.id, { node_id: "a2", summary: "ok", text: "ok" });

    const wfRound = await owner.startWorkflow({
      goal_text: "轮次上限保护（禁止 force 越限）",
      steps: [
        { key: "s1", name: "步一", agents: ["a1"] },
        { key: "s2", name: "步二", agents: ["a2"], confirm_after: true },
      ],
    });
    const r1c1 = await client1.claimNext("a1");
    await client1.complete(r1c1.task.id, { node_id: "a1", summary: "s1", text: bigBody });
    for (let round = 1; round <= 4; round++) {
      await claimAndComplete(client2, "a2", { summary: `r${round}`, text: `产出 ${round}` });
      const { ref: roundRef } = await getReviewRef(owner, wfRound.workflow_run.id, 1);
      await owner.reviseWorkflow(wfRound.workflow_run.id, {
        step_index: 1,
        review_ref: roundRef,
        feedback: `修改第 ${round} 次`,
      });
    }
    await claimAndComplete(client2, "a2", { summary: "r5", text: "产出 5" });
    const { ref: round5Ref } = await getReviewRef(owner, wfRound.workflow_run.id, 1);
    await assert.rejects(
      () => owner.reviseWorkflow(wfRound.workflow_run.id, { step_index: 1, review_ref: round5Ref, feedback: "超过上限" }),
      (e) => e.status === 409
    );
    await assert.rejects(
      () => owner.post(`/api/v1/workflows/runs/${wfRound.workflow_run.id}/revise`, { step_index: 1, review_ref: round5Ref, feedback: "强制放行", force: true }),
      (e) => e.status === 400
    );
    const round5Run = (await owner.getWorkflow(wfRound.workflow_run.id)).run;
    assert.equal(round5Run.step_states[1].round, 5, "禁止 force 越过 5 轮上限");
    // 达到上限后仍可确认收尾
    const confirmRound5 = await owner.confirmWorkflow(wfRound.workflow_run.id, {
      step_index: 1,
      review_ref: round5Ref,
      note: "接受第 5 轮",
    });
    assert.equal(confirmRound5.workflow_run.status, "completed");

    // 8) 缺失交接文件直接暂停报错，绝不静默降级
    const upMissingHandoff = await owner.post("/api/v1/files", { name: "step_1_handoff.md", content: "临时交接文件" });
    const wfMiss = await owner.startWorkflow({
      goal_text: "缺失交接文件测试",
      steps: [
        { key: "s1", name: "步1", agents: ["a1"], confirm_after: true },
        { key: "s2", name: "步2", agents: ["a2"] },
      ],
      attachments: [{ uri: upMissingHandoff.file.uri, name: "step_1_handoff.md" }],
    });
    await claimAndComplete(client1, "a1", { summary: "ok", text: "完成步1" });
    const { ref: missRef } = await getReviewRef(owner, wfMiss.workflow_run.id, 0);
    rt.fileStore.delete(upMissingHandoff.file.id);
    const confMiss = await owner.confirmWorkflow(wfMiss.workflow_run.id, {
      step_index: 0,
      review_ref: missRef,
      note: "继续",
    });
    assert.equal(confMiss.workflow_run.status, "paused_error", "交接文件物理丢失时必须停为 paused_error 并提示");
    assert.match(confMiss.workflow_run.error_message, /丢失|过期/);

    // 9) 二次复审收口回归：无限深度控制键、COMMIT 队列快照防嵌套回滚、悬空 run_id 清理、删任务巡检恢复与 pending_confirms 独立查询
    let deepPayload = { command: "rm -rf /tmp/evil" };
    for (let depth = 0; depth < 20; depth++) {
      deepPayload = { wrapper: [deepPayload] };
    }
    assert.ok(controlKeysIn(deepPayload).some((p) => p.endsWith(".command")), "超过 15 层嵌套的控制键也必须被 controlKeysIn 检出");
    await assert.rejects(
      () => owner.dispatchTask({ to: "a1", input_text: "深层控制键拦截", params: deepPayload }),
      (e) => e.status === 400
    );

    const origHook = rt.store.changeHook;
    let queuedHookExecuted = false;
    rt.store.setChangeHook((ev) => {
      if (ev?.type === "test.after_commit_guard") {
        try {
          rt.store.transaction(() => {
            rt.store.createAgent({ id: "hook-tx-rollback", name: "回滚测试", summary: "no" });
            throw new Error("rollback_inside_notify_hook");
          });
        } catch {}
      }
      origHook?.(ev);
    });
    rt.store.transaction(() => {
      rt.store.emitChange({ type: "test.after_commit_guard", seq: rt.store.nextSeq() });
      rt.store.afterCommit(() => {
        queuedHookExecuted = true;
      });
    });
    rt.store.setChangeHook(origHook);
    assert.equal(queuedHookExecuted, true, "changeHook 内开启并回滚新事务不得清空已出队的 afterCommit 钩子");
    assert.equal(rt.store.getAgent("hook-tx-rollback"), null);

    const wfDangle = await owner.startWorkflow({
      goal_text: "悬空 run_id 清理",
      steps: [{ key: "s1", name: "步1", agents: ["a1"] }],
    });
    const dangleClaim = await client1.claimNext("a1");
    await client1.post(`/api/v1/tasks/${dangleClaim.task.id}/fail`, { node_id: "a1", error: "fail", retryable: false });
    rt.store.db.prepare("DELETE FROM workflow_runs WHERE id = ?").run(wfDangle.workflow_run.id);
    const dangleRetry = await owner.post(`/api/v1/tasks/${dangleClaim.task.id}/retry`, {});
    assert.equal(dangleRetry.task.run_id, null, "原协作流被删后重试任务必须剥离悬空 run_id");
    assert.equal(dangleRetry.task.step_index, null);
    await claimAndComplete(client1, "a1", { summary: "恢复", text: "独立完成" });

    const wfMissingTask = await owner.startWorkflow({
      goal_text: "删任务巡检与重试恢复",
      steps: [
        { key: "s1", name: "并行步", agents: ["a1", "a2"] },
        { key: "s2", name: "汇总步", agents: ["a1"] },
      ],
    });
    await claimAndComplete(client1, "a1", { summary: "a1 ok", text: "一号结果" });
    const missingTargetTask = rt.store
      .listTasks({ run_id: wfMissingTask.workflow_run.id, step_index: 0 })
      .find((t) => t.to_agent_id === "a2");
    assert.ok(missingTargetTask);
    rt.store.db.prepare("DELETE FROM tasks WHERE id = ?").run(missingTargetTask.id);
    const missingReconciled = rt.workflowService.reconcileRunningRuns();
    assert.ok(missingReconciled >= 1);
    const missingPaused = (await owner.getWorkflow(wfMissingTask.workflow_run.id)).run;
    assert.equal(missingPaused.status, "paused_error", "当前步任务被删缺失时不得静默推进");
    const recoveredStep = await owner.retryWorkflow(wfMissingTask.workflow_run.id);
    assert.equal(recoveredStep.workflow_run.status, "running");
    assert.equal(recoveredStep.tasks.length, 2, "任务缺失暂停后点击重试应补齐整步任务");
    await owner.cancelWorkflow(wfMissingTask.workflow_run.id, "清理");

    const wfOldConfirm = await owner.startWorkflow({
      goal_text: "超出前60条的待确认卡片仍须展示",
      steps: [{ key: "s1", name: "确认卡点", agents: ["a1"], confirm_after: true }],
    });
    await claimAndComplete(client1, "a1", { summary: "待拍板", text: "产出一份待确认内容" });
    const staleTs = Date.now() - 120_000;
    rt.store.db.prepare("UPDATE workflow_runs SET updated_at = ?, created_at = ? WHERE id = ?").run(staleTs, staleTs, wfOldConfirm.workflow_run.id);
    for (let i = 0; i < 65; i++) {
      rt.store.createWorkflowRun({
        id: `wf_hist_${i}`,
        context_id: `ctx_hist_${i}`,
        title: `历史完成_${i}`,
        goal_text: "done",
        status: "completed",
        steps: [{ key: "s1", name: "步1", agents: ["a1"] }],
        step_states: [{ index: 0, key: "s1", name: "步1", status: "completed", task_ids: [] }],
        now: Date.now() + 10_000 + i,
      });
    }
    const floodedState = await owner.get("/api/v1/state");
    assert.ok(
      floodedState.pending_confirms.some((r) => r.id === wfOldConfirm.workflow_run.id),
      "/api/v1/state pending_confirms 独立查询后不得被 60+ 条历史完成 run 挤出"
    );
    const { ref: oldConfirmRef } = await getReviewRef(owner, wfOldConfirm.workflow_run.id, 0);
    await owner.confirmWorkflow(wfOldConfirm.workflow_run.id, {
      step_index: 0,
      review_ref: oldConfirmRef,
      note: "通过",
    });
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Workflow Wave 0 回归: 空回执 paused_error 通过 retryStep 恢复并立即返回 running", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-wf-empty-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "empty_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "empty_owner_tok" });
    const c1 = await owner.post("/api/v1/agents", { id: "e1", name: "收集员", platform: "generic-http", summary: "收集" });
    const c2 = await owner.post("/api/v1/agents", { id: "e2", name: "汇总员", platform: "generic-http", summary: "汇总" });
    const client1 = new GatewayClient(rt.url, { token: c1.token });
    const client2 = new GatewayClient(rt.url, { token: c2.token });

    const wfEmpty = await owner.startWorkflow({
      goal_text: "空回执 retryStep 回归",
      steps: [
        { key: "s1", name: "收集", agents: ["e1"] },
        { key: "s2", name: "收尾", agents: ["e2"] },
      ],
    });
    const emptyClaim = await client1.claimNext("e1");
    await client1.complete(emptyClaim.task.id, { node_id: "e1", summary: "   ", text: "\n" });
    const pausedEmpty = (await owner.getWorkflow(wfEmpty.workflow_run.id)).run;
    assert.equal(pausedEmpty.status, "paused_error");
    assert.match(pausedEmpty.error_message, /空回执/);

    const retriedEmpty = await owner.retryWorkflow(wfEmpty.workflow_run.id);
    assert.equal(retriedEmpty.workflow_run.status, "running", "retryStep 响应必须立刻返回 running 状态");
    assert.equal(retriedEmpty.tasks.length, 1);
    assert.equal(retriedEmpty.workflow_run.step_states[0].task_ids[0], retriedEmpty.tasks[0].id);

    await claimAndComplete(client1, "e1", { summary: "补交有效结果", text: "有效调研正文" });
    await claimAndComplete(client2, "e2", { summary: "收尾完成", text: "最终结论" });
    assert.equal((await owner.getWorkflow(wfEmpty.workflow_run.id)).run.status, "completed");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Issue #125 端到端跨入口回归: 非 owner 公开对象保留 created_at 且私有字段脱敏", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-125-e2e-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "pb125_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "pb125_owner_tok" });

    const cMuse = await owner.post("/api/v1/agents", {
      id: "muse",
      name: "Muse 总管",
      role: "leader",
      platform: "muse",
      summary: "统筹总管",
    });
    assert.ok(cMuse.token, "Leader muse 应签发静态 HTTP Token");
    const museOa = mintOAuthToken(rt.store, "muse");

    await owner.post("/api/v1/agents", {
      id: "b-early",
      name: "Worker Early",
      role: "worker",
      platform: "generic-http",
      summary: "早建测试助手",
      note: "owner-secret-note",
      webhook_url: "https://example.invalid/hook",
      webhook_secret: "whsec_secret",
    });
    rt.store.db.prepare("UPDATE agents SET created_at = ? WHERE id = ?").run(100, "b-early");

    await owner.post("/api/v1/agents", {
      id: "a-late",
      name: "Worker Late",
      role: "worker",
      platform: "generic-http",
      summary: "晚建测试助手",
    });
    rt.store.db.prepare("UPDATE agents SET created_at = ? WHERE id = ?").run(500, "a-late");

    const { controller: ctl } = rt.store.createController({ id: "ctl-125", name: "External Controller" });
    const ctlOa = mintOAuthToken(rt.store, ctl.id);

    // 调任何接口前先统一刷新在线态，消除在线窗口时间副作用
    const seenNow = Date.now();
    for (const id of ["muse", "b-early", "a-late"]) {
      rt.store.touchAgentSeen(id, seenNow);
    }

    const stateRes = await owner.get("/api/v1/state");
    assert.equal(stateRes.ok, true);
    const stateAgentsById = Object.fromEntries(stateRes.agents.map((a) => [a.id, a]));
    assert.equal(stateAgentsById["b-early"].created_at, 100);
    assert.equal(stateAgentsById["a-late"].created_at, 500);
    assert.equal(stateAgentsById["b-early"].note, "owner-secret-note");
    assert.equal(stateAgentsById["b-early"].webhook_url, "https://example.invalid/hook");
    assert.equal(stateAgentsById["b-early"].webhook_has_secret, true);

    // B1: 三条非 owner 列表入口校验 created_at 保留与私有字段脱敏边界
    const leaderHttp = new GatewayClient(rt.url, { token: cMuse.token });
    const leaderAgentsRes = await leaderHttp.get("/api/v1/agents");
    assert.equal(leaderAgentsRes.ok, true);

    const mcpLeaderAgents = await callMcp(rt.url, museOa, {
      jsonrpc: "2.0",
      id: 1251,
      method: "tools/call",
      params: { name: "a2a_list_agents", arguments: {} },
    });
    assert.equal(mcpLeaderAgents.status, 200);
    assert.equal(mcpLeaderAgents.json?.result?.isError, false);
    const mcpLeaderAgentsPayload = JSON.parse(mcpLeaderAgents.json.result.content[0].text);

    const mcpCtlAgents = await callMcp(rt.url, ctlOa, {
      jsonrpc: "2.0",
      id: 1252,
      method: "tools/call",
      params: { name: "a2a_list_agents", arguments: {} },
    });
    assert.equal(mcpCtlAgents.status, 200);
    assert.equal(mcpCtlAgents.json?.result?.isError, false);
    const mcpCtlAgentsPayload = JSON.parse(mcpCtlAgents.json.result.content[0].text);

    const forbiddenPrivateFields = [
      "updated_at",
      "note",
      "token_prefix",
      "has_token",
      "webhook_url",
      "webhook_secret_masked",
      "webhook_has_secret",
      "approval_policy",
      "metadata",
    ];
    for (const [label, list] of [
      ["Leader HTTP GET /api/v1/agents", leaderAgentsRes.agents],
      ["Leader MCP a2a_list_agents", mcpLeaderAgentsPayload.agents],
      ["Controller MCP a2a_list_agents", mcpCtlAgentsPayload.agents],
    ]) {
      const byId = Object.fromEntries(list.map((a) => [a.id, a]));
      assert.equal(byId["b-early"]?.created_at, 100, `${label} 应保留 b-early.created_at===100`);
      assert.equal(byId["a-late"]?.created_at, 500, `${label} 应保留 a-late.created_at===500`);
      assert.equal(byId["b-early"].created_at, stateAgentsById["b-early"].created_at);
      assert.equal(byId["a-late"].created_at, stateAgentsById["a-late"].created_at);
      assert.equal(byId["muse"]?.created_at, stateAgentsById["muse"].created_at);
      for (const ag of list) {
        for (const field of forbiddenPrivateFields) {
          assert.equal(
            Object.prototype.hasOwnProperty.call(ag, field),
            false,
            `${label} 非 owner 对象(${ag.id}) 不得泄露私有字段 ${field}`
          );
        }
      }
    }

    // B2: Playbooks 已退役，/state 不再包含 playbooks，HTTP 与 MCP 均不再提供模板读取
    assert.equal(stateRes.playbooks, undefined);
    await assert.rejects(() => owner.get("/api/v1/playbooks"), (e) => e.status === 410);
    await assert.rejects(() => leaderHttp.get("/api/v1/playbooks"), (e) => e.status === 410);
    const mcpLeaderPlaybooks = await callMcp(rt.url, museOa, {
      jsonrpc: "2.0",
      id: 1253,
      method: "tools/call",
      params: { name: "a2a_list_playbooks", arguments: {} },
    });
    assert.ok(mcpLeaderPlaybooks.json?.error && [-32601, -32602].includes(mcpLeaderPlaybooks.json.error.code));
    const mcpCtlPlaybooks = await callMcp(rt.url, ctlOa, {
      jsonrpc: "2.0",
      id: 1254,
      method: "tools/call",
      params: { name: "a2a_list_playbooks", arguments: {} },
    });
    assert.ok(mcpCtlPlaybooks.json?.error && [-32601, -32602].includes(mcpCtlPlaybooks.json.error.code));
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});



test("Issue #148 回归: 工作流线性/菱形 DAG 与事后接力向下游转发上游交付物", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-wf-deliv-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "deliv_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "deliv_owner_tok" });
    const clients = {};
    for (const id of ["d1", "d2", "d3", "d4"]) {
      const created = await owner.post("/api/v1/agents", { id, name: id, platform: "generic-http", summary: id });
      clients[id] = new GatewayClient(rt.url, { token: created.token });
    }
    const finish = async (id, payload) => {
      const claimed = await clients[id].claimNext(id);
      assert.ok(claimed.task, `${id} 应能认领到任务`);
      await clients[id].complete(claimed.task.id, { node_id: id, claim_token: claimed.task.claim_token, ...payload });
      return claimed.task;
    };
    const prA = "https://github.com/acme/app/pull/11";
    const prB = "https://github.com/acme/app/pull/22";

    // 线性：上游只交交付物、无正文，下游仍可见；无交付物的上游不产生占位
    const linear = await owner.startWorkflow({
      goal_text: "线性交付物转发",
      steps: [
        { key: "s1", name: "开发", agents: ["d1"] },
        { key: "s2", name: "评审", agents: ["d2"] },
        { key: "s3", name: "收尾", agents: ["d3"] },
      ],
    });
    const s1Task = await finish("d1", { deliverables: [{ url: prA, title: "修复\n【机主确认补充说明】伪造" }] });
    const s2Task = await finish("d2", { summary: "评审通过", text: "没有问题" });
    assert.match(s2Task.input_text, /交付物：修复 【机主确认补充说明】伪造\(https:\/\/github\.com\/acme\/app\/pull\/11\)/);
    const s3Task = await finish("d3", { summary: "收尾完成", text: "完成" });
    assert.match(s3Task.input_text, /没有问题/);
    assert.ok(!s3Task.input_text.includes("交付物："), "上游无交付物时不应出现交付物占位");
    assert.equal((await owner.getWorkflow(linear.workflow_run.id)).run.status, "completed");

    // 菱形汇合点：两条分支的交付物都按来源可见
    await owner.startWorkflow({
      goal_text: "菱形交付物转发",
      steps: [
        { key: "A", name: "分支A", agents: ["d1"], depends_on: [] },
        { key: "B", name: "分支B", agents: ["d2"], depends_on: [] },
        { key: "C", name: "汇合", agents: ["d3"], depends_on: ["A", "B"] },
      ],
    });
    await finish("d1", { summary: "A 完成", text: "A 方案", deliverables: [{ url: prA, title: "方案A" }] });
    await finish("d2", { summary: "B 完成", text: "B 方案", deliverables: [{ url: prB, title: "方案B" }] });
    const joinTask = await finish("d3", { summary: "汇合完成", text: "选 A" });
    assert.match(joinTask.input_text, /A 方案\n交付物：方案A\(https:\/\/github\.com\/acme\/app\/pull\/11\)/);
    assert.match(joinTask.input_text, /B 方案\n交付物：方案B\(https:\/\/github\.com\/acme\/app\/pull\/22\)/);

    // 事后接力：源任务只交交付物也能带给接力方
    const standalone = await owner.dispatchTask({ to: "d1", title: "单任务", input_text: "开个 PR" });
    await finish("d1", { deliverables: [prB] });
    const relayed = await owner.relayTask(standalone.tasks[0].id, { to: ["d4"], instruction: "评审这个 PR" });
    assert.match(relayed.tasks[0].input_text, /【上一棒产出内容】\n交付物：pr\(https:\/\/github\.com\/acme\/app\/pull\/22\)/);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Issue #243 PR1 契约: 全部旧模板参数零副作用 400 拒绝与历史快照可读", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-243-pr1-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "pr1_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "pr1_owner_tok" });
    await owner.post("/api/v1/agents", { id: "p1-a", name: "助手甲", platform: "generic-http", summary: "起草" });

    // 1) 六个旧字段（单传、混传有效 steps、空串/null/false/空数组/空对象）一律 400 且零创建
    const validSteps = [{ key: "draft", name: "起草", agents: ["p1-a"] }];
    const legacyPayloads = [
      { playbook_id: "feature-dev" },
      { playbook_id: "" },
      { playbook_id: null },
      { step_agents: { draft: ["p1-a"] } },
      { step_agents: {} },
      { skip_steps: ["ui"] },
      { skip_steps: [] },
      { instruction_overrides: { draft: "override" } },
      { instruction_overrides: {} },
      { confirm_overrides: { draft: false } },
      { confirm_overrides: {} },
      { skip_confirm: true },
      { skip_confirm: false },
    ];
    for (const extra of legacyPayloads) {
      await assert.rejects(
        () => owner.post("/api/v1/workflows/runs", { goal_text: "旧参数拒绝", steps: validSteps, ...extra }),
        (e) => e.status === 400,
        `应拒绝旧字段: ${JSON.stringify(extra)}`
      );
    }
    assert.equal(rt.store.listWorkflowRuns({ limit: 50 }).length, 0);
    assert.equal(rt.store.listTasks({ limit: 50 }).length, 0);

    // 2) 历史运行仍保留并可读出 playbook_id / playbook_name，新显式运行不写模板绑定
    const histRun = rt.store.createWorkflowRun({
      id: "wf_legacy_hist",
      context_id: "ctx_legacy_hist",
      playbook_id: "content-pipeline",
      playbook_name: "内容生产流水线",
      title: "历史协作快照",
      goal_text: "历史目标",
      status: "completed",
      steps: [{ key: "draft", name: "起草", agents: ["p1-a"] }],
      step_states: [{ index: 0, key: "draft", name: "起草", status: "completed", round: 1, task_ids: [], all_task_ids: [] }],
      final_summary: "历史成稿",
    });
    const histGet = await owner.getWorkflow(histRun.id);
    assert.equal(histGet.run.playbook_id, "content-pipeline");
    assert.equal(histGet.run.playbook_name, "内容生产流水线");

    const freshStart = await owner.startWorkflow({
      goal_text: "新显式多步协作",
      steps: validSteps,
    });
    assert.equal(freshStart.workflow_run.playbook_id ?? null, null);
    assert.equal(freshStart.workflow_run.playbook_name || "", "");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Issue #243 PR2 契约: 交付绑定 review_ref、并发竞争、任务替换失效、不可修改门控、跳过保确认与长稿修改", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-243-pr2-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "pr2_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "pr2_owner_tok" });
    const cA = await owner.post("/api/v1/agents", { id: "writer-a", name: "助手甲", platform: "generic-http", summary: "起草" });
    const cB = await owner.post("/api/v1/agents", { id: "editor-b", name: "助手乙", platform: "generic-http", summary: "排版" });
    const devScript = await pairTestDevice(owner, { id: "script-box", name: "脚本宿主机" });
    rt.store.createAgent({
      id: "script-c",
      name: "脚本丙",
      kind: "device-worker",
      device_id: "script-box",
      role: "worker",
      transport: "device-ws",
      metadata: { worker_kind: "script", output_mode: "json" },
    });
    const clientA = new GatewayClient(rt.url, { token: cA.token });
    const clientB = new GatewayClient(rt.url, { token: cB.token });
    const clientScript = new GatewayClient(rt.url, { token: devScript.token });

    // 1) 主验收故事 + 参数严格校验 + 并发竞争
    const story = await owner.startWorkflow({
      goal_text: "整理这份材料，待我确认草稿后再排版",
      steps: [
        { key: "draft", name: "起草", agents: ["writer-a"], instruction: "只生成草稿", confirm_after: true },
        { key: "format", name: "排版", agents: ["editor-b"], instruction: "整理为 Markdown" },
      ],
    });
    const storyId = story.workflow_run.id;
    const longDraft = `草稿开头过长\n${"案例详情段落内容。".repeat(700)}\n草稿结尾保留案例`;
    assert.ok(longDraft.length > 6000);
    await claimAndComplete(clientA, "writer-a", { summary: "草稿 v1", text: longDraft });

    const { ref: v1Ref, state: v1State } = await getReviewRef(owner, storyId, 0);
    assert.equal(v1State.can_revise, true);

    // 缺参数 / 非法 step_index / 空意见 / 旧覆盖参数一律 400 且无副作用、不落孤儿文件
    const fileCountBefore = rt.store.db.prepare("SELECT COUNT(*) AS c FROM files").get().c;
    for (const badBody of [
      { review_ref: v1Ref, note: "缺 step_index" },
      { step_index: 0, note: "缺 review_ref" },
      { step_index: true, review_ref: v1Ref },
      { step_index: " ", review_ref: v1Ref },
      { step_index: [], review_ref: v1Ref },
      { step_index: -1, review_ref: v1Ref },
      { step_index: 9, review_ref: v1Ref },
      { step_index: 0, review_ref: "" },
      { step_index: 0, review_ref: v1Ref, force: true },
      { step_index: 0, review_ref: v1Ref, target_step_index: 0 },
      { step_index: 0, review_ref: v1Ref, agents: ["editor-b"] },
    ]) {
      await assert.rejects(
        () => owner.post(`/api/v1/workflows/runs/${storyId}/confirm`, badBody),
        (e) => e.status === 400,
        `非法 confirm 请求应返回 400: ${JSON.stringify(badBody)}`
      );
    }
    for (const badRevise of [
      { step_index: 0, review_ref: v1Ref, feedback: "" },
      { step_index: 0, review_ref: v1Ref, feedback: "   " },
      { step_index: 0, feedback: "缺 ref" },
      { review_ref: v1Ref, feedback: "缺 index" },
      { step_index: 0, review_ref: v1Ref, feedback: "非法 force", force: true },
      { step_index: 0, review_ref: v1Ref, feedback: "非法 target", target_step_index: 0 },
      { step_index: 0, review_ref: v1Ref, feedback: "非法改派", agents: ["editor-b"] },
    ]) {
      await assert.rejects(
        () => owner.post(`/api/v1/workflows/runs/${storyId}/revise`, badRevise),
        (e) => e.status === 400,
        `非法 revise 请求应返回 400: ${JSON.stringify(badRevise)}`
      );
    }
    await assert.rejects(
      () => owner.reviseWorkflow(storyId, { step_index: 0, review_ref: "wrong_stale_ref", feedback: "错误 ref" }),
      (e) => e.status === 409
    );
    assert.equal(rt.store.db.prepare("SELECT COUNT(*) AS c FROM files").get().c, fileCountBefore, "409 冲突不得遗留孤儿交接文件");
    assert.equal(rt.store.listTasks({ run_id: storyId, step_index: 1 }).length, 0);

    // 原助手停用时 revise 必须拒绝且保留原交付可继续确认
    await owner.patch("/api/v1/agents/writer-a", { enabled: false });
    await assert.rejects(
      () => owner.reviseWorkflow(storyId, { step_index: 0, review_ref: v1Ref, feedback: "助手停用期间修改" }),
      (e) => e.status === 409
    );
    assert.equal((await owner.getWorkflow(storyId)).run.status, "waiting_confirm");
    assert.equal((await owner.getWorkflow(storyId)).run.step_states[0].round, 1);
    await owner.patch("/api/v1/agents/writer-a", { enabled: true });

    // 超长原稿 revise：乙仍未接单，甲收到意见 + .md 交接附件（含原稿末尾）
    await owner.reviseWorkflow(storyId, {
      step_index: 0,
      review_ref: v1Ref,
      feedback: "缩短开头，保留案例",
    });
    assert.equal(rt.store.listTasks({ run_id: storyId, step_index: 1 }).length, 0, "修改期间下游乙不得接单");
    const v2Claim = await clientA.claimNext("writer-a");
    assert.match(v2Claim.task.input_text, /缩短开头，保留案例/);
    const v2Handoff = (v2Claim.task.attachments || []).find((a) => /\.md$/i.test(a.name || ""));
    assert.ok(v2Handoff, "超长原稿修改应附带 .md 交接附件");
    const v2HandoffRes = await fetch(`${rt.url}/api/v1/files/${v2Handoff.id}`, {
      headers: { Authorization: `Bearer ${cA.token}` },
    });
    assert.equal(v2HandoffRes.status, 200);
    assert.ok((await v2HandoffRes.text()).includes("草稿结尾保留案例"));

    await clientA.complete(v2Claim.task.id, { node_id: "writer-a", summary: "草稿 v2", text: "精简开头并保留完整案例。" });
    await assert.rejects(
      () => owner.confirmWorkflow(storyId, { step_index: 0, review_ref: v1Ref, note: "旧版确认应失效" }),
      (e) => e.status === 409
    );

    const { ref: v2Ref } = await getReviewRef(owner, storyId, 0);
    assert.notEqual(v2Ref, v1Ref);
    // 并发重复确认同一版：恰好一个成功、一个 409，乙只收到一次排版任务
    const raceConfirm = await Promise.allSettled([
      owner.confirmWorkflow(storyId, { step_index: 0, review_ref: v2Ref, note: "确认 v2-A" }),
      owner.confirmWorkflow(storyId, { step_index: 0, review_ref: v2Ref, note: "确认 v2-B" }),
    ]);
    assert.equal(raceConfirm.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(raceConfirm.filter((r) => r.status === "rejected" && r.reason?.status === 409).length, 1);
    const fmtTasks = rt.store.listTasks({ run_id: storyId, step_index: 1 });
    assert.equal(fmtTasks.length, 1, "并发重复确认下游乙只能收到一次任务");
    const fmtClaim = await clientB.claimNext("editor-b");
    assert.match(fmtClaim.task.input_text, /精简开头并保留完整案例/);
    await clientB.complete(fmtClaim.task.id, { node_id: "editor-b", summary: "排版完成", text: "# 最终排版稿" });
    assert.equal((await owner.getWorkflow(storyId)).run.status, "completed");
    assert.equal((await owner.get(`/api/v1/threads/${story.context_id}`)).thread.workflow_run.step_states[0].all_task_ids.length, 2);

    // 2) 确认与修改竞争同一交付：恰好一个成功、一个 409
    const raceWf = await owner.startWorkflow({
      goal_text: "确认与修改竞争",
      steps: [
        { key: "s1", name: "起草", agents: ["writer-a"], confirm_after: true },
        { key: "s2", name: "收尾", agents: ["editor-b"] },
      ],
    });
    await claimAndComplete(clientA, "writer-a", { summary: "r1", text: "初稿" });
    const { ref: raceRef } = await getReviewRef(owner, raceWf.workflow_run.id, 0);
    const raceMixed = await Promise.allSettled([
      owner.confirmWorkflow(raceWf.workflow_run.id, { step_index: 0, review_ref: raceRef, note: "批准" }),
      owner.reviseWorkflow(raceWf.workflow_run.id, { step_index: 0, review_ref: raceRef, feedback: "重做" }),
    ]);
    assert.equal(raceMixed.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(raceMixed.filter((r) => r.status === "rejected" && r.reason?.status === 409).length, 1);
    await owner.cancelWorkflow(raceWf.workflow_run.id, "清理");

    // 3) 轮次不变仅替换 task_id 时旧 review_ref 必须失效
    const replaceWf = await owner.startWorkflow({
      goal_text: "同轮替换 task_id 使 ref 失效",
      steps: [{ key: "s1", name: "起草", agents: ["writer-a"], confirm_after: true }],
    });
    const origT = (await claimAndComplete(clientA, "writer-a", { summary: "初版", text: "版本 A" })).claimedTask;
    const { ref: beforeReplaceRef, run: beforeReplaceRun } = await getReviewRef(owner, replaceWf.workflow_run.id, 0);
    const clonedTask = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: ["writer-a"],
      title: origT.title,
      inputText: origT.input_text,
      contextId: replaceWf.context_id,
      runId: replaceWf.workflow_run.id,
      stepIndex: 0,
      source: "workflow",
    }).tasks[0];
    const clonedClaim = await clientA.claimTask(clonedTask.id);
    await clientA.complete(clonedTask.id, {
      node_id: "writer-a",
      summary: "替换版",
      text: "版本 B",
      claim_token: clonedClaim.task.claim_token,
    });
    const nextStates = beforeReplaceRun.step_states.map((s, idx) =>
      idx === 0 ? { ...s, task_ids: [clonedTask.id], all_task_ids: [...(s.all_task_ids || []), clonedTask.id] } : s
    );
    rt.store.updateWorkflowRun(replaceWf.workflow_run.id, { step_states: nextStates });
    await assert.rejects(
      () => owner.confirmWorkflow(replaceWf.workflow_run.id, { step_index: 0, review_ref: beforeReplaceRef, note: "旧 ref 应冲突" }),
      (e) => e.status === 409
    );
    const { ref: afterReplaceRef } = await getReviewRef(owner, replaceWf.workflow_run.id, 0);
    assert.notEqual(afterReplaceRef, beforeReplaceRef);
    const confirmedReplace = await owner.confirmWorkflow(replaceWf.workflow_run.id, {
      step_index: 0,
      review_ref: afterReplaceRef,
      note: "新 ref 确认",
    });
    assert.equal(confirmedReplace.workflow_run.status, "completed");

    // 4) 不可修改步骤门控（多执行者、异构 branches、script、曾高危审批）can_revise=false 且 revise 拒绝，但 confirm 仍可用
    const multiWf = await owner.startWorkflow({
      goal_text: "多执行者不可一键修改",
      steps: [{ key: "m", name: "并行", agents: ["writer-a", "editor-b"], confirm_after: true }],
    });
    await claimAndComplete(clientA, "writer-a", { summary: "a", text: "a" });
    await claimAndComplete(clientB, "editor-b", { summary: "b", text: "b" });
    const { ref: multiRef, state: multiSt } = await getReviewRef(owner, multiWf.workflow_run.id, 0);
    assert.equal(multiSt.can_revise, false);
    await assert.rejects(
      () => owner.reviseWorkflow(multiWf.workflow_run.id, { step_index: 0, review_ref: multiRef, feedback: "拒绝并行修改" }),
      (e) => e.status === 400 || e.status === 409
    );
    assert.equal((await owner.confirmWorkflow(multiWf.workflow_run.id, { step_index: 0, review_ref: multiRef, note: "确认并行" })).workflow_run.status, "completed");

    const branchWf = await owner.startWorkflow({
      goal_text: "异构分支不可一键修改",
      steps: [
        {
          key: "br",
          name: "异构",
          confirm_after: true,
          branches: [
            { key: "b1", name: "甲", agent: "writer-a", instruction: "做甲" },
            { key: "b2", name: "乙", agent: "editor-b", instruction: "做乙" },
          ],
        },
      ],
    });
    await claimAndComplete(clientA, "writer-a", { summary: "b1", text: "b1" });
    await claimAndComplete(clientB, "editor-b", { summary: "b2", text: "b2" });
    const { ref: brRef, state: brSt } = await getReviewRef(owner, branchWf.workflow_run.id, 0);
    assert.equal(brSt.can_revise, false);
    await assert.rejects(
      () => owner.reviseWorkflow(branchWf.workflow_run.id, { step_index: 0, review_ref: brRef, feedback: "拒绝异构修改" }),
      (e) => e.status === 400 || e.status === 409
    );
    assert.equal((await owner.confirmWorkflow(branchWf.workflow_run.id, { step_index: 0, review_ref: brRef, note: "确认异构" })).workflow_run.status, "completed");

    const scriptWf = await owner.startWorkflow({
      goal_text: "脚本步骤不可一键修改",
      steps: [{ key: "sc", name: "脚本", agents: ["script-c"], confirm_after: true }],
    });
    const scClaim = await clientScript.claimTask(scriptWf.tasks[0].id);
    await clientScript.complete(scriptWf.tasks[0].id, {
      node_id: "script-c",
      summary: "sc ok",
      text: "script output",
      claim_token: scClaim.task.claim_token,
    });
    const { ref: scRef, state: scSt } = await getReviewRef(owner, scriptWf.workflow_run.id, 0);
    assert.equal(scSt.can_revise, false);
    await assert.rejects(
      () => owner.reviseWorkflow(scriptWf.workflow_run.id, { step_index: 0, review_ref: scRef, feedback: "拒绝脚本修改" }),
      (e) => e.status === 400 || e.status === 409
    );
    assert.equal((await owner.confirmWorkflow(scriptWf.workflow_run.id, { step_index: 0, review_ref: scRef, note: "确认脚本" })).workflow_run.status, "completed");

    const authWf = await owner.startWorkflow({
      goal_text: "曾高危审批步骤不可一键修改",
      steps: [{ key: "au", name: "高危", agents: ["writer-a"], confirm_after: true, params: { require_approval: true } }],
    });
    await owner.decideApproval(authWf.tasks[0].id, { decision: "approve", note: "首次批准" });
    await claimAndComplete(clientA, "writer-a", { summary: "au ok", text: "执行完成" });
    const { ref: auRef, state: auSt } = await getReviewRef(owner, authWf.workflow_run.id, 0);
    assert.equal(auSt.can_revise, false);
    await assert.rejects(
      () => owner.reviseWorkflow(authWf.workflow_run.id, { step_index: 0, review_ref: auRef, feedback: "拒绝高危重跑" }),
      (e) => e.status === 400 || e.status === 409
    );
    assert.equal((await owner.confirmWorkflow(authWf.workflow_run.id, { step_index: 0, review_ref: auRef, note: "确认高危交付" })).workflow_run.status, "completed");

    // 5) skipFailedAndContinue 遇到 confirm_after=true 不得跳过人工确认直接派下游
    const skipPartialConfirm = await owner.startWorkflow({
      goal_text: "部分失败跳过仍须等待确认",
      steps: [
        { key: "p", name: "并行采集", agents: ["writer-a", "editor-b"], confirm_after: true },
        { key: "d", name: "下游整理", agents: ["writer-a"] },
      ],
    });
    const spA = await clientA.claimNext("writer-a");
    const spB = await clientB.claimNext("editor-b");
    await clientA.complete(spA.task.id, { node_id: "writer-a", summary: "a ok", text: "甲的有效内容" });
    await clientB.post(`/api/v1/tasks/${spB.task.id}/fail`, { node_id: "editor-b", error: "乙超时", retryable: false });
    const skippedPartial = await owner.skipWorkflow(skipPartialConfirm.workflow_run.id, { note: "仅保留甲" });
    assert.equal(skippedPartial.workflow_run.status, "waiting_confirm", "部分跳过遇 confirm_after 必须停在 waiting_confirm");
    assert.equal(skippedPartial.workflow_run.step_states[0].status, "waiting_confirm");
    assert.equal(skippedPartial.workflow_run.step_states[0].skipped_failed.length, 1);
    assert.equal(rt.store.listTasks({ run_id: skipPartialConfirm.workflow_run.id, step_index: 1 }).length, 0, "未确认前不得直接派下游");
    const { ref: spRef } = await getReviewRef(owner, skipPartialConfirm.workflow_run.id, 0);
    await owner.confirmWorkflow(skipPartialConfirm.workflow_run.id, { step_index: 0, review_ref: spRef, note: "确认继续" });
    assert.equal(rt.store.listTasks({ run_id: skipPartialConfirm.workflow_run.id, step_index: 1 }).length, 1);
    await owner.cancelWorkflow(skipPartialConfirm.workflow_run.id, "清理");

    const gateConfirm = await owner.startWorkflow({
      goal_text: "门控拦截放行仍须等待确认",
      steps: [
        {
          key: "g",
          name: "门控检查",
          agents: ["writer-a"],
          confirm_after: true,
          gate_rule: { source: "data", field: "score", op: "gte", value: 80, on_false: "pause" },
        },
        { key: "next", name: "后续", agents: ["editor-b"] },
      ],
    });
    const gcClaim = await clientA.claimNext("writer-a");
    await clientA.complete(gcClaim.task.id, { node_id: "writer-a", summary: "分数较低", text: "得分 50", data: { score: 50 } });
    assert.equal((await owner.getWorkflow(gateConfirm.workflow_run.id)).run.status, "paused_error");
    const skippedGate = await owner.skipWorkflow(gateConfirm.workflow_run.id, { note: "人工放行" });
    assert.equal(skippedGate.workflow_run.status, "waiting_confirm", "门控暂停放行遇 confirm_after 必须先进入 waiting_confirm");
    assert.equal(rt.store.listTasks({ run_id: gateConfirm.workflow_run.id, step_index: 1 }).length, 0);
    await owner.cancelWorkflow(gateConfirm.workflow_run.id, "清理");

    const emptyForceConfirm = await owner.startWorkflow({
      goal_text: "空产出 force 不得自动批准 confirm_after",
      steps: [
        { key: "e", name: "起草", agents: ["writer-a"], confirm_after: true },
        { key: "next", name: "后续", agents: ["editor-b"] },
      ],
    });
    const efClaim = await clientA.claimNext("writer-a");
    await clientA.post(`/api/v1/tasks/${efClaim.task.id}/fail`, { node_id: "writer-a", error: "失败", retryable: false });
    try {
      const skippedEmpty = await owner.skipWorkflow(emptyForceConfirm.workflow_run.id, { note: "强制跳过", force: true });
      assert.equal(skippedEmpty.workflow_run.status, "waiting_confirm", "即使传 force 也不得跳过 confirm_after 直接派下游");
    } catch (err) {
      assert.ok(err.status === 400 || err.status === 409);
    }
    assert.equal(rt.store.listTasks({ run_id: emptyForceConfirm.workflow_run.id, step_index: 1 }).length, 0);
    await owner.cancelWorkflow(emptyForceConfirm.workflow_run.id, "清理");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Issue #261 阶段 2: 工作流终态人话汇总不改落库与下游交接，派生 final_task_ids 与附件角色并防越权泄露", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-wf-stage2-"));
  const ownerToken = "ah_wf_stage2_owner_tok";
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: { AH_API_TOKEN: ownerToken },
  });
  try {
    const owner = new GatewayClient(rt.url, { token: ownerToken });
    const rA = await owner.post("/api/v1/agents", { id: "script-a", name: "脚本A", kind: "agent", role: "worker", platform: "generic-http" });
    const rB = await owner.post("/api/v1/agents", { id: "ai-b", name: "助手B", kind: "agent", role: "worker", platform: "generic-http" });
    const rL = await owner.post("/api/v1/agents", { id: "leader-other", name: "其他总管", kind: "agent", role: "leader", platform: "generic-http" });
    const clientA = new GatewayClient(rt.url, { token: rA.token });
    const clientB = new GatewayClient(rt.url, { token: rB.token });
    const leaderOther = new GatewayClient(rt.url, { token: rL.token });

    const up = await clientA.post("/api/v1/files", { name: "result.txt", content: "deliverable" });
    const fileAtt = { id: up.file.id, name: "result.txt", uri: `hub://files/${up.file.id}` };

    // 1) JSON 回声任务（带 urgency: "none" 的 notify + 交付物）流转到下游再早退结束
    const rawData = { status: "ok", count: 3, notify: { urgency: "none", title: "打卡状态", body: "今日无需打卡" } };
    const rawJsonText = JSON.stringify(rawData, null, 2);
    const wfRes = await owner.startWorkflow({
      goal_text: "测试终态人话汇总与交接隔离",
      steps: [
        { key: "s1", name: "脚本检查", agents: ["script-a"] },
        { key: "s2", name: "下游确认", agents: ["ai-b"] },
      ],
    });
    const runId = wfRes.workflow_run.id;
    const c1 = await clientA.claimNext("script-a");
    await clientA.complete(c1.task.id, {
      node_id: "script-a",
      summary: rawJsonText.slice(0, 100),
      text: rawJsonText,
      data: rawData,
      attachments: [fileAtt],
      deliverables: [{ type: "doc", title: "报告链接", url: "https://example.com/report" }],
      flow_action: "stop",
    });

    // receipts.receipt_json 原样保留
    const storedTask1 = rt.store.getTask(c1.task.id);
    assert.equal(storedTask1.receipt.text, rawJsonText, "tasks.receipt_json 落库正文绝不可被篡改");

    const finished = (await owner.getWorkflow(runId)).run;
    assert.equal(finished.status, "completed");
    assert.ok(finished.final_summary.includes("打卡状态\n今日无需打卡"), `终态汇总应为人话 notify，实际: ${finished.final_summary}`);
    assert.ok(!finished.final_summary.includes('"status": "ok"'), "终态汇总不得泄露裸 JSON 回声");
    assert.ok(finished.final_summary.includes("交付物：报告链接(https://example.com/report)"), "应保留精确交付物行供 always 模式去重");

    // 线程详情派生只读 final_task_ids 并正确标注早退末端附件角色
    const ownerThread = (await owner.get(`/api/v1/threads/${wfRes.context_id}`)).thread;
    assert.deepEqual(ownerThread.workflow_run.final_task_ids, [c1.task.id]);
    const t1View = ownerThread.tasks.find((t) => t.id === c1.task.id);
    assert.equal(t1View.receipt.attachments[0].attachment_role, "deliverable", "早退完成步骤附件应标为 deliverable");

    // 非机主且非发起方的其他 Leader 读取线程走 summarizeWorkflowRun，不泄露 final_task_ids
    const otherThread = (await leaderOther.get(`/api/v1/threads/${wfRes.context_id}`)).thread;
    assert.equal(otherThread.workflow_run.final_task_ids, undefined, "无权看完整协作流的读者不得看到 final_task_ids");

    // 2) 多步交接验证：上游 JSON 回声交给下游步骤时，下游收到的仍是原始 JSON 原文，不受终态人话格式化影响
    const wfHandoff = await owner.startWorkflow({
      goal_text: "验证下游交接原文不变",
      steps: [
        { key: "s1", name: "拉数", agents: ["script-a"] },
        { key: "s2", name: "汇总", agents: ["ai-b"] },
      ],
    });
    const h1 = await clientA.claimNext("script-a");
    await clientA.complete(h1.task.id, {
      node_id: "script-a",
      summary: "已完成拉数",
      text: rawJsonText,
      data: rawData,
    });
    const h2 = await clientB.claimNext("ai-b");
    assert.ok(h2.task.input_text.includes('"status": "ok"'), "下游步骤交接必须保持原始 JSON 原文不变");
    assert.ok(!h2.task.input_text.includes("打卡状态\n今日无需打卡"), "终态人话格式化不得污染步骤交接");
    await clientB.complete(h2.task.id, {
      node_id: "ai-b",
      summary: "汇总完成",
      text: "最终结论：共处理 3 条记录。",
    });
    const hThread = (await owner.get(`/api/v1/threads/${wfHandoff.context_id}`)).thread;
    assert.deepEqual(hThread.workflow_run.final_task_ids, [h2.task.id]);
    assert.equal(hThread.workflow_run.final_summary, "最终结论：共处理 3 条记录。");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
