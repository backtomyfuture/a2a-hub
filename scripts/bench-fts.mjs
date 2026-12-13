// 独立 FTS5 实测基准脚本（Phase 7.5）：
// 对比当前 unicode61（含 Phase 7.1 messages 瘦身 + CJK LIKE 兜底）与 trigram 分词器在
// 10,000 任务 + 50,000 消息规模下的 DB 体积、FTS 索引占比、写入耗时、召回率与查询延迟 p50/p95。
// 全部运行在 os.tmpdir() 隔离目录，绝不触碰 ~/.a2a-hub。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LongPollBroker } from "../src/core/broker.mjs";
import { ScheduleService } from "../src/core/schedules.mjs";
import { TaskService } from "../src/core/task-service.mjs";
import { enrichStateSnapshot } from "../src/server/state-views.mjs";
import { HubStore } from "../src/store/db.mjs";

const TASK_COUNT = 10_000;
const MSG_PER_TASK = 5; // 50,000 messages total

function percentile(sorted, q) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1));
  return sorted[idx];
}

function measureLatency(fn, runs = 20) {
  const times = [];
  // 预热 2 次消除冷启动噪声
  fn();
  fn();
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return {
    p50: Number(percentile(times, 0.5).toFixed(2)),
    p95: Number(percentile(times, 0.95).toFixed(2)),
  };
}

function buildDataset() {
  const tasks = [];
  const messages = [];
  const baseTs = Date.now() - 3 * 86_400_000;

  const sampleTechBodies = [
    "Refactor http-server route dispatch and verify OAuth PKCE refresh token rotation with zero external dependencies.",
    "检查节点工作目录权限校验逻辑，确保 symlink escape 和路径穿越在 exec 前被严格拦截。",
    "Analyze SQLite WAL checkpoint performance under concurrent DeviceDaemon claim and heartbeat load.",
    "整理本周技术架构评审纪要，核对异步编排流水线各阶段超时兜底与幂等重放日志。",
    "Investigate LongPollBroker wakeup latency and SSE 50ms delta batching across 120 concurrent connections.",
  ];

  // 为每类查询埋入确定数量的独立命中的线程集合，用于精确验证召回率（共 5 组 × 30 任务 + 10 交互消息）。
  const needles = [
    { key: "cjk2_weekly", token: "周报", start: 100, count: 30, inMsgStart: 500, inMsgCount: 10 },
    { key: "cjk2_login", token: "登录", start: 200, count: 30, inMsgStart: 600, inMsgCount: 10 },
    { key: "cjk2_auth", token: "鉴权", start: 300, count: 30, inMsgStart: 700, inMsgCount: 10 },
    { key: "cjk3_pay", token: "支付网关", start: 400, count: 30, inMsgStart: 800, inMsgCount: 10 },
    { key: "cjk3_ws", token: "工作区", start: 450, count: 30, inMsgStart: 850, inMsgCount: 10 },
    { key: "en_oauth", token: "oauth_grants", start: 900, count: 30, inMsgStart: 950, inMsgCount: 10 },
    { key: "en_schema", token: "receipt_schema", start: 1000, count: 30, inMsgStart: 1050, inMsgCount: 10 },
    { key: "en_mid", token: "AAA_MIDDLE_TOKEN_ZZZ", start: 1100, count: 30, inMsgStart: 1150, inMsgCount: 10 },
  ];

  const taskNeedleMap = new Map();
  const msgNeedleMap = new Map();
  const expectedContexts = new Map();
  for (const n of needles) {
    const exp = new Set();
    for (let i = n.start; i < n.start + n.count; i++) {
      taskNeedleMap.set(i, n.token);
      exp.add(`ctx_bench_${i}`);
    }
    for (let i = n.inMsgStart; i < n.inMsgStart + n.inMsgCount; i++) {
      msgNeedleMap.set(i, n.token);
      exp.add(`ctx_bench_${i}`);
    }
    expectedContexts.set(n.token, exp);
  }

  for (let i = 0; i < TASK_COUNT; i++) {
    // 第 0 个线程塞入 500 个任务（2500 条消息）模拟超长滚动线程；其余各 1 任务
    const ctxId = i >= 9500 ? "ctx_bench_long_thread" : `ctx_bench_${i}`;
    const tid = `tsk_bench_${i}`;
    const baseText = sampleTechBodies[i % sampleTechBodies.length];
    const needleTask = taskNeedleMap.get(i);
    const title = needleTask ? `任务标题含 ${needleTask} #${i}` : `常规基准任务 #${i}`;
    const inputText = `${baseText} ${needleTask ? `需要重点处理 ${needleTask} 相关问题。` : ""} payload_${i} `.repeat(3);
    const receiptText = `${baseText} 已完成验证，输出结论_${i}。`.repeat(3);
    const receiptJson = JSON.stringify({
      summary: `已完成 #${i}`,
      text: receiptText,
      data: { idx: i, status: "ok" },
    });
    const ts = baseTs + i * 20;
    tasks.push({
      id: tid,
      context_id: ctxId,
      title,
      input_text: inputText,
      receipt_json: receiptJson,
      created_at: ts,
      updated_at: ts + 10,
      completed_at: ts + 10,
      changed_seq: i + 1,
    });

    const needleMsg = msgNeedleMap.get(i);
    // 每条任务 5 条消息：dispatch, status, question, answer, receipt
    messages.push({ task_id: tid, context_id: ctxId, from_node: "owner", kind: "dispatch", body: inputText, created_at: ts });
    messages.push({ task_id: tid, context_id: ctxId, from_node: "w1", kind: "status", body: `开始处理 #${i}`, created_at: ts + 1 });
    messages.push({
      task_id: tid,
      context_id: ctxId,
      from_node: "w1",
      kind: "question",
      body: needleMsg ? `请确认 ${needleMsg} 的参数配置？` : `是否继续执行批次 ${i}？`,
      created_at: ts + 2,
    });
    messages.push({ task_id: tid, context_id: ctxId, from_node: "owner", kind: "answer", body: `确认按标准策略继续 #${i}`, created_at: ts + 3 });
    messages.push({ task_id: tid, context_id: ctxId, from_node: "w1", kind: "receipt", body: receiptText, data_json: receiptJson, created_at: ts + 4 });
  }

  return { tasks, messages, expectedContexts };
}

function ftsBytesViaDbstat(db) {
  try {
    const row = db.prepare(`
      SELECT COALESCE(SUM(pgsize), 0) AS bytes
      FROM dbstat
      WHERE name LIKE 'tasks_fts%' OR name LIKE 'messages_fts%'
    `).get();
    return Number(row?.bytes || 0);
  } catch {
    return null;
  }
}

function fileSizeMb(p) {
  return Number((fs.statSync(p).size / (1024 * 1024)).toFixed(2));
}

function runHubStoreScheme({ dir, name, tasks, messages, slimMessages }) {
  const dbPath = path.join(dir, `${name}.db`);
  const store = new HubStore(dbPath);
  const broker = new LongPollBroker(store);
  const taskService = new TaskService(store);
  const schedules = new ScheduleService(store, taskService);
  store.createAgent({ id: "w1", kind: "cloud", name: "Bench Worker" });

  const t0 = performance.now();
  store.transaction(() => {
    const insTask = store.stmt(`
      INSERT INTO tasks (
        id, context_id, from_node, to_agent_id, title, input_text, receipt_json,
        state, priority, source, created_at, updated_at, completed_at, changed_seq
      ) VALUES (?, ?, 'owner', 'w1', ?, ?, ?, 'completed', 5, 'direct', ?, ?, ?, ?)
    `);
    for (const t of tasks) {
      insTask.run(t.id, t.context_id, t.title, t.input_text, t.receipt_json, t.created_at, t.updated_at, t.completed_at, t.changed_seq);
    }
    const insMsg = store.stmt(`
      INSERT INTO messages (task_id, context_id, from_node, kind, body, data_json, attachments_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, '[]', ?)
    `);
    for (const m of messages) {
      let body = m.body;
      let dataJson = m.data_json || "{}";
      if (slimMessages && m.kind === "dispatch") {
        body = "";
        dataJson = JSON.stringify({ _body_ref: "task.input_text" });
      } else if (slimMessages && m.kind === "receipt") {
        body = "";
        dataJson = JSON.stringify({ _body_ref: "task.receipt", summary: "ok" });
      }
      insMsg.run(m.task_id, m.context_id, m.from_node, m.kind, body, dataJson, m.created_at);
    }
    store.setMeta("seq", String(tasks.length));
  });
  const writeMs = Number((performance.now() - t0).toFixed(1));
  store.checkpointWal("TRUNCATE");

  const dbBytes = fs.statSync(dbPath).size;
  const ftsBytes = ftsBytesViaDbstat(store.db);

  // 验证真实 searchThreads 召回与延迟
  const queries = [
    { label: "2字中文(周报)", q: "周报", expectKey: "周报" },
    { label: "2字中文(登录)", q: "登录", expectKey: "登录" },
    { label: "2字中文(鉴权)", q: "鉴权", expectKey: "鉴权" },
    { label: "3+字中文(支付网关)", q: "支付网关", expectKey: "支付网关" },
    { label: "3+字中文(工作区)", q: "工作区", expectKey: "工作区" },
    { label: "英文标识符(oauth_grants)", q: "oauth_grants", expectKey: "oauth_grants" },
    { label: "英文前缀(receipt_sch)", q: "receipt_sch", expectKey: "receipt_schema" },
    { label: "词中子串(MIDDLE_TOKEN)", q: "MIDDLE_TOKEN", expectKey: "AAA_MIDDLE_TOKEN_ZZZ" },
  ];

  const queryStats = {};
  for (const item of queries) {
    const res = taskService.searchThreads({ query: item.q, limit: 50 });
    const hitSet = new Set(res.map((r) => r.context_id));
    queryStats[item.label] = {
      hits: hitSet.size,
      latency: measureLatency(() => taskService.searchThreads({ query: item.q, limit: 50 })),
    };
  }

  const stateLat = measureLatency(() =>
    enrichStateSnapshot({
      store,
      broker,
      configDir: dir,
      hubDeviceId: "",
      taskService,
      schedules,
      getHubUrl: () => "http://127.0.0.1:8787",
      getOwnerToken: () => "",
      notifier: null,
    })
  );
  const threadPageLat = measureLatency(() => taskService.getThread("ctx_bench_long_thread", { limit: 50 }));

  store.close();
  return {
    name,
    writeMs,
    dbMb: Number((dbBytes / (1024 * 1024)).toFixed(2)),
    ftsMb: ftsBytes !== null ? Number((ftsBytes / (1024 * 1024)).toFixed(2)) : null,
    ftsPct: ftsBytes !== null ? Number(((ftsBytes / dbBytes) * 100).toFixed(1)) : null,
    queryStats,
    stateLat,
    threadPageLat,
  };
}

function runTrigramScheme({ dir, tasks, messages }) {
  const dbPath = path.join(dir, "trigram.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA cache_size = -65536;
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      context_id TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      input_text TEXT NOT NULL DEFAULT '',
      receipt_json TEXT,
      error_message TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX idx_t_ctx ON tasks(context_id, updated_at DESC);
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      context_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX idx_m_ctx ON messages(context_id, id ASC);
    CREATE VIRTUAL TABLE tasks_fts USING fts5(
      task_id UNINDEXED,
      context_id UNINDEXED,
      title,
      input_text,
      receipt_text,
      error_message,
      tokenize='trigram'
    );
    CREATE VIRTUAL TABLE messages_fts USING fts5(
      msg_id UNINDEXED,
      context_id UNINDEXED,
      body,
      tokenize='trigram'
    );
    CREATE TRIGGER trg_t_ai AFTER INSERT ON tasks BEGIN
      INSERT INTO tasks_fts (rowid, task_id, context_id, title, input_text, receipt_text, error_message)
      VALUES (NEW.rowid, NEW.id, NEW.context_id, NEW.title, NEW.input_text, COALESCE(json_extract(NEW.receipt_json, '$.text'), ''), COALESCE(NEW.error_message, ''));
    END;
    CREATE TRIGGER trg_m_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts (rowid, msg_id, context_id, body)
      VALUES (NEW.id, CAST(NEW.id AS TEXT), NEW.context_id, COALESCE(NEW.body, ''));
    END;
  `);

  const t0 = performance.now();
  db.exec("BEGIN IMMEDIATE");
  const insTask = db.prepare("INSERT INTO tasks (id, context_id, title, input_text, receipt_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)");
  for (const t of tasks) {
    insTask.run(t.id, t.context_id, t.title, t.input_text, t.receipt_json, t.updated_at);
  }
  const insMsg = db.prepare("INSERT INTO messages (task_id, context_id, kind, body, created_at) VALUES (?, ?, ?, ?, ?)");
  for (const m of messages) {
    const body = (m.kind === "dispatch" || m.kind === "receipt") ? "" : m.body;
    insMsg.run(m.task_id, m.context_id, m.kind, body, m.created_at);
  }
  db.exec("COMMIT");
  const writeMs = Number((performance.now() - t0).toFixed(1));
  db.exec("PRAGMA wal_checkpoint(TRUNCATE);");

  const dbBytes = fs.statSync(dbPath).size;
  const ftsBytes = ftsBytesViaDbstat(db);

  const matchTaskStmt = db.prepare(`
    SELECT t.context_id, MAX(t.updated_at) AS max_u
    FROM tasks_fts f JOIN tasks t ON t.rowid = f.rowid
    WHERE tasks_fts MATCH ?
    GROUP BY t.context_id ORDER BY max_u DESC LIMIT 150
  `);
  const matchMsgStmt = db.prepare(`
    SELECT m.context_id, MAX(m.created_at) AS max_u
    FROM messages_fts f JOIN messages m ON m.id = f.rowid
    WHERE messages_fts MATCH ?
    GROUP BY m.context_id ORDER BY max_u DESC LIMIT 150
  `);
  const runTrigramQuery = (q) => {
    const expr = `"${q.replace(/"/g, '""')}"`;
    const a = matchTaskStmt.all(expr).map((r) => String(r.context_id));
    const b = matchMsgStmt.all(expr).map((r) => String(r.context_id));
    return new Set([...a, ...b]);
  };

  const queries = [
    { label: "2字中文(周报)", q: "周报" },
    { label: "2字中文(登录)", q: "登录" },
    { label: "2字中文(鉴权)", q: "鉴权" },
    { label: "3+字中文(支付网关)", q: "支付网关" },
    { label: "3+字中文(工作区)", q: "工作区" },
    { label: "英文标识符(oauth_grants)", q: "oauth_grants" },
    { label: "英文前缀(receipt_sch)", q: "receipt_sch" },
    { label: "词中子串(MIDDLE_TOKEN)", q: "MIDDLE_TOKEN" },
  ];

  const queryStats = {};
  for (const item of queries) {
    const hits = runTrigramQuery(item.q).size;
    queryStats[item.label] = {
      hits,
      latency: measureLatency(() => runTrigramQuery(item.q)),
    };
  }

  db.close();
  return {
    name: "trigram (slim)",
    writeMs,
    dbMb: Number((dbBytes / (1024 * 1024)).toFixed(2)),
    ftsMb: ftsBytes !== null ? Number((ftsBytes / (1024 * 1024)).toFixed(2)) : null,
    ftsPct: ftsBytes !== null ? Number(((ftsBytes / dbBytes) * 100).toFixed(1)) : null,
    queryStats,
  };
}

function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-fts-bench-"));
  try {
    const { tasks, messages, expectedContexts } = buildDataset();
    const legacy = runHubStoreScheme({ dir, name: "legacy-unicode61-unslim", tasks, messages, slimMessages: false });
    const schemeA = runHubStoreScheme({ dir, name: "schemeA-unicode61-slim", tasks, messages, slimMessages: true });
    const schemeB = runTrigramScheme({ dir, tasks, messages });

    const expectedMap = {
      "2字中文(周报)": expectedContexts.get("周报").size,
      "2字中文(登录)": expectedContexts.get("登录").size,
      "2字中文(鉴权)": expectedContexts.get("鉴权").size,
      "3+字中文(支付网关)": expectedContexts.get("支付网关").size,
      "3+字中文(工作区)": expectedContexts.get("工作区").size,
      "英文标识符(oauth_grants)": expectedContexts.get("oauth_grants").size,
      "英文前缀(receipt_sch)": expectedContexts.get("receipt_schema").size,
      "词中子串(MIDDLE_TOKEN)": expectedContexts.get("AAA_MIDDLE_TOKEN_ZZZ").size,
    };

    const pct = (hits, exp) => `${Math.round((hits / Math.max(1, exp)) * 100)}% (${hits}/${exp})`;

    console.log("=== Phase 7.5 FTS5 实测基准 (10,000 任务 + 50,000 消息) ===\n");
    console.log("| 指标 | 旧版未瘦身 unicode61 | 方案 A: 7.1 瘦身 + unicode61 + LIKE 兜底 | 方案 B: 7.1 瘦身 + trigram |");
    console.log("|---|---:|---:|---:|");
    console.log(`| DB 总大小 (MB) | ${legacy.dbMb} | ${schemeA.dbMb} | ${schemeB.dbMb} |`);
    console.log(`| FTS5 索引体积 (MB) | ${legacy.ftsMb ?? "N/A"} | ${schemeA.ftsMb ?? "N/A"} | ${schemeB.ftsMb ?? "N/A"} |`);
    console.log(`| FTS5 占 DB 比例 (%) | ${legacy.ftsPct ?? "N/A"}% | ${schemeA.ftsPct ?? "N/A"}% | ${schemeB.ftsPct ?? "N/A"}% |`);
    console.log(`| 批量写入耗时 (ms) | ${legacy.writeMs} | ${schemeA.writeMs} | ${schemeB.writeMs} |`);

    for (const label of Object.keys(expectedMap)) {
      const exp = expectedMap[label];
      const a = schemeA.queryStats[label];
      const b = schemeB.queryStats[label];
      console.log(
        `| ${label} 召回 & p50/p95 | ${pct(legacy.queryStats[label].hits, exp)} (${legacy.queryStats[label].latency.p50}/${legacy.queryStats[label].latency.p95}ms) | ${pct(a.hits, exp)} (${a.latency.p50}/${a.latency.p95}ms) | ${pct(b.hits, exp)} (${b.latency.p50}/${b.latency.p95}ms) |`
      );
    }

    console.log("\n=== 方案 A 大库核心接口主线程耗时 (10k 任务 + 50k 消息) ===");
    console.log(`- enrichStateSnapshot: p50=${schemeA.stateLat.p50}ms, p95=${schemeA.stateLat.p95}ms`);
    console.log(`- getThread(limit=50, 500任务长线程): p50=${schemeA.threadPageLat.p50}ms, p95=${schemeA.threadPageLat.p95}ms`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main();
