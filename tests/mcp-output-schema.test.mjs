import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { hashToken } from "../src/store/db.mjs";
import { handleMcpRpcMessage } from "../src/core/mcp/rpc.mjs";
import { presentMcpToolResult } from "../src/core/mcp/output-guard.mjs";
import { MCP_OUTPUT_SCHEMAS } from "../src/core/mcp/output-schemas.mjs";
import { validateJsonSchema } from "../src/core/mcp/json-schema.mjs";
import { MCP_TOOL_REGISTRY, getMcpToolsForRole } from "../src/core/mcp/tools.mjs";

const SNAPSHOT_PATH = path.resolve("tests/fixtures/mcp-output-schemas.snapshot.json");

test("MCP outputSchema：注册表、快照与出门前校验失败不泄露残缺结果", async () => {
  assert.equal(MCP_TOOL_REGISTRY.length, Object.keys(MCP_OUTPUT_SCHEMAS).length);
  for (const entry of MCP_TOOL_REGISTRY) {
    assert.ok(entry.tool.outputSchema, `${entry.tool.name} 必须带 outputSchema`);
    assert.equal(entry.tool.outputSchema.type, "object");
    assert.deepEqual(entry.tool.outputSchema, MCP_OUTPUT_SCHEMAS[entry.tool.name]);
  }

  const snapshot = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, "utf8"));
  const current = Object.fromEntries(Object.entries(MCP_OUTPUT_SCHEMAS).sort(([a], [b]) => a.localeCompare(b)));
  assert.deepEqual(
    current,
    snapshot,
    "outputSchema 已变化，请同步更新 tests/fixtures/mcp-output-schemas.snapshot.json",
  );

  for (const role of ["leader", "worker", "controller"]) {
    for (const tool of getMcpToolsForRole(role)) {
      assert.ok(tool.outputSchema, `${role} 视图中 ${tool.name} 缺少 outputSchema`);
    }
  }

  const errors = validateJsonSchema(MCP_OUTPUT_SCHEMAS.a2a_delete_schedule, { ok: true });
  assert.deepEqual(errors, []);
  assert.ok(validateJsonSchema(MCP_OUTPUT_SCHEMAS.a2a_delete_schedule, {}).some((e) => e.includes("ok")));

  const rejected = presentMcpToolResult("a2a_list_agents", { ok: true }, { logger: { error() {} } });
  assert.equal(rejected.isError, true);
  assert.equal(rejected.structuredContent.error, "schema_mismatch");
  assert.equal(Object.prototype.hasOwnProperty.call(rejected.structuredContent, "agents"), false);
  assert.match(rejected.structuredContent.message, /outputSchema|未发送给客户端/);

  const accepted = presentMcpToolResult("a2a_list_agents", { ok: true, count: 0, agents: [] });
  assert.equal(accepted.isError, false);
  assert.equal(accepted.structuredContent.count, 0);

  const undefinedRequired = presentMcpToolResult("a2a_dispatch_task", {
    ok: true,
    tasks: undefined,
  }, { logger: { error() {} } });
  assert.equal(undefinedRequired.isError, true);
  assert.equal(undefinedRequired.structuredContent.error, "schema_mismatch");
  assert.equal(Object.prototype.hasOwnProperty.call(undefinedRequired.structuredContent, "tasks"), false);

  const emptyInspect = presentMcpToolResult("a2a_inspect", { ok: true, view: "overview" }, { logger: { error() {} } });
  assert.equal(emptyInspect.isError, true);
  assert.equal(emptyInspect.structuredContent.error, "schema_mismatch");

  const emptyWorkflow = presentMcpToolResult("a2a_start_workflow", { ok: true }, { logger: { error() {} } });
  assert.equal(emptyWorkflow.isError, true);
  assert.equal(emptyWorkflow.structuredContent.error, "schema_mismatch");

  const missingInspectTask = presentMcpToolResult("a2a_inspect", { ok: true, view: "task" }, { logger: { error() {} } });
  assert.equal(missingInspectTask.isError, true);
  assert.equal(missingInspectTask.structuredContent.error, "schema_mismatch");

  const oneOfSibling = {
    type: "object",
    additionalProperties: true,
    properties: { kind: { type: "string" }, extra: { type: "number" } },
    required: ["kind", "extra"],
    oneOf: [
      { type: "object", additionalProperties: true, properties: { kind: { const: "a" } }, required: ["kind"] },
    ],
  };
  const siblingErrors = validateJsonSchema(oneOfSibling, { kind: "a" });
  assert.ok(siblingErrors.some((e) => e.includes("extra")), "oneOf 命中后仍须累计同层 required 错误");
  assert.equal(validateJsonSchema(oneOfSibling, { kind: "a", extra: 1 }).length, 0);

  const logs = [];
  const rpc = await handleMcpRpcMessage(
    { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "a2a_inspect", arguments: { view: "task", task_id: "tsk_x" } } },
    {
      role: "all",
      actorKind: "owner",
      agentId: "owner",
      rawActor: { kind: "owner", id: "owner" },
      logger: { error: (msg) => logs.push(String(msg)) },
      executeMcpTool: async () => ({ ok: true, view: "task" }),
    },
  );
  assert.equal(rpc.result.isError, true);
  assert.equal(rpc.result.structuredContent.error, "schema_mismatch");
  assert.equal(rpc.result.structuredContent.view, undefined);
  assert.equal(rpc.result.structuredContent.task, undefined);
  assert.match(rpc.result.content[0].text, /schema_mismatch|未发送给客户端/);
  assert.ok(logs.some((line) => line.includes("a2a_inspect")));
});

test("MCP outputSchema：tools/list 全量覆盖且真实调用通过出门校验", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-mcp-schema-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "schema_owner_tok" },
    withDeviceDaemon: false,
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "schema_owner_tok" });
    await owner.post("/api/v1/agents", { id: "leader-schema", name: "Leader Schema", role: "leader" });
    const oaClient = rt.store.createOAuthClient({
      clientName: "Schema Test Client",
      redirectUris: ["http://127.0.0.1:41999/callback"],
    });
    const oaTok = `ah_oa_${crypto.randomBytes(24).toString("base64url")}`;
    const oaRef = `ah_or_${crypto.randomBytes(24).toString("base64url")}`;
    const now = Date.now();
    rt.store.createOAuthGrant({
      clientId: oaClient.client_id,
      clientName: "Schema Test Client",
      actorId: "leader-schema",
      accessTokenHash: hashToken(oaTok),
      accessTokenExpiresAt: now + 3600_000,
      refreshTokenHash: hashToken(oaRef),
      refreshTokenExpiresAt: now + 30 * 86400_000,
      now,
    });
    const mcpLeader = new GatewayClient(rt.url, { token: oaTok });

    // 非 OAuth（owner token）访问 /api/v1/mcp 必须 401 + WWW-Authenticate
    await assert.rejects(
      () => owner.post("/api/v1/mcp", { jsonrpc: "2.0", id: 0, method: "tools/list" }),
      (err) => err?.status === 401
    );

    const listed = await mcpLeader.post("/api/v1/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tools = listed.result?.tools || [];
    assert.equal(tools.length, 19);
    const names = tools.map((t) => t.name);
    assert.equal(names.includes("a2a_list_playbooks"), false);
    assert.ok(names.includes("a2a_inspect"));
    assert.ok(names.includes("a2a_list_threads"));
    assert.ok(names.includes("a2a_list_schedules"));
    assert.ok(names.includes("a2a_report"));
    assert.ok(names.includes("a2a_upload_file"));
    assert.equal(names.includes("a2a_prepare_upload"), false);
    assert.equal(names.includes("a2a_hub_status"), false);
    assert.equal(names.includes("a2a_get_task"), false);
    assert.equal(names.includes("a2a_get_workflow"), false);
    assert.equal(names.includes("a2a_search_threads"), false);
    assert.equal(names.includes("a2a_relay_task"), false);
    for (const tool of tools) {
      assert.equal(tool.outputSchema?.type, "object", `${tool.name} 的 tools/list 必须带 outputSchema`);
    }

    const inspect = await mcpLeader.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "a2a_inspect", arguments: { view: "overview" } },
    });
    assert.equal(inspect.result.isError, false, `inspect overview 被 schema 误伤: ${JSON.stringify(inspect.result?.structuredContent)}`);
    assert.equal(inspect.result.structuredContent.ok, true);
    assert.equal(inspect.result.structuredContent.view, "overview");
    assert.equal(typeof inspect.result.structuredContent.summary, "string");

    const threads = await mcpLeader.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "a2a_list_threads", arguments: {} },
    });
    assert.equal(threads.result.isError, false, `list_threads 被 schema 误伤: ${JSON.stringify(threads.result?.structuredContent)}`);

    const updates = await mcpLeader.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "a2a_check_updates", arguments: {} },
    });
    assert.equal(updates.result.isError, false, `check_updates 被 schema 误伤: ${JSON.stringify(updates.result?.structuredContent)}`);

    const schedules = await mcpLeader.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "a2a_list_schedules", arguments: {} },
    });
    assert.equal(schedules.result.isError, false, `list_schedules 被 schema 误伤: ${JSON.stringify(schedules.result?.structuredContent)}`);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
