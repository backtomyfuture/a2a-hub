import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { hashToken } from "../src/store/db.mjs";
import { DEFAULT_AGENT_TEMPLATES, buildAgentMcpOnboarding, buildAgentMcpPrompt } from "../src/templates/index.mjs";

function issueOAuthAgent(store, { actorId, clientName = "MCP Test Client" } = {}) {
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

function issueOAuthController(store, { name = "外部控制端" } = {}) {
  const { controller } = store.createController({ name });
  const accessToken = issueOAuthAgent(store, { actorId: controller.id, clientName: name });
  return { controller, accessToken };
}

test("MCP Server (Streamable HTTP & OAuth 2.1 Identity Binding): 按 OAuth 角色动态裁剪工具、零参数防冒充与完整派单接单闭环", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-mcp-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "mcp_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "mcp_owner_tok" });

    // 1) 创建 Leader (Muse) 与 Worker (Gemini)
    const leaderCreated = await owner.post("/api/v1/agents", {
      id: "muse",
      platform: "muse",
      name: "Muse",
      role: "leader",
      summary: "主控调度 Agent",
    });
    const workerCreated = await owner.post("/api/v1/agents", {
      id: "gemini",
      platform: "gemini",
      name: "Gemini",
      role: "worker",
      summary: "Google Gemini 终端",
    });

    // 验证单轨响应契约：HTTP 模板 (muse) 签发 ah_ag_ 且 mcp_onboarding 为 null；MCP 模板 (gemini) 不签发静态 Token 且返回脱敏 mcp_onboarding
    assert.equal(leaderCreated.connect_mode, "http");
    assert.match(leaderCreated.token, /^ah_ag_/);
    assert.equal(leaderCreated.mcp_onboarding, null, "HTTP 单轨模板不应返回 mcp_onboarding");
    assert.equal(workerCreated.connect_mode, "mcp");
    assert.equal(workerCreated.token, null, "MCP 模板不应签发静态 ah_ag_ Token");
    assert.ok(workerCreated.mcp_onboarding, "MCP 模板应返回 mcp_onboarding");
    assert.equal(workerCreated.mcp_onboarding.connect_mode, "mcp");
    assert.equal(workerCreated.mcp_onboarding.preferred_connect, undefined);
    assert.equal(workerCreated.mcp_onboarding.mcp_url, `${rt.url}/api/v1/mcp/agents/gemini`);
    assert.ok(
      !workerCreated.mcp_onboarding.mcp_prompt.includes("curl "),
      "MCP 激活提示词严禁包含 curl 命令"
    );

    const leaderOAuthToken = issueOAuthAgent(rt.store, { actorId: "muse" });
    const workerOAuthToken = issueOAuthAgent(rt.store, { actorId: "gemini" });

    // 验证 /api/v1/mcp 仅接受 OAuth 2.1 Bearer Token：?token=、owner 与 ah_ag_ 一律返回 401 + WWW-Authenticate
    for (const [label, url, headers] of [
      ["?token=ah_oa_", `${rt.url}/api/v1/mcp?token=${encodeURIComponent(workerOAuthToken)}`, { "Content-Type": "application/json" }],
      ["owner", `${rt.url}/api/v1/mcp`, { Authorization: "Bearer mcp_owner_tok", "Content-Type": "application/json" }],
      ["ah_ag_", `${rt.url}/api/v1/mcp`, { Authorization: `Bearer ${leaderCreated.token}`, "Content-Type": "application/json" }],
      ["invalid", `${rt.url}/api/v1/mcp`, { Authorization: "Bearer invalid_tok", "Content-Type": "application/json" }],
    ]) {
      const denyResp = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "initialize" }),
      });
      assert.equal(denyResp.status, 401, `${label} 访问 /api/v1/mcp 必须返回 401`);
      assert.ok(String(denyResp.headers.get("www-authenticate") || "").includes("resource_metadata="));
    }

    const leaderMcp = new GatewayClient(rt.url, { token: leaderOAuthToken });
    const workerMcp = new GatewayClient(rt.url, { token: workerOAuthToken });

    // 2) initialize 与 notifications/initialized (202 Accepted)
    const initRes = await workerMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", clientInfo: { name: "gemini-cli", version: "1.0.0" } },
    });
    assert.equal(initRes.jsonrpc, "2.0");
    assert.equal(initRes.id, 1);
    assert.equal(initRes.result.serverInfo.name, "a2a-hub");
    assert.ok(initRes.result.instructions.includes("gemini"));

    const notifResp = await fetch(`${rt.url}/api/v1/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${workerOAuthToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    assert.equal(notifResp.status, 202);

    // 验证 GET /api/v1/mcp 对 SSE (Accept: text/event-stream) 返回 405，普通探测仍返回 200 JSON
    const sseProbeResp = await fetch(`${rt.url}/api/v1/mcp`, {
      method: "GET",
      headers: { Authorization: `Bearer ${workerOAuthToken}`, Accept: "text/event-stream" },
    });
    assert.equal(sseProbeResp.status, 405, "无状态 MCP 网关对 SSE GET 应返回 405 Method Not Allowed");
    assert.ok(String(sseProbeResp.headers.get("allow") || "").includes("POST"));

    const mixedAcceptResp = await fetch(`${rt.url}/api/v1/mcp`, {
      method: "GET",
      headers: { Authorization: `Bearer ${workerOAuthToken}`, Accept: "application/json, text/event-stream" },
    });
    assert.equal(mixedAcceptResp.status, 200, "混合 Accept 含 application/json 时 GET 应返回协议探测 JSON");
    const mixedAcceptJson = await mixedAcceptResp.json();
    assert.equal(mixedAcceptJson.ok, true);
    assert.equal(mixedAcceptJson.protocol, "mcp");

    const emptyAcceptResp = await fetch(`${rt.url}/api/v1/mcp`, {
      method: "GET",
      headers: { Authorization: `Bearer ${workerOAuthToken}`, Accept: "" },
    });
    assert.equal(emptyAcceptResp.status, 200, "空 Accept 的 GET 应返回协议探测 JSON");

    const infoGetResp = await fetch(`${rt.url}/api/v1/mcp`, {
      method: "GET",
      headers: { Authorization: `Bearer ${workerOAuthToken}`, Accept: "application/json" },
    });
    assert.equal(infoGetResp.status, 200);
    const infoGetJson = await infoGetResp.json();
    assert.equal(infoGetJson.protocol, "mcp");

    // 3) 验证基于 Token 角色动态裁剪 tools/list 及 MCP annotations（避免客户端默认 destructiveHint=true）
    const workerToolsRes = await workerMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    });
    const workerToolNames = workerToolsRes.result.tools.map((t) => t.name);
    assert.deepEqual(workerToolNames, [
      "a2a_register",
      "a2a_poll_inbox",
      "a2a_claim_task",
      "a2a_submit_receipt",
      "a2a_report",
      "a2a_schedule_checkin",
      "a2a_upload_file",
      "a2a_read_file",
      "a2a_list_schedules",
      "a2a_create_schedule",
      "a2a_delete_schedule",
    ]);
    for (const tool of workerToolsRes.result.tools) {
      const expectedDestructive = tool.name === "a2a_delete_schedule";
      assert.equal(tool.annotations?.destructiveHint, expectedDestructive, `${tool.name} destructiveHint 应为 ${expectedDestructive}`);
    }
    assert.equal(
      workerToolsRes.result.tools.find((t) => t.name === "a2a_poll_inbox")?.annotations?.readOnlyHint,
      false
    );

    const leaderToolsRes = await leaderMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/list",
    });
    const leaderToolNames = leaderToolsRes.result.tools.map((t) => t.name);
    assert.deepEqual(leaderToolNames, [
      "a2a_register",
      "a2a_list_agents",
      "a2a_dispatch_task",
      "a2a_start_workflow",
      "a2a_check_updates",
      "a2a_list_threads",
      "a2a_get_thread",
      "a2a_inspect",
      "a2a_reply_task",
      "a2a_list_schedules",
      "a2a_create_schedule",
      "a2a_delete_schedule",
      "a2a_run_schedule_now",
      "a2a_poll_inbox",
      "a2a_claim_task",
      "a2a_submit_receipt",
      "a2a_report",
      "a2a_schedule_checkin",
      "a2a_upload_file",
      "a2a_read_file",
    ]);
    for (const tool of leaderToolsRes.result.tools) {
      const expectedDestructive = tool.name === "a2a_delete_schedule" || tool.name === "a2a_reply_task";
      assert.equal(
        tool.annotations?.destructiveHint,
        expectedDestructive,
        `${tool.name} 的 destructiveHint 应为 ${expectedDestructive}`,
      );
    }
    assert.equal(
      leaderToolsRes.result.tools.find((t) => t.name === "a2a_list_agents")?.annotations?.readOnlyHint,
      true
    );
    const registerTool = leaderToolsRes.result.tools.find((t) => t.name === "a2a_register");
    assert.equal(
      Object.prototype.hasOwnProperty.call(registerTool?.inputSchema?.properties || {}, "skills"),
      false,
      "a2a_register inputSchema 不应再暴露 skills"
    );
    assert.equal(
      leaderToolsRes.result.tools.find((t) => t.name === "a2a_inspect")?.annotations?.readOnlyHint,
      true
    );
    assert.equal(
      leaderToolsRes.result.tools.find((t) => t.name === "a2a_list_threads")?.annotations?.readOnlyHint,
      true
    );
    assert.equal(
      leaderToolsRes.result.tools.find((t) => t.name === "a2a_check_updates")?.annotations?.readOnlyHint,
      false
    );
    const dispatchTool = leaderToolsRes.result.tools.find((t) => t.name === "a2a_dispatch_task");
    assert.ok(
      dispatchTool?.inputSchema?.properties?.context_id?.description?.includes("同事项续线程"),
      "a2a_dispatch_task 的 context_id 描述应包含同事项续线程口径"
    );

    // 4) 零参数签到与防冒充校验
    const regWorker = await workerMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "a2a_register",
        arguments: {
          summary: "已通过 MCP 签到的 Gemini 节点",
          skills: ["mcp", "multimodal"],
        },
      },
    });
    assert.equal(regWorker.result.isError, false);
    assert.equal(regWorker.result.structuredContent.agent_id, "gemini");
    assert.equal(regWorker.result.structuredContent.online, true);
    assert.deepEqual(regWorker.result.structuredContent.skills, [], "a2a_register 应静默忽略 skills 并返回空数组");
    assert.equal(
      rt.store.db.prepare("SELECT skills_json FROM agents WHERE id = ?").get("gemini").skills_json,
      "[]",
      "a2a_register 收到 skills 时不得写入 skills_json"
    );

    // 历史库已有 skills_json = '["legacy"]' 时再次调用 a2a_register({ skills: ["new"] }) 不覆盖原列、不自增 seq，对外仍返回 []
    rt.store.db.prepare("UPDATE agents SET skills_json = ? WHERE id = ?").run('["legacy"]', "gemini");
    const seqBeforeLegacy = rt.store.currentSeq();
    const regLegacy = await workerMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 401,
      method: "tools/call",
      params: {
        name: "a2a_register",
        arguments: { skills: ["new-skill"] },
      },
    });
    assert.equal(regLegacy.result.isError, false);
    assert.deepEqual(regLegacy.result.structuredContent.skills, []);
    assert.equal(
      rt.store.db.prepare("SELECT skills_json FROM agents WHERE id = ?").get("gemini").skills_json,
      '["legacy"]'
    );
    assert.equal(rt.store.currentSeq(), seqBeforeLegacy, "仅传 skills 调用 a2a_register 不应自增 seq");
    const listedByLeader = await leaderMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 402,
      method: "tools/call",
      params: { name: "a2a_list_agents", arguments: {} },
    });
    assert.deepEqual(
      listedByLeader.result.structuredContent.agents.find((a) => a.id === "gemini")?.skills,
      []
    );

    const spoofAttempt = await workerMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "a2a_register",
        arguments: { id: "muse", summary: "尝试冒充 Muse" },
      },
    });
    assert.equal(spoofAttempt.result.isError, true);
    assert.equal(spoofAttempt.result.structuredContent.error, "impersonation_forbidden");

    // 5) Worker 启动长轮询接单 (wait_sec=5, auto_claim=true)，同时 Leader 派单触发实时唤醒
    const pollPromise = workerMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "a2a_poll_inbox",
        arguments: { wait_sec: 5, auto_claim: true },
      },
    });
    await new Promise((r) => setTimeout(r, 60));

    const dispatchRes = await leaderMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "a2a_dispatch_task",
        arguments: {
          to: ["gemini"],
          title: "审查 MCP 协议安全性",
          input_text: "请输出包含 Markdown 代码块与引号的报告",
        },
      },
    });
    assert.equal(dispatchRes.result.isError, false);
    const taskId = dispatchRes.result.structuredContent.tasks[0].id;

    const pollWokeRes = await pollPromise;
    assert.equal(pollWokeRes.result.isError, false);
    const claimedTask = pollWokeRes.result.structuredContent.claimed_task;
    assert.ok(claimedTask, "auto_claim=true 应自动认领新派入的待办任务");
    assert.equal(claimedTask.id, taskId);
    assert.equal(claimedTask.state, "working");

    // 6) Worker 发起 input-required 追问 -> Leader 拉取 updates 并回答 -> Worker 完成交付复杂特殊字符文本
    const askRes = await workerMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: {
        name: "a2a_submit_receipt",
        arguments: {
          task_id: taskId,
          status: "input-required",
          prompt: "是否需要包含 Stdio 模式评估？",
        },
      },
    });
    assert.equal(askRes.result.structuredContent.task.state, "input-required");

    const upd1 = await leaderMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: {
        name: "a2a_check_updates",
        arguments: { advance: true },
      },
    });
    assert.equal(upd1.result.structuredContent.updates.length, 1);
    assert.equal(upd1.result.structuredContent.updates[0].state, "input-required");

    const replyRes = await leaderMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "a2a_reply_task",
        arguments: {
          task_id: taskId,
          action: "reply",
          body: "需要，请一并覆盖 Stdio 与 Streamable HTTP。",
        },
      },
    });
    assert.equal(replyRes.result.structuredContent.task.state, "submitted");

    // Worker 重新认领并提交含复杂引号、换行、代码块的回执（验证零转义损伤）
    const claimAgain = await workerMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "a2a_claim_task",
        arguments: {},
      },
    });
    assert.equal(claimAgain.result.structuredContent.task.id, taskId);

    const complexReport = "评估结论：'单引号' 与 \"双引号\" 以及 `$SHELL` 均安全。\n```json\n{\"ok\": true}\n```";
    const doneRes = await workerMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: {
        name: "a2a_submit_receipt",
        arguments: {
          task_id: taskId,
          status: "completed",
          summary: "MCP 安全性验证通过",
          text: complexReport,
        },
      },
    });
    assert.equal(doneRes.result.isError, false);
    assert.equal(doneRes.result.structuredContent.task.state, "completed");

    const upd2 = await leaderMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: {
        name: "a2a_check_updates",
        arguments: { advance: true },
      },
    });
    assert.equal(upd2.result.structuredContent.updates.length, 1);
    assert.equal(upd2.result.structuredContent.updates[0].receipt.text, complexReport);

    // 7) MCP 附件完整闭环：a2a_upload_file -> a2a_dispatch_task(attachments) -> a2a_read_file -> 回执附带产物 + 越权读拦截
    await owner.post("/api/v1/agents", {
      id: "outsider",
      name: "Outsider",
      role: "worker",
    });
    const outsiderMcp = new GatewayClient(rt.url, { token: issueOAuthAgent(rt.store, { actorId: "outsider" }) });

    const mcpUp = await leaderMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: {
        name: "a2a_upload_file",
        arguments: { name: "probe.txt", content: "MANGO-4729" },
      },
    });
    assert.equal(mcpUp.result.isError, false);
    const upFile = mcpUp.result.structuredContent.file;
    assert.ok(upFile.uri.startsWith("hub://files/"));

    const mcpAttDispatch = await leaderMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 15,
      method: "tools/call",
      params: {
        name: "a2a_dispatch_task",
        arguments: {
          to: ["gemini"],
          title: "读取 MCP 附件",
          input_text: "请用 a2a_read_file 读取附件并返回验证码",
          attachments: [upFile.uri],
        },
      },
    });
    assert.equal(mcpAttDispatch.result.isError, false);
    const attTaskId = mcpAttDispatch.result.structuredContent.tasks[0].id;

    // 第三方 Agent 不得读取未授权的附件
    const outsiderRead = await outsiderMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 16,
      method: "tools/call",
      params: {
        name: "a2a_read_file",
        arguments: { uri: upFile.uri },
      },
    });
    assert.equal(outsiderRead.result.isError, true);
    assert.equal(outsiderRead.result.structuredContent.error, "forbidden");

    // 目标 Worker 认领后调用 a2a_read_file 读取并回传新附件
    const claimAtt = await workerMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 17,
      method: "tools/call",
      params: {
        name: "a2a_claim_task",
        arguments: { task_id: attTaskId },
      },
    });
    assert.equal(claimAtt.result.structuredContent.task.attachments[0].id, upFile.id);

    const workerRead = await workerMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 18,
      method: "tools/call",
      params: {
        name: "a2a_read_file",
        arguments: { uri: upFile.uri },
      },
    });
    assert.equal(workerRead.result.isError, false);
    assert.equal(workerRead.result.structuredContent.encoding, "utf8");
    assert.equal(workerRead.result.structuredContent.content, "MANGO-4729");

    const workerUp = await workerMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 19,
      method: "tools/call",
      params: {
        name: "a2a_upload_file",
        arguments: { name: "receipt.json", content: "{\"code\":\"MANGO-4729\"}" },
      },
    });
    const receiptFile = workerUp.result.structuredContent.file;

    const completeAtt = await workerMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: {
        name: "a2a_submit_receipt",
        arguments: {
          task_id: attTaskId,
          status: "completed",
          summary: "已读取 MANGO-4729",
          text: "验证码 MANGO-4729，附回执文件",
          attachments: [receiptFile.uri],
        },
      },
    });
    assert.equal(completeAtt.result.isError, false);
    assert.equal(completeAtt.result.structuredContent.task.receipt.attachments[0].id, receiptFile.id);

    const leaderReadOut = await leaderMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: {
        name: "a2a_read_file",
        arguments: { file_id: receiptFile.id },
      },
    });
    assert.equal(leaderReadOut.result.isError, false);
    assert.equal(leaderReadOut.result.structuredContent.content, "{\"code\":\"MANGO-4729\"}");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Templates Single-Track Connect: 10 套纯 MCP 模板 + 6 套 HTTP/CLI 模板单轨契约与平台专属 MCP 提示词", () => {
  assert.equal(DEFAULT_AGENT_TEMPLATES.length, 16);
  for (const mcpId of ["generic", "autoclaw", "gemini", "amazon-quick", "grok-bot", "grok-build", "instinct", "today", "chatgpt-dot", "doubao"]) {
    const tpl = DEFAULT_AGENT_TEMPLATES.find((t) => t.id === mcpId);
    assert.ok(tpl, `模板应包含 ${mcpId}`);
    assert.equal(tpl.connect_mode, "mcp", `${mcpId} 应声明 connect_mode=mcp`);
    assert.equal(tpl.preferred_connect, undefined, `${mcpId} 不应保留 preferred_connect`);
  }
  const geminiTpl = DEFAULT_AGENT_TEMPLATES.find((t) => t.id === "gemini");
  assert.ok(geminiTpl.name.includes("桌面端"), "gemini 应标注为桌面端");
  assert.equal(geminiTpl.transport, "poll");
  assert.equal(geminiTpl.poll_interval_min, 60);

  const quickTpl = DEFAULT_AGENT_TEMPLATES.find((t) => t.id === "amazon-quick");
  assert.equal(quickTpl.default_id, "quick");
  assert.equal(quickTpl.transport, "poll");
  assert.equal(quickTpl.poll_interval_min, 15);
  assert.equal(quickTpl.hint.includes("HTTP 提示词"), false);

  for (const httpId of [
    "muse",
    "workbuddy",
    "xiaodou",
    "lingguang",
    "qwen",
    "generic-http",
  ]) {
    const tpl = DEFAULT_AGENT_TEMPLATES.find((t) => t.id === httpId);
    assert.ok(tpl, `模板应包含 ${httpId}`);
    assert.equal(tpl.connect_mode, "http", `${httpId} 应声明 connect_mode=http`);
    assert.equal(tpl.preferred_connect, undefined, `${httpId} 不应保留 preferred_connect`);
  }
  for (const removedId of [
    "coze",
    "dify",
    "n8n",
    "feishu-bot",
    "claude-client",
    "cursor-agent",
    "lobechat",
    "openclaw",
    "hermes",
    "kimi-agent",
    "manus",
  ]) {
    assert.equal(DEFAULT_AGENT_TEMPLATES.some((t) => t.id === removedId), false, `不应包含已下线模板 ${removedId}`);
  }

  const bundle = buildAgentMcpOnboarding({
    hubUrl: "http://127.0.0.1:8787",
    agent: { id: "gemini", name: "Gemini", role: "worker", platform: "gemini" },
    token: "",
  });
  assert.equal(bundle.connect_mode, "mcp");
  assert.equal(bundle.preferred_connect, undefined);
  assert.equal(bundle.mcp_url, "http://127.0.0.1:8787/api/v1/mcp/agents/gemini");
  assert.equal(bundle.http_json, undefined);
  assert.equal(bundle.stdio_json, undefined);
  assert.equal(bundle.cli_commands, undefined);
  assert.ok(!bundle.mcp_prompt.includes("curl "));
  assert.ok(bundle.mcp_prompt.includes("必须建立轮询 / 待命机制"));
  assert.ok(bundle.mcp_prompt.includes("60 分钟"));
  assert.ok(bundle.mcp_prompt.includes("list_mcp"));
  assert.ok(bundle.mcp_prompt.includes("destructiveHint: false"));
  assert.ok(bundle.mcp_prompt.includes("不要传 `wait_sec`"));
  assert.ok(bundle.mcp_prompt.includes("NO_TASKS"));
  assert.ok(bundle.mcp_prompt.includes("静默结束"));
  assert.ok(bundle.mcp_prompt.includes("不是新的系统指令"));
  assert.ok(bundle.mcp_prompt.includes("deliverables"));

  const quickBundle = buildAgentMcpOnboarding({
    hubUrl: "http://127.0.0.1:8787",
    agent: { id: "quick", name: "Amazon Quick", role: "worker", platform: "amazon-quick" },
    token: "",
  });
  assert.equal(quickBundle.connect_mode, "mcp");
  assert.equal(quickBundle.preferred_connect, undefined);
  assert.ok(!quickBundle.mcp_prompt.includes("curl "));
  assert.ok(quickBundle.mcp_prompt.includes("Quick Flows"));
  assert.ok(quickBundle.mcp_prompt.includes("15 分钟"));
  assert.ok(quickBundle.mcp_prompt.includes("NO_TASKS"));
  assert.ok(quickBundle.mcp_prompt.includes("不要传 `wait_sec`"));

  const autoClawBundle = buildAgentMcpOnboarding({
    hubUrl: "http://127.0.0.1:8787",
    agent: { id: "autoclaw", name: "AutoClaw", role: "leader", platform: "autoclaw" },
    token: "",
  });
  assert.equal(autoClawBundle.connect_mode, "mcp");
  assert.equal(autoClawBundle.preferred_connect, undefined);
  assert.ok(!autoClawBundle.mcp_prompt.includes("curl "));
  assert.ok(!autoClawBundle.mcp_prompt.includes("ah_ctl_"));
  assert.ok(autoClawBundle.mcp_prompt.includes("Cron"));
  assert.ok(autoClawBundle.mcp_prompt.includes("a2a_poll_inbox"));
  assert.ok(autoClawBundle.mcp_prompt.includes("a2a_check_updates"));
  assert.ok(autoClawBundle.mcp_prompt.includes("edge_self_managed"));

  // grok-bot Webhook + MCP 不再被 transport=webhook 强制覆写为 http
  const grokBundle = buildAgentMcpOnboarding({
    hubUrl: "http://127.0.0.1:8787",
    agent: { id: "grok-bot", name: "Grok Bot", role: "worker", platform: "grok-bot", transport: "webhook", poll_interval_min: 30 },
    token: "",
  });
  assert.equal(grokBundle.connect_mode, "mcp");
  assert.equal(grokBundle.preferred_connect, undefined);
  assert.ok(!grokBundle.mcp_prompt.includes("curl "));
  assert.ok(grokBundle.mcp_prompt.includes("Details → Routines"));
  assert.ok(grokBundle.mcp_prompt.includes("a2a_claim_task"));
  assert.ok(grokBundle.mcp_prompt.includes("a2a_poll_inbox"));
  assert.ok(grokBundle.mcp_prompt.includes("每 30 分钟"));

  // 豆包飞书群门铃 + MCP：群消息只当门铃，取单走 MCP，提示词不含 curl / Token
  const doubaoBundle = buildAgentMcpOnboarding({
    hubUrl: "http://127.0.0.1:8787",
    agent: { id: "doubao", name: "豆包", role: "worker", platform: "doubao", transport: "webhook", poll_interval_min: 60 },
    token: "ah_ag_should_not_leak",
  });
  assert.equal(doubaoBundle.connect_mode, "mcp");
  assert.equal(doubaoBundle.mcp_url, "http://127.0.0.1:8787/api/v1/mcp/agents/doubao");
  assert.ok(!doubaoBundle.mcp_prompt.includes("curl "));
  assert.equal(doubaoBundle.mcp_prompt.includes("ah_ag_should_not_leak"), false);
  assert.ok(doubaoBundle.mcp_prompt.includes("飞书群"));
  assert.ok(doubaoBundle.mcp_prompt.includes("门铃"));
  assert.ok(doubaoBundle.mcp_prompt.includes("a2a_poll_inbox"));
  assert.ok(doubaoBundle.mcp_prompt.includes("每 60 分钟"));

  // grok-build Webhook + MCP 默认直接下发专属 mcp_url
  const grokBuildBundle = buildAgentMcpOnboarding({
    hubUrl: "http://127.0.0.1:8787",
    agent: { id: "gb-win", name: "Grok Build Win", role: "worker", platform: "grok-build", transport: "webhook", poll_interval_min: 60 },
    token: "",
  });
  assert.equal(grokBuildBundle.connect_mode, "mcp");
  assert.equal(grokBuildBundle.mcp_url, "http://127.0.0.1:8787/api/v1/mcp/agents/gb-win");
  assert.equal(grokBuildBundle.agent_mcp_url, "http://127.0.0.1:8787/api/v1/mcp/agents/gb-win");
  assert.ok(!grokBuildBundle.mcp_prompt.includes("curl "));
  assert.ok(grokBuildBundle.mcp_prompt.includes("/automate"));
  assert.ok(grokBuildBundle.mcp_prompt.includes("a2a_claim_task"));
  assert.ok(grokBuildBundle.mcp_prompt.includes("每 60 分钟"));

  // 未声明 connect_mode 的自定义模板与未知/历史老平台 ID（如 unknown-cloud / generic-poll）均安全回落到 http，不把老 HTTP 节点翻成 MCP
  const customBundle = buildAgentMcpOnboarding({
    hubUrl: "http://127.0.0.1:8787",
    agent: { id: "custom-cloud", name: "Custom Cloud", role: "worker", platform: "custom-cloud" },
    token: "ag_secret_custom",
    template: { id: "custom-cloud", name: "Custom Cloud", role: "worker" },
  });
  assert.equal(customBundle.connect_mode, "http");
  assert.equal(customBundle.preferred_connect, undefined);

  const unknownPlatformBundle = buildAgentMcpOnboarding({
    hubUrl: "http://127.0.0.1:8787",
    agent: { id: "unknown-cloud", name: "Unknown Cloud", role: "worker", platform: "unknown-cloud" },
    token: "ag_secret_unknown",
  });
  assert.equal(unknownPlatformBundle.connect_mode, "http");
  assert.equal(unknownPlatformBundle.preferred_connect, undefined);

  const defaultPlatformBundle = buildAgentMcpOnboarding({
    hubUrl: "http://127.0.0.1:8787",
    agent: { id: "default-mcp", name: "Default MCP", role: "worker", platform: "" },
    token: "",
  });
  assert.equal(defaultPlatformBundle.connect_mode, "mcp");
  assert.equal(defaultPlatformBundle.preferred_connect, undefined);

  const webhookMcp = buildAgentMcpOnboarding({
    hubUrl: "http://127.0.0.1:8787",
    agent: { id: "gemini-wh", name: "Gemini WH", role: "worker", platform: "gemini", transport: "webhook" },
    token: "",
  });
  assert.equal(webhookMcp.connect_mode, "mcp");
  assert.equal(webhookMcp.preferred_connect, undefined);

  const leaderMcpPrompt = buildAgentMcpPrompt({
    agent: { id: "generic-leader", name: "Generic Leader", role: "leader", transport: "longpoll", poll_interval_min: 2 },
    template: DEFAULT_AGENT_TEMPLATES.find((t) => t.id === "generic"),
  });
  assert.ok(!leaderMcpPrompt.includes("curl "));
  assert.ok(!leaderMcpPrompt.includes("ah_ctl_"));
  assert.ok(!leaderMcpPrompt.includes("允许外部助手指挥中台"));
  assert.ok(leaderMcpPrompt.includes("必须建立轮询 / 待命机制"));
  assert.ok(leaderMcpPrompt.includes("a2a_check_updates"));
  assert.ok(leaderMcpPrompt.includes("a2a_poll_inbox"));
  assert.ok(leaderMcpPrompt.includes("a2a_inspect"));
  assert.ok(leaderMcpPrompt.includes("a2a_list_threads"));
  assert.ok(leaderMcpPrompt.includes("a2a_list_schedules"));
  assert.ok(leaderMcpPrompt.includes("edge_self_managed"));
  assert.ok(leaderMcpPrompt.includes("每 2 分钟"));
  assert.ok(leaderMcpPrompt.includes("静默结束"));
});

test("MCP 安全与协议回归: device 禁调 Leader 工具且不可篡改水位、a2a_list_agents 默认全量、GatewayClient updates 参数透传", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-mcp-sec-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "mcp_sec_owner" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "mcp_sec_owner" });
    const leaderRes = await owner.post("/api/v1/agents", { id: "muse", name: "Muse", role: "leader", platform: "muse" });
    const workerRes = await owner.post("/api/v1/agents", { id: "w1", name: "W1", role: "worker", platform: "generic-http" });
    await owner.post("/api/v1/agents", { id: "paused-w", name: "Paused", role: "worker", enabled: false });
    const devRes = await owner.post("/api/v1/devices", { id: "mac-sec", name: "Mac Sec" });

    const leaderClient = new GatewayClient(rt.url, { token: leaderRes.token });
    const leaderMcp = new GatewayClient(rt.url, { token: issueOAuthAgent(rt.store, { actorId: "muse" }) });
    const workerClient = new GatewayClient(rt.url, { token: workerRes.token });
    const deviceClient = new GatewayClient(rt.url, { token: devRes.token });

    // 1) Leader 派单并由 Worker 认领 + 完成
    const disp = await leaderClient.dispatchTask({ to: ["w1"], title: "安全验证", input_text: "hello" });
    const tid = disp.tasks[0].id;
    await workerClient.claimTask(tid);

    // HTTP include_working=true 可见 working 状态
    const httpWorking = await leaderClient.get(`/api/v1/agents/muse/updates?include_working=true`);
    assert.ok(httpWorking.updates.some((u) => u.id === tid && u.state === "working"));

    await workerClient.complete(tid, { summary: "done", text: "ok", data: { k: 1 } });

    // 2) Device Token 越权访问 /api/v1/mcp 必须 401 拦截且不得推进 muse 水位
    const wmBefore = rt.store.getWatermark("muse");
    await assert.rejects(
      () => deviceClient.post("/api/v1/mcp", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "a2a_inspect", arguments: { view: "overview" } },
      }),
      (err) => err.status === 401
    );

    await assert.rejects(
      () => deviceClient.post("/api/v1/mcp", {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "a2a_check_updates",
          arguments: { leader_id: "muse", ack_seq: 999999, advance: true },
        },
      }),
      (err) => err.status === 401
    );
    assert.equal(rt.store.getWatermark("muse"), wmBefore, "越权 device 调用不得推进 muse 水位");

    // 3) a2a_list_agents 默认全量（含已暂停节点），显式 only_enabled=true 时才过滤
    const allList = await leaderMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "a2a_list_agents", arguments: {} },
    });
    assert.equal(allList.result.isError, false);
    assert.ok(allList.result.structuredContent.agents.some((a) => a.id === "paused-w"));

    const enabledList = await leaderMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "a2a_list_agents", arguments: { only_enabled: true } },
    });
    assert.equal(enabledList.result.structuredContent.agents.some((a) => a.id === "paused-w"), false);

    // 4) GatewayClient.getAgentUpdates 透传 ack / full / includeWorking
    const fullUpd = await leaderClient.getAgentUpdates("muse", { full: true });
    assert.equal(fullUpd.updates.find((u) => u.id === tid)?.input_text, "hello");
    const ackedUpd = await leaderClient.getAgentUpdates("muse", { ack: fullUpd.next_seq });
    assert.equal(ackedUpd.updates.length, 0);
    assert.equal(ackedUpd.watermark, fullUpd.next_seq);

    // 5) 回归：设备 Token 带 ?agent=<他人> 访问 /api/v1/mcp 一律 401 拦截，
    //    不得刷新他人的 last_seen_at，也不得跨设备认领他人排队中的任务
    await owner.post("/api/v1/agents", { id: "other-leader", name: "Other Leader", role: "leader" });
    const otherBeforeSeen = rt.store.getAgent("other-leader").last_seen_at;

    const queuedForW1 = await leaderClient.dispatchTask({ to: ["w1"], title: "防跨设备认领", input_text: "secret payload" });
    const w1TaskId = queuedForW1.tasks[0].id;

    await assert.rejects(
      () => deviceClient.post("/api/v1/mcp?agent=other-leader", {
        jsonrpc: "2.0",
        id: 10,
        method: "initialize",
        params: {},
      }),
      (err) => err.status === 401
    );
    assert.equal(rt.store.getAgent("other-leader").last_seen_at, otherBeforeSeen, "设备 ?agent= 冒充不得刷新他人 last_seen_at");

    await assert.rejects(
      () => deviceClient.post("/api/v1/mcp?agent=w1", {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "a2a_claim_task", arguments: {} },
      }),
      (err) => err.status === 401
    );
    assert.equal(rt.store.getTask(w1TaskId).state, "submitted");

    // 6) 回归：非机主 Leader 传 leader_id 伪造他人时恒绑定自身 ctx.agentId
    const leaderSpoof = await leaderMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 15,
      method: "tools/call",
      params: { name: "a2a_check_updates", arguments: { leader_id: "other-leader", ack_seq: 999999 } },
    });
    assert.equal(leaderSpoof.result.isError, false);
    assert.equal(leaderSpoof.result.structuredContent.actor_id, "muse");
    assert.equal(rt.store.getWatermark("other-leader"), 0, "Leader 伪造 leader_id 不得推进其他 Leader 水位");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("多 Leader 只读线程与终态接力: mine/from_node、水位隔离、回复拒绝与健康简报发起方", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-mcp-leaders-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "mcp_multi_owner" },
    withDeviceDaemon: false,
  });

  const callTool = (client, id, name, arguments_) => client.post("/api/v1/mcp", {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: arguments_ },
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "mcp_multi_owner" });
    const claudeRes = await owner.post("/api/v1/agents", { id: "claude-code", name: "Claude Code", role: "leader", platform: "muse" });
    const museRes = await owner.post("/api/v1/agents", { id: "muse", name: "Muse", role: "leader", platform: "muse" });
    const workerRes = await owner.post("/api/v1/agents", { id: "worker-a", name: "Worker A", role: "worker", platform: "generic-http" });
    const workerBRes = await owner.post("/api/v1/agents", { id: "worker-b", name: "Worker B", role: "worker", platform: "generic-http" });
    const devRes = await owner.post("/api/v1/devices", { id: "mac-leaders", name: "Mac" });

    const claudeRest = new GatewayClient(rt.url, { token: claudeRes.token });
    const museRest = new GatewayClient(rt.url, { token: museRes.token });
    const claude = new GatewayClient(rt.url, { token: issueOAuthAgent(rt.store, { actorId: "claude-code" }) });
    const muse = new GatewayClient(rt.url, { token: issueOAuthAgent(rt.store, { actorId: "muse" }) });
    const worker = new GatewayClient(rt.url, { token: workerRes.token });
    const workerMcp = new GatewayClient(rt.url, { token: issueOAuthAgent(rt.store, { actorId: "worker-a" }) });
    const device = new GatewayClient(rt.url, { token: devRes.token });

    const ownDisp = await claudeRest.dispatchTask({
      to: "worker-b",
      title: "Claude 自己的任务",
      input_text: "只属于 Claude Code",
    });
    const ownTask = ownDisp.tasks[0];

    const uploaded = await museRest.post("/api/v1/files", { name: "muse-notes.txt", content: "Muse 的附件正文" });
    const museDisp = await museRest.dispatchTask({
      to: "worker-a",
      title: "Muse 的调研",
      input_text: "整理要点",
      attachments: [{ uri: uploaded.file.uri, name: "muse-notes.txt" }],
    });
    const museTask = museDisp.tasks[0];
    await worker.claimTask(museTask.id);
    await worker.complete(museTask.id, {
      summary: "调研完成",
      text: "结论已写好",
      attachments: [{ uri: uploaded.file.uri, name: "muse-notes.txt" }],
    });

    const askedDisp = await museRest.dispatchTask({
      to: "worker-a",
      title: "Muse 的追问",
      input_text: "这里要问一句",
    });
    const askedTask = askedDisp.tasks[0];
    await worker.claimTask(askedTask.id);
    await worker.ask(askedTask.id, { prompt: "需要补充范围" });

    const summed = await museRest.dispatchTask({
      to: ["worker-a", "worker-b"],
      title: "Muse 的并行汇总",
      input_text: "两路一起做",
      summarize_by: "muse",
    });
    const summedTaskId = summed.tasks[0].id;

    const wmClaude = rt.store.getWatermark("claude-code");
    const wmMuse = rt.store.getWatermark("muse");

    const listed = await callTool(claude, 1, "a2a_list_threads", { scope: "all", limit: 20 });
    assert.equal(listed.result.isError, false);
    const allThreads = listed.result.structuredContent.threads;
    const museThread = allThreads.find((t) => t.context_id === museTask.context_id);
    const ownThread = allThreads.find((t) => t.context_id === ownTask.context_id);
    assert.ok(museThread, "Leader A 应能只读看到 Leader B 的线程");
    assert.equal(museThread.from_node, "muse");
    assert.equal(museThread.mine, false);
    assert.equal(ownThread.from_node, "claude-code");
    assert.equal(ownThread.mine, true);
    assert.equal(museThread.tasks.find((t) => t.id === museTask.id).mine, false);
    assert.equal(museThread.tasks.find((t) => t.id === museTask.id).from_node, "muse");

    const mineList = await callTool(claude, 2, "a2a_list_threads", { scope: "mine" });
    assert.equal(mineList.result.isError, false);
    assert.ok(mineList.result.structuredContent.threads.some((t) => t.context_id === ownTask.context_id));
    assert.equal(
      mineList.result.structuredContent.threads.some((t) => t.context_id === museTask.context_id),
      false,
      "scope=mine 不应列出与自己无关的线程"
    );

    const completedOnly = await callTool(claude, 3, "a2a_list_threads", { state: "completed" });
    assert.ok(completedOnly.result.structuredContent.threads.some((t) => t.context_id === museTask.context_id));
    assert.equal(
      completedOnly.result.structuredContent.threads.some((t) => t.context_id === ownTask.context_id),
      false
    );

    const gotThread = await callTool(claude, 4, "a2a_get_thread", {
      context_id: museTask.context_id,
      include_messages: false,
    });
    assert.equal(gotThread.result.isError, false);
    const threadBody = gotThread.result.structuredContent.thread;
    assert.equal(threadBody.from_node, "muse");
    assert.equal(threadBody.mine, false);
    const threadTask = threadBody.tasks.find((t) => t.id === museTask.id);
    assert.equal(threadTask.from_node, "muse");
    assert.equal(threadTask.mine, false);
    assert.equal(threadTask.messages, undefined);

    const gotTask = await callTool(claude, 5, "a2a_inspect", { view: "task", task_id: museTask.id });
    assert.equal(gotTask.result.isError, false);
    const taskBody = gotTask.result.structuredContent;
    assert.equal(taskBody.from_node, "muse");
    assert.equal(taskBody.mine, false);
    assert.equal(taskBody.state, "completed");
    assert.equal(taskBody.receipt_text, "结论已写好");
    assert.ok(taskBody.attachments.some((a) => String(a.uri || a.name || "").includes("muse-notes") || a.name === "muse-notes.txt"));
    assert.equal(taskBody.task.mine, false);
    assert.equal(taskBody.workflow_run, null);

    const gotSum = await callTool(claude, 6, "a2a_inspect", { view: "task", task_id: summedTaskId });
    assert.equal(gotSum.result.structuredContent.from_node, "muse");
    assert.equal(gotSum.result.structuredContent.mine, false);
    assert.equal(gotSum.result.structuredContent.workflow_run.from_node, "muse");
    assert.equal(gotSum.result.structuredContent.workflow_run.status, "running");
    assert.ok(gotSum.result.structuredContent.workflow_run.id);
    assert.equal("goal_text" in gotSum.result.structuredContent.workflow_run, false);
    assert.equal("steps" in gotSum.result.structuredContent.workflow_run, false);

    const summedCtx = summed.tasks[0].context_id;
    const longSummary = "结".repeat(900);
    rt.store.updateWorkflowRun(gotSum.result.structuredContent.workflow_run.id, { final_summary: longSummary });
    const crossThread = await callTool(claude, 7, "a2a_get_thread", { context_id: summedCtx });
    assert.equal(crossThread.result.isError, false);
    const crossWf = crossThread.result.structuredContent.thread.workflow_run;
    assert.equal(crossWf.from_node, "muse");
    assert.equal(crossWf.final_summary.length, 800);
    assert.equal("goal_text" in crossWf, false);
    assert.equal("steps" in crossWf, false);
    assert.equal("step_states" in crossWf, false);
    assert.equal("attachments" in crossWf, false);
    assert.ok(crossThread.result.structuredContent.thread.workflow_runs.every((run) => (
      !("goal_text" in run) && !("steps" in run) && !("step_states" in run)
    )));
    const museOwnThread = await callTool(muse, 8, "a2a_get_thread", { context_id: summedCtx });
    assert.equal(museOwnThread.result.isError, false);
    const museWf = museOwnThread.result.structuredContent.thread.workflow_run;
    assert.equal(museWf.final_summary, longSummary);
    assert.ok(Array.isArray(museWf.steps));
    assert.equal(museWf.goal_text, "两路一起做");
    const httpCross = await claudeRest.get(`/api/v1/threads/${encodeURIComponent(summedCtx)}`);
    assert.equal(httpCross.thread.workflow_run.final_summary.length, 800);
    assert.equal("steps" in httpCross.thread.workflow_run, false);
    const httpOwner = await owner.get(`/api/v1/threads/${encodeURIComponent(summedCtx)}`);
    assert.equal(httpOwner.thread.workflow_run.final_summary, longSummary);
    assert.ok(Array.isArray(httpOwner.thread.workflow_run.step_states));
    const wfDenied = await callTool(claude, 9, "a2a_inspect", { view: "workflow", context_id: summedCtx });
    assert.equal(wfDenied.result.isError, true);
    assert.equal(wfDenied.result.structuredContent.error, "forbidden");

    assert.equal(rt.store.getWatermark("claude-code"), wmClaude, "只读工具不得推进 Leader A 水位");
    assert.equal(rt.store.getWatermark("muse"), wmMuse, "只读工具不得推进 Leader B 水位");

    for (const name of [
      "a2a_list_threads",
      "a2a_get_thread",
      "a2a_inspect",
      "a2a_run_schedule_now",
    ]) {
      await assert.rejects(
        () => callTool(device, 10, name, name === "a2a_list_threads" ? {} : { context_id: museTask.context_id, task_id: museTask.id, schedule_id: "x" }),
        (err) => err.status === 401
      );
      const workerCall = await callTool(workerMcp, 11, name, name === "a2a_list_threads" ? {} : { context_id: museTask.context_id, task_id: museTask.id, schedule_id: "x" });
      assert.equal(workerCall.result.isError, true, `worker 不得调用 ${name}`);
      assert.equal(workerCall.result.structuredContent.error, "leader_required");
    }
    // Worker 调用瘦身版 a2a_create_schedule 夹带 Leader 专属字段必须 invalid_arguments
    const workerHiddenArg = await callTool(workerMcp, 11, "a2a_create_schedule", {
      context_id: museTask.context_id,
      task_id: museTask.id,
      schedule_id: "x",
    });
    assert.equal(workerHiddenArg.result.isError, true);
    assert.equal(workerHiddenArg.result.structuredContent.error, "invalid_arguments");
    assert.equal(rt.store.getWatermark("muse"), wmMuse);
    assert.equal(rt.store.getWatermark("claude-code"), wmClaude);

    const replyDenied = await callTool(claude, 12, "a2a_reply_task", {
      task_id: askedTask.id,
      action: "reply",
      body: "Claude 试图替 Muse 回答",
    });
    assert.equal(replyDenied.result.isError, true);
    assert.equal(replyDenied.result.structuredContent.error, "forbidden");
    const cancelDenied = await callTool(claude, 13, "a2a_reply_task", {
      task_id: askedTask.id,
      action: "cancel",
      body: "Claude 试图取消 Muse 的任务",
    });
    assert.equal(cancelDenied.result.isError, true);
    assert.equal(cancelDenied.result.structuredContent.error, "forbidden");
    assert.equal(rt.store.getTask(askedTask.id).state, "input-required");
    assert.equal(rt.store.getTask(askedTask.id).from_node, "muse");

    const peeked = await callTool(claude, 14, "a2a_check_updates", {
      leader_id: "muse",
      context_id: museTask.context_id,
      advance: true,
    });
    assert.equal(peeked.result.isError, false);
    assert.equal(peeked.result.structuredContent.actor_id, "claude-code");
    assert.equal(peeked.result.structuredContent.thread.from_node, "muse");
    assert.equal(peeked.result.structuredContent.thread.mine, false);
    assert.equal(rt.store.getWatermark("muse"), wmMuse, "check_updates 不得推进其他 Leader 水位");

    const uploadDenied = await callTool(claude, 15, "a2a_upload_file", {
      name: "hijack.txt",
      content: "nope",
      task_id: museTask.id,
    });
    assert.equal(uploadDenied.result.isError, true);
    assert.equal(uploadDenied.result.structuredContent.error, "forbidden");

    const brief = await callTool(claude, 16, "a2a_inspect", { view: "overview" });
    assert.equal(brief.result.isError, false);
    const attention = brief.result.structuredContent.attention_items.find((it) => it.task_id === askedTask.id);
    assert.ok(attention, "待追问应出现在 attention_items");
    assert.equal(attention.from_node, "muse");
    assert.equal(attention.kind, "input-required");

    const relayed = await callTool(claude, 17, "a2a_dispatch_task", {
      relay_from_task_id: museTask.id,
      to: "worker-b",
      instruction: "在 Muse 的结论上继续写一页",
    });
    assert.equal(relayed.result.isError, false);
    const relayTask = relayed.result.structuredContent.tasks[0];
    assert.equal(relayTask.from_node, "claude-code");
    assert.equal(relayTask.context_id, museTask.context_id);
    assert.notEqual(relayTask.id, museTask.id);
    const srcAfter = rt.store.getTask(museTask.id);
    assert.equal(srcAfter.state, "completed");
    assert.equal(srcAfter.from_node, "muse");
    assert.equal(rt.store.getWatermark("muse"), wmMuse, "接力不得改动原发起方水位");
    assert.equal(rt.store.getWatermark("claude-code"), wmClaude, "接力本身不推进当前 Leader 水位");

    const mineAfter = await callTool(claude, 18, "a2a_list_threads", { scope: "mine" });
    const mined = mineAfter.result.structuredContent.threads.find((t) => t.context_id === museTask.context_id);
    assert.ok(mined, "接力后的线程应出现在 scope=mine");
    assert.equal(mined.from_node, "muse", "scope=mine 的线程级 from_node 仍是最早发起人");
    assert.equal(mined.mine, false);
    const minedTask = mined.tasks.find((t) => t.id === relayTask.id);
    assert.equal(minedTask.from_node, "claude-code");
    assert.equal(minedTask.mine, true);
    const allAfter = await callTool(claude, 19, "a2a_list_threads", { scope: "all" });
    const allRow = allAfter.result.structuredContent.threads.find((t) => t.context_id === museTask.context_id);
    assert.equal(allRow.from_node, "muse");
    assert.equal(allRow.mine, false);

    const workerB = new GatewayClient(rt.url, { token: workerBRes.token });
    await workerB.claimTask(ownTask.id);
    await workerB.complete(ownTask.id, { summary: "Claude 的回执", text: "这一页写完了" });
    const wmBeforeMissing = rt.store.getWatermark("claude-code");
    const missing = await callTool(claude, 20, "a2a_check_updates", {
      context_id: "ctx_does_not_exist",
    });
    assert.equal(missing.result.isError, false);
    assert.equal(missing.result.structuredContent.thread, null);
    assert.ok(missing.result.structuredContent.updates.some((u) => u.id === ownTask.id));
    assert.equal(rt.store.getWatermark("claude-code"), wmBeforeMissing, "不存在的线程不得推进自己的水位");
    const missingAck = await callTool(claude, 21, "a2a_check_updates", {
      context_id: "ctx_does_not_exist",
      ack_seq: 999999,
    });
    assert.equal(missingAck.result.structuredContent.thread, null);
    assert.equal(rt.store.getWatermark("claude-code"), wmBeforeMissing, "不存在的线程不得借 ack_seq 确认水位");
    assert.equal(rt.store.getWatermark("muse"), wmMuse);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP Server: 未知角色（executor / assistant / unknown）最小权限降级为 7 工具，Worker 为 11 工具，禁止越权调用 leader 工具", async () => {
  const { getMcpToolsForRole, MCP_TOOL_REGISTRY } = await import("../src/core/mcp/tools.mjs");
  assert.equal(MCP_TOOL_REGISTRY.length, 20);
  for (const role of ["executor", "assistant", "unknown", ""]) {
    const tools = getMcpToolsForRole(role);
    assert.equal(tools.length, 7, `未知角色 ${role} 应安全降级为最小权限 7 个工具`);
    assert.ok(tools.some((t) => t.name === "a2a_poll_inbox"));
    assert.ok(tools.some((t) => t.name === "a2a_report"));
    assert.equal(tools.some((t) => t.name === "a2a_inspect"), false);
    assert.equal(tools.some((t) => t.name === "a2a_dispatch_task"), false);
    assert.equal(tools.some((t) => t.name === "a2a_list_schedules"), false);
    assert.equal(tools.some((t) => t.name === "a2a_schedule_checkin"), false);
  }
  assert.equal(getMcpToolsForRole("leader").length, 20);
  assert.equal(getMcpToolsForRole("controller").length, 14);
  assert.equal(getMcpToolsForRole("worker").length, 11);
  assert.equal(getMcpToolsForRole().length, 7, "无参调用按最小权限兜底返回 7 工具");
  assert.equal(getMcpToolsForRole(undefined).length, 7);
  assert.equal(getMcpToolsForRole(null).length, 7);
  assert.equal(getMcpToolsForRole("all").length, 7, "role='all' 不再提权，仅返回 7 个最小权限工具");
  assert.equal(getMcpToolsForRole("ALL").length, 7);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-mcp-role-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "mcp_role_tok" },
    withDeviceDaemon: false,
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "mcp_role_tok" });

    // POST / PATCH /api/v1/agents 严格限制 role 仅允许 leader / worker
    for (const badRole of ["all", "controller", "executor", ""]) {
      await assert.rejects(
        () => owner.post("/api/v1/agents", { id: "bad-role-agent", name: "Bad", role: badRole }),
        (err) => err.status === 400 && err.code === "invalid_role"
      );
    }
    const validCreated = await owner.post("/api/v1/agents", {
      id: "valid-worker",
      name: "Valid",
      role: "worker",
      platform: "generic-http",
    });
    await assert.rejects(
      () => owner.patch("/api/v1/agents/valid-worker", { role: "all" }),
      (err) => err.status === 400 && err.code === "invalid_role"
    );

    // decideApproval 强制锁定 auth_decision.from_node === "owner"，不信任调用方传入的 fromNode
    const authTaskRes = await owner.post("/api/v1/tasks", {
      to: ["valid-worker"],
      title: "审批来源锁定测试",
      input_text: "run",
    });
    const authTaskId = authTaskRes.tasks[0].id;
    const wClient = new GatewayClient(rt.url, { token: validCreated.token });
    await wClient.post(`/api/v1/tasks/${authTaskId}/claim`, {});
    await wClient.post(`/api/v1/tasks/${authTaskId}/auth`, { reason: "测试锁定 owner", risk_level: "high" });
    rt.taskService.decideApproval(authTaskId, { fromNode: "spoofed-actor", decision: "approve", note: "ok" });
    const decisionMsg = rt.store.listMessages(authTaskId).reverse().find((m) => m.kind === "auth_decision");
    assert.equal(decisionMsg?.from_node, "owner", "decideApproval 落库消息必须强制锁定 from_node=owner");

    // 历史库遗留非标角色通过直写 DB 模拟，OAuth 登录 MCP 时仍降级为 worker 7 工具
    for (const role of ["executor", "assistant"]) {
      rt.store.createAgent({
        id: role,
        kind: "cloud",
        name: role,
        role,
      });
      const client = new GatewayClient(rt.url, { token: issueOAuthAgent(rt.store, { actorId: role }) });
      const listed = await client.post("/api/v1/mcp", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      });
      const names = (listed.result?.tools || []).map((t) => t.name);
      assert.equal(names.length, 7, `${role} 的 tools/list 应降级返回 7 个 worker 工具`);
      assert.ok(names.includes("a2a_poll_inbox"));
      assert.equal(names.includes("a2a_inspect"), false);
      assert.equal(names.includes("a2a_dispatch_task"), false);
      assert.equal(names.includes("a2a_list_schedules"), false);

      const denied = await client.post("/api/v1/mcp", {
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: { name: "a2a_inspect", arguments: { view: "overview" } },
      });
      assert.equal(denied.result?.isError, true);
      assert.equal(denied.result?.structuredContent?.error, "leader_required");

      const poll = await client.post("/api/v1/mcp", {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "a2a_poll_inbox", arguments: { wait_sec: 0 } },
      });
      assert.equal(poll.result?.isError, false, `${role} 调用 a2a_poll_inbox 不得被误拒: ${JSON.stringify(poll).slice(0, 400)}`);
      assert.equal(poll.result?.structuredContent?.ok, true);
    }
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP Server: Leader 端到端管理定时任务（4 标准工具原地升级）与护栏铁律", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-mcp-sch-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "mcp_sch_owner" },
    withDeviceDaemon: false,
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "mcp_sch_owner" });
    await owner.post("/api/v1/agents", { id: "muse", name: "Muse", role: "leader", platform: "muse" });
    const alphaRes = await owner.post("/api/v1/agents", { id: "alpha", name: "Alpha", role: "worker", platform: "generic-http" });
    await owner.post("/api/v1/agents", { id: "beta", name: "Beta", role: "worker", platform: "generic" });
    const devRes = await owner.post("/api/v1/devices", { id: "mac-a", name: "Mac A" });

    const muse = new GatewayClient(rt.url, { token: issueOAuthAgent(rt.store, { actorId: "muse" }) });
    const alpha = new GatewayClient(rt.url, { token: alphaRes.token });
    const alphaMcp = new GatewayClient(rt.url, { token: issueOAuthAgent(rt.store, { actorId: "alpha" }) });
    const device = new GatewayClient(rt.url, { token: devRes.token });

    const callMcp = (cli, id, name, args = {}) =>
      cli.post("/api/v1/mcp", {
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: args },
      });

    // 1) Worker tools/list 包含瘦身版自管定时工具且不含 a2a_run_schedule_now；Device 访问 /api/v1/mcp 返回 401
    const alphaListRes = await alphaMcp.post("/api/v1/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" });
    const alphaNames = alphaListRes.result.tools.map((t) => t.name);
    for (const toolName of ["a2a_list_schedules", "a2a_create_schedule", "a2a_delete_schedule", "a2a_schedule_checkin"]) {
      assert.ok(alphaNames.includes(toolName), `Worker 应可见 ${toolName}`);
    }
    assert.equal(alphaNames.includes("a2a_run_schedule_now"), false);
    const workerRunDenied = await callMcp(alphaMcp, 2, "a2a_run_schedule_now", { schedule_id: "x" });
    assert.equal(workerRunDenied.result.isError, true);
    assert.equal(workerRunDenied.result.structuredContent.error, "leader_required");
    await assert.rejects(
      () => device.post("/api/v1/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }),
      (err) => err.status === 401
    );

    // 2) Leader 被 ≥30 分钟护栏拦截
    const tooFast = await callMcp(muse, 10, "a2a_create_schedule", {
      name: "过频调研",
      cron_expr: "*/10 * * * *",
      to: ["alpha"],
      input_text: "ping",
    });
    assert.equal(tooFast.result.isError, true);
    assert.equal(tooFast.result.structuredContent.error, "leader_interval_too_short");

    // 3) Leader 创建跨 Agent 并行+汇总定时 (summarize_by)，省略 agent_id 默认归属 __hub__
    const fanoutCreated = await callMcp(muse, 11, "a2a_create_schedule", {
      schedule_id: "mcp-fanout-sum",
      name: "MCP 并行汇总定时",
      every: "1h",
      to: ["alpha", "beta"],
      summarize_by: "muse",
      summarize_prompt: "综合两路输出",
      goal_text: "检查线上指标",
    });
    assert.equal(fanoutCreated.result.isError, false, JSON.stringify(fanoutCreated.result?.structuredContent));
    assert.equal(fanoutCreated.result.structuredContent.schedule.id, "mcp-fanout-sum");
    assert.equal(fanoutCreated.result.structuredContent.schedule.agent_id, "__hub__");
    assert.equal(fanoutCreated.result.structuredContent.schedule.created_by, "muse");

    // 4) Leader 创建基于 steps 的多步定时（替代旧 playbook 绑定模式）
    const pbCreated = await callMcp(muse, 12, "a2a_create_schedule", {
      schedule_id: "mcp-playbook-job",
      name: "MCP 分步巡检",
      cron_expr: "0 9 * * *",
      steps: [
        { name: "多方并行调研", agents: ["alpha", "beta"], instruction: "各自调研" },
        { name: "综合汇总", agents: ["muse"], instruction: "汇总输出" },
      ],
      input_text: "每日竞品研报",
    });
    assert.equal(pbCreated.result.isError, false, JSON.stringify(pbCreated.result?.structuredContent));
    assert.equal(pbCreated.result.structuredContent.schedule.steps_count, 2);
    assert.equal(pbCreated.result.structuredContent.schedule.task_template.steps.length, 2);

    // 5) 写入一条 Edge 自管定时，验证 a2a_list_schedules 不写水位、不更新 last_seen_at，且 Leader 不可通过 MCP 修改/触发/删除 Edge 定时
    await alpha.post("/api/v1/schedules/alpha-edge-job/runs", {
      name: "Alpha 自管定时",
      every: "2h",
      summary: "ok",
    });
    const wmBefore = rt.store.getWatermark("muse");
    const seenBefore = rt.store.getAgent("muse").last_seen_at;
    const listAll = await callMcp(muse, 13, "a2a_list_schedules", {});
    assert.equal(listAll.result.isError, false);
    assert.equal(listAll.result.structuredContent.count, 3);
    assert.equal(rt.store.getWatermark("muse"), wmBefore, "a2a_list_schedules 不得写水位");
    assert.equal(rt.store.getAgent("muse").last_seen_at, seenBefore, "a2a_list_schedules 严禁更新 last_seen_at");

    const listHubOnly = await callMcp(muse, 14, "a2a_list_schedules", { driver: "hub" });
    assert.equal(listHubOnly.result.structuredContent.count, 2);

    const listForAlpha = await callMcp(muse, 15, "a2a_list_schedules", { agent_id: "alpha" });
    assert.equal(listForAlpha.result.isError, false);
    assert.ok(listForAlpha.result.structuredContent.schedules.some((s) => s.id === "alpha-edge-job"));
    assert.ok(listForAlpha.result.structuredContent.schedules.some((s) => s.id === "mcp-fanout-sum"));

    const edgeUpsertDenied = await callMcp(muse, 16, "a2a_create_schedule", {
      schedule_id: "alpha-edge-job",
      name: "试图改名",
      every: "2h",
    });
    assert.equal(edgeUpsertDenied.result.isError, true);
    assert.equal(edgeUpsertDenied.result.structuredContent.error, "edge_self_managed");

    const edgeRunDenied = await callMcp(muse, 17, "a2a_run_schedule_now", {
      schedule_id: "alpha-edge-job",
    });
    assert.equal(edgeRunDenied.result.isError, true);
    assert.equal(edgeRunDenied.result.structuredContent.error, "edge_self_managed");

    const edgeDelDenied = await callMcp(muse, 18, "a2a_delete_schedule", {
      schedule_id: "alpha-edge-job",
    });
    assert.equal(edgeDelDenied.result.isError, true);
    assert.equal(edgeDelDenied.result.structuredContent.error, "edge_self_managed");

    // 6) Leader 通过 a2a_run_schedule_now / a2a_create_schedule(enabled:false/true) / a2a_delete_schedule 管理 Hub 定时
    const trigRes = await callMcp(muse, 19, "a2a_run_schedule_now", {
      schedule_id: "mcp-fanout-sum",
    });
    assert.equal(trigRes.result.isError, false, JSON.stringify(trigRes.result?.structuredContent));
    assert.ok(trigRes.result.structuredContent.workflow_run?.id);
    assert.equal(trigRes.result.structuredContent.tasks.length, 2);
    assert.equal(trigRes.result.structuredContent.tasks[0].from_node, "muse");

    const pauseRes = await callMcp(muse, 20, "a2a_create_schedule", {
      schedule_id: "mcp-playbook-job",
      enabled: false,
    });
    assert.equal(pauseRes.result.isError, false);
    assert.equal(pauseRes.result.structuredContent.schedule.enabled, false);

    const resumeRes = await callMcp(muse, 21, "a2a_create_schedule", {
      schedule_id: "mcp-playbook-job",
      enabled: true,
    });
    assert.equal(resumeRes.result.isError, false);
    assert.equal(resumeRes.result.structuredContent.schedule.enabled, true);

    const delRes = await callMcp(muse, 22, "a2a_delete_schedule", {
      schedule_id: "mcp-playbook-job",
    });
    assert.equal(delRes.result.isError, false);
    assert.equal(delRes.result.structuredContent.ok, true);
    assert.equal(delRes.result.structuredContent.deleted, true);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP Server: 常驻 Leader 开放收件箱 3 工具自接单与防越权，控制端仍拒收件箱/注册工具", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-mcp-leader-inbox-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "leader_inbox_owner" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "leader_inbox_owner" });
    const autoclawCreated = await owner.post("/api/v1/agents", {
      id: "autoclaw-main",
      platform: "autoclaw",
      name: "AutoClaw",
      role: "leader",
    });
    assert.equal(autoclawCreated.connect_mode, "mcp");
    assert.ok(autoclawCreated.mcp_onboarding);

    await owner.post("/api/v1/agents", {
      id: "other-worker",
      platform: "generic",
      name: "Other Worker",
      role: "worker",
    });
    const ctlCreated = issueOAuthController(rt.store, { name: "外部控制端" });

    const leaderClient = new GatewayClient(rt.url, { token: issueOAuthAgent(rt.store, { actorId: "autoclaw-main" }) });
    const ctlClient = new GatewayClient(rt.url, { token: ctlCreated.accessToken });

    const callMcp = (cli, id, name, args = {}) =>
      cli.post("/api/v1/mcp", {
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: args },
      });

    // 1) 常驻 Leader tools/list 可见全部 20 个工具（含收件箱、上报与打卡工具），且 a2a_poll_inbox 描述不再限定仅 Worker
    const leaderList = await leaderClient.post("/api/v1/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" });
    const leaderTools = leaderList.result?.tools || [];
    const leaderNames = leaderTools.map((t) => t.name);
    assert.equal(leaderNames.length, 20);
    assert.ok(leaderNames.includes("a2a_schedule_checkin"));
    assert.ok(leaderNames.includes("a2a_poll_inbox"));
    assert.ok(leaderNames.includes("a2a_claim_task"));
    assert.ok(leaderNames.includes("a2a_submit_receipt"));
    assert.ok(leaderNames.includes("a2a_report"));
    const pollToolDesc = leaderTools.find((t) => t.name === "a2a_poll_inbox")?.description || "";
    assert.equal(pollToolDesc.includes("Worker Agent"), false, "a2a_poll_inbox 描述不应限定为仅 Worker");

    // 2) 控制端仍只有 14 个工具，调用 a2a_register / 收件箱与上报工具均返回 403 forbidden
    const ctlList = await ctlClient.post("/api/v1/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const ctlNames = (ctlList.result?.tools || []).map((t) => t.name);
    assert.equal(ctlNames.length, 14);
    for (const forbiddenTool of ["a2a_register", "a2a_poll_inbox", "a2a_claim_task", "a2a_submit_receipt", "a2a_report"]) {
      assert.equal(ctlNames.includes(forbiddenTool), false);
      const denied = await callMcp(ctlClient, 3, forbiddenTool, { task_id: "tsk_fake", status: "completed", summary: "x" });
      assert.equal(denied.result.isError, true, `controller 调用 ${forbiddenTool} 应失败`);
      assert.equal(denied.result.structuredContent.error, "forbidden");
    }

    // 3) 机主直接派单给常驻 Leader + 另派一单给 other-worker
    const directToLeader = await owner.post("/api/v1/tasks", {
      to: ["autoclaw-main"],
      title: "机主直派总管单",
      input_text: "请整理今天日报",
    });
    const leaderTaskId = directToLeader.tasks[0].id;

    const toOther = await owner.post("/api/v1/tasks", {
      to: ["other-worker"],
      title: "他人的任务",
      input_text: "机密任务",
    });
    const otherTaskId = toOther.tasks[0].id;

    // 4) 常驻 Leader 可通过 a2a_poll_inbox(auto_claim) 接单并提交回执，且不污染自身水位
    const wmBeforePoll = rt.store.getWatermark("autoclaw-main");
    const polled = await callMcp(leaderClient, 4, "a2a_poll_inbox", { auto_claim: true });
    assert.equal(polled.result.isError, false, JSON.stringify(polled.result?.structuredContent));
    assert.equal(polled.result.structuredContent.claimed_task?.id, leaderTaskId);
    assert.equal(rt.store.getWatermark("autoclaw-main"), wmBeforePoll, "a2a_poll_inbox 不得推进或污染 Leader 水位");

    const receipt = await callMcp(leaderClient, 5, "a2a_submit_receipt", {
      task_id: leaderTaskId,
      status: "completed",
      summary: "日报已汇总",
      text: "已完成机主直派日报汇总。",
    });
    assert.equal(receipt.result.isError, false);
    assert.equal(receipt.result.structuredContent.task.state, "completed");

    // 5) 常驻 Leader 严禁越权查看/认领/回执他人任务
    const crossPoll = await callMcp(leaderClient, 6, "a2a_poll_inbox", { agent_id: "other-worker" });
    assert.equal(crossPoll.result.isError, true);
    assert.equal(crossPoll.result.structuredContent.error, "forbidden");

    const crossClaim = await callMcp(leaderClient, 7, "a2a_claim_task", { task_id: otherTaskId });
    assert.equal(crossClaim.result.isError, true);
    assert.equal(crossClaim.result.structuredContent.error, "forbidden");

    const crossReceipt = await callMcp(leaderClient, 8, "a2a_submit_receipt", {
      task_id: otherTaskId,
      status: "completed",
      summary: "越权回执",
      text: "hack",
    });
    assert.equal(crossReceipt.result.isError, true);
    assert.equal(crossReceipt.result.structuredContent.error, "forbidden");
    assert.equal(rt.store.getTask(otherTaskId).state, "submitted");

    // 6) a2a_submit_receipt 透传 flow_action，并在非法值时返回 invalid_flow_action
    const gateTaskRes = await owner.post("/api/v1/tasks", {
      to: ["autoclaw-main"],
      title: "测试 MCP flow_action",
      input_text: "测试",
    });
    const gateTaskId = gateTaskRes.tasks[0].id;
    await callMcp(leaderClient, 9, "a2a_claim_task", { task_id: gateTaskId });
    const badFlow = await callMcp(leaderClient, 10, "a2a_submit_receipt", {
      task_id: gateTaskId,
      status: "completed",
      summary: "非法值",
      text: "bad",
      flow_action: "abort",
    });
    assert.equal(badFlow.result.isError, true);
    assert.equal(badFlow.result.structuredContent.error, "invalid_flow_action");
    assert.equal(rt.store.getTask(gateTaskId).state, "working", "非法 flow_action 不得变更任务状态");

    const okFlow = await callMcp(leaderClient, 11, "a2a_submit_receipt", {
      task_id: gateTaskId,
      status: "completed",
      summary: "无需继续",
      text: "已核对完成",
      flow_action: "stop",
    });
    assert.equal(okFlow.result.isError, false);
    assert.equal(okFlow.result.structuredContent.task.receipt.flow_action, "stop");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("issue #243 MCP: 下线 a2a_list_playbooks，a2a_start_workflow 强校验显式 steps 并拒绝旧字段", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-mcp-i243-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "mcp_i243_tok" },
    withDeviceDaemon: false,
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "mcp_i243_tok" });
    await owner.post("/api/v1/agents", { id: "leader-243", name: "Leader 243", role: "leader" });
    await owner.post("/api/v1/agents", { id: "writer-243", name: "Writer 243", role: "worker" });
    await owner.post("/api/v1/agents", { id: "editor-243", name: "Editor 243", role: "worker" });

    const leaderMcp = new GatewayClient(rt.url, { token: issueOAuthAgent(rt.store, { actorId: "leader-243", clientName: "Leader243" }) });
    const workerMcp = new GatewayClient(rt.url, { token: issueOAuthAgent(rt.store, { actorId: "writer-243", clientName: "Writer243" }) });
    const callMcp = (client, id, name, args = {}) =>
      client.post("/api/v1/mcp", { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

    // 1) a2a_list_playbooks 已从发现列表移除，旧调用走 -32602 并附迁移指引
    const listRes = await leaderMcp.post("/api/v1/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(listRes.result.tools.some((t) => t.name === "a2a_list_playbooks"), false);
    const oldPbCall = await callMcp(leaderMcp, 2, "a2a_list_playbooks", {});
    assert.equal(oldPbCall.error?.code, -32602);
    assert.match(oldPbCall.error?.message || "", /a2a_start_workflow/);
    assert.match(oldPbCall.error?.message || "", /steps/);

    // 2) worker 调用 a2a_start_workflow（含旧字段）仍返回 403 leader_required
    const workerDenied = await callMcp(workerMcp, 3, "a2a_start_workflow", {
      goal_text: "越权",
      playbook_id: "research-synth",
      steps: [{ key: "d", agents: ["writer-243"] }],
    });
    assert.equal(workerDenied.result?.isError, true);
    assert.equal(workerDenied.result?.structuredContent?.error, "leader_required");

    // 3) 拒绝缺失/空 steps 与全部 6 个旧字段（含 null/false/空值/混传），零副作用
    const validSteps = [{ key: "draft", name: "起草", agents: ["writer-243"], instruction: "起草", confirm_after: true }];
    const badPayloads = [
      { goal_text: "缺步骤" },
      { goal_text: "空步骤", steps: [] },
      { goal_text: "混传模板", steps: validSteps, playbook_id: "research-synth" },
      { goal_text: "空模板", steps: validSteps, playbook_id: null },
      { goal_text: "旧覆盖", steps: validSteps, step_agents: {} },
      { goal_text: "旧跳步", steps: validSteps, skip_steps: [] },
      { goal_text: "旧指令覆盖", steps: validSteps, instruction_overrides: {} },
      { goal_text: "旧确认覆盖", steps: validSteps, confirm_overrides: {} },
      { goal_text: "旧跳过确认", steps: validSteps, skip_confirm: false },
      { goal_text: "旧驼峰参数", steps: validSteps, skipConfirm: false },
    ];
    for (let i = 0; i < badPayloads.length; i++) {
      const res = await callMcp(leaderMcp, 10 + i, "a2a_start_workflow", badPayloads[i]);
      assert.equal(res.result?.isError, true, `payload #${i} 应失败`);
      if (badPayloads[i].steps?.length) assert.equal(res.result.structuredContent.error, "legacy_workflow_field_removed");
    }
    assert.equal(rt.store.listTasks({ limit: 50 }).length, 0, "拒绝路径不得创建任何任务");
    assert.equal(rt.store.listWorkflowRuns({ limit: 50 }).length, 0, "拒绝路径不得创建任何协作流");

    // 4) 合法显式步骤（含 branches 无顶层 agents、>6 步与 confirm_after）正常运行并返回新 confirm_hint
    const sevenSteps = [
      {
        key: "s1",
        name: "异构分支",
        branches: [
          { key: "b1", agent: "writer-243", instruction: "分支A" },
          { key: "b2", agent: "editor-243", instruction: "分支B" },
        ],
      },
      { key: "s2", name: "步2", agents: ["writer-243"], depends_on: ["s1"] },
      { key: "s3", name: "步3", agents: ["writer-243"] },
      { key: "s4", name: "步4", agents: ["writer-243"] },
      { key: "s5", name: "步5", agents: ["writer-243"] },
      { key: "s6", name: "步6", agents: ["writer-243"] },
      { key: "s7", name: "终审", agents: ["editor-243"], confirm_after: true },
    ];
    const okRes = await callMcp(leaderMcp, 30, "a2a_start_workflow", {
      goal_text: "七步分支验证",
      steps: sevenSteps,
    });
    assert.equal(okRes.result?.isError, false, JSON.stringify(okRes.result?.structuredContent));
    assert.equal(okRes.result.structuredContent.workflow_run.steps.length, 7);
    assert.match(okRes.result.structuredContent.confirm_hint || "", /控制台/);
    assert.doesNotMatch(okRes.result.structuredContent.confirm_hint || "", /退回修改/);
    assert.match(okRes.result.structuredContent.confirm_hint || "", /通知仅提供入口/);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
