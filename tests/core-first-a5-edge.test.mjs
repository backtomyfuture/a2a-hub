import { pairTestDevice } from "./join-fixture.mjs";
// #75 A5 独立回归：导出、校验、恢复的异常场景。经由 export.mjs 内部库与 HTTP 黑盒验证，全部使用临时目录和合成样本。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import zlib from "node:zlib";

import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import {
  exportHubToArchive,
  restoreExportArchiveToDir,
  verifyExportArchive,
} from "../src/core/export.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";

const OWNER_TOKEN = "a5_owner_tok_SENTINEL";
const DEVICE_ID = "a5-box";
const PAYLOAD = "ATTACHMENT-PAYLOAD-a5 附件内容\n".repeat(20);
const silent = { log() {}, info() {}, warn() {}, error() {} };

// 旧配置中的敏感值，归档与恢复目录里都不允许出现。
const CONFIG_SENTINELS = [
  OWNER_TOKEN,
  "SENTINEL_APP_ENV_BARK",
  "SENTINEL_CONFIG_PUBLIC_URL",
  "SENTINEL_WORKER_COMMAND",
  "SENTINEL_SERVER_SECRET",
  "SENTINEL_T3_ACCESS",
  "SENTINEL_WEBHOOK_SECRET",
  "SENTINEL_OAUTH_ACCESS",
  "SENTINEL_OAUTH_REFRESH",
];

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

function mkTmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-a5-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function tmpRootFor(root) {
  const tmp = path.join(root, "tmp");
  fs.mkdirSync(tmp, { recursive: true });
  return tmp;
}

async function runExportLib(root, args) {
  const getFlag = (name) => {
    const idx = args.indexOf(name);
    return idx >= 0 ? args[idx + 1] : "";
  };
  const tmp = tmpRootFor(root);
  const cmd = args[0];
  if (cmd === "export") {
    return await exportHubToArchive({
      configDir: getFlag("--config"),
      outputPath: getFlag("--out"),
      stagingRoot: tmp,
    });
  }
  if (cmd === "restore") {
    return await restoreExportArchiveToDir(getFlag("--from"), getFlag("--config"));
  }
  if (cmd === "verify-export") {
    return await verifyExportArchive(getFlag("--from"));
  }
  throw new Error(`未知操作: ${cmd}`);
}

async function ok(root, args) {
  return await runExportLib(root, args);
}

async function rejected(root, args) {
  await assert.rejects(() => runExportLib(root, args), `操作 ${args.join(" ")} 应失败`);
}

// 目录内全部条目与内容摘要，用于判断“未改动”和“无残留”。
function snapshotDir(dir, { skip = [] } = {}) {
  if (!fs.existsSync(dir)) return null;
  const out = {};
  for (const rel of fs.readdirSync(dir, { recursive: true }).map(String).sort()) {
    if (skip.some((s) => rel === s || rel.startsWith(`${s}${path.sep}`))) continue;
    const full = path.join(dir, rel);
    out[rel] = fs.statSync(full).isFile() ? sha256(fs.readFileSync(full)) : "dir";
  }
  return out;
}

function allBytes(dir) {
  return Buffer.concat(
    fs.readdirSync(dir, { recursive: true }).map((rel) => {
      const full = path.join(dir, String(rel));
      return fs.statSync(full).isFile() ? fs.readFileSync(full) : Buffer.alloc(0);
    })
  );
}

function makeDaemon(rt, devDir, token, calls) {
  return new DeviceDaemon({
    configDir: devDir,
    deviceId: DEVICE_ID,
    hubUrl: rt.url,
    token,
    runner: async (command) => {
      calls.push(command);
      return { code: 0, stdout: JSON.stringify({ result: "OK", session_id: "sess_a5" }), stderr: "" };
    },
    pollTimeoutSec: 1,
    heartbeatIntervalMs: 25,
    configWatchIntervalMs: 0,
    modelProbeIntervalMs: 0,
    manageLocalRetention: false,
    logger: silent,
  });
}

async function drain(daemon) {
  await daemon.runOnce();
  await Promise.all([...daemon._activeTasks.values()]);
}

const startHub = (configDir, env = {}) =>
  startHubRuntime({ configDir, listen: "127.0.0.1:0", env, withDeviceDaemon: false, logger: silent });

// 只取业务字段，忽略游标、在线状态等运行期派生值。
function pickTask(task) {
  const { id, context_id, title, input_text, to_agent_id, state, receipt, attachments, run_id, step_index } = task;
  return {
    id, context_id, title, input_text, to_agent_id, state, run_id, step_index,
    receipt_text: receipt?.text ?? null,
    attachments: (attachments || []).map((a) => a.file_id || a.id || a.uri || a.name),
  };
}

const pickMessages = (detail) =>
  (detail.task.messages || detail.messages || []).map((m) => ({
    from: m.from_node, kind: m.kind, body: m.body,
  }));

function readBusiness(configDir, sql) {
  const db = new DatabaseSync(path.join(configDir, "hub.db"), { readOnly: true });
  try {
    return db.prepare(sql).all().map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

// 建一个停机后的源中台：已完成、在途、排队任务各一，附件、协作流、到期定时，以及各类应被剔除的凭据。
async function buildSource(t) {
  const root = mkTmp(t);
  const srcDir = path.join(root, "src-hub");
  const devDir = path.join(root, "src-dev");
  fs.mkdirSync(srcDir);
  fs.mkdirSync(devDir);
  fs.writeFileSync(
    path.join(devDir, "workers.json"),
    JSON.stringify([{ key: "claude", name: "Claude", command: "mock-claude {prompt}", approval_policy: "never" }]),
    { mode: 0o600 }
  );
  const secretFiles = {
    "app.env": `AH_API_TOKEN=${OWNER_TOKEN}\nAH_BARK_URL=https://bark.invalid/SENTINEL_APP_ENV_BARK\n`,
    "config.json": JSON.stringify({ mode: "hub", publicUrl: "https://SENTINEL_CONFIG_PUBLIC_URL.invalid" }),
    "workers.json": JSON.stringify([{ key: "x", name: "X", command: "SENTINEL_WORKER_COMMAND {prompt}" }]),
    "server.secret": "SENTINEL_SERVER_SECRET".padEnd(64, "0"),
    "t3-mcp-auth.json": JSON.stringify({ access_token: "SENTINEL_T3_ACCESS" }),
  };
  for (const [name, text] of Object.entries(secretFiles)) {
    fs.writeFileSync(path.join(srcDir, name), text, { mode: 0o600 });
  }

  const calls = [];
  const rt = await startHub(srcDir, { AH_API_TOKEN: OWNER_TOKEN });
  let daemon;
  const src = { root, srcDir, devDir, calls, tasks: {} };
  try {
    const owner = new GatewayClient(rt.url, { token: OWNER_TOKEN });
    const reg = await pairTestDevice(owner, { id: DEVICE_ID, name: "A5", max_concurrent: 4 });
    src.deviceToken = reg.token;
    daemon = makeDaemon(rt, devDir, reg.token, calls);
    await daemon.syncNow();
    const to = `${DEVICE_ID}--claude`;
    const dispatch = async (title, extra = {}) =>
      (await owner.dispatchTask({ to, title, input_text: `${title} input`, ...extra })).tasks[0];

    const done = await dispatch("done");
    await drain(daemon);
    const uploaded = await owner.uploadFile({
      buffer: Buffer.from(PAYLOAD), name: "handoff.md", mime: "text/markdown", taskId: done.id,
    });
    src.fileId = (uploaded.file || uploaded).id;

    const working = await dispatch("working");
    await daemon.client.claimTask(working.id);
    const queued = await dispatch("queued");

    const run = await owner.startWorkflow({
      title: "flow", goal_text: "flow goal",
      steps: [{ name: "one", to, instruction: "step one" }, { name: "two", to, instruction: "step two" }],
    });
    src.runId = run.run?.id || run.run_id || run.id;

    await owner.upsertHubSchedule("a5-sched", {
      name: "a5 schedule", to, input_text: "scheduled work", cron_expr: "*/30 * * * *", enabled: true,
    });

    for (const [key, task] of Object.entries({ done, working, queued })) {
      const detail = await owner.getTask(task.id);
      src.tasks[key] = { id: task.id, view: pickTask(detail.task), messages: pickMessages(detail) };
    }
    assert.equal(src.tasks.done.view.state, "completed");
    assert.equal(src.tasks.working.view.state, "working");
    assert.equal(calls.length, 1);
  } finally {
    await daemon?.stop({ graceMs: 0 });
    await rt.stop();
  }

  const db = new DatabaseSync(path.join(srcDir, "hub.db"));
  db.exec(`
    UPDATE agents SET webhook_secret = 'SENTINEL_WEBHOOK_SECRET';
    INSERT INTO oauth_clients (client_id, client_name, created_at) VALUES ('a5-client', 'a5', 1);
    INSERT INTO oauth_grants (id, client_id, actor_id, access_token_hash, refresh_token_hash, created_at, updated_at)
      VALUES ('a5-grant', 'a5-client', 'a5-ctl', 'SENTINEL_OAUTH_ACCESS', 'SENTINEL_OAUTH_REFRESH', 1, 1);
  `);
  src.deviceTokenHash = db.prepare("SELECT token_hash FROM devices WHERE id = ?").get(DEVICE_ID).token_hash;
  db.close();
  assert.ok(src.deviceTokenHash);

  src.sql = {
    workflows: "SELECT id, context_id, title, goal_text, status, current_step_index, steps_json FROM workflow_runs ORDER BY id",
    schedules: "SELECT id, agent_id, name, driver, cron_expr, timezone, task_template_json FROM schedules ORDER BY agent_id, id",
    tasks: "SELECT id, state FROM tasks ORDER BY id",
    messages: "SELECT id, task_id, from_node, kind, body FROM messages ORDER BY id",
    files: "SELECT id, name, size, sha256 FROM files ORDER BY id",
    links: "SELECT file_id, task_id, context_id FROM file_links ORDER BY file_id, task_id",
  };
  src.rows = Object.fromEntries(Object.entries(src.sql).map(([k, q]) => [k, readBusiness(srcDir, q)]));
  assert.ok(src.rows.workflows.length === 1 && src.rows.schedules.length === 1 && src.rows.files.length >= 1);
  return src;
}

async function exportArchive(src, name = "backup.tar.gz") {
  const archive = path.join(src.root, name);
  await ok(src.root, ["export", "--config", src.srcDir, "--out", archive]);
  assert.ok(fs.statSync(archive).size > 0, "归档文件应非空");
  return archive;
}

test("导出与校验：源数据不变，归档不含旧配置和任何凭据", async (t) => {
  const src = await buildSource(t);
  const configNames = ["app.env", "config.json", "workers.json", "server.secret", "t3-mcp-auth.json"];
  const before = Object.fromEntries(configNames.map((n) => [n, fs.readFileSync(path.join(src.srcDir, n), "utf8")]));

  const archive = await exportArchive(src);
  await ok(src.root, ["verify-export", "--from", archive]);

  for (const name of configNames) {
    assert.equal(fs.readFileSync(path.join(src.srcDir, name), "utf8"), before[name], `${name} 不应被导出改写`);
  }
  for (const [key, sql] of Object.entries(src.sql)) {
    assert.deepEqual(readBusiness(src.srcDir, sql), src.rows[key], `源库 ${key} 不应变化`);
  }
  const plain = zlib.gunzipSync(fs.readFileSync(archive));
  for (const secret of [...CONFIG_SENTINELS, src.deviceToken, src.deviceTokenHash]) {
    assert.equal(plain.includes(secret), false, `归档泄露了 ${secret}`);
  }
});

test("恢复到新目录：任务、消息、附件哈希、协作流和定时一致，凭据与旧配置不随迁", async (t) => {
  const src = await buildSource(t);
  const archive = await exportArchive(src);
  const dest = path.join(src.root, "restored");
  await ok(src.root, ["restore", "--config", dest, "--from", archive]);

  const restored = allBytes(dest);
  for (const secret of [...CONFIG_SENTINELS, src.deviceToken, src.deviceTokenHash]) {
    assert.equal(restored.includes(secret), false, `恢复目录出现旧凭据 ${secret}`);
  }
  assert.equal(fs.existsSync(path.join(dest, "t3-mcp-auth.json")), false);
  assert.equal(fs.existsSync(path.join(dest, "daemon.lock")), false);
  for (const key of ["tasks", "messages", "files", "links", "workflows", "schedules"]) {
    const rows = readBusiness(dest, src.sql[key]);
    if (key === "tasks") {
      // 在途任务允许被恢复流程改成待核对状态，但不能丢失。
      assert.deepEqual(rows.map((r) => r.id), src.rows.tasks.map((r) => r.id));
    } else if (key === "messages") {
      // 恢复流程可以追加说明消息，原消息必须逐条保留。
      for (const row of src.rows.messages) assert.ok(rows.some((r) => JSON.stringify(r) === JSON.stringify(row)), `消息丢失 ${row.id}`);
    } else if (key === "workflows") {
      assert.deepEqual(
        rows.map(({ status, ...r }) => r),
        src.rows.workflows.map(({ status, ...r }) => r)
      );
    } else {
      assert.deepEqual(rows, src.rows[key], `${key} 应一致`);
    }
  }

  const rt = await startHub(dest);
  // Windows 删除临时目录前必须释放 SQLite 文件，即使恢复断言失败也要关闭 Hub。
  try {
    const old = new GatewayClient(rt.url, { token: OWNER_TOKEN });
    await assert.rejects(old.listTasks(), (e) => e.status === 401);
    const oldDevice = new GatewayClient(rt.url, { token: src.deviceToken });
    await assert.rejects(oldDevice.claimTask(src.tasks.queued.id), (e) => e.status === 401);

    const appEnv = fs.readFileSync(path.join(dest, "app.env"), "utf8");
    const token = /^AH_API_TOKEN=["']?([^"'\n]+)/m.exec(appEnv)?.[1];
    assert.ok(token, "新实例应生成自己的机主口令");
    const owner = new GatewayClient(rt.url, { token });

    const done = await owner.getTask(src.tasks.done.id);
    assert.deepEqual(pickTask(done.task), src.tasks.done.view);
    const messages = pickMessages(done);
    for (const m of src.tasks.done.messages) {
      assert.ok(messages.some((x) => JSON.stringify(x) === JSON.stringify(m)), "已完成任务消息丢失");
    }
    const res = await fetch(`${rt.url}/api/v1/files/${src.fileId}`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200);
    assert.equal(sha256(Buffer.from(await res.arrayBuffer())), sha256(PAYLOAD));
  } finally {
    await rt.stop();
  }
});

test("恢复后接回同名电脑：在途、排队、协作流与到期定时都不自动执行", async (t) => {
  const src = await buildSource(t);
  const archive = await exportArchive(src);
  const dest = path.join(src.root, "restored");
  await ok(src.root, ["restore", "--config", dest, "--from", archive]);
  const taskIds = src.rows.tasks.map((r) => r.id);

  const env = { AH_API_TOKEN: "a5_new_owner" };
  const calls = [];
  for (let round = 1; round <= 2; round++) {
    const rt = await startHub(dest, env);
    let daemon;
    try {
      const owner = new GatewayClient(rt.url, { token: env.AH_API_TOKEN });
      const reg = await pairTestDevice(owner, { id: DEVICE_ID, name: "A5", rebind: true });
      daemon = makeDaemon(rt, src.devDir, reg.token, calls);
      await daemon.syncNow();
      await drain(daemon);

      // 租约过期回收与跨过多个触发点的定时扫描都不能带来新执行。
      rt.taskService.reclaimStale(Date.now() + 24 * 3600_000);
      assert.ok(rt.schedules, "运行时应暴露 schedules 以便验证到期扫描");
      await rt.schedules.tickAsync(Date.now() + 48 * 3600_000);
      await drain(daemon);
      await drain(daemon);
    } finally {
      await daemon?.stop({ graceMs: 0 });
      await rt.stop();
    }
    assert.deepEqual(calls, [], `第 ${round} 次启动后替身 Worker 不应执行`);
    assert.deepEqual(readBusiness(dest, src.sql.tasks).map((r) => r.id), taskIds, "不应生成新任务");
  }
  const states = new Map(readBusiness(dest, src.sql.tasks).map((r) => [r.id, r.state]));
  assert.equal(states.get(src.tasks.done.id), "completed");
});

test("已有目录拒绝恢复：内容逐字节不变", async (t) => {
  const src = await buildSource(t);
  const archive = await exportArchive(src);

  const occupied = path.join(src.root, "occupied");
  fs.mkdirSync(occupied);
  fs.writeFileSync(path.join(occupied, "keep.txt"), "user data");
  fs.writeFileSync(path.join(occupied, "hub.db"), "not a database");
  const before = snapshotDir(occupied);
  await rejected(src.root, ["restore", "--config", occupied, "--from", archive]);
  assert.deepEqual(snapshotDir(occupied), before);

  const sourceBefore = snapshotDir(src.srcDir);
  await rejected(src.root, ["restore", "--config", src.srcDir, "--from", archive]);
  assert.deepEqual(snapshotDir(src.srcDir), sourceBefore);

  const dest = path.join(src.root, "restored");
  await ok(src.root, ["restore", "--config", dest, "--from", archive]);
  const restoredBefore = snapshotDir(dest);
  await rejected(src.root, ["restore", "--config", dest, "--from", archive]);
  assert.deepEqual(snapshotDir(dest), restoredBefore);
});

test("损坏、截断或被篡改的归档：校验与恢复失败，不留目标目录和临时文件", async (t) => {
  const src = await buildSource(t);
  const archive = await exportArchive(src);
  const good = fs.readFileSync(archive);
  await ok(src.root, ["verify-export", "--from", archive]);

  const flipped = Buffer.from(good);
  flipped[Math.floor(flipped.length / 2)] ^= 0xff;
  const tampered = zlib.gunzipSync(good);
  const at = tampered.indexOf("ATTACHMENT-PAYLOAD-a5");
  assert.ok(at >= 0, "归档应包含附件内容");
  tampered[at] ^= 0x01;

  const cases = {
    empty: Buffer.alloc(0),
    garbage: Buffer.from("this is not an archive"),
    truncatedHead: good.subarray(0, 20),
    truncatedHalf: good.subarray(0, Math.floor(good.length / 2)),
    truncatedTail: good.subarray(0, good.length - 8),
    flipped,
    // gzip 自身校验仍然通过，只能靠清单哈希发现。
    tampered: zlib.gzipSync(tampered),
  };
  const workDir = path.join(src.root, "work");
  fs.mkdirSync(workDir);
  for (const [name, bytes] of Object.entries(cases)) {
    await t.test(name, async () => {
      const bad = path.join(src.root, `${name}.tar.gz`);
      fs.writeFileSync(bad, bytes);
      const dest = path.join(workDir, name);
      await rejected(src.root, ["verify-export", "--from", bad]);
      const rootBefore = fs.readdirSync(src.root).sort();
      await rejected(src.root, ["restore", "--config", dest, "--from", bad]);
      assert.equal(fs.existsSync(dest), false, "失败后不应留下目标目录");
      assert.deepEqual(fs.readdirSync(workDir), [], "目标旁不应留临时目录");
      assert.deepEqual(fs.readdirSync(src.root).sort(), rootBefore);
      assert.deepEqual(fs.readdirSync(path.join(src.root, "tmp")), [], "TMPDIR 不应残留");
    });
  }
});

test("守护进程运行中拒绝导出和向该目录恢复，停止后可导出", async (t) => {
  const src = await buildSource(t);
  const archive = await exportArchive(src);
  const lock = path.join(src.srcDir, "daemon.lock");
  // 测试进程本身是存活 PID，等价于持锁的守护进程。
  fs.writeFileSync(lock, String(process.pid), { mode: 0o600 });

  const out = path.join(src.root, "running.tar.gz");
  await rejected(src.root, ["export", "--config", src.srcDir, "--out", out]);
  assert.equal(fs.existsSync(out), false, "拒绝导出时不应留下归档");

  const running = path.join(src.root, "running-dest");
  fs.mkdirSync(running);
  fs.writeFileSync(path.join(running, "daemon.lock"), String(process.pid));
  const before = snapshotDir(running);
  await rejected(src.root, ["restore", "--config", running, "--from", archive]);
  assert.deepEqual(snapshotDir(running), before);

  assert.equal(fs.readFileSync(lock, "utf8"), String(process.pid), "不应移除他人的锁");
  fs.unlinkSync(lock);
  await ok(src.root, ["export", "--config", src.srcDir, "--out", out]);
});
