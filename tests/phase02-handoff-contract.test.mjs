// Phase 2 统一回执/交接契约与 L1 决策保真端到端回归评测集：
// 1. 三端标量根 receipt_schema 往返（HTTP / InProcessDeviceClient / MCP a2a_submit_receipt / extractStructuredReceiptFromText / DeviceDaemon）
// 2. unwrapStructuredCandidate 在非 strict schema / null schema / { data, transfer } 包装下稳定提升 transfer
// 3. DeviceDaemon 格式整理成功时累加 usage（mergeUsageRecord）
// 4. summarize_by 停止串染 thinking_level + POST /relay 透传 summarize_model / summarize_thinking_level 与 transfer 接力
// 5. Workflow L1/L2/L3 三层按需上下文：线性 3 步与 3 层 DAG 跨步保真 plan 决策与 confirm_note，L2 消费 transfer 不展开冗长正文

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { createInProcessDeviceClient, startHubRuntime } from "../src/core/hub-runtime.mjs";
import { extractStructuredReceiptFromText } from "../src/core/receipt-schema.mjs";
import { generateToken, hashToken } from "../src/store/db.mjs";

function makeTempDir(prefix = "ah-phase02-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function mintOAuthToken(store, actorId) {
  const client = store.createOAuthClient({
    clientName: `Phase02-${actorId}`,
    redirectUris: ["http://127.0.0.1:9999/cb"],
  });
  const accessToken = generateToken("ah_oa_");
  const now = Date.now();
  store.createOAuthGrant({
    clientId: client.client_id,
    clientName: `Phase02-${actorId}`,
    actorId,
    accessTokenHash: hashToken(accessToken),
    accessTokenExpiresAt: now + 3600_000,
    refreshTokenHash: hashToken(generateToken("ah_or_")),
    refreshTokenExpiresAt: now + 86400_000,
    now,
  });
  return accessToken;
}

async function callMcp(baseUrl, token, id, name, args = {}) {
  const resp = await fetch(`${baseUrl}/api/v1/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const text = await resp.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    const dataLine = text.split(/\r?\n/).find((l) => l.startsWith("data:"));
    if (dataLine) parsed = JSON.parse(dataLine.slice(5).trim());
  }
  return { status: resp.status, json: parsed };
}

test("Phase 2.1: 三端标量根 receipt_schema (false/0/\"\"/null) 往返保真与结构化文本提取", async () => {
  const dir = makeTempDir("ah-p2-scalar-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p2_scalar_owner" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "p2_scalar_owner" });
    const httpWorker = rt.store.createAgent({
      id: "p2-http-scalar",
      name: "HTTP Scalar Worker",
      role: "worker",
      issueToken: true,
    });
    const httpClient = new GatewayClient(rt.url, { token: httpWorker.token });
    const oauthWorkerTok = mintOAuthToken(rt.store, httpWorker.agent.id);

    const devReg = rt.store.upsertDevice({
      id: "p2-inproc-box",
      name: "InProc Box",
      platform: process.platform,
      issueToken: true,
    });
    rt.store.syncDeviceWorkers("p2-inproc-box", [
      { key: "cli", name: "Scalar CLI", platform: "custom", command: "mock-cli {prompt}" },
    ]);
    const inprocAgentId = "p2-inproc-box--cli";
    const inprocClient = createInProcessDeviceClient({
      store: rt.store,
      taskService: rt.taskService,
      broker: rt.broker,
      fileStore: rt.fileStore,
      configDir: dir,
      deviceId: "p2-inproc-box",
      env: process.env,
    });

    const scalarCases = [
      { label: "boolean false", schema: { type: "boolean" }, value: false, rawText: "false" },
      { label: "integer zero", schema: { type: "integer" }, value: 0, rawText: "```json\n0\n```" },
      { label: "empty string", schema: { type: "string" }, value: "", rawText: '```json\n""\n```' },
      { label: "null scalar", schema: { type: "null" }, value: null, rawText: "null" },
    ];

    let mcpId = 1;
    for (const sc of scalarCases) {
      // a) HTTP POST /api/v1/tasks/:id/complete
      const tHttp = (await owner.dispatchTask({
        to: httpWorker.agent.id,
        title: `HTTP ${sc.label}`,
        input_text: "scalar http",
        receipt_schema: sc.schema,
      })).tasks[0];
      const cHttp = await httpClient.claimTask(tHttp.id);
      const rHttp = await httpClient.complete(tHttp.id, {
        summary: `summary-${sc.label}`,
        data: sc.value,
        claim_token: cHttp.task.claim_token,
      });
      assert.strictEqual(rHttp.task.receipt.data, sc.value, `HTTP complete 必须保真 ${sc.label}`);
      assert.equal(rHttp.task.receipt_quality, "verified");
      assert.equal(rHttp.task.receipt_schema_validation?.status, "passed");

      // b) InProcessDeviceClient.complete（含 transfer/meta/deliverables/flowAction 透传）
      const tInproc = (await owner.dispatchTask({
        to: inprocAgentId,
        title: `InProc ${sc.label}`,
        input_text: "scalar inproc",
        receipt_schema: sc.schema,
      })).tasks[0];
      const cInproc = await inprocClient.claimTask(tInproc.id);
      const rInproc = await inprocClient.complete(tInproc.id, {
        data: sc.value,
        meta: { worker_key: "cli" },
        transfer: { decisions: [`keep-${sc.label}`] },
        deliverables: [{ type: "link", url: "https://example.com/report", title: "report" }],
        flowAction: "continue",
        claimToken: cInproc.task.claim_token,
      });
      assert.strictEqual(rInproc.task.receipt.data, sc.value, `InProcess complete 必须保真 ${sc.label}`);
      assert.deepEqual(rInproc.task.receipt.transfer, { decisions: [`keep-${sc.label}`] });
      assert.equal(rInproc.task.receipt.meta?.worker_key, "cli");
      assert.equal(rInproc.task.receipt.flow_action, "continue");
      assert.equal(rInproc.task.deliverables.length, 1);

      // c) MCP a2a_submit_receipt（仅传标量 data 不传 summary/text，不得触发 missing_summary）
      const tMcp = (await owner.dispatchTask({
        to: httpWorker.agent.id,
        title: `MCP ${sc.label}`,
        input_text: "scalar mcp",
        receipt_schema: sc.schema,
      })).tasks[0];
      const cMcp = await httpClient.claimTask(tMcp.id);
      const rMcp = await callMcp(rt.url, oauthWorkerTok, mcpId++, "a2a_submit_receipt", {
        task_id: tMcp.id,
        status: "completed",
        claim_token: cMcp.task.claim_token,
        data: sc.value,
      });
      assert.equal(rMcp.json.result.isError, false, `MCP a2a_submit_receipt 不得误拒 ${sc.label}: ${JSON.stringify(rMcp.json.result)}`);
      const tMcpAfter = (await owner.getTask(tMcp.id)).task;
      assert.strictEqual(tMcpAfter.receipt.data, sc.value, `MCP submit 必须保真 ${sc.label}`);
      assert.equal(tMcpAfter.receipt_quality, "verified");
      assert.equal(tMcpAfter.receipt_schema_validation?.status, "passed");

      // d) extractStructuredReceiptFromText 标量根解析
      const extracted = extractStructuredReceiptFromText(sc.rawText, sc.schema);
      assert.equal(extracted.found, true, `extractStructuredReceiptFromText 应解析 ${sc.label}`);
      assert.strictEqual(extracted.data, sc.value);
    }

    // c2) MCP a2a_submit_receipt 传入不匹配标量类型时返回 receipt_schema_violation（而非 invalid_arguments）
    const tMcpBad = (await owner.dispatchTask({
      to: httpWorker.agent.id,
      title: "MCP scalar mismatch",
      input_text: "need boolean",
      receipt_schema: { type: "boolean" },
    })).tasks[0];
    const cMcpBad = await httpClient.claimTask(tMcpBad.id);
    const rMcpBad = await callMcp(rt.url, oauthWorkerTok, mcpId++, "a2a_submit_receipt", {
      task_id: tMcpBad.id,
      status: "completed",
      claim_token: cMcpBad.task.claim_token,
      data: "not-a-boolean",
    });
    assert.equal(rMcpBad.json.result.isError, true);
    assert.equal(rMcpBad.json.result.structuredContent.error, "receipt_schema_violation");

    // c3) P2-5: 未声明 receipt_schema 的普通任务经 MCP 传标量 data 显式返回 invalid_params 拒绝
    const tMcpNoSchema = (await owner.dispatchTask({
      to: httpWorker.agent.id,
      title: "MCP no schema scalar reject",
      input_text: "normal task",
    })).tasks[0];
    const cMcpNoSchema = await httpClient.claimTask(tMcpNoSchema.id);
    const rMcpNoSchema = await callMcp(rt.url, oauthWorkerTok, mcpId++, "a2a_submit_receipt", {
      task_id: tMcpNoSchema.id,
      status: "completed",
      summary: "ok",
      claim_token: cMcpNoSchema.task.claim_token,
      data: 42,
    });
    assert.equal(rMcpNoSchema.json.result.isError, true);
    assert.equal(rMcpNoSchema.json.result.structuredContent.error, "invalid_params");

    // e) 联合标量类型数组 ["string", "null"] 与自然语言防误判
    const nullableStr = extractStructuredReceiptFromText('```json\n"ok"\n```', { type: ["string", "null"] });
    assert.equal(nullableStr.found, true);
    assert.strictEqual(nullableStr.data, "ok");

    const numDirect = extractStructuredReceiptFromText("42", { type: "number" });
    assert.equal(numDirect.found, true);
    assert.strictEqual(numDirect.data, 42);

    assert.equal(extractStructuredReceiptFromText("ok", { type: "string" }).found, false, "未加引号的自然语言词不得误判为 JSON");
    assert.equal(extractStructuredReceiptFromText("hello world", { type: "boolean" }).found, false);
    assert.equal(extractStructuredReceiptFromText("false", { type: "object" }).found, false, "非标量 schema 不得解析标量文本");

    // f) DeviceDaemon 端到端运行 CLI 输出标量 false
    const daemonDir = makeTempDir("ah-p2-daemon-scalar-");
    try {
      const ddReg = rt.store.upsertDevice({
        id: "p2-dd-scalar",
        name: "DD Scalar",
        platform: process.platform,
        issueToken: true,
      });
      fs.writeFileSync(
        path.join(daemonDir, "workers.json"),
        JSON.stringify([
          {
            key: "scalar_cli",
            name: "Scalar CLI",
            enabled: true,
            command: "mock-scalar {prompt_file}",
            platform: "custom",
            output_mode: "text",
            timeout_sec: 60,
          },
        ]),
        "utf8"
      );
      const ddClient = new GatewayClient(rt.url, { token: ddReg.token });
      const daemon = new DeviceDaemon({
        configDir: daemonDir,
        deviceId: "p2-dd-scalar",
        hubUrl: rt.url,
        token: ddReg.token,
        client: ddClient,
        runner: async () => ({ code: 0, signal: null, stdout: "false", stderr: "", timedOut: false }),
        validateWorker: null,
        heartbeatIntervalMs: 5000,
        modelProbeIntervalMs: 0,
        logger: { info() {}, warn() {}, error() {} },
      });
      await daemon.syncNow();
      const tDd = (await owner.dispatchTask({
        to: "p2-dd-scalar--scalar_cli",
        input_text: "return false",
        receipt_schema: { type: "boolean" },
      })).tasks[0];
      const cDd = await ddClient.claimTask(tDd.id);
      await daemon.executeTask(cDd.task);
      const tDdDone = (await owner.getTask(tDd.id)).task;
      assert.equal(tDdDone.state, "completed");
      assert.strictEqual(tDdDone.receipt.data, false);
      assert.equal(tDdDone.receipt.meta?.worker_key, "scalar_cli");
    } finally {
      fs.rmSync(daemonDir, { recursive: true, force: true });
    }
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 2.2 + 2.3: unwrapStructuredCandidate 稳定提升 transfer & DeviceDaemon repair_command 累加 usage", async () => {
  const nonStrictSchema = {
    type: "object",
    required: ["verdict"],
    properties: { verdict: { type: "string" } },
  };
  const strictSchema = {
    type: "object",
    required: ["verdict"],
    additionalProperties: false,
    properties: { verdict: { type: "string" } },
  };
  const explicitTransferSchema = {
    type: "object",
    required: ["verdict"],
    properties: {
      verdict: { type: "string" },
      transfer: { type: "object" },
    },
  };

  const payload = JSON.stringify({ verdict: "ok", transfer: { decisions: ["用SQLite"] } });
  for (const [label, schema] of [
    ["non-strict schema", nonStrictSchema],
    ["strict schema", strictSchema],
    ["null schema", null],
  ]) {
    const res = extractStructuredReceiptFromText(payload, schema);
    assert.equal(res.found, true, label);
    assert.deepEqual(res.data, { verdict: "ok" }, `${label}: transfer 必须从 data 中剥离`);
    assert.deepEqual(res.transfer, { decisions: ["用SQLite"] }, `${label}: transfer 必须稳定提升`);
  }

  // { data, transfer } 包装在非 strict schema 下同样不得丢失 transfer
  const wrapped = JSON.stringify({ data: { verdict: "ok" }, transfer: { decisions: ["用SQLite"] } });
  const wrappedNonStrict = extractStructuredReceiptFromText(wrapped, nonStrictSchema);
  assert.deepEqual(wrappedNonStrict.data, { verdict: "ok" });
  assert.deepEqual(wrappedNonStrict.transfer, { decisions: ["用SQLite"] });

  // 若 schema 显式声明了 properties.transfer，直接字段保留在 data 中；
  // 但在 { data, transfer } 信封模式下，transfer 处于 data 之外，仍应保留（P2-3）
  const kept = extractStructuredReceiptFromText(payload, explicitTransferSchema);
  assert.deepEqual(kept.data, { verdict: "ok", transfer: { decisions: ["用SQLite"] } });
  assert.equal(kept.transfer, null);

  const strictWithTransferSchema = {
    type: "object",
    required: ["verdict"],
    additionalProperties: false,
    properties: {
      verdict: { type: "string" },
      transfer: { type: "object" },
    },
  };
  const envKeep = extractStructuredReceiptFromText(
    JSON.stringify({ data: { verdict: "ok" }, transfer: { decisions: ["信封外移交保留"] } }),
    strictWithTransferSchema
  );
  assert.deepEqual(envKeep.data, { verdict: "ok" });
  assert.deepEqual(envKeep.transfer, { decisions: ["信封外移交保留"] });

  // 端到端 DeviceDaemon：非 strict schema 剥离 transfer + repair_command 成功后累加 usage
  const dir = makeTempDir("ah-p2-usage-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p2_usage_owner" },
    withDeviceDaemon: false,
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "p2_usage_owner" });
    const devReg = rt.store.upsertDevice({
      id: "p2-repair-box",
      name: "Repair Box",
      platform: process.platform,
      issueToken: true,
    });
    fs.writeFileSync(
      path.join(dir, "workers.json"),
      JSON.stringify([
        {
          key: "repair_usage",
          name: "Repair Usage Mock",
          enabled: true,
          command: "mock-claude -p {prompt_file}",
          repair_command: "mock-claude --resume {session} -p --tools '' {prompt_file}",
          platform: "claude",
          output_mode: "json",
          timeout_sec: 60,
        },
      ]),
      "utf8"
    );
    const devClient = new GatewayClient(rt.url, { token: devReg.token });
    const queue = [
      {
        code: 0,
        stdout: JSON.stringify({
          session_id: "sess_u1",
          model: "claude-sonnet-4-6",
          result: "主运行已执行，忘了输出 JSON",
          usage: { input_tokens: 120, output_tokens: 30, total_cost_usd: 0.5, cost: 0.2 },
        }),
        stderr: "",
      },
      {
        code: 0,
        stdout: JSON.stringify({
          session_id: "sess_u1",
          model: "claude-sonnet-4-6",
          result: '```json\n{"verdict":"ok","transfer":{"decisions":["用SQLite"]}}\n```',
          usage: { input_tokens: 40, output_tokens: 15, total_cost_usd: 0.1, cost: 0.05 },
        }),
        stderr: "",
      },
    ];
    const daemon = new DeviceDaemon({
      configDir: dir,
      deviceId: "p2-repair-box",
      hubUrl: rt.url,
      token: devReg.token,
      client: devClient,
      runner: async () => queue.shift(),
      validateWorker: null,
      heartbeatIntervalMs: 5000,
      modelProbeIntervalMs: 0,
      logger: { info() {}, warn() {}, error() {} },
    });
    await daemon.syncNow();

    const t = (await owner.dispatchTask({
      to: "p2-repair-box--repair_usage",
      input_text: "check and repair",
      receipt_schema: nonStrictSchema,
    })).tasks[0];
    const c = await devClient.claimTask(t.id);
    await daemon.executeTask(c.task);

    const done = (await owner.getTask(t.id)).task;
    assert.equal(done.state, "completed");
    assert.deepEqual(done.receipt.data, { verdict: "ok" });
    assert.deepEqual(done.receipt.transfer, { decisions: ["用SQLite"] });
    assert.equal(done.receipt.usage?.input_tokens, 160, "usage.input_tokens 应累加主运行与整理运行");
    assert.equal(done.receipt.usage?.output_tokens, 45, "usage.output_tokens 应累加主运行与整理运行");
    assert.equal(done.receipt.usage?.total_cost_usd, 0.6, "P1-1: 跨独立运行的 total_cost_usd 必须累加而非覆盖");
    assert.equal(done.receipt.usage?.cost, 0.25, "P1-1: 跨独立运行的 cost 字段必须累加而非覆盖");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 2.4: summarize_by 停止串染 thinking_level & relayFromTask 透传 summarize_model / summarize_thinking_level", async () => {
  const dir = makeTempDir("ah-p2-sum-think-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p2_sum_owner" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "p2_sum_owner" });
    const wA = rt.store.createAgent({
      id: "p2-worker-a",
      name: "Worker A",
      role: "worker",
      thinking_levels: ["low", "medium", "high"],
      issueToken: true,
    });
    const wB = rt.store.createAgent({
      id: "p2-worker-b",
      name: "Worker B",
      role: "worker",
      thinking_levels: ["low", "medium", "high"],
      issueToken: true,
    });
    // 汇总节点仅支持 low/medium，不支持 high（若被 Step 0 的 high 串染会直接在派前/步骤校验报错）
    const sumDev = rt.store.upsertDevice({
      id: "p2-sum-dev",
      name: "Sum Dev",
      platform: process.platform,
      issueToken: true,
    });
    const sumAg = rt.store.createAgent({
      id: "p2-summarizer",
      name: "Strict Summarizer",
      role: "leader",
      kind: "device-worker",
      device_id: "p2-sum-dev",
      worker_key: "sum",
      capabilities_reported: true,
      model_catalog: [
        {
          id: "sum-model-v1",
          thinking_values: [{ id: "low" }, { id: "medium" }],
        },
        {
          id: "sum-model-v2",
          thinking_values: [{ id: "low" }, { id: "medium" }],
        },
      ],
      default_model: "sum-model-v1",
      default_thinking: "low",
      thinking_levels: ["low", "medium"],
      issueToken: true,
    });
    const cA = new GatewayClient(rt.url, { token: wA.token });
    const cB = new GatewayClient(rt.url, { token: wB.token });
    const cSum = new GatewayClient(rt.url, { token: sumDev.token });

    // 1. startParallelSummarize 指定 thinking_level: "high"，不指定 summarize_thinking_level
    const ps = await owner.post("/api/v1/tasks", {
      to: ["p2-worker-a", "p2-worker-b"],
      summarize_by: "p2-summarizer",
      title: "No Thinking Pollution",
      input_text: "parallel work",
      thinking_level: "high",
    });
    assert.equal(ps.tasks.length, 2);
    assert.ok(ps.tasks.every((t) => t.thinking_level === "high"));

    for (const [cli, t] of [
      [cA, ps.tasks.find((x) => x.to_agent_id === "p2-worker-a")],
      [cB, ps.tasks.find((x) => x.to_agent_id === "p2-worker-b")],
    ]) {
      const cl = await cli.claimTask(t.id);
      await cli.complete(t.id, { summary: "done", text: "done", claim_token: cl.task.claim_token });
    }
    const sumTasks1 = rt.store.listTasks({ run_id: ps.workflow_run.id, step_index: 1 });
    assert.equal(sumTasks1.length, 1);
    assert.equal(sumTasks1[0].thinking_level, "low", "汇总步应遵循自身默认 low，不被 Step 0 的 high 串染");
    assert.equal(sumTasks1[0].model, "sum-model-v1");

    const clSum1 = await cSum.claimTask(sumTasks1[0].id);
    const verboseSourceBody = "SOURCE_VERBOSE_SHOULD_NOT_EXPAND_" + "R".repeat(3000);
    await cSum.complete(sumTasks1[0].id, {
      summary: "首轮汇总结论",
      text: verboseSourceBody,
      transfer: { decisions: ["坚持零外部依赖"], conclusions: ["并行方案可行"] },
      claim_token: clSum1.task.claim_token,
    });

    // 2. POST /api/v1/tasks/:id/relay 不传 summarize_thinking_level：不报错、不串染 high，且接力保留 transfer
    const relayDefault = await owner.post(`/api/v1/tasks/${sumTasks1[0].id}/relay`, {
      to: ["p2-worker-a", "p2-worker-b"],
      summarize_by: "p2-summarizer",
      instruction: "二轮深化",
      thinking_level: "high",
    });
    assert.ok(relayDefault.tasks.every((t) => t.thinking_level === "high"));
    assert.ok(relayDefault.tasks[0].input_text.includes("坚持零外部依赖"));
    assert.ok(relayDefault.tasks[0].input_text.includes(sumTasks1[0].id));
    assert.equal(
      relayDefault.tasks[0].input_text.includes("SOURCE_VERBOSE_SHOULD_NOT_EXPAND_"),
      false,
      "带 transfer 的源任务接力不应展开全量原始正文"
    );

    for (const [cli, t] of [
      [cA, relayDefault.tasks.find((x) => x.to_agent_id === "p2-worker-a")],
      [cB, relayDefault.tasks.find((x) => x.to_agent_id === "p2-worker-b")],
    ]) {
      const cl = await cli.claimTask(t.id);
      await cli.complete(t.id, { summary: "r2 done", text: "r2 done", claim_token: cl.task.claim_token });
    }
    const relaySumDefault = rt.store.listTasks({ run_id: relayDefault.workflow_run.id, step_index: 1 })[0];
    assert.equal(relaySumDefault.thinking_level, "low", "relay 汇总步不传 summarize_thinking_level 时应遵循默认 low");
    const clRelaySum1 = await cSum.claimTask(relaySumDefault.id);
    await cSum.complete(relaySumDefault.id, { summary: "relay done", text: "relay done", claim_token: clRelaySum1.task.claim_token });

    // 3. POST /api/v1/tasks/:id/relay 显式传 summarize_model 与 summarize_thinking_level
    const relayCustom = await owner.post(`/api/v1/tasks/${relaySumDefault.id}/relay`, {
      to: ["p2-worker-a", "p2-worker-b"],
      summarize_by: "p2-summarizer",
      summarize_model: "sum-model-v2",
      summarize_thinking_level: "medium",
      instruction: "三轮显式汇总配置",
      thinking_level: "high",
    });
    assert.ok(relayCustom.tasks.every((t) => t.thinking_level === "high"));
    for (const [cli, t] of [
      [cA, relayCustom.tasks.find((x) => x.to_agent_id === "p2-worker-a")],
      [cB, relayCustom.tasks.find((x) => x.to_agent_id === "p2-worker-b")],
    ]) {
      const cl = await cli.claimTask(t.id);
      await cli.complete(t.id, { summary: "r3 done", text: "r3 done", claim_token: cl.task.claim_token });
    }
    const relaySumCustom = rt.store.listTasks({ run_id: relayCustom.workflow_run.id, step_index: 1 })[0];
    assert.equal(relaySumCustom.model, "sum-model-v2", "relay 应透传 summarize_model 到汇总步");
    assert.equal(relaySumCustom.thinking_level, "medium", "relay 应透传 summarize_thinking_level 到汇总步");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 2.5: Workflow L1/L2/L3 决策保真（线性 3 步 + revise + 3 层 DAG 跨层祖先与 confirm_note 保真）", async () => {
  const dir = makeTempDir("ah-p2-l1l2l3-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p2_wf_owner" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "p2_wf_owner" });
    const agPlan = rt.store.createAgent({ id: "wf-plan", name: "Planner", role: "worker", issueToken: true });
    const agCode = rt.store.createAgent({ id: "wf-code", name: "Coder", role: "worker", issueToken: true });
    const agVerify = rt.store.createAgent({ id: "wf-verify", name: "Verifier", role: "worker", issueToken: true });
    const cPlan = new GatewayClient(rt.url, { token: agPlan.token });
    const cCode = new GatewayClient(rt.url, { token: agCode.token });
    const cVerify = new GatewayClient(rt.url, { token: agVerify.token });

    // A) 完整 3 步 feature-dev（plan -> confirm_note -> code(transfer+超长正文) -> verify）
    const started = await owner.startWorkflow({
      title: "Phase2 L1-L3 测试",
      goal_text: "实现本地任务队列优化并完成验证",
      steps: [
        { key: "plan", name: "方案设计", agents: ["wf-plan"], confirm_after: true },
        { key: "code", name: "编码实现", agents: ["wf-code"], confirm_after: false },
        { key: "verify", name: "验收测试", agents: ["wf-verify"], confirm_after: true },
      ],
    });
    const runId = started.workflow_run.id;

    const clPlan = await cPlan.claimNext("wf-plan");
    assert.equal(clPlan.task.input_text.includes("【前置已确认决策与关键背景（L1）】"), false, "第 1 步不得输出空 L1 区块");
    const longPlanBody = `方案设计结论：采用 SQLite WAL 分层索引。\n${"设计细节推演段落。".repeat(750)}`;
    await cPlan.complete(clPlan.task.id, {
      summary: "方案A/B对比完毕，推荐方案B（SQLite WAL + 零外部依赖）",
      text: longPlanBody,
      deliverables: [{ type: "doc", url: "https://example.com/rfc-plan-b", title: "RFC-PlanB" }],
      claim_token: clPlan.task.claim_token,
    });

    const confirmNoteText = "严禁引入外部依赖，采用方案B";
    const review = async (id, index) => ({
      step_index: index, review_ref: (await owner.getWorkflow(id)).run.step_states[index].review_ref,
    });
    await owner.confirmWorkflow(runId, { ...await review(runId, 0), note: confirmNoteText });

    // 第 2 步 code 拿到 plan 产出、step_1_handoff.md 与 confirm_note
    const clCode1 = await cCode.claimNext("wf-code");
    assert.ok(clCode1.task.input_text.includes(confirmNoteText));
    assert.ok(clCode1.task.attachments.some((a) => a.name === "step_1_handoff.md"));
    assert.equal(
      clCode1.task.input_text.includes("【前置已确认决策与关键背景（L1）】"),
      false,
      "紧邻确认步时 confirm_note 已在【机主确认补充说明】中展示，L1 不重复输出"
    );

    const verboseCodeBody = "CODE_VERBOSE_RAW_SHOULD_NOT_APPEAR_" + "C".repeat(9000);
    await cCode.complete(clCode1.task.id, {
      summary: "方案B编码实现完毕，全部单测通过",
      text: verboseCodeBody,
      transfer: {
        decisions: ["复用 HubStore 事务边界", "不新增 SQLite 表"],
        files: ["src/core/workflow-service.mjs", "src/core/receipt-schema.mjs"],
        commands: ["npm test"],
        conclusions: ["核心路径延迟无退化，所有契约检查通过"],
      },
      deliverables: [{ type: "pr", url: "https://github.com/acme/a2a-hub/pull/202", title: "PR-202" }],
      claim_token: clCode1.task.claim_token,
    });

    // 第 3 步 verify：必须保留 L1（plan 核心决策 + 机主 confirm_note + task_id + handoff.md）
    // 且 L2 对 code 仅展示 summary + transfer + deliverables + L3 task_id 回查提示，绝不展开 9KB 原始正文！
    const clVerify1 = await cVerify.claimNext("wf-verify");
    const vInput = clVerify1.task.input_text;
    assert.ok(vInput.includes("【前置已确认决策与关键背景（L1）】"), "verify 必须包含 L1 前置决策块");
    assert.ok(vInput.includes("方案设计"), "L1 应包含 plan 步骤名");
    assert.ok(vInput.includes("已人工确认"), "L1 应标注已人工确认");
    assert.ok(vInput.includes(confirmNoteText), "L1 必须 100% 保留机主 confirm_note");
    assert.ok(vInput.includes("推荐方案B"), "L1 应保留 plan 核心摘要/决策");
    assert.ok(vInput.includes(clPlan.task.id), "L1 应保留 plan task_id 作为 L3 回查锚点");
    assert.ok(vInput.includes("step_1_handoff.md"), "L1 应引用既有 step_1_handoff.md 附件");
    assert.ok(vInput.includes("https://example.com/rfc-plan-b"), "L1 应保留 plan 的交付物链接");

    assert.ok(vInput.includes("方案B编码实现完毕，全部单测通过"), "L2 应包含 code summary");
    assert.ok(vInput.includes("复用 HubStore 事务边界"), "L2 应消费 code transfer.decisions");
    assert.ok(vInput.includes("src/core/workflow-service.mjs"), "L2 应消费 code transfer.files");
    assert.ok(vInput.includes("npm test"), "L2 应消费 code transfer.commands");
    assert.ok(vInput.includes("核心路径延迟无退化"), "L2 应消费 code transfer.conclusions");
    assert.ok(vInput.includes(clCode1.task.id), "L2 应给出 code task_id 的 L3 原文回查提示");
    assert.ok(vInput.includes("https://github.com/acme/a2a-hub/pull/202"), "L2 应保留 code 交付物");
    assert.equal(
      vInput.includes("CODE_VERBOSE_RAW_SHOULD_NOT_APPEAR_"),
      false,
      "L2 消费 transfer 后绝不应把 code 冗长原始正文展开到 verify"
    );

    // 验证打回 verify 重做时，step_states[0].confirm_note 依然在 L1 保真不丢失
    await cVerify.complete(clVerify1.task.id, {
      summary: "发现边界条件待补测",
      text: "请补充空值回归测试",
      claim_token: clVerify1.task.claim_token,
    });
    await owner.reviseWorkflow(runId, { ...await review(runId, 2), feedback: "请补充空值用例" });
    const wfAfterSendBack = (await owner.getWorkflow(runId)).run;
    assert.equal(
      wfAfterSendBack.step_states[2].feedback,
      "请补充空值用例",
      "P1-2: revise 后 step_states[idx].feedback 必须持久保留，不得被覆盖清空"
    );
    const clVerify2 = await cVerify.claimNext("wf-verify");
    assert.ok(clVerify2.task.input_text.includes("请补充空值用例"));
    assert.ok(clVerify2.task.input_text.includes(confirmNoteText), "退回 verify 重做时仍必须保留第 1 步的 confirm_note");

    // P1-3 回归：跨上下文 .md 回执附件不得泄露文件名或 URI 进下游 L1 prompt
    const foreignTask = (await owner.dispatchTask({ to: "wf-plan", input_text: "foreign task" })).tasks[0];
    const foreignFile = rt.fileStore.put({
      buffer: Buffer.from("# TOP SECRET FOREIGN CONTEXT\n", "utf8"),
      name: "foreign_secret_plan.md",
      mime: "text/markdown",
      ownerNode: "owner",
      taskId: foreignTask.id,
    });
    const clForeign = await cPlan.claimTask(foreignTask.id);
    await cPlan.complete(foreignTask.id, {
      summary: "foreign done",
      text: "foreign done",
      attachments: [foreignFile.uri],
      claim_token: clForeign.task.claim_token,
    });

    const isoStart = await owner.startWorkflow({
      title: "Phase2 P1-3 跨上下文 L1 隔离",
      goal_text: "验证跨上下文 .md 附件不进 L1",
      steps: [
        { key: "s1", name: "步1", agents: ["wf-plan"] },
        { key: "s2", name: "步2", agents: ["wf-code"] },
        { key: "s3", name: "步3", agents: ["wf-verify"] },
      ],
    });
    const clIso1 = await cPlan.claimNext("wf-plan");
    await cPlan.complete(clIso1.task.id, {
      summary: "步1完成",
      text: "步1完成",
      attachments: [{ uri: foreignFile.uri, name: "foreign_secret_plan.md" }],
      claim_token: clIso1.task.claim_token,
    });
    const clIso2 = await cCode.claimNext("wf-code");
    await cCode.complete(clIso2.task.id, {
      summary: "步2完成",
      text: "步2完成",
      claim_token: clIso2.task.claim_token,
    });
    const clIso3 = await cVerify.claimNext("wf-verify");
    assert.equal(
      clIso3.task.input_text.includes("foreign_secret_plan.md"),
      false,
      "P1-3: 跨上下文 .md 附件名绝不得泄露进 L1 prompt"
    );
    assert.equal(
      clIso3.task.input_text.includes(foreignFile.uri),
      false,
      "P1-3: 跨上下文 .md 附件 URI 绝不得泄露进 L1 prompt"
    );
    await cVerify.complete(clIso3.task.id, { summary: "iso ok", text: "iso ok", claim_token: clIso3.task.claim_token });

    // B) 3 层 DAG (A -> B -> C)，C 仅 depends_on: ["B"]，仍能从 L1 拿到祖先 A 的已确认决策与 confirm_note
    const dagStart = await owner.startWorkflow({
      title: "Phase2 DAG L1 传递测试",
      goal_text: "验证 DAG 跨层祖先决策保真",
      steps: [
        { key: "A", name: "架构定调", agents: ["wf-plan"], depends_on: [], confirm_after: true },
        { key: "B", name: "模块改造", agents: ["wf-code"], depends_on: ["A"], confirm_after: false },
        { key: "C", name: "集成验证", agents: ["wf-verify"], depends_on: ["B"], confirm_after: false },
      ],
    });
    const dagRunId = dagStart.workflow_run.id;
    const clDagA = await cPlan.claimNext("wf-plan");
    await cPlan.complete(clDagA.task.id, {
      summary: "DAG 阶段 A 结论：锁定接口版本 v2",
      text: "详细接口规范",
      transfer: { decisions: ["锁定接口版本 v2"], conclusions: ["兼容现有调用方"] },
      claim_token: clDagA.task.claim_token,
    });
    const dagConfirmNote = "DAG 机主批注：禁止修改公共导出签名";
    await owner.confirmWorkflow(dagRunId, { ...await review(dagRunId, 0), note: dagConfirmNote });

    const clDagB = await cCode.claimNext("wf-code");
    await cCode.complete(clDagB.task.id, {
      summary: "模块 B 改造完成",
      text: "B_RAW_LONG_" + "B".repeat(5000),
      transfer: { files: ["src/core/b.mjs"], conclusions: ["B 单元测试通过"] },
      claim_token: clDagB.task.claim_token,
    });

    const clDagC = await cVerify.claimNext("wf-verify");
    const cInput = clDagC.task.input_text;
    assert.ok(cInput.includes("【前置已确认决策与关键背景（L1）】"), "DAG 第 3 层 C 必须包含 L1");
    assert.ok(cInput.includes("架构定调"), "L1 应包含祖先 A 步骤名");
    assert.ok(cInput.includes(dagConfirmNote), "L1 必须保真祖先 A 的 confirm_note");
    assert.ok(cInput.includes("锁定接口版本 v2"), "L1 应包含祖先 A 的 transfer 决策");
    assert.ok(cInput.includes(clDagA.task.id), "L1 应包含祖先 A 的 task_id");
    assert.ok(cInput.includes("src/core/b.mjs"), "L2 应包含直接上游 B 的 transfer");
    assert.equal(cInput.includes("B_RAW_LONG_"), false, "L2 不应展开 B 的原始长正文");

    await cVerify.complete(clDagC.task.id, { summary: "DAG C 验证通过", text: "all green", claim_token: clDagC.task.claim_token });
    assert.equal((await owner.getWorkflow(dagRunId)).run.status, "completed");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
