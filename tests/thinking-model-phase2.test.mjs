import { pairTestDevice } from "./join-fixture.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { AgentDaemon } from "../src/client/agent-daemon.mjs";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { prepareTaskRunDir } from "../src/client/task-runner.mjs";
import { loadWorkersJson, saveWorkersJson } from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { normalizeWorkflowSteps } from "../src/core/workflow-steps.mjs";
import { ScheduleService } from "../src/core/schedules.mjs";
import { TaskService } from "../src/core/task-service.mjs";
import { RunRuntime } from "../src/core/run-runtime.mjs";
import { WorkflowService } from "../src/core/workflow-service.mjs";
import { HubStore } from "../src/store/db.mjs";

const execFileAsync = promisify(execFile);

function callMcp(client, id, name, args = {}) {
  return client.post("/api/v1/mcp", {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
}

test("Phase 2 Core (TaskService / 步骤 / WorkflowService / ScheduleService): thinking_level 校验、继承与透传", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-p2-core-"));
  const store = new HubStore(path.join(dir, "hub.db"));
  const taskService = new TaskService(store);
  const workflowService = new WorkflowService(store, taskService);
  const runRuntime = new RunRuntime({
    store,
    taskService,
    workflowService,
    coordinatorService: taskService.coordinatorService,
  });
  taskService.setBeforeCommitTransitionHook((ev, payload, ctx) =>
    runRuntime.recordPendingAdvanceInTx(ev, payload, ctx)
  );
  taskService.addTransitionListener((ev, payload, ctx) =>
    runRuntime.handleTransitionAfterCommit(ev, payload, ctx)
  );
  const schedules = new ScheduleService(store, taskService, { workflowService });

  try {
    store.createAgent({
      id: "ag-think",
      name: "Thinking Agent",
      role: "worker",
      default_model: "sonnet",
      default_thinking: "medium",
      thinking_levels: ["low", "medium", "high"],
    });
    store.createAgent({
      id: "ag-plain",
      name: "Plain Agent",
      role: "worker",
    });
    store.createAgent({
      id: "ag-sum",
      name: "Summarizer",
      role: "leader",
      default_thinking: "low",
    });

    // 1) 不安全的思考词与非法 model 抛 400；云端 Agent 接受卡以外的安全原词
    assert.throws(
      () => taskService.dispatchTasks({ to: "ag-think", title: "bad", inputText: "hi", thinkingLevel: "bad level" }),
      (err) => err.statusCode === 400 && err.code === "invalid_thinking_level"
    );
    assert.throws(
      () => taskService.dispatchTasks({ to: "ag-think", title: "bad-alias", inputText: "hi", thinking_level: "--skip" }),
      (err) => err.statusCode === 400 && err.code === "invalid_thinking_level"
    );
    const passthrough = taskService.dispatchTasks({ to: "ag-think", title: "native", inputText: "hi", thinkingLevel: "turbo" });
    assert.equal(passthrough.tasks[0].thinking_level, "turbo");
    assert.throws(
      () => taskService.dispatchTasks({ to: "ag-think", title: "bad-m", inputText: "hi", model: "--dangerously-skip" }),
      (err) => err.statusCode === 400 && err.code === "invalid_model"
    );

    // 2) 未指定 thinkingLevel 时继承 agent.default_thinking；显式指定时覆盖并归一化别名
    const inherited = taskService.dispatchTasks({ to: ["ag-think", "ag-plain"], title: "inherit", inputText: "go" });
    const tInherit = inherited.tasks.find((t) => t.to_agent_id === "ag-think");
    const tPlain = inherited.tasks.find((t) => t.to_agent_id === "ag-plain");
    assert.equal(tInherit.thinking_level, "medium");
    assert.equal(tPlain.thinking_level, "");

    const msgInherit = store.listMessages(tInherit.id).find((m) => m.kind === "dispatch");
    assert.equal(msgInherit.data.thinking_level, "medium");

    const explicit = taskService.dispatchTasks({
      to: "ag-think",
      title: "override",
      inputText: "go",
      model: "opus",
      thinking_level: "xhigh",
    });
    const tExplicit = explicit.tasks[0];
    assert.equal(tExplicit.model, "opus");
    assert.equal(tExplicit.thinking_level, "xhigh");
    assert.equal(store.listMessages(tExplicit.id).find((m) => m.kind === "dispatch").data.thinking_level, "xhigh");

    // 3) retryTask 继承原 task.thinking_level，显式传入时可覆盖
    taskService.claimTaskById(tExplicit.id, { claimant: "ag-think" });
    taskService.fail(tExplicit.id, { actorId: "ag-think", error: "boom", retryable: false });
    const retryInherit = taskService.retryTask(tExplicit.id);
    assert.equal(retryInherit.task.thinking_level, "xhigh");
    assert.equal(retryInherit.task.model, "opus");

    taskService.claimTaskById(retryInherit.task.id, { claimant: "ag-think" });
    taskService.fail(retryInherit.task.id, { actorId: "ag-think", error: "boom2", retryable: false });
    const retryOverride = taskService.retryTask(retryInherit.task.id, { thinking_level: "low" });
    assert.equal(retryOverride.task.thinking_level, "low");

    // 4) normalizeWorkflowSteps 校验与保留 thinking_level / model
    assert.throws(
      () => normalizeWorkflowSteps([{ name: "Step 1", agents: ["ag-think"], thinking_level: "bad level" }]),
      (err) => err.statusCode === 400 && err.code === "invalid_thinking_level"
    );
    const normSteps = normalizeWorkflowSteps([
      { name: "Analyze", agents: ["ag-think"], model: "opus", thinking_level: "xhigh" },
      { name: "Review", agents: ["ag-plain"] },
    ]);
    assert.equal(normSteps[0].thinking_level, "xhigh");
    assert.equal(normSteps[0].model, "opus");
    assert.equal(normSteps[1].thinking_level, undefined);

    // 5) startRun（流程级 + 步骤级覆盖）、startParallelSummarize、relayFromTask、ScheduleService 透传
    const wfRun = workflowService.startRun({
      title: "WF Thinking",
      goalText: "do work",
      thinkingLevel: "high",
      steps: [
        { name: "Step A", agents: ["ag-plain"], thinking_level: "low" },
        { name: "Step B", agents: ["ag-plain"] },
      ],
    });
    assert.equal(wfRun.tasks[0].thinking_level, "low");
    taskService.claimTaskById(wfRun.tasks[0].id, { claimant: "ag-plain" });
    taskService.complete(wfRun.tasks[0].id, { actorId: "ag-plain", summary: "a done", text: "a done" });
    const stepBTasks = store.listTasks({ run_id: wfRun.workflow_run.id, step_index: 1 });
    assert.equal(stepBTasks[0].thinking_level, "high");

    const psRes = workflowService.startParallelSummarize({
      to: ["ag-think", "ag-plain"],
      summarizeBy: "ag-sum",
      title: "Parallel Think",
      inputText: "research",
      model: "sonnet",
      thinkingLevel: "max",
    });
    assert.equal(psRes.tasks.length, 2);
    assert.ok(psRes.tasks.every((t) => t.thinking_level === "max"));

    // 完成后测试汇总步不再被 Step 0 的 thinking_level 串染（遵循 ag-sum 默认 low），以及 relayFromTask（直接接力和 summarize_by）
    for (const pt of psRes.tasks) {
      taskService.claimTaskById(pt.id, { claimant: pt.to_agent_id });
      taskService.complete(pt.id, { actorId: pt.to_agent_id, summary: "ok", text: "ok" });
    }
    const sumTask = store.listTasks({ run_id: psRes.workflow_run.id, step_index: 1 })[0];
    assert.equal(sumTask.thinking_level, "low");
    taskService.claimTaskById(sumTask.id, { claimant: "ag-sum" });
    taskService.complete(sumTask.id, { actorId: "ag-sum", summary: "sum ok", text: "sum ok" });

    const relayDirect = workflowService.relayFromTask(sumTask.id, {
      to: "ag-plain",
      instruction: "follow up",
      thinking_level: "high",
      actor: { kind: "owner", id: "owner" },
    });
    assert.equal(relayDirect.tasks[0].thinking_level, "high");

    const relayFanout = workflowService.relayFromTask(sumTask.id, {
      to: ["ag-think", "ag-plain"],
      summarizeBy: "ag-sum",
      instruction: "multi follow up",
      thinkingLevel: "high",
      actor: { kind: "owner", id: "owner" },
    });
    assert.ok(relayFanout.tasks.every((t) => t.thinking_level === "high"));
    for (const rt of relayFanout.tasks) {
      taskService.claimTaskById(rt.id, { claimant: rt.to_agent_id });
      taskService.complete(rt.id, { actorId: rt.to_agent_id, summary: "ok", text: "ok" });
    }
    const relaySumTask = store.listTasks({ run_id: relayFanout.workflow_run.id, step_index: 1 })[0];
    assert.equal(relaySumTask.thinking_level, "low");

    // 6) ScheduleService task_template 校验与触发透传
    assert.throws(
      () =>
        schedules.upsertForAgent("ag-plain", "bad-sch", {
          driver: "hub",
          name: "Bad",
          every: "1h",
          task_template: { to: ["ag-plain"], input_text: "hi", thinking_level: "bad level" },
        }),
      (err) => err.statusCode === 400 && err.code === "invalid_thinking_level"
    );

    const schDirect = schedules.upsertForAgent("ag-plain", "good-sch", {
      driver: "hub",
      name: "Good Direct",
      every: "1h",
      task_template: { to: ["ag-plain"], input_text: "hi", model: "sonnet", thinking_level: "XHIGH" },
    });
    assert.equal(schDirect.schedule.task_template.thinking_level, undefined);
    assert.equal(schDirect.schedule.task_template.model, undefined);
    assert.equal(schDirect.schedule.task_template.steps[0].thinking_level, "XHIGH");
    assert.equal(schDirect.schedule.task_template.steps[0].model, "sonnet");
    const trigDirect = schedules.triggerNow("ag-plain", "good-sch");
    assert.equal(trigDirect.tasks[0].thinking_level, "XHIGH");
    assert.equal(trigDirect.tasks[0].model, "sonnet");

    schedules.upsertForAgent("ag-think", "good-multi-sch", {
      driver: "hub",
      name: "Good Multi",
      every: "1h",
      task_template: {
        to: ["ag-think", "ag-plain"],
        input_text: "scan",
        thinking_level: "high",
      },
    });
    const trigMulti = schedules.triggerNow("ag-think", "good-multi-sch");
    assert.equal(trigMulti.tasks.length, 2);
    assert.ok(trigMulti.tasks.every((t) => t.thinking_level === "high"));
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeMockCli(dir, baseName, jsBody) {
  if (process.platform === "win32") {
    const jsPath = path.join(dir, `${baseName}.impl.mjs`);
    const cmdPath = path.join(dir, `${baseName}.cmd`);
    fs.writeFileSync(jsPath, jsBody);
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`);
    return cmdPath;
  }
  const binPath = path.join(dir, baseName);
  fs.writeFileSync(binPath, `#!/usr/bin/env node\n${jsBody}`, { mode: 0o755 });
  return binPath;
}

test("Phase 2 HTTP API: /tasks /workflows /agents /worker-presets /devices/:id/workers/:key/probe-models", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-p2-http-"));
  const mockBinDir = path.join(dir, "mock-bin");
  fs.mkdirSync(mockBinDir, { recursive: true });
  const mockPi = writeMockCli(
    mockBinDir,
    "mock-pi",
    `if (process.argv.includes("--list-models")) {
  console.log("provider   model               context  thinking");
  console.log("anthropic  claude-opus-4-6     200K     yes");
  console.log("openai     gpt-5.4-pro         400K     yes");
  process.exit(0);
}
console.log(JSON.stringify({ result: "ok", model: "claude-opus-4-6" }));
`
  );

  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p2_owner_tok", AH_DEVICE_ID: "" },
    withDeviceDaemon: true,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "p2_owner_tok" });
    const st0 = await owner.get("/api/v1/state");
    const localDev = st0.devices.find((d) => d.is_local);

    // 1) GET /api/v1/worker-presets 按 SSOT 固定 default_model 为 ""，仅通过 detected_model 暴露本地探测值
    const presetsRes = await owner.get("/api/v1/worker-presets");
    const claudePreset = presetsRes.presets.find((p) => p.key === "claude");
    const agyPreset = presetsRes.presets.find((p) => p.key === "agy");
    assert.equal(claudePreset.default_model, "");
    assert.equal(claudePreset.default_thinking, "");
    assert.deepEqual(claudePreset.thinking_levels, ["low", "medium", "high", "max"]);
    assert.equal(claudePreset.has_model_probe, false);
    assert.equal(agyPreset.has_model_probe, true);

    // 2) POST /api/v1/agents 与 /agents/register 参数校验及字段支持
    await assert.rejects(
      () => owner.post("/api/v1/agents", { id: "bad-ag", name: "Bad", default_model: "--evil" }),
      (err) => err.status === 400 && err.code === "invalid_model"
    );
    await assert.rejects(
      () => owner.post("/api/v1/agents", { id: "bad-ag2", name: "Bad2", default_thinking: "bad level" }),
      (err) => err.status === 400 && err.code === "invalid_thinking_level"
    );

    const createdAg = await owner.post("/api/v1/agents", {
      id: "cloud-ag",
      name: "Cloud Agent",
      platform: "generic-http",
      models: ["gpt-5.3", "o3"],
      default_model: "gpt-5.3",
      default_thinking: "HIGH",
      thinking_levels: ["low", "medium", "high"],
    });
    assert.equal(createdAg.agent.default_thinking, "HIGH");
    assert.deepEqual(createdAg.agent.models, ["gpt-5.3", "o3"]);
    assert.deepEqual(createdAg.agent.thinking_levels, ["low", "medium", "high"]);

    const agClient = new GatewayClient(rt.url, { token: createdAg.token });
    // SSOT 回归：独立 Agent 自身调用 /agents/register 不得覆写机主在中台配置的 default_model / default_thinking，
    // 仅将上报的本地默认参考写入 detected_model / metadata.detected_thinking
    const regRes = await agClient.registerAgent({
      default_model: "agent-self-model",
      detected_model: "gpt-5.4",
      default_thinking: "max",
      models: ["gpt-5.4", "gpt-5.3"],
    });
    assert.equal(regRes.agent.default_model, "gpt-5.3", "Agent 自注册严禁覆写中台 default_model");
    assert.equal(regRes.agent.default_thinking, "HIGH", "Agent 自注册严禁覆写中台 default_thinking");
    assert.equal(regRes.agent.detected_model, "gpt-5.4");
    assert.equal(regRes.agent.metadata.detected_thinking, "max");

    // 3) POST /api/v1/devices/:id/workers + PATCH /api/v1/agents/:id 同步回写 workers.json + /state worker_config
    const addLocal = await owner.post(`/api/v1/devices/${encodeURIComponent(localDev.id)}/workers`, {
      key: "pi",
      name: "Mock Pi",
      platform: "pi",
      command: `${mockPi} -p --mode json {model_args} {thinking_args} {prompt}`,
    });
    assert.equal(addLocal.local, true);
    assert.equal(addLocal.worker.default_thinking, "");
    assert.deepEqual(addLocal.worker.thinking_levels, []);

    const piAgentId = `${localDev.id}--pi`;
    await owner.patch(`/api/v1/agents/${encodeURIComponent(piAgentId)}`, {
      default_model: "pi-custom",
      models: ["pi-custom"],
    });
    const workersDisk = loadWorkersJson(dir);
    const piDisk = workersDisk.find((w) => w.key === "pi");
    assert.equal(piDisk.default_model, "", "SSOT: PATCH agents 不得将 default_model 回写进 workers.json");
    assert.equal(piDisk.default_thinking, "", "SSOT: PATCH agents 不得将 default_thinking 回写进 workers.json");
    assert.deepEqual(piDisk.models, ["pi-custom"]);

    const st1 = await owner.get("/api/v1/state");
    const piState = st1.agents.find((a) => a.id === piAgentId);
    assert.equal(piState.default_model, "pi-custom");
    assert.equal(piState.default_thinking, "");
    assert.equal(piState.can_refresh_models, true);
    assert.deepEqual(piState.worker_config.thinking_levels, []);
    assert.equal(piState.worker_config.has_model_probe, true);

    // 4) POST /api/v1/devices/:id/workers/:key/probe-models 本机直接替换探测结果且远端入队长轮询刷新
    const probeRes = await owner.post(`/api/v1/devices/${encodeURIComponent(localDev.id)}/workers/pi/probe-models`, {});
    assert.equal(probeRes.ok, true);
    assert.equal(probeRes.local, true);
    assert.equal(probeRes.probed_count, 2);
    assert.equal(probeRes.capabilities_reported, true);
    assert.deepEqual(probeRes.models, ["claude-opus-4-6", "gpt-5.4-pro"]);
    assert.equal(probeRes.default_model, "", "新能力卡不再包含已选模型时清空默认值");

    const stAfterProbe = await owner.get("/api/v1/state");
    const piAfterProbe = stAfterProbe.agents.find((a) => a.id === piAgentId);
    assert.equal(piAfterProbe.default_model, "");
    assert.equal(piAfterProbe.default_model_invalid, false);

    await pairTestDevice(owner, { id: "remote-p2", name: "Remote P2" });
    const remoteAdd = await owner.post("/api/v1/devices/remote-p2/workers", {
      key: "codex",
      name: "Remote Codex",
      platform: "codex",
      command: "codex exec {prompt}",
      default_model: "gpt-5.4",
      default_thinking: "high",
    });
    assert.equal(remoteAdd.cli_command.includes("--thinking"), false, "远端接入命令不再拼 --thinking，防止写入本地被同步忽略");
    assert.equal(remoteAdd.cli_command.includes("--model "), false, "远端接入命令不再拼 --model，默认模型由中台 SSOT 管理");
    assert.match(remoteAdd.model_notice || "", /中台统一管理/);
    const remoteProbe = await owner.post("/api/v1/devices/remote-p2/workers/codex/probe-models", {});
    assert.equal(remoteProbe.ok, true);
    assert.equal(remoteProbe.local, false);
    assert.equal(remoteProbe.queued, true);
    assert.equal(remoteProbe.online, false);

    // 没有能力卡时不再用静态目录冒充思考等级
    rt.store.syncDeviceWorkers("remote-p2", [
      { key: "claude", name: "Legacy Remote Claude", platform: "claude-code" },
      { key: "gemini", name: "Legacy Remote Gemini", platform: "gemini-cli" },
      { key: "custom-sh", name: "Custom Script", platform: "cli" },
    ]);
    const stAfterLegacySync = await owner.get("/api/v1/state");
    const legacyRemoteClaude = stAfterLegacySync.agents.find((a) => a.id === "remote-p2--claude");
    const legacyRemoteGemini = stAfterLegacySync.agents.find((a) => a.id === "remote-p2--gemini");
    const legacyRemoteCustom = stAfterLegacySync.agents.find((a) => a.id === "remote-p2--custom-sh");
    assert.deepEqual(legacyRemoteClaude.thinking_levels, []);
    assert.equal(legacyRemoteClaude.thinking_supported, false);
    assert.deepEqual(legacyRemoteGemini.thinking_levels, []);
    assert.equal(legacyRemoteGemini.thinking_supported, false);
    assert.deepEqual(legacyRemoteCustom.thinking_levels, []);
    assert.equal(legacyRemoteCustom.thinking_supported, false);

    // 5) POST /tasks, /tasks/:id/retry, /tasks/:id/relay, /workflows/runs 透传 thinking_level
    const dTask = await owner.dispatchTask({
      to: "cloud-ag",
      title: "HTTP Thinking Task",
      input_text: "check",
      thinking_level: "low",
    });
    assert.equal(dTask.tasks[0].thinking_level, "low");

    await agClient.claimTask(dTask.tasks[0].id);
    await agClient.fail(dTask.tasks[0].id, { error: "fail1", retryable: false });
    const retried = await owner.retryTask(dTask.tasks[0].id, {});
    assert.equal(retried.task.thinking_level, "low");

    await agClient.claimTask(retried.task.id);
    await agClient.complete(retried.task.id, { summary: "done", text: "done" });
    const relayed = await owner.relayTask(retried.task.id, {
      to: "cloud-ag",
      instruction: "next",
      thinking_level: "medium",
    });
    assert.equal(relayed.tasks[0].thinking_level, "medium");

    const wfStarted = await owner.startWorkflow({
      title: "HTTP WF",
      goal_text: "run steps",
      thinking_level: "high",
      steps: [{ name: "S1", agents: ["cloud-ag"] }],
    });
    assert.equal(wfStarted.tasks[0].thinking_level, "high");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 2 MCP: a2a_list_agents / a2a_register / a2a_dispatch_task(含 relay_from_task_id) / a2a_start_workflow", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-p2-mcp-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p2_mcp_owner" },
    withDeviceDaemon: false,
  });

  try {
    const { generateToken, hashToken } = await import("../src/store/db.mjs");
    const owner = new GatewayClient(rt.url, { token: "p2_mcp_owner" });
    await owner.post("/api/v1/agents", { id: "muse", name: "Muse", role: "leader" });
    const workerRes = await owner.post("/api/v1/agents", {
      id: "coder",
      name: "Coder",
      role: "worker",
      platform: "generic-http",
      detected_model: "claude-sonnet-4-6",
      default_thinking: "low",
      thinking_levels: ["low", "medium", "high"],
    });

    const mintOa = (actorId) => {
      const c = rt.store.createOAuthClient({ clientName: `P2-${actorId}`, redirectUris: ["http://127.0.0.1:9999/cb"] });
      const tok = generateToken("ah_oa_");
      const now = Date.now();
      rt.store.createOAuthGrant({
        clientId: c.client_id,
        clientName: `P2-${actorId}`,
        actorId,
        accessTokenHash: hashToken(tok),
        accessTokenExpiresAt: now + 3600_000,
        refreshTokenHash: hashToken(generateToken("ah_or_")),
        refreshTokenExpiresAt: now + 86400_000,
        now,
      });
      return tok;
    };
    const leaderMcp = new GatewayClient(rt.url, { token: mintOa("muse") });
    const workerMcp = new GatewayClient(rt.url, { token: mintOa("coder") });
    const workerClient = new GatewayClient(rt.url, { token: workerRes.token });

    // 1) a2a_register 单向 SSOT：只上报能力名片与 detected_model / detected_thinking，绝不覆写机主在中台设置的 default_model / default_thinking
    await owner.patch("/api/v1/agents/coder", { default_model: "claude-opus-4-6", default_thinking: "high" });
    const regOk = await callMcp(workerMcp, 1, "a2a_register", {
      models: ["claude-sonnet-4-6", "claude-opus-4-6"],
      default_model: "claude-sonnet-4-6",
      default_thinking: "medium",
      thinking_levels: ["low", "medium", "high", "max"],
    });
    assert.equal(regOk.result.isError, false);
    assert.equal(regOk.result.structuredContent.default_model, "claude-opus-4-6", "a2a_register 严禁覆写中台 default_model");
    assert.equal(regOk.result.structuredContent.default_thinking, "high", "a2a_register 严禁覆写中台 default_thinking");
    assert.equal(regOk.result.structuredContent.detected_model, "claude-sonnet-4-6");
    assert.equal(regOk.result.structuredContent.detected_thinking, "medium");
    assert.deepEqual(regOk.result.structuredContent.thinking_levels, ["low", "medium", "high", "max"]);

    const regBad = await callMcp(workerMcp, 2, "a2a_register", { default_thinking: "bad level" });
    assert.equal(regBad.result.isError, true);
    assert.equal(regBad.result.structuredContent.error, "invalid_thinking_level");

    // 2) a2a_list_agents 暴露 detected_model / detected_thinking / default_thinking / thinking_levels
    const listRes = await callMcp(leaderMcp, 3, "a2a_list_agents", {});
    const coderCard = listRes.result.structuredContent.agents.find((a) => a.id === "coder");
    assert.equal(coderCard.default_model, "claude-opus-4-6");
    assert.equal(coderCard.detected_model, "claude-sonnet-4-6");
    assert.equal(coderCard.default_thinking, "high");
    assert.equal(coderCard.detected_thinking, "medium");
    assert.deepEqual(coderCard.thinking_levels, ["low", "medium", "high", "max"]);

    // 3) a2a_dispatch_task 透传 thinking_level 与非法值报错
    const dispOk = await callMcp(leaderMcp, 4, "a2a_dispatch_task", {
      to: "coder",
      title: "MCP Think",
      input_text: "analyze",
      thinking_level: "high",
    });
    assert.equal(dispOk.result.isError, false);
    const tid = dispOk.result.structuredContent.tasks[0].id;
    assert.equal(dispOk.result.structuredContent.tasks[0].thinking_level, "high");

    const dispBad = await callMcp(leaderMcp, 5, "a2a_dispatch_task", {
      to: "coder",
      title: "Bad",
      input_text: "x",
      thinking_level: "bad level",
    });
    assert.equal(dispBad.result.isError, true);
    assert.equal(dispBad.result.structuredContent.error, "invalid_thinking_level");

    // 4) a2a_dispatch_task(relay_from_task_id) & a2a_start_workflow 透传 thinking_level
    await workerClient.claimTask(tid);
    await workerClient.complete(tid, { summary: "ok", text: "ok" });

    const relayRes = await callMcp(leaderMcp, 6, "a2a_dispatch_task", {
      relay_from_task_id: tid,
      to: "coder",
      instruction: "deep dive",
      thinking_level: "max",
    });
    assert.equal(relayRes.result.isError, false);
    assert.equal(relayRes.result.structuredContent.tasks[0].thinking_level, "max");

    const wfRes = await callMcp(leaderMcp, 7, "a2a_start_workflow", {
      title: "MCP WF",
      goal_text: "build",
      thinking_level: "off",
      steps: [
        { name: "Plan", agents: ["coder"], model: "opus", thinking_level: "high" },
        { name: "Verify", agents: ["coder"] },
      ],
    });
    assert.equal(wfRes.result.isError, false);
    assert.equal(wfRes.result.structuredContent.tasks[0].thinking_level, "high");
    assert.equal(wfRes.result.structuredContent.tasks[0].model, "opus");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 2 DeviceDaemon / AgentDaemon / task-runner: 老配置兜底同步、thinking_level 渲染与回执元数据", async () => {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-p2-dd-hub-"));
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-p2-dd-dev-"));
  const agDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-p2-ag-"));

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p2_dd_owner" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "p2_dd_owner" });
    const devReg = await pairTestDevice(owner, { id: "legacy-box", name: "Legacy Box" });

    // 老版本 workers.json（不含 detected_model 与 thinking_levels，command 不含 {thinking_args}）
    saveWorkersJson(devDir, [
      {
        key: "claude",
        name: "Claude Legacy",
        platform: "claude-code",
        model_flag: "--model",
        default_thinking: "medium",
        command: "/mock/claude -p --output-format json {model_args} {prompt}",
      },
    ]);

    const executedCmds = [];
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "legacy-box",
      hubUrl: rt.url,
      token: devReg.token,
      pollTimeoutSec: 1,
      runner: async (cmd) => {
        executedCmds.push(cmd);
        return {
          code: 0,
          stdout: JSON.stringify({ result: "done", session_id: "sess_p2", model: "claude-opus-4-6" }),
          stderr: "",
        };
      },
    });

    const synced = await daemon.syncNow();
    const syncedClaude = synced.agents.find((a) => a.id === "legacy-box--claude");
    assert.deepEqual(syncedClaude.thinking_levels, ["low", "medium", "high", "max"]);
    assert.equal(syncedClaude.default_thinking, "", "SSOT: 本地 workers.json 残留 default_thinking 不得同步覆盖中台");

    const d = await owner.dispatchTask({
      to: "legacy-box--claude",
      title: "Legacy Worker Think",
      input_text: "solve",
      model: "opus",
      thinking_level: "high",
    });
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);

    assert.equal(executedCmds.length, 1);
    assert.ok(executedCmds[0].includes("--model"));
    assert.ok(executedCmds[0].includes("opus"));
    assert.ok(executedCmds[0].includes("--effort"));
    assert.ok(executedCmds[0].includes("high"));

    const detail = (await owner.getTask(d.tasks[0].id)).task;
    assert.equal(detail.state, "completed");
    assert.equal(detail.receipt.data.requested_model, "opus");
    assert.equal(detail.receipt.data.actual_model, "claude-opus-4-6");
    assert.equal(detail.receipt.data.thinking_level, "high");
    assert.equal(detail.receipt.data.effective_thinking, "high");

    // prepareTaskRunDir 写入 model 与 thinking_level 到 input.json
    const runInfo = await prepareTaskRunDir(detail, { configDir: devDir, client: owner, deviceId: "legacy-box" });
    const inputJson = JSON.parse(fs.readFileSync(runInfo.inputPath, "utf8"));
    assert.equal(inputJson.model, "opus");
    assert.equal(inputJson.thinking_level, "high");

    // AgentDaemon 透传 claimed.thinking_level 到 renderWorkerCommand
    const indRes = await owner.post("/api/v1/agents", {
      id: "codex-ind",
      kind: "independent",
      name: "Codex Ind",
      platform: "codex",
      connect_mode: "http",
    });
    const indCmds = [];
    const agDaemon = new AgentDaemon({
      configDir: agDir,
      agentId: "codex-ind",
      hubUrl: rt.url,
      token: indRes.token,
      command: "codex exec {model_args} {thinking_args} {prompt}",
      pollTimeoutSec: 1,
      runner: async (cmd) => {
        indCmds.push(cmd);
        return { code: 0, stdout: JSON.stringify({ result: "ok", model: "gpt-5.3-codex-actual" }), stderr: "" };
      },
    });
    await agDaemon.registerOnline();
    const dInd = await owner.dispatchTask({
      to: "codex-ind",
      title: "Ind Think",
      input_text: "check",
      model: "gpt-5.3-codex",
      thinking_level: "max",
    });
    await agDaemon.runOnce();
    assert.equal(indCmds.length, 1);
    assert.ok(indCmds[0].includes("gpt-5.3-codex"));
    assert.ok(indCmds[0].includes("model_reasoning_effort="));
    assert.ok(indCmds[0].includes("max"));
    assert.equal(indCmds[0].includes("xhigh"), false);
    const indDone = (await owner.getTask(dInd.tasks[0].id)).task;
    assert.equal(indDone.state, "completed");
    assert.equal(indDone.receipt?.data?.actual_model, "gpt-5.3-codex-actual");
    assert.equal(indDone.receipt?.data?.thinking_level, "max");
    assert.equal(indDone.receipt?.data?.effective_thinking, "max");
  } finally {
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(devDir, { recursive: true, force: true });
    fs.rmSync(agDir, { recursive: true, force: true });
  }
});

test("Phase 2 CLI: ah workers scan --probe-models / ah workers add --thinking / ah task create|relay --thinking", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-p2-cli-"));
  const fakeBin = path.join(dir, "fake-bin");
  fs.mkdirSync(fakeBin, { recursive: true });
  writeMockCli(
    fakeBin,
    "pi",
    `if (process.argv.includes("--list-models")) {
  console.log("provider  model             context  thinking");
  console.log("openai    gpt-5.4-codex     400K     yes");
  process.exit(0);
}
console.log("ok");
`
  );

  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p2_cli_owner" },
    withDeviceDaemon: false,
  });

  try {
    const ahBin = path.resolve("bin", "ah.mjs");

    // 1) ah workers scan --probe-models
    const basePath = process.env.PATH || process.env.Path || "";
    const nextPath = `${fakeBin}${path.delimiter}${basePath}`;
    await execFileAsync(process.execPath, [ahBin, "workers", "scan", "--probe-models", "--config", dir], {
      env: { ...process.env, PATH: nextPath, ...(process.platform === "win32" ? { Path: nextPath } : {}) },
    });
    const scannedWorkers = loadWorkersJson(dir);
    const piW = scannedWorkers.find((w) => w.key === "pi");
    assert.ok(piW, "应扫描到 mock pi");
    assert.ok(piW.models.includes("gpt-5.4-codex"), "开启 --probe-models 后应合入探测出的模型");

    // 2) ah workers add --thinking（SSOT：不写入本地 workers.json，但显式打印提示引导在中台设置）
    const addRes = await execFileAsync(process.execPath, [
      ahBin,
      "workers",
      "add",
      "--key",
      "custom-codex",
      "--name",
      "Custom Codex",
      "--platform",
      "codex",
      "--command",
      "codex exec {prompt}",
      "--thinking",
      "high",
      "--config",
      dir,
    ]);
    const addedW = loadWorkersJson(dir).find((w) => w.key === "custom-codex");
    assert.equal(addedW.default_model, "", "SSOT：本地 workers.json 不保存 default_model");
    assert.equal(addedW.default_thinking, "", "SSOT：本地 workers.json 不保存 default_thinking");
    assert.match(addRes.stderr, /由中台管理/, "传入 --thinking 时应显式提示而非静默丢弃");
    assert.deepEqual(addedW.thinking_levels, ["low", "medium", "high", "xhigh"]);

    // 3) ah task create --thinking & ah task relay --thinking
    const owner = new GatewayClient(rt.url, { token: "p2_cli_owner" });
    const ag = await owner.post("/api/v1/agents", { id: "cli-ag", name: "CLI Agent", platform: "generic-http" });
    const agClient = new GatewayClient(rt.url, { token: ag.token });

    const { stdout: createOut } = await execFileAsync(process.execPath, [
      ahBin,
      "task",
      "create",
      "--to",
      "cli-ag",
      "--text",
      "cli task",
      "--thinking",
      "medium",
      "--hub",
      rt.url,
      "--token",
      "p2_cli_owner",
    ]);
    const createdJson = JSON.parse(createOut);
    const createdId = createdJson.tasks[0].id;
    assert.equal(createdJson.tasks[0].thinking_level, "medium");

    await agClient.claimTask(createdId);
    await agClient.complete(createdId, { summary: "ok", text: "ok" });

    const { stdout: relayOut } = await execFileAsync(process.execPath, [
      ahBin,
      "task",
      "relay",
      createdId,
      "--to",
      "cli-ag",
      "--text",
      "relay cli",
      "--thinking",
      "low",
      "--hub",
      rt.url,
      "--token",
      "p2_cli_owner",
    ]);
    const relayedJson = JSON.parse(relayOut);
    assert.equal(relayedJson.tasks[0].thinking_level, "low");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
