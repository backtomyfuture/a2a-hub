import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { startHubRuntime } from "../src/core/hub-runtime.mjs";

const TOKEN = "selfhost_upload_owner_token";

function upload(url, { body, contentLength, chunked = false } = {}) {
  const target = new URL("/api/v1/files", url);
  return new Promise((resolve, reject) => {
    const req = http.request(target, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        "Content-Type": "application/octet-stream",
        ...(contentLength === undefined ? {} : { "Content-Length": String(contentLength) }),
        ...(chunked ? { "Transfer-Encoding": "chunked" } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

test("自托管附件上传按存储层上限提前拒绝，413/507/503 错误响应仍为完整 JSON", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-selfhost-upload-"));
  const rt = await startHubRuntime({
    configDir: dir, listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: TOKEN, AH_NOTIFY_ON: "off" }, withDeviceDaemon: false,
  });
  try {
    rt.fileStore.maxFileBytes = 64;
    const accepted = await upload(rt.url, { body: Buffer.alloc(64), contentLength: 64 });
    assert.equal(accepted.status, 201);
    assert.equal(accepted.body.file.size, 64);

    const tooLarge = await upload(rt.url, { contentLength: 65 });
    assert.equal(tooLarge.status, 413);
    assert.equal(tooLarge.body.error, "payload_too_large");
    assert.match(tooLarge.headers.connection, /close/i);

    const chunked = await upload(rt.url, { body: Buffer.alloc(65), chunked: true });
    assert.equal(chunked.status, 413);
    assert.equal(chunked.body.error, "payload_too_large");

    const originalPut = rt.fileStore.putFromStream;
    try {
      for (const status of [507, 503]) {
        rt.fileStore.putFromStream = async () => {
          const err = new Error("暂时无法保存文件");
          err.statusCode = status;
          err.code = "storage_unavailable";
          throw err;
        };
        const blocked = await upload(rt.url, { contentLength: 50 });
        assert.equal(blocked.status, status);
        assert.equal(blocked.body.error, "storage_unavailable");
        assert.match(blocked.headers.connection, /close/i);
      }
    } finally {
      rt.fileStore.putFromStream = originalPut;
    }

    const health = await fetch(`${rt.url}/api/v1/health`);
    assert.equal(health.status, 200);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
