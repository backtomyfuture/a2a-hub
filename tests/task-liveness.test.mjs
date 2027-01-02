import { verifiedClaim } from "./claim-fixture.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { markHubReceipt, recordActiveWorker } from "../src/core/active-task.mjs";
import { taskHeartbeatIntervalMs, taskLivenessLeaseSec } from "../src/core/config.mjs";
import { buildPosixRestartSource } from "../src/cli/self-restart.mjs";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { runDetachedCommand } from "../src/core/proc.mjs";

test("task liveness: 租约只覆盖四个心跳间隔", () => {
  assert.equal(taskHeartbeatIntervalMs(), 30_000);
  assert.equal(taskLivenessLeaseSec(), 120);
});

test("task liveness: 没有 pid 时外部重启等到回执文件，而不是马上拉起", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-wait-receipt-"));
  const receipt = path.join(dir, "hub-receipt.ok");
  const marker = path.join(dir, "restarted");
  const source = buildPosixRestartSource({
    workerPid: 0,
    holdWithoutPid: true,
    receiptPath: receipt,
    graceMs: 200,
    maxWaitMs: 4000,
    execPath: process.execPath,
    commandParts: ["-e", `require("fs").writeFileSync(${JSON.stringify(marker)}, "ok")`],
  });
  const script = path.join(dir, "wait.mjs");
  fs.writeFileSync(script, source);
  const started = Date.now();
  const child = spawn(process.execPath, [script], { stdio: "ignore" });
  try {
    await new Promise((resolve) => setTimeout(resolve, 400));
    fs.writeFileSync(receipt, "");
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error("waiter timed out"));
      }, 8000);
      child.once("exit", (status) => {
        clearTimeout(timer);
        resolve(status);
      });
    });
    const elapsed = Date.now() - started;
    assert.equal(code, 0);
    assert.equal(fs.readFileSync(marker, "utf8"), "ok");
    assert.ok(elapsed >= 900, `应先等到回执再留宽限，实际 ${elapsed}ms`);
    assert.ok(elapsed < 3500, `不应把等待窗口等满，实际 ${elapsed}ms`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("DeviceDaemon: 执行时记下任务 pid，回执提交后留下标记，心跳租约是 120 秒", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-dd-lease-"));
  const heartbeats = [];
  const daemon = new DeviceDaemon({
    configDir: dir,
    deviceId: "mba",
    hubUrl: "http://127.0.0.1:9",
    token: "t",
    heartbeatIntervalMs: 25,
    logger: { log() {}, warn() {}, error() {} },
    client: {
      async heartbeat(id, body) {
        if (body?.verifyOnly) return verifiedClaim(id);
        heartbeats.push({ id, body });
      },
      async complete() {},
      async fail() { throw new Error("不应失败"); },
    },
    runner: async (_cmd, _stdin, _timeout, _cwd, _env, opts) => {
      opts.onSpawn({ pid: 2468 });
      await new Promise((r) => setTimeout(r, 45));
      return { code: 0, stdout: JSON.stringify({ result: "done" }), stderr: "" };
    },
  });
  daemon.workers = [{ key: "grok", name: "Grok", command: "grok -p {prompt}", approval_policy: "never", timeout_sec: 900 }];
  try {
    await daemon.executeTask({
      claim_token: "clm_fixture",
      id: "tsk_mac",
      to_agent_id: "mba--grok",
      context_id: "ctx_1",
      input_text: "ah update",
      timeout_sec: 900,
      messages: [],
    });
    assert.equal(heartbeats[0].body.leaseSec, 120);
    assert.equal(heartbeats[0].body.progress.stage, "running");
    const pidFile = path.join(dir, "runs", "tsk_mac", "worker.pid");
    assert.equal(fs.readFileSync(pidFile, "utf8").trim(), "2468");
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "active-tasks", "tsk_mac.json"), "utf8")).pid, 2468);
    assert.equal(fs.existsSync(path.join(dir, "runs", "tsk_mac", "hub-receipt.ok")), true);
    assert.equal(fs.existsSync(path.join(dir, "active-tasks", "tsk_mac.receipt")), true);
    assert.equal(recordActiveWorker({ pid: 0 }), false);
    assert.equal(markHubReceipt({}), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runDetachedCommand: onSpawn 能拿到子进程 pid", async () => {
  let seen = 0;
  const res = await runDetachedCommand(
    `${JSON.stringify(process.execPath)} -e "process.exit(0)"`,
    null,
    10,
    os.tmpdir(),
    null,
    { onSpawn(child) { seen = child.pid; } },
  );
  assert.equal(res.code, 0);
  assert.ok(seen > 0);
});
