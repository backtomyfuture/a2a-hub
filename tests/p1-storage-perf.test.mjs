import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import test from "node:test";

import { LongPollBroker } from "../src/core/broker.mjs";
import { buildHubBrief } from "../src/core/hub-health.mjs";
import { ScheduleService } from "../src/core/schedules.mjs";
import { TaskService } from "../src/core/task-service.mjs";
import { WorkflowService } from "../src/core/workflow-service.mjs";
import { CURRENT_SCHEMA_VERSION, HubStore, hashToken } from "../src/store/db.mjs";
import { FileStore } from "../src/store/files.mjs";

function makeTempDir(prefix = "ah-p1-perf-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("P1-Storage: v5 -> v6 迁移创建全部索引、清理 idx_file_links_file、回填 FTS5 并保持触发器同步", () => {
  const dir = makeTempDir();
  const dbPath = path.join(dir, "v5.db");
  try {
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta (key, value) VALUES ('schema_version', '5');
      CREATE TABLE devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL DEFAULT '', os_info TEXT NOT NULL DEFAULT '', transport TEXT NOT NULL DEFAULT 'longpoll', poll_interval_min INTEGER NOT NULL DEFAULT 5, max_concurrent INTEGER NOT NULL DEFAULT 4, summary TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', token_hash TEXT, token_prefix TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, last_seen_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE agents (id TEXT PRIMARY KEY, kind TEXT NOT NULL, device_id TEXT, worker_key TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'worker', platform TEXT NOT NULL DEFAULT 'generic', summary TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', skills_json TEXT NOT NULL DEFAULT '[]', tools_json TEXT NOT NULL DEFAULT '[]', models_json TEXT NOT NULL DEFAULT '[]', capabilities_reported INTEGER NOT NULL DEFAULT 0, model_catalog_json TEXT NOT NULL DEFAULT '[]', runtime_modes_json TEXT NOT NULL DEFAULT '[]', constraints_json TEXT NOT NULL DEFAULT '[]', default_model TEXT NOT NULL DEFAULT '', detected_model TEXT NOT NULL DEFAULT '', default_thinking TEXT NOT NULL DEFAULT '', thinking_levels_json TEXT NOT NULL DEFAULT '[]', workspaces_json TEXT NOT NULL DEFAULT '[]', approval_policy TEXT NOT NULL DEFAULT 'never', transport TEXT NOT NULL DEFAULT 'poll', poll_interval_min INTEGER NOT NULL DEFAULT 5, webhook_url TEXT NOT NULL DEFAULT '', webhook_secret TEXT NOT NULL DEFAULT '', webhook_header TEXT NOT NULL DEFAULT 'X-A2A-Signature', token_hash TEXT, token_prefix TEXT NOT NULL DEFAULT '', metadata_json TEXT NOT NULL DEFAULT '{}', enabled INTEGER NOT NULL DEFAULT 1, last_seen_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, context_id TEXT NOT NULL, parent_task_id TEXT, run_id TEXT, step_index INTEGER, from_node TEXT NOT NULL, to_agent_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', input_text TEXT NOT NULL DEFAULT '', params_json TEXT NOT NULL DEFAULT '{}', attachments_json TEXT NOT NULL DEFAULT '[]', model TEXT NOT NULL DEFAULT '', thinking_level TEXT NOT NULL DEFAULT '', workspace TEXT NOT NULL DEFAULT '', state TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 5, source TEXT NOT NULL DEFAULT 'direct', schedule_id TEXT, progress_json TEXT NOT NULL DEFAULT '{}', receipt_json TEXT, error_message TEXT, retry_count INTEGER NOT NULL DEFAULT 0, max_retries INTEGER NOT NULL DEFAULT 2, timeout_sec INTEGER NOT NULL DEFAULT 600, claimed_by TEXT, claimed_at INTEGER, lease_until INTEGER, claim_token TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER, resolved_at INTEGER, changed_seq INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, context_id TEXT NOT NULL, from_node TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', data_json TEXT NOT NULL DEFAULT '{}', attachments_json TEXT NOT NULL DEFAULT '[]', signature TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE files (id TEXT PRIMARY KEY, name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, owner_node TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE file_links (file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, context_id TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (file_id, task_id));
      CREATE INDEX idx_file_links_file ON file_links(file_id);
      INSERT INTO agents (id, kind, name, created_at, updated_at) VALUES ('ag-v5', 'cloud', 'V5 Agent', 1000, 1000);
      INSERT INTO tasks (id, context_id, from_node, to_agent_id, title, input_text, receipt_json, state, created_at, updated_at, changed_seq)
        VALUES ('tsk_v5', 'ctx_v5', 'owner', 'ag-v5', 'Legacy Title Token', 'legacy body alpha_v5', '{"summary":"legacy receipt summary_v5","text":""}', 'completed', 1000, 1000, 1);
      INSERT INTO messages (task_id, context_id, from_node, kind, body, created_at)
        VALUES ('tsk_v5', 'ctx_v5', 'ag-v5', 'receipt', 'legacy message msg_token_v5', 1001);
    `);
    raw.close();

    const store = new HubStore(dbPath);
    assert.equal(CURRENT_SCHEMA_VERSION, 8);
    assert.equal(store.getMeta("schema_version"), "8");

    const indexes = new Set(
      store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => String(r.name))
    );
    for (const expectedIdx of [
      "idx_tasks_updated",
      "idx_tasks_ctx_updated",
      "idx_tasks_parent",
      "idx_tasks_schedule_recent",
      "idx_tasks_state_updated",
      "idx_tasks_coord_source",
      "idx_workflow_runs_updated",
      "idx_idempotency_created",
      "idx_files_sha_name",
      "idx_schedules_last_task",
    ]) {
      assert.equal(indexes.has(expectedIdx), true, `缺少 v6 索引: ${expectedIdx}`);
    }
    assert.equal(indexes.has("idx_file_links_file"), false, "应删除冗余前缀索引 idx_file_links_file");

    // 历史行应已回填到 FTS5（含仅传 summary 且 text 为空的 receipt_json）
    assert.equal(
      store.db.prepare("SELECT task_id FROM tasks_fts WHERE tasks_fts MATCH ?").get('"summary_v5"*')?.task_id,
      "tsk_v5"
    );
    assert.equal(
      store.db.prepare("SELECT context_id FROM messages_fts WHERE messages_fts MATCH ?").get('"msg_token_v5"*')?.context_id,
      "ctx_v5"
    );

    // 直接 SQL INSERT / UPDATE / DELETE 触发器同步验证
    store.db.prepare(`
      INSERT INTO tasks (id, context_id, from_node, to_agent_id, title, input_text, state, created_at, updated_at, changed_seq)
      VALUES ('tsk_trig', 'ctx_trig', 'owner', 'ag-v5', 'Trigger Initial', 'initial_kw', 'submitted', 2000, 2000, 2)
    `).run();
    assert.equal(
      store.db.prepare("SELECT task_id FROM tasks_fts WHERE tasks_fts MATCH ?").get('"initial_kw"*')?.task_id,
      "tsk_trig"
    );
    store.db.prepare("UPDATE tasks SET receipt_json = ? WHERE id = ?").run(
      JSON.stringify({ summary: "updated_receipt_kw", text: "body_after_update" }),
      "tsk_trig"
    );
    assert.equal(
      store.db.prepare("SELECT task_id FROM tasks_fts WHERE tasks_fts MATCH ?").get('"updated_receipt_kw"*')?.task_id,
      "tsk_trig"
    );
    store.db.prepare("DELETE FROM tasks WHERE id = ?").run("tsk_trig");
    assert.equal(
      store.db.prepare("SELECT task_id FROM tasks_fts WHERE tasks_fts MATCH ?").get('"updated_receipt_kw"*'),
      undefined
    );

    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-Storage: getThread 100 任务线程单次批量拉取消息且不重复查询最新 workflow_run", () => {
  const dir = makeTempDir();
  try {
    const store = new HubStore(path.join(dir, "hub.db"));
    const tasks = new TaskService(store);
    store.createAgent({ id: "w1", kind: "cloud", name: "Worker 1" });

    const first = tasks.dispatchTasks({
      fromNode: "owner",
      to: "w1",
      title: "100 任务批量线程",
      inputText: "task 0",
    });
    const ctxId = first.context_id;
    for (let i = 1; i < 100; i++) {
      tasks.dispatchTasks({
        fromNode: "owner",
        to: "w1",
        contextId: ctxId,
        title: `Task ${i}`,
        inputText: `body ${i}`,
      });
    }
    store.createWorkflowRun({
      id: "wf_1",
      context_id: ctxId,
      title: "Workflow 1",
      status: "completed",
    });

    let listMessagesCalls = 0;
    let listByTaskIdsCalls = 0;
    let listByCtxCalls = 0;
    let getLatestWfCalls = 0;
    const origListMsg = store.listMessages.bind(store);
    const origListByTaskIds = store.listMessagesByTaskIds.bind(store);
    const origListByCtx = store.listMessagesByContext.bind(store);
    const origGetLatestWf = store.getLatestWorkflowRunByContext.bind(store);
    store.listMessages = (...args) => {
      listMessagesCalls += 1;
      return origListMsg(...args);
    };
    store.listMessagesByTaskIds = (...args) => {
      listByTaskIdsCalls += 1;
      return origListByTaskIds(...args);
    };
    store.listMessagesByContext = (...args) => {
      listByCtxCalls += 1;
      return origListByCtx(...args);
    };
    store.getLatestWorkflowRunByContext = (...args) => {
      getLatestWfCalls += 1;
      return origGetLatestWf(...args);
    };

    const thread = tasks.getThread(ctxId);
    assert.equal(thread.tasks.length, 100);
    assert.equal(listMessagesCalls, 0, "getThread 不得逐任务 N+1 调用 listMessages");
    assert.equal(listByCtxCalls, 0, "getThread 不再无上限全量查询 listMessagesByContext");
    assert.equal(listByTaskIdsCalls, 1, "getThread 应仅执行 1 次 listMessagesByTaskIds 批量查询");
    assert.equal(getLatestWfCalls, 0, "getThread 应直接从 workflowRuns 派生 workflow_run");
    assert.equal(thread.workflow_run?.id, "wf_1");
    for (const t of thread.tasks) {
      assert.equal(t.messages.length, 1);
      assert.equal(t.messages[0].task_id, t.id);
    }
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-Storage: searchThreads 在 1200 任务下兼具 FTS5 毫秒级检索与 CJK/词中子串兜底精度", () => {
  const dir = makeTempDir();
  try {
    const store = new HubStore(path.join(dir, "hub.db"));
    const tasks = new TaskService(store);
    store.createAgent({ id: "w1", kind: "cloud", name: "Worker 1" });
    store.createAgent({ id: "w2", kind: "cloud", name: "Worker 2" });

    store.transaction(() => {
      const insertTask = store.stmt(`
        INSERT INTO tasks (
          id, context_id, from_node, to_agent_id, title, input_text, state, priority, source, created_at, updated_at, changed_seq
        ) VALUES (?, ?, 'owner', 'w1', ?, ?, 'completed', 5, 'direct', ?, ?, ?)
      `);
      const now = Date.now();
      for (let i = 0; i < 1200; i++) {
        const isNeedle = i === 777;
        const isCjk = i === 888;
        const title = isNeedle
          ? "Latency Spike FTS_NEEDLE_777"
          : isCjk
            ? "网关服务：实现登录限流策略"
            : `常规压测任务 #${i}`;
        const input = isNeedle
          ? "investigate fts needle token"
          : isCjk
            ? "需要在网关增加令牌桶"
            : `bulk payload row ${i} normal traffic`;
        insertTask.run(`tsk_b_${i}`, `ctx_b_${i}`, title, input, now + i, now + i, i + 1);
      }
      store.setMeta("seq", "1200");
    });

    const t0 = performance.now();
    const ftsRes = tasks.searchThreads({ query: "FTS_NEEDLE_777" });
    const ftsMs = performance.now() - t0;
    assert.equal(ftsRes.length, 1);
    assert.equal(ftsRes[0].context_id, "ctx_b_777");
    assert.ok(ftsMs < 25, `1200 任务 FTS5 检索应极快，实测 ${ftsMs.toFixed(2)}ms`);

    const cjkRes = tasks.searchThreads({ query: "登录" });
    assert.equal(cjkRes.length, 1);
    assert.equal(cjkRes[0].context_id, "ctx_b_888");

    // 权限隔离
    const hiddenToW2 = tasks.searchThreads({ query: "FTS_NEEDLE_777", visibleTo: "w2" });
    assert.equal(hiddenToW2.length, 0);

    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-Storage: PresenceCoalescer 缓冲写入即时可见且在 flushPresence/close 时单事务落盘 + Token 前缀路由", () => {
  const dir = makeTempDir();
  const dbPath = path.join(dir, "presence.db");
  try {
    const store = new HubStore(dbPath);
    const devRes = store.upsertDevice({ id: "dev-1", name: "Dev 1" });
    const agRes = store.createAgent({ id: "ag-1", kind: "cloud", name: "Ag 1" });
    const ctlRes = store.createController({ id: "ctl-1", name: "Ctl 1" });
    const client = store.createOAuthClient({ clientName: "Test Client", redirectUris: ["https://example.com/cb"] });
    const grant = store.createOAuthGrant({
      clientId: client.client_id,
      actorKind: "controller",
      actorId: ctlRes.controller.id,
      accessTokenHash: hashToken("ah_oa_test_ctl"),
      accessTokenExpiresAt: Date.now() + 3600_000,
      refreshTokenHash: hashToken("ah_or_test_ctl"),
      refreshTokenExpiresAt: Date.now() + 86400_000,
    });

    // OAuth 认证不查第二次 controller 且缓存有效；令牌前缀路由直接命中目标表
    const authAg = store.authenticateToken(agRes.token);
    assert.equal(authAg?.actorType, "agent");
    assert.equal(authAg?.agent?.id, "ag-1");
    const authDev = store.authenticateToken(devRes.token);
    assert.equal(authDev?.actorType, "device");
    assert.equal(authDev?.device?.id, "dev-1");
    const authOa = store.authenticateToken("ah_oa_test_ctl");
    assert.equal(authOa?.actorType, "controller");
    assert.equal(authOa?.controller?.id, "ctl-1");

    const tSeen = Date.now() + 50_000;
    store.touchDeviceSeen("dev-1", tSeen, 10_000);
    store.touchAgentSeen("ag-1", tSeen, 10_000);
    store.touchAgentSeen("ctl-1", tSeen, 0);

    // 读接口立即看到缓冲值，但尚未写盘
    assert.equal(store.getDevice("dev-1").last_seen_at, tSeen);
    assert.equal(store.getAgent("ag-1").last_seen_at, tSeen);
    assert.equal(store.getAgent("ctl-1").last_seen_at, null, "控制端不可记录 last_seen_at");
    assert.equal(store.db.prepare("SELECT last_seen_at FROM devices WHERE id = ?").get("dev-1").last_seen_at, null);

    // flushPresence 一次性落盘
    const flushed = store.flushPresence();
    assert.ok(flushed >= 2);
    assert.equal(store.db.prepare("SELECT last_seen_at FROM devices WHERE id = ?").get("dev-1").last_seen_at, tSeen);
    assert.equal(store.db.prepare("SELECT last_seen_at FROM agents WHERE id = ?").get("ag-1").last_seen_at, tSeen);

    // 再缓冲一次新时间戳，验证 close() 自动落盘
    const tClose = tSeen + 20_000;
    store.touchDeviceSeen("dev-1", tClose, 10_000);
    store.touchOAuthGrantUsed(grant.id, tClose, 10_000);
    store.close();

    const verifyStore = new HubStore(dbPath);
    assert.equal(verifyStore.getDevice("dev-1").last_seen_at, tClose);
    assert.equal(verifyStore.getOAuthGrant(grant.id).last_used_at, tClose);
    verifyStore.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-Storage: FileStore putFromStream + createReadStream + getBlobPath 往返校验与超限回滚", async () => {
  const dir = makeTempDir();
  try {
    const store = new HubStore(path.join(dir, "hub.db"));
    const fileStore = new FileStore(store, dir, { maxFileBytes: 1024 * 1024 });
    store.createAgent({ id: "w1", kind: "cloud", name: "W1" });
    const tasks = new TaskService(store);
    const t = tasks.dispatchTasks({ fromNode: "owner", to: "w1", title: "附件", inputText: "hi" }).tasks[0];

    const payload = Buffer.from("stream-hello-world-".repeat(200), "utf8");
    const expectedSha = crypto.createHash("sha256").update(payload).digest("hex");
    const stream = Readable.from([payload.subarray(0, 500), payload.subarray(500)]);

    const meta = await fileStore.putFromStream(stream, {
      name: "report.txt",
      mime: "text/plain",
      ownerNode: "owner",
      taskId: t.id,
      maxBytes: 10_000,
    });
    assert.equal(meta.size, payload.byteLength);
    assert.equal(meta.sha256, expectedSha);

    const blobPath = fileStore.getBlobPath(meta.id);
    assert.ok(blobPath && fs.existsSync(blobPath));

    const rs = fileStore.createReadStream(meta.id);
    assert.ok(rs && rs.meta.id === meta.id);
    const chunks = [];
    for await (const c of rs.stream) chunks.push(c);
    assert.equal(Buffer.concat(chunks).equals(payload), true);

    // 超限拒绝且不残留临时文件或 DB 记录
    const tooBig = Readable.from([Buffer.alloc(600), Buffer.alloc(600)]);
    await assert.rejects(
      () => fileStore.putFromStream(tooBig, { name: "big.bin", maxBytes: 1000 }),
      (err) => err.statusCode === 413
    );
    assert.equal(store.db.prepare("SELECT COUNT(*) AS cnt FROM files").get().cnt, 1);

    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-Storage: ScheduleService tick 空闲零全表加载 + tickAsync 并发 4 路无队头阻塞 + buildHubBrief 索引扫描", async () => {
  const dir = makeTempDir();
  try {
    const store = new HubStore(path.join(dir, "hub.db"));
    const broker = new LongPollBroker(store);
    const taskService = new TaskService(store);
    const workflowService = new WorkflowService(store, taskService);
    const schedules = new ScheduleService(store, taskService, { workflowService });

    store.createAgent({ id: "w1", kind: "cloud", name: "W1" });
    const baseNow = Date.now();
    // 注册 1 条未到期的 Hub 定时，验证 tick() 空闲时完全不调用 listSchedules / listAgents / listDevices
    schedules.upsertHubSchedule(
      "future-job",
      {
        name: "未来任务",
        every: "1h",
        task_template: { to: ["w1"], input_text: "noop" },
      },
      { now: baseNow }
    );

    let listSchCalls = 0;
    let listAgCalls = 0;
    let listDevCalls = 0;
    const origListSch = store.listSchedules.bind(store);
    const origListAg = store.listAgents.bind(store);
    const origListDev = store.listDevices.bind(store);
    store.listSchedules = (...args) => {
      listSchCalls += 1;
      return origListSch(...args);
    };
    store.listAgents = (...args) => {
      listAgCalls += 1;
      return origListAg(...args);
    };
    store.listDevices = (...args) => {
      listDevCalls += 1;
      return origListDev(...args);
    };

    const idleTick = schedules.tick(baseNow + 1000);
    assert.equal(idleTick.dispatched.length, 0);
    assert.equal(listSchCalls, 0);
    assert.equal(listAgCalls, 0);
    assert.equal(listDevCalls, 0);

    // _findHubSchedule 不触发全表 listSchedules
    assert.equal(schedules._findHubSchedule("future-job")?.id, "future-job");
    assert.equal(listSchCalls, 0);

    store.listSchedules = origListSch;
    store.listAgents = origListAg;
    store.listDevices = origListDev;

    // 4 个到期的 check 定时并发执行：每个耗时 80ms，总耗时应显著低于串行 320ms
    for (let i = 0; i < 4; i++) {
      schedules.upsertHubSchedule(
        `chk-${i}`,
        {
          name: `Check ${i}`,
          every: "1h",
          task_template: {
            check: { type: "http", url: `https://example.test/${i}`, pick: "$.items", dedup_key: "$.id" },
            steps: [{ name: "执行", agents: ["w1"] }],
          },
        },
        { now: baseNow }
      );
    }

    const tStart = performance.now();
    const resAsync = await schedules.tickAsync(baseNow + 65 * 60_000, {
      fetchFn: async () => {
        await new Promise((r) => setTimeout(r, 80));
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
      lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
    });
    const elapsed = performance.now() - tStart;
    assert.equal(resAsync.noop.length, 4);
    assert.ok(elapsed < 220, `4 路并发 HTTP 检查应并行完成，实测 ${elapsed.toFixed(1)}ms`);

    // buildHubBrief 使用 idx_tasks_state_completed，且修改 5 天前已完成任务的 updated_at 绝不污染 24h 完成计数
    const plan = store.db.prepare(
      "EXPLAIN QUERY PLAN SELECT COUNT(*) AS cnt FROM tasks WHERE state = 'completed' AND completed_at >= ?"
    ).all(baseNow - 86_400_000);
    assert.ok(
      plan.some((p) => String(p.detail || "").includes("idx_tasks_state_completed")),
      `buildHubBrief 24h 完成数查询应命中 idx_tasks_state_completed: ${JSON.stringify(plan)}`
    );
    const oldDone = taskService.dispatchTasks({ fromNode: "owner", to: "w1", title: "old-done", inputText: "old" }).tasks[0];
    taskService.claimTaskById(oldDone.id, { claimant: "w1" });
    taskService.complete(oldDone.id, { actorId: "w1", summary: "ok", text: "done" });
    const fiveDaysAgo = baseNow - 5 * 86_400_000;
    store.db.prepare("UPDATE tasks SET completed_at = ?, updated_at = ? WHERE id = ?").run(fiveDaysAgo, baseNow, oldDone.id);
    const brief = buildHubBrief({ store, broker, schedules, now: baseNow });
    assert.equal(brief.ok, true);
    assert.equal(brief.counts.completed_24h, 0, "5 天前完成的任务即使 updated_at 被刷新也不得计入 24h 完成数");

    // 校验 tasks_fts 行主键对齐 tasks.rowid（O(log N) 更新触发器，不扫全表）
    const taskRow = store.db.prepare("SELECT rowid, id FROM tasks WHERE id = ?").get(oldDone.id);
    const ftsRow = store.db.prepare("SELECT rowid, task_id FROM tasks_fts WHERE rowid = ?").get(taskRow.rowid);
    assert.equal(ftsRow?.task_id, oldDone.id, "tasks_fts.rowid 必须与 tasks.rowid 严格对齐");

    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
