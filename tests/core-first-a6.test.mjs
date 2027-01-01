import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { HubStore } from "../src/store/db.mjs";
import { FileStore } from "../src/store/files.mjs";
import { resolveOutboundPolicy, createOutboundFetch, createOutboundSender } from "../src/core/outbound-policy.mjs";

test("附件额度覆盖预留、并发、清理和重启", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-a6-"));
  let store = new HubStore(path.join(dir, "hub.db"));
  try {
    let files = new FileStore(store, dir, { quotaBytes: 10 });
    const staged = files.stageBlob({ buffer: Buffer.alloc(6) });
    assert.throws(() => files.put({ buffer: Buffer.alloc(5) }), /配额/);
    files.discardStagedBlob(staged);
    const file = await files.putFromStream(Readable.from([Buffer.alloc(6)]));
    assert.throws(() => files.put({ buffer: Buffer.alloc(5) }), /配额/);
    const loose = new FileStore(store, dir);
    assert.throws(() => loose.put({ buffer: Buffer.alloc(5) }), /配额/);
    store.close();
    store = new HubStore(path.join(dir, "hub.db"));
    files = new FileStore(store, dir, { quotaBytes: 10 });
    assert.throws(() => files.put({ buffer: Buffer.alloc(5) }), /配额/);
    files.delete(file.id);
    assert.equal(files.put({ buffer: Buffer.alloc(10) }).size, 10);
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("出站策略拒绝发送及限制公网 HTTPS", async () => {
  assert.throws(() => resolveOutboundPolicy("invalid"));
  await assert.rejects(createOutboundFetch("off", {})('https://example.invalid'), /禁用/);
  await assert.rejects(createOutboundSender("off")({}), /禁用/);
  await assert.rejects(createOutboundFetch("public-https", {})('http://127.0.0.1'), /HTTPS|https/);
});
