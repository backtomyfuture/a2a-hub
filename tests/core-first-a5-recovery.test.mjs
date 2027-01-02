import { pairTestDevice } from "./pair-fixture.mjs";
// #75 A5 异常功能回归：归档防覆盖、源附件缺失/损坏、空目录恢复、二次迁移一致性。只用临时目录与合成数据。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";

const AH = fileURLToPath(new URL("../bin/ah.mjs", import.meta.url));
const OWNER_TOKEN = "a5r_owner_token";
const DEVICE_ID = "a5r-box";
const ATTACHMENT_NAME = "a5r-handoff.md";
const PAYLOAD = Buffer.from("a5r 合成附件内容\n".repeat(30));
const silent = { log() {}, info() {}, warn() {}, error() {} };

const BUSINESS_SQL = {
  tasks: "SELECT id, context_id, title, input_text, to_agent_id, state, receipt_json, run_id, step_index FROM tasks ORDER BY id",
  messages: "SELECT id, task_id, context_id, from_node, kind, body FROM messages ORDER BY id",
  files: "SELECT id, name, mime, size, sha256 FROM files ORDER BY id",
  links: "SELECT file_id, task_id, context_id FROM file_links ORDER BY file_id, task_id",
  workflows: "SELECT id, context_id, title, goal_text, status, current_step_index, steps_json FROM workflow_runs ORDER BY id",
  schedules: "SELECT id, agent_id, name, driver, cron_expr, timezone, enabled, task_template_json FROM schedules ORDER BY agent_id, id",
  agents: "SELECT id, name, enabled FROM agents ORDER BY id",
};

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");
const blobPath = (dir, id) => path.join(dir, "files", "blobs", id.slice(0, 2), id);

function mkTmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-a5r-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// 隔离 HOME/TMPDIR 与 AH_*、代理变量，确保不触碰真实用户配置。
function cli(root, args) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^AH_|proxy|^NODE_USE_ENV_PROXY$|^T3CODE_HOME$/i.test(k)) continue;
    env[k] = v;
  }
  const home = path.join(root, "home");
  const tmp = path.join(root, "tmp");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(tmp, { recursive: true });
  Object.assign(env, { HOME: home, USERPROFILE: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp });
  const r = spawnSync(process.execPath, [AH, ...args], { cwd: root, env, encoding: "utf8", timeout: 60_000 });
  return { status: r.status, out: `${r.stdout || ""}${r.stderr || ""}` };
}

function ok(root, args) {
  const r = cli(root, args);
  assert.equal(r.status, 0, `ah ${args.join(" ")} 应成功：\n${r.out}`);
  return r;
}

function rejected(root, args) {
  const r = cli(root, args);
  assert.notEqual(r.status, null, `ah ${args[0]} 超时或被杀死`);
  assert.notEqual(r.status, 0, `ah ${args.join(" ")} 应失败：\n${r.out}`);
  assert.doesNotMatch(r.out, /未知命令|unknown command/i, "应是业务拒绝，而不是命令不存在");
  return r;
}

function readBusiness(dir) {
  const db = new DatabaseSync(path.join(dir, "hub.db"), { readOnly: true });
  try {
    return Object.fromEntries(
      Object.entries(BUSINESS_SQL).map(([k, sql]) => [k, db.prepare(sql).all().map((row) => ({ ...row }))])
    );
  } finally {
    db.close();
  }
}

// 经真实 HTTP 接口造数后停机：一个排队任务带附件，外加协作流与定时。
async function buildSource(t) {
  const root = mkTmp(t);
  const srcDir = path.join(root, "src-hub");
  fs.mkdirSync(srcDir);
  const rt = await startHubRuntime({
    configDir: srcDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: OWNER_TOKEN },
    withDeviceDaemon: false,
    logger: silent,
  });
  let fileId;
  try {
    const owner = new GatewayClient(rt.url, { token: OWNER_TOKEN });
    const reg = await pairTestDevice(owner, { id: DEVICE_ID, name: "A5R" });
    await new GatewayClient(rt.url, { token: reg.token }).syncDevice(DEVICE_ID, [{ key: "claude", name: "Claude" }]);
    const to = `${DEVICE_ID}--claude`;
    const task = (await owner.dispatchTask({ to, title: "with file", input_text: "synthetic input" })).tasks[0];
    const uploaded = await owner.uploadFile({
      buffer: PAYLOAD, name: ATTACHMENT_NAME, mime: "text/markdown", taskId: task.id,
    });
    fileId = (uploaded.file || uploaded).id;
    await owner.startWorkflow({
      title: "a5r flow", goal_text: "synthetic goal",
      steps: [{ name: "one", to, instruction: "step one" }, { name: "two", to, instruction: "step two" }],
    });
    await owner.upsertHubSchedule("a5r-sched", {
      name: "a5r schedule", to, input_text: "scheduled work", cron_expr: "0 3 * * *", enabled: true,
    });
  } finally {
    await rt.stop();
  }
  assert.equal(sha256(fs.readFileSync(blobPath(srcDir, fileId))), sha256(PAYLOAD));
  return { root, srcDir, fileId };
}

function assertNoResidue(root) {
  const tmp = path.join(root, "tmp");
  assert.deepEqual(fs.existsSync(tmp) ? fs.readdirSync(tmp) : [], [], "TMPDIR 不应残留暂存数据");
}

test("同名归档与非常规输出路径：拒绝写入且原内容不变", async (t) => {
  const src = await buildSource(t);
  const archive = path.join(src.root, "backup.tar.gz");
  ok(src.root, ["export", "--config", src.srcDir, "--out", archive]);
  const original = fs.readFileSync(archive);
  rejected(src.root, ["export", "--config", src.srcDir, "--out", archive]);
  assert.deepEqual(fs.readFileSync(archive), original, "已有归档不得被覆盖");

  const foreign = path.join(src.root, "notes.tar.gz");
  fs.writeFileSync(foreign, "not ours");
  rejected(src.root, ["export", "--config", src.srcDir, "--out", foreign]);
  assert.equal(fs.readFileSync(foreign, "utf8"), "not ours");

  const dirOut = path.join(src.root, "dir.tar.gz");
  fs.mkdirSync(dirOut);
  rejected(src.root, ["export", "--config", src.srcDir, "--out", dirOut]);
  assert.deepEqual(fs.readdirSync(dirOut), []);

  if (process.platform !== "win32") {
    const link = path.join(src.root, "link.tar.gz");
    const pointee = path.join(src.root, "pointee");
    fs.symlinkSync(pointee, link);
    rejected(src.root, ["export", "--config", src.srcDir, "--out", link]);
    assert.equal(fs.existsSync(pointee), false, "不得经悬空符号链接写出");
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  }
  assertNoResidue(src.root);
});

test("源目录不存在或没有数据库：失败且不创建任何东西", async (t) => {
  const root = mkTmp(t);
  const missing = path.join(root, "nope");
  const empty = path.join(root, "empty");
  fs.mkdirSync(empty);
  for (const dir of [missing, empty]) {
    const out = path.join(root, `${path.basename(dir)}.tar.gz`);
    rejected(root, ["export", "--config", dir, "--out", out]);
    assert.equal(fs.existsSync(out), false);
  }
  assert.equal(fs.existsSync(missing), false);
  assert.equal(fs.existsSync(path.join(empty, "hub.db")), false);
});

test("源附件缺失：拒绝导出并指明缺失附件，不留残缺归档", async (t) => {
  const src = await buildSource(t);
  fs.unlinkSync(blobPath(src.srcDir, src.fileId));
  const before = readBusiness(src.srcDir);
  const archive = path.join(src.root, "missing.tar.gz");
  const r = rejected(src.root, ["export", "--config", src.srcDir, "--out", archive]);
  assert.ok(r.out.includes(src.fileId), "应明确指出缺失的附件 ID");
  assert.deepEqual(readBusiness(src.srcDir), before, "源库附件记录不得被清掉");
  assert.equal(fs.existsSync(archive), false);
  assertNoResidue(src.root);
});

test("源附件损坏：导出失败且不留归档；修复后同一路径可导出", async (t) => {
  const src = await buildSource(t);
  const blob = blobPath(src.srcDir, src.fileId);
  const flipped = Buffer.from(PAYLOAD);
  flipped[0] ^= 0x01;
  const archive = path.join(src.root, "corrupt.tar.gz");

  for (const [label, bytes] of [["等长篡改", flipped], ["截断", PAYLOAD.subarray(0, 10)], ["清空", Buffer.alloc(0)]]) {
    fs.writeFileSync(blob, bytes);
    rejected(src.root, ["export", "--config", src.srcDir, "--out", archive]);
    assert.equal(fs.existsSync(archive), false, `${label}后不应留下归档`);
    assert.deepEqual(fs.readFileSync(blob), Buffer.from(bytes), "导出不得改写源附件");
    assertNoResidue(src.root);
  }

  fs.writeFileSync(blob, PAYLOAD);
  ok(src.root, ["export", "--config", src.srcDir, "--out", archive]);
  ok(src.root, ["verify-export", "--from", archive]);
});

test("恢复到已有空目录后再次迁移：业务数据与附件逐项一致", async (t) => {
  const src = await buildSource(t);
  const first = path.join(src.root, "first.tar.gz");
  ok(src.root, ["export", "--config", src.srcDir, "--out", first]);

  const destA = path.join(src.root, "restore-a");
  fs.mkdirSync(destA);
  ok(src.root, ["restore", "--config", destA, "--from", first]);
  const a = readBusiness(destA);
  for (const key of ["tasks", "messages", "files", "links", "workflows", "schedules", "agents"]) {
    assert.ok(a[key].length > 0, `${key} 恢复后不应为空`);
  }
  assert.equal(sha256(fs.readFileSync(blobPath(destA, src.fileId))), sha256(PAYLOAD));

  const second = path.join(src.root, "second.tar.gz");
  ok(src.root, ["export", "--config", destA, "--out", second]);
  ok(src.root, ["verify-export", "--from", second]);
  const destB = path.join(src.root, "restore-b");
  fs.mkdirSync(destB);
  ok(src.root, ["restore", "--config", destB, "--from", second]);

  assert.deepEqual(readBusiness(destB), a);
  assert.equal(sha256(fs.readFileSync(blobPath(destB, src.fileId))), sha256(PAYLOAD));
  assertNoResidue(src.root);
});

test("归档不存在或目标是文件/符号链接：恢复失败且无副作用", async (t) => {
  const src = await buildSource(t);
  const archive = path.join(src.root, "backup.tar.gz");
  ok(src.root, ["export", "--config", src.srcDir, "--out", archive]);

  const nested = path.join(src.root, "deep");
  rejected(src.root, ["restore", "--config", path.join(nested, "a", "b"), "--from", path.join(src.root, "absent.tar.gz")]);
  assert.equal(fs.existsSync(nested), false, "归档缺失时不应创建父目录");

  const file = path.join(src.root, "a-file");
  fs.writeFileSync(file, "keep");
  rejected(src.root, ["restore", "--config", file, "--from", archive]);
  assert.equal(fs.readFileSync(file, "utf8"), "keep");

  if (process.platform !== "win32") {
    const real = path.join(src.root, "real-empty");
    const link = path.join(src.root, "link-dir");
    fs.mkdirSync(real);
    fs.symlinkSync(real, link);
    rejected(src.root, ["restore", "--config", link, "--from", archive]);
    assert.deepEqual(fs.readdirSync(real), []);
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  }
  assert.deepEqual(fs.readdirSync(src.root).filter((n) => n.startsWith(".ah-restore-stage-")), []);
});


test("迁移保留 HTTP 检查去重历史，同时清除设备凭据", async (t) => {
  const src = await buildSource(t);
  const db = new DatabaseSync(path.join(src.srcDir, "hub.db"));
  const row = db.prepare("SELECT task_template_json FROM schedules WHERE id = ?").get("a5r-sched");
  const template = JSON.parse(row.task_template_json);
  template.params = { ...(template.params || {}), _seen_ids: ["historical-1", "historical-2"] };
  db.prepare("UPDATE schedules SET task_template_json = ? WHERE id = ?").run(JSON.stringify(template), "a5r-sched");
  db.close();
  const archive = path.join(src.root, "seen.tar.gz");
  const dest = path.join(src.root, "seen-restored");
  ok(src.root, ["export", "--config", src.srcDir, "--out", archive]);
  ok(src.root, ["restore", "--config", dest, "--from", archive]);
  const restored = new DatabaseSync(path.join(dest, "hub.db"), { readOnly: true });
  try {
    const schedule = restored.prepare("SELECT enabled, task_template_json FROM schedules WHERE id = ?").get("a5r-sched");
    assert.equal(schedule.enabled, 0);
    assert.deepEqual(JSON.parse(schedule.task_template_json).params._seen_ids, ["historical-1", "historical-2"]);
    const device = restored.prepare("SELECT token_hash, enabled FROM devices WHERE id = ?").get(DEVICE_ID);
    assert.equal(device.token_hash, null);
    assert.equal(device.enabled, 0);
  } finally { restored.close(); }
});
