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
import {
  BUILTIN_PLAYBOOKS,
  ensureBuiltinPlaybooks,
  normalizePlaybookSteps,
  suggestAgentsForPlaybook,
} from "../src/core/playbooks.mjs";
import { WebhookDispatcher, signWebhookPayload } from "../src/core/webhooks.mjs";
import { generateToken, hashToken, HubStore, serializePlaybook } from "../src/store/db.mjs";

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

test("Playbooks: 4套内置模板、个性化默认绑定保留、自定义增删改、重置与推荐算法", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-pb-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "pb_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "pb_owner_tok" });

    // 创建不同角色的 Agent 以验证模板智能推荐
    await owner.post("/api/v1/agents", {
      id: "muse",
      name: "Muse 总管",
      role: "leader",
      summary: "统筹规划与汇总",
      skills: ["planning", "orchestration", "summary"],
    });
    await owner.post("/api/v1/agents", {
      id: "dev-claude",
      name: "Claude 编程",
      role: "worker",
      summary: "编码与工程实现",
      skills: ["coding", "git"],
    });
    await owner.post("/api/v1/agents", {
      id: "qa-codex",
      name: "Codex 测试",
      role: "worker",
      summary: "独立测试与审查",
      skills: ["testing", "review", "qa"],
    });
    // 让三个节点标记为在线
    for (const id of ["muse", "dev-claude", "qa-codex"]) {
      rt.store.touchAgentSeen(id, Date.now());
    }

    const listRes = await owner.listPlaybooks();
    assert.equal(listRes.ok, true);
    const ids = listRes.playbooks.map((p) => p.id);
    for (const b of BUILTIN_PLAYBOOKS) {
      assert.ok(ids.includes(b.id), `缺少内置模板 ${b.id}`);
    }

    const devPb = listRes.playbooks.find((p) => p.id === "feature-dev");
    assert.ok(devPb.suggested_agents);
    assert.equal(devPb.suggested_agents.code[0], "dev-claude");
    assert.notEqual(
      devPb.suggested_agents.verify[0],
      devPb.suggested_agents.code[0],
      "LoopForge 风格验收步应尽量避开编码同一 Agent"
    );

    const synthPb = listRes.playbooks.find((p) => p.id === "research-synth");
    assert.equal(synthPb.suggested_agents.synthesize[0], "muse", "汇总步应优先推荐 Leader Agent");

    // suggestAgentsForPlaybook 尊重用户已保存的 default_agents
    const customBound = suggestAgentsForPlaybook(
      {
        ...synthPb,
        steps: synthPb.steps.map((s) => (s.key === "gather" ? { ...s, default_agents: ["dev-claude", "qa-codex"] } : s)),
      },
      rt.store.listAgents()
    );
    assert.deepEqual(customBound.gather, ["dev-claude", "qa-codex"]);

    // 修改内置模板 default_agents 后再调用 ensureBuiltinPlaybooks 不覆盖定制，reset 后才恢复默认
    const updatedBuiltin = await owner.put("/api/v1/playbooks/research-synth", {
      steps: synthPb.steps.map((s) => (s.key === "gather" ? { ...s, default_agents: ["qa-codex"] } : s)),
    });
    assert.equal(updatedBuiltin.ok, true);
    ensureBuiltinPlaybooks(rt.store);
    const afterEnsure = rt.store.getPlaybook("research-synth");
    assert.deepEqual(afterEnsure.steps[0].default_agents, ["qa-codex"]);

    const resetRes = await owner.post("/api/v1/playbooks/research-synth/reset", {});
    assert.equal(resetRes.ok, true);
    assert.deepEqual(resetRes.playbook.steps[0].default_agents, []);

    // 内置模板禁止删除
    await assert.rejects(() => owner.del("/api/v1/playbooks/research-synth"), /内置/);

    // 自定义模板创建、更新与删除
    const createdCustom = await owner.post("/api/v1/playbooks", {
      name: "周报整理流水线",
      description: "先搜集再成稿",
      category: "writing",
      steps: [
        { name: "收集本周进度", agents: ["dev-claude"] },
        { name: "润色成周报", agents: ["muse"] },
      ],
    });
    assert.equal(createdCustom.ok, true);
    const customId = createdCustom.playbook.id;
    const editedCustom = await owner.put(`/api/v1/playbooks/${customId}`, {
      name: "周报精修版",
      steps: createdCustom.playbook.steps,
    });
    assert.equal(editedCustom.playbook.name, "周报精修版");

    const delCustom = await owner.del(`/api/v1/playbooks/${customId}`);
    assert.equal(delCustom.ok, true);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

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

test("LoopForge 风格软件开发模板：跳过可选 ui 步、confirm 权限边界、verify 打回 code 与全历史保留", async () => {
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
      playbook_id: "feature-dev",
      goal_text: "新增导出报告按钮",
      skip_steps: ["ui"],
      step_agents: {
        plan: ["planner"],
        code: ["coder"],
        verify: ["qa"],
      },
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

    // 权限校验：Leader 不得代机主拍板确认或打回
    await assert.rejects(
      () => leaderClient.confirmWorkflow(runId, { note: "越权批准" }),
      (err) => err.status === 403 || /仅机主|权限/.test(err.message)
    );
    await assert.rejects(
      () => leaderClient.sendBackWorkflow(runId, { target_step_index: 0, feedback: "越权打回" }),
      (err) => err.status === 403 || /仅机主|权限/.test(err.message)
    );

    // 2) 机主拍板 -> 推进到编码实现
    const confirmedPlan = await owner.confirmWorkflow(runId, { note: "按钮放在右上角，兼容浅色主题" });
    assert.equal(confirmedPlan.workflow_run.status, "running");
    assert.equal(confirmedPlan.workflow_run.current_step_index, 1);

    const codeRound1 = await claimAndComplete(codeClient, "coder", {
      summary: "初版编码完成",
      text: "已修改 header.js 新增导出按钮。",
    });
    assert.match(codeRound1.claimedTask.input_text, /按钮放在右上角/);

    // 3) 独立验收测试发现缺陷 -> 进入 verify 后 confirm_after=true 停住由机主打回 code
    const verifyRound1 = await claimAndComplete(qaClient, "qa", {
      summary: "发现移动端换行问题",
      text: "问题：屏幕小于 480px 时导出按钮遮挡标题。",
    });
    assert.match(verifyRound1.claimedTask.input_text, /已修改 header\.js/);

    const atVerifyGate = await owner.getWorkflow(runId);
    assert.equal(atVerifyGate.run.status, "waiting_confirm");
    assert.equal(atVerifyGate.run.current_step_index, 2);

    // 4) 从 verify 打回 code（第 1 步，index=1）
    const sentBack = await owner.sendBackWorkflow(runId, {
      target_step_index: 1,
      feedback: "请调整小屏样式，避免遮挡标题。",
    });
    assert.equal(sentBack.workflow_run.status, "running");
    assert.equal(sentBack.workflow_run.current_step_index, 1);
    assert.equal(sentBack.workflow_run.context_id, ctxId, "打回返工必须保留同一 context_id");
    assert.equal(sentBack.workflow_run.step_states[1].round, 2);
    assert.equal(sentBack.workflow_run.step_states[1].all_task_ids.length, 2);
    assert.equal(sentBack.workflow_run.step_states[2].status, "pending");

    const codeRound2 = await claimAndComplete(codeClient, "coder", {
      summary: "已修复响应式折行",
      text: "已为导出按钮增加 flex-wrap 与最小间距，复测通过。",
    });
    assert.match(codeRound2.claimedTask.input_text, /请调整小屏样式/);
    assert.match(codeRound2.claimedTask.input_text, /导出按钮遮挡标题/);

    // 复验并拍板收尾
    await claimAndComplete(qaClient, "qa", {
      summary: "复测通过",
      text: "桌面与移动端均表现正常，验收通过。",
    });
    const finalRes = await owner.confirmWorkflow(runId, { note: "验收确认发布" });
    assert.equal(finalRes.workflow_run.status, "completed");
    assert.match(finalRes.workflow_run.final_summary, /验收通过/);

    // 校验 Thread 详情保留完整 workflow_run 与两轮任务历史
    const threadDetail = await owner.get(`/api/v1/threads/${ctxId}`);
    assert.equal(threadDetail.thread.workflow_run.id, runId);
    assert.equal(threadDetail.thread.workflow_run.step_states[1].all_task_ids.length, 2);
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

    // 2) Leader 通过 MCP 工具查看模板、发起多步协作、查询进度、发起接力与并行+汇总
    const mcpPb = await callMcp(rt.url, leadOa, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "a2a_list_playbooks", arguments: {} },
    });
    assert.equal(mcpPb.status, 200);
    const pbParsed = JSON.parse(mcpPb.json.result.content[0].text);
    assert.ok(pbParsed.playbooks.some((p) => p.id === "research-synth"));

    const mcpStart = await callMcp(rt.url, leadOa, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "a2a_start_workflow",
        arguments: {
          playbook_id: "content-pipeline",
          goal_text: "写一份版本更新说明",
          step_agents: { draft: ["worker-1"], polish: ["worker-2"] },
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

    // Worker 不得调用 Leader 专属流程工具
    const workerDenied = await callMcp(rt.url, w1Oa, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "a2a_list_playbooks", arguments: {} },
    });
    assert.equal(workerDenied.json?.result?.isError, true, "普通 Worker 不得调用 Leader 的 a2a_list_playbooks 工具");
    assert.equal(workerDenied.json?.result?.structuredContent?.error, "leader_required");

    // 3) CLI `ah workflow playbooks` / `ah workflow start` / `ah task relay` 端到端
    fs.writeFileSync(path.join(dir, "app.env"), `AH_API_TOKEN=relay_owner_tok\nAH_PUBLIC_URL=${rt.url}\n`, "utf8");
    const cliEnv = { ...process.env, AH_HOME: dir, AH_HUB_URL: rt.url, AH_API_TOKEN: "relay_owner_tok" };

    const { stdout: pbOut } = await execFileAsync(
      process.execPath,
      [path.resolve("bin/ah.mjs"), "workflow", "playbooks", "--config", dir, "--hub", rt.url, "--json"],
      { env: cliEnv }
    );
    const cliPbs = JSON.parse(pbOut);
    assert.ok(cliPbs.some((p) => p.id === "feature-dev"));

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
        "--playbook",
        "content-pipeline",
        "--goal",
        "CLI 发起协作",
        "--step-agents",
        JSON.stringify({ draft: ["worker-1"], polish: ["worker-2"] }),
        "--json",
      ],
      { env: cliEnv }
    );
    const cliRun = JSON.parse(wfStartOut);
    assert.ok(cliRun.workflow_run.id);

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
    const devCreated = await owner.post("/api/v1/devices", { id: "dev-box", name: "测试电脑" });
    const devClient = new GatewayClient(rt.url, { token: devCreated.token });

    const cLead = await owner.post("/api/v1/agents", { id: "lead-sec", name: "Muse", role: "leader", platform: "muse", summary: "总管" });
    const cSmug = await owner.post("/api/v1/agents", { id: "smug-w", name: "Smuggler", role: "worker", platform: "generic-http", summary: "工人" });
    const cDown = await owner.post("/api/v1/agents", { id: "down-w", name: "Downstream", role: "worker", platform: "generic-http", summary: "下游" });

    const leadOa = mintOAuthToken(rt.store, "lead-sec");
    const smugOa = mintOAuthToken(rt.store, "smug-w");
    const leadClient = new GatewayClient(rt.url, { token: cLead.token });
    const smugClient = new GatewayClient(rt.url, { token: cSmug.token });

    // 1) device 与 worker 不可越权调用 Playbooks / Workflows HTTP 与 MCP 接口（device / 静态 token 访 /api/v1/mcp 均返回 401）
    await assert.rejects(() => devClient.post("/api/v1/workflows/runs", { goal_text: "越权" }), (e) => e.status === 403);
    await assert.rejects(() => devClient.get("/api/v1/playbooks"), (e) => e.status === 403);
    await assert.rejects(() => smugClient.get("/api/v1/playbooks"), (e) => e.status === 403);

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
      (e) => e.status === 400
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
    rt.taskService.setWorkflowHook(() => {
      throw new Error("hook_crashed");
    });
    const hookClaim = await client1.claimNext("a1");
    await client1.complete(hookClaim.task.id, { node_id: "a1", summary: "已提交", text: "正文保留" });
    assert.equal(rt.store.getTask(hookClaim.task.id).state, "completed", "钩子失败不得回滚 Agent 完成结果");

    rt.taskService.setWorkflowHook((ev, payload) => rt.workflowService.handleTaskHook(ev, payload));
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

    const oldCodeClaim = await claimAndComplete(client1, "a1", { summary: "v1代码", text: "第一版实现" });
    await claimAndComplete(client2, "a2", { summary: "有问题", text: "发现缺陷" });
    await owner.sendBackWorkflow(wfSecond.workflow_run.id, { target_step_index: 0, feedback: "修复问题" });
    await claimAndComplete(client1, "a1", { summary: "v2代码", text: "修复后版本" });
    await claimAndComplete(client2, "a2", { summary: "通过", text: "ok" });
    await owner.confirmWorkflow(wfSecond.workflow_run.id, "通过");

    // 退回淘汰的 oldCodeClaim 不得用单任务 retry 复活；已失败的 old 任务若不在当前 task_ids 同样被拒绝
    // 这里直接将 wfSkipPartial 上一次已完成的 run 打回（先让 a2 失败以测试单任务 retry 保护）或测打回轮次上限：
    await owner.sendBackWorkflow(wfSkipPartial.workflow_run.id, { target_step_index: 0, feedback: "激活旧流程 A" });
    // 现在 A 是 active、wfSecond 是 completed -> 列表/详情/Latest 查询必须一致指向活跃的 A
    const latestRun = rt.store.getLatestWorkflowRunByContext(ctxSame);
    const threadObj = (await owner.get(`/api/v1/threads/${ctxSame}`)).thread;
    const listObj = (await owner.get("/api/v1/threads")).threads.find((t) => t.context_id === ctxSame);
    assert.equal(latestRun.id, wfSkipPartial.workflow_run.id);
    assert.equal(threadObj.workflow_run.id, wfSkipPartial.workflow_run.id);
    assert.equal(listObj.workflow.id, wfSkipPartial.workflow_run.id);
    assert.ok(threadObj.workflow_runs.length >= 2);
    // 非活跃步上的旧取消任务尝试 retryTask 应 409
    await assert.rejects(
      () => owner.post(`/api/v1/tasks/${sp2.task.id}/retry`, {}),
      (e) => e.status === 409
    );
    await owner.cancelWorkflow(wfSkipPartial.workflow_run.id, "结束");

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

    // 验证 /state 轻量投影（大正文被截断/不内联）
    const stateRes = await owner.get("/api/v1/state");
    assert.ok(Array.isArray(stateRes.playbooks) && stateRes.playbooks[0].suggested_agents);
    const slimWf = stateRes.workflow_runs.find((r) => r.id === wfLong.workflow_run.id);
    assert.equal(slimWf.final_summary, undefined);
    assert.equal(slimWf.goal_text, undefined);
    const confirmItem = stateRes.pending_confirms.find((r) => r.id === wfLong.workflow_run.id);
    assert.equal(confirmItem.step_tasks[0].receipt.text_truncated, true);
    assert.ok(confirmItem.step_tasks[0].receipt.text.length <= 2400);

    // 把交接文件 expires_at 调成过去，但流程仍未终局 -> sweepExpired 不得删除它！
    rt.store.db.prepare("UPDATE files SET expires_at = ? WHERE id = ?").run(Date.now() - 10_000, pkg1.extraAttachment.id);
    rt.fileStore.sweepExpired(Date.now());
    assert.ok(rt.store.getFileMeta(pkg1.extraAttachment.id), "未终局协作流程关联的交接文件应豁免过期清理");

    // 确认进入第 2 步后拿到交接附件，且测试丢失 handoff 附件时直接报 paused_error
    await owner.confirmWorkflow(wfLong.workflow_run.id, "继续");
    const cLong2 = await client2.claimNext("a2");
    const handoffAtt2 = cLong2.task.attachments.find((a) => a.name === "step_1_handoff.md");
    assert.ok(handoffAtt2, "第 2 步应拿到第 1 步交接附件");
    await client2.complete(cLong2.task.id, { node_id: "a2", summary: "ok", text: "ok" });

    // 删除该 handoff 附件并退回第 2 步，验证会报缺失而暂停而非静默丢失；同时测试退回轮次上限保护 (MAX_STEP_ROUNDS=5)
    const wfRound = await owner.startWorkflow({
      goal_text: "轮次上限与缺失交接检测",
      steps: [
        { key: "s1", name: "步一", agents: ["a1"] },
        { key: "s2", name: "步二", agents: ["a2"], confirm_after: true },
      ],
    });
    const r1c1 = await client1.claimNext("a1");
    await client1.complete(r1c1.task.id, { node_id: "a1", summary: "s1", text: bigBody });
    for (let round = 1; round <= 4; round++) {
      await claimAndComplete(client2, "a2", { summary: `r${round}`, text: `产出 ${round}` });
      await owner.sendBackWorkflow(wfRound.workflow_run.id, { target_step_index: 1, feedback: `退回第 ${round} 次` });
    }
    await claimAndComplete(client2, "a2", { summary: "r5", text: "产出 5" });
    await assert.rejects(
      () => owner.sendBackWorkflow(wfRound.workflow_run.id, { target_step_index: 1, feedback: "超过上限" }),
      (e) => e.status === 409
    );
    const forcedBack = await owner.sendBackWorkflow(wfRound.workflow_run.id, { target_step_index: 1, feedback: "强制放行", force: true });
    assert.equal(forcedBack.workflow_run.step_states[1].round, 6);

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
    rt.fileStore.delete(upMissingHandoff.file.id);
    const confMiss = await owner.confirmWorkflow(wfMiss.workflow_run.id, "继续");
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
    await owner.confirmWorkflow(wfOldConfirm.workflow_run.id, "通过");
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

test("Issue #117 回归: 四模板逐步预填推演、确定性排序、验收错开边界、干扰标签与遗留 skill_hints 免疫", () => {
  // 1) BUILTIN_PLAYBOOKS 全部 10 步均不含 skill_hints，保留核心字段
  const totalSteps = BUILTIN_PLAYBOOKS.reduce((acc, p) => acc + p.steps.length, 0);
  assert.equal(totalSteps, 10);
  for (const pb of BUILTIN_PLAYBOOKS) {
    for (const s of pb.steps) {
      assert.equal(Object.prototype.hasOwnProperty.call(s, "skill_hints"), false, `${pb.id}.${s.key} 不应含 skill_hints`);
      assert.ok(typeof s.instruction === "string" && s.instruction.length > 0);
      assert.equal(typeof s.prefer_leader, "boolean");
      assert.equal(typeof s.confirm_after, "boolean");
      assert.equal(typeof s.optional, "boolean");
    }
  }
  assert.equal(BUILTIN_PLAYBOOKS.find((p) => p.id === "feature-dev").steps.find((s) => s.key === "plan").confirm_after, true);
  assert.equal(BUILTIN_PLAYBOOKS.find((p) => p.id === "feature-dev").steps.find((s) => s.key === "ui").optional, true);
  assert.equal(BUILTIN_PLAYBOOKS.find((p) => p.id === "feature-dev").steps.find((s) => s.key === "verify").confirm_after, true);

  // 2) normalizePlaybookSteps 静默丢弃入参 skill_hints
  const normalized = normalizePlaybookSteps([
    { name: "调研", key: "gather", mode: "parallel", skill_hints: ["search", "coding"] },
  ]);
  assert.equal(Object.prototype.hasOwnProperty.call(normalized[0], "skill_hints"), false);

  // 3) serializePlaybook 剥离老库遗留 skill_hints 并保留 default_agents
  const serializedLegacy = serializePlaybook({
    id: "legacy-pb",
    name: "Legacy",
    builtin: 0,
    steps_json: JSON.stringify([
      { key: "code", name: "编码", mode: "single", default_agents: ["w-alpha"], skill_hints: ["coding", "git"] },
    ]),
    created_at: 1000,
    updated_at: 1000,
  });
  assert.equal(Object.prototype.hasOwnProperty.call(serializedLegacy.steps[0], "skill_hints"), false);
  assert.deepEqual(serializedLegacy.steps[0].default_agents, ["w-alpha"]);

  // 4) 拓扑 A（标准池 + 强干扰标签）与遗留 skill_hints 免疫
  const topoA = [
    { id: "muse", name: "Muse", role: "leader", online: true, enabled: true, created_at: 100, skills: ["coding", "git", "qa"] },
    { id: "w-alpha", name: "Alpha", role: "worker", online: true, enabled: true, created_at: 200, skills: ["general", "planning", "summary", "writing"] },
    { id: "w-beta", name: "Beta", role: "worker", online: true, enabled: true, created_at: 300, skills: ["coding", "testing", "review"] },
    { id: "w-off", name: "Offline", role: "worker", online: false, enabled: true, created_at: 50, skills: ["search", "coding", "writing"] },
    { id: "w-paused", name: "Paused", role: "worker", online: true, enabled: false, created_at: 10, skills: ["coding", "general"] },
  ];
  const topoAClean = topoA.map((a) => ({ ...a, skills: [] }));

  const pbById = Object.fromEntries(BUILTIN_PLAYBOOKS.map((p) => [p.id, p]));
  assert.deepEqual(suggestAgentsForPlaybook(pbById["research-synth"], topoA), {
    gather: ["w-alpha", "w-beta"],
    synthesize: ["muse"],
  });
  assert.deepEqual(suggestAgentsForPlaybook(pbById["feature-dev"], topoA), {
    plan: ["w-alpha"],
    ui: ["w-alpha"],
    code: ["w-alpha"],
    verify: ["w-beta"],
  });
  assert.deepEqual(suggestAgentsForPlaybook(pbById["multi-review"], topoA), {
    perspectives: ["w-alpha", "w-beta"],
    compare: ["muse"],
  });
  assert.deepEqual(suggestAgentsForPlaybook(pbById["content-pipeline"], topoA), {
    draft: ["w-alpha"],
    polish: ["w-alpha"],
  });

  // 构造带遗留 skill_hints 的旧模板对象 + 满干扰标签，验证输出逐键与干净版本完全一致
  for (const pb of BUILTIN_PLAYBOOKS) {
    const legacyPb = {
      ...pb,
      steps: pb.steps.map((s) => ({
        ...s,
        skill_hints: ["coding", "general", "planning", "orchestration", "summary", "testing", "review", "qa"],
      })),
    };
    assert.deepEqual(
      suggestAgentsForPlaybook(legacyPb, topoA),
      suggestAgentsForPlaybook(pb, topoAClean),
      `${pb.id} 不得受干扰标签或遗留 skill_hints 影响`
    );
  }

  // 5) 拓扑 B（小池：1 在线总管 + 1 在线执行者）
  const topoB = [
    { id: "muse", role: "leader", online: true, enabled: true, created_at: 100 },
    { id: "w-alpha", role: "worker", online: true, enabled: true, created_at: 200 },
  ];
  assert.deepEqual(suggestAgentsForPlaybook(pbById["research-synth"], topoB), {
    gather: ["w-alpha", "muse"],
    synthesize: ["muse"],
  });
  assert.deepEqual(suggestAgentsForPlaybook(pbById["feature-dev"], topoB), {
    plan: ["w-alpha"],
    ui: ["w-alpha"],
    code: ["w-alpha"],
    verify: ["muse"],
  });

  // 6) 拓扑 C（极端单在线池）
  const topoC1 = [{ id: "w-alpha", role: "worker", online: true, enabled: true, created_at: 200 }];
  assert.deepEqual(suggestAgentsForPlaybook(pbById["feature-dev"], topoC1), {
    plan: ["w-alpha"],
    ui: ["w-alpha"],
    code: ["w-alpha"],
    verify: ["w-alpha"],
  });
  const topoC2 = [
    { id: "muse", role: "leader", online: true, enabled: true, created_at: 100 },
    { id: "w-off", role: "worker", online: false, enabled: true, created_at: 50 },
  ];
  assert.deepEqual(suggestAgentsForPlaybook(pbById["feature-dev"], topoC2), {
    plan: ["muse"],
    ui: ["muse"],
    code: ["muse"],
    verify: ["muse"],
  });
  assert.deepEqual(suggestAgentsForPlaybook(pbById["research-synth"], topoC2), {
    gather: ["muse", "w-off"],
    synthesize: ["muse"],
  });

  // 7) 拓扑 D（已保存 default_agents 保护 + code 使用 default_agents 时 verify 仍避开该编码者）
  const featureWithSavedCode = {
    ...pbById["feature-dev"],
    steps: pbById["feature-dev"].steps.map((s) =>
      s.key === "code" ? { ...s, default_agents: ["w-beta"] } : s
    ),
  };
  assert.deepEqual(suggestAgentsForPlaybook(featureWithSavedCode, topoA), {
    plan: ["w-alpha"],
    ui: ["w-alpha"],
    code: ["w-beta"],
    verify: ["w-alpha"],
  });

  // 8) 确定性 tie-breaker：同分同毫秒 created_at 下乱序输入结果恒等（created_at ASC -> id ASCII ASC）
  const sameTsAgents = [
    { id: "dev--z", role: "worker", online: true, enabled: true, created_at: 1000 },
    { id: "dev--a", role: "worker", online: true, enabled: true, created_at: 1000 },
    { id: "dev--m", role: "worker", online: true, enabled: true, created_at: 1000 },
  ];
  const reversedSameTs = [...sameTsAgents].reverse();
  assert.deepEqual(
    suggestAgentsForPlaybook(pbById["feature-dev"], sameTsAgents),
    suggestAgentsForPlaybook(pbById["feature-dev"], reversedSameTs)
  );
  assert.deepEqual(suggestAgentsForPlaybook(pbById["feature-dev"], reversedSameTs), {
    plan: ["dev--a"],
    ui: ["dev--a"],
    code: ["dev--a"],
    verify: ["dev--m"],
  });
});

test("Issue #125 单元回归: b-early/a-late 探针、null/空串防护与混合缺失严格全序", () => {
  const pbById = Object.fromEntries(BUILTIN_PLAYBOOKS.map((p) => [p.id, p]));
  const featureDev = pbById["feature-dev"];
  const researchSynth = pbById["research-synth"];

  // A1: 同分早建探针正反序（b-early=100 vs a-late=500，a-late 字典序靠前但创建时间更晚）
  const probeForward = [
    { id: "b-early", role: "worker", online: true, enabled: true, created_at: 100 },
    { id: "a-late", role: "worker", online: true, enabled: true, created_at: 500 },
  ];
  const probeReversed = [...probeForward].reverse();
  for (const agents of [probeForward, probeReversed]) {
    assert.deepEqual(suggestAgentsForPlaybook(featureDev, agents), {
      plan: ["b-early"],
      ui: ["b-early"],
      code: ["b-early"],
      verify: ["a-late"],
    });
    assert.deepEqual(suggestAgentsForPlaybook(researchSynth, agents).gather, ["b-early", "a-late"]);
  }

  // A2: 双方缺失确定性降级（undefined/null/""/NaN 及省略字段场景正反序均降级 id ASCII 升序）
  const missingVariants = [
    { label: "omitted", apply: (base) => base },
    { label: "undefined", apply: (base) => ({ ...base, created_at: undefined }) },
    { label: "null", apply: (base) => ({ ...base, created_at: null }) },
    { label: "empty_string", apply: (base) => ({ ...base, created_at: "" }) },
    { label: "blank_string", apply: (base) => ({ ...base, created_at: "   " }) },
    { label: "NaN", apply: (base) => ({ ...base, created_at: Number.NaN }) },
  ];
  for (const v of missingVariants) {
    const pairForward = [
      v.apply({ id: "b-early", role: "worker", online: true, enabled: true }),
      v.apply({ id: "a-late", role: "worker", online: true, enabled: true }),
    ];
    for (const agents of [pairForward, [...pairForward].reverse()]) {
      const suggested = suggestAgentsForPlaybook(featureDev, agents);
      assert.deepEqual(suggested.code, ["a-late"], `${v.label} 双方缺失时 code 应降级 id ASCII 升序`);
      assert.deepEqual(suggested.verify, ["b-early"], `${v.label} 双方缺失时 verify 应避开 code`);
    }
  }

  // A3: null/""/false 不得被 Number() 误判为 0（即使其 id 字典序小于 b-early，也必须排在有效 created_at=100 之后）
  const bEarly = { id: "b-early", role: "worker", online: true, enabled: true, created_at: 100 };
  const invalidZeroTrapCases = [
    { id: "a-null", role: "worker", online: true, enabled: true, created_at: null },
    { id: "a-empty", role: "worker", online: true, enabled: true, created_at: "" },
    { id: "a-bool", role: "worker", online: true, enabled: true, created_at: false },
  ];
  for (const invalidAgent of invalidZeroTrapCases) {
    for (const agents of [[invalidAgent, bEarly], [bEarly, invalidAgent]]) {
      const suggested = suggestAgentsForPlaybook(featureDev, agents);
      assert.deepEqual(suggested.plan, ["b-early"], `${invalidAgent.id} 不得被误判为 0 抢占 plan`);
      assert.deepEqual(suggested.ui, ["b-early"], `${invalidAgent.id} 不得被误判为 0 抢占 ui`);
      assert.deepEqual(suggested.code, ["b-early"], `${invalidAgent.id} 不得被误判为 0 抢占 code`);
    }
  }

  // A4: 混合三节点全排列传递性（3! = 6 种排列结果恒等）
  const mixedThree = [
    { id: "a-late", role: "worker", online: true, enabled: true, created_at: 500 },
    { id: "b-missing", role: "worker", online: true, enabled: true },
    { id: "c-early", role: "worker", online: true, enabled: true, created_at: 100 },
  ];
  const permutations = [];
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      if (j === i) continue;
      const k = 3 - i - j;
      permutations.push([mixedThree[i], mixedThree[j], mixedThree[k]]);
    }
  }
  assert.equal(permutations.length, 6);
  for (const perm of permutations) {
    const fdev = suggestAgentsForPlaybook(featureDev, perm);
    const rsynth = suggestAgentsForPlaybook(researchSynth, perm);
    assert.deepEqual(fdev.code, ["c-early"]);
    assert.deepEqual(fdev.verify, ["a-late"]);
    assert.deepEqual(rsynth.gather, ["c-early", "a-late"]);
  }
});

test("Issue #125 端到端跨入口回归: 非 owner 公开对象保留 created_at，/state、HTTP 与 MCP 推荐严格一致", async () => {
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

    // B2: 5 入口 suggested_agents 逐模板逐键完全一致
    const ownerPlaybooksRes = await owner.get("/api/v1/playbooks");
    assert.equal(ownerPlaybooksRes.ok, true);

    const leaderHttpPlaybooksRes = await leaderHttp.get("/api/v1/playbooks");
    assert.equal(leaderHttpPlaybooksRes.ok, true);

    const mcpLeaderPlaybooks = await callMcp(rt.url, museOa, {
      jsonrpc: "2.0",
      id: 1253,
      method: "tools/call",
      params: { name: "a2a_list_playbooks", arguments: {} },
    });
    assert.equal(mcpLeaderPlaybooks.status, 200);
    assert.equal(mcpLeaderPlaybooks.json?.result?.isError, false);
    const mcpLeaderPlaybooksPayload = JSON.parse(mcpLeaderPlaybooks.json.result.content[0].text);

    const mcpCtlPlaybooks = await callMcp(rt.url, ctlOa, {
      jsonrpc: "2.0",
      id: 1254,
      method: "tools/call",
      params: { name: "a2a_list_playbooks", arguments: {} },
    });
    assert.equal(mcpCtlPlaybooks.status, 200);
    assert.equal(mcpCtlPlaybooks.json?.result?.isError, false);
    const mcpCtlPlaybooksPayload = JSON.parse(mcpCtlPlaybooks.json.result.content[0].text);

    const mapSuggestions = (pbs) => Object.fromEntries(pbs.map((p) => [p.id, p.suggested_agents]));
    const expectedFromState = mapSuggestions(stateRes.playbooks);

    assert.deepEqual(Object.keys(expectedFromState).sort(), [
      "content-pipeline",
      "feature-dev",
      "multi-review",
      "research-synth",
    ]);
    assert.deepEqual(expectedFromState["feature-dev"], {
      plan: ["b-early"],
      ui: ["b-early"],
      code: ["b-early"],
      verify: ["a-late"],
    });
    assert.deepEqual(expectedFromState["research-synth"], {
      gather: ["b-early", "a-late"],
      synthesize: ["muse"],
    });
    assert.deepEqual(expectedFromState["multi-review"], {
      perspectives: ["b-early", "a-late"],
      compare: ["muse"],
    });
    assert.deepEqual(expectedFromState["content-pipeline"], {
      draft: ["b-early"],
      polish: ["b-early"],
    });

    assert.deepEqual(mapSuggestions(ownerPlaybooksRes.playbooks), expectedFromState);
    assert.deepEqual(mapSuggestions(leaderHttpPlaybooksRes.playbooks), expectedFromState);
    assert.deepEqual(mapSuggestions(mcpLeaderPlaybooksPayload.playbooks), expectedFromState);
    assert.deepEqual(mapSuggestions(mcpCtlPlaybooksPayload.playbooks), expectedFromState);

    // B3: 非 owner GET /api/v1/agents 返回数组及其 reverse() 直接传入 suggestAgentsForPlaybook，与 /state 完全一致
    const publicForward = leaderAgentsRes.agents;
    const publicReversed = [...publicForward].reverse();
    for (const pb of stateRes.playbooks) {
      assert.deepEqual(suggestAgentsForPlaybook(pb, publicForward), expectedFromState[pb.id]);
      assert.deepEqual(suggestAgentsForPlaybook(pb, publicReversed), expectedFromState[pb.id]);
    }
    assert.deepEqual(suggestAgentsForPlaybook(stateRes.playbooks.find((p) => p.id === "feature-dev"), publicForward).code, ["b-early"]);
    assert.deepEqual(suggestAgentsForPlaybook(stateRes.playbooks.find((p) => p.id === "feature-dev"), publicReversed).code, ["b-early"]);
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
