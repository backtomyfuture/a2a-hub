import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { presentMcpToolResult } from "../src/core/mcp/output-guard.mjs";
import { getMcpToolsForRole } from "../src/core/mcp/tools.mjs";
import { hashToken } from "../src/store/db.mjs";

function issueTestOAuthToken(store, { actorId, clientName = "P2 MCP Client" } = {}) {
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

function callMcpRaw(baseUrl, token, body, { accept = "application/json" } = {}) {
  return fetch(`${baseUrl}/api/v1/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: accept,
    },
    body: JSON.stringify(body),
  });
}

function callTool(client, id, name, arguments_) {
  return client.post("/api/v1/mcp", {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: arguments_ },
  });
}

function content(res) {
  return res?.result?.structuredContent || {};
}

async function readSseFrames(resp, timeoutMs = 6000) {
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const frames = [];
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const remain = deadline - Date.now();
    if (remain <= 0) throw new Error(`SSE 读取超时，已收到 ${frames.length} 帧`);
    const chunk = await Promise.race([
      reader.read(),
      new Promise((_, rej) => setTimeout(() => rej(new Error("SSE read timeout")), remain)),
    ]);
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    let sepIdx;
    while ((sepIdx = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, sepIdx);
      buffer = buffer.slice(sepIdx + 2);
      if (!block.trim() || block.startsWith(":")) continue;
      let event = "message";
      let data = "";
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data += line.slice(5).trim();
      }
      frames.push({ event, data: data ? JSON.parse(data) : null });
    }
  }
  return frames;
}

test("P2 MCP 瘦身、紧凑 JSON、输入校验（先拦截不副作用）与 output-guard committed_hint", async () => {
  const leaderToolsPayload = JSON.stringify({ tools: getMcpToolsForRole("leader") });
  const wireBytes = Buffer.byteLength(leaderToolsPayload);
  // 20 个工具（含 a2a_schedule_checkin）紧凑 wire 体积上限校验
  assert.ok(wireBytes <= 38_500, `tools/list Leader 体积应 <= 38500 bytes，实际 ${wireBytes}`);

  // output-guard 拦截不合规写结果时附带最小安全 committed_hint
  const rejected = presentMcpToolResult(
    "a2a_dispatch_task",
    { ok: true, context_id: "ctx_hint_1", tasks: [{ id: "tsk_hint_1" }], next_seq: 42 },
    { logger: { error() {} } }
  );
  assert.equal(rejected.isError, true);
  assert.equal(rejected.structuredContent.error, "schema_mismatch");
  assert.deepEqual(rejected.structuredContent.committed_hint, {
    task_id: "tsk_hint_1",
    context_id: "ctx_hint_1",
    next_seq: 42,
  });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-p2-mcp-val-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p2_owner_tok" },
    withDeviceDaemon: false,
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "p2_owner_tok" });
    await owner.post("/api/v1/agents", { id: "leader-1", name: "Leader 1", role: "leader" });
    const wRes = await owner.post("/api/v1/agents", { id: "worker-1", name: "Worker 1", role: "worker", platform: "generic-http" });
    const worker = new GatewayClient(rt.url, { token: wRes.token });
    const leaderTok = issueTestOAuthToken(rt.store, { actorId: "leader-1" });
    const leader = new GatewayClient(rt.url, { token: leaderTok });

    // 验证 wire 层为紧凑 JSON（无 pretty-print \n  缩进）
    const rawResp = await callMcpRaw(rt.url, leaderTok, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "a2a_list_agents", arguments: {} },
    });
    assert.equal(rawResp.status, 200);
    assert.match(rawResp.headers.get("content-type") || "", /application\/json/);
    const rawJson = await rawResp.json();
    const textField = rawJson.result?.content?.[0]?.text || "";
    assert.equal(textField.includes("\n  "), false, "content[0].text 应为紧凑 JSON，不含 pretty-print 缩进");
    assert.deepEqual(JSON.parse(textField), rawJson.result.structuredContent);

    // 验证拼写错误参数在执行前即被拒绝，绝不建单也不推进水位
    const dispSeed = await callTool(leader, 2, "a2a_dispatch_task", {
      to: "worker-1",
      title: "Seed",
      input_text: "seed",
    });
    const seedId = content(dispSeed).tasks[0].id;
    await worker.claimTask(seedId);
    await worker.complete(seedId, { summary: "ok", text: "done" });

    const tasksBefore = rt.store.listTasks({ limit: 100 }).length;
    const wmBefore = rt.store.getWatermark("leader-1");

    for (const [toolName, badArgs, typoKey, expectedHint] of [
      ["a2a_dispatch_task", { to: "worker-1", waitSec: 5 }, "waitSec", "wait_sec"],
      ["a2a_inspect", { view: "context", contextId: "ctx_1" }, "contextId", "context_id"],
      ["a2a_poll_inbox", { autoClaim: true }, "autoClaim", "auto_claim"],
      ["a2a_list_agents", { onlyEnabled: true }, "onlyEnabled", "only_enabled"],
      ["a2a_reply_task", { taskId: seedId, body: "hi" }, "taskId", "task_id"],
      ["a2a_get_thread", { context_id: "ctx_1", maxCharsPerItem: 500 }, "maxCharsPerItem", "max_chars_per_item"],
      ["a2a_check_updates", { ack_seq: 9999, contextId: "ctx_1" }, "contextId", "context_id"],
    ]) {
      const bad = await callTool(leader, 10, toolName, badArgs);
      assert.equal(bad.result.isError, true, `${toolName} 错拼参数 ${typoKey} 应被拦截`);
      const errBody = content(bad);
      assert.equal(errBody.error, "invalid_arguments");
      assert.ok(errBody.message.includes(typoKey), `错误信息应指出未知键 ${typoKey}`);
      assert.ok(errBody.message.includes(expectedHint), `错误信息应提示最接近键 ${expectedHint}`);
    }

    // 缺少必填字段 / 错误类型拦截
    const missingTo = await callTool(leader, 11, "a2a_dispatch_task", { title: "No target" });
    assert.equal(content(missingTo).error, "invalid_arguments");
    const badType = await callTool(leader, 12, "a2a_poll_inbox", { wait_sec: "abc" });
    assert.equal(content(badType).error, "invalid_arguments");

    assert.equal(rt.store.listTasks({ limit: 100 }).length, tasksBefore, "校验失败不得创建任务");
    assert.equal(rt.store.getWatermark("leader-1"), wmBefore, "校验失败不得推进水位");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P2 a2a_inspect(task/context) 消息去重与紧凑投影：10KB 回执 < 2.2x 且 20 任务线程显著瘦身", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-p2-mcp-dedup-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p2_dedup_tok" },
    withDeviceDaemon: false,
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "p2_dedup_tok" });
    await owner.post("/api/v1/agents", { id: "leader-1", name: "Leader 1", role: "leader" });
    const wRes = await owner.post("/api/v1/agents", { id: "worker-1", name: "Worker 1", role: "worker", platform: "generic-http" });
    const worker = new GatewayClient(rt.url, { token: wRes.token });
    const leader = new GatewayClient(rt.url, { token: issueTestOAuthToken(rt.store, { actorId: "leader-1" }) });

    const receipt10k = "R".repeat(10_240);
    const input3k = "I".repeat(3_072);
    const d1 = await callTool(leader, 1, "a2a_dispatch_task", {
      to: "worker-1",
      title: "10KB 回执验证",
      input_text: input3k,
    });
    const t1 = content(d1).tasks[0];
    await worker.claimTask(t1.id);
    await worker.complete(t1.id, { summary: "10KB 完成", text: receipt10k });

    const inspTask = await callTool(leader, 2, "a2a_inspect", { view: "task", task_id: t1.id });
    assert.equal(inspTask.result.isError, false);
    const tv = content(inspTask);
    assert.equal(tv.receipt_text, receipt10k);
    assert.equal(tv.task.receipt.text, receipt10k);
    const recMsg = tv.task.messages.find((m) => m.kind === "receipt");
    assert.ok(recMsg);
    assert.equal(recMsg.data.deduplicated, true);
    assert.equal(recMsg.data.ref, "task.receipt");
    assert.ok(recMsg.body.length <= 240);
    const dispMsg = tv.task.messages.find((m) => m.kind === "dispatch");
    assert.ok(dispMsg);
    assert.equal(dispMsg.data.deduplicated, true);
    assert.equal(dispMsg.data.ref, "task.input_text");

    // content[0].text 去掉 input3k 自身后与 receipt10k 相比，总 wire（含 input + receipt + 空 recent_activities/activity_count 42B）也应远小于 2.25x + input
    const wireWithoutInput = Buffer.byteLength(inspTask.result.content[0].text) - input3k.length;
    assert.ok(
      wireWithoutInput < receipt10k.length * 2.25,
      `10KB 回执总膨胀应 < 2.25x (${receipt10k.length * 2.25})，实际 ${wireWithoutInput}`
    );

    // 构造 20 任务同线程验证 view="context" 去重与 thread.tasks 紧凑投影
    for (let i = 1; i < 20; i++) {
      const di = await callTool(leader, 10 + i, "a2a_dispatch_task", {
        to: "worker-1",
        context_id: t1.context_id,
        title: `任务 ${i}`,
        input_text: `IN-${i}-` + "A".repeat(1500),
      });
      const tid = content(di).tasks[0].id;
      await worker.claimTask(tid);
      await worker.complete(tid, { summary: `摘要 ${i}`, text: `OUT-${i}-` + "B".repeat(3000) });
    }

    const inspCtx = await callTool(leader, 50, "a2a_inspect", { view: "context", context_id: t1.context_id });
    assert.equal(inspCtx.result.isError, false);
    const cv = content(inspCtx);
    assert.equal(cv.tasks.length, 20);
    assert.equal(cv.thread.tasks.length, 20);
    assert.equal(cv.thread.tasks[0].messages, undefined, "thread.tasks 应为紧凑摘要投影，不重复携带 messages");
    assert.equal(cv.thread.tasks[0].receipt, undefined, "thread.tasks 应为紧凑摘要投影，不重复携带 receipt 全文");
    // 20 个任务约 99KB 原始输入+回执；未去重旧版（thread.tasks + tasks + 双份消息）约 580KB，去重后应降幅 > 65% (<180KB)
    const ctxBytes = Buffer.byteLength(inspCtx.result.content[0].text);
    assert.ok(ctxBytes < 180_000, `20 任务 context 响应应紧凑 (<180KB, 降幅>65%)，实际 ${ctxBytes}`);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P2 Streamable HTTP SSE (POST /api/v1/mcp): notifications/progress 流、>25s 等待与断连中止", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-p2-mcp-sse-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p2_sse_tok" },
    withDeviceDaemon: false,
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "p2_sse_tok" });
    await owner.post("/api/v1/agents", { id: "leader-1", name: "Leader 1", role: "leader" });
    const wRes = await owner.post("/api/v1/agents", { id: "worker-1", name: "Worker 1", role: "worker", platform: "generic-http" });
    const worker = new GatewayClient(rt.url, { token: wRes.token });
    const leaderTok = issueTestOAuthToken(rt.store, { actorId: "leader-1" });
    const workerTok = issueTestOAuthToken(rt.store, { actorId: "worker-1" });

    // 1) a2a_dispatch_task 带 wait_sec=45 + Accept: text/event-stream -> SSE 推 progress 并返回最终回执
    setTimeout(async () => {
      const pending = rt.store.listTasks({ to_agent_id: "worker-1", state: "submitted" });
      if (pending[0]) {
        await worker.claimTask(pending[0].id);
        await new Promise((r) => setTimeout(r, 80));
        await worker.complete(pending[0].id, { summary: "SSE 完成", text: "SSE 交付正文" });
      }
    }, 100);

    const sseResp = await callMcpRaw(
      rt.url,
      leaderTok,
      {
        jsonrpc: "2.0",
        id: 77,
        method: "tools/call",
        params: {
          name: "a2a_dispatch_task",
          arguments: { to: "worker-1", title: "SSE 长等待", input_text: "hello", wait_sec: 45 },
          _meta: { progressToken: "pt-dispatch-77" },
        },
      },
      { accept: "application/json, text/event-stream" }
    );
    assert.equal(sseResp.status, 200);
    assert.match(sseResp.headers.get("content-type") || "", /text\/event-stream/);
    const frames = await readSseFrames(sseResp);
    const progressFrames = frames.filter((f) => f.data?.method === "notifications/progress");
    const finalFrame = frames.find((f) => f.data?.id === 77 && f.data?.result);
    assert.ok(progressFrames.length >= 1, `应至少收到 1 条 notifications/progress，实际 ${frames.length}`);
    assert.equal(progressFrames[0].data.params.progressToken, "pt-dispatch-77");
    assert.ok(finalFrame, "应收到最终 JSON-RPC 响应帧");
    assert.equal(finalFrame.data.result.isError, false);
    assert.equal(finalFrame.data.result.structuredContent.tasks[0].state, "completed");
    assert.equal(finalFrame.data.result.structuredContent.tasks[0].receipt.text, "SSE 交付正文");

    // 2) a2a_poll_inbox 带 wait_sec=30 + Accept: text/event-stream（无 _meta.progressToken 时自动启用 SSE）
    setTimeout(async () => {
      await owner.dispatchTask({ to: "worker-1", title: "SSE 唤醒接单", input_text: "wake" });
    }, 120);
    const pollSse = await callMcpRaw(
      rt.url,
      workerTok,
      {
        jsonrpc: "2.0",
        id: 88,
        method: "tools/call",
        params: { name: "a2a_poll_inbox", arguments: { wait_sec: 30, auto_claim: true } },
      },
      { accept: "text/event-stream" }
    );
    assert.equal(pollSse.status, 200);
    assert.match(pollSse.headers.get("content-type") || "", /text\/event-stream/);
    const pollFrames = await readSseFrames(pollSse);
    const pollFinal = pollFrames.find((f) => f.data?.id === 88);
    assert.ok(pollFinal?.data?.result?.structuredContent?.claimed_task?.id);

    // 3) 非等待 RPC（tools/list）即使带 Accept: text/event-stream 也直接返回 application/json
    const fastList = await callMcpRaw(
      rt.url,
      leaderTok,
      { jsonrpc: "2.0", id: 99, method: "tools/list" },
      { accept: "application/json, text/event-stream" }
    );
    assert.equal(fastList.status, 200);
    assert.match(fastList.headers.get("content-type") || "", /application\/json/);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P2 MCP Resources (resources/list & resources/read): hub://agents, hub://files/<id>, 已下线 hub://playbooks 与 403 越权拦截", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-p2-mcp-res-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p2_res_tok" },
    withDeviceDaemon: false,
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "p2_res_tok" });
    const l1 = await owner.post("/api/v1/agents", { id: "leader-a", name: "Leader A", role: "leader", platform: "muse" });
    await owner.post("/api/v1/agents", { id: "leader-b", name: "Leader B", role: "leader", platform: "muse" });
    await owner.post("/api/v1/agents", { id: "worker-a", name: "Worker A", role: "worker" });

    const leaderATok = issueTestOAuthToken(rt.store, { actorId: "leader-a" });
    const leaderBTok = issueTestOAuthToken(rt.store, { actorId: "leader-b" });
    const workerATok = issueTestOAuthToken(rt.store, { actorId: "worker-a" });
    const leaderA = new GatewayClient(rt.url, { token: leaderATok });
    const leaderB = new GatewayClient(rt.url, { token: leaderBTok });
    const workerA = new GatewayClient(rt.url, { token: workerATok });

    // initialize 声明 resources 能力
    const init = await leaderA.post("/api/v1/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    assert.deepEqual(init.result.capabilities.resources, { subscribe: false, listChanged: false });

    // Leader 仅可列出 hub://agents（hub://playbooks 已下线）；Worker 返回空
    const lResList = await leaderA.post("/api/v1/mcp", { jsonrpc: "2.0", id: 2, method: "resources/list" });
    assert.deepEqual(
      lResList.result.resources.map((r) => r.uri),
      ["hub://agents"]
    );
    const wResList = await workerA.post("/api/v1/mcp", { jsonrpc: "2.0", id: 3, method: "resources/list" });
    assert.deepEqual(wResList.result.resources, []);

    // Leader 读取 hub://agents 成功；hub://playbooks 返回 -32002 并附迁移提示；Worker 读 hub://agents 被 403 拒绝
    const agentsRes = await leaderA.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 4,
      method: "resources/read",
      params: { uri: "hub://agents" },
    });
    const parsedAgents = JSON.parse(agentsRes.result.contents[0].text);
    assert.equal(parsedAgents.ok, true);
    assert.ok(parsedAgents.agents.some((a) => a.id === "worker-a"));

    const pbRes = await leaderA.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 5,
      method: "resources/read",
      params: { uri: "hub://playbooks" },
    });
    assert.equal(pbRes.error?.code, -32002);
    assert.equal(pbRes.error?.data?.status, 404);
    assert.equal(pbRes.error?.data?.error, "resource_not_found");
    assert.match(pbRes.error?.message || "", /a2a_start_workflow/);
    assert.match(pbRes.error?.message || "", /steps/);

    const workerPbRes = await workerA.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 51,
      method: "resources/read",
      params: { uri: "hub://playbooks" },
    });
    assert.equal(workerPbRes.error?.code, -32002);
    assert.equal(workerPbRes.error?.data?.status, 404);

    const workerDeniedAgents = await workerA.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 6,
      method: "resources/read",
      params: { uri: "hub://agents" },
    });
    assert.equal(workerDeniedAgents.error?.data?.status, 403);

    // 上传文本与二进制附件，验证权限内读取与第三方 403 拦截
    const l1Rest = new GatewayClient(rt.url, { token: l1.token });
    const txtUp = await l1Rest.post("/api/v1/files", { name: "secret.txt", content: "TOP_SECRET_A" });
    const binUp = await fetch(`${rt.url}/api/v1/files`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${l1.token}`,
        "Content-Type": "application/octet-stream",
        "X-File-Name": "raw.bin",
      },
      body: Buffer.from([0x00, 0x01, 0xff, 0xfe]),
    });
    const binFile = (await binUp.json()).file;

    const readTxt = await leaderA.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 7,
      method: "resources/read",
      params: { uri: txtUp.file.uri },
    });
    assert.equal(readTxt.result.contents[0].text, "TOP_SECRET_A");

    const readBin = await leaderA.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 8,
      method: "resources/read",
      params: { uri: binFile.uri },
    });
    assert.equal(readBin.result.contents[0].blob, Buffer.from([0x00, 0x01, 0xff, 0xfe]).toString("base64"));

    const leaderBDenied = await leaderB.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 9,
      method: "resources/read",
      params: { uri: txtUp.file.uri },
    });
    assert.equal(leaderBDenied.error?.data?.status, 403);
    assert.equal(leaderBDenied.error?.data?.error, "forbidden");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P2 Handler 闭环：idempotency_key、relay wait_sec、summarize_by wait_sec、poll_inbox(auto_claim+include_updates) 与 reply_task 干预", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-p2-mcp-handlers-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p2_hdl_tok" },
    withDeviceDaemon: false,
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "p2_hdl_tok" });
    await owner.post("/api/v1/agents", { id: "lead", name: "Lead", role: "leader", platform: "autoclaw" });
    await owner.post("/api/v1/agents", { id: "coord", name: "Coord", role: "leader", platform: "autoclaw" });
    const w1Res = await owner.post("/api/v1/agents", { id: "w1", name: "W1", role: "worker", platform: "generic-http" });
    const w2Res = await owner.post("/api/v1/agents", { id: "w2", name: "W2", role: "worker", platform: "generic-http" });
    const w1 = new GatewayClient(rt.url, { token: w1Res.token });
    const w2 = new GatewayClient(rt.url, { token: w2Res.token });

    const lead = new GatewayClient(rt.url, { token: issueTestOAuthToken(rt.store, { actorId: "lead" }) });
    const coord = new GatewayClient(rt.url, { token: issueTestOAuthToken(rt.store, { actorId: "coord" }) });

    // 1) idempotency_key 去重
    const d1 = content(await callTool(lead, 1, "a2a_dispatch_task", {
      to: "w1",
      title: "幂等单",
      input_text: "do once",
      idempotency_key: "idem-k1",
    }));
    const d2 = content(await callTool(lead, 2, "a2a_dispatch_task", {
      to: "w1",
      title: "幂等单",
      input_text: "do once",
      idempotency_key: "idem-k1",
    }));
    assert.equal(d2.tasks[0].id, d1.tasks[0].id);
    assert.equal(d2.idempotent, true);

    await w1.claimTask(d1.tasks[0].id);
    await w1.complete(d1.tasks[0].id, { summary: "step1", text: "first output" });

    // 2) relay_from_task_id + wait_sec 原地等待接力回执
    setTimeout(async () => {
      const pending = rt.store.listTasks({ to_agent_id: "w2", state: "submitted" });
      if (pending[0]) {
        await w2.claimTask(pending[0].id);
        await w2.complete(pending[0].id, { summary: "relayed ok", text: "final relay result" });
      }
    }, 80);
    const relayed = content(await callTool(lead, 3, "a2a_dispatch_task", {
      relay_from_task_id: d1.tasks[0].id,
      to: "w2",
      input_text: "continue from step1",
      wait_sec: 5,
    }));
    assert.equal(relayed.ok, true);
    assert.equal(relayed.relayed_from, d1.tasks[0].id);
    assert.equal(relayed.tasks[0].state, "completed");
    assert.equal(relayed.tasks[0].receipt.text, "final relay result");

    // 3) summarize_by + wait_sec 应包含 Step 2 汇总任务与最新 workflow_run
    setTimeout(async () => {
      const p1 = rt.store.listTasks({ to_agent_id: "w1", state: "submitted" });
      const p2 = rt.store.listTasks({ to_agent_id: "w2", state: "submitted" });
      if (p1[0]) {
        await w1.claimTask(p1[0].id);
        await w1.complete(p1[0].id, { summary: "w1 ok", text: "part1" });
      }
      if (p2[0]) {
        await w2.claimTask(p2[0].id);
        await w2.complete(p2[0].id, { summary: "w2 ok", text: "part2" });
      }
      setTimeout(async () => {
        const pSum = rt.store.listTasks({ to_agent_id: "coord", state: "submitted" });
        if (pSum[0]) {
          await callTool(coord, 30, "a2a_claim_task", { task_id: pSum[0].id });
          await callTool(coord, 31, "a2a_submit_receipt", {
            task_id: pSum[0].id,
            status: "completed",
            summary: "汇总完成",
            text: "merged part1+part2",
          });
        }
      }, 60);
    }, 60);

    const sumWait = content(await callTool(lead, 4, "a2a_dispatch_task", {
      to: ["w1", "w2"],
      summarize_by: "coord",
      title: "并行汇总等全流程",
      input_text: "parallel work",
      wait_sec: 5,
    }));
    assert.equal(sumWait.ok, true);
    assert.equal(sumWait.workflow_run.status, "completed");
    assert.ok(sumWait.tasks.length >= 3, "wait_sec 等待结束后 tasks 应包含 Step 2 汇总任务");
    assert.ok(sumWait.tasks.some((t) => t.to_agent_id === "coord" && t.state === "completed"));

    // 4) a2a_poll_inbox({ auto_claim: true, include_updates: true })
    //    先触发一条归属 lead 的未消费更新，再给 lead 派一条直达任务
    const directToLead = await owner.dispatchTask({ to: "lead", title: "总管直派", input_text: "handle me" });
    const leadTaskId = directToLead.tasks[0].id;
    const wmBefore = rt.store.getWatermark("lead");
    const polled = content(await callTool(lead, 5, "a2a_poll_inbox", {
      auto_claim: true,
      include_updates: true,
    }));
    assert.equal(polled.ok, true);
    assert.equal(polled.claimed_task?.id, leadTaskId);
    assert.equal(polled.pending_count, 0, "auto_claim 后 pending_count 应刷新为 0");
    assert.deepEqual(polled.tasks, [], "auto_claim 后 tasks 不应继续包含刚认领的任务");
    assert.ok(polled.leader_updates && Array.isArray(polled.leader_updates.updates));
    assert.ok(polled.leader_updates.updates.length >= 1);
    assert.equal(rt.store.getWatermark("lead"), wmBefore, "include_updates 不得自动推进水位");

    // 5) a2a_reply_task: cancel 不要求传 body；coordinator steer / stop / continue 全闭环
    const cancelTarget = content(await callTool(lead, 6, "a2a_dispatch_task", {
      to: "w1",
      title: "无 body 取消",
      input_text: "cancel me",
    }));
    const canceled = await callTool(lead, 7, "a2a_reply_task", {
      task_id: cancelTarget.tasks[0].id,
      action: "cancel",
    });
    assert.equal(canceled.result.isError, false);
    assert.equal(content(canceled).task.state, "canceled");

    // 发起一条负责人协作链，验证 steer / stop / continue
    const coordStart = content(await callTool(lead, 8, "a2a_dispatch_task", {
      to: "coord",
      title: "负责人链",
      input_text: "coordinate this",
      coordinator: { enabled: true, max_rounds: 4, max_subtasks: 6 },
    }));
    const coordCtx = coordStart.context_id;
    const coordRootId = coordStart.tasks[0].id;
    assert.ok(coordStart.coordinator);

    const steered = await callTool(lead, 9, "a2a_reply_task", {
      context_id: coordCtx,
      action: "steer",
      note: "重点核对边界条件",
    });
    assert.equal(steered.result.isError, false, JSON.stringify(content(steered)));
    assert.equal(content(steered).action, "steer");
    assert.equal(content(steered).pending_notes_count, 1);

    const stopped = await callTool(lead, 10, "a2a_reply_task", {
      task_id: coordRootId,
      action: "stop",
      reason: "先暂停核查",
    });
    assert.equal(stopped.result.isError, false, JSON.stringify(content(stopped)));
    assert.equal(content(stopped).action, "stop");
    assert.equal(content(stopped).status, "stopped");

    const continued = await callTool(lead, 11, "a2a_reply_task", {
      context_id: coordCtx,
      action: "continue",
      note: "继续推进第二阶段",
      max_rounds: 6,
      max_subtasks: 10,
    });
    assert.equal(continued.result.isError, false, JSON.stringify(content(continued)));
    assert.equal(content(continued).action, "continue");
    assert.equal(content(continued).round, 2);
    assert.equal(content(continued).max_rounds, 6);
    assert.equal(content(continued).max_subtasks, 10);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
