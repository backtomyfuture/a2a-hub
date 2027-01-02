import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import test from "node:test";
import { HubStore } from "../src/store/db.mjs";
import { FileStore } from "../src/store/files.mjs";

function setup() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "a6-recovery-"));
}

test("异常退出后只清理有标记的未提交写入，保留未知文件和已提交附件", (t) => {
  const dir = setup();
  const code = `import { HubStore } from './src/store/db.mjs'; import { FileStore } from './src/store/files.mjs'; import path from 'node:path'; import fs from 'node:fs'; const d=process.argv[1]; const s=new HubStore(path.join(d,'hub.db')); const f=new FileStore(s,d); const kept=f.put({buffer:'kept'}); const orphan=f.stageBlob({buffer:'orphan'}); fs.writeSync(1, JSON.stringify({kept:kept.id,orphan:orphan.id})); process.kill(process.pid, 'SIGKILL');`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', code, dir], { cwd: process.cwd(), encoding: 'utf8' });
  assert.ifError(child.error);
  // Windows 的 TerminateProcess 只返回退出码，不能回传 POSIX 信号。
  if (process.platform === "win32" && !child.signal) assert.equal(child.status, 1, child.stderr);
  else assert.equal(child.signal, "SIGKILL", child.stderr);
  const { kept, orphan } = JSON.parse(child.stdout);
  const unknown = path.join(dir, 'files', 'blobs', 'unknown');
  fs.writeFileSync(unknown, 'unknown');
  const db = new HubStore(path.join(dir, 'hub.db'));
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const files = new FileStore(db, dir);
  assert.equal(files.readBuffer(kept).buffer.toString(), 'kept');
  assert.equal(fs.existsSync(files._blobPath(orphan)), false);
  assert.equal(fs.readFileSync(unknown, 'utf8'), 'unknown');
});

test("慢流不会阻塞其他上传，第二个 FileStore 不回收活跃写入", async (t) => {
  const dir = setup();
  const db = new HubStore(path.join(dir, 'hub.db'));
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const first = new FileStore(db, dir, { quotaBytes: 20 });
  const slow = new PassThrough();
  const pending = first.putFromStream(slow);
  slow.write('x');
  await new Promise(r => setImmediate(r));
  const second = new FileStore(db, dir, { quotaBytes: 20 });
  const fast = await Promise.race([second.putFromStream(Readable.from(['fast'])), new Promise((_, reject) => setTimeout(() => reject(new Error('被慢流阻塞')), 1000))]);
  slow.end('y');
  const result = await pending;
  assert.equal(first.readBuffer(fast.id).buffer.toString(), 'fast');
  assert.equal(first.readBuffer(result.id).buffer.toString(), 'xy');
});

test("写入流异步错误会中断等待中的输入并释放配额", async (t) => {
  const dir = setup();
  const db = new HubStore(path.join(dir, 'hub.db'));
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const files = new FileStore(db, dir, { quotaBytes: 10 });
  const input = new PassThrough();
  const create = fs.createWriteStream;
  t.mock.method(fs, 'createWriteStream', (...args) => {
    const stream = create(...args);
    setImmediate(() => stream.destroy(new Error('模拟磁盘写入失败')));
    return stream;
  });
  await assert.rejects(Promise.race([files.putFromStream(input), new Promise((_, reject) => setTimeout(() => reject(new Error('上传挂起')), 1000))]), /模拟磁盘写入失败/);
  t.mock.restoreAll();
  assert.equal(files.put({ buffer: '1234567890' }).size, 10);
});

test("恢复不会跟随被替换的 Blob 子目录符号链接", (t) => {
  const dir = setup();
  const external = fs.mkdtempSync(path.join(os.tmpdir(), 'a6-external-'));
  t.after(() => fs.rmSync(external, { recursive: true, force: true }));
  const db = new HubStore(path.join(dir, 'hub.db'));
  const files = new FileStore(db, dir);
  const staged = files.stageBlob({ buffer: 'orphan' });
  const subdir = path.dirname(staged.dest);
  fs.unlinkSync(staged.dest);
  fs.rmdirSync(subdir);
  fs.writeFileSync(path.join(external, staged.id), 'untouched');
  fs.symlinkSync(external, subdir, process.platform === "win32" ? "junction" : "dir");
  db.close();
  const reopened = new HubStore(path.join(dir, 'hub.db'));
  t.after(() => { reopened.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  new FileStore(reopened, dir);
  assert.equal(fs.readFileSync(path.join(external, staged.id), 'utf8'), 'untouched');
});
