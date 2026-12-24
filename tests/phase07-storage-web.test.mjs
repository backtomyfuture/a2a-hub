import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { LongPollBroker } from "../src/core/broker.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { RunRuntime } from "../src/core/run-runtime.mjs";
import { TaskService } from "../src/core/task-service.mjs";
import { hydrateTaskMessages } from "../src/core/task-present.mjs";
import { WorkflowService } from "../src/core/workflow-service.mjs";
import { CURRENT_SCHEMA_VERSION, HubStore, serializeTask, serializeTaskSummary } from "../src/store/db.mjs";
import { FileStore } from "../src/store/files.mjs";
import { renderAgentCard } from "../src/web/components/agent-card.js";
import { renderAgentDrawer } from "../src/web/components/agent-drawer.js";
import { classifySseRefresh, computeReconnectDelayMs } from "../src/web/live-sync.js";
import { setState, store as webStore } from "../src/web/state.js";
import { renderHomeView } from "../src/web/views/home.js";
import { renderThreadsView } from "../src/web/views/threads.js";

function makeTempDir(prefix = "ah-phase07-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockEl() {
  const children = new Map();
  const childFor = (sel) => {
    if (!children.has(sel)) {
      children.set(sel, {
        innerHTML: "",
        textContent: "",
        value: "",
        classList: { toggle: () => {}, add: () => {}, remove: () => {} },
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: () => {},
        scrollIntoView: () => {},
      });
    }
    return children.get(sel);
  };
  return {
    innerHTML: "",
    contains: () => false,
    querySelector: (sel) => (sel === "#thread-list" || sel === "#thread-pager" ? childFor(sel) : null),
    querySelectorAll: () => [],
    addEventListener: () => {},
    classList: { toggle: () => {}, add: () => {}, remove: () => {} },
  };
}

test("7.1 messages 去 3x 重复正文、保留互动消息检索、透明水合与 claim 去重", () => {
  const dir = makeTempDir("ah-p7-1-");
  let store = null;
  try {
    const dbPath = path.join(dir, "hub.db");
    store = new HubStore(dbPath);
    const taskService = new TaskService(store);
    store.upsertDevice({ id: "dev1", name: "Dev 1" });
    store.createAgent({ id: "w1", kind: "device-worker", device_id: "dev1", worker_key: "w1", name: "Worker 1", metadata: { steer_mode: "native" } });

    const longPrompt = `请生成详细架构方案：${"A".repeat(8000)}`;
    const longReceipt = `已完成详细架构方案：${"B".repeat(8000)}`;

    const dispatched = taskService.dispatchTasks({
      fromNode: "owner",
      to: "w1",
      title: "长文任务测试",
      inputText: longPrompt,
    });
    const task = dispatched.tasks[0];

    // DB 中 dispatch 消息正文已被瘦身，只留引用
    const rawDispatchRow = store.db.prepare("SELECT body, data_json FROM messages WHERE task_id = ? AND kind = 'dispatch'").get(task.id);
    assert.equal(rawDispatchRow.body, "", "dispatch 消息在 DB 中 body 必须为空");
    assert.equal(JSON.parse(rawDispatchRow.data_json)._body_ref, "task.input_text");

    // claim 时保持 dispatch.body === "" 去重语义
    const claimed = taskService.claimTaskById(task.id, { claimant: "w1" });
    assert.equal(claimed.messages.find((m) => m.kind === "dispatch").body, "");

    // 插入互动消息（question / answer / steer / owner_note）必须完整存储且可检索
    taskService.ask(task.id, {
      actorId: "w1",
      claimToken: claimed.claim_token,
      prompt: "请确认独立互动关键词 INTERACTIVE_NEEDLE_Q1",
    });
    taskService.reply(task.id, {
      fromNode: "owner",
      body: "已确认独立回复关键词 INTERACTIVE_NEEDLE_A1",
    });
    const claimed2 = taskService.claimTaskById(task.id, { claimant: "w1" });
    taskService.steerTask(task.id, {
      fromNode: "owner",
      text: "运行中纠偏关键词 INTERACTIVE_STEER_S1",
    });
    taskService.complete(task.id, {
      actorId: "w1",
      claimToken: claimed2.claim_token,
      summary: "长文架构结论摘要",
      text: longReceipt,
      data: { payload: "X".repeat(2000), ok: true },
    });

    // DB 中 receipt 消息正文与冗余大 data 已被瘦身
    const rawReceiptRow = store.db.prepare("SELECT body, data_json FROM messages WHERE task_id = ? AND kind = 'receipt'").get(task.id);
    assert.equal(rawReceiptRow.body, "", "receipt 消息在 DB 中 body 必须为空");
    const rawReceiptData = JSON.parse(rawReceiptRow.data_json);
    assert.equal(rawReceiptData._body_ref, "task.receipt");
    assert.equal(rawReceiptData.payload, undefined, "receipt.data_json 不应重复存储完整回执 data");

    // 读库接口透明水合还原 100% 完整正文与 data
    const detail = taskService.getTaskDetail(task.id);
    assert.equal(detail.messages.find((m) => m.kind === "dispatch").body, longPrompt);
    const hydratedRec = detail.messages.find((m) => m.kind === "receipt");
    assert.equal(hydratedRec.body, longReceipt);
    assert.equal(hydratedRec.data.data.payload, "X".repeat(2000));

    const thread = taskService.getThread(task.context_id);
    assert.equal(thread.tasks[0].messages.find((m) => m.kind === "dispatch").body, longPrompt);
    assert.equal(thread.tasks[0].messages.find((m) => m.kind === "receipt").body, longReceipt);

    // 独立互动消息保留 100% 原文存储与 FTS 检索能力
    for (const kw of ["INTERACTIVE_NEEDLE_Q1", "INTERACTIVE_NEEDLE_A1", "INTERACTIVE_STEER_S1"]) {
      const hits = taskService.searchThreads({ query: kw });
      assert.equal(hits.length, 1, `应能通过 searchThreads 检出互动消息 ${kw}`);
      assert.equal(hits[0].context_id, task.context_id);
    }

    // 历史旧行（无 _body_ref 且 body 非空）100% 兼容透传
    const legacyHydrated = hydrateTaskMessages(
      { input_text: "new prompt", receipt: { text: "new rec", summary: "s" } },
      [
        { id: 1, kind: "dispatch", body: "legacy prompt", data: {} },
        { id: 2, kind: "receipt", body: "legacy rec", data: { legacy: true } },
      ]
    );
    assert.equal(legacyHydrated[0].body, "legacy prompt");
    assert.equal(legacyHydrated[1].body, "legacy rec");
    assert.deepEqual(legacyHydrated[1].data, { legacy: true });

    // 实测体积对比：200 条 4KB 任务在 Phase 7.1 瘦身后显著小于未瘦身重复写入
    const slimDbPath = path.join(dir, "slim.db");
    const legacyDbPath = path.join(dir, "legacy.db");
    const fillCorpus = (p, legacyDup) => {
      const s = new HubStore(p);
      try {
        const ts = new TaskService(s);
        s.createAgent({ id: "w1", kind: "cloud", name: "W1" });
        const pText = "P".repeat(4000);
        const rText = "R".repeat(4000);
        s.transaction(() => {
          for (let i = 0; i < 200; i++) {
            const t = ts.dispatchTasks({ fromNode: "owner", to: "w1", title: `T${i}`, inputText: pText }).tasks[0];
            const c = ts.claimTaskById(t.id, { claimant: "w1" });
            ts.complete(t.id, { actorId: "w1", claimToken: c.claim_token, summary: "sum", text: rText, data: { v: i } });
            if (legacyDup) {
              s.db.prepare("UPDATE messages SET body = ? WHERE task_id = ? AND kind = 'dispatch'").run(pText, t.id);
              s.db.prepare("UPDATE messages SET body = ?, data_json = ? WHERE task_id = ? AND kind = 'receipt'").run(
                rText,
                JSON.stringify({ summary: "sum", text: rText, data: { v: i } }),
                t.id
              );
            }
          }
        });
        s.checkpointWal("TRUNCATE");
      } finally {
        s.close();
      }
      return fs.statSync(p).size;
    };
    const slimSize = fillCorpus(slimDbPath, false);
    const legacySize = fillCorpus(legacyDbPath, true);
    assert.ok(slimSize < legacySize * 0.65, `瘦身 DB (${slimSize}) 应显著小于重复存储 DB (${legacySize})`);
  } finally {
    try { store?.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("7.2 老 v6 库自动幂等补齐 4 条新索引、坏 JSON 自愈启动、EXPLAIN QUERY PLAN 全走索引且核心服务零静态裸 db.prepare()", () => {
  const dir = makeTempDir("ah-p7-2-");
  let store1 = null;
  let store = null;
  try {
    const dbPath = path.join(dir, "v6-old.db");
    store1 = new HubStore(dbPath);
    // 模拟已升级至 v6 但尚未含 Phase 7 新增 4 条索引的老库
    store1.db.exec(`
      DROP INDEX IF EXISTS idx_messages_task_kind;
      DROP INDEX IF EXISTS idx_messages_request_id;
      DROP INDEX IF EXISTS idx_tasks_from_source_state;
      DROP INDEX IF EXISTS idx_tasks_unresolved_failed;
    `);
    // 插入样本数据（含高比例已处理失败行，确保部分索引选择度优势）以及历史坏 JSON 行验证 P1-1 自愈启动
    store1.createAgent({ id: "w1", kind: "cloud", name: "W1" });
    store1.transaction(() => {
      const ins = store1.stmt(`
        INSERT INTO tasks (id, context_id, from_node, to_agent_id, title, input_text, state, priority, source, created_at, updated_at, resolved_at, changed_seq)
        VALUES (?, 'c1', 'owner', 'w1', 'T', 'in', ?, 5, 'direct', ?, ?, ?, ?)
      `);
      for (let i = 0; i < 300; i++) {
        const isFailed = i < 200;
        const resolvedAt = i < 2 ? null : 2000;
        ins.run(`t_${i}`, isFailed ? "failed" : "completed", 1000 + i, 1000 + i, resolvedAt, i + 1);
      }
      store1.db.exec(`
        INSERT INTO messages (task_id, context_id, from_node, kind, body, data_json, attachments_json, created_at)
        VALUES ('t_0', 'c1', 'w1', 'status', 'bad empty json', '', '[]', 1000),
               ('t_0', 'c1', 'w1', 'status', 'bad malformed json', 'not json', '[]', 1001);
      `);
    });
    assert.equal(store1.getMeta("schema_version"), String(CURRENT_SCHEMA_VERSION));
    store1.close();
    store1 = null;

    // 重新打开应自动清洗坏 JSON、无损补齐 4 条索引且不阻断启动
    store = new HubStore(dbPath);
    assert.equal(store.getMeta("schema_version"), "8");
    const badJsonLeft = store.db.prepare("SELECT COUNT(*) AS cnt FROM messages WHERE json_valid(data_json) = 0").get().cnt;
    assert.equal(badJsonLeft, 0, "启动时应自动清洗 messages 表中历史非法 data_json");
    const idxNames = new Set(
      store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => String(r.name))
    );
    for (const idx of [
      "idx_messages_task_kind",
      "idx_messages_request_id",
      "idx_tasks_from_source_state",
      "idx_tasks_unresolved_failed",
    ]) {
      assert.equal(idxNames.has(idx), true, `缺少 Phase 7 索引: ${idx}`);
    }

    const planChecks = [
      {
        name: "messages(task_id, kind)",
        sql: "SELECT * FROM messages WHERE task_id = ? AND kind = 'question' ORDER BY id ASC",
        expectAnyIdx: ["idx_messages_task_kind"],
      },
      {
        name: "messages(request_id)",
        sql: "SELECT task_id FROM messages WHERE kind = 'question' AND json_extract(data_json, '$.request_id') = ? ORDER BY id DESC LIMIT 1",
        expectAnyIdx: ["idx_messages_request_id"],
      },
      {
        name: "tasks(from_node, source, state)",
        sql: "SELECT * FROM tasks WHERE from_node = ? AND source = 'coordinator_subtask' AND state = 'input-required'",
        expectAnyIdx: ["idx_tasks_from_source_state"],
      },
      {
        name: "tasks unresolved failed 24h",
        sql: "SELECT COUNT(*) FROM tasks WHERE state IN ('failed', 'rejected') AND resolved_at IS NULL AND updated_at >= ?",
        expectAnyIdx: ["idx_tasks_unresolved_failed", "idx_tasks_state_updated"],
      },
    ];
    for (const chk of planChecks) {
      const plan = store.db.prepare(`EXPLAIN QUERY PLAN ${chk.sql}`).all();
      const detail = plan.map((p) => String(p.detail || "")).join(" | ");
      assert.ok(
        detail.includes("USING INDEX") || detail.includes("USING COVERING INDEX"),
        `${chk.name} 必须走索引而非全表 SCAN: ${detail}`
      );
      assert.ok(
        chk.expectAnyIdx.some((idx) => detail.includes(idx)),
        `${chk.name} 应命中 ${chk.expectAnyIdx.join(" / ")}, 实测: ${detail}`
      );
    }

    // 验证真 LRU stmt() 行为：高频热点语句不被 600 条冷查询淘汰
    const hotSql = "SELECT COUNT(*) AS cnt FROM tasks";
    const hotStmt = store.stmt(hotSql);
    for (let i = 0; i < 600; i++) {
      if (i % 100 === 0) store.stmt(hotSql);
      store.stmt(`SELECT ${i} AS n`);
    }
    assert.equal(store.stmt(hotSql), hotStmt, "真 LRU 应保留高频热点语句不被冷语句挤出");
    // stmtForIn(>16) 不应污染 _stmtCache
    const beforeSize = store._stmtCache.size;
    const ph20 = new Array(20).fill("?").join(",");
    store.stmtForIn(`SELECT id FROM tasks WHERE id IN (${ph20})`, 20);
    assert.equal(store._stmtCache.size, beforeSize, "超过 16 个参数的动态 IN 不应写入 LRU 缓存");

    // 源码静态核验：核心服务文件不应残留静态裸 db.prepare()
    const rootDir = path.resolve(import.meta.dirname, "..");
    for (const rel of [
      "src/core/task-service.mjs",
      "src/core/workflow-service.mjs",
      "src/core/schedules.mjs",
      "src/core/approval-links.mjs",
      "src/core/hub-runtime.mjs",
      "src/server/state-views.mjs",
    ]) {
      const src = fs.readFileSync(path.join(rootDir, rel), "utf8");
      const lines = src.split(/\r?\n/);
      const bareStatic = [];
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line.includes(".db.prepare(")) continue;
        // 仅允许 _stmt / _stmtForIn / _storeStmtForIn / store.stmt fallback 分支本身
        if (lines.slice(Math.max(0, i - 4), i + 1).some((l) => l.includes("_stmt") || l.includes("_storeStmt") || l.includes(".stmt("))) continue;
        bareStatic.push(`${rel}:${i + 1}: ${line.trim()}`);
      }
      assert.deepEqual(bareStatic, [], `${rel} 不得存在静态裸 db.prepare()`);
    }
  } finally {
    try { store1?.close(); } catch {}
    try { store?.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("7.3 WorkflowService 与 CoordinatorService 大交接写盘在 SQLite 写锁之外且事务失败 0 孤儿文件", async () => {
  const dir = makeTempDir("ah-p7-3-");
  let store = null;
  try {
    store = new HubStore(path.join(dir, "hub.db"));
    const fileStore = new FileStore(store, dir);
    const taskService = new TaskService(store, { fileStore });
    taskService.setCoordinatorDeps({ fileStore });
    const workflowService = new WorkflowService(store, taskService, { fileStore });
    const coordService = taskService.coordinatorService;
    const runRuntime = new RunRuntime({
      store,
      taskService,
      workflowService,
      coordinatorService: coordService,
    });
    taskService.setBeforeCommitTransitionHook((et, pl, opts) => runRuntime.recordPendingAdvanceInTx(et, pl, opts));
    taskService.addTransitionListener((et, pl, opts) => runRuntime.handleTransitionAfterCommit(et, pl, opts));

    store.createAgent({ id: "w1", kind: "cloud", name: "W1" });
    store.createAgent({ id: "w2", kind: "cloud", name: "W2" });
    store.createAgent({ id: "leader-1", kind: "cloud", role: "leader", name: "Leader 1" });

    // 追踪所有磁盘写盘时机（stageBlob 与 put）时的 store._txDepth
    const txDepthsDuringDiskIo = [];
    const origStage = fileStore.stageBlob.bind(fileStore);
    const origPut = fileStore.put.bind(fileStore);
    fileStore.stageBlob = (...args) => {
      txDepthsDuringDiskIo.push({ op: "stageBlob", txDepth: store._txDepth });
      return origStage(...args);
    };
    fileStore.put = (...args) => {
      txDepthsDuringDiskIo.push({ op: "put", txDepth: store._txDepth });
      return origPut(...args);
    };

    const bigText = "H".repeat(7500);

    // 1) WorkflowService: relayFromTask + onTaskStateChanged
    const tBase = taskService.dispatchTasks({ fromNode: "owner", to: "w1", title: "relay源", inputText: "hi" }).tasks[0];
    const cBase = taskService.claimTaskById(tBase.id, { claimant: "w1" });
    taskService.complete(tBase.id, { actorId: "w1", claimToken: cBase.claim_token, summary: "ok", text: bigText });
    const ownerActor = { kind: "owner", id: "owner" };
    const relayed = workflowService.relayFromTask(tBase.id, { fromNode: "owner", actor: ownerActor, to: ["w2"], instruction: "继续" });
    assert.ok(relayed.tasks.length === 1);
    assert.ok(txDepthsDuringDiskIo.some((x) => x.op === "stageBlob" && x.txDepth === 0), "relay 写盘应在锁外发生");
    assert.equal(txDepthsDuringDiskIo.some((x) => x.txDepth > 0), false, "relay 不得在写锁内落盘");

    // 事务失败时 100% 清理本次孤儿文件
    const beforeFilesCount = store.db.prepare("SELECT COUNT(*) AS cnt FROM files").get().cnt;
    const blobFilesBefore = fs.readdirSync(fileStore.blobsDir, { recursive: true }).filter((p) => !fs.statSync(path.join(fileStore.blobsDir, p)).isDirectory());
    store.updateAgent("w2", { enabled: false });
    assert.throws(
      () => workflowService.relayFromTask(tBase.id, { fromNode: "owner", actor: ownerActor, to: ["w2"], instruction: "失败清理" }),
      (err) => err.statusCode === 409
    );
    store.updateAgent("w2", { enabled: true });
    assert.equal(store.db.prepare("SELECT COUNT(*) AS cnt FROM files").get().cnt, beforeFilesCount, "失败后 DB files 表不应新增孤儿");
    const blobFilesAfterFail = fs.readdirSync(fileStore.blobsDir, { recursive: true }).filter((p) => !fs.statSync(path.join(fileStore.blobsDir, p)).isDirectory());
    assert.equal(blobFilesAfterFail.length, blobFilesBefore.length, "失败后 blobs 目录不应残留孤儿文件");

    // 2) WorkflowService 多步流自动推进（step 0 -> step 1 超 6000 字交接）
    txDepthsDuringDiskIo.length = 0;
    const wf = workflowService.startRun({
      fromNode: "owner",
      title: "两步长交接",
      goalText: "test",
      steps: [
        { key: "s1", name: "第一步", agents: ["w1"] },
        { key: "s2", name: "第二步", agents: ["w2"] },
      ],
    });
    const st0Task = wf.tasks[0];
    const cSt0 = taskService.claimTaskById(st0Task.id, { claimant: "w1" });
    taskService.complete(st0Task.id, { actorId: "w1", claimToken: cSt0.claim_token, summary: "s1", text: bigText });
    assert.ok(txDepthsDuringDiskIo.some((x) => x.op === "stageBlob" && x.txDepth === 0), "workflow 步进交接写盘应在锁外");
    assert.equal(txDepthsDuringDiskIo.some((x) => x.txDepth > 0), false, "workflow 步进不得在写锁内落盘");

    // 3) CoordinatorService（通过 RunRuntime 唤醒第 2 轮 + continueCoordinator）
    txDepthsDuringDiskIo.length = 0;
    const rootInit = taskService.dispatchTasks({
      fromNode: "owner",
      to: "leader-1",
      title: "长交接协作链",
      inputText: `主目标：${"G".repeat(5000)}`,
      coordinator: { enabled: true, max_rounds: 5, max_subtasks: 6 },
    });
    const r1 = rootInit.tasks[0];
    const cr1 = taskService.claimTaskById(r1.id, { claimant: "leader-1" });
    const sub1 = taskService.dispatchTasks({
      fromNode: "leader-1",
      to: "w1",
      title: "子任务",
      inputText: "go",
      parentTaskId: r1.id,
    }).tasks[0];
    taskService.complete(r1.id, { actorId: "leader-1", claimToken: cr1.claim_token, summary: "wait", text: "wait" });
    const cs1 = taskService.claimTaskById(sub1.id, { claimant: "w1" });
    taskService.complete(sub1.id, { actorId: "w1", claimToken: cs1.claim_token, summary: "sub ok", text: bigText });

    assert.ok(txDepthsDuringDiskIo.some((x) => x.op === "stageBlob" && x.txDepth === 0), "coordinator 轮次唤醒写盘应在锁外");
    assert.equal(txDepthsDuringDiskIo.some((x) => x.txDepth > 0), false, "coordinator 唤醒不得在写锁内落盘");

    // 停掉协作链再测试 continueCoordinator 失败回滚清理
    coordService.stopCoordinator(rootInit.context_id, { fromNode: "owner", reason: "done" });
    const filesBeforeContFail = store.db.prepare("SELECT COUNT(*) AS cnt FROM files").get().cnt;
    const blobsBeforeContFail = fs.readdirSync(fileStore.blobsDir, { recursive: true }).filter((p) => !fs.statSync(path.join(fileStore.blobsDir, p)).isDirectory());
    store.updateAgent("leader-1", { enabled: false });
    assert.throws(
      () => coordService.continueCoordinator(rootInit.context_id, { fromNode: "owner", instruction: "续跑失败测试" }),
      (err) => err.statusCode === 409
    );
    assert.equal(store.db.prepare("SELECT COUNT(*) AS cnt FROM files").get().cnt, filesBeforeContFail);
    const blobsAfterContFail = fs.readdirSync(fileStore.blobsDir, { recursive: true }).filter((p) => !fs.statSync(path.join(fileStore.blobsDir, p)).isDirectory());
    assert.equal(blobsAfterContFail.length, blobsBeforeContFail.length);

    // P2-2: 外层事务回滚导致内层已提交的 files 记录撤销时，discardPreparedHandoffs 必须兜底清理磁盘孤儿 Blob
    const { prepareHandoffPackage, commitPreparedHandoff, discardPreparedHandoffs } = await import("../src/core/handoff.mjs");
    const blobsBeforeOuterRollback = fs.readdirSync(fileStore.blobsDir, { recursive: true }).filter((p) => !fs.statSync(path.join(fileStore.blobsDir, p)).isDirectory());
    const outerPkg = prepareHandoffPackage(fileStore, {
      handoffText: "Q".repeat(7500),
      filename: "outer_rollback_handoff.md",
      sourceTaskId: tBase.id,
    });
    assert.ok(outerPkg.prepared?.staged);
    try {
      assert.throws(() => {
        store.transaction(() => {
          store.transaction(() => {
            commitPreparedHandoff(fileStore, outerPkg.prepared);
          });
          throw new Error("simulated_outer_tx_rollback");
        });
      }, /simulated_outer_tx_rollback/);
    } finally {
      discardPreparedHandoffs(fileStore, [outerPkg.prepared]);
    }
    const blobsAfterOuterRollback = fs.readdirSync(fileStore.blobsDir, { recursive: true }).filter((p) => !fs.statSync(path.join(fileStore.blobsDir, p)).isDirectory());
    assert.equal(blobsAfterOuterRollback.length, blobsBeforeOuterRollback.length, "外层事务回滚后不应残留孤儿交接 Blob");
  } finally {
    try { store?.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("7.4 getThread 真 SQL 分页（120 任务 + 360 消息，按 limit=20 翻页且仅加载当页消息）+ HTTP 路由透传", async () => {
  const dir = makeTempDir("ah-p7-4-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "tok_p7_4" },
    withDeviceDaemon: false,
  });
  try {
    rt.store.createAgent({ id: "w1", kind: "cloud", name: "Worker 1" });
    const ctxId = "ctx_long_paginated_120";
    const baseTs = Date.now() - 200_000;
    // 构造 120 条任务 + 360 条消息（每条任务 3 条消息）
    rt.store.transaction(() => {
      const insTask = rt.store.stmt(`
        INSERT INTO tasks (
          id, context_id, from_node, to_agent_id, title, input_text, state, priority, source, created_at, updated_at, changed_seq
        ) VALUES (?, ?, 'owner', 'w1', ?, ?, 'completed', 5, 'direct', ?, ?, ?)
      `);
      const insMsg = rt.store.stmt(`
        INSERT INTO messages (task_id, context_id, from_node, kind, body, data_json, attachments_json, created_at)
        VALUES (?, ?, 'w1', ?, ?, '{}', '[]', ?)
      `);
      for (let i = 0; i < 120; i++) {
        const tid = `tsk_pg_${String(i).padStart(3, "0")}`;
        const ts = baseTs + i * 100;
        insTask.run(tid, ctxId, `Task #${i}`, `prompt ${i}`, ts, ts + 10, i + 1);
        insMsg.run(tid, ctxId, "question", `q-${i}`, ts + 1);
        insMsg.run(tid, ctxId, "answer", `a-${i}`, ts + 2);
        insMsg.run(tid, ctxId, "status", `s-${i}`, ts + 3);
      }
      rt.store.setMeta("seq", "120");
    });

    let ctxQueryCount = 0;
    let taskIdQuerySizes = [];
    const origCtx = rt.store.listMessagesByContext.bind(rt.store);
    const origByIds = rt.store.listMessagesByTaskIds.bind(rt.store);
    rt.store.listMessagesByContext = (...a) => {
      ctxQueryCount += 1;
      return origCtx(...a);
    };
    rt.store.listMessagesByTaskIds = (ids, ...rest) => {
      taskIdQuerySizes.push(ids.length);
      return origByIds(ids, ...rest);
    };

    // 逐页向历史翻页（每页 20 条，共 6 页）
    const collectedIds = [];
    let cursor = null;
    for (let page = 0; page < 6; page++) {
      const res = cursor
        ? rt.taskService.getThread(ctxId, {
            limit: 20,
            beforeCreatedAt: cursor.beforeCreatedAt,
            beforeRowid: cursor.beforeRowid,
          })
        : rt.taskService.getThread(ctxId, { limit: 20 });

      assert.equal(res.pagination.total_tasks, 120);
      assert.equal(res.pagination.returned_tasks, 20);
      assert.equal(res.pagination.limit, 20);
      assert.equal(res.pagination.has_more, page < 5);
      assert.equal(res.title, "Task #0", "分页切片仍保留线程首条标题");
      for (const t of res.tasks) {
        assert.equal(t.messages.length, 3);
        collectedIds.push(t.id);
      }
      cursor = res.pagination.has_more
        ? { beforeCreatedAt: res.pagination.next_before_created_at, beforeRowid: res.pagination.next_before_rowid }
        : null;
    }

    assert.equal(ctxQueryCount, 0, "分页查询绝不能全量扫描 messages WHERE context_id = ?");
    assert.deepEqual(taskIdQuerySizes, [20, 20, 20, 20, 20, 20], "每次分页仅查当前页 20 个 task 的消息");
    assert.equal(new Set(collectedIds).size, 120, "6 页合并必须无重复、无漏项覆盖全部 120 条任务");

    // HTTP API 透传 ?limit=20&before_created_at=&before_rowid=
    const httpRes1 = await fetch(`${rt.url}/api/v1/threads/${ctxId}?limit=20`, {
      headers: { Authorization: "Bearer tok_p7_4" },
    });
    assert.equal(httpRes1.status, 200);
    const json1 = await httpRes1.json();
    assert.equal(json1.thread.tasks.length, 20);
    assert.equal(json1.thread.pagination.total_tasks, 120);
    assert.equal(json1.thread.pagination.has_more, true);
    assert.equal(json1.thread.tasks[19].id, "tsk_pg_119");

    const httpRes2 = await fetch(
      `${rt.url}/api/v1/threads/${ctxId}?limit=20&before_created_at=${json1.thread.pagination.next_before_created_at}&before_rowid=${json1.thread.pagination.next_before_rowid}`,
      { headers: { Authorization: "Bearer tok_p7_4" } }
    );
    assert.equal(httpRes2.status, 200);
    const json2 = await httpRes2.json();
    assert.equal(json2.thread.tasks.length, 20);
    assert.equal(json2.thread.tasks[19].id, "tsk_pg_099");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("7.5 FTS5 中英检索召回验证（2 字中文/3+ 字中文/英文 token）", () => {
  const dir = makeTempDir("ah-p7-5-");
  let store = null;
  try {
    store = new HubStore(path.join(dir, "hub.db"));
    const tasks = new TaskService(store);
    store.createAgent({ id: "w1", kind: "cloud", name: "W1" });
    store.transaction(() => {
      const ins = store.stmt(`
        INSERT INTO tasks (id, context_id, from_node, to_agent_id, title, input_text, state, priority, source, created_at, updated_at, changed_seq)
        VALUES (?, ?, 'owner', 'w1', ?, ?, 'completed', 5, 'direct', ?, ?, ?)
      `);
      const now = Date.now();
      for (let i = 0; i < 500; i++) {
        let title = `常规压测任务 ${i}`;
        let input = `payload ${i}`;
        if (i === 11) title = "生成本周周报汇总";
        if (i === 22) input = "需要修复用户登录超时问题";
        if (i === 33) input = "接入新版本支付网关回调验签";
        if (i === 44) input = "verify oauth_grants rotation flow";
        if (i === 55) input = "prefix_AAA_MIDDLE_TOKEN_ZZZ_suffix";
        ins.run(`tsk_f_${i}`, `ctx_f_${i}`, title, input, now + i, now + i, i + 1);
      }
      store.setMeta("seq", "500");
    });

    assert.equal(tasks.searchThreads({ query: "周报" })[0]?.context_id, "ctx_f_11");
    assert.equal(tasks.searchThreads({ query: "登录" })[0]?.context_id, "ctx_f_22");
    assert.equal(tasks.searchThreads({ query: "支付网关" })[0]?.context_id, "ctx_f_33");
    assert.equal(tasks.searchThreads({ query: "oauth_grants" })[0]?.context_id, "ctx_f_44");
    assert.equal(tasks.searchThreads({ query: "MIDDLE_TOKEN" })[0]?.context_id, "ctx_f_55");
  } finally {
    try { store?.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("7.6 /api/v1/state 真 304 ETag、private no-cache、精确 24h task_stats 与 progress/schema_validation 暴露", async () => {
  const dir = makeTempDir("ah-p7-6-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "tok_p7_6" },
    withDeviceDaemon: false,
  });
  try {
    rt.store.createAgent({ id: "w1", kind: "cloud", name: "W1" });
    const now = Date.now();
    // 写入 305 条 24h 内完成任务 + 10 条未处理失败 + 2 条进行中 + 3 条 5 天前已完成任务（超出 300 展示窗口）
    rt.store.transaction(() => {
      const ins = rt.store.stmt(`
        INSERT INTO tasks (
          id, context_id, from_node, to_agent_id, title, input_text, state, priority, source,
          progress_json, receipt_json, created_at, updated_at, completed_at, changed_seq
        ) VALUES (?, ?, 'owner', 'w1', ?, 'in', ?, 5, 'direct', ?, ?, ?, ?, ?, ?)
      `);
      for (let i = 0; i < 305; i++) {
        ins.run(`tsk_d_${i}`, `ctx_s_${i}`, `Done ${i}`, "completed", "{}", '{"summary":"ok"}', now - 3600_000, now - 1000, now - 1000, i + 1);
      }
      for (let i = 0; i < 10; i++) {
        ins.run(`tsk_e_${i}`, `ctx_e_${i}`, `Fail ${i}`, "failed", "{}", null, now - 3600_000, now - 500, now - 500, 400 + i);
      }
      for (let i = 0; i < 2; i++) {
        const prog = i === 0
          ? JSON.stringify({
              stage: "编译中",
              detail: "运行测试",
              pct: 65,
              pending_steers: ["secret-internal-steer"],
              receipt_schema_validation: { status: "failed", errors: ["missing field result"] },
            })
          : JSON.stringify({ stage: "准备中", pct: 10 });
        ins.run(`tsk_w_${i}`, `ctx_w_${i}`, `Work ${i}`, "working", prog, null, now - 1000, now - 100, null, 500 + i);
      }
      // 5 天前完成（即使 updated_at 被碰过也不应算入 24h 完成数）
      const oldTs = now - 5 * 86_400_000;
      for (let i = 0; i < 3; i++) {
        ins.run(`tsk_old_${i}`, `ctx_old_${i}`, `Old ${i}`, "completed", "{}", '{"summary":"old"}', oldTs, now - 50, oldTs, 600 + i);
      }
      rt.store.setMeta("seq", "610");
    });

    const resp1 = await fetch(`${rt.url}/api/v1/state`, {
      headers: { Authorization: "Bearer tok_p7_6" },
    });
    assert.equal(resp1.status, 200);
    assert.equal(resp1.headers.get("cache-control"), "private, no-cache");
    const etag = resp1.headers.get("etag");
    assert.ok(etag && etag.startsWith('W/"state-'));
    const body1 = await resp1.json();

    // 验证 task_stats 不受 300 条展示窗口截断影响
    assert.equal(body1.tasks.length, 300);
    assert.deepEqual(body1.task_stats, {
      active_count: 2,
      running_count: 2,
      completed_24h: 305,
      failed_unresolved_24h: 10,
      failed_unresolved_total: 10,
    });

    // 验证 progress 安全摘要暴露且不泄露 pending_steers
    const workTask = body1.tasks.find((t) => t.id === "tsk_w_0");
    assert.deepEqual(workTask.progress, { stage: "编译中", detail: "运行测试", pct: 65 });
    assert.equal(workTask.progress.pending_steers, undefined);
    assert.deepEqual(workTask.receipt_schema_validation, { status: "failed", errors: ["missing field result"] });

    // 第二次带 If-None-Match 请求严格返回 304 Not Modified
    const resp2 = await fetch(`${rt.url}/api/v1/state`, {
      headers: { Authorization: "Bearer tok_p7_6", "If-None-Match": etag },
    });
    assert.equal(resp2.status, 304);
    assert.equal(resp2.headers.get("cache-control"), "private, no-cache");
    assert.equal(resp2.headers.get("etag"), etag);

    // 验证 serializeTask / serializeTaskSummary 对无 schema 普通任务不额外添 null
    const plainSer = serializeTask({
      id: "t_plain",
      context_id: "c1",
      from_node: "owner",
      to_agent_id: "w1",
      state: "completed",
      progress_json: "{}",
      receipt_json: '{"summary":"ok"}',
      created_at: 1,
      updated_at: 1,
    });
    assert.equal(plainSer.receipt_schema_validation, undefined);
    const plainSum = serializeTaskSummary({
      id: "t_plain",
      context_id: "c1",
      from_node: "owner",
      to_agent_id: "w1",
      state: "completed",
      progress_json: '{"pending_steers":["x"]}',
      receipt_json: '{"summary":"ok"}',
      created_at: 1,
      updated_at: 1,
    });
    assert.equal(plainSum.progress, undefined);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("7.7 Web live-sync 视图感知 SSE 过滤、指数退避重连及前端 24h KPI / progress / telemetry / schema 徽章渲染", () => {
  // 1) live-sync: task.updated 保留、角标事件必刷、无关心跳跳过
  const agentsKeepTaskUpdated = classifySseRefresh({
    events: [{ type: "task.updated", taskId: "t1", contextId: "c1" }],
    activeTab: "agents",
  });
  assert.equal(agentsKeepTaskUpdated.shouldRefreshState, true);

  const agentsSkipSchedule = classifySseRefresh({
    events: [{ type: "schedule.tick", scheduleId: "s1" }],
    activeTab: "agents",
  });
  assert.equal(agentsSkipSchedule.shouldRefreshState, false);
  assert.ok(agentsSkipSchedule.skippedForTabs.includes("schedules"));

  const schedulesSkipHeartbeatAndProgress = classifySseRefresh({
    events: [{ type: "agent.heartbeat", agentId: "a1" }, { type: "task.progress", taskId: "t1" }],
    activeTab: "schedules",
  });
  assert.equal(schedulesSkipHeartbeatAndProgress.shouldRefreshState, false);
  assert.ok(schedulesSkipHeartbeatAndProgress.skippedForTabs.includes("agents"));

  const schedulesKeepBadge = classifySseRefresh({
    events: [{ type: "task.auth_required", taskId: "t1", contextId: "c1" }],
    activeTab: "schedules",
  });
  assert.equal(schedulesKeepBadge.shouldRefreshState, true);

  const threadsMatch = classifySseRefresh({
    events: [{ type: "task.updated", taskId: "t1", contextId: "ctx_active" }],
    activeTab: "threads",
    selectedThreadId: "ctx_active",
  });
  assert.equal(threadsMatch.shouldRefreshState, true);
  assert.equal(threadsMatch.shouldRefreshThread, true);

  const threadsMismatch = classifySseRefresh({
    events: [{ type: "task.updated", taskId: "t2", contextId: "ctx_other" }],
    activeTab: "threads",
    selectedThreadId: "ctx_active",
  });
  assert.equal(threadsMismatch.shouldRefreshState, true);
  assert.equal(threadsMismatch.shouldRefreshThread, false);

  // 2) 指数退避曲线验证（1s -> 2s -> 4s -> 8s -> 16s -> 30s 上限）
  const delays = [0, 1, 2, 3, 4, 5, 6].map((attempt) => computeReconnectDelayMs(attempt, { random: () => 0.5 }));
  assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  const maxJittered = computeReconnectDelayMs(5, { random: () => 1 });
  assert.ok(maxJittered <= 30000);

  // 3) 前端组件与视图渲染检查（24h KPI / progress / telemetry / schema_validation）
  const prevState = webStore.state;
  const prevSelectedAgent = webStore.selectedAgentId;
  const prevSelectedThread = webStore.selectedThreadId;
  const prevSelectedDetail = webStore.selectedThreadDetail;
  try {
    const sampleAgent = {
      id: "ag-tel",
      name: "Telemetry Coder",
      role: "worker",
      kind: "cloud",
      summary: "擅长重构",
      enabled: true,
      online: true,
      queue_depth: 3,
      telemetry: {
        sample_count: 12,
        verified_rate: 0.92,
        success_rate: 0.92,
        exec_p50_ms: 4200,
        exec_p95_ms: 11500,
        pickup_p50_ms: 350,
        consecutive_failures: 3,
        health_status: "degraded",
        by_category: {
          coding: { sample_count: 8, verified_rate: 0.88, exec_p50_ms: 5100 },
          review: { sample_count: 4, verified_rate: 1, exec_p50_ms: 2100 },
        },
      },
    };

    const cardHtml = renderAgentCard(sampleAgent, []);
    assert.doesNotMatch(cardHtml, /通过率|p50/);
    assert.match(cardHtml, /性能降级/);
    assert.match(cardHtml, /排队 3/);

    setState({
      state: {
        agents: [sampleAgent],
        devices: [],
        tasks: [
          {
            id: "tsk_work",
            context_id: "ctx_1",
            from_node: "owner",
            to_agent_id: "ag-tel",
            title: "实时进度任务",
            state: "working",
            progress: { stage: "单测验证中", detail: "3/5 通过", pct: 60 },
            receipt_schema_validation: { status: "failed", errors: ["missing score"] },
            created_at: Date.now() - 1000,
            updated_at: Date.now(),
          },
        ],
        task_stats: {
          active_count: 7,
          running_count: 5,
          completed_24h: 412,
          failed_unresolved_24h: 3,
          failed_unresolved_total: 3,
        },
        threads: [
          {
            context_id: "ctx_1",
            title: "测试线程",
            from_node: "owner",
            agents: ["ag-tel"],
            task_count: 1,
            updated_at: Date.now(),
            states: { working: 1 },
            pending_action_count: 0,
            unresolved_failed_count: 0,
          },
        ],
        pending_actions: [],
        pending_confirms: [],
        playbooks: [],
        schedules: [],
      },
      selectedAgentId: "ag-tel",
      selectedThreadId: "ctx_1",
      selectedThreadDetail: {
        context_id: "ctx_1",
        title: "测试线程",
        from_node: "owner",
        agents: ["ag-tel"],
        updated_at: Date.now(),
        tasks: [
          {
            id: "tsk_work",
            context_id: "ctx_1",
            from_node: "owner",
            to_agent_id: "ag-tel",
            title: "实时进度任务",
            state: "working",
            progress: { stage: "单测验证中", detail: "3/5 通过", pct: 60 },
            receipt_schema_validation: { status: "failed", errors: ["missing score"] },
            messages: [],
            created_at: Date.now() - 1000,
            updated_at: Date.now(),
          },
          {
            id: "tsk_done_ok",
            context_id: "ctx_1",
            from_node: "owner",
            to_agent_id: "ag-tel",
            title: "Schema 校验通过任务",
            state: "completed",
            receipt: { summary: "ok", text: "done" },
            receipt_schema_validation: { status: "passed" },
            messages: [],
            created_at: Date.now() - 500,
            updated_at: Date.now(),
          },
        ],
      },
    });

    const drawerRoot = makeMockEl();
    renderAgentDrawer(drawerRoot, async () => {});
    assert.ok(drawerRoot.innerHTML.includes("实证遥测表现"));
    assert.match(drawerRoot.innerHTML, /92%/);
    assert.match(drawerRoot.innerHTML, /4\.2s/);
    assert.ok(drawerRoot.innerHTML.includes("⚠ 性能降级（连续失败 3 次）"));
    assert.ok(drawerRoot.innerHTML.includes("编程开发"));
    assert.ok(drawerRoot.innerHTML.includes("代码审查"));

    const homeRoot = makeMockEl();
    renderHomeView(homeRoot, async () => {});
    assert.equal(homeRoot.innerHTML.includes("kpi-strip"), false, "首页应已取消旧四格 KPI 统计卡");
    assert.equal(homeRoot.innerHTML.includes("dashboard-side"), false, "首页应已取消右栏侧边栏");
    assert.ok(homeRoot.innerHTML.includes('data-view-thread="ctx_1"'), "首页应按协作 context_id 展示并支持跳转");
    assert.ok(homeRoot.innerHTML.includes("单测验证中（60%）"));
    assert.ok(!homeRoot.innerHTML.includes("单测验证中 · 3/5 通过"), "首页不得拼接 stage · detail 原文");
    assert.ok(homeRoot.innerHTML.includes("结果格式不符合要求"));

    const threadsRoot = makeMockEl();
    renderThreadsView(threadsRoot, async () => {});
    assert.ok(threadsRoot.innerHTML.includes("结果格式不符合要求"));
    assert.ok(!threadsRoot.innerHTML.includes("✓ schema已校验"), "Depth 1 节点行不应展示正常态 schema 已校验芯片");
    assert.ok(threadsRoot.innerHTML.includes("单测验证中 · 3/5 通过 · 60%"));
    setState({ threadExpandedNodes: { ctx_1: ["tsk_done_ok"] } });
    renderThreadsView(threadsRoot, async () => {});
    assert.ok(threadsRoot.innerHTML.includes("✓ schema已校验"), "Depth 2 展开节点后应展示 schema 已校验芯片");
    setState({ threadExpandedNodes: {} });
  } finally {
    setState({
      state: prevState,
      selectedAgentId: prevSelectedAgent,
      selectedThreadId: prevSelectedThread,
      selectedThreadDetail: prevSelectedDetail,
    });
  }
});

test("7.8 对抗审查回归（无 pct 绝不伪造 0%、pending_actions 水合与剥离 _body_ref、跨页非机主权限、relay 越权零落盘、分页 updated_at 全线程口径与 errors 长度上限）", async () => {
  const dir = makeTempDir("ah-p7-8-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "tok_p7_8" },
    withDeviceDaemon: false,
  });
  try {
    const w1 = rt.store.createAgent({ id: "w1", kind: "cloud", name: "Worker 1" });
    const w2 = rt.store.createAgent({ id: "w2", kind: "cloud", name: "Worker 2" });
    const ownerHeaders = { Authorization: "Bearer tok_p7_8" };
    const w1Headers = { Authorization: `Bearer ${w1.token}` };
    const w2Headers = { Authorization: `Bearer ${w2.token}` };

    // P1-1 & P3-4: 无 pct 不伪造 pct=0；超长 schema error 在 /state 截断至 200 字
    const tPlain = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "w1",
      title: "无进度字段任务",
      inputText: "plain body",
    }).tasks[0];
    const cPlain = rt.taskService.claimTaskById(tPlain.id, { claimant: "w1" });
    rt.taskService.complete(tPlain.id, { actorId: "w1", claimToken: cPlain.claim_token, summary: "done", text: "done" });

    const tStageOnly = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "w1",
      title: "仅阶段无百分比任务",
      inputText: "stage only prompt",
    }).tasks[0];
    const cStageOnly = rt.taskService.claimTaskById(tStageOnly.id, { claimant: "w1" });
    rt.taskService.heartbeat(tStageOnly.id, {
      actorId: "w1",
      claimToken: cStageOnly.claim_token,
      progress: {
        stage: "编译校验",
        receipt_schema_validation: { status: "failed", errors: ["E".repeat(5000)] },
      },
    });

    // P2-1 & P3-1: input-required 任务进入 pending_actions，dispatch 消息水合完整 input_text 且剥离 _body_ref
    const tAsk = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "w1",
      title: "追问待处理",
      inputText: "完整派单上下文：用于验证 pending_actions 水合",
    }).tasks[0];
    const cAsk = rt.taskService.claimTaskById(tAsk.id, { claimant: "w1" });
    rt.taskService.ask(tAsk.id, { actorId: "w1", claimToken: cAsk.claim_token, prompt: "请确认环境？" });

    const stRes = await fetch(`${rt.url}/api/v1/state`, { headers: ownerHeaders });
    assert.equal(stRes.status, 200);
    const stJson = await stRes.json();

    const plainSum = stJson.tasks.find((t) => t.id === tPlain.id);
    assert.equal(plainSum.progress, undefined, "progress_json 为 {} 时不应出现 progress.pct=0");

    const stageSum = stJson.tasks.find((t) => t.id === tStageOnly.id);
    assert.equal(stageSum.progress?.stage, "编译校验");
    assert.equal("pct" in (stageSum.progress || {}), false, "未上报 pct 时不得伪造 pct=0");
    assert.equal(stageSum.receipt_schema_validation?.errors?.[0]?.length, 200, "单条 schema error 应截断至 200 字符");

    const pa = stJson.pending_actions.find((t) => t.id === tAsk.id);
    assert.ok(pa, "pending_actions 应包含 input-required 任务");
    const paDispatch = pa.messages.find((m) => m.kind === "dispatch");
    assert.equal(paDispatch?.body, "完整派单上下文：用于验证 pending_actions 水合", "pending_actions.messages 应透明水合 dispatch 正文");
    assert.equal("_body_ref" in (paDispatch?.data || {}), false, "对外返回不得泄露内部 _body_ref");

    // P3-1: getTaskDetail 剥离 dispatch/receipt 的 _body_ref（含 receipt=null 兜底场景）
    const plainDetail = rt.taskService.getTaskDetail(tPlain.id);
    assert.equal("_body_ref" in (plainDetail.messages.find((m) => m.kind === "dispatch")?.data || {}), false);
    assert.equal("_body_ref" in (plainDetail.messages.find((m) => m.kind === "receipt")?.data || {}), false);
    rt.store.db.prepare("UPDATE tasks SET receipt_json = NULL WHERE id = ?").run(tPlain.id);
    const nullRecDetail = rt.taskService.getTaskDetail(tPlain.id);
    assert.equal("_body_ref" in (nullRecDetail.messages.find((m) => m.kind === "receipt")?.data || {}), false);

    // P2-2 & P3-5: 非机主仅参与早期任务，访问最新一页仍返回 200；且首页 updated_at 等于整条线程最大 updated_at
    const ctxPag = "ctx_p7_8_pag_perm";
    const tOld = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "w1",
      contextId: ctxPag,
      title: "早期 w1 任务",
      inputText: "old w1 task",
    }).tasks[0];
    const tNew1 = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "w2",
      contextId: ctxPag,
      title: "新任务 1",
      inputText: "new 1",
    }).tasks[0];
    const tNew2 = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "w2",
      contextId: ctxPag,
      title: "新任务 2",
      inputText: "new 2",
    }).tasks[0];
    const baseTs = Date.now() - 50_000;
    const futureUpdatedAt = baseTs + 90_000;
    rt.store.db.prepare("UPDATE tasks SET created_at = ?, updated_at = ? WHERE id = ?").run(baseTs, futureUpdatedAt, tOld.id);
    rt.store.db.prepare("UPDATE tasks SET created_at = ?, updated_at = ? WHERE id = ?").run(baseTs + 1000, baseTs + 1000, tNew1.id);
    rt.store.db.prepare("UPDATE tasks SET created_at = ?, updated_at = ? WHERE id = ?").run(baseTs + 2000, baseTs + 2000, tNew2.id);

    // w1 只参与了 tOld（落在第 2 页），读取第 1 页（limit=2 仅含 tNew1/tNew2）必须返回 200 而非 403
    const p1Res = await fetch(`${rt.url}/api/v1/threads/${ctxPag}?limit=2`, { headers: w1Headers });
    assert.equal(p1Res.status, 200, "非机主参与者访问较新分页不应误报 403");
    const p1Json = await p1Res.json();
    assert.equal(p1Json.thread.updated_at, futureUpdatedAt, "分页首页 updated_at 应等于全线程最大 updated_at");

    // 无关 worker（w3）仍必须返回 403
    const w3 = rt.store.createAgent({ id: "w3", kind: "cloud", name: "Worker 3" });
    const w3Res = await fetch(`${rt.url}/api/v1/threads/${ctxPag}?limit=2`, {
      headers: { Authorization: `Bearer ${w3.token}` },
    });
    assert.equal(w3Res.status, 403, "无关 worker 访问线程仍应返回 403");

    // P2-4: 无权接力者在 relayFromTask 中不得触发预写 staged Blob
    const tBig = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: "w1",
      title: "大回执源任务",
      inputText: "src",
    }).tasks[0];
    const cBig = rt.taskService.claimTaskById(tBig.id, { claimant: "w1" });
    rt.taskService.complete(tBig.id, { actorId: "w1", claimToken: cBig.claim_token, summary: "big", text: "Z".repeat(7500) });

    let stageCalls = 0;
    const origStage = rt.fileStore.stageBlob.bind(rt.fileStore);
    rt.fileStore.stageBlob = (...args) => {
      stageCalls += 1;
      return origStage(...args);
    };
    const forbiddenRelayRes = await fetch(`${rt.url}/api/v1/tasks/${tBig.id}/relay`, {
      method: "POST",
      headers: { ...w2Headers, "Content-Type": "application/json" },
      body: JSON.stringify({ to: ["w2"], instruction: "越权接力" }),
    });
    assert.equal(forbiddenRelayRes.status, 403);
    assert.equal(stageCalls, 0, "无权限调用方发起 relay 不得触发锁外 stageBlob 磁盘写入");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
