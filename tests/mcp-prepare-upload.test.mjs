import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { hashToken } from "../src/store/db.mjs";
import { MCP_INLINE_MAX_BYTES } from "../src/store/files.mjs";

function issueTestOAuthToken(store, { actorId, clientName = "Upload Test Client" } = {}) {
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

async function listToolNames(client, id) {
  const res = await client.post("/api/v1/mcp", {
    jsonrpc: "2.0",
    id,
    method: "tools/list",
  });
  return (res.result?.tools || []).map((t) => t.name);
}

async function postRawFile(baseUrl, token, { name, mime, buffer, headers: extraHeaders = {} }) {
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/octet-stream",
    ...extraHeaders,
  };
  if (name) headers["X-File-Name"] = encodeURIComponent(name);
  if (mime) headers["X-File-Mime"] = mime;
  const resp = await fetch(`${baseUrl}/api/v1/files`, {
    method: "POST",
    headers,
    body: buffer,
  });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json };
}

test("文件上传精简：MCP 512KB 内联限制 + 一步直传 POST /api/v1/files + 权限隔离", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-mcp-prep-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "prep_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "prep_owner_tok" });
    const leaderCreated = await owner.post("/api/v1/agents", {
      id: "muse",
      platform: "muse",
      name: "Muse",
      role: "leader",
    });
    const workerCreated = await owner.post("/api/v1/agents", {
      id: "gemini",
      platform: "gemini",
      name: "Gemini",
      role: "worker",
    });
    assert.equal(workerCreated.token, null, "MCP 模板新建 Agent 不签发静态 ah_ag_");
    await owner.post("/api/v1/agents", {
      id: "outsider",
      name: "Outsider",
      role: "worker",
    });
    await owner.post("/api/v1/agents", {
      id: "leader-b",
      name: "Leader B",
      role: "leader",
    });
    const leaderOAuthToken = issueTestOAuthToken(rt.store, { actorId: "muse" });
    const workerOAuthToken = issueTestOAuthToken(rt.store, { actorId: "gemini" });
    const outsiderOAuthToken = issueTestOAuthToken(rt.store, { actorId: "outsider" });
    const leaderBOAuthToken = issueTestOAuthToken(rt.store, { actorId: "leader-b" });

    // 非 OAuth（ah_ag_）访问 /api/v1/mcp 必须 401
    const staticMcpDeny = await fetch(`${rt.url}/api/v1/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${leaderCreated.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "tools/list" }),
    });
    assert.equal(staticMcpDeny.status, 401);

    const leader = new GatewayClient(rt.url, { token: leaderOAuthToken });
    const worker = new GatewayClient(rt.url, { token: workerOAuthToken });
    const outsider = new GatewayClient(rt.url, { token: outsiderOAuthToken });
    const leaderB = new GatewayClient(rt.url, { token: leaderBOAuthToken });

    // 已删除 a2a_prepare_upload
    const workerNames = await listToolNames(worker, 1);
    const leaderNames = await listToolNames(leader, 2);
    assert.equal(workerNames.includes("a2a_prepare_upload"), false);
    assert.equal(leaderNames.includes("a2a_prepare_upload"), false);
    assert.ok(workerNames.includes("a2a_upload_file"));
    assert.ok(leaderNames.includes("a2a_upload_file"));

    const uploadTool = (await leader.post("/api/v1/mcp", { jsonrpc: "2.0", id: 3, method: "tools/list" }))
      .result.tools.find((t) => t.name === "a2a_upload_file");
    assert.ok(String(uploadTool.description || "").includes("512KB"));
    assert.ok(String(uploadTool.description || "").includes("524288"));

    // 小文件内联路径保持不变
    const small = await callTool(leader, 10, "a2a_upload_file", {
      name: "note.txt",
      content: "hello-inline",
    });
    assert.equal(small.result.isError, false, `小文件内联失败: ${JSON.stringify(content(small))}`);
    assert.ok(content(small).file.uri.startsWith("hub://files/"));
    assert.equal(content(small).file.size, Buffer.byteLength("hello-inline"));

    // 刚好 512KB 仍走内联
    const exactBuf = Buffer.alloc(MCP_INLINE_MAX_BYTES, 0x61);
    const exact = await callTool(leader, 11, "a2a_upload_file", {
      name: "exact.bin",
      content_base64: exactBuf.toString("base64"),
      mime: "application/octet-stream",
    });
    assert.equal(exact.result.isError, false, `512KB 内联应成功: ${JSON.stringify(content(exact))}`);
    assert.equal(content(exact).file.size, MCP_INLINE_MAX_BYTES);

    // 超阈值内联被拒绝，错误文案写明 512KB / 524288 并引导直传 /api/v1/files
    const overBuf = Buffer.alloc(MCP_INLINE_MAX_BYTES + 1, 0x62);
    const over = await callTool(leader, 12, "a2a_upload_file", {
      name: "over.bin",
      content_base64: overBuf.toString("base64"),
    });
    assert.equal(over.result.isError, true);
    assert.equal(content(over).error, "inline_file_too_large");
    assert.match(content(over).message, /512KB/);
    assert.match(content(over).message, /524288/);
    assert.match(content(over).message, /\/api\/v1\/files/);

    // 10MB 经一步 POST /api/v1/files 上传，sha 一致，可挂派单并被目标节点下载
    const large = crypto.randomBytes(10 * 1024 * 1024);
    const sha = crypto.createHash("sha256").update(large).digest("hex");
    const uploaded = await postRawFile(rt.url, leaderOAuthToken, {
      name: "signed.ipa",
      mime: "application/octet-stream",
      buffer: large,
    });
    assert.equal(uploaded.status, 201, `大文件直传失败: ${JSON.stringify(uploaded.json)}`);
    const largeFile = uploaded.json.file;
    assert.equal(largeFile.sha256, sha);
    assert.equal(largeFile.size, large.byteLength);
    assert.equal(largeFile.pending, undefined);
    assert.equal(largeFile.task_id, undefined);

    const dispatched = await callTool(leader, 23, "a2a_dispatch_task", {
      to: "gemini",
      title: "下载重签包",
      input_text: "请下载附件并核对",
      attachments: [largeFile.uri],
    });
    assert.equal(dispatched.result.isError, false, `派单失败: ${JSON.stringify(content(dispatched))}`);
    const taskId = content(dispatched).tasks[0].id;

    const claimed = await callTool(worker, 24, "a2a_claim_task", { task_id: taskId });
    assert.equal(content(claimed).task.attachments[0].id, largeFile.id);
    assert.equal(content(claimed).task.attachments[0].sha256, sha);

    const downloaded = await worker.downloadFile(largeFile.id);
    assert.equal(downloaded.byteLength, large.byteLength);
    assert.equal(crypto.createHash("sha256").update(downloaded).digest("hex"), sha);

    // 未参与方仍不能下载，非发起 Leader 也不能读取或引用他人文件
    let outsiderDenied = false;
    try {
      await outsider.downloadFile(largeFile.id);
    } catch (err) {
      outsiderDenied = err.status === 403;
    }
    assert.equal(outsiderDenied, true, "未参与方不得下载一步直传的附件");

    const leaderBRead = await callTool(leaderB, 51, "a2a_read_file", { uri: largeFile.uri });
    assert.equal(leaderBRead.result.isError, true);
    assert.equal(content(leaderBRead).error, "forbidden");

    const leaderBDispatch = await callTool(leaderB, 52, "a2a_dispatch_task", {
      to: "gemini",
      title: "越权引用",
      input_text: "no",
      attachments: [largeFile.uri],
    });
    assert.equal(leaderBDispatch.result.isError, true);
    assert.equal(content(leaderBDispatch).error, "file_forbidden");

    const leaderBGet = await fetch(`${rt.url}/api/v1/files/${largeFile.id}`, {
      headers: { Authorization: `Bearer ${leaderBOAuthToken}` },
    });
    assert.equal(leaderBGet.status, 403);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
