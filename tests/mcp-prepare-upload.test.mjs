import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { MCP_INLINE_MAX_BYTES } from "../src/store/files.mjs";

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

async function postRawFile(baseUrl, token, { fileId, name, mime, buffer, headers: extraHeaders = {} }) {
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/octet-stream",
    ...extraHeaders,
  };
  if (fileId) headers["X-File-Id"] = fileId;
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

test("MCP 两段式上传：内联 512KB 阈值、prepare + POST 大文件、授权与待完成占位", async () => {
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
    const outsiderCreated = await owner.post("/api/v1/agents", {
      id: "outsider",
      name: "Outsider",
      role: "worker",
    });
    const leaderBCreated = await owner.post("/api/v1/agents", {
      id: "leader-b",
      name: "Leader B",
      role: "leader",
    });
    const leader = new GatewayClient(rt.url, { token: leaderCreated.token });
    const worker = new GatewayClient(rt.url, { token: workerCreated.token });
    const outsider = new GatewayClient(rt.url, { token: outsiderCreated.token });
    const leaderB = new GatewayClient(rt.url, { token: leaderBCreated.token });

    const workerNames = await listToolNames(worker, 1);
    const leaderNames = await listToolNames(leader, 2);
    assert.ok(workerNames.includes("a2a_prepare_upload"), "Worker 也应看到 a2a_prepare_upload");
    assert.ok(leaderNames.includes("a2a_prepare_upload"));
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

    // 超阈值内联被拒绝，错误文案写明 512KB / 524288 并引导 prepare
    const overBuf = Buffer.alloc(MCP_INLINE_MAX_BYTES + 1, 0x62);
    const over = await callTool(leader, 12, "a2a_upload_file", {
      name: "over.bin",
      content_base64: overBuf.toString("base64"),
    });
    assert.equal(over.result.isError, true);
    assert.equal(content(over).error, "inline_file_too_large");
    assert.match(content(over).message, /512KB/);
    assert.match(content(over).message, /524288/);
    assert.match(content(over).message, /a2a_prepare_upload/);
    assert.match(content(over).message, /\/api\/v1\/files/);

    // 10MB 经 prepare 通道一次上传，sha 一致，可挂派单并被目标节点下载
    const large = crypto.randomBytes(10 * 1024 * 1024);
    const sha = crypto.createHash("sha256").update(large).digest("hex");
    const prepared = await callTool(leader, 20, "a2a_prepare_upload", {
      name: "signed.ipa",
      size: large.byteLength,
      mime: "application/octet-stream",
    });
    assert.equal(prepared.result.isError, false, `prepare 失败: ${JSON.stringify(content(prepared))}`);
    const preparedFile = content(prepared).file;
    assert.equal(preparedFile.pending, true);
    assert.equal(preparedFile.size, large.byteLength);
    assert.equal(content(prepared).upload_path, "/api/v1/files");
    assert.equal(content(prepared).upload_headers["X-File-Id"], preparedFile.id);
    assert.equal(content(prepared).inline_max_bytes, MCP_INLINE_MAX_BYTES);
    assert.match(content(prepared).message, /512KB|524288/);

    const pendingRead = await callTool(leader, 21, "a2a_read_file", { uri: preparedFile.uri });
    assert.equal(pendingRead.result.isError, true);
    assert.equal(content(pendingRead).error, "file_upload_pending");

    const pendingDispatch = await callTool(leader, 22, "a2a_dispatch_task", {
      to: "gemini",
      title: "不应挂未完成附件",
      input_text: "no",
      attachments: [preparedFile.uri],
    });
    assert.equal(pendingDispatch.result.isError, true);
    assert.equal(content(pendingDispatch).error, "file_upload_pending");

    // 其他身份不能完成占位上传
    const stolen = await postRawFile(rt.url, outsiderCreated.token, {
      fileId: preparedFile.id,
      name: "signed.ipa",
      mime: "application/octet-stream",
      buffer: large,
    });
    assert.equal(stolen.status, 403);

    const uploaded = await postRawFile(rt.url, leaderCreated.token, {
      fileId: preparedFile.id,
      name: "signed.ipa",
      mime: "application/octet-stream",
      buffer: large,
    });
    assert.equal(uploaded.status, 201, `大文件上传失败: ${JSON.stringify(uploaded.json)}`);
    assert.equal(uploaded.json.file.id, preparedFile.id);
    assert.equal(uploaded.json.file.uri, preparedFile.uri);
    assert.equal(uploaded.json.file.sha256, sha);
    assert.equal(uploaded.json.file.size, large.byteLength);
    assert.equal(uploaded.json.file.pending, undefined);

    const replay = await postRawFile(rt.url, leaderCreated.token, {
      fileId: preparedFile.id,
      name: "signed.ipa",
      mime: "application/octet-stream",
      buffer: large,
    });
    assert.equal(replay.status, 409);

    const dispatched = await callTool(leader, 23, "a2a_dispatch_task", {
      to: "gemini",
      title: "下载重签包",
      input_text: "请下载附件并核对",
      attachments: [preparedFile.uri],
    });
    assert.equal(dispatched.result.isError, false, `派单失败: ${JSON.stringify(content(dispatched))}`);
    const taskId = content(dispatched).tasks[0].id;

    const claimed = await callTool(worker, 24, "a2a_claim_task", { task_id: taskId });
    assert.equal(content(claimed).task.attachments[0].id, preparedFile.id);
    assert.equal(content(claimed).task.attachments[0].sha256, sha);

    const downloaded = await worker.downloadFile(preparedFile.id);
    assert.equal(downloaded.byteLength, large.byteLength);
    assert.equal(crypto.createHash("sha256").update(downloaded).digest("hex"), sha);

    // 未参与方仍不能下载
    let outsiderDenied = false;
    try {
      await outsider.downloadFile(preparedFile.id);
    } catch (err) {
      outsiderDenied = err.status === 403;
    }
    assert.equal(outsiderDenied, true, "未参与方不得下载两段式上传的附件");

    // size 不匹配应失败
    const mismatchPrep = await callTool(leader, 30, "a2a_prepare_upload", {
      name: "mismatch.bin",
      size: 100,
    });
    const mismatch = await postRawFile(rt.url, leaderCreated.token, {
      fileId: content(mismatchPrep).file.id,
      name: "mismatch.bin",
      mime: "application/octet-stream",
      buffer: Buffer.alloc(80, 1),
    });
    assert.equal(mismatch.status, 400);
    assert.equal(mismatch.json.error || mismatch.json.code, "size_mismatch");

    const halfSize = await callTool(leader, 31, "a2a_prepare_upload", {
      name: "half.bin",
      size: 0.5,
    });
    assert.equal(halfSize.result.isError, true);
    assert.equal(content(halfSize).error, "invalid_size");

    // 仅带 X-File-Id 完成上传时，保留 prepare 登记的文件名与 MIME
    const ipaBuf = Buffer.from("ipa-bytes-keep-name");
    const ipaPrep = await callTool(leader, 40, "a2a_prepare_upload", {
      name: "signed-app.ipa",
      size: ipaBuf.byteLength,
      mime: "application/x-itunes-ipa",
    });
    assert.equal(ipaPrep.result.isError, false, `prepare ipa 失败: ${JSON.stringify(content(ipaPrep))}`);
    const ipaId = content(ipaPrep).file.id;
    const ipaOnlyId = await postRawFile(rt.url, leaderCreated.token, {
      fileId: ipaId,
      buffer: ipaBuf,
    });
    assert.equal(ipaOnlyId.status, 201, `仅 X-File-Id 补传失败: ${JSON.stringify(ipaOnlyId.json)}`);
    assert.equal(ipaOnlyId.json.file.name, "signed-app.ipa");
    assert.equal(ipaOnlyId.json.file.mime, "application/x-itunes-ipa");
    const ipaMeta = await leader.get(`/api/v1/files/${ipaId}/meta`);
    assert.equal(ipaMeta.file.name, "signed-app.ipa");
    assert.equal(ipaMeta.file.mime, "application/x-itunes-ipa");

    // 未参与的 leader-b 读或派单引用 leader-a 的占位：403，而不是 409
    const secretBuf = Buffer.from("pending-secret");
    const secretPrep = await callTool(leader, 50, "a2a_prepare_upload", {
      name: "secret.bin",
      size: secretBuf.byteLength,
      mime: "application/octet-stream",
    });
    const secretFile = content(secretPrep).file;
    const outsiderPendingRead = await callTool(leaderB, 51, "a2a_read_file", { uri: secretFile.uri });
    assert.equal(outsiderPendingRead.result.isError, true);
    assert.equal(content(outsiderPendingRead).error, "forbidden");
    const outsiderPendingDispatch = await callTool(leaderB, 52, "a2a_dispatch_task", {
      to: "gemini",
      title: "越权引用占位",
      input_text: "no",
      attachments: [secretFile.uri],
    });
    assert.equal(outsiderPendingDispatch.result.isError, true);
    assert.equal(content(outsiderPendingDispatch).error, "file_forbidden");

    const ownerPendingGet = await fetch(`${rt.url}/api/v1/files/${secretFile.id}`, {
      headers: { Authorization: `Bearer ${leaderCreated.token}` },
    });
    const ownerPendingGetJson = await ownerPendingGet.json().catch(() => ({}));
    assert.equal(ownerPendingGet.status, 409);
    assert.equal(ownerPendingGetJson.error || ownerPendingGetJson.code, "file_upload_pending");
    const outsiderPendingGet = await fetch(`${rt.url}/api/v1/files/${secretFile.id}`, {
      headers: { Authorization: `Bearer ${leaderBCreated.token}` },
    });
    const outsiderPendingGetJson = await outsiderPendingGet.json().catch(() => ({}));
    assert.equal(outsiderPendingGet.status, 403);
    assert.equal(outsiderPendingGetJson.error || outsiderPendingGetJson.code, "forbidden");
    const pendingMetaOk = await leader.get(`/api/v1/files/${secretFile.id}/meta`);
    assert.equal(pendingMetaOk.file.pending, true);
    assert.equal(pendingMetaOk.file.id, secretFile.id);

    // 过期占位补传被拒并清理（插庄过期时间，不真睡 TTL）
    const expiredBuf = Buffer.from("expired-placeholder");
    const expiredPrep = await callTool(leader, 60, "a2a_prepare_upload", {
      name: "expired.bin",
      size: expiredBuf.byteLength,
    });
    const expiredId = content(expiredPrep).file.id;
    rt.store.db.prepare("UPDATE files SET expires_at = ? WHERE id = ?").run(Date.now() - 1000, expiredId);
    const expiredUpload = await postRawFile(rt.url, leaderCreated.token, {
      fileId: expiredId,
      name: "expired.bin",
      mime: "application/octet-stream",
      buffer: expiredBuf,
    });
    assert.equal(expiredUpload.status, 404);
    assert.equal(expiredUpload.json.error || expiredUpload.json.code, "expired");
    assert.equal(rt.store.db.prepare("SELECT id FROM files WHERE id = ?").get(expiredId), undefined);

    // ?file_id= 与 JSON file_id 两路均可定位占位并完成上传
    const queryBuf = Buffer.from("via-query-file-id");
    const queryPrep = await callTool(leader, 70, "a2a_prepare_upload", {
      name: "via-query.bin",
      size: queryBuf.byteLength,
      mime: "text/plain",
    });
    const queryId = content(queryPrep).file.id;
    const queryResp = await fetch(`${rt.url}/api/v1/files?file_id=${queryId}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${leaderCreated.token}`,
        "Content-Type": "application/octet-stream",
      },
      body: queryBuf,
    });
    const queryJson = await queryResp.json().catch(() => ({}));
    assert.equal(queryResp.status, 201, `?file_id= 补传失败: ${JSON.stringify(queryJson)}`);
    assert.equal(queryJson.file.id, queryId);
    assert.equal(queryJson.file.name, "via-query.bin");
    assert.equal(queryJson.file.mime, "text/plain");

    const jsonBuf = Buffer.from("via-json-file-id");
    const jsonPrep = await callTool(leader, 71, "a2a_prepare_upload", {
      name: "via-json.bin",
      size: jsonBuf.byteLength,
      mime: "text/plain; charset=utf-8",
    });
    const jsonId = content(jsonPrep).file.id;
    const jsonResp = await fetch(`${rt.url}/api/v1/files`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${leaderCreated.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        file_id: jsonId,
        content_base64: jsonBuf.toString("base64"),
      }),
    });
    const jsonBody = await jsonResp.json().catch(() => ({}));
    assert.equal(jsonResp.status, 201, `JSON file_id 补传失败: ${JSON.stringify(jsonBody)}`);
    assert.equal(jsonBody.file.id, jsonId);
    assert.equal(jsonBody.file.name, "via-json.bin");
    assert.equal(jsonBody.file.mime, "text/plain; charset=utf-8");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
