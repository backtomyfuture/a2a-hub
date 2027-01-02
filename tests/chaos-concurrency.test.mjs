import { pairTestDevice } from "./pair-fixture.mjs";
import { verifiedClaim } from "./claim-fixture.mjs";
// 混沌并发、故障注入与事件循环稳定性测试集：
// 覆盖同上下文串行队列与租约压测、工作区读写锁与并发 Git Worktree 隔离、
// 陈旧 claim_token 围栏、热 Worker 强杀冷回退、饱和零自旋及高并发下事件循环延迟监控。

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { monitorEventLoopDelay } from "node:perf_hooks";
import zlib from "node:zlib";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { sleepAbortable } from "../src/client/task-runner.mjs";
import { saveWorkersJson } from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import {
  WorkspaceLockManager,
  acquireGitWorktree,
  releaseGitWorktree,
} from "../src/core/workspace.mjs";
import { hashToken } from "../src/store/db.mjs";

const mkTmp = (prefix = "ah-chaos-") => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function mintOAuthToken(store, actorId) {
  const client = store.createOAuthClient({
    clientName: `Chaos-${actorId}`,
    redirectUris: ["http://127.0.0.1:42999/cb"],
  });
  const now = Date.now();
  const tok = `ah_oa_${crypto.randomBytes(24).toString("base64url")}`;
  store.createOAuthGrant({
    clientId: client.client_id,
    clientName: `Chaos-${actorId}`,
    actorId,
    accessTokenHash: hashToken(tok),
    accessTokenExpiresAt: now + 3600_000,
    refreshTokenHash: hashToken(`ah_or_${crypto.randomBytes(24).toString("base64url")}`),
    refreshTokenExpiresAt: now + 86400_000,
    now,
  });
  return tok;
}

async function waitUntil(predicate, timeoutMs = 3000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await sleepAbortable(stepMs);
  }
  return false;
}

async function waitUntilDead(pid, timeoutMs = 2500) {
  return Boolean(
    await waitUntil(() => {
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      if (!alive) return true;
      if (process.platform === "linux") {
        try {
          const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
          const rparen = stat.lastIndexOf(")");
          if (rparen >= 0 && stat.slice(rparen + 2, rparen + 3) === "Z") return true;
        } catch {
          return true;
        }
      }
      return false;
    }, timeoutMs, 20)
  );
}

function httpGetRaw(urlStr, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: `${u.pathname}${u.search}`,
        method: "GET",
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

test("1. 同 (context_id, worker_key) 串行队列与租约压测：maxConcurrent=4 下严格串行、无掉 token、无早退租约", async () => {
  const hubDir = mkTmp("ah-chaos-serial-hub-");
  const devDir = mkTmp("ah-chaos-serial-dev-");
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "chaos_serial_tok" },
    withDeviceDaemon: false,
  });

  let daemon = null;
  let loopP = null;
  try {
    const owner = new GatewayClient(rt.url, { token: "chaos_serial_tok" });
    const devRes = await pairTestDevice(owner, {
      id: "chaos-dev",
      name: "Chaos Dev",
      max_concurrent: 4,
    });

    saveWorkersJson(devDir, [
      {
        key: "serial-w",
        name: "Serial Worker",
        platform: "generic",
        command: "mock-serial {prompt}",
        approval_policy: "never",
        enabled: true,
      },
    ]);

    let activeCount = 0;
    let maxOverlap = 0;
    const seenClaimTokens = new Set();

    daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "chaos-dev",
      hubUrl: rt.url,
      token: devRes.token,
      homeDir: devDir,
      maxConcurrent: 4,
      heartbeatIntervalMs: 80,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      runner: async (_cmd, _stdin, _timeout, _cwd, extraEnv) => {
        activeCount += 1;
        maxOverlap = Math.max(maxOverlap, activeCount);
        await sleepAbortable(45);
        activeCount -= 1;
        return {
          code: 0,
          stdout: JSON.stringify({ result: `done:${extraEnv?.AH_TASK_ID || ""}` }),
          stderr: "",
        };
      },
    });

    // 包装 complete 以核验每笔回执均携带非空唯一 claim_token
    const origComplete = daemon.client.complete.bind(daemon.client);
    daemon.client.complete = async (taskId, body = {}) => {
      const tok = body.claimToken ?? body.claim_token;
      if (tok) seenClaimTokens.add(`${taskId}:${tok}`);
      return origComplete(taskId, body);
    };

    loopP = daemon.start();
    const synced = await waitUntil(() => Boolean(rt.store.getAgent("chaos-dev--serial-w")), 2000);
    assert.equal(synced, true, "DeviceDaemon 应完成上线同步");

    const ctxId = "ctx_serial_stress";
    const dispatches = await Promise.all(
      [1, 2, 3, 4].map((i) =>
        owner.dispatchTask({
          to: "chaos-dev--serial-w",
          context_id: ctxId,
          title: `Serial #${i}`,
          input_text: `run ${i}`,
        })
      )
    );
    const taskIds = dispatches.map((d) => d.tasks[0].id);

    const allCompleted = await waitUntil(
      () => taskIds.every((id) => rt.store.getTask(id)?.state === "completed"),
      3500
    );
    assert.equal(allCompleted, true, "同上下文 4 条并发派单应全部完成");
    assert.equal(maxOverlap, 1, "同 (context_id, worker_key) 必须严格串行执行 (maxOverlap === 1)");
    assert.equal(seenClaimTokens.size, 4, "4 条任务均不得丢失 claim_token");
    for (const id of taskIds) {
      const t = rt.store.getTask(id);
      assert.equal(t.state, "completed");
      assert.equal(t.retry_count, 0, "租约不得提前过期重领");
    }
  } finally {
    if (daemon) await daemon.stop({ graceMs: 200 });
    if (loopP) await loopP.catch(() => {});
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(devDir, { recursive: true, force: true });
  }
});

test("2. WorkspaceLockManager 与并发 Git Worktree 隔离：4 并发读、4 串行写与 4 路 detached worktree 无锁冲突", async () => {
  const tmpDir = mkTmp("ah-chaos-ws-wt-");
  const lockDir = path.join(tmpDir, "ws");
  const repoDir = path.join(tmpDir, "repo");
  const wtRoot = path.join(tmpDir, "worktrees");
  fs.mkdirSync(lockDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  const lockMgr = new WorkspaceLockManager();
  try {
    // 2a) 4 并发读达到 maxConcurrentReaders === 4
    let activeReaders = 0;
    let maxConcurrentReaders = 0;
    await Promise.all(
      [1, 2, 3, 4].map(async () => {
        const release = await lockMgr.acquire(lockDir, { mode: "read" });
        activeReaders += 1;
        maxConcurrentReaders = Math.max(maxConcurrentReaders, activeReaders);
        await sleepAbortable(35);
        activeReaders -= 1;
        release();
      })
    );
    assert.equal(maxConcurrentReaders, 4, "4 个并发 readonly 锁应真并发执行");

    // 2b) 4 并发写严格串行 maxConcurrentWriters === 1 且零交错
    let activeWriters = 0;
    let maxConcurrentWriters = 0;
    const writeEvents = [];
    await Promise.all(
      [1, 2, 3, 4].map(async (i) => {
        const release = await lockMgr.acquire(lockDir, { mode: "write" });
        activeWriters += 1;
        maxConcurrentWriters = Math.max(maxConcurrentWriters, activeWriters);
        writeEvents.push(`start-${i}`);
        await sleepAbortable(15);
        writeEvents.push(`end-${i}`);
        activeWriters -= 1;
        release();
      })
    );
    assert.equal(maxConcurrentWriters, 1, "4 个并发 write 锁必须严格互斥");
    assert.equal(writeEvents.length, 8);
    for (let k = 0; k < writeEvents.length; k += 2) {
      const idx = writeEvents[k].split("-")[1];
      assert.equal(writeEvents[k + 1], `end-${idx}`, "write 锁起止事件不得交错");
    }

    // 2c) 4 路并发 acquireGitWorktree 零 .git/index.lock 冲突 + 真实提交保留保护
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "chaos@example.com"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "ChaosTester"], { cwd: repoDir, stdio: "ignore" });
    fs.writeFileSync(path.join(repoDir, "README.md"), "base\n");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir, stdio: "ignore" });

    const worktrees = await Promise.all(
      [1, 2, 3, 4].map((i) =>
        acquireGitWorktree(repoDir, { taskId: `tsk_wt_${i}`, worktreeRoot: wtRoot })
      )
    );
    const uniquePaths = new Set(worktrees.map((w) => w.worktreePath));
    assert.equal(uniquePaths.size, 4, "4 路并发 acquireGitWorktree 必须返回 4 个互异路径");
    for (const wt of worktrees) {
      assert.equal(fs.existsSync(path.join(wt.worktreePath, "README.md")), true);
    }

    // 在第 1 个 detached worktree 内产出真实提交，默认 releaseGitWorktree 必须保留防丢工
    const targetWt = worktrees[0];
    fs.writeFileSync(path.join(targetWt.worktreePath, "feature.txt"), "committed work\n");
    execFileSync("git", ["add", "feature.txt"], { cwd: targetWt.worktreePath, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "worktree feature"], { cwd: targetWt.worktreePath, stdio: "ignore" });

    const keepRes = await releaseGitWorktree(repoDir, targetWt.worktreePath, {
      baseCommit: targetWt.baseCommit,
    });
    assert.equal(keepRes.removed, false, "含未合并提交的 worktree 默认不得被删除");
    assert.equal(keepRes.hasCommits, true);
    assert.equal(fs.existsSync(targetWt.worktreePath), true);

    // 使用 force: true 彻底清理全部 4 个 worktree
    for (const wt of worktrees) {
      const forced = await releaseGitWorktree(repoDir, wt.worktreePath, { force: true });
      assert.equal(forced.removed, true);
      assert.equal(fs.existsSync(wt.worktreePath), false);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("3. 陈旧 claim_token 围栏：5 个 Worker HTTP 写端点全部拒绝过期 token (HTTP 409)", async () => {
  const dir = mkTmp("ah-chaos-fence-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "chaos_fence_owner" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "chaos_fence_owner" });
    const wRes = await owner.post("/api/v1/agents", {
      id: "w-chaos-fence",
      name: "Fence Worker",
      role: "worker",
      platform: "generic-http",
    });
    const worker = new GatewayClient(rt.url, { token: wRes.token });

    const d = await owner.dispatchTask({
      to: "w-chaos-fence",
      title: "Fence All 5 Endpoints",
      input_text: "run fenced task",
      max_retries: 2,
    });
    const tid = d.tasks[0].id;

    // Worker A 认领拿到 tokenA，随后租约过期被回收并由 Worker B 重领拿到 tokenB
    const claimA = await worker.claimTask(tid, { leaseSec: 30 });
    const tokenA = claimA.task.claim_token;
    assert.ok(tokenA);

    const reclaimed = rt.taskService.reclaimStale(claimA.task.lease_until + 1000);
    assert.equal(reclaimed.length, 1);

    const claimB = await worker.claimTask(tid, { leaseSec: 30 });
    const tokenB = claimB.task.claim_token;
    assert.ok(tokenB && tokenB !== tokenA);

    // 携带过期 tokenA 依次打向 5 个 Worker HTTP 写接口，必须全部 HTTP 409
    const staleCalls = [
      ["heartbeat", () => worker.heartbeat(tid, { claimToken: tokenA, progress: { stage: "running" } })],
      ["ask", () => worker.ask(tid, { claimToken: tokenA, prompt: "need clarification" })],
      ["auth", () => worker.requestAuth(tid, { claimToken: tokenA, reason: "danger command" })],
      ["complete", () => worker.complete(tid, { claimToken: tokenA, summary: "stale", text: "stale" })],
      ["fail", () => worker.fail(tid, { claimToken: tokenA, error: "stale fail" })],
    ];
    for (const [label, fn] of staleCalls) {
      await assert.rejects(
        fn,
        (err) => err?.status === 409 && err?.code === "stale_claim",
        `Worker 接口 ${label} 必须用 409 stale_claim 拦截过期 claim_token`
      );
    }

    // 持有最新 tokenB 的完成请求正常放行
    const done = await worker.complete(tid, { claimToken: tokenB, summary: "ok", text: "fresh ok" });
    assert.equal(done.task.state, "completed");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("4. 热 Worker 执行中 SIGKILL 崩溃自愈与透明回退冷执行，零孤儿进程", async () => {
  const tmpDir = mkTmp("ah-chaos-sigkill-");
  const cfgDir = path.join(tmpDir, "cfg");
  fs.mkdirSync(cfgDir, { recursive: true });
  const warmScript = path.join(tmpDir, "warm-slow.mjs");
  const coldScript = path.join(tmpDir, "cold-fallback.mjs");
  const pidFile = path.join(tmpDir, "warm.pid");

  // 热 Worker 收到请求后落盘 PID 并挂起等待强杀（留足时间避免慢速机器先返回）
  fs.writeFileSync(
    warmScript,
    [
      'import fs from "node:fs";',
      'import readline from "node:readline";',
      'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'rl.on("line", (line) => {',
      "  if (!line.trim()) return;",
      "  const req = JSON.parse(line);",
      `  fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), "utf8");`,
      "  setTimeout(() => {",
      '    process.stdout.write(JSON.stringify({ id: req.id, text: "should_not_reach" }) + "\\n");',
      "  }, 1500);",
      "});",
    ].join("\n")
  );
  fs.writeFileSync(
    coldScript,
    'process.stdout.write(JSON.stringify({ result: "cold_fallback_ok" }) + "\\n");\n'
  );

  saveWorkersJson(cfgDir, [
    {
      key: "warm-kill",
      name: "Warm Killable",
      platform: "generic",
      warm_protocol: "ndjson-stdio",
      warm_command: `"${process.execPath}" "${warmScript}"`,
      command: `"${process.execPath}" "${coldScript}" {prompt_file}`,
      approval_policy: "never",
      enabled: true,
    },
  ]);

  const completed = [];
  const failed = [];
  const daemon = new DeviceDaemon({
    configDir: cfgDir,
    deviceId: "chaos-warm-dev",
    hubUrl: "http://127.0.0.1:9",
    token: "tok",
    homeDir: tmpDir,
    heartbeatIntervalMs: 5000,
    client: {
      async syncDevice() { return { ok: true }; },
      async heartbeat(id, opts) {
        if (opts?.verifyOnly) return verifiedClaim(id);
        return { ok: true, task: { state: "working" } };
      },
      async complete(id, body) { completed.push({ id, text: body.text }); return { ok: true }; },
      async fail(id, body) { failed.push({ id, error: body.error }); return { ok: true }; },
    },
  });

  try {
    daemon._loadWorkersIfChanged();
    const execPromise = daemon.executeTask({
      claim_token: "clm_fixture",
      id: "tsk_warm_sigkill",
      context_id: "ctx_warm_sigkill",
      to_agent_id: "chaos-warm-dev--warm-kill",
      title: "SIGKILL fallback",
      input_text: "run warm turn",
      messages: [],
    });

    const gotPid = await waitUntil(() => {
      if (!fs.existsSync(pidFile)) return false;
      const raw = fs.readFileSync(pidFile, "utf8").trim();
      const pid = Number(raw);
      return Number.isFinite(pid) && pid > 0 ? pid : false;
    }, 2500, 10);
    assert.ok(gotPid, "热 Worker 必须在运行中写入其 PID");

    if (process.platform === "win32") {
      process.kill(gotPid);
    } else {
      process.kill(gotPid, "SIGKILL");
    }

    await execPromise;
    assert.equal(failed.length, 0, `回退冷执行不应触发 fail: ${JSON.stringify(failed)}`);
    assert.equal(completed.length, 1);
    assert.equal(completed[0].text, "cold_fallback_ok", "SIGKILL 后应透明回退到冷命令完成任务");
    assert.equal(daemon.warmPool.stats().size, 0, "崩溃后的热 Worker 条目必须从 WarmWorkerPool 剔除");
    assert.equal(await waitUntilDead(gotPid, 5000), true, "被强杀的热进程不得残留孤儿");
  } finally {
    await daemon.stop({ graceMs: 100 });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("5. 饱和 DeviceDaemon 零自旋：maxConcurrent=1 执行 350ms 任务期间 pollCount <= 5", async () => {
  const devDir = mkTmp("ah-chaos-nospin-");
  saveWorkersJson(devDir, [
    {
      key: "slow-w",
      name: "Slow Worker",
      platform: "generic",
      command: "mock-slow {prompt}",
      approval_policy: "never",
      enabled: true,
    },
  ]);

  let pollCount = 0;
  let completedCount = 0;
  let dispatched = true;

  const daemon = new DeviceDaemon({
    configDir: devDir,
    deviceId: "box-nospin",
    hubUrl: "http://127.0.0.1:9",
    token: "tok",
    homeDir: devDir,
    maxConcurrent: 1,
    heartbeatIntervalMs: 5000,
    modelProbeIntervalMs: 0,
    configWatchIntervalMs: 0,
    manageLocalRetention: false,
    client: {
      async syncDevice() { return { ok: true }; },
      async pollDevice(_devId, { signal }) {
        pollCount += 1;
        if (dispatched) {
          dispatched = false;
          return {
            ok: true,
            seq: pollCount,
            tasks: [{ id: "tsk_350ms", context_id: "ctx_spin", to_agent_id: "box-nospin--slow-w" }],
          };
        }
        await sleepAbortable(2000, signal);
        return { ok: true, seq: pollCount, tasks: [] };
      },
      async claimTask(id) {
        return {
          task: {
            id,
            context_id: "ctx_spin",
            to_agent_id: "box-nospin--slow-w",
            title: "350ms task",
            input_text: "work",
            claim_token: "clm_spin_1",
          },
        };
      },
      async heartbeat(id, opts) {
        if (opts?.verifyOnly) return verifiedClaim(id);
        return { ok: true, task: { state: "working" } };
      },
      async complete() { completedCount += 1; return { ok: true }; },
      async fail() { return { ok: true }; },
    },
    runner: async () => {
      await sleepAbortable(350);
      return { code: 0, stdout: JSON.stringify({ result: "done_350" }), stderr: "" };
    },
  });

  const loopP = daemon.start();
  try {
    const done = await waitUntil(() => completedCount === 1, 2500, 15);
    assert.equal(done, true, "350ms 任务应顺利完成");
    await daemon.stop({ graceMs: 150 });
    await loopP;
    assert.ok(pollCount >= 1 && pollCount <= 5, `饱和期不得空转轮询，期望 pollCount <= 5，实际 ${pollCount}`);
  } finally {
    await daemon.stop({ graceMs: 100 });
    await loopP.catch(() => {});
    fs.rmSync(devDir, { recursive: true, force: true });
  }
});

test("6. 并发 HTTP/MCP/Gzip 负载下事件循环稳定性：30 并发全 200、Gzip 解压无损且 lag p95 < 1500ms", async () => {
  const dir = mkTmp("ah-chaos-evloop-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "chaos_evloop_owner" },
    withDeviceDaemon: false,
  });

  const elDelay = monitorEventLoopDelay({ resolution: 10 });
  try {
    const owner = new GatewayClient(rt.url, { token: "chaos_evloop_owner" });
    await owner.post("/api/v1/agents", { id: "ev-leader", name: "EV Leader", role: "leader" });
    const mcpTok = mintOAuthToken(rt.store, "ev-leader");

    elDelay.enable();
    const requests = [];
    for (let i = 0; i < 8; i++) {
      requests.push(
        fetch(`${rt.url}/api/v1/state`, {
          headers: { Authorization: "Bearer chaos_evloop_owner" },
        }).then(async (r) => {
          const data = await r.json();
          assert.equal(r.status, 200);
          assert.equal(data.ok, true);
        })
      );
    }
    for (let i = 0; i < 8; i++) {
      requests.push(
        httpGetRaw(`${rt.url}/app.js`, { "Accept-Encoding": "gzip" }).then((r) => {
          assert.equal(r.status, 200);
          assert.equal(r.headers["content-encoding"], "gzip");
          const plain = zlib.gunzipSync(r.body).toString("utf8");
          assert.ok(plain.length > 100 && plain.includes("connectEvents"), "gzip 响应解压内容必须完整");
        })
      );
    }
    for (let i = 0; i < 7; i++) {
      requests.push(
        fetch(`${rt.url}/api/v1/mcp`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${mcpTok}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 100 + i, method: "tools/list", params: {} }),
        }).then(async (r) => {
          assert.equal(r.status, 200);
          const json = await r.json();
          assert.equal(json.result?.tools?.length, 20);
        })
      );
    }
    for (let i = 0; i < 7; i++) {
      requests.push(
        fetch(`${rt.url}/api/v1/mcp`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${mcpTok}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 200 + i,
            method: "tools/call",
            params: { name: "a2a_inspect", arguments: { view: "overview" } },
          }),
        }).then(async (r) => {
          assert.equal(r.status, 200);
          const json = await r.json();
          assert.equal(json.result?.isError, false);
        })
      );
    }

    assert.equal(requests.length, 30);
    await Promise.all(requests);
    elDelay.disable();

    const p95Ms = elDelay.percentile(95) / 1e6;
    assert.ok(p95Ms < 1500, `30 并发混合负载下事件循环 p95 延迟应保持健康 (< 1500ms)，实测 ${p95Ms.toFixed(2)}ms`);
  } finally {
    elDelay.disable();
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
