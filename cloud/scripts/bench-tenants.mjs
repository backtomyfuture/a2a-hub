#!/usr/bin/env node
// a2a-hub 托管云多租户容量、独库 SQLite 调优、遥测预热与冷启动基准脚本（PR11）
//
// 设计约束：
// 1. 零外部依赖（仅用 Node >= 24 内置模块 + 仓内 src/ + 可选联调 cloud/tenant-pool.mjs）。
// 2. 所有数据均在 os.tmpdir() 临时目录生成并在退出时彻底清理，绝不触碰 ~/.a2a-hub 或真实数据目录。
// 3. 纯本地离线测量，不发起任何真实网络请求、不监听公网端口、不做真实部署变更。
// 4. 默认轻量规模（几秒内完成）；目标机压测可通过 CLI 参数调大 --tenants / --max-hot / --rounds 等。

import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

import { startHubRuntime } from "../../src/core/hub-runtime.mjs";
import { CapabilityTelemetry, VALID_TASK_CATEGORIES } from "../../src/core/telemetry.mjs";
import { HubStore } from "../../src/store/db.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");

function printHelp() {
  console.log(`用法: node cloud/scripts/bench-tenants.mjs [options]

默认轻量级本地基准（临时数据、不触网、不部署），用于：
  1) 对比每户独库 SQLite 默认配置与托管调优档（2–4 MiB 页缓存、较小 mmap、较短锁等待）；
  2) 对比 CapabilityTelemetry.warmup 原单次查询与分批读取的堆峰值、延迟与输出完全一致性；
  3) 测量多租户并发容量、冷启动耗时、独库隔离、冷热驱逐与事件循环延迟。

选项:
  --tenants <n>           租户总数（默认 5）
  --max-hot <n>           热池容量上限（默认 min(tenants, 4)，设小于 tenants 可测驱逐与冷重开）
  --concurrency <n>       并发请求数（默认 5）
  --tasks-per-tenant <n>  每户预置任务数（默认 120）
  --rounds <n>            冷热交替轮次（默认 2）
  --idle-ttl-ms <ms>      池空闲回收 TTL（默认 400）
  --telemetry-tasks <n>   遥测预热基准样本数（默认 1000）
  --batch-size <n>        遥测分批读取批大小（默认 100）
  --json                  以 JSON 输出完整结构化结果（便于留存目标机实测原始记录）
  --require-pool          若 cloud/tenant-pool.mjs 或 hosted 运行时未就绪则以非零退出
  -h, --help              显示此帮助
`);
}

function parseIntFlag(raw, fallback, min, max) {
  const n = Math.trunc(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function parseArgs(argv) {
  const opts = {
    tenants: 5,
    maxHot: null,
    concurrency: 5,
    tasksPerTenant: 120,
    rounds: 2,
    idleTtlMs: 400,
    telemetryTasks: 1000,
    batchSize: 100,
    json: false,
    requirePool: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      opts.help = true;
    } else if (a === "--json") {
      opts.json = true;
    } else if (a === "--require-pool") {
      opts.requirePool = true;
    } else if (a === "--tenants") {
      opts.tenants = parseIntFlag(argv[++i], opts.tenants, 1, 500);
    } else if (a === "--max-hot") {
      opts.maxHot = parseIntFlag(argv[++i], 4, 1, 500);
    } else if (a === "--concurrency") {
      opts.concurrency = parseIntFlag(argv[++i], opts.concurrency, 1, 200);
    } else if (a === "--tasks-per-tenant") {
      opts.tasksPerTenant = parseIntFlag(argv[++i], opts.tasksPerTenant, 10, 50_000);
    } else if (a === "--rounds") {
      opts.rounds = parseIntFlag(argv[++i], opts.rounds, 1, 2000);
    } else if (a === "--idle-ttl-ms") {
      opts.idleTtlMs = parseIntFlag(argv[++i], opts.idleTtlMs, 50, 3_600_000);
    } else if (a === "--telemetry-tasks") {
      opts.telemetryTasks = parseIntFlag(argv[++i], opts.telemetryTasks, 50, 20_000);
    } else if (a === "--batch-size") {
      opts.batchSize = parseIntFlag(argv[++i], opts.batchSize, 10, 1000);
    } else {
      throw new Error(`未知参数: ${a}（使用 --help 查看用法）`);
    }
  }
  if (opts.maxHot === null) {
    opts.maxHot = Math.max(1, Math.min(opts.tenants, opts.tenants > 1 ? opts.tenants - 1 : 1));
  }
  return opts;
}

function percentile(values, q) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1));
  return Number(sorted[idx].toFixed(2));
}

function summarizeMs(values) {
  if (!values.length) return { count: 0, p50_ms: 0, p95_ms: 0, max_ms: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50_ms: percentile(sorted, 0.5),
    p95_ms: percentile(sorted, 0.95),
    max_ms: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

function toMiB(bytes) {
  return Number((bytes / (1024 * 1024)).toFixed(2));
}

function memSnapshot() {
  const m = process.memoryUsage();
  return {
    rss_mb: toMiB(m.rss),
    heap_used_mb: toMiB(m.heapUsed),
    heap_total_mb: toMiB(m.heapTotal),
    external_mb: toMiB(m.external),
  };
}

function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    return String(pkg.version || "unknown");
  } catch {
    return "unknown";
  }
}

function readGitHeadShort() {
  try {
    const gitEntry = path.join(REPO_ROOT, ".git");
    let gitDir = gitEntry;
    if (fs.statSync(gitEntry).isFile()) {
      const ptr = fs.readFileSync(gitEntry, "utf8").trim();
      const match = /^gitdir:\s*(.+)$/.exec(ptr);
      if (match) gitDir = path.resolve(REPO_ROOT, match[1].trim());
    }
    const head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
    if (/^[0-9a-f]{7,40}$/i.test(head)) return head.slice(0, 7);
    const refMatch = /^ref:\s*(.+)$/.exec(head);
    if (!refMatch) return "unknown";
    const refName = refMatch[1].trim();
    const candidates = [gitDir];
    const commonDirFile = path.join(gitDir, "commondir");
    if (fs.existsSync(commonDirFile)) {
      const commonRel = fs.readFileSync(commonDirFile, "utf8").trim();
      if (commonRel) candidates.push(path.resolve(gitDir, commonRel));
    }
    for (const dir of candidates) {
      const refPath = path.join(dir, refName);
      if (fs.existsSync(refPath)) return fs.readFileSync(refPath, "utf8").trim().slice(0, 7);
      const packedPath = path.join(dir, "packed-refs");
      if (fs.existsSync(packedPath)) {
        const lines = fs.readFileSync(packedPath, "utf8").split(/\r?\n/);
        for (const line of lines) {
          if (!line || line.startsWith("#") || line.startsWith("^")) continue;
          const parts = line.split(" ");
          if (parts[1] === refName && parts[0]) return parts[0].slice(0, 7);
        }
      }
    }
    return "unknown";
  } catch {
    return "unknown";
  }
}

function collectEnvironment(opts) {
  const cpus = os.cpus() || [];
  return {
    timestamp: new Date().toISOString(),
    a2a_hub_version: readPackageVersion(),
    git_sha: readGitHeadShort(),
    node_version: process.version,
    platform: `${os.platform()} ${os.release()}`,
    arch: os.arch(),
    cpu_model: cpus[0]?.model || "unknown",
    cpu_count: cpus.length,
    total_mem_mb: toMiB(os.totalmem()),
    free_mem_mb: toMiB(os.freemem()),
    config: {
      tenants: opts.tenants,
      max_hot: opts.maxHot,
      concurrency: opts.concurrency,
      tasks_per_tenant: opts.tasksPerTenant,
      rounds: opts.rounds,
      idle_ttl_ms: opts.idleTtlMs,
      telemetry_tasks: opts.telemetryTasks,
      batch_size: opts.batchSize,
      hot_ratio: Number((Math.min(opts.maxHot, opts.tenants) / opts.tenants).toFixed(2)),
    },
  };
}

// 为单个临时租户目录生成独立隔离的 hub.db 与 server.secret，并写入唯一标记任务用于验证隔离性。
function seedTenantConfigDir(configDir, { tenantId, taskCount, payloadBytes = 512, baseNow = Date.now() }) {
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const secretPath = path.join(configDir, "server.secret");
  if (!fs.existsSync(secretPath)) {
    fs.writeFileSync(secretPath, crypto.randomBytes(32).toString("hex"), { mode: 0o600 });
  }
  const dbPath = path.join(configDir, "hub.db");
  const store = new HubStore(dbPath);
  try {
    store.createAgent({ id: "muse", role: "leader", kind: "cloud", name: "Muse", platform: "muse" });
    store.createAgent({ id: "writer", role: "worker", kind: "cloud", name: "Writer", platform: "claude-code" });
    store.createAgent({ id: "reviewer", role: "worker", kind: "cloud", name: "Reviewer", platform: "codex" });

    const filler = `tenant=${tenantId} `.repeat(Math.max(1, Math.ceil(payloadBytes / 24))).slice(0, payloadBytes);
    const models = ["claude-sonnet-4-6", "gpt-5.4", "gemini-2.5-pro"];
    const categories = ["coding", "research", "review", "quick", "general"];
    const failureClasses = ["task_error", "provider_error", "rate_limited", "quota_exhausted", "auth_expired"];

    store.transaction(() => {
      const insTask = store.stmt(`
        INSERT INTO tasks (
          id, context_id, from_node, to_agent_id, title, input_text, model, params_json,
          receipt_json, state, priority, source, created_at, claimed_at, updated_at, completed_at, changed_seq
        ) VALUES (?, ?, 'muse', ?, ?, ?, ?, ?, ?, ?, 5, 'direct', ?, ?, ?, ?, ?)
      `);
      const insMsg = store.stmt(`
        INSERT INTO messages (task_id, context_id, from_node, kind, body, data_json, attachments_json, created_at)
        VALUES (?, ?, ?, ?, ?, '{}', '[]', ?)
      `);

      for (let i = 0; i < taskCount; i++) {
        const tid = `tsk_${tenantId}_${i}`;
        const ctxId = i === 0 ? `ctx_marker_${tenantId}` : `ctx_shared_${i % 20}`;
        const agentId = i % 3 === 0 ? "reviewer" : "writer";
        const model = models[i % models.length];
        const cat = categories[i % categories.length];
        // 混合成功与失败终态，并在最近 24h 内注入不同 failure_class 以覆盖冷却态回放
        const isFailed = i % 7 === 0;
        const state = isFailed ? "failed" : "completed";
        const errClass = failureClasses[i % failureClasses.length];
        const ts = baseNow - (taskCount - i) * 15_000;
        const claimedAt = ts + 120 + (i % 400);
        const completedAt = claimedAt + 800 + (i % 2500);
        const title = i === 0 ? `ISOLATION_MARKER_${tenantId}` : `基准任务 ${cat} #${i}`;
        const inputText = `请处理 ${cat} 任务 #${i}（${tenantId}）。${filler}`;
        const paramsJson = JSON.stringify({ task_category: cat, bench_idx: i });
        const receipt = isFailed
          ? {
              summary: `failed #${i}`,
              text: `error ${errClass}: ${filler.slice(0, 240)}`,
              meta: {
                error_class: errClass,
                error_provider: model.startsWith("claude") ? "anthropic" : model.startsWith("gpt") ? "openai" : "google",
                actual_model: model,
                ...(errClass === "rate_limited" ? { reset_at: new Date(baseNow + 180_000).toISOString() } : {}),
              },
            }
          : {
              summary: `done #${i}`,
              text: `完成结论 #${i}（${tenantId}）：${filler}`,
              data: { idx: i, tenant: tenantId },
              meta: { actual_model: model },
            };

        insTask.run(
          tid,
          ctxId,
          agentId,
          title,
          inputText,
          model,
          paramsJson,
          JSON.stringify(receipt),
          state,
          ts,
          claimedAt,
          completedAt,
          completedAt,
          i + 1
        );
        insMsg.run(tid, ctxId, "muse", "question", `确认 ${tenantId} 任务 #${i}`, ts + 50);
      }
      store.setMeta("seq", String(taskCount));
    });
    store.checkpointWal("TRUNCATE");
  } finally {
    store.close();
  }
  return dbPath;
}

function dbFootprintBytes(dbPath) {
  let total = 0;
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      total += fs.statSync(`${dbPath}${suffix}`).size;
    } catch {}
  }
  return total;
}

// === 基准 1：每户独库 SQLite PRAGMA 对比 ===
// 对比 HubStore 现有默认（64 MiB cache / 256 MiB mmap / 5000ms busy_timeout）
// 与托管候选档（4 MiB / 2 MiB cache、较小 mmap、较短 busy_timeout）。
function runSqlitePragmaBenchmark(tmpRoot, opts) {
  const profiles = [
    {
      name: "default_self_hosted",
      description: "HubStore 默认：64 MiB cache / 256 MiB mmap / 5000ms busy_timeout",
      pragmas: [
        "PRAGMA cache_size = -65536;",
        "PRAGMA mmap_size = 268435456;",
        "PRAGMA busy_timeout = 5000;",
      ],
    },
    {
      name: "hosted_4mib",
      description: "托管候选 4 MiB：4 MiB cache / 16 MiB mmap / 1500ms busy_timeout",
      pragmas: [
        "PRAGMA cache_size = -4096;",
        "PRAGMA mmap_size = 16777216;",
        "PRAGMA busy_timeout = 1500;",
      ],
    },
    {
      name: "hosted_2mib",
      description: "托管候选 2 MiB：2 MiB cache / 8 MiB mmap / 1000ms busy_timeout",
      pragmas: [
        "PRAGMA cache_size = -2048;",
        "PRAGMA mmap_size = 8388608;",
        "PRAGMA busy_timeout = 1000;",
      ],
    },
  ];

  const baseDir = path.join(tmpRoot, "sqlite-pragmas");
  const templateDir = path.join(baseDir, "_template");
  seedTenantConfigDir(templateDir, {
    tenantId: "tpl",
    taskCount: opts.tasksPerTenant,
    payloadBytes: 1024,
  });
  const templateDb = path.join(templateDir, "hub.db");

  const results = [];
  for (const profile of profiles) {
    const profDir = path.join(baseDir, profile.name);
    const dbPaths = [];
    for (let i = 0; i < opts.tenants; i++) {
      const tDir = path.join(profDir, `t-${i}`);
      fs.mkdirSync(tDir, { recursive: true });
      const dst = path.join(tDir, "hub.db");
      fs.copyFileSync(templateDb, dst);
      dbPaths.push(dst);
    }

    globalThis.gc?.();
    const memBefore = memSnapshot();
    const openMs = [];
    const rwMs = [];
    const closeMs = [];
    const stores = [];
    let peakRssMb = memBefore.rss_mb;
    let peakHeapMb = memBefore.heap_used_mb;

    try {
      for (let i = 0; i < dbPaths.length; i++) {
        const t0 = performance.now();
        const store = new HubStore(dbPaths[i]);
        for (const p of profile.pragmas) store.db.exec(p);
        openMs.push(performance.now() - t0);
        stores.push(store);
      }

      // 模拟每户活跃混合读写（扫描列表 + FTS 检索 + 单条事务写入）
      for (let round = 0; round < 3; round++) {
        for (let i = 0; i < stores.length; i++) {
          const s = stores[i];
          const t0 = performance.now();
          s.db.prepare("SELECT id, state, updated_at FROM tasks ORDER BY updated_at DESC LIMIT 30").all();
          s.db.prepare("SELECT COUNT(*) AS cnt FROM tasks WHERE state = 'completed'").get();
          s.transaction(() => {
            s.setMeta(`bench_tick_${round}`, String(Date.now()));
          });
          rwMs.push(performance.now() - t0);
        }
        const cur = memSnapshot();
        peakRssMb = Math.max(peakRssMb, cur.rss_mb);
        peakHeapMb = Math.max(peakHeapMb, cur.heap_used_mb);
      }

      let totalDiskBytes = 0;
      for (let i = 0; i < stores.length; i++) {
        const t0 = performance.now();
        stores[i].checkpointWal("TRUNCATE");
        stores[i].close();
        closeMs.push(performance.now() - t0);
        totalDiskBytes += dbFootprintBytes(dbPaths[i]);
      }

      results.push({
        profile: profile.name,
        description: profile.description,
        tenants: opts.tenants,
        open: summarizeMs(openMs),
        mixed_rw: summarizeMs(rwMs),
        close_truncate: summarizeMs(closeMs),
        rss_before_mb: memBefore.rss_mb,
        rss_peak_mb: peakRssMb,
        rss_delta_mb: Number((peakRssMb - memBefore.rss_mb).toFixed(2)),
        heap_peak_mb: peakHeapMb,
        total_disk_mb: toMiB(totalDiskBytes),
      });
    } finally {
      for (const s of stores) {
        try {
          s.close();
        } catch {}
      }
      fs.rmSync(profDir, { recursive: true, force: true });
    }
  }

  return results;
}

// === 基准 2：遥测预热对比（原单次 LIMIT 1000 查询 vs 分批读取 + 输出完全一致性校验） ===
function snapshotTelemetryState(telemetry, { agentIds, models }) {
  const out = {};
  for (const aid of agentIds) {
    out[aid] = {
      agent: telemetry.getAgentTelemetry(aid),
      by_category: telemetry.getAgentCategoryBreakdown(aid),
      cooldowns: telemetry.getAgentProviderCooldowns(aid, 0),
      models: {},
    };
    for (const m of models) {
      out[aid].models[m] = {
        summary: telemetry.getModelTelemetry(aid, m),
        categories: {},
      };
      for (const cat of VALID_TASK_CATEGORIES) {
        const cm = telemetry.getCategoryModelTelemetry(aid, cat, m);
        if (cm.sample_count > 0) out[aid].models[m].categories[cat] = cm;
      }
    }
  }
  return out;
}

// 候选分批遥测预热：
// 先用极小投影取出最新 1000 条终态任务的 rowid 列表，再按从旧到新顺序分批（batchSize）拉取完整载荷回放，
// 避免一次把 1000 条大体积 input_text + receipt_json 全部装入 V8 堆。
function warmupTelemetryBatched(telemetry, store, { now = Date.now(), batchSize = 100 } = {}) {
  telemetry._agentWindows.clear();
  telemetry._modelWindows.clear();
  telemetry._categoryWindows.clear();
  telemetry._categoryModelWindows.clear();
  telemetry._agentCache.clear();
  telemetry._modelCache.clear();
  telemetry._categoryCache.clear();
  telemetry._categoryModelCache.clear();
  telemetry._seenTaskIds.clear();
  telemetry._cooldowns.clear();
  telemetry._agentPlatforms.clear();

  if (!store?.db) return 0;
  try {
    const agents = store.db.prepare("SELECT id, platform, worker_key FROM agents").all();
    for (const a of agents) {
      if (!a?.id) continue;
      telemetry._agentPlatforms.set(String(a.id), String(a.platform || a.worker_key || ""));
    }
  } catch {}

  let stepKeyCol = "";
  try {
    const cols = new Set(store.db.prepare("PRAGMA table_info(tasks)").all().map((c) => c.name));
    if (cols.has("step_key")) stepKeyCol = ", step_key";
  } catch {}

  const keyRows = store.db
    .prepare(
      "SELECT rowid FROM tasks WHERE state IN ('completed', 'failed') ORDER BY COALESCE(completed_at, updated_at) DESC LIMIT 1000"
    )
    .all();
  if (!keyRows.length) return 0;

  // 倒转为从旧到新顺序，与原 warmup(store) 从 rows.length - 1 倒序回放完全一致
  const orderedRowids = keyRows.map((r) => Number(r.rowid)).reverse();
  const cooldownCutoff = now - 24 * 60 * 60 * 1000;
  const terminalStates = new Set(["completed", "failed"]);

  for (let offset = 0; offset < orderedRowids.length; offset += batchSize) {
    const chunk = orderedRowids.slice(offset, offset + batchSize);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = store.db
      .prepare(
        `SELECT rowid, id, to_agent_id, model, state, title, input_text, params_json, workspace${stepKeyCol}, created_at, claimed_at, completed_at, updated_at, receipt_json FROM tasks WHERE rowid IN (${placeholders})`
      )
      .all(...chunk);
    const byRowid = new Map(rows.map((r) => [Number(r.rowid), r]));

    for (const rid of chunk) {
      const row = byRowid.get(rid);
      if (!row?.to_agent_id || !terminalStates.has(row.state)) continue;
      if (row.id) telemetry._seenTaskIds.add(String(row.id));
      const eventTs = Number(row.completed_at || row.updated_at || now);
      if (Number.isFinite(eventTs) && eventTs >= cooldownCutoff) {
        telemetry._updateCooldown(row, {
          agentPlatform: telemetry._agentPlatforms.get(String(row.to_agent_id)) || "",
          eventTs,
        });
      }
      telemetry._recordSample(row);
    }
  }

  for (const aid of [...telemetry._cooldowns.keys()]) {
    telemetry._pruneExpiredCooldowns(aid, now);
  }
  return orderedRowids.length;
}

function runTelemetryWarmupBenchmark(tmpRoot, opts) {
  const dir = path.join(tmpRoot, "telemetry-warmup");
  const fixedNow = Date.now();
  // 每条任务填充 ~4 KiB 载荷，复现长文本任务/大回执在预热时的真实堆压力
  const dbPath = seedTenantConfigDir(dir, {
    tenantId: "tel",
    taskCount: opts.telemetryTasks,
    payloadBytes: 4096,
    baseNow: fixedNow,
  });

  const store = new HubStore(dbPath);
  try {
    const agentIds = ["writer", "reviewer"];
    const models = ["claude-sonnet-4-6", "gpt-5.4", "gemini-2.5-pro"];
    const iterations = 5;

    const measure = (label, runner) => {
      const times = [];
      let peakHeapMb = 0;
      let maxHeapDeltaMb = 0;
      let peakRssMb = 0;
      let lastSnapshot = null;

      for (let i = 0; i < iterations; i++) {
        globalThis.gc?.();
        const before = memSnapshot();
        const t = new CapabilityTelemetry();
        const t0 = performance.now();
        runner(t);
        const dt = performance.now() - t0;
        const after = memSnapshot();
        times.push(dt);
        peakHeapMb = Math.max(peakHeapMb, after.heap_used_mb);
        peakRssMb = Math.max(peakRssMb, after.rss_mb);
        maxHeapDeltaMb = Math.max(maxHeapDeltaMb, Number((after.heap_used_mb - before.heap_used_mb).toFixed(2)));
        if (i === iterations - 1) {
          lastSnapshot = snapshotTelemetryState(t, { agentIds, models });
        }
      }

      return {
        scheme: label,
        iterations,
        latency: summarizeMs(times),
        peak_heap_mb: peakHeapMb,
        max_heap_delta_mb: maxHeapDeltaMb,
        peak_rss_mb: peakRssMb,
        snapshot: lastSnapshot,
      };
    };

    const baseline = measure("single_query_limit_1000", (t) => t.warmup(store, { now: fixedNow }));
    const batched = measure(`batched_read_${opts.batchSize}`, (t) =>
      warmupTelemetryBatched(t, store, { now: fixedNow, batchSize: opts.batchSize })
    );

    const baselineJson = JSON.stringify(baseline.snapshot);
    const batchedJson = JSON.stringify(batched.snapshot);
    const equivalent = baselineJson === batchedJson;

    return {
      seeded_tasks: opts.telemetryTasks,
      payload_bytes_per_task: 4096,
      batch_size: opts.batchSize,
      gc_exposed: typeof globalThis.gc === "function",
      equivalent,
      baseline: {
        latency: baseline.latency,
        peak_heap_mb: baseline.peak_heap_mb,
        max_heap_delta_mb: baseline.max_heap_delta_mb,
        peak_rss_mb: baseline.peak_rss_mb,
      },
      batched: {
        latency: batched.latency,
        peak_heap_mb: batched.peak_heap_mb,
        max_heap_delta_mb: batched.max_heap_delta_mb,
        peak_rss_mb: batched.peak_rss_mb,
      },
    };
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// === 基准 3：托管 TenantPool 并发容量、独库隔离、冷启动与热驱逐测量 ===
async function tryLoadTenantPool() {
  const candidate = path.resolve(__dirname, "..", "tenant-pool.mjs");
  if (!fs.existsSync(candidate)) {
    return { ok: false, reason: `未找到 ${path.relative(REPO_ROOT, candidate)}（待 PR07 合并后联调）` };
  }
  try {
    const mod = await import(pathToFileURL(candidate).href);
    const TenantPool = mod.TenantPool || mod.default;
    if (typeof TenantPool !== "function") {
      return { ok: false, reason: "cloud/tenant-pool.mjs 未导出 TenantPool 构造函数" };
    }
    return { ok: true, TenantPool };
  } catch (err) {
    return { ok: false, reason: `导入 cloud/tenant-pool.mjs 失败: ${err?.message || err}` };
  }
}

function detectHostedRuntimeSupport() {
  // 零副作用静态探测，避免在 PR02 未合并前误调用自托管 startHubRuntime 绑定本机端口或落盘 hub_runtime.json。
  if (typeof startHubRuntime !== "function") {
    return { ok: false, reason: "startHubRuntime 不可用" };
  }
  const src = Function.prototype.toString.call(startHubRuntime);
  if (!/\bhosted\b/.test(src)) {
    return { ok: false, reason: "startHubRuntime 尚未实现 hosted: true 参数（待 PR02 合并后联调）" };
  }
  return { ok: true };
}

function createTempPlatformDb(dbPath, tenants) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS tenants (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT UNIQUE NOT NULL,
      slug TEXT UNIQUE NOT NULL,
      state TEXT NOT NULL DEFAULT 'active',
      session_epoch INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tenant_wake_index (
      tenant_id TEXT PRIMARY KEY,
      generation INTEGER NOT NULL DEFAULT 0,
      dirty INTEGER NOT NULL DEFAULT 0,
      wake_at INTEGER,
      reason TEXT NOT NULL DEFAULT '',
      maintenance_at INTEGER,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
  `);
  const now = Date.now();
  const insT = db.prepare(
    "INSERT INTO tenants (id, owner_user_id, slug, state, session_epoch, created_at, updated_at) VALUES (?, ?, ?, 'active', 1, ?, ?)"
  );
  const insW = db.prepare(
    "INSERT INTO tenant_wake_index (tenant_id, generation, dirty, wake_at, reason, maintenance_at, updated_at) VALUES (?, 0, 0, NULL, '', NULL, ?)"
  );
  for (const t of tenants) {
    insT.run(t.id, t.owner_user_id, t.slug, now, now);
    insW.run(t.id, now);
  }
  return db;
}

function invokeHostedHealthInMemory(runtime, host) {
  if (typeof runtime?.handleHttpRequest !== "function") return null;
  return new Promise((resolve, reject) => {
    const req = new EventEmitter();
    req.method = "GET";
    req.url = "/api/v1/health";
    req.headers = { host };
    req.socket = { remoteAddress: "127.0.0.1" };
    req.destroy = () => {};

    const res = new EventEmitter();
    res.statusCode = 200;
    res.headersSent = false;
    res.writableEnded = false;
    const headers = new Map();
    const chunks = [];
    res.setHeader = (k, v) => headers.set(String(k).toLowerCase(), v);
    res.getHeader = (k) => headers.get(String(k).toLowerCase());
    res.removeHeader = (k) => headers.delete(String(k).toLowerCase());
    res.writeHead = (code, hdrs = {}) => {
      res.statusCode = code;
      res.headersSent = true;
      for (const [k, v] of Object.entries(hdrs)) res.setHeader(k, v);
      return res;
    };
    res.write = (chunk) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    };
    res.end = (chunk) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      res.writableEnded = true;
      res.headersSent = true;
      res.emit("finish");
      resolve({ statusCode: res.statusCode, bodyBytes: Buffer.concat(chunks).length });
    };

    try {
      Promise.resolve(runtime.handleHttpRequest(req, res)).catch(reject);
    } catch (err) {
      reject(err);
    }
  });
}

function verifyTenantIsolation(runtimeOrStore, tenantId, allTenantIds) {
  const store = runtimeOrStore?.store || runtimeOrStore;
  const own = store.db
    .prepare("SELECT id, title FROM tasks WHERE context_id = ? LIMIT 1")
    .get(`ctx_marker_${tenantId}`);
  if (!own || own.title !== `ISOLATION_MARKER_${tenantId}`) {
    throw new Error(`租户 ${tenantId} 缺失自身隔离标记任务`);
  }
  const otherId = allTenantIds.find((id) => id !== tenantId);
  if (otherId) {
    const foreign = store.db
      .prepare("SELECT id FROM tasks WHERE context_id = ? LIMIT 1")
      .get(`ctx_marker_${otherId}`);
    if (foreign) {
      throw new Error(`检测到跨户数据泄露：租户 ${tenantId} 读到了 ${otherId} 的任务`);
    }
  }
}

async function runPoolCapacityBenchmark(tmpRoot, opts) {
  const poolCheck = await tryLoadTenantPool();
  const runtimeCheck = detectHostedRuntimeSupport();
  const missing = [];
  if (!poolCheck.ok) missing.push(poolCheck.reason);
  if (!runtimeCheck.ok) missing.push(runtimeCheck.reason);

  const benchDir = path.join(tmpRoot, "tenant-capacity");
  const tenantsDir = path.join(benchDir, "tenants");
  const domain = process.env.CLOUD_TENANT_BASE_DOMAIN || "bench.local";
  const tenants = [];
  for (let i = 0; i < opts.tenants; i++) {
    const id = `ten_bench_${String(i).padStart(3, "0")}`;
    const slug = `u${String(i).padStart(3, "0")}`;
    const t = { id, slug, owner_user_id: `usr_${i}`, state: "active" };
    tenants.push(t);
    seedTenantConfigDir(path.join(tenantsDir, id), {
      tenantId: id,
      taskCount: opts.tasksPerTenant,
      payloadBytes: 512,
    });
  }
  const allIds = tenants.map((t) => t.id);
  const configDirFor = (tenant) => {
    const id = typeof tenant === "string" ? tenant : tenant?.id;
    return path.join(tenantsDir, String(id));
  };

  // 若 PR02 或 PR07 尚未合入，返回清晰 pending_integration 状态并补充独立多库冷开基线，确保脚本立即可验。
  if (missing.length > 0) {
    const elMonitor = monitorEventLoopDelay({ resolution: 10 });
    elMonitor.enable();
    const memBefore = memSnapshot();
    const coldOpenMs = [];
    const warmQueryMs = [];
    let isolationPassed = true;
    try {
      for (let r = 0; r < opts.rounds; r++) {
        for (const t of tenants) {
          const t0 = performance.now();
          const store = new HubStore(path.join(configDirFor(t), "hub.db"));
          coldOpenMs.push(performance.now() - t0);
          try {
            const q0 = performance.now();
            verifyTenantIsolation(store, t.id, allIds);
            warmQueryMs.push(performance.now() - q0);
          } finally {
            store.close();
          }
        }
      }
    } catch {
      isolationPassed = false;
    } finally {
      elMonitor.disable();
    }
    const memAfter = memSnapshot();
    return {
      status: "pending_integration",
      missing,
      standalone_multitenant_db_baseline: {
        tenants: opts.tenants,
        rounds: opts.rounds,
        isolation_verified: isolationPassed,
        cold_store_open: summarizeMs(coldOpenMs),
        warm_isolation_query: summarizeMs(warmQueryMs),
        event_loop_delay_ms: {
          p50: Number((elMonitor.percentile(50) / 1e6).toFixed(2)),
          p95: Number((elMonitor.percentile(95) / 1e6).toFixed(2)),
          p99: Number((elMonitor.percentile(99) / 1e6).toFixed(2)),
        },
        mem_before: memBefore,
        mem_after: memAfter,
      },
    };
  }

  const { TenantPool } = poolCheck;
  const db = createTempPlatformDb(path.join(benchDir, "platform.db"), tenants);
  const hostedPolicy = {
    resolveOwner: async () => null,
    beginLogin() {},
    logout() {},
  };

  const shouldExerciseEviction = opts.maxHot < opts.tenants;
  const pollIntervalMs = Math.min(100, Math.max(25, Math.floor(opts.idleTtlMs / 4)));
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  let loadCalls = 0;
  const loadedOnce = new Set();
  const loadDurationsMs = [];
  const coldReopenLoadMs = [];
  const evictions = [];
  let peakHotSlots = 0;
  let pool = null;

  const sampleOccupied = () => {
    if (!pool || typeof pool.getStats !== "function") return;
    const occupied = Number(pool.getStats().occupied || 0);
    if (occupied > peakHotSlots) peakHotSlots = occupied;
  };

  const load = async (arg1, arg2) => {
    const tenant = arg1?.tenant ?? arg1;
    const tenantId = typeof tenant === "string" ? tenant : tenant?.id || "tenant";
    const configDir =
      typeof arg2 === "string"
        ? arg2
        : arg2?.configDir ?? arg1?.configDir ?? configDirFor(tenant);
    const slug = tenant?.slug || tenantId;
    const publicUrl = `https://${slug}.${domain}`;
    const isReopen = loadedOnce.has(tenantId);
    loadCalls += 1;
    sampleOccupied();
    const t0 = performance.now();
    const runtime = await startHubRuntime({
      configDir,
      hosted: true,
      publicUrl,
      env: {},
      hostedPolicy,
      withDeviceDaemon: false,
    });
    const dt = performance.now() - t0;
    loadDurationsMs.push(dt);
    if (isReopen) coldReopenLoadMs.push(dt);
    loadedOnce.add(tenantId);
    return runtime;
  };

  pool = new TenantPool({
    db,
    load,
    configDirFor,
    maxHot: opts.maxHot,
    idleTtlMs: opts.idleTtlMs,
    autoUnload: true,
    pollIntervalMs,
    onLifecycleEvent(phase, detail) {
      if (
        phase === "after_runtime_stop" &&
        (detail.reason === "idle_ttl" || detail.reason === "idle_ttl_reclaim")
      ) {
        evictions.push({
          tenantId: detail.tenantId,
          reason: detail.reason,
          at: Date.now(),
        });
      }
    },
  });

  const waitForTtlEviction = async (minNewEvictions = 1) => {
    const startCount = evictions.length;
    const targetCount = startCount + Math.max(1, minNewEvictions);
    // 真实等待超过 idleTtlMs，再由 TenantPool 真实定时巡检执行空闲驱逐
    await sleep(opts.idleTtlMs + Math.max(30, pollIntervalMs));
    const deadline = Date.now() + Math.max(2_000, opts.idleTtlMs * 2 + pollIntervalMs * 6);
    while (evictions.length < targetCount && Date.now() < deadline) {
      const stats = pool.getStats();
      if (stats.occupied === 0 && evictions.length > startCount) break;
      await sleep(Math.min(50, pollIntervalMs));
    }
    return evictions.length - startCount;
  };

  const elMonitor = monitorEventLoopDelay({ resolution: 10 });
  elMonitor.enable();
  globalThis.gc?.();
  const memBefore = memSnapshot();
  const handlesBefore = typeof process._getActiveHandles === "function" ? process._getActiveHandles().length : null;

  const coldAcquireMs = [];
  const coldReopenAcquireMs = [];
  const hotApiMs = [];
  const concurrentAcquireMs = [];
  let isolationChecks = 0;
  let peakRssMb = memBefore.rss_mb;
  const saturationCodes = new Set();
  const saturationStatuses = new Set();
  let saturationRejectedCount = 0;
  let saturationConcurrentRejectedCount = 0;
  let saturationHotPreserved = false;
  let saturationUnexpectedErrors = 0;

  const acquireAndVerify = async (t, bucket) => {
    const t0 = performance.now();
    const { runtime, release } = await pool.acquire(t);
    const dt = performance.now() - t0;
    if (bucket) bucket.push(dt);
    sampleOccupied();
    try {
      verifyTenantIsolation(runtime, t.id, allIds);
      isolationChecks += 1;
      const h0 = performance.now();
      const httpRes = await invokeHostedHealthInMemory(runtime, `${t.slug}.${domain}`);
      if (httpRes) hotApiMs.push(performance.now() - h0);
    } finally {
      release();
    }
    peakRssMb = Math.max(peakRssMb, memSnapshot().rss_mb);
    return dt;
  };

  try {
    await pool.start();

    if (shouldExerciseEviction) {
      // 1) 首轮冷启动填满 maxHot 热槽（如 4 槽）
      const initialHot = tenants.slice(0, opts.maxHot);
      const overflowTenants = tenants.slice(opts.maxHot);
      for (const t of initialHot) {
        await acquireAndVerify(t, coldAcquireMs);
      }

      // 2) 饱和态实测：热槽均在 TTL 保活期内时，溢出冷户应被真实拒绝（503 pool_at_capacity），且已有热户继续受保护
      const probeOverflow = overflowTenants[0];
      try {
        const { release } = await pool.acquire(probeOverflow);
        sampleOccupied();
        release();
      } catch (err) {
        if (err?.status === 503 && err?.code === "pool_at_capacity") {
          saturationRejectedCount += 1;
          saturationStatuses.add(err.status);
          saturationCodes.add(err.code);
        } else {
          saturationUnexpectedErrors += 1;
          throw err;
        }
      }

      // 饱和期间验证已热租户仍可正常服务
      await acquireAndVerify(initialHot[0], null);
      saturationHotPreserved = true;

      // 饱和并发扇出：覆盖全部租户（热户复用、溢出冷户真实触发 503 保护且不超卖 maxHot）
      const satFanout = Array.from({ length: opts.concurrency }, (_, idx) => {
        const t = tenants[idx % tenants.length];
        return (async () => {
          try {
            await acquireAndVerify(t, concurrentAcquireMs);
          } catch (err) {
            if (err?.status === 503 && err?.code === "pool_at_capacity") {
              saturationRejectedCount += 1;
              saturationConcurrentRejectedCount += 1;
              saturationStatuses.add(err.status);
              saturationCodes.add(err.code);
            } else {
              saturationUnexpectedErrors += 1;
              throw err;
            }
          }
        })();
      });
      await Promise.all(satFanout);

      // 3) 真实等待 TTL 驱逐，释放槽位后完成全部溢出租户的首次冷启动
      for (let off = 0; off < overflowTenants.length; off += opts.maxHot) {
        await waitForTtlEviction(1);
        const slice = overflowTenants.slice(off, off + opts.maxHot);
        for (const t of slice) {
          await acquireAndVerify(t, coldAcquireMs);
        }
      }

      // 4) 多轮真实 TTL 驱逐 + 冷重开测量
      for (let round = 0; round < opts.rounds; round++) {
        for (let off = 0; off < tenants.length; off += opts.maxHot) {
          await waitForTtlEviction(1);
          const slice = tenants.slice(off, off + opts.maxHot);
          for (const t of slice) {
            const wasCold = pool.getTenantStatus(t.id).state === "cold" && loadedOnce.has(t.id);
            await acquireAndVerify(t, wasCold ? coldReopenAcquireMs : null);
          }
        }
      }
    } else {
      // maxHot >= tenants：全部租户可同时常驻热池
      for (const t of tenants) {
        await acquireAndVerify(t, coldAcquireMs);
      }

      const fanoutTasks = Array.from({ length: opts.concurrency }, (_, idx) => {
        const t = tenants[idx % tenants.length];
        return acquireAndVerify(t, concurrentAcquireMs);
      });
      await Promise.all(fanoutTasks);

      for (let round = 0; round < opts.rounds; round++) {
        for (const t of tenants) {
          const wasCold = pool.getTenantStatus(t.id).state === "cold" && loadedOnce.has(t.id);
          await acquireAndVerify(t, wasCold ? coldReopenAcquireMs : null);
        }
      }
    }
  } finally {
    await pool.stop();
    elMonitor.disable();
    db.close();
  }

  globalThis.gc?.();
  const memAfter = memSnapshot();
  const handlesAfter = typeof process._getActiveHandles === "function" ? process._getActiveHandles().length : null;

  const coldStats = summarizeMs(coldAcquireMs);
  const coldReopenStats = summarizeMs(coldReopenAcquireMs);
  const hotStats = summarizeMs(hotApiMs);
  const elP99 = Number((elMonitor.percentile(99) / 1e6).toFixed(2));
  const evictionsByReason = {};
  for (const ev of evictions) {
    evictionsByReason[ev.reason] = (evictionsByReason[ev.reason] || 0) + 1;
  }

  return {
    status: "ok",
    tenants: opts.tenants,
    max_hot: opts.maxHot,
    auto_unload: Boolean(pool.autoUnload),
    idle_ttl_ms: opts.idleTtlMs,
    concurrency: opts.concurrency,
    rounds: opts.rounds,
    load_calls: loadCalls,
    peak_hot_slots: peakHotSlots,
    max_hot_respected: peakHotSlots <= opts.maxHot,
    isolation_checks_passed: isolationChecks,
    eviction: {
      applicable: shouldExerciseEviction,
      count: evictions.length,
      by_reason: evictionsByReason,
    },
    cold_reopen: {
      applicable: shouldExerciseEviction,
      count: coldReopenAcquireMs.length,
      acquire: coldReopenStats,
      load: summarizeMs(coldReopenLoadMs),
    },
    saturation: {
      applicable: shouldExerciseEviction,
      rejected_count: saturationRejectedCount,
      concurrent_rejected_count: saturationConcurrentRejectedCount,
      hot_tenant_preserved: saturationHotPreserved,
      statuses: [...saturationStatuses].sort((a, b) => a - b),
      error_codes: [...saturationCodes].sort(),
      unexpected_errors: saturationUnexpectedErrors,
    },
    runtime_load: summarizeMs(loadDurationsMs),
    cold_acquire: coldStats,
    concurrent_acquire: summarizeMs(concurrentAcquireMs),
    hot_api: hotStats,
    event_loop_delay_ms: {
      p50: Number((elMonitor.percentile(50) / 1e6).toFixed(2)),
      p95: Number((elMonitor.percentile(95) / 1e6).toFixed(2)),
      p99: elP99,
    },
    memory: {
      before: memBefore,
      after_stop: memAfter,
      peak_rss_mb: peakRssMb,
    },
    active_handles: {
      before: handlesBefore,
      after_stop: handlesAfter,
    },
    candidate_pass_lines: {
      cold_start_p95_under_2000ms: coldStats.p95_ms < 2000,
      cold_reopen_p95_under_2000ms: coldReopenStats.count > 0 ? coldReopenStats.p95_ms < 2000 : null,
      hot_api_p95_under_300ms: hotStats.p95_ms < 300,
      event_loop_p99_under_100ms: elP99 < 100,
    },
  };
}

function printMarkdownReport(report) {
  const e = report.environment;
  console.log("=== a2a-hub 托管云多租户基准报告（PR11）===\n");
  console.log(
    `- 版本: a2a-hub ${e.a2a_hub_version} (${e.git_sha}) | Node ${e.node_version} | ${e.platform} (${e.arch})`
  );
  console.log(`- 机器: ${e.cpu_count} vCPU (${e.cpu_model}) | RAM ${e.total_mem_mb} MiB (可用 ${e.free_mem_mb} MiB)`);
  console.log(
    `- 规模: tenants=${e.config.tenants}, maxHot=${e.config.max_hot} (热占比 ${Math.round(e.config.hot_ratio * 100)}%), concurrency=${e.config.concurrency}, tasks/tenant=${e.config.tasks_per_tenant}, rounds=${e.config.rounds}\n`
  );

  console.log("## 1. 每户独库 SQLite PRAGMA 对比");
  console.log("| 档位 | 冷开 p50/p95 (ms) | 混合读写 p50/p95 (ms) | WAL 截断关闭 p95 (ms) | RSS 增量 (MiB) | 总磁盘 (MiB) |");
  console.log("|---|---:|---:|---:|---:|---:|");
  for (const r of report.sqlite_pragmas) {
    console.log(
      `| ${r.profile} | ${r.open.p50_ms} / ${r.open.p95_ms} | ${r.mixed_rw.p50_ms} / ${r.mixed_rw.p95_ms} | ${r.close_truncate.p95_ms} | ${r.rss_delta_mb} | ${r.total_disk_mb} |`
    );
  }

  const tel = report.telemetry_warmup;
  console.log(`\n## 2. 遥测预热对比（${tel.seeded_tasks} 条终态任务 × ${tel.payload_bytes_per_task} B 载荷，批大小 ${tel.batch_size}）`);
  console.log(`- 输出一致性校验: ${tel.equivalent ? "PASS（完全一致）" : "FAIL（存在差异）"}`);
  console.log("| 方案 | 耗时 p50/p95 (ms) | 最大堆增量 (MiB) | 峰值堆 (MiB) | 峰值 RSS (MiB) |");
  console.log("|---|---:|---:|---:|---:|");
  console.log(
    `| 原单次查询 (LIMIT 1000) | ${tel.baseline.latency.p50_ms} / ${tel.baseline.latency.p95_ms} | ${tel.baseline.max_heap_delta_mb} | ${tel.baseline.peak_heap_mb} | ${tel.baseline.peak_rss_mb} |`
  );
  console.log(
    `| 分批读取 (batch=${tel.batch_size}) | ${tel.batched.latency.p50_ms} / ${tel.batched.latency.p95_ms} | ${tel.batched.max_heap_delta_mb} | ${tel.batched.peak_heap_mb} | ${tel.batched.peak_rss_mb} |`
  );

  const pool = report.tenant_pool;
  console.log("\n## 3. 多租户并发容量、冷启动与独库隔离");
  if (pool.status === "pending_integration") {
    console.log("- 状态: pending_integration（并行开发阶段，待以下依赖合入后自动启用完整 TenantPool + hosted 运行时实测）");
    for (const m of pool.missing) console.log(`  - ${m}`);
    const b = pool.standalone_multitenant_db_baseline;
    console.log(
      `- 独立多库冷开基线: 隔离校验=${b.isolation_verified ? "PASS" : "FAIL"} | 冷开 p50/p95=${b.cold_store_open.p50_ms}/${b.cold_store_open.p95_ms} ms | 事件循环 p99=${b.event_loop_delay_ms.p99} ms`
    );
  } else {
    console.log(
      `- 状态: OK | autoUnload=${pool.auto_unload} (idleTtlMs=${pool.idle_ttl_ms}) | load 调用=${pool.load_calls} | 峰值热槽=${pool.peak_hot_slots}/${pool.max_hot} | 独库隔离校验=${pool.isolation_checks_passed} 次`
    );
    console.log(
      `- 冷启 acquire p50/p95=${pool.cold_acquire.p50_ms}/${pool.cold_acquire.p95_ms} ms | 并发 acquire p50/p95=${pool.concurrent_acquire.p50_ms}/${pool.concurrent_acquire.p95_ms} ms | 热 API p50/p95=${pool.hot_api.p50_ms}/${pool.hot_api.p95_ms} ms`
    );
    if (pool.eviction?.applicable) {
      console.log(
        `- 驱逐与冷重开: TTL 驱逐=${pool.eviction.count} 次 (${JSON.stringify(pool.eviction.by_reason)}) | 冷重开=${pool.cold_reopen.count} 次 (acquire p50/p95=${pool.cold_reopen.acquire.p50_ms}/${pool.cold_reopen.acquire.p95_ms} ms)`
      );
      console.log(
        `- 饱和保护: 满载拒单=${pool.saturation.rejected_count} 次 (含并发 ${pool.saturation.concurrent_rejected_count} 次, status=${pool.saturation.statuses.join(",") || "none"}, code=${pool.saturation.error_codes.join(",") || "none"}) | 已热租户保活=${pool.saturation.hot_tenant_preserved}`
      );
    }
    console.log(
      `- 事件循环延迟 p50/p95/p99=${pool.event_loop_delay_ms.p50}/${pool.event_loop_delay_ms.p95}/${pool.event_loop_delay_ms.p99} ms | 峰值 RSS=${pool.memory.peak_rss_mb} MiB | 活跃句柄前/后=${pool.active_handles.before}/${pool.active_handles.after_stop}`
    );
    const p = pool.candidate_pass_lines;
    const reopenLine =
      p.cold_reopen_p95_under_2000ms === null ? "" : ` | 冷重开 P95<2s=${p.cold_reopen_p95_under_2000ms}`;
    console.log(
      `- 候选通过线: 冷启 P95<2s=${p.cold_start_p95_under_2000ms}${reopenLine} | 热 API P95<300ms=${p.hot_api_p95_under_300ms} | 事件循环 P99<100ms=${p.event_loop_p99_under_100ms}`
    );
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ah-cloud-bench-"));
  try {
    const environment = collectEnvironment(opts);
    const sqlitePragmas = runSqlitePragmaBenchmark(tmpRoot, opts);
    const telemetryWarmup = runTelemetryWarmupBenchmark(tmpRoot, opts);
    const tenantPool = await runPoolCapacityBenchmark(tmpRoot, opts);

    const report = {
      environment,
      sqlite_pragmas: sqlitePragmas,
      telemetry_warmup: telemetryWarmup,
      tenant_pool: tenantPool,
    };

    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printMarkdownReport(report);
    }

    if (!telemetryWarmup.equivalent) {
      console.error("错误：分批遥测预热输出与原单次查询不一致！");
      process.exitCode = 1;
    }
    if (opts.requirePool && tenantPool.status !== "ok") {
      console.error("错误：指定了 --require-pool，但 TenantPool 或 hosted 运行时尚未就绪。");
      process.exitCode = 1;
    }
    if (opts.requirePool && tenantPool.status === "ok") {
      if (!tenantPool.max_hot_respected) {
        console.error(`错误：峰值热槽 ${tenantPool.peak_hot_slots} 超出上限 maxHot=${tenantPool.max_hot}。`);
        process.exitCode = 1;
      }
      if (opts.maxHot < opts.tenants) {
        if (tenantPool.eviction.count < 1) {
          console.error("错误：maxHot < tenants 但未观测到真实 TTL 驱逐。");
          process.exitCode = 1;
        }
        if (tenantPool.cold_reopen.count < 1) {
          console.error("错误：maxHot < tenants 但未观测到真实冷重开。");
          process.exitCode = 1;
        }
        if (tenantPool.saturation.rejected_count < 1 || !tenantPool.saturation.hot_tenant_preserved) {
          console.error("错误：maxHot < tenants 但饱和保护验证未通过。");
          process.exitCode = 1;
        }
      }
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`[bench-tenants] 失败: ${err?.stack || err?.message || err}`);
  process.exit(1);
});
