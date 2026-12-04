import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { pruneLocalArtifacts } from "../src/core/retention.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;

function setMtimeDaysAgo(targetPath, daysAgo, nowMs) {
  const ts = new Date(nowMs - daysAgo * DAY_MS);
  fs.utimesSync(targetPath, ts, ts);
}

test("pruneLocalArtifacts: 清理过期 runs/sessions（保护活跃任务）并安全轮转 daemon.log", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-retention-"));
  const nowMs = Date.now();
  try {
    const expiredRun = path.join(dir, "runs", "tsk_expired");
    const activeOldRun = path.join(dir, "runs", "tsk_active_long");
    const freshRun = path.join(dir, "runs", "tsk_fresh");
    fs.mkdirSync(expiredRun, { recursive: true });
    fs.mkdirSync(activeOldRun, { recursive: true });
    fs.mkdirSync(freshRun, { recursive: true });
    fs.writeFileSync(path.join(expiredRun, "prompt.txt"), "old");
    fs.writeFileSync(path.join(activeOldRun, "prompt.txt"), "running");
    fs.writeFileSync(path.join(freshRun, "prompt.txt"), "fresh");
    setMtimeDaysAgo(expiredRun, 10, nowMs);
    setMtimeDaysAgo(activeOldRun, 15, nowMs);
    setMtimeDaysAgo(freshRun, 2, nowMs);

    const sessionsDir = path.join(dir, "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const oldSess = path.join(sessionsDir, "ctx_old__claude.json");
    const freshSess = path.join(sessionsDir, "ctx_fresh__claude.json");
    fs.writeFileSync(oldSess, "{}");
    fs.writeFileSync(freshSess, "{}");
    setMtimeDaysAgo(oldSess, 35, nowMs);
    setMtimeDaysAgo(freshSess, 5, nowMs);

    const logPath = path.join(dir, "daemon.log");
    const backupLog = path.join(dir, "daemon.log.1");
    fs.writeFileSync(backupLog, "previous-backup");
    fs.writeFileSync(logPath, "x".repeat(2048));

    const res = pruneLocalArtifacts(dir, {
      runsMaxAgeDays: 7,
      sessionsMaxAgeDays: 30,
      activeTaskIds: new Set(["tsk_active_long"]),
      logMaxBytes: 1024,
      nowMs,
    });

    assert.equal(res.removedRuns, 1);
    assert.equal(res.removedSessions, 1);
    assert.equal(res.rotatedLog, true);

    assert.equal(fs.existsSync(expiredRun), false, "过期历史 runs 目录应被删除");
    assert.equal(fs.existsSync(activeOldRun), true, "活跃任务即使 mtime 较老也不得误删");
    assert.equal(fs.existsSync(freshRun), true, "未过期 runs 目录应保留");
    assert.equal(fs.existsSync(oldSess), false, "过期 session 缓存应被删除");
    assert.equal(fs.existsSync(freshSess), true, "未过期 session 缓存应保留");

    assert.equal(fs.readFileSync(backupLog, "utf8"), "x".repeat(2048), "daemon.log.1 应覆盖为刚轮转的日志内容");
    assert.equal(fs.statSync(logPath).size, 0, "当前 daemon.log 应被原地截断为 0 字节");

    // 小于阈值的日志不再重复轮转
    fs.writeFileSync(logPath, "small");
    const res2 = pruneLocalArtifacts(dir, { logMaxBytes: 1024, nowMs });
    assert.equal(res2.rotatedLog, false);
    assert.equal(fs.readFileSync(logPath, "utf8"), "small");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("DeviceDaemon: 启动时自动执行本地过期 runs 清理", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-dd-prune-"));
  const nowMs = Date.now();
  try {
    const expiredRun = path.join(dir, "runs", "tsk_old_dd");
    fs.mkdirSync(expiredRun, { recursive: true });
    setMtimeDaysAgo(expiredRun, 10, nowMs);

    const daemon = new DeviceDaemon({
      configDir: dir,
      deviceId: "prune-box",
      hubUrl: "http://127.0.0.1:9",
      logger: { log() {}, warn() {}, error() {} },
      client: {
        async syncDevice() {
          return { ok: true };
        },
        async pollDevice(_id, { signal } = {}) {
          return new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        },
      },
    });

    const loop = daemon.start();
    await new Promise((r) => setTimeout(r, 40));
    await daemon.stop({ graceMs: 100 });
    await loop;

    assert.equal(fs.existsSync(expiredRun), false, "DeviceDaemon 启动时应自动清理过期 runs 目录");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
