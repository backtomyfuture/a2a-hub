import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { LongPollBroker } from "../src/core/broker.mjs";
import { pollDeviceState, resolveDeviceSyncWorkers } from "../src/core/device-sync.mjs";
import { handleMcpRpcMessage } from "../src/core/mcp-server.mjs";
import { TaskService } from "../src/core/task-service.mjs";
import { WorkflowService } from "../src/core/workflow-service.mjs";
import { HubStore } from "../src/store/db.mjs";
import { FileStore } from "../src/store/files.mjs";
import { DEFAULT_AGENT_TEMPLATES, buildAgentMcpPrompt, buildAgentOnboardingPrompt } from "../src/templates/index.mjs";
import { escapeHtml as mdEscapeHtml } from "../src/web/markdown.js";
import { escapeHtml as utilsEscapeHtml, formatTelemetryDuration, parseCoordinatorGuardrails } from "../src/web/utils.js";

test("PR2 Dedup: resolveDeviceSyncWorkers 本机只信磁盘 workers.json，远端透传上报清单", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-pr2-sync-"));
  try {
    fs.writeFileSync(
      path.join(dir, "workers.json"),
      JSON.stringify([
        {
          key: "codex",
          name: "Codex Disk",
          command: "echo ok",
          workspace_root: "",
        },
      ])
    );

    const local = resolveDeviceSyncWorkers({
      isLocalHubDevice: true,
      configDir: dir,
      incomingWorkers: [
        { key: "codex", name: "Tampered", metadata: { command_error: "bad bin" }, workspaces: [{ name: "ws1" }] },
        { key: "rogue", name: "Rogue", command: "rm -rf /" },
      ],
    });
    assert.equal(local.length, 1);
    assert.equal(local[0].key, "codex");
    assert.equal(local[0].name, "Codex Disk");
    assert.equal(local[0].metadata.command_error, "bad bin");
    assert.deepEqual(local[0].workspaces, []);

    const remote = resolveDeviceSyncWorkers({
      isLocalHubDevice: false,
      configDir: dir,
      incomingWorkers: [{ key: "remote-1", name: "Remote" }],
    });
    assert.deepEqual(remote, [{ key: "remote-1", name: "Remote" }]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("PR2 Dedup: pollDeviceState 覆盖 not_found / paused / control_only / full 路径", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-pr2-poll-"));
  const store = new HubStore(path.join(dir, "hub.db"));
  const broker = new LongPollBroker(store);
  try {
    const missing = await pollDeviceState({ store, broker, deviceId: "no-such-dev", timeout: 0 });
    assert.equal(missing.status, "not_found");

    store.upsertDevice({ id: "dev-1", name: "Mac", platform: "darwin", enabled: false });
    const paused = await pollDeviceState({ store, broker, deviceId: "dev-1", timeout: 0 });
    assert.equal(paused.status, "ok");
    assert.equal(paused.payload.paused, true);
    assert.equal(paused.payload.pending_count, 0);

    store.upsertDevice({ id: "dev-1", name: "Mac", platform: "darwin", enabled: true });
    const ctrl = await pollDeviceState({ store, broker, deviceId: "dev-1", timeout: 0, mode: "control_only" });
    assert.equal(ctrl.status, "ok");
    assert.equal(ctrl.payload.mode, "control_only");
    assert.equal(ctrl.payload.pending_count, 0);

    const full = await pollDeviceState({ store, broker, deviceId: "dev-1", timeout: 0, mode: "full" });
    assert.equal(full.status, "ok");
    assert.equal(full.payload.pending_count, 0);
    assert.deepEqual(full.payload.tasks, []);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("PR2 Dedup: FileStore _insertFileFallback 兼容未实现 createFileRecord 的 store", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-pr2-files-"));
  const realStore = new HubStore(path.join(dir, "hub.db"));
  try {
    const fallbackStore = {
      db: realStore.db,
      stmt: (sql) => realStore.stmt(sql),
      getTask: (id) => realStore.getTask(id),
      linkFileToTask: (args) => realStore.linkFileToTask(args),
      getFileMeta: (id, now) => realStore.getFileMeta(id, now),
    };
    const fsStore = new FileStore(fallbackStore, dir);

    const putMeta = fsStore.put({ buffer: Buffer.from("hello-a"), name: "a.txt", mime: "text/plain" });
    assert.equal(putMeta.name, "a.txt");
    assert.equal(fsStore.readBuffer(putMeta.id)?.buffer.toString("utf8"), "hello-a");

    const streamMeta = await fsStore.putFromStream(Readable.from([Buffer.from("hello-b")]), {
      name: "b.txt",
      mime: "text/plain",
    });
    assert.equal(streamMeta.name, "b.txt");
    assert.equal(fsStore.readBuffer(streamMeta.id)?.buffer.toString("utf8"), "hello-b");
  } finally {
    realStore.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("PR2 Dedup: Web 工具函数 escapeHtml / formatTelemetryDuration / parseCoordinatorGuardrails", () => {
  assert.equal(utilsEscapeHtml, mdEscapeHtml);
  assert.equal(utilsEscapeHtml("<script>'\"&"), "&lt;script&gt;&#39;&quot;&amp;");

  assert.equal(formatTelemetryDuration(undefined), "-");
  assert.equal(formatTelemetryDuration(null), "0ms");
  assert.equal(formatTelemetryDuration(-5), "-");
  assert.equal(formatTelemetryDuration(420), "420ms");
  assert.equal(formatTelemetryDuration(1500), "1.5s");
  assert.equal(formatTelemetryDuration(12400), "12s");
  assert.equal(formatTelemetryDuration(125_000), "2m5s");
  assert.equal(formatTelemetryDuration(180_000), "3m");

  assert.deepEqual(parseCoordinatorGuardrails({ allowedAgents: ["a", "leader-1", "a"], leaderId: "leader-1" }), {
    maxRounds: 8,
    maxSubtasks: 12,
    allowedAgents: ["a"],
  });
  assert.throws(() => parseCoordinatorGuardrails({ rawRounds: "1" }), /2 到 20/);
  assert.throws(() => parseCoordinatorGuardrails({ rawSubtasks: "99" }), /1 到 50/);
});

test("PR2 Dedup: 模板去重保真（gemini / grok-bot / autoclaw / amazon-quick / generic-http 关键条款零漂移）", () => {
  const byId = new Map(DEFAULT_AGENT_TEMPLATES.map((t) => [t.id, t]));

  const geminiWorker = buildAgentMcpPrompt({
    agent: { id: "gem-1", name: "Gemini", role: "worker", platform: "gemini" },
    template: byId.get("gemini"),
  });
  assert.ok(
    geminiWorker.includes("512KB（524288 字节）以内调用 `a2a_upload_file` 并将 `uri` 填入 `attachments`；超过 512KB"),
    "gemini worker 附件条款应保持上传后填 attachments 的精确语义"
  );

  const grokLeader = buildAgentMcpPrompt({
    agent: { id: "grok-1", name: "Grok Bot", role: "leader", platform: "grok-bot" },
    template: byId.get("grok-bot"),
  });
  assert.ok(
    grokLeader.includes("- **定时任务**：`a2a_list_schedules` 只读查全网；可在 **≥ 30 分钟护栏**内管理并触发全部 `driver=\"hub\"` 中台定时"),
    "grok-bot leader 定时条款应保持原文精简表述"
  );
  assert.ok(
    grokLeader.includes("512KB（524288 字节）以内调用 `a2a_upload_file`；超过 512KB"),
    "grok-bot 附件条款应保持原文"
  );

  const autoclawLeader = buildAgentMcpPrompt({
    agent: { id: "ac-1", name: "AutoClaw", role: "leader", platform: "autoclaw" },
    template: byId.get("autoclaw"),
  });
  assert.ok(autoclawLeader.includes("- **多步协作流**："), "autoclaw leader 第 3 节应保留独立多步协作流条款");
  assert.ok(autoclawLeader.includes("拆清分工不要自己做黑盒"), "autoclaw leader 定时条款应保留原表述");

  const genericHttpLongpoll = buildAgentOnboardingPrompt({
    hubUrl: "https://hub.example.com",
    agent: { id: "gh-1", name: "GH", role: "worker", platform: "generic-http", transport: "longpoll" },
    token: "ah_ag_test",
    template: byId.get("generic-http"),
  });
  assert.ok(genericHttpLongpoll.includes("出站长轮询取任务"), "generic-http longpoll 应走统一默认 intro");
});

test("PR2 Dedup: WorkflowService 汇总步骤构造与取消路径、CoordinatorService 轮次构造与 MCP 长等待等价性", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-pr2-orch-"));
  const store = new HubStore(path.join(dir, "hub.db"));
  const broker = new LongPollBroker(store);
  store.setChangeHook((ev) => broker.publish(ev));
  const fileStore = new FileStore(store, dir);
  const taskService = new TaskService(store, { fileStore, broker });
  const workflowService = new WorkflowService(store, taskService, { fileStore });
  const coordinatorService = taskService.coordinatorService;
  try {
    store.createAgent({ id: "leader-1", name: "Leader", role: "leader", kind: "independent", enabled: true });
    store.createAgent({ id: "w-a", name: "WorkerA", role: "worker", kind: "independent", enabled: true });
    store.createAgent({ id: "w-b", name: "WorkerB", role: "worker", kind: "independent", enabled: true });

    // 1. WorkflowService: startParallelSummarize 与 cancelRun
    const runRes = workflowService.startParallelSummarize({
      fromNode: "owner",
      to: ["w-a", "w-b"],
      summarizeBy: "leader-1",
      title: "并行汇总",
      inputText: "请各出方案",
    });
    assert.equal(runRes.workflow_run.steps.length, 2);
    assert.equal(runRes.workflow_run.steps[0].key, "parallel");
    assert.equal(runRes.workflow_run.steps[1].key, "summarize");
    const canceled = workflowService.cancelRun(runRes.workflow_run.id, { actorId: "owner", reason: "stop" });
    assert.equal(canceled.workflow_run.status, "canceled");

    // 2. CoordinatorService: 首轮派子任务 -> 终态自动建第 2 轮 -> 结案后 continueCoordinator 建第 3 轮（校验 guide_offset）
    const init = taskService.dispatchTasks({
      fromNode: "owner",
      to: ["leader-1"],
      title: "协作链",
      inputText: "原始用户目标",
      coordinator: { enabled: true, max_rounds: 5, max_subtasks: 5 },
    });
    const r1 = init.tasks[0];
    const c1 = taskService.claimTaskById(r1.id, { actorId: "leader-1" });
    const sub = taskService.dispatchTasks({
      fromNode: "leader-1",
      to: ["w-a"],
      contextId: r1.context_id,
      title: "子任务",
      inputText: "干活",
    }).tasks[0];
    taskService.complete(r1.id, { actorId: "leader-1", claimToken: c1.claim_token, summary: "已派发", text: "等待子任务" });
    const cSub = taskService.claimTaskById(sub.id, { actorId: "w-a" });
    taskService.complete(sub.id, { actorId: "w-a", claimToken: cSub.claim_token, summary: "完成", text: "子任务结论" });

    const r2 = store.listTasks({ contextId: r1.context_id }).find((t) => t.params?.coordinator?.round === 2);
    assert.ok(r2, "子任务完成后应自动创建第 2 轮负责人任务");
    assert.ok(Number.isInteger(r2.params?.coordinator?.guide_offset) && r2.params.coordinator.guide_offset > 0);
    const c2 = taskService.claimTaskById(r2.id, { actorId: "leader-1" });
    taskService.complete(r2.id, { actorId: "leader-1", claimToken: c2.claim_token, summary: "已结案", text: "最终交付" });

    const cont = coordinatorService.continueCoordinator(r1.context_id, { actorId: "owner", message: "再补充一点" });
    assert.equal(cont.task.params?.coordinator?.round, 3);
    assert.ok(Number.isInteger(cont.task.params?.coordinator?.guide_offset) && cont.task.params.coordinator.guide_offset > 0);

    // 3. MCP waitForBrokerCondition: wait_sec 在新任务到达时提前唤醒
    let wakeTimer = null;
    try {
      const waitP = handleMcpRpcMessage(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "a2a_poll_inbox", arguments: { wait_sec: 3, auto_claim: false } },
        },
        { actorKind: "agent", agentId: "w-b", role: "worker", store, broker, taskService, workflowService, fileStore }
      );
      wakeTimer = setTimeout(() => {
        taskService.dispatchTasks({ fromNode: "owner", to: ["w-b"], title: "唤醒", inputText: "ping" });
      }, 60);
      const startedAt = Date.now();
      const rpcRes = await waitP;
      const elapsedMs = Date.now() - startedAt;
      assert.ok(elapsedMs < 2000, `waitForBrokerCondition 应在新任务到达时立即唤醒，实际耗时 ${elapsedMs}ms`);
      assert.ok(rpcRes?.result?.structuredContent?.pending_count >= 1);
    } finally {
      if (wakeTimer) clearTimeout(wakeTimer);
    }
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
