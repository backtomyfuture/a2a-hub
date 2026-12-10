// 独立零依赖性能基准脚本（node scripts/bench.mjs）。
// 在隔离临时目录中构造 1k / 10k 任务规模数据库并测量核心读写、HTTP /api/v1/state 与静态资产 304 延迟。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { TaskService } from "../src/core/task-service.mjs";
import { HubStore } from "../src/store/db.mjs";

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

async function main() {
  const scales = parseScales(process.argv.slice(2));
  const results = [];
  for (const scale of scales) {
    results.push(await runScaleBench(scale));
  }

  console.log("=== a2a-hub Performance Benchmark ===");
  for (const group of results) {
    console.log(`\n[Scale: ${group.tasks} tasks]`);
    console.table(group.metrics);
  }
  console.log("\nJSON_SUMMARY:" + JSON.stringify({ scales: results }));
}

await main();
