import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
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

  for (const role of ["leader", "worker", "all"]) {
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

  const undefinedRequired = presentMcpToolResult("a2a_get_task", {
    ok: true,
    from_node: "muse",
    mine: true,
    state: "completed",
    receipt_text: "",
    attachments: [],
    task: undefined,
  }, { logger: { error() {} } });
  assert.equal(undefinedRequired.isError, true);
  assert.equal(undefinedRequired.structuredContent.error, "schema_mismatch");
  assert.equal(Object.prototype.hasOwnProperty.call(undefinedRequired.structuredContent, "task"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(undefinedRequired.structuredContent, "from_node"), false);

  const emptyInspect = presentMcpToolResult("a2a_inspect", { ok: true, view: "overview" }, { logger: { error() {} } });
  assert.equal(emptyInspect.isError, true);
  assert.equal(emptyInspect.structuredContent.error, "schema_mismatch");

  const emptyWorkflow = presentMcpToolResult("a2a_start_workflow", { ok: true }, { logger: { error() {} } });
  assert.equal(emptyWorkflow.isError, true);
  assert.equal(emptyWorkflow.structuredContent.error, "schema_mismatch");

  const emptyRelay = presentMcpToolResult("a2a_relay_task", { ok: true, context_id: "ctx" }, { logger: { error() {} } });
  assert.equal(emptyRelay.isError, true);
  assert.equal(emptyRelay.structuredContent.error, "schema_mismatch");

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
    { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "a2a_get_task", arguments: { task_id: "tsk_x" } } },
    {
      role: "all",
      actorKind: "owner",
      agentId: "owner",
      rawActor: { kind: "owner", id: "owner" },
      logger: { error: (msg) => logs.push(String(msg)) },
      executeMcpTool: async () => ({ ok: true, state: "completed" }),
    },
  );
  assert.equal(rpc.result.isError, true);
  assert.equal(rpc.result.structuredContent.error, "schema_mismatch");
  assert.equal(rpc.result.structuredContent.state, undefined);
  assert.equal(rpc.result.structuredContent.task, undefined);
  assert.match(rpc.result.content[0].text, /schema_mismatch|未发送给客户端/);
  assert.ok(logs.some((line) => line.includes("a2a_get_task")));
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
    const listed = await owner.post("/api/v1/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tools = listed.result?.tools || [];
    assert.equal(tools.length, 25);
    const names = tools.map((t) => t.name);
    assert.ok(names.includes("a2a_inspect"));
    assert.ok(names.includes("a2a_search_threads"));
    assert.ok(names.includes("a2a_list_schedules"));
    assert.ok(names.includes("a2a_prepare_upload"));
    for (const tool of tools) {
      assert.equal(tool.outputSchema?.type, "object", `${tool.name} 的 tools/list 必须带 outputSchema`);
    }

    const status = await owner.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "a2a_hub_status", arguments: {} },
    });
    assert.equal(status.result.isError, false, `真实调用被 schema 误伤: ${JSON.stringify(status.result?.structuredContent)}`);
    assert.equal(status.result.structuredContent.ok, true);
    assert.equal(typeof status.result.structuredContent.summary, "string");

    const inspect = await owner.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "a2a_inspect", arguments: { view: "overview" } },
    });
    assert.equal(inspect.result.isError, false, `inspect overview 被 schema 误伤: ${JSON.stringify(inspect.result?.structuredContent)}`);
    assert.equal(inspect.result.structuredContent.view, "overview");

    const threads = await owner.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "a2a_list_threads", arguments: {} },
    });
    assert.equal(threads.result.isError, false, `list_threads 被 schema 误伤: ${JSON.stringify(threads.result?.structuredContent)}`);

    const updates = await owner.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "a2a_check_updates", arguments: {} },
    });
    assert.equal(updates.result.isError, false, `check_updates 被 schema 误伤: ${JSON.stringify(updates.result?.structuredContent)}`);

    const schedules = await owner.post("/api/v1/mcp", {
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
