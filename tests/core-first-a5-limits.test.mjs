import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { writeTarGzArchive, extractTarGzArchive } from "../src/core/tar-gz.mjs";

test("归档写入和读取执行一致的大小与条目限制，失败不留下输出", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-a5-limits-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archive = path.join(dir, "archive.tar.gz");
  const entries = [{ name: "one", buffer: "1234" }, { name: "two", buffer: "56" }];
  await assert.rejects(writeTarGzArchive(archive, entries, { maxTotalBytes: 5 }), { code: "archive_too_large" });
  await assert.rejects(writeTarGzArchive(archive, entries, { maxEntries: 1 }), { code: "archive_too_many_entries" });
  assert.equal(fs.existsSync(archive), false);
  await writeTarGzArchive(archive, entries, { maxTotalBytes: 6, maxEntries: 2 });
  await assert.rejects(extractTarGzArchive(archive, path.join(dir, "bad-size"), { maxTotalBytes: 5 }), { code: "archive_too_large" });
  await assert.rejects(extractTarGzArchive(archive, path.join(dir, "bad-count"), { maxEntries: 1 }), { code: "archive_too_many_entries" });
  const extracted = await extractTarGzArchive(archive, path.join(dir, "ok"), { maxTotalBytes: 6, maxEntries: 2 });
  assert.equal(extracted.total_bytes, 6);
});
