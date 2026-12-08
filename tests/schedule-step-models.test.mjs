import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { assertAgentAcceptsDispatch, resolveEffectiveDispatchConfig } from "../src/core/capabilities.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { hashToken } from "../src/store/db.mjs";

function issueTestOAuthToken(store, { actorId, clientName = "StepModels Test Client" } = {}) {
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

function callMcp(client, id, name, args = {}) {
  return client.post("/api/v1/mcp", {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
}

test("capabilities: resolveEffectiveDispatchConfig 2 层解析与内嵌/禁思考模型屏蔽及 assertAgentAcceptsDispatch 精准报错", () => {
  const agyAgent = {
    id: "mac-mini--agy",
    name: "Antigravity",
    platform: "antigravity",
    worker_key: "agy",
    default_model: "claude-sonnet-4-6",
    default_thinking: "medium",
    capabilities_reported: true,
    models: [
      "gemini-4-hydrogen-medium",
      "claude-sonnet-4-6",
      "gpt-4o-no-think",
      ...Array.from({ length: 14 }, (_, i) => `extra-model-${i + 1}`),
    ],
    model_catalog: [
      { id: "gemini-4-hydrogen-medium", options: { thinking: false, thinking_embedded: true } },
      { id: "claude-sonnet-4-6" },
      { id: "gpt-4o-no-think", options: { thinking: false } },
      ...Array.from({ length: 14 }, (_, i) => ({ id: `extra-model-${i + 1}` })),
    ],
  };

  // 1) agy 内嵌档位模型：effective_thinking === "" 且 thinking_source === "embedded"
  const emb = resolveEffectiveDispatchConfig(agyAgent, {
    model: "gemini-4-hydrogen-medium",
    thinkingLevel: "high",
    overrideSource: "step",
  });
  assert.deepEqual(emb, {
    effective_model: "gemini-4-hydrogen-medium",
    model_source: "step",
    effective_thinking: "",
    thinking_source: "embedded",
  });

  // 2) 不支持思考的模型（仅依赖目录 options.thinking === false）：thinking_source === "none"；不对 "Auto" 硬编码误杀
  const noThink = resolveEffectiveDispatchConfig(agyAgent, {
    model: "gpt-4o-no-think",
    thinkingLevel: "max",
    overrideSource: "step",
  });
  assert.deepEqual(noThink, {
    effective_model: "gpt-4o-no-think",
    model_source: "step",
    effective_thinking: "",
    thinking_source: "none",
  });

  const autoModel = resolveEffectiveDispatchConfig(agyAgent, {
    model: "Auto",
    thinkingLevel: "high",
    overrideSource: "dispatch",
  });
  assert.deepEqual(autoModel, {
    effective_model: "Auto",
    model_source: "dispatch",
    effective_thinking: "high",
    thinking_source: "dispatch",
  });

  // 3) 留空继承 agent_default，再无则 cli_default
  const inherited = resolveEffectiveDispatchConfig(agyAgent, {});
  assert.deepEqual(inherited, {
    effective_model: "claude-sonnet-4-6",
    model_source: "agent_default",
    effective_thinking: "medium",
    thinking_source: "agent_default",
  });

  const cliDef = resolveEffectiveDispatchConfig({ id: "plain", name: "Plain", platform: "codex" }, {});
  assert.deepEqual(cliDef, {
    effective_model: "",
    model_source: "cli_default",
    effective_thinking: "",
    thinking_source: "cli_default",
  });

  // 4) assertAgentAcceptsDispatch：超过 12 个可用模型时截断并附总数，且未显式传 model 时也能拦住失效 default_model
  assert.throws(
    () =>
      assertAgentAcceptsDispatch(
        { ...agyAgent, default_model: "deleted-default-model" },
        { stepLabel: "第 2 步（独立评审）" }
      ),
    (err) => {
      assert.equal(err.statusCode, 400);
      assert.equal(err.code, "model_not_supported");
      assert.match(err.message, /第 2 步（独立评审）/);
      assert.match(err.message, /Agent「Antigravity」\(mac-mini--agy\)/);
      assert.match(err.message, /Agent 默认/);
      assert.match(err.message, /deleted-default-model/);
      assert.match(err.message, /等共 17 个/);
      assert.equal(err.details?.step, "第 2 步（独立评审）");
      assert.equal(err.details?.agent_id, "mac-mini--agy");
      assert.equal(err.details?.requested_model, "deleted-default-model");
      assert.equal(err.details?.model_source, "agent_default");
      assert.equal(err.details?.available_models?.length, 17);
      return true;
    }
  );

  // 5) 非权威目录（capabilities_reported: false）不误杀合法模型 ID，但仍拦截注入前缀 '-'
  const droidAgent = {
    id: "mac-mini--droid",
    name: "Factory Droid",
    platform: "droid",
    capabilities_reported: false,
    models: ["claude-opus-4-6"],
  };
  assert.doesNotThrow(() =>
    assertAgentAcceptsDispatch(droidAgent, { model: "claude-sonnet-5-5", stepLabel: "第 1 步（编码）" })
  );
  assert.throws(
    () => assertAgentAcceptsDispatch(droidAgent, { model: "--dangerously-skip" }),
    (err) => err.statusCode === 400 && err.code === "invalid_model"
  );
});

test("Issue #104 端到端：定时多步异构模型、默认联动、去顶层旧模型、起点 Fail-Closed 与 effective_steps 可观测性", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-step-models-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_tok_104" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "owner_tok_104" });
    await owner.post("/api/v1/agents", {
      id: "mac--agy",
      name: "Antigravity",
      role: "worker",
      platform: "antigravity",
      capabilities_reported: true,
      model_catalog: [
        {
          id: "gemini-4-hydrogen-medium",
          label: "Gemini 4 Hydrogen (Medium)",
          options: { thinking: false, thinking_embedded: true },
        },
        { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
      ],
      default_model: "claude-sonnet-4-6",
      default_thinking: "low",
    });
    await owner.post("/api/v1/agents", {
      id: "mac--droid",
      name: "Factory Droid",
      role: "worker",
      platform: "droid",
      capabilities_reported: false,
      models: ["claude-opus-4-6"],
      default_model: "claude-opus-4-6",
      default_thinking: "medium",
    });
    await owner.post("/api/v1/agents", {
      id: "muse",
      name: "Muse",
      role: "leader",
      platform: "generic-http",
      capabilities_reported: true,
      model_catalog: [{ id: "gpt-5.4" }, { id: "o3" }],
      default_model: "gpt-5.4",
      default_thinking: "medium",
    });

    const leaderMcp = new GatewayClient(rt.url, { token: issueTestOAuthToken(rt.store, { actorId: "muse" }) });

    // 1) 同一定时模板 2 步分别钉不同厂商模型 + 收尾步继承默认模型；验证 effective_steps 与真实建单字段
    const createdMulti = await callMcp(leaderMcp, 1, "a2a_create_schedule", {
      schedule_id: "hetero-2-step",
      name: "异构双步巡检",
      every: "1h",
      input_text: "审查项目变更并输出报告",
      steps: [
        {
          name: "代码检索",
          agents: ["mac--agy"],
          instruction: "检索近期提交",
          model: "gemini-4-hydrogen-medium",
          thinking_level: "high",
        },
        {
          name: "深度评审",
          agents: ["mac--droid"],
          instruction: "进行代码评审",
          model: "claude-sonnet-5-5",
          thinking_level: "max",
        },
      ],
      summarize_by: "muse",
      summarize_prompt: "整理最终评审结论",
    });
    assert.equal(createdMulti.result.isError, false, JSON.stringify(createdMulti.result?.structuredContent));
    const multiSch = createdMulti.result.structuredContent.schedule;
    assert.equal(multiSch.has_invalid_model, false);
    assert.equal(multiSch.effective_steps.length, 3);

    // 校验 effective_steps 每步元信息与来源标注
    assert.deepEqual(multiSch.effective_steps[0].targets[0], {
      agent_id: "mac--agy",
      agent_name: "Antigravity",
      effective_model: "gemini-4-hydrogen-medium",
      model_source: "step",
      effective_thinking: "",
      thinking_source: "embedded",
      model_valid: true,
      model_error: "",
    });
    assert.deepEqual(multiSch.effective_steps[1].targets[0], {
      agent_id: "mac--droid",
      agent_name: "Factory Droid",
      effective_model: "claude-sonnet-5-5",
      model_source: "step",
      effective_thinking: "max",
      thinking_source: "step",
      model_valid: true,
      model_error: "",
    });
    assert.equal(multiSch.effective_steps[2].is_summarize, true);
    assert.deepEqual(multiSch.effective_steps[2].targets[0], {
      agent_id: "muse",
      agent_name: "Muse",
      effective_model: "gpt-5.4",
      model_source: "agent_default",
      effective_thinking: "medium",
      thinking_source: "agent_default",
      model_valid: true,
      model_error: "",
    });

    // 运行全流程：核对每一步生成的 task 模型和思考等级
    const trig1 = await callMcp(leaderMcp, 2, "a2a_run_schedule_now", { schedule_id: "hetero-2-step" });
    assert.equal(trig1.result.isError, false);
    const wf1 = trig1.result.structuredContent.workflow_run;
    const step0Task = trig1.result.structuredContent.tasks[0];
    assert.equal(step0Task.model, "gemini-4-hydrogen-medium");
    assert.equal(step0Task.thinking_level, "", "agy 内嵌档位模型派单时 thinking_level 必须置空");

    rt.taskService.claimTaskById(step0Task.id, { claimant: "mac--agy" });
    rt.taskService.complete(step0Task.id, { actorId: "mac--agy", summary: "检索完毕", text: "检索结果" });

    const step1Task = rt.store.listTasks({ run_id: wf1.id, step_index: 1 })[0];
    assert.equal(step1Task.model, "claude-sonnet-5-5", "非权威目录 droid 应使用步级指定模型");
    assert.equal(step1Task.thinking_level, "max");
    rt.taskService.claimTaskById(step1Task.id, { claimant: "mac--droid" });
    rt.taskService.complete(step1Task.id, { actorId: "mac--droid", summary: "评审完毕", text: "评审结果" });

    const sumTask = rt.store.listTasks({ run_id: wf1.id, step_index: 2 })[0];
    assert.equal(sumTask.model, "gpt-5.4", "未设 summarize_model 时应跟随收尾 Agent 中台默认");
    assert.equal(sumTask.thinking_level, "medium");
    rt.taskService.claimTaskById(sumTask.id, { claimant: "muse" });
    rt.taskService.complete(sumTask.id, { actorId: "muse", summary: "汇总完毕", text: "最终报告" });

    // 收尾步支持显式覆盖 summarize_model / summarize_thinking_level
    const updatedSum = await callMcp(leaderMcp, 3, "a2a_create_schedule", {
      schedule_id: "hetero-2-step",
      summarize_model: "o3",
      summarize_thinking_level: "high",
    });
    assert.equal(updatedSum.result.isError, false, JSON.stringify(updatedSum.result?.structuredContent));
    const sumView = updatedSum.result.structuredContent.schedule.effective_steps[2];
    assert.equal(sumView.configured_model, "o3");
    assert.equal(sumView.configured_thinking, "high");
    assert.equal(sumView.targets[0].effective_model, "o3");
    assert.equal(sumView.targets[0].model_source, "step");
    assert.equal(sumView.targets[0].effective_thinking, "high");
    assert.equal(sumView.targets[0].thinking_source, "step");

    // 2) 不钉步级模型时实时联动中台 agent.default_model / default_thinking
    const linkedSch = await callMcp(leaderMcp, 4, "a2a_create_schedule", {
      schedule_id: "live-default-link",
      every: "1h",
      input_text: "跟随中台默认测试",
      steps: [{ name: "默认执行", agents: ["mac--agy"] }],
    });
    assert.equal(linkedSch.result.isError, false);
    const runLinked1 = await callMcp(leaderMcp, 5, "a2a_run_schedule_now", { schedule_id: "live-default-link" });
    assert.equal(runLinked1.result.structuredContent.tasks[0].model, "claude-sonnet-4-6");
    assert.equal(runLinked1.result.structuredContent.tasks[0].thinking_level, "low");
    rt.taskService.claimTaskById(runLinked1.result.structuredContent.tasks[0].id, { claimant: "mac--agy" });
    rt.taskService.complete(runLinked1.result.structuredContent.tasks[0].id, { actorId: "mac--agy", summary: "ok", text: "ok" });

    // 控制台改完 Agent 默认模型后，回读 a2a_list_schedules 与下次运行立刻生效
    await owner.patch("/api/v1/agents/mac--agy", {
      default_model: "gemini-4-hydrogen-medium",
      default_thinking: "high",
    });
    const listAfterPatch = await callMcp(leaderMcp, 6, "a2a_list_schedules", {});
    const liveItem = listAfterPatch.result.structuredContent.schedules.find((s) => s.id === "live-default-link");
    assert.equal(liveItem.effective_steps[0].targets[0].effective_model, "gemini-4-hydrogen-medium");
    assert.equal(liveItem.effective_steps[0].targets[0].model_source, "agent_default");
    assert.equal(liveItem.effective_steps[0].targets[0].effective_thinking, "");
    assert.equal(liveItem.effective_steps[0].targets[0].thinking_source, "embedded");

    const runLinked2 = await callMcp(leaderMcp, 7, "a2a_run_schedule_now", { schedule_id: "live-default-link" });
    assert.equal(runLinked2.result.structuredContent.tasks[0].model, "gemini-4-hydrogen-medium");
    assert.equal(runLinked2.result.structuredContent.tasks[0].thinking_level, "");
    rt.taskService.claimTaskById(runLinked2.result.structuredContent.tasks[0].id, { claimant: "mac--agy" });
    rt.taskService.complete(runLinked2.result.structuredContent.tasks[0].id, { actorId: "mac--agy", summary: "ok2", text: "ok2" });

    // 3) 方案 B：多步定时传顶层 model / thinking_level 400 拒绝；单步 to 自动下沉且顶层不残留
    const multiTopModel = await callMcp(leaderMcp, 8, "a2a_create_schedule", {
      schedule_id: "bad-top-model",
      every: "1h",
      input_text: "禁止顶层",
      model: "gpt-5.4",
      steps: [{ name: "步1", agents: ["mac--droid"] }],
    });
    assert.equal(multiTopModel.result.isError, true);
    assert.equal(multiTopModel.result.structuredContent.error, "deprecated_template_field");

    const multiTopThinking = await callMcp(leaderMcp, 9, "a2a_create_schedule", {
      schedule_id: "bad-top-think",
      every: "1h",
      input_text: "禁止顶层思考",
      thinking_level: "high",
      steps: [{ name: "步1", agents: ["mac--droid"] }],
    });
    assert.equal(multiTopThinking.result.isError, true);
    assert.equal(multiTopThinking.result.structuredContent.error, "deprecated_template_field");

    const singleSink = await callMcp(leaderMcp, 10, "a2a_create_schedule", {
      schedule_id: "single-to-sink",
      every: "1h",
      to: ["mac--droid"],
      input_text: "单步下沉",
      model: "claude-opus-4-6",
      thinking_level: "high",
    });
    assert.equal(singleSink.result.isError, false);
    const sinkTpl = singleSink.result.structuredContent.schedule.task_template;
    assert.equal("model" in sinkTpl, false, "单步简写落库顶层绝不残留 model");
    assert.equal("thinking_level" in sinkTpl, false, "单步简写落库顶层绝不残留 thinking_level");
    assert.equal(sinkTpl.steps[0].model, "claude-opus-4-6");
    assert.equal(sinkTpl.steps[0].thinking_level, "high");

    // 4) 保存时 Fail-Closed：第 2 步或收尾步模型不合法时保存立即 400 拒绝
    const badSaveStep2 = await callMcp(leaderMcp, 11, "a2a_create_schedule", {
      schedule_id: "bad-save-step2",
      every: "1h",
      input_text: "校验第2步",
      steps: [
        { name: "步1", agents: ["mac--droid"], model: "claude-opus-4-6" },
        { name: "独立评审", agents: ["mac--agy"], model: "nonexistent-model" },
      ],
    });
    assert.equal(badSaveStep2.result.isError, true);
    assert.equal(badSaveStep2.result.structuredContent.error, "model_not_supported");
    assert.match(badSaveStep2.result.structuredContent.message, /第 2 步（独立评审）/);
    assert.match(badSaveStep2.result.structuredContent.message, /mac--agy/);
    assert.equal(rt.store.getSchedule("__hub__", "bad-save-step2"), null);

    const badSaveSum = await callMcp(leaderMcp, 12, "a2a_create_schedule", {
      schedule_id: "bad-save-sum",
      every: "1h",
      input_text: "校验收尾步",
      steps: [{ name: "步1", agents: ["mac--droid"] }],
      summarize_by: "muse",
      summarize_model: "bad-sum-model",
    });
    assert.equal(badSaveSum.result.isError, true);
    assert.equal(badSaveSum.result.structuredContent.error, "model_not_supported");
    assert.match(badSaveSum.result.structuredContent.message, /第 2 步（收尾汇总）/);
    assert.equal(rt.store.getSchedule("__hub__", "bad-save-sum"), null);

    // 5) 整轮起点 Fail-Closed（运行期目录漂移导致后续步或默认模型失效）：
    //    保存后让第 2 步 agy 的 default_model 在权威目录中下线，验证：
    //    - listWithStatus 标出 has_invalid_model=true 与 model_valid=false
    //    - 手动触发与定时 tick 都在起点报错拦截，且第 1 步（mac--droid）不会被创建！
    await owner.patch("/api/v1/agents/mac--agy", { default_model: "claude-sonnet-4-6" });
    const driftSch = await callMcp(leaderMcp, 13, "a2a_create_schedule", {
      schedule_id: "drift-fail-closed",
      every: "1h",
      input_text: "目录漂移防线",
      steps: [
        { name: "第一步执行", agents: ["mac--droid"], model: "claude-opus-4-6" },
        { name: "第二步复核", agents: ["mac--agy"] },
      ],
    });
    assert.equal(driftSch.result.isError, false);

    // 模拟权威目录刷新，移除 claude-sonnet-4-6（保留 default_model 为已下线的 claude-sonnet-4-6）
    rt.store.updateAgent("mac--agy", {
      capabilities_reported: true,
      models: ["gemini-4-hydrogen-medium"],
      model_catalog: [
        { id: "gemini-4-hydrogen-medium", options: { thinking: false, thinking_embedded: true } },
      ],
    });

    // 暂停前面创建的定时，确保 tick() 仅触发 drift-fail-closed 以便精准验证全局零建单
    for (const sid of ["hetero-2-step", "live-default-link", "single-to-sink"]) {
      await callMcp(leaderMcp, 140, "a2a_create_schedule", { schedule_id: sid, enabled: false });
    }

    const listInvalid = await callMcp(leaderMcp, 14, "a2a_list_schedules", {});
    const driftView = listInvalid.result.structuredContent.schedules.find((s) => s.id === "drift-fail-closed");
    assert.equal(driftView.has_invalid_model, true);
    assert.equal(driftView.effective_steps[0].targets[0].model_valid, true);
    assert.equal(driftView.effective_steps[1].targets[0].model_valid, false);
    assert.match(driftView.effective_steps[1].targets[0].model_error, /第 2 步（第二步复核）/);
    assert.match(driftView.effective_steps[1].targets[0].model_error, /Agent 默认/);

    const taskCountBefore = rt.store.listTasks({ limit: 500 }).length;
    const wfCountBefore = rt.store.listWorkflowRuns({ limit: 500 }).length;

    const trigDrift = await callMcp(leaderMcp, 15, "a2a_run_schedule_now", { schedule_id: "drift-fail-closed" });
    assert.equal(trigDrift.result.isError, true);
    assert.equal(trigDrift.result.structuredContent.error, "model_not_supported");
    assert.match(trigDrift.result.structuredContent.message, /第 2 步（第二步复核）/);
    assert.equal(trigDrift.result.structuredContent.details?.model_source, "agent_default");
    assert.equal(rt.store.listTasks({ limit: 500 }).length, taskCountBefore, "第 1 步任务绝不可被创建");
    assert.equal(rt.store.listWorkflowRuns({ limit: 500 }).length, wfCountBefore, "workflow_run 绝不可被创建");

    // tick() 到期同样 fail-closed：不建单，记录派发失败
    const dueNow = Date.now() + 2 * 3600_000;
    const tickRes = rt.schedules.tick(dueNow);
    assert.ok(tickRes.failed.some((f) => f.id === "drift-fail-closed"));
    assert.equal(rt.store.listTasks({ limit: 500 }).length, taskCountBefore, "tick 拦截后第 1 步任务仍不可被创建");
    assert.equal(rt.store.listWorkflowRuns({ limit: 500 }).length, wfCountBefore, "tick 拦截后 workflow_run 仍不可被创建");

    // 6) 直派（TaskService.dispatchTasks）未传 model 但目标 Agent default_model 已失效时也会拦截，
    // 错误信息带机主修改指引；而显式指定合法模型仍可直接派单绕过失效默认值
    await assert.rejects(
      () => owner.dispatchTask({ to: "mac--agy", title: "Direct Stale Default", input_text: "hi" }),
      (err) =>
        err.status === 400 &&
        err.code === "model_not_supported" &&
        err.payload?.details?.model_source === "agent_default" &&
        /请机主在控制台修改/.test(err.message)
    );
    const explicitBypass = await owner.dispatchTask({
      to: "mac--agy",
      title: "Direct Explicit Valid Model",
      input_text: "hi",
      model: "gemini-4-hydrogen-medium",
    });
    assert.equal(explicitBypass.tasks[0].model, "gemini-4-hydrogen-medium");

    // 7) P2-1 回归：目标 Agent 有临时 blocking 约束时，保存定时修改不被误拦；真正触发时才拦 agent_constrained
    rt.store.updateAgent("mac--droid", {
      constraints: [{ code: "quota", message: "额度暂满", severity: "blocking" }],
    });
    const savedWithConstraint = await callMcp(leaderMcp, 16, "a2a_create_schedule", {
      schedule_id: "constrained-save-ok",
      name: "受限保存应放行",
      every: "2h",
      input_text: "检查",
      steps: [{ name: "执行", agents: ["mac--droid"], model: "claude-opus-4-6" }],
    });
    assert.equal(savedWithConstraint.result.isError, false, "保存定时只检模型，不因临时 blocking 约束拦住编辑");
    const runConstrained = await callMcp(leaderMcp, 17, "a2a_run_schedule_now", { schedule_id: "constrained-save-ok" });
    assert.equal(runConstrained.result.isError, true);
    assert.equal(runConstrained.result.structuredContent.error, "agent_constrained");
    rt.store.updateAgent("mac--droid", { constraints: [] });

    // 8) P1-3 / N1 回归：存量库中残留顶层 model / thinking_level 的老定时任务：
    //    - 列表返回 legacy_top_level_ignored: true；
    //    - 运行期（runNow 与 tick）Fail-Closed 拒绝（legacy_template_rebuild_required），绝不静默改用其他模型；
    //    - 整份 task_template 往返编辑（保留原残留顶层值）自动剥离并放行，但显式改写新顶层 model 仍 400 拒绝。
    rt.store.upsertSchedule({
      id: "legacy-top-model-sch",
      agent_id: "__hub__",
      driver: "hub",
      name: "存量顶层模型老定时",
      cron_expr: "0 10 * * *",
      timezone: "Asia/Shanghai",
      enabled: true,
      next_run_at: Date.now() - 1000,
      task_template: {
        model: "legacy-deprecated-top-model",
        thinking_level: "max",
        input_text: "跑存量",
        steps: [
          { name: "步1", agents: ["mac--droid"] },
          { name: "步2", agents: ["muse"] },
        ],
      },
    });
    const listWithLegacy = await callMcp(leaderMcp, 18, "a2a_list_schedules", {});
    const legacyView = listWithLegacy.result.structuredContent.schedules.find((s) => s.id === "legacy-top-model-sch");
    assert.equal(legacyView.legacy_top_level_ignored, true);

    const runLegacyBlocked = await callMcp(leaderMcp, 19, "a2a_run_schedule_now", { schedule_id: "legacy-top-model-sch" });
    assert.equal(runLegacyBlocked.result.isError, true, "存量顶层模型定时运行期必须 Fail-Closed 拦截");
    assert.equal(runLegacyBlocked.result.structuredContent.error, "legacy_template_rebuild_required");

    const legacyTick = rt.schedules.tick(Date.now());
    assert.ok(legacyTick.failed.some((f) => f.id === "legacy-top-model-sch"), "tick 遇到存量顶层模型定时应记失败并告警");

    // 显式改写成新的顶层 model 仍 400 deprecated_template_field 拒绝
    await assert.rejects(
      () =>
        owner.put("/api/v1/schedules/legacy-top-model-sch", {
          name: "存量顶层模型老定时",
          driver: "hub",
          cron_expr: "0 10 * * *",
          timezone: "Asia/Shanghai",
          enabled: false,
          task_template: {
            ...legacyView.task_template,
            model: "brand-new-top-model",
          },
        }),
      (err) => err.status === 400 && err.code === "deprecated_template_field"
    );

    // 原样 GET -> 修改其他字段 -> PUT 整份 task_template 往返编辑：自动剥离原残留顶层 model / thinking_level 并成功保存
    const roundtripRes = await owner.put("/api/v1/schedules/legacy-top-model-sch", {
      name: "存量顶层模型老定时（已清洗）",
      driver: "hub",
      cron_expr: "0 10 * * *",
      timezone: "Asia/Shanghai",
      enabled: false,
      task_template: {
        ...legacyView.task_template,
        input_text: "跑清洗后存量",
      },
    });
    assert.equal(roundtripRes.ok, true);
    assert.equal(roundtripRes.schedule.legacy_top_level_ignored, undefined);
    assert.equal(roundtripRes.schedule.task_template.model, undefined);
    assert.equal(roundtripRes.schedule.task_template.thinking_level, undefined);

    // 清洗保存后可正常触发，且 effective_steps 与实际落库 tasks 表严格一致
    const runCleaned = await callMcp(leaderMcp, 20, "a2a_run_schedule_now", { schedule_id: "legacy-top-model-sch" });
    assert.equal(runCleaned.result.isError, false);
    const cleanedStep0Task = rt.store.getTask(runCleaned.result.structuredContent.tasks[0].id);
    assert.equal(
      cleanedStep0Task.model,
      roundtripRes.schedule.effective_steps[0].targets[0].effective_model,
      "effective_steps.effective_model 必须与实际落库 task.model 完全一致"
    );
    assert.equal(
      cleanedStep0Task.thinking_level,
      roundtripRes.schedule.effective_steps[0].targets[0].effective_thinking,
      "effective_steps.effective_thinking 必须与实际落库 task.thinking_level 完全一致"
    );

    // 9) WorkflowService.startRun 与 startParallelSummarize（含 summarize_model / summarize_thinking_level）
    assert.throws(
      () =>
        rt.workflowService.startRun({
          title: "Direct WF Fail-Closed",
          goalText: "check",
          steps: [
            { name: "步1", agents: ["mac--droid"], model: "claude-opus-4-6" },
            { name: "步2", agents: ["muse"], model: "bad-muse-model" },
          ],
        }),
      (err) => err.statusCode === 400 && err.code === "model_not_supported" && /第 2 步（步2）/.test(err.message)
    );

    const psCustom = rt.workflowService.startParallelSummarize({
      to: ["mac--droid", "mac--agy"],
      summarizeBy: "muse",
      title: "Parallel Custom Sum",
      inputText: "compare",
      model: "gemini-4-hydrogen-medium",
      summarizeModel: "o3",
      summarizeThinkingLevel: "high",
    });
    assert.equal(psCustom.workflow_run.steps[1].model, "o3");
    assert.equal(psCustom.workflow_run.steps[1].thinking_level, "high");

    // 10) P2-1：POST /api/v1/tasks 与 MCP a2a_dispatch_task 透传 summarize_model / summarize_thinking_level
    const httpSumRes = await owner.post("/api/v1/tasks", {
      to: ["mac--droid", "mac--agy"],
      title: "HTTP Parallel Sum Model",
      input_text: "compare via http",
      model: "gemini-4-hydrogen-medium",
      summarize_by: "muse",
      summarize_model: "o3",
      summarize_thinking_level: "high",
    });
    assert.equal(httpSumRes.workflow_run.steps[1].model, "o3");
    assert.equal(httpSumRes.workflow_run.steps[1].thinking_level, "high");

    const mcpSumRes = await callMcp(leaderMcp, 21, "a2a_dispatch_task", {
      to: ["mac--droid", "mac--agy"],
      title: "MCP Parallel Sum Model",
      input_text: "compare via mcp",
      model: "gemini-4-hydrogen-medium",
      summarize_by: "muse",
      summarize_model: "gpt-5.4",
      summarize_thinking_level: "medium",
    });
    assert.equal(mcpSumRes.result.isError, false);
    const mcpSumWf = rt.store.getWorkflowRun(mcpSumRes.result.structuredContent.workflow_run.id);
    assert.equal(mcpSumWf.steps[1].model, "gpt-5.4");
    assert.equal(mcpSumWf.steps[1].thinking_level, "medium");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
