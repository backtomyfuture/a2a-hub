// Wave 2 集成回归测试：
// - Issue #149: 派单声明 receipt_schema（REST / MCP / CLI inline & @file），提交回执强校验、字段级错误、修正重交不消耗 max_retries、协调唤醒标注失败原因与控制台徽章
// - Issue #150: 轮次交接增量传递 transfer（decisions/files/commands/conclusions），默认仅递 summary+transfer 不展开全量 text，按 task_id 回查原文，未填 transfer 回退现状

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { buildTaskPrompt } from "../src/client/task-runner.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import {
  extractStructuredReceiptFromText,
  formatReceiptTransferLines,
  normalizeReceiptTransfer,
} from "../src/core/receipt-schema.mjs";
import { evaluateReceiptQuality } from "../src/core/task-present.mjs";
import { generateToken, hashToken } from "../src/store/db.mjs";

const execFileAsync = promisify(execFile);

function makeTempDir(prefix = "ah-wave2-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function setupEnv(dir, { ownerToken = "wave2_owner_tok" } = {}) {
  return startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: ownerToken },
    withDeviceDaemon: false,
  });
}

function createFixtureAgents(rt) {
  const leaderRes = rt.store.createAgent({
    id: "leader-w2",
    kind: "cloud",
    name: "总管W2",
    role: "leader",
    platform: "openclaw",
    summary: "主协调 Leader",
    issueToken: true,
  });
  const w1Res = rt.store.createAgent({
    id: "worker-w2",
    kind: "cloud",
    name: "工人W2",
    role: "worker",
    platform: "openclaw",
    summary: "负责开发",
    issueToken: true,
  });
  const now = Date.now();
  rt.store.touchAgentSeen("leader-w2", now);
  rt.store.touchAgentSeen("worker-w2", now);
  return { leaderToken: leaderRes.token, w1Token: w1Res.token };
}

function mintOAuthToken(store, actorId) {
  const client = store.createOAuthClient({
    clientName: `Wave2-${actorId}`,
    redirectUris: ["http://127.0.0.1:9999/cb"],
  });
  const accessToken = generateToken("ah_oa_");
  const now = Date.now();
  store.createOAuthGrant({
    clientId: client.client_id,
    clientName: `Wave2-${actorId}`,
    actorId,
    accessTokenHash: hashToken(accessToken),
    accessTokenExpiresAt: now + 3600_000,
    refreshTokenHash: hashToken(generateToken("ah_or_")),
    refreshTokenExpiresAt: now + 86400_000,
    now,
  });
  return accessToken;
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
    const dataLine = text.split(/\r?\n/).find((l) => l.startsWith("data:"));
    if (dataLine) parsed = JSON.parse(dataLine.slice(5).trim());
  }
  return { status: resp.status, json: parsed, raw: text };
}

test("Issue #149: REST 派单声明 receipt_schema（含 thinking 等属性名不被 EXEC_CONTROL_KEYS 误拦）、不合规 400 字段级报错、修正重交不消耗 max_retries 且任务详情可见", async () => {
  const dir = makeTempDir("ah-w2-schema-rest-");
  const rt = await setupEnv(dir);
  try {
    const owner = new GatewayClient(rt.url, { token: "wave2_owner_tok" });
    const { w1Token } = createFixtureAgents(rt);
    const w1 = new GatewayClient(rt.url, { token: w1Token });

    const schema = {
      type: "object",
      required: ["task_id", "model", "thinking", "score"],
      additionalProperties: false,
      properties: {
        task_id: { type: "string", minLength: 3 },
        model: { type: "string" },
        thinking: { type: "string", enum: ["low", "medium", "high"] },
        score: { type: "integer", minimum: 0, maximum: 100 },
      },
    };

    const res = await owner.dispatchTask({
      to: "worker-w2",
      title: "带 schema 的结构化任务",
      input_text: "请按契约上报",
      receipt_schema: schema,
      max_retries: 0,
    });
    const t = res.tasks[0];
    assert.deepEqual(t.params.receipt_schema, schema);

    // 本地提示词构建透传 receipt_schema
    const promptText = buildTaskPrompt(t);
    assert.ok(promptText.includes("回执结构要求 (receipt_schema)"));
    assert.ok(promptText.includes('"thinking"'));

    // 认领后提交不合规 data -> 400 receipt_schema_violation + 字段级错误，任务仍保持 working 且 retry_count=0
    const claimed = await w1.claimTask(t.id);
    await assert.rejects(
      () => w1.complete(t.id, {
        summary: "bad receipt",
        text: "bad",
        data: { task_id: "x", thinking: "ultra", extra_key: 1 },
        claim_token: claimed.task.claim_token,
      }),
      (e) =>
        e.status === 400 &&
        e.code === "receipt_schema_violation" &&
        e.message.includes("$.model 缺失") &&
        e.message.includes("$.score 缺失") &&
        e.message.includes("$.thinking") &&
        e.message.includes("$.extra_key")
    );

    const midDetail = (await owner.getTask(t.id)).task;
    assert.equal(midDetail.state, "working", "schema 校验失败后任务应保持 working，允许 worker 修正重交");
    assert.equal(midDetail.retry_count, 0, "修正重交不应消耗 max_retries");
    assert.equal(midDetail.receipt_schema_validation?.status, "failed");
    assert.ok(midDetail.receipt_schema_validation.errors.length >= 3);

    // 修正 data 后用同一 claim_token 正常提交 -> completed + verified + schema_validation.status === "passed"
    const completed = await w1.complete(t.id, {
      summary: "ok receipt",
      text: "done",
      data: { task_id: t.id, model: "gpt-5", thinking: "high", score: 95 },
      claim_token: claimed.task.claim_token,
    });
    assert.equal(completed.task.state, "completed");
    assert.equal(completed.task.receipt_quality, "verified");
    assert.equal(completed.task.receipt_schema_validation?.status, "passed");

    const finalDetail = (await owner.getTask(t.id)).task;
    assert.equal(finalDetail.receipt_schema_validation?.status, "passed");
    assert.equal(finalDetail.progress?.receipt_schema_validation, undefined, "通过后应清理旧失败记录");

    // 不带 schema 的普通任务行为与现状一致（不附带 receipt_schema_validation）
    const plain = (await owner.dispatchTask({ to: "worker-w2", input_text: "plain" })).tasks[0];
    const plainDetail = (await owner.getTask(plain.id)).task;
    assert.equal(plainDetail.receipt_schema_validation, undefined);
  } finally {
    await rt.stop();
  }
});

test("Issue #149: CLI (--receipt-schema inline & @file) 与 MCP (a2a_dispatch_task + a2a_submit_receipt) 三面一致校验", async () => {
  const dir = makeTempDir("ah-w2-schema-cli-mcp-");
  const rt = await setupEnv(dir);
  try {
    const { leaderToken, w1Token } = createFixtureAgents(rt);
    const oauthLeader = mintOAuthToken(rt.store, "leader-w2");
    const oauthWorker = mintOAuthToken(rt.store, "worker-w2");
    const ahBin = path.resolve("bin/ah.mjs");

    // 1. CLI --receipt-schema @file
    const schemaFile = path.join(dir, "receipt.schema.json");
    fs.writeFileSync(
      schemaFile,
      JSON.stringify({
        type: "object",
        required: ["verdict"],
        properties: { verdict: { type: "string", enum: ["pass", "fail"] } },
      }),
      "utf8"
    );
    const cliOut = await execFileAsync(process.execPath, [
      ahBin,
      "task", "create",
      "--hub", rt.url,
      "--token", "wave2_owner_tok",
      "--to", "worker-w2",
      "--text", "CLI schema file task",
      "--receipt-schema", `@${schemaFile}`,
    ]);
    const cliTask = JSON.parse(cliOut.stdout).tasks[0];
    assert.deepEqual(cliTask.params.receipt_schema.required, ["verdict"]);

    // 2. CLI ah inbox done --data 校验拒绝后修正通过
    const w1 = new GatewayClient(rt.url, { token: w1Token });
    const cCli = await w1.claimTask(cliTask.id);
    await assert.rejects(
      () => execFileAsync(process.execPath, [
        ahBin,
        "inbox", "done", cliTask.id,
        "--hub", rt.url,
        "--token", w1Token,
        "--claim-token", cCli.task.claim_token,
        "--summary", "cli bad",
        "--data", '{"verdict":"maybe"}',
      ]),
      (err) => String(err.stderr || err.message).includes("$.verdict")
    );
    const cliDoneOk = await execFileAsync(process.execPath, [
      ahBin,
      "inbox", "done", cliTask.id,
      "--hub", rt.url,
      "--token", w1Token,
      "--claim-token", cCli.task.claim_token,
      "--summary", "cli ok",
      "--data", '{"verdict":"pass"}',
    ]);
    const cliDoneParsed = JSON.parse(cliDoneOk.stdout);
    assert.equal(cliDoneParsed.state, "completed");
    assert.equal(cliDoneParsed.receipt_schema_validation?.status, "passed");

    // 3. MCP a2a_dispatch_task 带 receipt_schema + a2a_submit_receipt 带 data 校验
    const mcpDispatch = await callMcp(rt.url, oauthLeader, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "a2a_dispatch_task",
        arguments: {
          to: "worker-w2",
          input_text: "MCP schema task",
          receipt_schema: {
            type: "object",
            required: ["count"],
            properties: { count: { type: "integer", minimum: 1 } },
          },
        },
      },
    });
    assert.equal(mcpDispatch.json.result.isError, false);
    const mcpTaskId = mcpDispatch.json.result.structuredContent.tasks[0].id;
    const cMcp = await w1.claimTask(mcpTaskId);

    const mcpBad = await callMcp(rt.url, oauthWorker, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "a2a_submit_receipt",
        arguments: {
          task_id: mcpTaskId,
          claim_token: cMcp.task.claim_token,
          status: "completed",
          summary: "bad count",
          data: { count: 0 },
        },
      },
    });
    assert.equal(mcpBad.json.result.isError, true);
    assert.ok(JSON.stringify(mcpBad.json.result).includes("$.count"));

    const mcpOk = await callMcp(rt.url, oauthWorker, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "a2a_submit_receipt",
        arguments: {
          task_id: mcpTaskId,
          claim_token: cMcp.task.claim_token,
          status: "completed",
          summary: "good count",
          data: { count: 3 },
        },
      },
    });
    assert.equal(mcpOk.json.result.isError, false);
    assert.equal(mcpOk.json.result.structuredContent.task.receipt_schema_validation?.status, "passed");
    void leaderToken;
  } finally {
    await rt.stop();
  }
});

test("Issue #149 + #150: Coordinator 子任务 schema 失败标注唤醒材料 + transfer 增量交接不展开全量 text 且可回查原文", async () => {
  const dir = makeTempDir("ah-w2-coord-");
  const rt = await setupEnv(dir);
  try {
    const owner = new GatewayClient(rt.url, { token: "wave2_owner_tok" });
    const { leaderToken, w1Token } = createFixtureAgents(rt);
    const leader = new GatewayClient(rt.url, { token: leaderToken });
    const w1 = new GatewayClient(rt.url, { token: w1Token });

    const init = await owner.dispatchTask({
      to: "leader-w2",
      input_text: "验证 schema 失败提示与 transfer 增量交接",
      coordinator: { enabled: true, max_rounds: 4, max_subtasks: 6, allowed_agents: ["worker-w2"] },
    });
    const r1 = init.tasks[0];
    const cr1 = await leader.claimTask(r1.id);

    // 子任务 1：带 receipt_schema，校验失败后 worker 放弃并 fail
    const sSchemaFail = (await leader.dispatchTask({
      to: "worker-w2",
      title: "结构校验失败子任务",
      input_text: "必须上报字段 report_id",
      parent_task_id: r1.id,
      receipt_schema: {
        type: "object",
        required: ["report_id"],
        properties: { report_id: { type: "string" } },
      },
    })).tasks[0];

    // 子任务 2：带 transfer 增量交接，且有很长的全量 text（不应默认展开到 Round 2 唤醒材料）
    const sTransfer = (await leader.dispatchTask({
      to: "worker-w2",
      title: "增量交接子任务",
      input_text: "重构认证中间件并产出 transfer",
      parent_task_id: r1.id,
    })).tasks[0];

    // 子任务 3：未填 transfer，应回退现状递入正文
    const sLegacy = (await leader.dispatchTask({
      to: "worker-w2",
      title: "传统全量交接子任务",
      input_text: "输出常规检查结果",
      parent_task_id: r1.id,
    })).tasks[0];

    await leader.complete(r1.id, { summary: "dispatched 3", text: "waiting", claim_token: cr1.task.claim_token });

    // 执行子任务 1：先提交不合规 data 被 400 拒收，随后 fail
    const c1 = await w1.claimTask(sSchemaFail.id);
    await assert.rejects(
      () => w1.complete(sSchemaFail.id, {
        summary: "forgot report_id",
        text: "forgot",
        data: {},
        claim_token: c1.task.claim_token,
      }),
      (e) => e.status === 400 && e.code === "receipt_schema_violation"
    );
    await w1.fail(sSchemaFail.id, {
      error: "worker_gave_up_after_schema_error",
      retryable: false,
      claim_token: c1.task.claim_token,
    });

    // 执行子任务 2：提交 summary + transfer + 全量超长 text
    const fullSecretBody = "VERBOSE_FULL_LOG_SHOULD_NOT_APPEAR_IN_WAKEUP_" + "Z".repeat(2500);
    const c2 = await w1.claimTask(sTransfer.id);
    await w1.complete(sTransfer.id, {
      summary: "认证中间件重构完成，测试全绿",
      text: fullSecretBody,
      transfer: {
        decisions: ["采用 JWT + 短期刷新令牌双轨方案"],
        files: ["src/auth/middleware.mjs", "tests/auth.test.mjs"],
        commands: ["npm test -- tests/auth.test.mjs"],
        conclusions: ["鉴权延迟下降 35%，兼容旧客户端"],
      },
      claim_token: c2.task.claim_token,
    });

    // 执行子任务 3：不带 transfer，正常提交 text
    const c3 = await w1.claimTask(sLegacy.id);
    await w1.complete(sLegacy.id, {
      summary: "传统摘要",
      text: "LEGACY_FULL_TEXT_MARKER_SHOULD_APPEAR",
      claim_token: c3.task.claim_token,
    });

    // 校验 Round 2 唤醒材料
    const th = (await owner.get(`/api/v1/threads/${init.context_id}`)).thread;
    assert.equal(th.coordinator.rounds.length, 2);
    const r2 = th.tasks.find((t) => t.id === th.coordinator.rounds[1].task_id);

    // 1. 子任务 1 明确标注 schema 校验失败及字段级原因
    assert.ok(r2.input_text.includes("schema校验失败"), "唤醒材料标题应标注 schema 校验失败");
    assert.ok(r2.input_text.includes("回执结构校验失败 (receipt_schema)"), "唤醒材料应明确标注校验失败");
    assert.ok(r2.input_text.includes("$.report_id 缺失"), "唤醒材料应带出具体字段级失败原因");

    // 2. 子任务 2 仅出现 summary + transfer（含来源标识），绝不含全量 text
    assert.ok(r2.input_text.includes("认证中间件重构完成，测试全绿"));
    assert.ok(r2.input_text.includes("采用 JWT + 短期刷新令牌双轨方案"));
    assert.ok(r2.input_text.includes("src/auth/middleware.mjs"));
    assert.ok(r2.input_text.includes("npm test -- tests/auth.test.mjs"));
    assert.ok(r2.input_text.includes("鉴权延迟下降 35%，兼容旧客户端"));
    assert.ok(r2.input_text.includes(`worker-w2 / ${sTransfer.id}`), "transfer 块应标注来源 agent / task_id");
    assert.equal(
      r2.input_text.includes("VERBOSE_FULL_LOG_SHOULD_NOT_APPEAR_IN_WAKEUP_"),
      false,
      "带 transfer 的子任务绝不应把全量 text 默认展开进唤醒材料"
    );

    // 3. 负责人仍可按 task_id 回查子任务 2 的完整原文
    const inspected = (await leader.getTask(sTransfer.id)).task;
    assert.equal(inspected.receipt.text, fullSecretBody);

    // 4. 子任务 3 未填 transfer，回退现状保留正文
    assert.ok(r2.input_text.includes("LEGACY_FULL_TEXT_MARKER_SHOULD_APPEAR"));
  } finally {
    await rt.stop();
  }
});

test("Review 回归: receipt_schema 严格校验(关键字/深度/数组根)、MCP 空 transfer 拦截与 DeviceDaemon CLI 结构化提取/失败保活", async () => {
  const dir = makeTempDir("ah-w2-review-reg-");
  const rt = await setupEnv(dir);
  try {
    const owner = new GatewayClient(rt.url, { token: "wave2_owner_tok" });
    const { w1Token } = createFixtureAgents(rt);
    const w1 = new GatewayClient(rt.url, { token: w1Token });
    const oauthW1 = mintOAuthToken(rt.store, "worker-w2");

    // 1. 未知关键字、非法 required/enum 类型与超深嵌套必须被派单拒收
    await assert.rejects(
      () => owner.dispatchTask({ to: "worker-w2", input_text: "bad kw", receipt_schema: { type: "object", unknown_kw: 123 } }),
      (e) => e.status === 400 && e.code === "invalid_receipt_schema"
    );
    await assert.rejects(
      () => owner.dispatchTask({ to: "worker-w2", input_text: "bad req", receipt_schema: { type: "object", required: "verdict" } }),
      (e) => e.status === 400 && e.code === "invalid_receipt_schema"
    );
    let deep = { type: "string" };
    for (let i = 0; i < 12; i++) deep = { type: "object", properties: { nested: deep } };
    await assert.rejects(
      () => owner.dispatchTask({ to: "worker-w2", input_text: "too deep", receipt_schema: deep }),
      (e) => e.status === 400 && e.code === "invalid_receipt_schema"
    );

    // 2. 根类型为 array 的 receipt_schema 校验通过并原样保存数组 data
    const arrTask = (await owner.dispatchTask({
      to: "worker-w2",
      input_text: "list items",
      receipt_schema: { type: "array", minItems: 1, items: { type: "string" } },
    })).tasks[0];
    const cArr = await w1.claimTask(arrTask.id);
    const doneArr = await w1.complete(arrTask.id, {
      summary: "数组结果",
      data: ["alpha", "beta"],
      claimToken: cArr.task.claim_token,
    });
    assert.equal(doneArr.task.state, "completed");
    assert.deepEqual(doneArr.task.receipt.data, ["alpha", "beta"]);

    // 2b. 标量根 schema 落库保持原值（不退化为 {}）
    const scalarTask = (await owner.dispatchTask({
      to: "worker-w2",
      input_text: "return scalar",
      receipt_schema: { type: "string", minLength: 2 },
    })).tasks[0];
    const cScalar = await w1.claimTask(scalarTask.id);
    const doneScalar = await w1.complete(scalarTask.id, {
      summary: "标量结果",
      data: "hello",
      claimToken: cScalar.task.claim_token,
    });
    assert.equal(doneScalar.task.state, "completed");
    assert.equal(doneScalar.task.receipt.data, "hello");

    // 2c. MCP a2a_submit_receipt 支持提交数组 data
    const mcpArrTask = (await owner.dispatchTask({
      to: "worker-w2",
      input_text: "mcp array",
      receipt_schema: { type: "array", items: { type: "string" } },
    })).tasks[0];
    const cMcpArr = await w1.claimTask(mcpArrTask.id);
    const mcpArrRes = await callMcp(rt.url, oauthW1, {
      jsonrpc: "2.0",
      id: 98,
      method: "tools/call",
      params: {
        name: "a2a_submit_receipt",
        arguments: {
          task_id: mcpArrTask.id,
          status: "completed",
          claim_token: cMcpArr.task.claim_token,
          summary: "MCP 数组",
          data: ["x", "y"],
        },
      },
    });
    assert.equal(mcpArrRes.json.result.isError, false);
    assert.deepEqual((await owner.getTask(mcpArrTask.id)).task.receipt.data, ["x", "y"]);

    // 2d. 提取器边界与 O(n) 性能回归（尾随 [1]、{see above} 与 100KB 病态输入）
    const objSchema = { type: "object", required: ["verdict"], properties: { verdict: { type: "string" } } };
    const exTrailRef = extractStructuredReceiptFromText('{"verdict":"pass"}\n\n详见 [1]', objSchema);
    assert.equal(exTrailRef.found, true);
    assert.deepEqual(exTrailRef.data, { verdict: "pass" });
    const exTrailBad = extractStructuredReceiptFromText('{"verdict":"pass"}\n{see above}', objSchema);
    assert.equal(exTrailBad.found, true);
    assert.deepEqual(exTrailBad.data, { verdict: "pass" });
    const t0 = Date.now();
    const exPathological = extractStructuredReceiptFromText("[".repeat(100_000), objSchema);
    assert.equal(exPathological.found, false);
    assert.ok(Date.now() - t0 < 500, "100KB 病态括号输入应在 500ms 内完成");

    // 3. MCP a2a_submit_receipt 空 transfer: {} 不得绕过 missing_summary
    const emptyCheckTask = (await owner.dispatchTask({ to: "worker-w2", input_text: "check empty" })).tasks[0];
    const cEmpty = await w1.claimTask(emptyCheckTask.id);
    const mcpEmpty = await callMcp(rt.url, oauthW1, {
      jsonrpc: "2.0",
      id: 99,
      method: "tools/call",
      params: {
        name: "a2a_submit_receipt",
        arguments: {
          task_id: emptyCheckTask.id,
          status: "completed",
          claim_token: cEmpty.task.claim_token,
          transfer: {},
        },
      },
    });
    assert.equal(mcpEmpty.json.result.isError, true);
    assert.equal(mcpEmpty.json.result.structuredContent.error, "missing_summary");

    // 4. P0-2 核心回归：DeviceDaemon 执行带 receipt_schema(additionalProperties:false) 的任务
    const devReg = rt.store.upsertDevice({
      id: "mac-schema",
      name: "MacSchema",
      platform: "darwin",
      issueToken: true,
    });
    fs.writeFileSync(
      path.join(dir, "workers.json"),
      JSON.stringify([
        {
          key: "cli_schema",
          name: "Schema CLI",
          enabled: true,
          command: "fake-cli run --prompt-file {prompt_file}",
          platform: "custom",
          output_mode: "text",
          timeout_sec: 60,
        },
      ]),
      "utf8"
    );
    const devClient = new GatewayClient(rt.url, { token: devReg.token });
    let nextCliOutput = "";
    const daemon = new DeviceDaemon({
      configDir: dir,
      deviceId: "mac-schema",
      hubUrl: rt.url,
      token: devReg.token,
      client: devClient,
      runner: async () => ({
        code: 0,
        signal: null,
        stdout: nextCliOutput,
        stderr: "",
        timedOut: false,
      }),
      validateWorker: null,
      heartbeatIntervalMs: 5000,
      modelProbeIntervalMs: 0,
      logger: { info() {}, warn() {}, error() {} },
    });
    await daemon.syncNow();
    const agentId = "mac-schema--cli_schema";

    // 4a. CLI 输出合法 JSON -> 自动提取进 receipt.data（不掺入 worker_key）并正常 completed
    nextCliOutput = '执行结果如下：\n```json\n{"verdict":"pass","score":98}\n```';
    const tPass = (await owner.dispatchTask({
      to: agentId,
      title: "CLI schema pass",
      input_text: "输出结构化 JSON",
      receipt_schema: {
        type: "object",
        required: ["verdict", "score"],
        properties: { verdict: { type: "string" }, score: { type: "number" } },
        additionalProperties: false,
      },
    })).tasks[0];
    const cPass = await devClient.claimTask(tPass.id);
    await daemon.executeTask(cPass.task);
    const tPassFinal = (await owner.getTask(tPass.id)).task;
    assert.equal(tPassFinal.state, "completed", "CLI 输出合法 JSON 时 DeviceDaemon 应成功完成");
    assert.deepEqual(tPassFinal.receipt.data, { verdict: "pass", score: 98 });

    // 4b. Issue #157 回归：CLI 输出不合规文本且无 resume 能力 -> DeviceDaemon 立刻调用 fail(retryable: false) 落终态，0 僵尸且 retry_count=0
    nextCliOutput = "纯文本没有 JSON";
    const tBad = (await owner.dispatchTask({
      to: agentId,
      title: "CLI schema violation",
      input_text: "输出结构化 JSON",
      max_retries: 2,
      receipt_schema: {
        type: "object",
        required: ["verdict"],
        properties: { verdict: { type: "string" } },
      },
    })).tasks[0];
    const cBad = await devClient.claimTask(tBad.id);
    await daemon.executeTask(cBad.task);
    const tBadAfter = (await owner.getTask(tBad.id)).task;
    assert.equal(tBadAfter.state, "failed", "Issue #157: DeviceDaemon 遇无法修复的 schema 违例应直接落 failed 终态");
    assert.equal(tBadAfter.retry_count, 0, "receipt_schema 校验失败不可消耗 retry_count");
    assert.match(tBadAfter.error_message || "", /receipt_schema_violation/);

    // 4c. Issue #157 回归：交互式 HTTP Worker 提交 400 后若失联超过租约，reclaimStale 以 retryable=false 直接转 failed（不重跑、retry_count=0）
    const tHttpStale = (await owner.dispatchTask({
      to: "worker-w2",
      title: "HTTP schema stale",
      input_text: "输出结构化 JSON",
      max_retries: 2,
      receipt_schema: {
        type: "object",
        required: ["verdict"],
        properties: { verdict: { type: "string" } },
      },
    })).tasks[0];
    const cHttpStale = await w1.claimTask(tHttpStale.id, { leaseSec: 5 });
    await assert.rejects(
      () => w1.complete(tHttpStale.id, {
        summary: "bad",
        text: "bad",
        data: {},
        claim_token: cHttpStale.task.claim_token,
      }),
      (e) => e.status === 400 && e.code === "receipt_schema_violation"
    );
    assert.equal((await owner.getTask(tHttpStale.id)).task.state, "working", "活跃租约内保持 working 允许修正重交");
    const reclaimed = rt.taskService.reclaimStale(Date.now() + 600_000);
    assert.equal(reclaimed.some((t) => t.id === tHttpStale.id), true, "租约过期后应由 reclaimStale 收口");
    const tHttpStaleAfter = (await owner.getTask(tHttpStale.id)).task;
    assert.equal(tHttpStaleAfter.state, "failed");
    assert.equal(tHttpStaleAfter.retry_count, 0, "严禁重跑业务或增加 retry_count");
    assert.match(tHttpStaleAfter.error_message || "", /receipt_schema_violation_lease_expired/);
  } finally {
    await rt.stop();
  }
});

test("Issue #235: transfer 截断标注（truncated 元信息、二次归一化幂等、空包隔离与工作流/负责人渲染提示）", async () => {
  // 1) 未超限输入：绝不附带 truncated 键，与现状 100% 一致
  const clean = normalizeReceiptTransfer({
    decisions: ["d1", "d2"],
    files: ["a.mjs"],
  });
  assert.deepEqual(clean, { decisions: ["d1", "d2"], files: ["a.mjs"] });
  assert.equal("truncated" in clean, false);
  const cleanLines = formatReceiptTransferLines(clean, { agentId: "w1", taskId: "tsk_1" });
  assert.equal(cleanLines.some((l) => l.includes("交接包已截断")), false);

  // 2) 超 30 条与超 400 字：附加紧凑 truncated 元信息，忽略空白项不误计数
  const decisions = Array.from({ length: 35 }, (_, i) => `decision-${i + 1}`);
  decisions.push("   ", "");
  const longConclusion = "结论正文".repeat(120); // 480 chars > 400
  const norm1 = normalizeReceiptTransfer({
    decisions,
    conclusions: [longConclusion, "短结论"],
  });
  assert.equal(norm1.decisions.length, 30);
  assert.equal(norm1.conclusions[0].length, 400);
  assert.deepEqual(norm1.truncated, {
    dropped_items: 5,
    clipped_items: 1,
    fields: ["decisions", "conclusions"],
  });

  // 3) 二次归一化幂等：落库后再经读/渲染路径 normalizeReceiptTransfer，truncated 原样透传不丢失、不翻倍
  const norm2 = normalizeReceiptTransfer(norm1, { strict: false });
  assert.deepEqual(norm2, norm1);

  // 对抗回归 P2-07 / P2-08 / P2-09：截断落在空白字符处严格幂等、UTF-16 代理对 emoji 不破损、拒绝非安全整数 1e25
  const spaceBoundary = normalizeReceiptTransfer({ decisions: ["中".repeat(399) + " end"] });
  assert.equal(spaceBoundary.decisions[0].length, 399);
  assert.deepEqual(normalizeReceiptTransfer(spaceBoundary), spaceBoundary, "截断落在空白处二次归一化必须严格相等");
  const emojiBoundary = normalizeReceiptTransfer({ decisions: ["中".repeat(399) + "😀"] });
  assert.equal(emojiBoundary.decisions[0].isWellFormed(), true, "UTF-16 截断不得产生孤立代理项");
  assert.equal(emojiBoundary.truncated.clipped_items, 1);
  const unsafeInt = normalizeReceiptTransfer({
    files: ["a.mjs"],
    truncated: { dropped_items: 1e25, clipped_items: 0, fields: ["files"] },
  });
  assert.equal("truncated" in unsafeInt, false, "非安全整数 1e25 不得被接受为合法 truncated 计数");

  // 若二次归一化时又追加新的超长条目，正确累加计数与字段集合
  const norm3 = normalizeReceiptTransfer(
    { ...norm1, commands: ["c".repeat(420)] },
    { strict: false },
  );
  assert.deepEqual(norm3.truncated, {
    dropped_items: 5,
    clipped_items: 2,
    fields: ["decisions", "commands", "conclusions"],
  });

  // 4) 空交接包隔离：即使携带伪造 truncated 键，业务数组为空仍返回 null 且 evaluateReceiptQuality 判 empty
  assert.equal(
    normalizeReceiptTransfer({
      decisions: [],
      truncated: { dropped_items: 3, clipped_items: 1, fields: ["decisions"] },
    }),
    null,
  );
  assert.equal(
    evaluateReceiptQuality({
      state: "completed",
      receipt: {
        transfer: { truncated: { dropped_items: 3, clipped_items: 0, fields: ["decisions"] } },
      },
    }),
    "empty",
  );

  // 5) 单点渲染提示：formatReceiptTransferLines 输出一行非技术人话提示
  const lines = formatReceiptTransferLines(norm1, { agentId: "w1", taskId: "tsk_trunc" });
  const noticeLine = lines.at(-1);
  assert.ok(noticeLine.includes("⚠️ 交接包已截断"), noticeLine);
  assert.ok(noticeLine.includes("省略 5 条"), noticeLine);
  assert.ok(noticeLine.includes("截短 1 条"), noticeLine);
  assert.ok(noticeLine.includes("决策、结论"), noticeLine);

  // 6) 端到端集成：Coordinator 唤醒材料与 Workflow 交接体均可见截断提示（验证写入落库 -> 读回二次归一化不丢失）
  const dir = makeTempDir("ah-i235-e2e-");
  const rt = await setupEnv(dir);
  try {
    const owner = new GatewayClient(rt.url, { token: "wave2_owner_tok" });
    const { leaderToken, w1Token } = createFixtureAgents(rt);
    const leader = new GatewayClient(rt.url, { token: leaderToken });
    const w1 = new GatewayClient(rt.url, { token: w1Token });

    const init = await owner.dispatchTask({
      to: "leader-w2",
      input_text: "验证超限 transfer 截断提示透传到下游",
      coordinator: { enabled: true, max_rounds: 3, max_subtasks: 4, allowed_agents: ["worker-w2"] },
    });
    const r1 = init.tasks[0];
    const cr1 = await leader.claimTask(r1.id);
    const sub = (await leader.dispatchTask({
      to: "worker-w2",
      title: "超限 transfer 子任务",
      input_text: "返回 33 条决策",
      parent_task_id: r1.id,
    })).tasks[0];
    await leader.complete(r1.id, { summary: "R1", text: "go", claim_token: cr1.task.claim_token });

    const cSub = await w1.claimTask(sub.id);
    const doneSub = await w1.complete(sub.id, {
      summary: "已完成",
      text: "完整正文",
      transfer: {
        decisions: Array.from({ length: 33 }, (_, i) => `D${i + 1}`),
      },
      claim_token: cSub.task.claim_token,
    });
    assert.deepEqual(doneSub.task.receipt.transfer.truncated, {
      dropped_items: 3,
      clipped_items: 0,
      fields: ["decisions"],
    });

    const th = (await owner.get(`/api/v1/threads/${init.context_id}`)).thread;
    const r2 = th.tasks.find((t) => t.id === th.coordinator.rounds[1].task_id);
    assert.ok(r2.input_text.includes("⚠️ 交接包已截断（省略 3 条，涉及：决策）"), r2.input_text);

    // Workflow 交接体直接验证（标准交接 + L1 祖先步骤摘要）
    const wfBody = rt.workflowService._formatTaskHandoffBody(doneSub.task);
    assert.ok(wfBody.includes("⚠️ 交接包已截断（省略 3 条，涉及：决策）"), wfBody);
    const l1Text = rt.workflowService._buildL1AncestorSection(
      {
        id: "wfr_test",
        context_id: init.context_id,
        steps: [
          { key: "s1", name: "前置调研", to: ["worker-w2"] },
          { key: "s2", name: "实现", to: ["worker-w2"], depends_on: ["s1"] },
          { key: "s3", name: "验收", to: ["worker-w2"], depends_on: ["s2"] },
        ],
        step_states: [
          { status: "completed", task_ids: [doneSub.task.id] },
          { status: "completed", task_ids: [] },
          { status: "running", task_ids: [] },
        ],
      },
      2,
    );
    assert.ok(l1Text.includes("⚠️ 交接包已截断（省略 3 条，涉及：决策）"), l1Text);

    // 对抗回归 P2-10：Coordinator 超长 transfer（31 条 × 401 字）触发紧凑预览与附件分流时，内联预览仍保留截断提示
    const longInit = await owner.dispatchTask({
      to: "leader-w2",
      input_text: "验证超长 transfer 紧凑预览不丢截断提示",
      coordinator: { enabled: true, max_rounds: 3, max_subtasks: 4, allowed_agents: ["worker-w2"] },
    });
    const lr1 = longInit.tasks[0];
    const clr1 = await leader.claimTask(lr1.id);
    const longSub = (await leader.dispatchTask({
      to: "worker-w2",
      title: "超长交接子任务",
      input_text: "返回 31 条超长决策",
      parent_task_id: lr1.id,
    })).tasks[0];
    await leader.complete(lr1.id, { summary: "LR1", text: "go", claim_token: clr1.task.claim_token });
    const cLong = await w1.claimTask(longSub.id);
    await w1.complete(longSub.id, {
      summary: "长交接完成",
      text: "完整正文",
      transfer: {
        decisions: Array.from({ length: 31 }, (_, i) => `条目${i + 1}-${"长".repeat(401)}`),
      },
      claim_token: cLong.task.claim_token,
    });
    const longTh = (await owner.get(`/api/v1/threads/${longInit.context_id}`)).thread;
    const lr2 = longTh.tasks.find((t) => t.id === longTh.coordinator.rounds[1].task_id);
    assert.ok(
      lr2.input_text.includes("⚠️ 交接包已截断（省略 1 条、截短 30 条，涉及：决策）"),
      `超长 transfer 紧凑内联预览必须保留截断提示，实得: ${lr2.input_text}`,
    );
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
