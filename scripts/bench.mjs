// 独立零依赖性能基准脚本（node scripts/bench.mjs）。
// 在隔离临时目录中构造 1k / 10k 任务规模数据库并测量核心读写、HTTP /api/v1/state 与静态资产 304 延迟。

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { runDetachedCommand } from "../src/core/proc.mjs";
import { TaskService } from "../src/core/task-service.mjs";
import { WarmWorkerPool } from "../src/core/worker-transport.mjs";
import { HubStore, hashToken } from "../src/store/db.mjs";

function parseScales(argv) {
  const idx = argv.indexOf("--scales");
  if (idx >= 0 && argv[idx + 1]) {
    const nums = argv[idx + 1]
      .split(",")
      .map((s) => Math.trunc(Number(s.trim())))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (nums.length > 0) return nums;
  }
  return [1000, 10000];
}

function measureSync(label, iterations, fn) {
  // 预热 1 次
  fn();
  const samples = [];
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    fn();
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  const sum = samples.reduce((acc, v) => acc + v, 0);
  const p50 = samples[Math.floor(samples.length * 0.5)] || 0;
  const p95 = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.95))] || 0;
  return {
    metric: label,
    iterations,
    avg_ms: Number((sum / samples.length).toFixed(3)),
    p50_ms: Number(p50.toFixed(3)),
    p95_ms: Number(p95.toFixed(3)),
  };
}

async function measureAsync(label, iterations, fn) {
  await fn();
  const samples = [];
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    await fn();
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  const sum = samples.reduce((acc, v) => acc + v, 0);
  const p50 = samples[Math.floor(samples.length * 0.5)] || 0;
  const p95 = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.95))] || 0;
  return {
    metric: label,
    iterations,
    avg_ms: Number((sum / samples.length).toFixed(3)),
    p50_ms: Number(p50.toFixed(3)),
    p95_ms: Number(p95.toFixed(3)),
  };
}

function seedTasks(store, count) {
  const now = Date.now();
  store.transaction(() => {
    for (let i = 0; i < 6; i++) {
      store.createAgent({
        id: `bench-agent-${i}`,
        name: `Bench Agent ${i}`,
        role: i === 0 ? "leader" : "worker",
        platform: "generic-http",
        summary: `Benchmark worker ${i}`,
      });
    }
    const insertTask = store.db.prepare(`
      INSERT INTO tasks (
        id, context_id, from_node, to_agent_id, title, input_text,
        params_json, attachments_json, state, priority, source,
        progress_json, receipt_json, retry_count, max_retries, timeout_sec,
        created_at, updated_at, completed_at, changed_seq
      ) VALUES (?, ?, ?, ?, ?, ?, '{}', '[]', ?, 5, 'direct', '{}', ?, 0, 2, 600, ?, ?, ?, ?)
    `);
    const threadCount = Math.max(50, Math.floor(count / 5));
    for (let i = 0; i < count; i++) {
      const tid = `tsk_bench_${i}`;
      const cid = `ctx_bench_${i % threadCount}`;
      const agentId = `bench-agent-${1 + (i % 5)}`;
      const isWorking = i % 20 === 0;
      const state = isWorking ? "working" : "completed";
      const createdAt = now - (count - i) * 1000;
      const receipt = isWorking
        ? null
        : JSON.stringify({
            summary: `Summary for task ${i}`,
            text: `Detailed benchmark output payload for task ${i} with searchable keyword alpha_token_${i % 97}.`,
          });
      insertTask.run(
        tid,
        cid,
        "owner",
        agentId,
        `Benchmark task ${i} #alpha_${i % 43}`,
        `Execute benchmark workload item ${i}`,
        state,
        receipt,
        createdAt,
        createdAt + 50,
        isWorking ? null : createdAt + 50,
        i + 1
      );
    }
    store.setMeta("seq", String(count));
  });
}

async function runScaleBench(taskCount) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ah-bench-${taskCount}-`));
  try {
    const dbPath = path.join(dir, "hub.db");
    const store = new HubStore(dbPath);
    seedTasks(store, taskCount);
    const taskService = new TaskService(store);

    const dbResults = [
      measureSync("store.listTasks(summaryOnly, limit=300)", 25, () => {
        store.listTasks({ limit: 300, summaryOnly: true });
      }),
      measureSync("taskService.listThreadsPage(limit=60)", 25, () => {
        taskService.listThreadsPage({ limit: 60 });
      }),
      measureSync("taskService.getThread(ctx_bench_0)", 25, () => {
        taskService.getThread("ctx_bench_0");
      }),
      measureSync("taskService.searchThreads(alpha_token_7)", 25, () => {
        taskService.searchThreads({ query: "alpha_token_7", limit: 30 });
      }),
      measureSync("taskService.reclaimStale()", 15, () => {
        taskService.reclaimStale();
      }),
    ];
    store.close();

    const rt = await startHubRuntime({
      configDir: dir,
      listen: "127.0.0.1:0",
      env: { AH_API_TOKEN: "bench_owner_tok", AH_NO_DEVICE: "1" },
      withDeviceDaemon: false,
    });
    try {
      const headers = { Authorization: "Bearer bench_owner_tok" };
      const stateRes = await measureAsync("GET /api/v1/state (200)", 15, async () => {
        const r = await fetch(`${rt.url}/api/v1/state`, { headers });
        if (r.status !== 200) throw new Error(`unexpected state status ${r.status}`);
        await r.arrayBuffer();
      });

      const firstJs = await fetch(`${rt.url}/app.js`);
      const jsEtag = firstJs.headers.get("etag") || "";
      await firstJs.arrayBuffer();
      const static304Res = await measureAsync("GET /app.js (304 If-None-Match)", 30, async () => {
        const r = await fetch(`${rt.url}/app.js`, { headers: { "If-None-Match": jsEtag } });
        if (r.status !== 304) throw new Error(`unexpected 304 status ${r.status}`);
        await r.arrayBuffer();
      });

      return {
        tasks: taskCount,
        metrics: [...dbResults, stateRes, static304Res],
      };
    } finally {
      await rt.stop();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 测量热进程池 steady-state IPC 与冷启动差距，以及 MCP leader tools/list 与 20 任务上下文 wire 体积。
async function runRuntimeBench() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-bench-runtime-"));
  const hubDir = path.join(dir, "hub");
  fs.mkdirSync(hubDir, { recursive: true });
  const warmScript = path.join(dir, "warm-worker.mjs");
  const coldScript = path.join(dir, "cold-worker.mjs");

  fs.writeFileSync(
    warmScript,
    [
      'import readline from "node:readline";',
      'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
      'rl.on("line", (line) => {',
      "  if (!line.trim()) return;",
      "  const req = JSON.parse(line);",
      '  process.stdout.write(JSON.stringify({ id: req.id, text: `warm:${req.prompt}`, session_id: "s_bench" }) + "\\n");',
      "});",
    ].join("\n")
  );
  fs.writeFileSync(coldScript, 'process.stdout.write(JSON.stringify({ result: "cold_ok" }) + "\\n");\n');

  const pool = new WarmWorkerPool({ maxWarmWorkers: 2, idleTtlMs: 30_000 });
  let rt = null;
  try {
    const worker = {
      key: "bench-warm",
      platform: "generic",
      warm_protocol: "ndjson-stdio",
      command: `"${process.execPath}" "${warmScript}"`,
    };
    const coldCmd = `"${process.execPath}" "${coldScript}"`;

    // 5 次冷启动平均单轮耗时
    const coldT0 = performance.now();
    for (let i = 0; i < 5; i++) {
      const r = await runDetachedCommand(coldCmd, null, 10, dir);
      if (r.code !== 0) throw new Error(`cold bench failed: ${r.stderr}`);
    }
    const coldMs = Number(((performance.now() - coldT0) / 5).toFixed(3));

    // 先预热首轮（含 spawn），再测 20 轮稳态 IPC 平均单轮耗时
    const warmup = await pool.execute({
      worker,
      prompt: "warmup",
      task: { id: "tsk_warmup", context_id: "ctx_bench_warm" },
      cwd: dir,
    });
    if (warmup.fallbackToCold || warmup.code !== 0) {
      throw new Error(`warm bench warmup failed: ${warmup.reason || warmup.stderr}`);
    }
    const warmT0 = performance.now();
    for (let i = 0; i < 20; i++) {
      const r = await pool.execute({
        worker,
        prompt: `turn-${i}`,
        task: { id: `tsk_w_${i}`, context_id: "ctx_bench_warm" },
        cwd: dir,
      });
      if (r.fallbackToCold || r.code !== 0) {
        throw new Error(`warm bench turn ${i} failed: ${r.reason || r.stderr}`);
      }
    }
    const warmMs = Number(((performance.now() - warmT0) / 20).toFixed(3));
    const speedupX = Number((coldMs / Math.max(warmMs, 0.001)).toFixed(2));
    await pool.stopAll();

    // MCP tools/list (leader) 与 20 任务 context a2a_inspect(context) 真实 HTTP wire 字节体积
    rt = await startHubRuntime({
      configDir: hubDir,
      listen: "127.0.0.1:0",
      env: { AH_API_TOKEN: "bench_rt_owner", AH_NO_DEVICE: "1" },
      withDeviceDaemon: false,
    });
    rt.store.createAgent({ id: "bench-leader", name: "Bench Leader", role: "leader" });
    rt.store.createAgent({ id: "bench-worker", name: "Bench Worker", role: "worker", platform: "generic-http" });

    const oauthClient = rt.store.createOAuthClient({
      clientName: "Bench MCP",
      redirectUris: ["http://127.0.0.1:42999/cb"],
    });
    const now = Date.now();
    const mcpTok = `ah_oa_${crypto.randomBytes(16).toString("base64url")}`;
    rt.store.createOAuthGrant({
      clientId: oauthClient.client_id,
      clientName: "Bench MCP",
      actorId: "bench-leader",
      accessTokenHash: hashToken(mcpTok),
      accessTokenExpiresAt: now + 3600_000,
      refreshTokenHash: hashToken(`ah_or_${crypto.randomBytes(16).toString("base64url")}`),
      refreshTokenExpiresAt: now + 86400_000,
      now,
    });

    const ctxId = "ctx_bench_mcp_20";
    for (let i = 0; i < 20; i++) {
      const d = rt.taskService.dispatchTasks({
        fromNode: "bench-leader",
        to: "bench-worker",
        contextId: ctxId,
        title: `MCP Bench Task ${i}`,
        inputText: `Input payload #${i} ` + "I".repeat(400),
      });
      const tid = d.tasks[0].id;
      rt.taskService.claimTaskById(tid, { claimant: "bench-worker" });
      rt.taskService.complete(tid, {
        actorId: "bench-worker",
        summary: `Summary #${i}`,
        text: `Output payload #${i} ` + "O".repeat(800),
      });
    }

    const mcpHeaders = {
      Authorization: `Bearer ${mcpTok}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    const toolsListResp = await fetch(`${rt.url}/api/v1/mcp`, {
      method: "POST",
      headers: mcpHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    if (toolsListResp.status !== 200) throw new Error(`tools/list HTTP ${toolsListResp.status}`);
    const toolsListWire = await toolsListResp.text();
    const toolsListBytes = Buffer.byteLength(toolsListWire, "utf8");

    const inspectResp = await fetch(`${rt.url}/api/v1/mcp`, {
      method: "POST",
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "a2a_inspect", arguments: { view: "context", context_id: ctxId } },
      }),
    });
    if (inspectResp.status !== 200) throw new Error(`a2a_inspect HTTP ${inspectResp.status}`);
    const inspectWire = await inspectResp.text();
    const inspectContextBytes = Buffer.byteLength(inspectWire, "utf8");

    return {
      warm_worker: {
        cold_turns: 5,
        warm_turns: 20,
        cold_ms: coldMs,
        warm_ms: warmMs,
        speedup_x: speedupX,
      },
      mcp_wire: {
        tools_list_leader_bytes: toolsListBytes,
        inspect_context_20_tasks_bytes: inspectContextBytes,
      },
      metrics: [
        {
          metric: "WarmWorkerPool (5 cold vs 20 warm)",
          cold_ms: coldMs,
          warm_ms: warmMs,
          speedup_x: speedupX,
          wire_bytes: "-",
        },
        {
          metric: "MCP tools/list (leader)",
          cold_ms: "-",
          warm_ms: "-",
          speedup_x: "-",
          wire_bytes: toolsListBytes,
        },
        {
          metric: "MCP a2a_inspect(context, 20 tasks)",
          cold_ms: "-",
          warm_ms: "-",
          speedup_x: "-",
          wire_bytes: inspectContextBytes,
        },
      ],
    };
  } finally {
    await pool.stopAll().catch(() => {});
    if (rt) await rt.stop().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const scales = parseScales(process.argv.slice(2));
  const results = [];
  for (const scale of scales) {
    results.push(await runScaleBench(scale));
  }
  const runtimeBench = await runRuntimeBench();

  console.log("=== a2a-hub Performance Benchmark ===");
  for (const group of results) {
    console.log(`\n[Scale: ${group.tasks} tasks]`);
    console.table(group.metrics);
  }
  console.log("\n[Runtime & MCP Wire]");
  console.table(runtimeBench.metrics);
  console.log("\nJSON_SUMMARY:" + JSON.stringify({ scales: results, runtime: runtimeBench }));
}

await main();
