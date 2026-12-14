import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { saveWorkersJson } from "../src/core/config.mjs";
import { CoordinatorService } from "../src/core/coordinator-service.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { BUILTIN_PLAYBOOKS, suggestAgentsForPlaybook } from "../src/core/playbooks.mjs";
import { buildSpawnSpec, createLineStreamer, runDetachedCommand } from "../src/core/proc.mjs";
import { CapabilityTelemetry } from "../src/core/telemetry.mjs";
import { extractStreamProgressHint, killEntryProcess, WarmWorkerPool } from "../src/core/worker-transport.mjs";
import {
  acquireGitWorktree,
  releaseGitWorktree,
  WorkspaceLockManager,
} from "../src/core/workspace.mjs";
import { formatAgentsPublicList } from "../src/server/state-views.mjs";

async function waitUntilDead(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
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
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

test("proc.mjs: POSIX 零壳直跑判定、UTF-8 跨块不撕裂与流式换行回调", async () => {
  // 1. 干净 POSIX 命令在 directPosix=true 时跳过 /bin/sh -c
  const cleanSpec = buildSpawnSpec("claude -p --output-format json 'hello\n(world)'", {
    platform: "darwin",
    cwd: "/tmp",
    env: { PATH: "/usr/bin" },
    directPosix: true,
  });
  assert.equal(cleanSpec.options.shell, false);
  assert.equal(cleanSpec.options.detached, true);
  assert.equal(cleanSpec.file, "claude");
  assert.deepEqual(cleanSpec.args, ["-p", "--output-format", "json", "hello\n(world)"]);

  // 2. 含 shell 特性的命令一律回退 shell:true
  const shellCases = [
    "echo hello | cat",
    "echo a && echo b",
    "echo hi > out.txt",
    "FOO=bar node app.js",
    "node ~/script.mjs",
    'echo "hello $USER"',
    "echo `date`",
    "./run.sh --flag",
    "ls *.mjs",
    "(cd /tmp && pwd)",
  ];
  for (const cmd of shellCases) {
    const sp = buildSpawnSpec(cmd, {
      platform: "darwin",
      cwd: "/tmp",
      env: { PATH: "/usr/bin" },
      directPosix: true,
    });
    assert.equal(sp.options.shell, true, `命令应回退 shell:true: ${cmd}`);
    assert.equal(sp.args, null);
  }

  // 3. onStdoutLine / onStderrLine 正确拼接多字节 UTF-8 跨 chunk 边界并冲刷末尾无换行残行
  const linesOut = [];
  const linesErr = [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-stream-utf8-"));
  const scriptPath = path.join(tmpDir, "chunked.mjs");
  fs.writeFileSync(
    scriptPath,
    [
      'const buf = Buffer.from("第一行🚀\\n第二行中文🎉\\n末尾半行", "utf8");',
      "const idx = buf.indexOf(0xf0); // 在 🚀 四字节 UTF-8 序列中间切断",
      "process.stdout.write(buf.subarray(0, idx + 2));",
      "setTimeout(() => {",
      "  process.stdout.write(buf.subarray(idx + 2));",
      '  process.stderr.write("err-line-1\\nerr-tail");',
      "}, 20);",
    ].join("\n")
  );
  try {
    const res = await runDetachedCommand(
      `"${process.execPath}" "${scriptPath}"`,
      null,
      15,
      tmpDir,
      null,
      {
        onStdoutLine: (l) => linesOut.push(l),
        onStderrLine: (l) => linesErr.push(l),
      }
    );
    assert.equal(res.code, 0);
    assert.deepEqual(linesOut, ["第一行🚀", "第二行中文🎉", "末尾半行"]);
    assert.deepEqual(linesErr, ["err-line-1", "err-tail"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("extractStreamProgressHint: 提前提取 sessionId 与紧凑实时进度阶段", () => {
  const initHint = extractStreamProgressHint(JSON.stringify({ type: "system", subtype: "init", session_id: "sess_abc" }));
  assert.equal(initHint.sessionId, "sess_abc");
  assert.equal(initHint.progress.stage, "init");

  const toolHint = extractStreamProgressHint(
    JSON.stringify({
      type: "assistant",
      session_id: "sess_abc",
      message: { content: [{ type: "tool_use", name: "Read" }] },
    })
  );
  assert.equal(toolHint.sessionId, "sess_abc");
  assert.deepEqual(toolHint.progress, { stage: "tool_use", detail: "tool: Read" });

  const codexHint = extractStreamProgressHint(JSON.stringify({ type: "thread.started", thread_id: "thr_xyz" }));
  assert.equal(codexHint.sessionId, "thr_xyz");
  assert.equal(codexHint.progress.stage, "init");

  const codexThink = extractStreamProgressHint(
    JSON.stringify({ type: "item.started", item: { type: "reasoning" } })
  );
  assert.deepEqual(codexThink.progress, { stage: "thinking", detail: "thinking" });

  assert.equal(extractStreamProgressHint("plain non-json text"), null);
});

test("WarmWorkerPool (ndjson-stdio): 同 PID 复用 20 轮、远快于冷启动、进度回调、崩溃自愈与零孤儿 stopAll", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-warm-pool-"));
  const warmScript = path.join(tmpDir, "warm-worker.mjs");
  const coldScript = path.join(tmpDir, "cold-worker.mjs");
  const pidLog = path.join(tmpDir, "pids.log");

  fs.writeFileSync(
    warmScript,
    [
      'import fs from "node:fs";',
      'import readline from "node:readline";',
      `fs.appendFileSync(${JSON.stringify(pidLog)}, String(process.pid) + "\\n");`,
      'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'rl.on("line", (line) => {',
      "  if (!line.trim()) return;",
      "  const req = JSON.parse(line);",
      '  if (req.prompt === "CRASH_NOW") { process.exit(1); }',
      '  process.stdout.write(JSON.stringify({ id: req.id, type: "progress", stage: "working", message: "step-1" }) + "\\n");',
      "  process.stdout.write(JSON.stringify({",
      "    id: req.id,",
      '    text: `pid=${process.pid}:${req.prompt}`,',
      '    session_id: `warm_sess_${process.pid}`,',
      '    actual_model: req.model || "warm-default",',
      "  }) + '\\n');",
      "});",
    ].join("\n")
  );
  fs.writeFileSync(
    coldScript,
    'process.stdout.write(JSON.stringify({ result: "cold_ok" }) + "\\n");'
  );

  const pool = new WarmWorkerPool({ maxWarmWorkers: 2, idleTtlMs: 30_000 });
  const spawnedPids = new Set();
  try {
    const worker = {
      key: "warm-custom",
      platform: "generic",
      warm_protocol: "ndjson-stdio",
      command: `"${process.execPath}" "${warmScript}"`,
    };

    // 基准：5 次冷启动平均耗时
    const coldT0 = performance.now();
    for (let i = 0; i < 5; i++) {
      const r = await runDetachedCommand(`"${process.execPath}" "${coldScript}"`, null, 10, tmpDir);
      assert.equal(r.code, 0);
    }
    const coldPerTurnMs = (performance.now() - coldT0) / 5;

    // 预热第 1 轮（含首次 spawn），然后连续跑 20 轮测量稳态耗时
    const progressEvents = [];
    const first = await pool.execute({
      worker,
      prompt: "turn-0",
      task: { id: "tsk_0", context_id: "ctx_w" },
      cwd: tmpDir,
      model: "m1",
      onProgress: (p) => progressEvents.push(p),
      onSpawn: (c) => spawnedPids.add(c.pid),
    });
    assert.equal(first.fallbackToCold, false);
    assert.equal(first.code, 0);
    const firstPid = first.pid;
    assert.ok(firstPid > 0);
    assert.ok(progressEvents.some((p) => p.stage === "working" && p.detail === "step-1"));

    const warmT0 = performance.now();
    for (let i = 1; i <= 20; i++) {
      const r = await pool.execute({
        worker,
        prompt: `turn-${i}`,
        task: { id: `tsk_${i}`, context_id: "ctx_w" },
        cwd: tmpDir,
        model: "m1",
      });
      assert.equal(r.fallbackToCold, false);
      assert.equal(r.code, 0);
      assert.equal(r.pid, firstPid, `第 ${i} 轮必须复用同一 PID ${firstPid}`);
      const parsed = JSON.parse(r.stdout);
      assert.equal(parsed.result, `pid=${firstPid}:turn-${i}`);
    }
    const warmElapsedMs = performance.now() - warmT0;
    const warmPerTurnMs = warmElapsedMs / 20;
    const speedup = coldPerTurnMs / Math.max(warmPerTurnMs, 0.01);
    console.log(
      `[benchmark] cold=${coldPerTurnMs.toFixed(2)}ms/turn, warm=${warmPerTurnMs.toFixed(3)}ms/turn, speedup=${speedup.toFixed(1)}x`
    );
    assert.ok(
      speedup >= 15,
      `热池每轮应显著快于冷启动，实测 cold=${coldPerTurnMs.toFixed(2)}ms, warm=${warmPerTurnMs.toFixed(3)}ms (${speedup.toFixed(1)}x)`
    );

    // 崩溃恢复：触发进程退出 -> 返回 fallbackToCold: true 并从池移除，下次调用拉起新 PID
    const crashed = await pool.execute({
      worker,
      prompt: "CRASH_NOW",
      task: { id: "tsk_crash", context_id: "ctx_w" },
      cwd: tmpDir,
      model: "m1",
    });
    assert.equal(crashed.fallbackToCold, true);
    assert.equal(pool.stats().size, 0, "崩溃后必须从热池移除");

    const recovered = await pool.execute({
      worker,
      prompt: "after-crash",
      task: { id: "tsk_rec", context_id: "ctx_w" },
      cwd: tmpDir,
      model: "m1",
      onSpawn: (c) => spawnedPids.add(c.pid),
    });
    assert.equal(recovered.fallbackToCold, false);
    assert.equal(recovered.code, 0);
    assert.notEqual(recovered.pid, firstPid, "崩溃后应拉起全新 PID");

    // LRU 淘汰验证：maxWarmWorkers=2 时，第 3 个不同 model 会淘汰最久未用空闲条目
    const rM2 = await pool.execute({
      worker,
      prompt: "m2-turn",
      task: { id: "tsk_m2", context_id: "ctx_w" },
      cwd: tmpDir,
      model: "m2",
      onSpawn: (c) => spawnedPids.add(c.pid),
    });
    assert.equal(rM2.code, 0);
    assert.equal(pool.stats().size, 2);

    const rM3 = await pool.execute({
      worker,
      prompt: "m3-turn",
      task: { id: "tsk_m3", context_id: "ctx_w" },
      cwd: tmpDir,
      model: "m3",
      onSpawn: (c) => spawnedPids.add(c.pid),
    });
    assert.equal(rM3.code, 0);
    assert.equal(pool.stats().size, 2, "超过 maxWarmWorkers 时应 LRU 淘汰最老空闲条目");

    await pool.stopAll();
    assert.equal(pool.stats().size, 0);
    for (const pid of spawnedPids) {
      const dead = await waitUntilDead(pid, 3000);
      assert.equal(dead, true, `stopAll 后进程 ${pid} 应已彻底退出，不得残留孤儿进程`);
    }
  } finally {
    await pool.stopAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("WorkspaceLockManager: 并发读并行、同目录写严格串行、AbortSignal 取消不阻塞后续读者", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-wslock-"));
  const lockMgr = new WorkspaceLockManager();
  try {
    // 1. 多个并发读同时进入
    let activeReaders = 0;
    let maxConcurrentReaders = 0;
    await Promise.all(
      [1, 2, 3].map(async () => {
        const release = await lockMgr.acquire(tmpDir, { mode: "read" });
        activeReaders += 1;
        maxConcurrentReaders = Math.max(maxConcurrentReaders, activeReaders);
        await new Promise((r) => setTimeout(r, 30));
        activeReaders -= 1;
        release();
      })
    );
    assert.equal(maxConcurrentReaders, 3, "同目录 3 个 readonly 任务应完全并发执行");

    // 2. 多个并发写严格串行（零重叠）
    let activeWriters = 0;
    let maxConcurrentWriters = 0;
    const writeOrder = [];
    await Promise.all(
      [1, 2, 3].map(async (idx) => {
        const release = await lockMgr.acquire(tmpDir, { mode: "write" });
        activeWriters += 1;
        maxConcurrentWriters = Math.max(maxConcurrentWriters, activeWriters);
        writeOrder.push(`start-${idx}`);
        await new Promise((r) => setTimeout(r, 20));
        writeOrder.push(`end-${idx}`);
        activeWriters -= 1;
        release();
      })
    );
    assert.equal(maxConcurrentWriters, 1, "同目录 write 任务必须严格互斥串行");
    assert.equal(writeOrder.length, 6);

    // 3. 排队中的 write 被 AbortSignal 中止后，后面的 read 立即解锁继续执行
    const holdRead = await lockMgr.acquire(tmpDir, { mode: "read" });
    const ac = new AbortController();
    const queuedWrite = lockMgr.acquire(tmpDir, { mode: "write", signal: ac.signal });
    const queuedRead = lockMgr.acquire(tmpDir, { mode: "read" });

    ac.abort();
    await assert.rejects(() => queuedWrite, (err) => err?.name === "AbortError");
    const relRead2 = await queuedRead;
    relRead2();
    holdRead();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Git Worktree 隔离: 并发创建两个独立 detached worktree，脏树保留、干净树移除", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-git-wt-"));
  const repoDir = path.join(tmpDir, "repo");
  const wtRoot = path.join(tmpDir, "worktrees");
  fs.mkdirSync(repoDir, { recursive: true });

  execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: repoDir, stdio: "ignore" });
  fs.writeFileSync(path.join(repoDir, "README.md"), "init\n");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

  try {
    const [wt1, wt2] = await Promise.all([
      acquireGitWorktree(repoDir, { taskId: "tsk_alpha", worktreeRoot: wtRoot }),
      acquireGitWorktree(repoDir, { taskId: "tsk_beta", worktreeRoot: wtRoot }),
    ]);
    assert.notEqual(wt1.worktreePath, wt2.worktreePath);
    assert.equal(fs.existsSync(path.join(wt1.worktreePath, "README.md")), true);
    assert.equal(fs.existsSync(path.join(wt2.worktreePath, "README.md")), true);

    // wt1 保持干净 -> 安全移除
    const rel1 = await releaseGitWorktree(repoDir, wt1.worktreePath);
    assert.equal(rel1.removed, true);
    assert.equal(rel1.dirty, false);
    assert.equal(fs.existsSync(wt1.worktreePath), false);

    // wt2 产生未提交修改 -> 默认保留防丢工，传入 force=true 才移除
    fs.writeFileSync(path.join(wt2.worktreePath, "dirty.txt"), "unsaved work\n");
    const rel2Keep = await releaseGitWorktree(repoDir, wt2.worktreePath);
    assert.equal(rel2Keep.removed, false);
    assert.equal(rel2Keep.dirty, true);
    assert.equal(fs.existsSync(wt2.worktreePath), true);

    const rel2Force = await releaseGitWorktree(repoDir, wt2.worktreePath, { force: true });
    assert.equal(rel2Force.removed, true);
    assert.equal(fs.existsSync(wt2.worktreePath), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("DeviceDaemon: T3 项目登记缓存（3 次仅调 1 次、异常自愈）与流式实时心跳进度", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-t3-cache-"));
  const cfgDir = path.join(tmpDir, "cfg");
  const docsDir = path.join(tmpDir, "Documents");
  const wsDir = path.join(docsDir, "my-repo");
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });

  saveWorkersJson(cfgDir, [
    {
      key: "t3",
      name: "T3",
      platform: "t3",
      command: "t3 thread start {cwd} -",
      resume_command: "t3 thread send {session} -",
      workspace_root: docsDir,
      enabled: true,
    },
  ]);

  let ensureCount = 0;
  const heartbeats = [];
  const completes = [];
  let runnerTurn = 0;
  const daemon = new DeviceDaemon({
    configDir: cfgDir,
    deviceId: "mac",
    hubUrl: "http://127.0.0.1:9",
    token: "tok",
    homeDir: tmpDir,
    platform: "darwin",
    heartbeatIntervalMs: 30,
    client: {
      async syncDevice() { return { ok: true }; },
      async heartbeat(taskId, body) {
        heartbeats.push({ taskId, progress: body.progress });
        return { ok: true };
      },
      async complete(taskId, body) { completes.push({ taskId, body }); },
      async fail() {},
    },
    ensureT3ProjectFn: async () => {
      ensureCount += 1;
      return { ok: true, added: true };
    },
    runner: async (_cmd, _stdin, _timeout, _cwd, _env, opts) => {
      runnerTurn += 1;
      // 模拟流式输出工具进度帧，验证实时心跳透传
      opts?.onStdoutLine?.(JSON.stringify({ type: "system", subtype: "init", session_id: `thr_${runnerTurn}` }));
      opts?.onStdoutLine?.(JSON.stringify({ type: "tool_use", name: "Bash" }));
      await new Promise((r) => setTimeout(r, 70));
      return {
        code: 0,
        stdout: JSON.stringify({ session_id: `thr_${runnerTurn}`, result: `ok_${runnerTurn}` }),
        stderr: "",
      };
    },
  });

  try {
    daemon._loadWorkersIfChanged();
    // 3 个不同 context_id 的首次任务同指向 workspace="my-repo"
    for (let i = 1; i <= 3; i++) {
      await daemon.executeTask({
        id: `tsk_${i}`,
        context_id: `ctx_${i}`,
        to_agent_id: "mac--t3",
        workspace: "my-repo",
        input_text: `run ${i}`,
        messages: [],
      });
    }
    assert.equal(ensureCount, 1, "同一目录在缓存命中后 3 次任务应只调 1 次 ensureT3ProjectFn");
    assert.equal(completes.length, 3);
    assert.ok(
      heartbeats.some((h) => h.progress?.stage === "tool_use" && h.progress?.detail === "tool: Bash"),
      `心跳应携带流式提取的实时阶段，实测: ${JSON.stringify(heartbeats)}`
    );
  } finally {
    await daemon.stop({ graceMs: 0 });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CapabilityTelemetry & 路由整合: 预热、增量连败退化、Playbook 降权、公开视图与 Coordinator 指引", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-telemetry-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "tel_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "tel_owner_tok" });
    await owner.post("/api/v1/agents", { id: "w-fast", name: "Fast Worker", role: "worker", platform: "claude-code" });
    await owner.post("/api/v1/agents", { id: "w-flaky", name: "Flaky Worker", role: "worker", platform: "gemini-cli" });
    await owner.post("/api/v1/agents", { id: "leader-tel", name: "Leader Tel", role: "leader", platform: "muse" });

    // 1. 通过真实状态机运行任务：w-fast 成功 2 次，w-flaky 连续失败 3 次（触发 degraded）
    for (let i = 0; i < 2; i++) {
      const t = (await owner.post("/api/v1/tasks", { to: "w-fast", title: `fast-${i}`, input_text: "go", model: "sonnet" })).tasks[0];
      const claimed = rt.taskService.claimTaskById(t.id, { claimant: "w-fast" });
      rt.taskService.complete(t.id, {
        actorId: "w-fast",
        claimToken: claimed.claim_token,
        summary: "done",
        text: "verified result",
      });
    }

    for (let i = 0; i < 3; i++) {
      const t = (await owner.post("/api/v1/tasks", { to: "w-flaky", title: `flaky-${i}`, input_text: "fail", max_retries: 0 })).tasks[0];
      const claimed = rt.taskService.claimTaskById(t.id, { claimant: "w-flaky" });
      rt.taskService.fail(t.id, {
        actorId: "w-flaky",
        claimToken: claimed.claim_token,
        error: "boom",
        retryable: false,
      });
    }

    const fastTel = rt.telemetry.getAgentTelemetry("w-fast");
    assert.equal(fastTel.sample_count, 2);
    assert.equal(fastTel.success_rate, 1);
    assert.equal(fastTel.verified_rate, 1);
    assert.equal(fastTel.consecutive_failures, 0);
    assert.equal(fastTel.health_status, "healthy");
    assert.equal(typeof fastTel.exec_p50_ms, "number");
    assert.equal(typeof fastTel.exec_p95_ms, "number");

    const flakyTel = rt.telemetry.getAgentTelemetry("w-flaky");
    assert.equal(flakyTel.sample_count, 3);
    assert.equal(flakyTel.success_rate, 0);
    assert.equal(flakyTel.consecutive_failures, 3);
    assert.equal(flakyTel.health_status, "degraded");

    // 2. 验证从持久化 SQLite 独立预热 (warmup) 产生完全一致的连败退化结论
    const coldTel = new CapabilityTelemetry();
    coldTel.warmup(rt.store);
    assert.equal(coldTel.getAgentTelemetry("w-flaky").health_status, "degraded");
    assert.equal(coldTel.getAgentTelemetry("w-flaky").consecutive_failures, 3);
    assert.equal(coldTel.getAgentTelemetry("w-fast").health_status, "healthy");

    // 3. 验证 formatAgentsPublicList 与 /api/v1/state 暴露 telemetry、supports_resume、device_load
    rt.store.upsertDevice({ id: "dev-load", name: "LoadBox", max_concurrent: 6, issueToken: false });
    rt.store.syncDeviceWorkers("dev-load", [
      { key: "claude", name: "Claude", platform: "claude-code", enabled: true },
      { key: "gemini", name: "Gemini", platform: "gemini-cli", enabled: true },
    ]);
    const devTask = (await owner.post("/api/v1/tasks", { to: "dev-load--claude", title: "active", input_text: "run" })).tasks[0];
    rt.taskService.claimTaskById(devTask.id, { claimant: "dev-load--claude" });

    const pubAgents = formatAgentsPublicList(
      { store: rt.store, broker: rt.broker, hubDeviceId: "", telemetry: rt.telemetry },
      { kind: "agent", id: "leader-tel", role: "leader" }
    );
    const pubFast = pubAgents.find((a) => a.id === "w-fast");
    const pubFlaky = pubAgents.find((a) => a.id === "w-flaky");
    const pubDevClaude = pubAgents.find((a) => a.id === "dev-load--claude");
    const pubDevGemini = pubAgents.find((a) => a.id === "dev-load--gemini");
    assert.equal(pubFast.telemetry.health_status, "healthy");
    assert.equal(pubFlaky.supports_resume, false);
    assert.equal(pubFlaky.telemetry.health_status, "degraded");
    assert.equal(pubDevClaude.supports_resume, true);
    assert.equal(pubDevGemini.supports_resume, false);
    assert.deepEqual(pubDevClaude.device_load, { active: 1, max_concurrent: 6 });

    // 4. Playbook 推荐必须避开 degraded 与 command_error 节点
    const pbFeature = BUILTIN_PLAYBOOKS.find((p) => p.id === "feature-dev");
    const suggested = suggestAgentsForPlaybook(pbFeature, [
      { id: "w-flaky", role: "worker", online: true, enabled: true, created_at: 100, telemetry: flakyTel },
      { id: "w-blocked", role: "worker", online: true, enabled: true, created_at: 200, command_error: "bin missing" },
      { id: "w-fast", role: "worker", online: true, enabled: true, created_at: 300, telemetry: fastTel },
    ]);
    assert.deepEqual(suggested.code, ["w-fast"], "Playbook 推荐应避开 degraded 与 command_error 节点");

    // 5. Coordinator Round 1 指引包含实证遥测与支持续聊标记
    const coordSvc = new CoordinatorService(rt.store, rt.taskService, { broker: rt.broker });
    const guide = coordSvc.buildRoundGuidance({
      taskId: "tsk_coord",
      contextId: "ctx_coord",
      coordinatorAgentId: "leader-tel",
      round: 1,
      maxRounds: 4,
      totalSubtasks: 0,
      maxSubtasks: 8,
    });
    assert.ok(guide.includes("支持续聊"));
    assert.ok(guide.includes("实测: 成功率100%/p50="));
    assert.ok(guide.includes("⚠️ degraded"));
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("WarmWorkerPool (claude-stream-json) & DeviceDaemon 热池端到端与异常回退", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-claude-stream-"));
  const cfgDir = path.join(tmpDir, "cfg");
  fs.mkdirSync(cfgDir, { recursive: true });
  const mockClaude = path.join(tmpDir, "mock-claude.mjs");
  const mockNdjson = path.join(tmpDir, "mock-ndjson.mjs");

  fs.writeFileSync(
    mockClaude,
    [
      'import readline from "node:readline";',
      'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
      "let turn = 0;",
      'rl.on("line", (line) => {',
      "  if (!line.trim()) return;",
      "  turn += 1;",
      "  const msg = JSON.parse(line);",
      '  const userText = msg?.message?.content || "";',
      '  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: `csess_${process.pid}` }) + "\\n");',
      '  process.stdout.write(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read" }] } }) + "\\n");',
      '  process.stdout.write(JSON.stringify({ type: "result", is_error: false, session_id: `csess_${process.pid}`, result: `stream:${process.pid}:${turn}:${userText.slice(0, 12)}` }) + "\\n");',
      "});",
    ].join("\n")
  );

  // 第一个参数为非热池回退时输出 "cold_fallback_ok"，作为持久化 ndjson-stdio 时接收 stdin 并回复
  fs.writeFileSync(
    mockNdjson,
    [
      'import readline from "node:readline";',
      'if (process.argv.includes("--oneshot-cold")) {',
      '  process.stdout.write(JSON.stringify({ result: "cold_fallback_ok" }) + "\\n");',
      "  process.exit(0);",
      "}",
      'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'rl.on("line", (line) => {',
      "  if (!line.trim()) return;",
      "  const req = JSON.parse(line);",
      '  if (req.prompt.includes("TRIGGER_WARM_CRASH")) { process.exit(1); }',
      '  process.stdout.write(JSON.stringify({ id: req.id, text: `warm_dd:${process.pid}`, session_id: "s1" }) + "\\n");',
      "});",
    ].join("\n")
  );

  const pool = new WarmWorkerPool({ maxWarmWorkers: 2, idleTtlMs: 30_000 });
  try {
    const claudeWorker = {
      key: "claude",
      platform: "claude-code",
      warm_protocol: "claude-stream-json",
      command: `"${process.execPath}" "${mockClaude}" -p --output-format json --dangerously-skip-permissions {model_args} {prompt}`,
    };
    const progressHints = [];
    const r1 = await pool.execute({
      worker: claudeWorker,
      prompt: "hello-1",
      task: { id: "tc_1", context_id: "ctx_cs" },
      cwd: tmpDir,
      model: "sonnet",
      onProgress: (p) => progressHints.push(p),
    });
    const r2 = await pool.execute({
      worker: claudeWorker,
      prompt: "hello-2",
      task: { id: "tc_2", context_id: "ctx_cs" },
      cwd: tmpDir,
      model: "sonnet",
    });
    assert.equal(r1.code, 0);
    assert.equal(r2.code, 0);
    assert.equal(r1.pid, r2.pid, "claude-stream-json 同一上下文应复用同一持久化 PID");
    assert.ok(progressHints.some((p) => p.stage === "tool_use" && p.detail === "tool: Read"));
    assert.ok(progressHints.some((p) => p.sessionId === `csess_${r1.pid}`));
  } finally {
    await pool.stopAll();
  }

  // DeviceDaemon 端到端热池执行 + 崩溃自动回退到冷执行
  saveWorkersJson(cfgDir, [
    {
      key: "warm-dd",
      name: "Warm DD",
      platform: "generic",
      warm_protocol: "ndjson-stdio",
      warm_command: `"${process.execPath}" "${mockNdjson}"`,
      command: `"${process.execPath}" "${mockNdjson}" --oneshot-cold`,
      enabled: true,
    },
  ]);
  const completed = [];
  const daemon = new DeviceDaemon({
    configDir: cfgDir,
    deviceId: "mac-warm",
    hubUrl: "http://127.0.0.1:9",
    token: "tok",
    homeDir: tmpDir,
    client: {
      async syncDevice() { return { ok: true }; },
      async heartbeat() { return { ok: true }; },
      async complete(id, body) { completed.push({ id, text: body.text }); },
      async fail(id, body) { completed.push({ id, error: body.error }); },
    },
  });
  try {
    daemon._loadWorkersIfChanged();
    await daemon.executeTask({
      id: "tsk_dd_1",
      context_id: "ctx_dd",
      to_agent_id: "mac-warm--warm-dd",
      input_text: "normal turn 1",
      messages: [],
    });
    await daemon.executeTask({
      id: "tsk_dd_2",
      context_id: "ctx_dd",
      to_agent_id: "mac-warm--warm-dd",
      input_text: "normal turn 2",
      messages: [],
    });
    await daemon.executeTask({
      id: "tsk_dd_3",
      context_id: "ctx_dd",
      to_agent_id: "mac-warm--warm-dd",
      input_text: "TRIGGER_WARM_CRASH",
      messages: [],
    });
    assert.equal(completed.length, 3);
    assert.equal(completed[0].text, completed[1].text, "前两轮应命中同一热 Worker PID");
    assert.match(completed[0].text, /^warm_dd:\d+$/);
    assert.equal(completed[2].text, "cold_fallback_ok", "热 Worker 崩溃时 DeviceDaemon 应无缝回退冷执行成功");
  } finally {
    await daemon.stop({ graceMs: 0 });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PR3 评审回归: POSIX 直跑与 sh -c 反斜杠/引号差分一致、热进程不泄露首单 AH_TASK_ID、行流上限防 OOM、rejected 不计退化", async () => {
  // 1) P0-1: 差分对比 sh -c 与 directPosix：单引号内反斜杠、JSON 转义与尾反斜杠必须字节级完全一致
  if (process.platform !== "win32") {
    const cases = [
      "a\\\\b",
      'say \\"hi\\"',
      "C:\\",
      'json {"a":"b \\"c\\""}',
      "ends with backslash \\",
    ];
    for (const sample of cases) {
      const quoted = `'${sample.replace(/'/g, "'\\''")}'`;
      const cmd = `${process.execPath} -e 'process.stdout.write(process.argv[1])' ${quoted}`;
      const viaShell = await runDetachedCommand(cmd, null, 10, os.tmpdir(), null, { directPosix: false });
      const viaDirect = await runDetachedCommand(cmd, null, 10, os.tmpdir(), null, { directPosix: true });
      assert.equal(viaShell.code, 0);
      assert.equal(viaDirect.code, 0);
      assert.equal(viaDirect.stdout, sample, `directPosix 必须原样传递 ${JSON.stringify(sample)}`);
      assert.equal(viaDirect.stdout, viaShell.stdout, `directPosix 必须与 sh -c 一致 (${JSON.stringify(sample)})`);
    }
  }

  // 2) P1-2: createLineStreamer 截断超长无换行行，防止 OOM
  const emitted = [];
  const streamer = createLineStreamer((line) => emitted.push(line), { maxLineBytes: 2048 });
  const bigChunk = Buffer.alloc(1024 * 64, "A");
  for (let i = 0; i < 8; i++) streamer.push(bigChunk);
  streamer.push(Buffer.from("\nnext_line\n"));
  streamer.flush();
  assert.equal(emitted.length, 2);
  assert.equal(emitted[0].length, 2048, "超长无换行行应按 maxLineBytes 安全截断");
  assert.equal(emitted[1], "next_line", "截断后后续行仍须完整切分");

  // 3) P1-1 & P2: WarmWorkerPool 不把任务 A 的 AH_TASK_ID/AH_CONTEXT_ID/AH_RUN_DIR 泄露进任务 B，且排队任务支持 signal 即刻中止
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-p3-rev-"));
  const scriptPath = path.join(tmpDir, "env-echo-warm.mjs");
  fs.writeFileSync(
    scriptPath,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  const reply = () => {
    process.stdout.write(JSON.stringify({
      id: req.id,
      text: JSON.stringify({
        envTask: process.env.AH_TASK_ID || "",
        envCtx: process.env.AH_CONTEXT_ID || "",
        envRunDir: process.env.AH_RUN_DIR || "",
        reqTask: req.task_id || "",
        reqRunDir: req.run_dir || "",
      }),
    }) + "\\n");
  };
  if (req.prompt === "SLOW_TURN") setTimeout(reply, 400);
  else reply();
});
`
  );
  const pool = new WarmWorkerPool({ maxWarmWorkers: 2, idleTtlMs: 30_000, logger: { log() {}, warn() {}, error() {} } });
  const worker = {
    key: "env-echo",
    warm_protocol: "ndjson-stdio",
    warm_command: `"${process.execPath}" "${scriptPath}"`,
  };
  try {
    const rA = await pool.execute({
      worker,
      prompt: "turn A",
      task: { id: "tsk_A", context_id: "ctx_A" },
      cwd: tmpDir,
      env: { AH_TASK_ID: "tsk_A", AH_CONTEXT_ID: "ctx_A", AH_RUN_DIR: "/runs/tsk_A", AH_WORKER_KEY: "env-echo" },
    });
    const rB = await pool.execute({
      worker,
      prompt: "turn B",
      task: { id: "tsk_B", context_id: "ctx_B" },
      cwd: tmpDir,
      env: { AH_TASK_ID: "tsk_B", AH_CONTEXT_ID: "ctx_B", AH_RUN_DIR: "/runs/tsk_B", AH_WORKER_KEY: "env-echo" },
    });
    const outB = JSON.parse(JSON.parse(rB.stdout).result);
    assert.equal(outB.envTask, "", "热进程 env 绝不得泄露首单 AH_TASK_ID");
    assert.equal(outB.envCtx, "", "热进程 env 绝不得泄露首单 AH_CONTEXT_ID");
    assert.equal(outB.envRunDir, "", "热进程 env 绝不得泄露首单 AH_RUN_DIR");
    assert.equal(outB.reqTask, "tsk_B", "每轮应通过请求帧传递当轮 task_id");
    assert.equal(outB.reqRunDir, "/runs/tsk_B", "每轮应通过请求帧传递当轮 run_dir");
    assert.equal(rA.pid, rB.pid);

    // 排队中的轮次在 signal 中止时应立即返回，不等待前序 400ms 轮次结束
    const slowP = pool.execute({ worker, prompt: "SLOW_TURN", task: { id: "tsk_slow", context_id: "ctx_s" }, cwd: tmpDir });
    const ac = new AbortController();
    const t0 = performance.now();
    setTimeout(() => ac.abort(), 30);
    const queuedAborted = await pool.execute({
      worker,
      prompt: "queued",
      task: { id: "tsk_q", context_id: "ctx_q" },
      cwd: tmpDir,
      signal: ac.signal,
    });
    const abortMs = performance.now() - t0;
    assert.equal(queuedAborted.signal, "SIGTERM");
    assert.ok(abortMs < 200, `排队轮次中止应立刻退出，实测 ${abortMs.toFixed(1)}ms`);
    await slowP;

    // 4) P2: Telemetry 不将机主审批拒绝 (rejected) 计为节点连败退化
    const tel = new CapabilityTelemetry();
    for (let i = 1; i <= 4; i++) {
      tel.recordTaskOutcome({ id: `rej_${i}`, to_agent_id: "ag-rej", state: "rejected", created_at: 1000, claimed_at: 1010, completed_at: 1020 });
    }
    assert.equal(tel.getAgentTelemetry("ag-rej").consecutive_failures, 0);
    assert.equal(tel.getAgentTelemetry("ag-rej").health_status, "unknown");
  } finally {
    await pool.stopAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Phase 8A: WarmWorkerPool 单元加固（worktree/receipt_schema/空 context_id 禁入池、thinkingLevel 异常透传、evictByContext 与 exited 守卫）", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-p8a-unit-"));
  const claudeMock = path.join(tmpDir, "mock-claude.mjs");
  fs.writeFileSync(
    claudeMock,
    `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "sess_" + process.pid }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "sess_" + process.pid, result: "ok:" + process.pid }) + "\\n");
});
`
  );

  const pool = new WarmWorkerPool({ maxWarmWorkers: 2, idleTtlMs: 30_000, logger: { log() {}, warn() {}, error() {} } });
  const worker = {
    key: "claude",
    platform: "claude-code",
    warm_protocol: "claude-stream-json",
    command: `"${process.execPath}" "${claudeMock}" -p --output-format json {prompt}`,
    model_catalog: [{ id: "embed-only-model", options: { thinking_embedded: true } }],
  };

  try {
    // 1. P0-1: receipt_schema 必须回退冷执行，不得进热池
    const rSchemaParam = await pool.execute({
      worker,
      prompt: "hello",
      task: { id: "t_s1", context_id: "ctx_s1", params: { receipt_schema: { type: "object", properties: { ok: { type: "boolean" } } } } },
      cwd: tmpDir,
    });
    assert.equal(rSchemaParam.fallbackToCold, true);
    assert.equal(rSchemaParam.reason, "receipt_schema_requires_cold");
    assert.equal(pool.stats().size, 0);

    const rSchemaArg = await pool.execute({
      worker,
      prompt: "hello",
      task: { id: "t_s2", context_id: "ctx_s2" },
      schemaJson: '{"type":"object"}',
      cwd: tmpDir,
    });
    assert.equal(rSchemaArg.fallbackToCold, true);
    assert.equal(rSchemaArg.reason, "receipt_schema_requires_cold");
    assert.equal(pool.stats().size, 0);

    // 2. P0-2: worktree 隔离（params.isolation 或 AH_WORKTREE_PATH）必须回退冷执行，不得进热池
    const rWtParam = await pool.execute({
      worker,
      prompt: "hello",
      task: { id: "t_wt1", context_id: "ctx_wt1", params: { isolation: "worktree" } },
      cwd: tmpDir,
    });
    assert.equal(rWtParam.fallbackToCold, true);
    assert.equal(rWtParam.reason, "worktree_isolation_requires_cold");
    assert.equal(pool.stats().size, 0);

    const rWtEnv = await pool.execute({
      worker,
      prompt: "hello",
      task: { id: "t_wt2", context_id: "ctx_wt2" },
      env: { AH_WORKTREE_PATH: path.join(tmpDir, "wt") },
      cwd: tmpDir,
    });
    assert.equal(rWtEnv.fallbackToCold, true);
    assert.equal(rWtEnv.reason, "worktree_isolation_requires_cold");
    assert.equal(pool.stats().size, 0);

    // 3. P1-3a: claude-stream-json 空 context_id 必须回退冷执行，禁止空上下文撞池串台
    const rEmptyCtx = await pool.execute({
      worker,
      prompt: "hello",
      task: { id: "t_empty", context_id: "   " },
      cwd: tmpDir,
    });
    assert.equal(rEmptyCtx.fallbackToCold, true);
    assert.equal(rEmptyCtx.reason, "missing_context_id_for_stateful_warm");
    assert.equal(pool.stats().size, 0);

    // 4. P1-2: 不受支持的思考等级配置必须抛出 thinking_not_supported，绝不静默丢弃
    await assert.rejects(
      () =>
        pool.execute({
          worker,
          prompt: "hello",
          task: { id: "t_think", context_id: "ctx_think" },
          model: "embed-only-model",
          thinkingLevel: "high",
          cwd: tmpDir,
        }),
      (err) => err?.code === "thinking_not_supported" && err?.statusCode === 400
    );
    assert.equal(pool.stats().size, 0);

    // 5. P1-3b: evictByContext 仅精准驱逐匹配 (workerKey, contextId) 的条目并终止进程
    const rA = await pool.execute({
      worker,
      prompt: "hi A",
      task: { id: "t_a1", context_id: "ctx_A" },
      cwd: tmpDir,
    });
    const rB = await pool.execute({
      worker,
      prompt: "hi B",
      task: { id: "t_b1", context_id: "ctx_B" },
      cwd: tmpDir,
    });
    assert.equal(rA.warm, true);
    assert.equal(rA.protocol, "claude-stream-json");
    assert.equal(rB.warm, true);
    assert.equal(pool.stats().size, 2);

    assert.equal(pool.evictByContext("claude", "ctx_A", "stale_session"), 1);
    assert.equal(pool.stats().size, 1, "仅应驱逐 ctx_A，保留 ctx_B");
    assert.equal(await waitUntilDead(rA.pid), true, "被驱逐的热进程应退出");
    assert.equal(pool.evictByContext("claude", "", "stale_session"), 0, "空 context_id 不得误驱逐任何条目");

    // 5b. P3-1: 满池状态下若新请求因无效 thinkingLevel 抛错，不得误驱逐无辜空闲热进程
    const rC = await pool.execute({
      worker,
      prompt: "hi C",
      task: { id: "t_c1", context_id: "ctx_C" },
      cwd: tmpDir,
    });
    assert.equal(pool.stats().size, 2);
    await assert.rejects(
      () =>
        pool.execute({
          worker,
          prompt: "bad think on full pool",
          task: { id: "t_bad_full", context_id: "ctx_bad_full" },
          model: "embed-only-model",
          thinkingLevel: "high",
          cwd: tmpDir,
        }),
      (err) => err?.code === "thinking_not_supported"
    );
    assert.equal(pool.stats().size, 2, "命令构建失败不得误驱逐满池中的既有空闲条目");
    const rBAgain = await pool.execute({
      worker,
      prompt: "hi B2",
      task: { id: "t_b2", context_id: "ctx_B" },
      cwd: tmpDir,
    });
    assert.equal(rBAgain.pid, rB.pid, "既有空闲热进程 ctx_B 应原样保留未受波及");
    assert.ok(rC.pid > 0);

    // 6. P2-1: 已退出条目调用 _terminateEntryChild 与 win32 killEntryProcess 均不得挂定时器或误调 taskkill
    let killCalled = false;
    const fakeExitedEntry = {
      terminated: false,
      exited: true,
      child: {
        pid: 999999,
        exitCode: 0,
        signalCode: null,
        stdin: { end() {} },
        kill() {
          killCalled = true;
        },
      },
      currentTurn: null,
      forceTimer: null,
    };
    pool._terminateEntryChild(fakeExitedEntry, "test_exited");
    assert.equal(fakeExitedEntry.forceTimer, null, "已退出进程不应再注册 SIGKILL 定时器");
    assert.equal(killCalled, false);

    const taskkillCalls = [];
    const stubExecFile = (file, args) => {
      taskkillCalls.push({ file, args });
    };
    assert.equal(
      killEntryProcess(
        { pid: 42424, exitCode: 0, signalCode: null, kill() {} },
        "SIGTERM",
        { exited: false, platform: "win32", execFileFn: stubExecFile }
      ),
      false,
      "win32 exitCode 非 null 时必须跳过 taskkill"
    );
    assert.equal(
      killEntryProcess(
        { pid: 42425, exitCode: null, signalCode: "SIGTERM", kill() {} },
        "SIGTERM",
        { exited: false, platform: "win32", execFileFn: stubExecFile }
      ),
      false,
      "win32 signalCode 非 null 时必须跳过 taskkill"
    );
    assert.equal(
      killEntryProcess(
        { pid: 42426, exitCode: null, signalCode: null, kill() {} },
        "SIGTERM",
        { exited: true, platform: "win32", execFileFn: stubExecFile }
      ),
      false,
      "win32 exited=true 时必须跳过 taskkill"
    );
    assert.equal(taskkillCalls.length, 0);
    assert.equal(
      killEntryProcess(
        { pid: 42427, exitCode: null, signalCode: null, kill() {} },
        "SIGTERM",
        { exited: false, platform: "win32", execFileFn: stubExecFile }
      ),
      true,
      "win32 存活子进程应按整树调用 taskkill"
    );
    assert.deepEqual(taskkillCalls, [{ file: "taskkill", args: ["/pid", "42427", "/T", "/F"] }]);
  } finally {
    await pool.stopAll();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("Phase 8A: DeviceDaemon 端到端集成（schema/worktree 绕过热池、claude 热流强制 jsonl 解析不丢 assistant 帧、stale_session 驱逐热池重跑）", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-p8a-e2e-"));
  const repoDir = path.join(tmpDir, "repo");
  const cfgDir = path.join(tmpDir, "cfg");
  const cliLogPath = path.join(tmpDir, "cli-invocations.jsonl");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(cfgDir, { recursive: true });

  // 初始化真实临时 Git 仓库，验证 worktree 隔离任务走冷执行且目录回收零僵尸进程
  execFileSync("git", ["init", "-q"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir, stdio: "ignore" });
  fs.writeFileSync(path.join(repoDir, "README.md"), "hello\n");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

  const mockClaude = path.join(tmpDir, "claude-dual.mjs");
  fs.writeFileSync(
    mockClaude,
    `import fs from "node:fs";
import readline from "node:readline";
const logPath = ${JSON.stringify(cliLogPath)};
const args = process.argv.slice(2);
const isWarm = args.includes("--input-format") && args.includes("stream-json");
const resumeIdx = args.indexOf("--resume");
const resumeId = resumeIdx >= 0 ? args[resumeIdx + 1] : "";
const schemaIdx = args.indexOf("--json-schema");
const hasSchema = schemaIdx >= 0;
fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, isWarm, cwd: process.cwd(), hasSchema, resumeId, args }) + "\\n");

if (!isWarm) {
  let out = { type: "result", subtype: "success", is_error: false, session_id: "cold_" + process.pid, result: hasSchema ? JSON.stringify({ status: "ok", mode: "cold_schema" }) : "cold_ok:" + process.cwd() };
  process.stdout.write(JSON.stringify(out) + "\\n");
  process.exit(0);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  if (resumeId === "sess_stale_dead") {
    process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: resumeId }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "No conversation found with session ID: sess_stale_dead" }] },
    }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "result", subtype: "error", is_error: true, session_id: resumeId, result: "" }) + "\\n");
    return;
  }
  const sid = "warm_" + process.pid;
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: sid }) + "\\n");
  process.stdout.write(JSON.stringify({
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text: "前序assistant帧正文:" + process.pid }] },
  }) + "\\n");
  // 故意让末行 result 为空串，验证 DeviceDaemon 必须以 outputMode="jsonl" 解析以保留前序 assistant 帧
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: sid, result: "" }) + "\\n");
});
`
  );

  saveWorkersJson(cfgDir, [
    {
      key: "claude",
      platform: "claude-code",
      enabled: true,
      cwd: repoDir,
      warm_protocol: "claude-stream-json",
      command: `"${process.execPath}" "${mockClaude}" -p --output-format json {prompt}`,
      resume_command: `"${process.execPath}" "${mockClaude}" -p --output-format json --resume {session} {prompt}`,
      timeout_sec: 30,
    },
  ]);

  const rt = await startHubRuntime({
    configDir: cfgDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "tok_p8a" },
    withDeviceDaemon: false,
  });

  const { device: dev, token: devToken } = rt.store.upsertDevice({ id: "dev-p8a", name: "Dev P8A", issueToken: true });
  const daemon = new DeviceDaemon({
    configDir: cfgDir,
    hubUrl: rt.url,
    deviceId: dev.id,
    token: devToken,
    homeDir: tmpDir,
    logger: { log() {}, warn() {}, error() {}, debug() {} },
  });

  try {
    await daemon.syncNow();
    const agentId = `${dev.id}--claude`;
    const readInvocations = () =>
      fs.existsSync(cliLogPath)
        ? fs.readFileSync(cliLogPath, "utf8").trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
        : [];

    // 1. P0-1: 声明 receipt_schema 的任务必须跳过热池，走冷启动透传 --json-schema
    const tSchema = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: agentId,
      title: "Schema 任务",
      inputText: "return schema json",
      params: {
        receipt_schema: {
          type: "object",
          required: ["status", "mode"],
          properties: { status: { type: "string" }, mode: { type: "string" } },
        },
      },
    }).tasks[0];
    const cSchema = rt.taskService.claimTaskById(tSchema.id, { claimant: agentId });
    await daemon.executeTask(cSchema);
    const doneSchema = rt.taskService.getTaskDetail(tSchema.id);
    assert.equal(doneSchema.state, "completed");
    assert.deepEqual(doneSchema.receipt?.data, { status: "ok", mode: "cold_schema" });
    assert.equal(daemon.warmPool.stats().size, 0, "receipt_schema 任务不得在热池中创建常驻进程");
    const inv1 = readInvocations();
    assert.equal(inv1.at(-1).isWarm, false);
    assert.equal(inv1.at(-1).hasSchema, true, "冷启动应原生透传 --json-schema");

    // 2. P0-2: isolation="worktree" 必须跳过热池，任务结束后 worktree 干净删除且热池仍为 0
    const tWt = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: agentId,
      title: "Worktree 任务",
      inputText: "work in isolated worktree",
      params: { isolation: "worktree" },
    }).tasks[0];
    const cWt = rt.taskService.claimTaskById(tWt.id, { claimant: agentId });
    await daemon.executeTask(cWt);
    const doneWt = rt.taskService.getTaskDetail(tWt.id);
    assert.equal(doneWt.state, "completed");
    assert.equal(daemon.warmPool.stats().size, 0, "worktree 任务不得在热池中留存僵尸进程");
    const inv2 = readInvocations();
    assert.equal(inv2.at(-1).isWarm, false);
    const wtCwdNorm = path.resolve(inv2.at(-1).cwd).toLowerCase();
    assert.notEqual(wtCwdNorm, path.resolve(repoDir).toLowerCase());
    assert.notEqual(wtCwdNorm, path.resolve(fs.realpathSync(repoDir)).toLowerCase());
    assert.equal(fs.existsSync(inv2.at(-1).cwd), false, "临时 worktree 目录应在任务完成后无锁冲突删除");

    // 3. P1-1: 常规 claude-stream-json 热池任务末行 result="" 时，必须走 jsonl 解析保留前序 assistant 帧正文
    const ctxWarm = "ctx_p8a_warm_jsonl";
    const tWarm = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: agentId,
      contextId: ctxWarm,
      title: "热流 JSONL 解析任务",
      inputText: "run warm",
    }).tasks[0];
    const cWarm = rt.taskService.claimTaskById(tWarm.id, { claimant: agentId });
    await daemon.executeTask(cWarm);
    const doneWarm = rt.taskService.getTaskDetail(tWarm.id);
    assert.equal(doneWarm.state, "completed");
    assert.match(doneWarm.receipt?.text || "", /^前序assistant帧正文:\d+$/, "热流必须走 jsonl 保留前序 assistant 帧正文");
    assert.equal(daemon.warmPool.stats().size, 1);

    // 4. P1-3: stale_session 触发时，必须同步驱逐热池中旧进程并在全新进程上重建成功
    const ctxStale = "ctx_p8a_stale";
    daemon.sessionStore.save(ctxStale, "claude", { sessionId: "sess_stale_dead", taskId: "prev_t" });
    const tStale = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: agentId,
      contextId: ctxStale,
      title: "过期会话重建任务",
      inputText: "recover stale session",
    }).tasks[0];
    const cStale = rt.taskService.claimTaskById(tStale.id, { claimant: agentId });
    await daemon.executeTask(cStale);
    const doneStale = rt.taskService.getTaskDetail(tStale.id);
    assert.equal(doneStale.state, "completed", "stale_session 清理并驱逐热池后应重试成功");
    assert.match(doneStale.receipt?.text || "", /^前序assistant帧正文:\d+$/);
    const invAll = readInvocations();
    const staleWarmInvs = invAll.filter((x) => x.isWarm && x.resumeId === "sess_stale_dead");
    const freshWarmInv = invAll.at(-1);
    assert.equal(staleWarmInvs.length, 1, "首次尝试应命中带旧 resume 的热进程");
    assert.equal(freshWarmInv.isWarm, true);
    assert.equal(freshWarmInv.resumeId, "", "重建重试应使用无 --resume 的全新热进程");
    assert.notEqual(freshWarmInv.pid, staleWarmInvs[0].pid, "旧热进程必须被 evictByContext 驱逐换新 PID");
    assert.equal(await waitUntilDead(staleWarmInvs[0].pid), true, "被驱逐的过期热进程应已终止");
  } finally {
    await daemon.stop({ graceMs: 0 });
    await rt.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
