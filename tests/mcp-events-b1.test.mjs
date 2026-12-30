import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import {
  MCP_EVENT_INBOX_TASK_READY,
  MCP_EVENT_LEADER_UPDATES_READY,
  MCP_PROTOCOL_VERSION,
  handleMcpRpcMessage,
  negotiateLegacyProtocolVersion,
} from "../src/core/mcp-server.mjs";
import { buildMcpProbeEntry, describeRedactedShape } from "../src/core/mcp/events.mjs";
import { hashToken } from "../src/store/db.mjs";

function issueOAuthAgent(store, { actorId, clientName = "ChatGPT Dot Test" } = {}) {
  const client = store.createOAuthClient({
    clientName,
    redirectUris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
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

test("negotiateLegacyProtocolVersion: 仅回显旧握手白名单版本，未知或未实现版本回退默认版本", () => {
  assert.equal(negotiateLegacyProtocolVersion("2025-11-25"), "2025-11-25");
  assert.equal(negotiateLegacyProtocolVersion("2025-06-18"), "2025-06-18");
  assert.equal(negotiateLegacyProtocolVersion("2025-03-26"), "2025-03-26");
  assert.equal(negotiateLegacyProtocolVersion("2024-11-05"), "2024-11-05");
  assert.equal(negotiateLegacyProtocolVersion("2026-07-28"), MCP_PROTOCOL_VERSION);
  assert.equal(negotiateLegacyProtocolVersion("9999-12-31"), MCP_PROTOCOL_VERSION);
  assert.equal(negotiateLegacyProtocolVersion(""), MCP_PROTOCOL_VERSION);
  assert.equal(negotiateLegacyProtocolVersion(null), MCP_PROTOCOL_VERSION);
});

test("describeRedactedShape: 绝不泄露 URL 原文、whsec 密钥或自由文本", () => {
  const secret = "whsec_SuperSecretKeyMaterial1234567890abcd==";
  const callbackUrl = "https://callbacks.openai.example/hooks/secret-path-999?sig=abc";
  const shape = describeRedactedShape(
    {
      name: "inbox.task_ready",
      arguments: { secret_filter: "top-secret-value" },
      delivery: {
        mode: "webhook",
        url: callbackUrl,
        secret,
      },
      ttlMs: 86400000,
      cursor: null,
    },
    "params"
  );
  const serialized = JSON.stringify(shape);
  assert.equal(shape.name, "string(inbox.task_ready)");
  assert.equal(shape.delivery.mode, "string(webhook)");
  assert.equal(shape.delivery.url, `string(https,len=${callbackUrl.length})`);
  assert.equal(shape.delivery.secret, `string(whsec,len=${secret.length})`);
  assert.equal(shape.ttlMs, "number");
  assert.equal(shape.cursor, "null");
  assert.ok(!serialized.includes("callbacks.openai.example"));
  assert.ok(!serialized.includes("secret-path-999"));
  assert.ok(!serialized.includes("SuperSecretKeyMaterial"));
  assert.ok(!serialized.includes("top-secret-value"));
});

test("buildMcpProbeEntry: 严格白名单脱敏，合成敏感标记在客户端名/方法/请求头/_meta键/递归参数键中均零泄露 (P1-6)", () => {
  const sentinels = [
    "SENTINEL_CLIENT_991",
    "SENTINEL_METHOD_992",
    "SENTINEL_HEADER_993",
    "SENTINEL_META_KEY_994",
    "SENTINEL_PARAM_KEY_995",
    "SENTINEL_PARAM_VAL_996",
    "SENTINEL_CT_PARAM_997",
  ];

  // 1) 未知方法 + 未知客户端 + 恶意参数头 + 未知 _meta 键
  const unknownEntry = buildMcpProbeEntry({
    req: {
      method: "POST",
      headers: {
        accept: "application/json, custom/SENTINEL_HEADER_993; secret=SENTINEL_CT_PARAM_997",
        "content-type": "application/json; boundary=SENTINEL_CT_PARAM_997",
        "mcp-method": "custom/SENTINEL_METHOD_992",
        "mcp-name": "SENTINEL_HEADER_993",
        "mcp-protocol-version": "SENTINEL_HEADER_993",
      },
    },
    rpcPayload: {
      jsonrpc: "2.0",
      id: 1,
      method: "custom/SENTINEL_METHOD_992",
      params: {
        clientInfo: { name: "SENTINEL_CLIENT_991", version: "1.0" },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          SENTINEL_META_KEY_994: "SENTINEL_PARAM_VAL_996",
        },
        SENTINEL_PARAM_KEY_995: "SENTINEL_PARAM_VAL_996",
      },
    },
    rpcRes: { jsonrpc: "2.0", id: 1, error: { code: -32601, message: "not found" } },
    httpStatus: 200,
    durationMs: 3,
    mcpCtx: { actorKind: "agent", role: "worker", rawActor: { oauthGrantId: "grant-secret-id" } },
  });

  // 2) 白名单方法 (initialize / events/subscribe) 携带非白名单递归参数键与非白名单枚举值
  const initEntry = buildMcpProbeEntry({
    req: {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json; charset=utf-8",
        "mcp-protocol-version": "2025-11-25",
        "mcp-method": "events/subscribe",
        "mcp-name": MCP_EVENT_INBOX_TASK_READY,
      },
    },
    rpcPayload: {
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        clientInfo: { name: "SENTINEL_CLIENT_991", version: "1.0" },
        name: "SENTINEL_PARAM_VAL_996",
        SENTINEL_PARAM_KEY_995: { nested: "SENTINEL_PARAM_VAL_996" },
        _meta: { SENTINEL_META_KEY_994: true },
      },
    },
    rpcRes: {
      jsonrpc: "2.0",
      id: 2,
      result: { protocolVersion: "2025-11-25", capabilities: { tools: {}, events: {} } },
    },
    httpStatus: 200,
    durationMs: 2,
    mcpCtx: { actorKind: "agent", role: "worker" },
  });

  const combined = JSON.stringify({ unknownEntry, initEntry });
  for (const s of sentinels) {
    assert.equal(combined.includes(s), false, `探针条目不得原样泄露合成标记: ${s}`);
  }
  // 确认合法白名单协议字段仍然完整可读
  assert.match(unknownEntry.rpc_method, /^unknown\(len=\d+,h=[a-f0-9]{8}\)$/);
  assert.match(unknownEntry.client_name, /^client\(len=\d+,h=[a-f0-9]{8}\)$/);
  assert.equal(unknownEntry.unknown_meta_keys_count, 1);
  assert.equal(unknownEntry.params_shape, undefined, "未知方法即使返回 -32601 也不应展开 params_shape");
  assert.equal(unknownEntry.headers["content-type"], "application/json");
  assert.equal(unknownEntry.headers.accept, "application/json, other");
  assert.equal(initEntry.rpc_method, "initialize");
  assert.equal(initEntry.headers["mcp-method"], "events/subscribe");
  assert.equal(initEntry.headers["mcp-name"], MCP_EVENT_INBOX_TASK_READY);
  assert.equal(initEntry.params_shape.protocolVersion, "string(2025-11-25)");
  assert.equal(initEntry.params_shape._other_keys_count, 1);
  assert.equal(initEntry.params_shape.name, `string(len=${"SENTINEL_PARAM_VAL_996".length})`);
});

test("MCP Events B1: 角色隔离能力声明、events/list 不刷 last_seen_at、Controller 禁订与委托边界", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-mcp-events-b1-"));
  const probeLines = [];
  const logger = {
    info: (line) => probeLines.push(String(line)),
    warn: () => {},
    error: () => {},
  };

  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "b1_owner_tok" },
    withDeviceDaemon: false,
    logger,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "b1_owner_tok" });
    await owner.post("/api/v1/agents", {
      id: "dot-worker",
      platform: "generic",
      name: "ChatGPT Dot",
      role: "worker",
    });
    await owner.post("/api/v1/agents", {
      id: "resident-leader",
      platform: "generic",
      name: "Resident Leader",
      role: "leader",
    });

    const workerToken = issueOAuthAgent(rt.store, { actorId: "dot-worker" });
    const leaderToken = issueOAuthAgent(rt.store, { actorId: "resident-leader" });
    const { accessToken: controllerToken } = issueOAuthController(rt.store, { name: "Claude Control" });

    const workerMcp = new GatewayClient(rt.url, { token: workerToken });
    const leaderMcp = new GatewayClient(rt.url, { token: leaderToken });
    const controllerMcp = new GatewayClient(rt.url, { token: controllerToken });

    // 1) OPTIONS 放行 Mcp-Method / Mcp-Name
    const preflight = await fetch(`${rt.url}/api/v1/mcp`, { method: "OPTIONS" });
    assert.equal(preflight.status, 204);
    const allowHeaders = String(preflight.headers.get("access-control-allow-headers") || "");
    assert.ok(allowHeaders.includes("Mcp-Method"));
    assert.ok(allowHeaders.includes("Mcp-Name"));

    // 2) Worker 握手：拒绝无脑回显 2026-07-28，支持 2025-11-25，并宣告 capabilities.events
    const initUnsupported = await workerMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2026-07-28", clientInfo: { name: "chatgpt-dots" } },
    });
    assert.equal(initUnsupported.result.protocolVersion, MCP_PROTOCOL_VERSION);
    assert.deepEqual(initUnsupported.result.capabilities.events, {});

    const init2025Nov = await workerMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", clientInfo: { name: "chatgpt-dots" } },
    });
    assert.equal(init2025Nov.result.protocolVersion, "2025-11-25");
    assert.deepEqual(init2025Nov.result.capabilities.events, {});

    // 3) Resident Leader 同样宣告 capabilities.events，并可见 inbox.task_ready + leader.updates_ready 双事件
    const initLeader = await leaderMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 3,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    });
    assert.deepEqual(initLeader.result.capabilities.events, {});

    const leaderEvents = await leaderMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 301,
      method: "events/list",
      params: {},
    });
    assert.deepEqual(
      leaderEvents.result.events.map((e) => e.name),
      [MCP_EVENT_INBOX_TASK_READY, MCP_EVENT_LEADER_UPDATES_READY]
    );

    const workerSubLeaderEv = await workerMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 302,
      method: "events/subscribe",
      params: {
        name: MCP_EVENT_LEADER_UPDATES_READY,
        arguments: {},
        delivery: { mode: "webhook", url: "https://example.com/cb", secret: "whsec_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      },
    });
    assert.equal(workerSubLeaderEv.error?.code, -32024);
    assert.equal(workerSubLeaderEv.error?.data?.error, "leader_required");

    // 4) Controller 无收件箱权限：不宣告 capabilities.events，events/list 为空，subscribe/unsubscribe 均 -32024
    const initCtl = await controllerMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 4,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    });
    assert.equal(initCtl.result.capabilities.events, undefined);

    const ctlEvents = await controllerMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 5,
      method: "events/list",
      params: {},
    });
    assert.deepEqual(ctlEvents.result.events, []);

    const ctlSub = await controllerMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 6,
      method: "events/subscribe",
      params: {
        name: MCP_EVENT_INBOX_TASK_READY,
        arguments: {},
        delivery: { mode: "webhook", url: "https://example.com/cb", secret: "whsec_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      },
    });
    assert.equal(ctlSub.error?.code, -32024);

    const ctlUnsub = await controllerMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 7,
      method: "events/unsubscribe",
      params: {
        name: MCP_EVENT_INBOX_TASK_READY,
        arguments: {},
        delivery: { url: "https://example.com/cb" },
      },
    });
    assert.equal(ctlUnsub.error?.code, -32024);

    // 5) events/list 返回单事件 inbox.task_ready，且不刷新 agent.last_seen_at（防扫描假活跃）
    rt.store.db.prepare("UPDATE agents SET last_seen_at = NULL WHERE id = ?").run("dot-worker");
    rt.store._dirtyAgents.delete("dot-worker");
    rt.store._seenAgentCache.delete("dot-worker");

    const listRes = await workerMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 8,
      method: "events/list",
      params: {},
    });
    assert.equal(listRes.result.events.length, 1);
    const ev = listRes.result.events[0];
    assert.equal(ev.name, MCP_EVENT_INBOX_TASK_READY);
    assert.deepEqual(ev.delivery, ["webhook"]);
    assert.deepEqual(ev.inputSchema, {
      type: "object",
      properties: {},
      additionalProperties: false,
    });
    assert.deepEqual(ev.payloadSchema.required, ["reason"]);
    assert.deepEqual(ev.payloadSchema.properties.reason.enum, ["pending"]);

    const agentAfterList = rt.store.getAgent("dot-worker");
    assert.equal(agentAfterList.last_seen_at, null, "events/list 不应刷新 last_seen_at");

    // 非法非空分页 cursor 应返回 -32602
    const badCursor = await workerMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 9,
      method: "events/list",
      params: { cursor: "bogus" },
    });
    assert.equal(badCursor.error?.code, -32602);

    // 6) 默认关闭探针日志时无输出
    assert.equal(probeLines.filter((l) => l.includes("[mcp-probe]")).length, 0);

    // 7) 通过 app.env 热开启 AH_MCP_EVENTS_PROBE=1，无需重启即可记录脱敏结构日志
    fs.writeFileSync(path.join(dir, "app.env"), "AH_API_TOKEN=b1_owner_tok\nAH_MCP_EVENTS_PROBE=1\n", { mode: 0o600 });

    const secretToken = "whsec_DoNotLeakThisWebhookSecretKey12345678==";
    const cbUrl = "https://127.0.0.1/v1/events/private-token-xyz?k=secret";
    const subResp = await fetch(`${rt.url}/api/v1/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${workerToken}`,
        "Content-Type": "application/json",
        "Mcp-Protocol-Version": "2025-11-25",
        "Mcp-Method": "events/subscribe",
        "Mcp-Name": MCP_EVENT_INBOX_TASK_READY,
        Cookie: "ah_session=super-secret-cookie-value",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "events/subscribe",
        params: {
          name: MCP_EVENT_INBOX_TASK_READY,
          arguments: {},
          delivery: {
            mode: "webhook",
            url: cbUrl,
            secret: secretToken,
          },
          ttlMs: 86400000,
          _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
        },
      }),
    }).then((r) => r.json());
    assert.equal(subResp.error?.code, -32015);
    assert.equal(subResp.error?.data?.reason, "ssrf_blocked");

    // 也验证未知方法（如 server/discover）会被探针记录结构，便于实测观测 Dot 是否先探测 2026 协议
    const discoverResp = await fetch(`${rt.url}/api/v1/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${workerToken}`,
        "Content-Type": "application/json",
        "Mcp-Method": "server/discover",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 11,
        method: "server/discover",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "chatgpt-dots", version: "1.0" },
          },
        },
      }),
    }).then((r) => r.json());
    assert.equal(discoverResp.error?.code, -32601);

    // 验证业务 tools/call 绝不记录业务正文参数
    await leaderMcp.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: {
        name: "a2a_dispatch_task",
        arguments: {
          to: ["dot-worker"],
          title: "机密商业标题999",
          input_text: "绝对不能出现在探针日志里的业务正文敏感词",
        },
      },
    });

    const probeEntries = probeLines
      .filter((l) => l.startsWith("[mcp-probe] "))
      .map((l) => JSON.parse(l.slice("[mcp-probe] ".length)));
    assert.ok(probeEntries.length >= 3, "热开启 AH_MCP_EVENTS_PROBE=1 后应产出探针日志");

    const subEntry = probeEntries.find((e) => e.rpc_method === "events/subscribe");
    assert.ok(subEntry, "应记录 events/subscribe 探针");
    assert.equal(subEntry.headers["mcp-protocol-version"], "2025-11-25");
    assert.equal(subEntry.headers["mcp-method"], "events/subscribe");
    assert.equal(subEntry.headers["mcp-name"], MCP_EVENT_INBOX_TASK_READY);
    assert.equal(subEntry.params_shape.name, "string(inbox.task_ready)");
    assert.equal(subEntry.params_shape.delivery.mode, "string(webhook)");
    assert.equal(subEntry.params_shape.delivery.url, `string(https,len=${cbUrl.length})`);
    assert.equal(subEntry.params_shape.delivery.secret, `string(whsec,len=${secretToken.length})`);
    assert.equal(subEntry.response.code, -32015);
    assert.equal(subEntry.response.reason, "ssrf_blocked");
    assert.match(subEntry.grant_hash, /^[a-f0-9]{8}$/);

    const discoverEntry = probeEntries.find((e) => e.rpc_method === "server/discover");
    assert.ok(discoverEntry, "应记录 server/discover 探针");
    assert.equal(discoverEntry.response.code, -32601);
    assert.ok(discoverEntry.meta_keys.includes("io.modelcontextprotocol/protocolVersion"));

    const toolCallEntry = probeEntries.find((e) => e.rpc_method === "tools/call");
    assert.ok(toolCallEntry, "应记录 tools/call 方法摘要");
    assert.equal(toolCallEntry.params_shape, undefined, "业务 tools/call 不得展开 params_shape");

    // 全量探针文本严苛隐私红线检查
    const allProbeText = probeLines.join("\n");
    for (const sensitive of [
      workerToken,
      leaderToken,
      secretToken,
      "DoNotLeakThisWebhookSecretKey",
      "hooks.chatgpt.example",
      "private-token-xyz",
      "super-secret-cookie-value",
      "机密商业标题999",
      "绝对不能出现在探针日志里的业务正文敏感词",
    ]) {
      assert.ok(!allProbeText.includes(sensitive), `探针日志泄露敏感片段: ${sensitive}`);
    }

    // 8) 直接调用 handleMcpRpcMessage 验证未认证拦截、未挂载 mcpEvents 回退与委托钩子
    const anonRes = await handleMcpRpcMessage(
      { jsonrpc: "2.0", id: 20, method: "events/list", params: {} },
      { actorKind: "anonymous", role: "worker" }
    );
    assert.equal(anonRes.error?.code, -32024);

    const notEnabledRes = await handleMcpRpcMessage(
      {
        jsonrpc: "2.0",
        id: 201,
        method: "events/subscribe",
        params: { name: MCP_EVENT_INBOX_TASK_READY },
      },
      {
        actorKind: "agent",
        agentId: "dot-worker",
        role: "worker",
        agent: { id: "dot-worker", kind: "cloud" },
      }
    );
    assert.equal(notEnabledRes.error?.code, -32015);
    assert.equal(notEnabledRes.error?.data?.reason, "not_enabled");

    let delegated = false;
    const delegatedRes = await handleMcpRpcMessage(
      {
        jsonrpc: "2.0",
        id: 21,
        method: "events/subscribe",
        params: { name: MCP_EVENT_INBOX_TASK_READY },
      },
      {
        actorKind: "agent",
        agentId: "dot-worker",
        role: "worker",
        agent: { id: "dot-worker", kind: "cloud" },
        mcpEvents: {
          subscribe: async (msg) => {
            delegated = true;
            return { jsonrpc: "2.0", id: msg.id, result: { id: "sub_mock", refreshBefore: "2026-12-23T00:00:00Z", cursor: null, truncated: false } };
          },
        },
      }
    );
    assert.equal(delegated, true);
    assert.equal(delegatedRes.result?.id, "sub_mock");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
