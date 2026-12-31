import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { ApprovalLinkService } from "../../src/core/approval-links.mjs";
import { deriveHookToken, verifyHookToken } from "../../src/core/event-hooks.mjs";
import { McpEventService } from "../../src/core/mcp-events.mjs";
import { ExternalNotifier } from "../../src/core/notifier.mjs";
import { OAuthService } from "../../src/core/oauth.mjs";
import { RunRuntime } from "../../src/core/run-runtime.mjs";
import { ScheduleService } from "../../src/core/schedules.mjs";
import { loadOrCreateServerSecret } from "../../src/core/server-secret.mjs";
import { TaskService } from "../../src/core/task-service.mjs";
import { WorkflowService } from "../../src/core/workflow-service.mjs";
import { HubStore, hashToken } from "../../src/store/db.mjs";
import { FileStore } from "../../src/store/files.mjs";

import {
  createDisasterBackup,
  generateMasterKeyHex,
  restoreDisasterBackup,
  restoreSingleTenantFromBackup,
  verifyDisasterBackup,
} from "../backup.mjs";
import { appendTombstoneRecord, ensureDataTables, resolveTombstoneLedgerPath } from "../data-store.mjs";
import {
  handleData,
  purgeExpiredExports,
  restoreExportArchiveToDir,
  verifyExportArchive,
  waitForPendingDataJobs,
} from "../export.mjs";

function makeTempDir(prefix = "ah-pr10-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createPlatformDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS tenants (
      id            TEXT PRIMARY KEY,
      slug          TEXT NOT NULL UNIQUE,
      owner_user_id TEXT UNIQUE,
      state         TEXT NOT NULL DEFAULT 'active',
      session_epoch INTEGER NOT NULL DEFAULT 1,
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tenant_wake_index (
      tenant_id      TEXT PRIMARY KEY,
      generation     INTEGER NOT NULL DEFAULT 1,
      dirty          INTEGER NOT NULL DEFAULT 0,
      wake_at        INTEGER,
      reason         TEXT,
      maintenance_at INTEGER,
      updated_at     INTEGER NOT NULL
    );
  `);
  ensureDataTables(db);
  return db;
}

function seedRichTenantFixture(configDir, { nowMs = Date.now(), extraBlobBytes = 0 } = {}) {
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const serverSecret = loadOrCreateServerSecret(configDir);

  // 写入绝不应随迁出包带出的本机/托管配置文件（均为虚构测试哨兵值）
  const fakeOwnerToken = "ah_ow_SENTINEL_OWNER_SECRET_999111";
  const fakeBarkSecret = "BARK_SENTINEL_DEVICE_KEY_888222";
  fs.writeFileSync(
    path.join(configDir, "app.env"),
    `AH_OWNER_TOKEN=${fakeOwnerToken}\nAH_BARK_URL=https://api.day.app/${fakeBarkSecret}\nAH_NOTIFY_ON=off\n`,
    { mode: 0o600 }
  );
  fs.writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({ mode: "hub", token: fakeOwnerToken, publicUrl: "https://alice.example.test" }, null, 2),
    { mode: 0o600 }
  );

  const store = new HubStore(path.join(configDir, "hub.db"));
  const fileStore = new FileStore(store, configDir);
  const runRuntime = new RunRuntime({ store, logger: { warn() {}, error() {} } });
  const taskService = new TaskService(store, { fileStore });
  const workflowService = new WorkflowService(store, taskService, { runRuntime, fileStore });
  const approvalLinks = new ApprovalLinkService({
    store,
    serverSecret,
    hubUrlResolver: () => "https://alice.example.test",
    envResolver: () => ({ AH_APPROVAL_LINKS: "1" }),
  });

  // 1. 设备与带 Token / Webhook / iMessage 门铃的助手
  const devRes = store.upsertDevice({
    id: "mac-studio",
    name: "Mac Studio",
    platform: "darwin",
    issueToken: true,
  });
  const deviceToken = devRes.token;

  const webhookSecret = "whsec_AGENT_WEBHOOK_SECRET_SENTINEL_777333";
  const agRes = store.createAgent({
    id: "writer-bot",
    kind: "cloud",
    name: "Writer Bot",
    role: "worker",
    platform: "generic",
    transport: "webhook",
    webhook_url: "https://hooks.example.test/wake?token=URL_TOKEN_SENTINEL_111",
    webhook_secret: webhookSecret,
    metadata: {
      template_id: "claude",
      wake: { type: "imessage", target: "+8613800138000", enabled: true },
      api_key: "sk-META_SECRET_SENTINEL_222",
    },
  });
  const agentToken = agRes.token;

  const leaderRes = store.createAgent({
    id: "muse-leader",
    kind: "cloud",
    name: "Muse Leader",
    role: "leader",
    platform: "generic",
  });

  // 2. OAuth 客户端与授权（真实可鉴权 Access / Refresh Token）
  const client = store.createOAuthClient({
    clientName: "Claude Desktop",
    redirectUris: ["https://claude.ai/api/mcp/auth_callback"],
  });
  const oauthAccessToken = `ah_oa_${crypto.randomBytes(24).toString("base64url")}`;
  const oauthRefreshToken = `ah_or_${crypto.randomBytes(24).toString("base64url")}`;
  store.createOAuthGrant({
    clientId: client.client_id,
    clientName: client.client_name,
    actorId: "muse-leader",
    scope: "mcp",
    accessTokenHash: hashToken(oauthAccessToken),
    accessTokenExpiresAt: nowMs + 3600_000,
    refreshTokenHash: hashToken(oauthRefreshToken),
    refreshTokenExpiresAt: nowMs + 30 * 86400_000,
    now: nowMs,
  });
  assert.ok(store.authenticateOAuthAccessToken(oauthAccessToken, nowMs)?.ok);

  const insertRawTask = ({
    id,
    contextId,
    runId = null,
    stepIndex = null,
    toAgentId = "writer-bot",
    title,
    inputText,
    state,
    source = "direct",
    params = {},
    receipt = null,
    leaseUntil = null,
  }) => {
    store.db
      .prepare(`
        INSERT INTO tasks (
          id, context_id, run_id, step_index, from_node, to_agent_id,
          title, input_text, params_json, attachments_json,
          state, source, receipt_json, lease_until,
          created_at, updated_at, completed_at, changed_seq
        ) VALUES (?, ?, ?, ?, 'owner', ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        contextId,
        runId,
        stepIndex,
        toAgentId,
        title,
        inputText,
        JSON.stringify(params),
        state,
        source,
        receipt ? JSON.stringify(receipt) : null,
        leaseUntil,
        nowMs,
        nowMs,
        state === "completed" ? nowMs : null,
        store.nextSeq()
      );
    return store.getTask(id);
  };

  // 3. 历史已完成任务 + 消息 + 有效附件 + 已过期无保护附件 + 活跃流程受保护的过期附件
  const completedTask = insertRawTask({
    id: "tsk_hist_001",
    contextId: "ctx-history-001",
    title: "季度周报整理",
    inputText: "请汇总第三季度关键进展并附报告",
    state: "completed",
    receipt: { text: "季度周报整理已完成，核心指标增长 28%", summary: "增长 28%" },
  });
  store.appendMessage({
    task_id: completedTask.id,
    context_id: completedTask.context_id,
    from_node: "writer-bot",
    kind: "text",
    body: "已生成最终季度汇报文档",
    created_at: nowMs,
  });

  const validBlobContent = Buffer.concat([
    Buffer.from("REPORT-CONTENT-ALPHA-2026\n", "utf8"),
    extraBlobBytes > 0 ? crypto.randomBytes(extraBlobBytes) : Buffer.alloc(0),
  ]);
  const validFile = fileStore.put({
    buffer: validBlobContent,
    name: "q3-report.txt",
    mime: "text/plain",
    ownerNode: "writer-bot",
    taskId: completedTask.id,
    contextId: completedTask.context_id,
    ttlMs: 7 * 24 * 3600 * 1000,
  });

  const expiredFile = fileStore.put({
    buffer: Buffer.from("EXPIRED-TEMP-BLOB-DO-NOT-EXPORT", "utf8"),
    name: "expired-temp.txt",
    mime: "text/plain",
    ownerNode: "writer-bot",
    taskId: completedTask.id,
    contextId: completedTask.context_id,
    ttlMs: 1000,
  });
  store.db.prepare("UPDATE files SET expires_at = ? WHERE id = ?").run(nowMs - 60_000, expiredFile.id);

  // 活跃多步协作流 + 受保护的已过期附件
  const wfRun = store.createWorkflowRun({
    id: "wf-active-001",
    context_id: "ctx-wf-001",
    from_node: "owner",
    title: "自动化多步分析",
    goal_text: "等待步骤完成",
    status: "running",
    current_step_index: 0,
    steps: [{ to: "writer-bot", instruction: "分析数据", params: { api_key: "sk-STEP_SECRET_SENTINEL_333" } }],
    step_states: [{ index: 0, status: "running", task_ids: [] }],
  });
  const wfTask = insertRawTask({
    id: "tsk_wf_001",
    contextId: "ctx-wf-001",
    runId: wfRun.id,
    stepIndex: 0,
    title: "运行中步骤",
    inputText: "处理中",
    state: "working",
    leaseUntil: nowMs - 10_000, // 已超租约，若未清理 reclaimStale 会重排或标失败
  });
  store.db
    .prepare("UPDATE workflow_runs SET step_states_json = ? WHERE id = ?")
    .run(JSON.stringify([{ index: 0, status: "running", task_ids: [wfTask.id] }]), wfRun.id);

  const protectedBlobContent = Buffer.from("WORKFLOW-PROTECTED-BLOB-MUST-KEEP", "utf8");
  const protectedFile = fileStore.put({
    buffer: protectedBlobContent,
    name: "handoff-protected.md",
    mime: "text/markdown",
    ownerNode: "owner",
    taskId: wfTask.id,
    contextId: wfTask.context_id,
    ttlMs: 1000,
  });
  store.db.prepare("UPDATE files SET expires_at = ? WHERE id = ?").run(nowMs - 60_000, protectedFile.id);

  // 4. auth-required 任务 + 一次性审批链接与已消费 nonce
  const authTask = insertRawTask({
    id: "tsk_auth_001",
    contextId: "ctx-auth-001",
    title: "高危操作待审批",
    inputText: "执行部署",
    state: "auth-required",
  });
  store.appendMessage({
    task_id: authTask.id,
    context_id: authTask.context_id,
    from_node: "writer-bot",
    kind: "auth_request",
    body: "需要机主批准",
    data: { request_id: "req-auth-1" },
    created_at: nowMs,
  });
  const issuedApprovalLink = approvalLinks.issue({
    taskId: authTask.id,
    requestId: "req-auth-1",
    now: nowMs,
    ttlMin: 60,
  });
  store.db
    .prepare("INSERT INTO idempotency (scope, token_key, result_json, created_at) VALUES (?, ?, ?, ?)")
    .run("approval_link", "used-nonce-1", JSON.stringify({ used_at: nowMs }), nowMs);

  // 5. 活跃负责人协作链 + 未消费 finding
  const coordTask = insertRawTask({
    id: "tsk_coord_001",
    contextId: "ctx-coord-001",
    toAgentId: "muse-leader",
    title: "负责人长链",
    inputText: "持续跟进",
    source: "coordinator",
    state: "working",
    params: {
      coordinator: {
        enabled: true,
        _origin: "hub:coordinator:v1",
        status: "waiting_subtasks",
        stopped: false,
        deadline_at: nowMs + 3600_000,
      },
    },
  });
  store.db
    .prepare(`
      INSERT INTO task_activities (task_id, root_task_id, context_id, actor_id, claim_token, kind, body, created_at)
      VALUES (?, ?, ?, ?, '', 'finding', '发现待唤醒线索', ?)
    `)
    .run(wfTask.id, coordTask.id, coordTask.context_id, "writer-bot", new Date(nowMs - 30_000).toISOString());

  // 6. 已到期定时任务（含 HTTP 前置检查秘密参数 + 硬编码头 + 事件触发器盐值）
  const httpCheckSecret = "ghp_HTTP_CHECK_SECRET_SENTINEL_444";
  const hardcodedHeaderSecret = "sk-HARDCODED_HEADER_SENTINEL_555";
  const querySecret = "RAW_QUERY_SECRET_SENTINEL_666";
  const eventTokenSalt = "SALT_SENTINEL_888999";

  store.upsertSchedule({
    id: "sch-due-http",
    agent_id: "__hub__",
    name: "每日 GitHub 检查",
    driver: "hub",
    cron_expr: "*/5 * * * *",
    timezone: "Asia/Shanghai",
    enabled: true,
    triggerable: true,
    next_run_at: nowMs - 60_000, // 已过期到点，若未停用 schedules.tick() 会立即派单
    task_template: {
      to: "writer-bot",
      title: "检查新 Issue",
      input_text: "整理新增 Issue",
      params: {
        repo: "backtomyfuture/a2a-hub",
        gh_token: httpCheckSecret,
        _seen_ids: ["issue-1"],
      },
      check: {
        type: "http",
        method: "GET",
        url: `https://api.github.com/repos/{params.repo}/issues?api_key=${querySecret}`,
        headers: {
          Authorization: "Bearer {secret:params.gh_token}",
          "X-Api-Key": hardcodedHeaderSecret,
          Accept: "application/vnd.github+json",
        },
        pick: "$",
      },
    },
  });

  store.upsertSchedule({
    id: "sch-event-hook",
    agent_id: "__hub__",
    name: "事件推送任务",
    driver: "hub",
    cron_expr: "",
    timezone: "Asia/Shanghai",
    enabled: true,
    triggerable: true,
    task_template: {
      to: "writer-bot",
      title: "事件触发",
      input_text: "响应外部推送",
      trigger: {
        type: "event",
        debounce_sec: 10,
        debounce_mode: "fixed",
        dedup_window_sec: 60,
        max_wait_sec: 300,
        allowed_actions: ["fire", "cancel"],
        key_version: 2,
        token_salt: eventTokenSalt,
      },
    },
  });
  const oldEventHookToken = deriveHookToken(serverSecret, "sch-event-hook", 2, eventTokenSalt);
  assert.ok(verifyHookToken(oldEventHookToken, serverSecret, "sch-event-hook", 2, eventTokenSalt));

  // 7. meta 中的 MCP Events 加密订阅、pending_advance 与 pending_hook 恢复队列
  const mcpSubSecretSentinel = "whsec_MCP_SUB_SECRET_SENTINEL_000111";
  store.setMeta(
    "mcp_sub:sub_test_001",
    JSON.stringify({
      id: "sub_test_001",
      actor_id: "muse-leader",
      event_name: "inbox.task_ready",
      enc_secret_debug_marker: mcpSubSecretSentinel,
    })
  );
  store.setMeta(
    "pending_advance:workflow:wf-active-001",
    JSON.stringify({ kind: "workflow", key: wfRun.id, events: [{ taskId: wfTask.id }], attempts: 0 })
  );
  store.setMeta(
    "pending_hook:sch-event-hook:default",
    JSON.stringify({ schedule_id: "sch-event-hook", key: "default", fire_at: nowMs - 5000, payload: { a: 1 } })
  );
  store.setMeta("hook_dedup:sch-event-hook:default", JSON.stringify({ expires_at: nowMs + 60_000 }));

  return {
    store,
    fileStore,
    serverSecret,
    secrets: {
      fakeOwnerToken,
      fakeBarkSecret,
      deviceToken,
      agentToken,
      leaderToken: leaderRes.token,
      webhookSecret,
      oauthAccessToken,
      oauthRefreshToken,
      issuedApprovalLinkToken: issuedApprovalLink.token,
      httpCheckSecret,
      hardcodedHeaderSecret,
      querySecret,
      eventTokenSalt,
      oldEventHookToken,
      mcpSubSecretSentinel,
      imessageTarget: "+8613800138000",
      metaApiKey: "sk-META_SECRET_SENTINEL_222",
      stepApiKey: "sk-STEP_SECRET_SENTINEL_333",
      webhookUrlToken: "URL_TOKEN_SENTINEL_111",
    },
    records: {
      completedTaskId: completedTask.id,
      validFileId: validFile.id,
      validBlobContent,
      expiredFileId: expiredFile.id,
      protectedFileId: protectedFile.id,
      protectedBlobContent,
      wfRunId: wfRun.id,
      wfTaskId: wfTask.id,
      authTaskId: authTask.id,
      coordTaskId: coordTask.id,
    },
  };
}

function createMockPool({ tenantDirs, hotStores = new Map() } = {}) {
  const activeRefs = new Map();
  const acquireCounts = new Map();
  const suspendedIds = [];
  const openedStores = new Map(); // cold-opened stores

  return {
    activeRefs,
    acquireCounts,
    suspendedIds,
    isLoaded(tenantId) {
      return hotStores.has(tenantId) || openedStores.has(tenantId);
    },
    async acquire(tenant) {
      const tid = String(tenant.id);
      acquireCounts.set(tid, (acquireCounts.get(tid) || 0) + 1);
      activeRefs.set(tid, (activeRefs.get(tid) || 0) + 1);
      let store = hotStores.get(tid) || openedStores.get(tid);
      let coldOpened = false;
      if (!store) {
        const dir = tenantDirs.get(tid);
        store = new HubStore(path.join(dir, "hub.db"));
        openedStores.set(tid, store);
        coldOpened = true;
      }
      let released = false;
      return {
        runtime: { store },
        async release() {
          if (released) return;
          released = true;
          const next = Math.max(0, (activeRefs.get(tid) || 1) - 1);
          activeRefs.set(tid, next);
          if (coldOpened && next === 0) {
            try {
              store.close();
            } catch {}
            openedStores.delete(tid);
          }
        },
      };
    },
    async suspend(tenantId) {
      const tid = String(tenantId);
      suspendedIds.push(tid);
      const hot = hotStores.get(tid);
      if (hot) {
        try {
          hot.close();
        } catch {}
        hotStores.delete(tid);
      }
      const opened = openedStores.get(tid);
      if (opened) {
        try {
          opened.close();
        } catch {}
        openedStores.delete(tid);
      }
      activeRefs.set(tid, 0);
    },
  };
}

function startPortalTestServer(handlerFn) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      try {
        const handled = await handlerFn(req, res);
        if (handled === false && !res.writableEnded) {
          res.statusCode = 404;
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.end(JSON.stringify({ ok: false, code: "not_handled_by_data" }));
        }
      } catch (err) {
        if (!res.writableEnded) {
          res.statusCode = 500;
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
        }
      }
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

async function httpRequest(baseUrl, method, reqPath, { body = null, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers: {
      ...(body !== null ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  const buf = Buffer.from(await res.arrayBuffer());
  let json = null;
  if (String(res.headers.get("content-type") || "").includes("application/json")) {
    json = JSON.parse(buf.toString("utf8"));
  }
  return { status: res.status, headers: res.headers, buf, json };
}

test("PR10: 路由鉴权、跨户隔离、幂等创建、磁盘余量保护与防 GET 下载", async () => {
  const root = makeTempDir();
  try {
    const db = createPlatformDb(path.join(root, "platform.db"));
    const tenantsDir = path.join(root, "tenants");
    const exportsDir = path.join(root, "exports");
    const tombstoneDir = path.join(root, "tombstones");
    const dirA = path.join(tenantsDir, "tenant_a");
    const dirB = path.join(tenantsDir, "tenant_b");

    const fixA = seedRichTenantFixture(dirA);
    const fixB = seedRichTenantFixture(dirB);
    const tenantA = { id: "tenant_a", slug: "alice-hub", state: "active", owner_user_id: "user_a", session_epoch: 1 };
    const tenantB = { id: "tenant_b", slug: "bob-hub", state: "active", owner_user_id: "user_b", session_epoch: 1 };

    const pool = createMockPool({
      tenantDirs: new Map([["tenant_a", dirA], ["tenant_b", dirB]]),
      hotStores: new Map([["tenant_a", fixA.store], ["tenant_b", fixB.store]]),
    });

    let activeTenant = tenantA;
    let activeDir = dirA;
    let reauth = true;
    let fakeFreeBytes = 10 * 1024 * 1024 * 1024;

    const srv = await startPortalTestServer((req, res) =>
      handleData({
        req,
        res,
        db,
        tenant: activeTenant,
        pool,
        configDir: activeDir,
        reauthenticated: reauth,
        exportsDir,
        tombstoneDir,
        getAvailableBytes: () => fakeFreeBytes,
      })
    );

    try {
      // 1. 非本模块路径交回门户（返回 false）
      const unmatched = await httpRequest(srv.baseUrl, "GET", "/api/cloud/me");
      assert.equal(unmatched.status, 404);
      assert.equal(unmatched.json.code, "not_handled_by_data");

      // 2. 未二次验证必须 403
      reauth = false;
      for (const [m, p] of [
        ["POST", "/api/cloud/exports"],
        ["GET", "/api/cloud/exports"],
        ["POST", "/api/cloud/delete"],
      ]) {
        const r = await httpRequest(srv.baseUrl, m, p, { body: m === "GET" ? null : {} });
        assert.equal(r.status, 403);
        assert.equal(r.json.code, "reauthentication_required");
        assert.equal(r.headers.get("cache-control"), "no-store");
        assert.equal(r.headers.get("referrer-policy"), "no-referrer");
      }
      reauth = true;

      // 3. 磁盘可用空间低于 1.5 GiB 返回 507
      fakeFreeBytes = 500 * 1024 * 1024;
      const lowDisk = await httpRequest(srv.baseUrl, "POST", "/api/cloud/exports", { body: {} });
      assert.equal(lowDisk.status, 507);
      assert.equal(lowDisk.json.code, "insufficient_storage");
      fakeFreeBytes = 10 * 1024 * 1024 * 1024;

      // 4. 幂等创建导出作业（返回 202）
      const create1 = await httpRequest(srv.baseUrl, "POST", "/api/cloud/exports", {
        headers: { "Idempotency-Key": "idem-exp-001" },
        body: {},
      });
      assert.equal(create1.status, 202);
      assert.equal(create1.json.ok, true);
      const exportId = create1.json.export.id;
      assert.ok(exportId.startsWith("exp_"));
      assert.equal("artifact_path" in create1.json.export, false);

      const create2 = await httpRequest(srv.baseUrl, "POST", "/api/cloud/exports", {
        headers: { "Idempotency-Key": "idem-exp-001" },
        body: {},
      });
      assert.equal(create2.status, 202);
      assert.equal(create2.json.idempotent, true);
      assert.equal(create2.json.export.id, exportId);

      await waitForPendingDataJobs("tenant_a");

      // 5. 禁止 GET 下载（防止永久公网链接）
      const getDl = await httpRequest(srv.baseUrl, "GET", `/api/cloud/exports/${exportId}/download`);
      assert.equal(getDl.status, 405);
      assert.equal(getDl.json.code, "method_not_allowed");

      // 6. 跨户查询与下载一律 404
      activeTenant = tenantB;
      activeDir = dirB;
      const crossQuery = await httpRequest(srv.baseUrl, "GET", `/api/cloud/exports/${exportId}`);
      assert.equal(crossQuery.status, 404);
      assert.equal(crossQuery.json.code, "export_not_found");

      const crossDl = await httpRequest(srv.baseUrl, "POST", `/api/cloud/exports/${exportId}/download`);
      assert.equal(crossDl.status, 404);
      assert.equal(crossDl.json.code, "export_not_found");
    } finally {
      await srv.close();
      await pool.suspend("tenant_a");
      await pool.suspend("tenant_b");
      db.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("PR10: 一致性迁出、彻底凭据清理、单次受控下载、离线恢复可用且零自动派单与零外发通知", async () => {
  const root = makeTempDir();
  try {
    const nowMs = Date.now();
    const db = createPlatformDb(path.join(root, "platform.db"));
    const tenantsDir = path.join(root, "tenants");
    const exportsDir = path.join(root, "exports");
    const tombstoneDir = path.join(root, "tombstones");
    const tenantDir = path.join(tenantsDir, "tenant_a");
    const tenant = { id: "tenant_a", slug: "alice-hub", state: "active", owner_user_id: "user_a", session_epoch: 1 };

    const fix = seedRichTenantFixture(tenantDir, { nowMs });
    const pool = createMockPool({
      tenantDirs: new Map([["tenant_a", tenantDir]]),
      hotStores: new Map([["tenant_a", fix.store]]),
    });

    const srv = await startPortalTestServer((req, res) =>
      handleData({
        req,
        res,
        db,
        tenant,
        pool,
        configDir: tenantDir,
        reauthenticated: true,
        exportsDir,
        tombstoneDir,
        getAvailableBytes: () => 20 * 1024 * 1024 * 1024,
      })
    );

    try {
      const created = await httpRequest(srv.baseUrl, "POST", "/api/cloud/exports", { body: {} });
      assert.equal(created.status, 202);
      const exportId = created.json.export.id;
      await waitForPendingDataJobs("tenant_a");

      // 源端服务未被导出暂停（原 Agent / Schedule 仍然 enabled）
      assert.equal(fix.store.getAgent("writer-bot").enabled, true);
      assert.equal(fix.store.getSchedule("__hub__", "sch-due-http").enabled, true);
      assert.equal(pool.activeRefs.get("tenant_a"), 0);

      const detail = await httpRequest(srv.baseUrl, "GET", `/api/cloud/exports/${exportId}`);
      assert.equal(detail.status, 200);
      assert.equal(detail.json.export.status, "ready");
      assert.equal(detail.json.export.blob_count, 2); // validFile + workflow-protected file，不含已过期无保护文件
      assert.ok(detail.json.export.sha256);

      // 受控单次下载
      const dl1 = await httpRequest(srv.baseUrl, "POST", `/api/cloud/exports/${exportId}/download`);
      assert.equal(dl1.status, 200);
      assert.equal(dl1.headers.get("cache-control"), "no-store");
      const actualSha = crypto.createHash("sha256").update(dl1.buf).digest("hex");
      assert.equal(actualSha, detail.json.export.sha256);
      assert.equal(dl1.headers.get("x-export-sha256"), detail.json.export.sha256);

      // 下载完成后临时导出文件立刻清理，且第二次下载必须 410
      assert.equal(fs.existsSync(path.join(exportsDir, `${exportId}.tar.gz`)), false);
      const dl2 = await httpRequest(srv.baseUrl, "POST", `/api/cloud/exports/${exportId}/download`);
      assert.equal(dl2.status, 410);
      assert.equal(dl2.json.code, "export_already_downloaded");

      // 落盘到临时路径，校验标准 tar -tzf 兼容性 + verifyExportArchive + 独立目录恢复
      const downloadedArchive = path.join(root, "downloaded-export.tar.gz");
      fs.writeFileSync(downloadedArchive, dl1.buf);

      const tarCheck = spawnSync("tar", ["-tzf", downloadedArchive], { encoding: "utf8" });
      if (!tarCheck.error) {
        assert.equal(tarCheck.status, 0, `系统 tar -tzf 应可识别归档: ${tarCheck.stderr}`);
        assert.match(tarCheck.stdout, /manifest\.json/);
        assert.match(tarCheck.stdout, /SHA256SUMS/);
        assert.match(tarCheck.stdout, /README-RESTORE\.md/);
        assert.match(tarCheck.stdout, /hub\.db/);
      }

      const verified = await verifyExportArchive(downloadedArchive);
      assert.equal(verified.ok, true);
      assert.equal(verified.manifest.blobs.length, 2);

      const restoredDir = path.join(root, "isolated-selfhost");
      const restored = await restoreExportArchiveToDir(downloadedArchive, restoredDir);
      assert.equal(restored.ok, true);

      // 禁止自动覆盖非空目录
      await assert.rejects(
        () => restoreExportArchiveToDir(downloadedArchive, restoredDir),
        (err) => err.code === "target_not_empty"
      );

      // 确认敏感宿主文件不存在于导出包中
      for (const forbidden of ["server.secret", "approval_key.pem", "app.env", "config.json", "workers.json"]) {
        assert.equal(fs.existsSync(path.join(restoredDir, forbidden)), false, `导出包不得包含 ${forbidden}`);
      }

      // 原始二进制扫描 hub.db（含 freelist 检查），确认任何秘密字节零残留
      const rawDbBytes = fs.readFileSync(path.join(restoredDir, "hub.db"));
      for (const [label, secretVal] of Object.entries(fix.secrets)) {
        assert.equal(
          rawDbBytes.includes(Buffer.from(secretVal, "utf8")),
          false,
          `导出 hub.db 二进制中残留了秘密 (${label})`
        );
      }

      // 在隔离目录以全新自托管 HubStore + FileStore + 全套服务打开，并安装网络外发断言哨兵
      const restoredStore = new HubStore(path.join(restoredDir, "hub.db"));
      const restoredFileStore = new FileStore(restoredStore, restoredDir);
      const newServerSecret = loadOrCreateServerSecret(restoredDir);
      assert.notEqual(newServerSecret, fix.serverSecret);

      try {
        // 1) 历史任务、消息、全文检索、有效附件与活跃流程保护附件全部可读
        const histTask = restoredStore.getTask(fix.records.completedTaskId);
        assert.ok(histTask);
        assert.equal(histTask.title, "季度周报整理");
        assert.match(histTask.receipt?.text || "", /28%/);
        const ftsHit = restoredStore.db
          .prepare("SELECT task_id FROM tasks_fts WHERE tasks_fts MATCH ?")
          .all("季度周报整理");
        assert.ok(ftsHit.some((r) => r.task_id === fix.records.completedTaskId));

        const readValid = restoredFileStore.readBuffer(fix.records.validFileId);
        assert.ok(readValid);
        assert.equal(readValid.buffer.equals(fix.records.validBlobContent), true);

        const readProtected = restoredFileStore.readBuffer(fix.records.protectedFileId);
        assert.ok(readProtected, "活跃流程保护的附件离线恢复后应可读");
        assert.equal(readProtected.buffer.equals(fix.records.protectedBlobContent), true);

        assert.equal(restoredFileStore.readBuffer(fix.records.expiredFileId), null, "过期无保护附件不应被迁出");

        // 2) 所有旧凭据全部彻底失效
        assert.equal(restoredStore.authenticateToken(fix.secrets.deviceToken), null);
        assert.equal(restoredStore.authenticateToken(fix.secrets.agentToken), null);
        assert.equal(restoredStore.authenticateToken(fix.secrets.leaderToken), null);
        assert.equal(restoredStore.authenticateOAuthAccessToken(fix.secrets.oauthAccessToken)?.ok, false);
        assert.equal(restoredStore.findOAuthGrantByRefreshTokenHash(hashToken(fix.secrets.oauthRefreshToken)), null);
        assert.equal(restoredStore.findOAuthGrantByPrevRefreshTokenHash(hashToken(fix.secrets.oauthRefreshToken)), null);

        const restoredApprovalLinks = new ApprovalLinkService({
          store: restoredStore,
          serverSecret: newServerSecret,
          envResolver: () => ({ AH_APPROVAL_LINKS: "1" }),
        });
        assert.equal(restoredApprovalLinks.verify(fix.secrets.issuedApprovalLinkToken).ok, false);

        const restoredEventSch = restoredStore.getSchedule("__hub__", "sch-event-hook");
        assert.equal(restoredEventSch.enabled, false);
        assert.equal(restoredEventSch.triggerable, false);
        assert.equal(
          verifyHookToken(
            fix.secrets.oldEventHookToken,
            newServerSecret,
            "sch-event-hook",
            restoredEventSch.task_template?.trigger?.key_version || 1,
            restoredEventSch.task_template?.trigger?.token_salt || ""
          ),
          false
        );

        // 所有设备、助手、定时任务默认停用
        assert.equal(restoredStore.getDevice("mac-studio").enabled, false);
        assert.equal(restoredStore.getAgent("writer-bot").enabled, false);
        assert.equal(restoredStore.getAgent("writer-bot").webhook_url, "");
        assert.equal(restoredStore.getAgent("writer-bot").metadata?.wake, undefined);
        assert.equal(restoredStore.getSchedule("__hub__", "sch-due-http").enabled, false);

        // 3) 启动全部自托管对账与定时循环，验证零自动派单、零任务恢复、零外发通知/HTTP 请求
        let outboundCalls = 0;
        const forbiddenFetch = async (url) => {
          outboundCalls += 1;
          throw new Error(`离线恢复禁止发起任何外部请求: ${url}`);
        };
        const restoredRunRuntime = new RunRuntime({ store: restoredStore, logger: { warn() {}, error() {} } });
        const restoredTaskSvc = new TaskService(restoredStore, {
          runRuntime: restoredRunRuntime,
          fileStore: restoredFileStore,
        });
        const restoredWfSvc = new WorkflowService(restoredStore, restoredTaskSvc, {
          runRuntime: restoredRunRuntime,
          fileStore: restoredFileStore,
        });
        const restoredSchSvc = new ScheduleService(restoredStore, restoredTaskSvc, {
          workflowService: restoredWfSvc,
          serverSecret: newServerSecret,
          envResolver: () => ({ AH_NOTIFY_ON: "off" }),
        });
        const restoredMcpEvents = new McpEventService({
          store: restoredStore,
          serverSecret: newServerSecret,
        });
        const notifierSpy = new ExternalNotifier(
          { AH_NOTIFY_ON: "all", AH_NOTIFY_WEBHOOK: "https://notify.example.test/hook" },
          { fetchFn: forbiddenFetch }
        );
        restoredStore.setChangeHook((ev) => {
          notifierSpy.handleEvent(ev);
        });

        const taskCountBefore = Number(restoredStore.db.prepare("SELECT COUNT(*) AS cnt FROM tasks").get().cnt);
        restoredRunRuntime.reconcilePendingAdvances();
        restoredWfSvc.reconcileRunningRuns();
        restoredTaskSvc.coordinatorService.reconcilePendingFindings();
        restoredMcpEvents.reconcileOnStartup();
        restoredTaskSvc.reclaimStale();
        restoredTaskSvc.expireApprovals(1);
        restoredSchSvc.tick();
        await restoredSchSvc.tickAsync();
        restoredMcpEvents.tick();

        const taskCountAfter = Number(restoredStore.db.prepare("SELECT COUNT(*) AS cnt FROM tasks").get().cnt);
        assert.equal(taskCountAfter, taskCountBefore, "离线打开并跑完所有对账/定时循环后不得新增任何派单");
        assert.equal(outboundCalls, 0, "离线打开副本不得发送任何外部请求或通知");
        assert.equal(restoredStore.listMetaByPrefix("mcp_sub:").length, 0);
        assert.equal(restoredStore.listMetaByPrefix("pending_advance:").length, 0);
        assert.equal(restoredStore.listMetaByPrefix("pending_hook:").length, 0);
        assert.equal(restoredStore.listMetaByPrefix("hook_dedup:").length, 0);
      } finally {
        restoredStore.close();
      }
    } finally {
      await srv.close();
      await pool.suspend("tenant_a");
      db.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("PR10: 冷户按需导出后正确释放引用，且下载断流与过期自动清理临时产物", async () => {
  const root = makeTempDir();
  try {
    let fakeNow = Date.now();
    const db = createPlatformDb(path.join(root, "platform.db"));
    const tenantsDir = path.join(root, "tenants");
    const exportsDir = path.join(root, "exports");
    const tombstoneDir = path.join(root, "tombstones");
    const coldDir = path.join(tenantsDir, "tenant_cold");
    const tenantCold = { id: "tenant_cold", slug: "cold-hub", state: "active", owner_user_id: "user_cold", session_epoch: 1 };

    // 写入较大有效附件（~1.5 MiB）并关闭热连接，模拟完全冷租户
    const seeded = seedRichTenantFixture(coldDir, { nowMs: fakeNow, extraBlobBytes: 1536 * 1024 });
    seeded.store.close();

    // hotStores 为空 -> 租户处于冷态
    const pool = createMockPool({
      tenantDirs: new Map([["tenant_cold", coldDir]]),
      hotStores: new Map(),
    });
    assert.equal(pool.isLoaded("tenant_cold"), false);

    const srv = await startPortalTestServer((req, res) =>
      handleData({
        req,
        res,
        db,
        tenant: tenantCold,
        pool,
        configDir: coldDir,
        reauthenticated: true,
        exportsDir,
        tombstoneDir,
        exportTtlMs: 120_000,
        getAvailableBytes: () => 20 * 1024 * 1024 * 1024,
        now: () => fakeNow,
      })
    );

    try {
      // 1. 冷户导出：acquire 加载 -> 快照固定 -> 立即 release 回冷态
      const c1 = await httpRequest(srv.baseUrl, "POST", "/api/cloud/exports", { body: {} });
      assert.equal(c1.status, 202);
      const exp1 = c1.json.export.id;
      await waitForPendingDataJobs("tenant_cold");

      assert.equal(pool.acquireCounts.get("tenant_cold"), 1);
      assert.equal(pool.activeRefs.get("tenant_cold"), 0);
      assert.equal(pool.isLoaded("tenant_cold"), false, "冷户导出完成后应立即释放回冷态");

      const artifact1 = path.join(exportsDir, `${exp1}.tar.gz`);
      assert.equal(fs.existsSync(artifact1), true);

      // 2. 下载中途断流：立即销毁流、删除临时产物并标失效（不可重下）
      const parsed = new URL(`${srv.baseUrl}/api/cloud/exports/${exp1}/download`);
      await new Promise((resolve, reject) => {
        const req = http.request(
          { hostname: parsed.hostname, port: parsed.port, path: parsed.pathname, method: "POST" },
          (res) => {
            assert.equal(res.statusCode, 200);
            res.once("data", () => {
              req.destroy();
              resolve();
            });
          }
        );
        req.on("error", () => resolve());
        req.end();
      });

      // 等待服务端 close 清理回调落盘（短暂轮询，无盲等）
      const deadline = Date.now() + 2000;
      while (fs.existsSync(artifact1) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(fs.existsSync(artifact1), false, "下载断流后必须立刻清理临时导出文件");

      const retryAborted = await httpRequest(srv.baseUrl, "POST", `/api/cloud/exports/${exp1}/download`);
      assert.equal(retryAborted.status, 410);

      // 3. 超时过期自动清理
      const c2 = await httpRequest(srv.baseUrl, "POST", "/api/cloud/exports", { body: {} });
      assert.equal(c2.status, 202);
      const exp2 = c2.json.export.id;
      await waitForPendingDataJobs("tenant_cold");
      const artifact2 = path.join(exportsDir, `${exp2}.tar.gz`);
      assert.equal(fs.existsSync(artifact2), true);

      fakeNow += 300_000; // 推进假时钟越过 120s 有效期
      const dlExpired = await httpRequest(srv.baseUrl, "POST", `/api/cloud/exports/${exp2}/download`);
      assert.equal(dlExpired.status, 410);
      assert.equal(dlExpired.json.code, "export_expired");
      assert.equal(fs.existsSync(artifact2), false, "过期导出包必须被删除");

      purgeExpiredExports({ db, exportsDir, now: fakeNow });
    } finally {
      await srv.close();
      db.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("PR10: 加密灾备分权校验、删除冻结清盘与灾备恢复不复活已删用户", async () => {
  const root = makeTempDir();
  try {
    const t1 = Date.now();
    const platformDbPath = path.join(root, "platform.db");
    const db = createPlatformDb(platformDbPath);
    const tenantsDir = path.join(root, "tenants");
    const exportsDir = path.join(root, "exports");
    const tombstoneDir = path.join(root, "tombstones");
    const tombstoneLedgerPath = resolveTombstoneLedgerPath(tombstoneDir);

    const dirA = path.join(tenantsDir, "tenant_a");
    const dirB = path.join(tenantsDir, "tenant_b");
    const fixA = seedRichTenantFixture(dirA, { nowMs: t1 });
    const fixB = seedRichTenantFixture(dirB, { nowMs: t1 });

    // 在平台库注册甲、乙两户
    db.prepare(`
      INSERT INTO tenants (id, slug, owner_user_id, state, session_epoch, created_at, updated_at)
      VALUES (?, ?, ?, 'active', 1, ?, ?), (?, ?, ?, 'active', 1, ?, ?)
    `).run("tenant_a", "alice-hub", "user_a", t1, t1, "tenant_b", "bob-hub", "user_b", t1, t1);
    db.prepare(`
      INSERT INTO tenant_wake_index (tenant_id, generation, dirty, wake_at, reason, updated_at)
      VALUES ('tenant_a', 1, 0, ?, 'schedule', ?), ('tenant_b', 1, 0, ?, 'schedule', ?)
    `).run(t1 + 60_000, t1, t1 + 60_000, t1);

    const tenantA = { id: "tenant_a", slug: "alice-hub", state: "active", owner_user_id: "user_a", session_epoch: 1 };
    const pool = createMockPool({
      tenantDirs: new Map([["tenant_a", dirA], ["tenant_b", dirB]]),
      hotStores: new Map([["tenant_a", fixA.store], ["tenant_b", fixB.store]]),
    });

    // --- T1: 生成独立加密灾备（此时甲、乙均活跃）---
    const masterKey = generateMasterKeyHex();
    const wrongKey = generateMasterKeyHex();
    const backupDir = path.join(root, "dr-backup-t1");

    const bkp = await createDisasterBackup({
      platformDbPath,
      platformDb: db,
      tenantsDir,
      outputDir: backupDir,
      masterKey,
      keyId: "kek-2026-v1",
      pool,
      now: () => t1,
    });
    assert.equal(bkp.ok, true);
    assert.equal(bkp.tenant_count, 2);

    // 确认主密钥未落盘于备份目录任何明文文件，且加密文件无法用错误密钥或篡改密文解开
    const outerManifestRaw = fs.readFileSync(path.join(backupDir, "backup-manifest.json"), "utf8");
    assert.equal(outerManifestRaw.includes(masterKey), false);
    assert.equal(outerManifestRaw.includes("alice-hub"), false, "外层备份清单不得明文暴露租户 slug");

    const verifiedOk = verifyDisasterBackup({ backupDir, masterKey });
    assert.equal(verifiedOk.ok, true);
    assert.equal(verifiedOk.verified_tenants, 2);

    assert.throws(
      () => verifyDisasterBackup({ backupDir, masterKey: wrongKey }),
      (err) => err.code === "backup_decrypt_failed"
    );

    // 篡改密文 1 字节必须校验失败（在副本上验证以免破坏原始备份）
    const tamperedBackupDir = path.join(root, "dr-backup-tampered");
    fs.cpSync(backupDir, tamperedBackupDir, { recursive: true });
    const platEncPath = path.join(tamperedBackupDir, "platform.db.enc");
    const encBuf = fs.readFileSync(platEncPath);
    encBuf[encBuf.length - 1] ^= 0xff;
    fs.writeFileSync(platEncPath, encBuf);
    assert.throws(
      () => verifyDisasterBackup({ backupDir: tamperedBackupDir, masterKey }),
      (err) => err.code === "backup_decrypt_failed" || err.code === "backup_checksum_mismatch"
    );

    // --- T2: 甲先建导出再执行删除；乙发生一次独立会话/OAuth 撤权 ---
    const t2 = t1 + 60_000;
    const srv = await startPortalTestServer((req, res) =>
      handleData({
        req,
        res,
        db,
        tenant: tenantA,
        pool,
        configDir: dirA,
        reauthenticated: true,
        exportsDir,
        tombstoneDir,
        getAvailableBytes: () => 20 * 1024 * 1024 * 1024,
        now: () => t2,
      })
    );

    try {
      // 甲创建一个就绪导出，稍后删除时必须被取消并清理产物
      const expA = await httpRequest(srv.baseUrl, "POST", "/api/cloud/exports", { body: {} });
      assert.equal(expA.status, 202);
      const expAId = expA.json.export.id;
      await waitForPendingDataJobs("tenant_a");
      assert.equal(fs.existsSync(path.join(exportsDir, `${expAId}.tar.gz`)), true);

      // 缺少显式确认必须 400
      const badDel = await httpRequest(srv.baseUrl, "POST", "/api/cloud/delete", {
        body: { confirm: true, confirm_slug: "wrong-slug" },
      });
      assert.equal(badDel.status, 400);
      assert.equal(badDel.json.code, "delete_confirmation_required");

      // 正式删除甲 -> 202
      const del1 = await httpRequest(srv.baseUrl, "POST", "/api/cloud/delete", {
        body: { confirm: true, confirm_slug: "alice-hub" },
      });
      assert.equal(del1.status, 202);
      assert.equal(del1.json.ok, true);
      assert.equal(del1.json.deletion.tenant_id, "tenant_a");
      assert.ok(del1.json.deletion.backup_purge_deadline_at > t2);

      // 重复删除请求幂等返回已有删除作业
      const del2 = await httpRequest(srv.baseUrl, "POST", "/api/cloud/delete", {
        body: { confirm: true, confirm_slug: "alice-hub" },
      });
      assert.equal(del2.status, 202);
      assert.equal(del2.json.idempotent, true);
      assert.equal(del2.json.deletion.id, del1.json.deletion.id);

      await waitForPendingDataJobs("tenant_a");

      // 验证主存、连接池、导出与平台表状态
      assert.ok(pool.suspendedIds.includes("tenant_a"), "删除必须调用 pool.suspend 停止运行态");
      assert.equal(fs.existsSync(dirA), false, "甲主存储目录必须已彻底清除");
      assert.equal(fs.existsSync(path.join(exportsDir, `${expAId}.tar.gz`)), false, "甲未下载导出包必须已清理");

      const rowA = db.prepare("SELECT * FROM tenants WHERE id = 'tenant_a'").get();
      assert.equal(rowA.state, "deleted");
      assert.equal(rowA.owner_user_id, null);
      assert.equal(rowA.slug, "alice-hub", "已删域名必须保留不可复用标记");
      assert.ok(Number(rowA.session_epoch) > 1);
      assert.equal(db.prepare("SELECT 1 FROM tenant_wake_index WHERE tenant_id = 'tenant_a'").get(), undefined);

      // 删除后不可重新导出
      const postDelExp = await httpRequest(srv.baseUrl, "POST", "/api/cloud/exports", { body: {} });
      assert.equal(postDelExp.status, 410);
      assert.equal(postDelExp.json.code, "tenant_deleted");
    } finally {
      await srv.close();
    }

    // 乙在 T2 记录一次独立会话与 OAuth 撤权（用于验证灾备恢复对存活户也应用撤权）
    appendTombstoneRecord(tombstoneLedgerPath, {
      type: "session_revoked",
      tenant_id: "tenant_b",
      slug: "bob-hub",
      session_epoch: 5,
      revoked_before: t2,
      revoke_oauth: true,
      reason: "user_revoked_sessions",
      recorded_at: t2,
    });

    // --- T3: 从早于删除的 T1 加密灾备执行整机恢复，验证甲绝不复活、乙正常恢复且旧 OAuth 已撤 ---
    const restoreDir = path.join(root, "dr-restored-t3");

    // 缺少独立墓碑账本时默认拒绝恢复（fail-closed）
    await assert.rejects(
      () => restoreDisasterBackup({ backupDir, targetDir: restoreDir, masterKey }),
      (err) => err.code === "tombstone_ledger_required"
    );

    const drRes = await restoreDisasterBackup({
      backupDir,
      targetDir: restoreDir,
      masterKey,
      tombstoneLedgerPath,
      now: () => t2 + 60_000,
    });
    assert.equal(drRes.ok, true);
    assert.ok(drRes.suppressed_deleted_tenants.includes("tenant_a"));
    assert.deepEqual(
      drRes.restored_tenants.map((t) => t.tenant_id),
      ["tenant_b"]
    );

    // 1) 已删用户甲绝不复活
    assert.equal(
      fs.existsSync(path.join(restoreDir, "tenants", "tenant_a")),
      false,
      "灾备恢复不得在磁盘上还原已删用户目录"
    );
    const restoredPlatDb = new DatabaseSync(path.join(restoreDir, "platform.db"), { readOnly: true });
    try {
      const restoredA = restoredPlatDb.prepare("SELECT * FROM tenants WHERE id = 'tenant_a'").get();
      assert.equal(restoredA.state, "deleted");
      assert.equal(restoredA.owner_user_id, null);
      assert.equal(restoredA.slug, "alice-hub");
      assert.ok(Number(restoredA.session_epoch) > 1);
      assert.equal(restoredPlatDb.prepare("SELECT 1 FROM tenant_wake_index WHERE tenant_id = 'tenant_a'").get(), undefined);

      const restoredB = restoredPlatDb.prepare("SELECT * FROM tenants WHERE id = 'tenant_b'").get();
      assert.equal(restoredB.state, "active");
      assert.equal(Number(restoredB.session_epoch), 5);
    } finally {
      restoredPlatDb.close();
    }

    // 2) 存活用户乙数据与附件完整恢复，且 T2 之前的 OAuth 授权已被撤销
    const restoredBobDir = path.join(restoreDir, "tenants", "tenant_b");
    const restoredBobStore = new HubStore(path.join(restoredBobDir, "hub.db"));
    const restoredBobFiles = new FileStore(restoredBobStore, restoredBobDir);
    try {
      assert.ok(restoredBobStore.getTask(fixB.records.completedTaskId));
      const bobFile = restoredBobFiles.readBuffer(fixB.records.validFileId);
      assert.ok(bobFile);
      assert.equal(bobFile.buffer.equals(fixB.records.validBlobContent), true);
      assert.equal(
        restoredBobStore.authenticateOAuthAccessToken(fixB.secrets.oauthAccessToken, t2 + 60_000)?.ok,
        false,
        "灾备恢复必须对存活户同步应用独立撤权账本"
      );
    } finally {
      restoredBobStore.close();
    }

    // 3) 单户恢复：拒绝已删用户甲，允许存活用户乙脱敏提取到新目录，且拒绝覆盖非空目录
    await assert.rejects(
      () =>
        restoreSingleTenantFromBackup({
          backupDir,
          tenantId: "tenant_a",
          targetConfigDir: path.join(root, "single-a"),
          masterKey,
          tombstoneLedgerPath,
        }),
      (err) => err.code === "tenant_deleted_in_tombstone"
    );

    const singleBobDir = path.join(root, "single-b-sanitized");
    const singleRes = await restoreSingleTenantFromBackup({
      backupDir,
      tenantId: "tenant_b",
      targetConfigDir: singleBobDir,
      masterKey,
      tombstoneLedgerPath,
      sanitizeForSelfHost: true,
    });
    assert.equal(singleRes.ok, true);
    assert.equal(singleRes.sanitized_for_self_host, true);
    assert.equal(fs.existsSync(path.join(singleBobDir, "server.secret")), false);
    const singleBobStore = new HubStore(path.join(singleBobDir, "hub.db"));
    try {
      assert.equal(singleBobStore.authenticateToken(fixB.secrets.agentToken), null);
      assert.equal(singleBobStore.getSchedule("__hub__", "sch-due-http").enabled, false);
      assert.ok(singleBobStore.getTask(fixB.records.completedTaskId));
    } finally {
      singleBobStore.close();
    }

    await assert.rejects(
      () =>
        restoreSingleTenantFromBackup({
          backupDir,
          tenantId: "tenant_b",
          targetConfigDir: singleBobDir,
          masterKey,
          tombstoneLedgerPath,
        }),
      (err) => err.code === "target_not_empty"
    );

    await pool.suspend("tenant_b");
    db.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("PR10: 并发单次下载互斥、损坏墓碑账本 fail-closed 与 backup.mjs CLI 端到端", async () => {
  const root = makeTempDir();
  try {
    const nowMs = Date.now();
    const platformDbPath = path.join(root, "platform.db");
    const db = createPlatformDb(platformDbPath);
    const tenantsDir = path.join(root, "tenants");
    const exportsDir = path.join(root, "exports");
    const tombstoneDir = path.join(root, "tombstones");
    const dirA = path.join(tenantsDir, "tenant_race");
    const fixA = seedRichTenantFixture(dirA, { nowMs });
    const tenant = { id: "tenant_race", slug: "race-hub", state: "active", owner_user_id: "user_race", session_epoch: 1 };
    db.prepare(`
      INSERT INTO tenants (id, slug, owner_user_id, state, session_epoch, created_at, updated_at)
      VALUES (?, ?, ?, 'active', 1, ?, ?)
    `).run(tenant.id, tenant.slug, tenant.owner_user_id, nowMs, nowMs);

    const pool = createMockPool({
      tenantDirs: new Map([[tenant.id, dirA]]),
      hotStores: new Map([[tenant.id, fixA.store]]),
    });

    const srv = await startPortalTestServer((req, res) =>
      handleData({
        req,
        res,
        db,
        tenant,
        pool,
        configDir: dirA,
        reauthenticated: true,
        exportsDir,
        tombstoneDir,
        getAvailableBytes: () => 20 * 1024 * 1024 * 1024,
      })
    );

    try {
      const created = await httpRequest(srv.baseUrl, "POST", "/api/cloud/exports", { body: {} });
      assert.equal(created.status, 202);
      const expId = created.json.export.id;
      await waitForPendingDataJobs(tenant.id);

      // 并发发起 5 次下载，必须严格只有 1 次成功返回 200，其余全部 410
      const results = await Promise.all(
        Array.from({ length: 5 }, () => httpRequest(srv.baseUrl, "POST", `/api/cloud/exports/${expId}/download`))
      );
      const okCount = results.filter((r) => r.status === 200).length;
      const goneCount = results.filter((r) => r.status === 410).length;
      assert.equal(okCount, 1, "单次受控下载并发竞争下只能成功 1 次");
      assert.equal(goneCount, 4, "其余并发下载必须返回 410");
    } finally {
      await srv.close();
      await pool.suspend(tenant.id);
      db.close();
    }

    // 校验 cloud/backup.mjs 独立 CLI 链路（generate-key -> backup -> verify -> restore）
    const backupScript = fileURLToPath(new URL("../backup.mjs", import.meta.url));
    const keyGen = spawnSync(process.execPath, [backupScript, "generate-key"], { encoding: "utf8" });
    assert.equal(keyGen.status, 0, keyGen.stderr);
    const keyFile = path.join(root, "kek.key");
    fs.writeFileSync(keyFile, keyGen.stdout.trim(), { mode: 0o600 });

    const bkpOut = path.join(root, "cli-backup");
    const runBkp = spawnSync(
      process.execPath,
      [backupScript, "backup", "--platform-db", platformDbPath, "--tenants-dir", tenantsDir, "--out", bkpOut, "--key-file", keyFile],
      { encoding: "utf8" }
    );
    assert.equal(runBkp.status, 0, runBkp.stderr);

    const runVer = spawnSync(
      process.execPath,
      [backupScript, "verify", "--backup-dir", bkpOut, "--key-file", keyFile],
      { encoding: "utf8" }
    );
    assert.equal(runVer.status, 0, runVer.stderr);

    // 损坏的墓碑账本必须 fail-closed 阻止恢复
    const corruptLedger = path.join(root, "corrupt-tombstones.jsonl");
    fs.writeFileSync(corruptLedger, '{"type":"tenant_deleted"\n', { mode: 0o600 });
    await assert.rejects(
      () =>
        restoreDisasterBackup({
          backupDir: bkpOut,
          targetDir: path.join(root, "should-not-restore"),
          masterKey: fs.readFileSync(keyFile, "utf8").trim(),
          tombstoneLedgerPath: corruptLedger,
        }),
      (err) => err.code === "tombstone_ledger_corrupted"
    );
    assert.equal(fs.existsSync(path.join(root, "should-not-restore")), false);

    // 空账本显式演练恢复成功
    const cliRestoreDir = path.join(root, "cli-restored");
    const runRes = spawnSync(
      process.execPath,
      [backupScript, "restore", "--backup-dir", bkpOut, "--target-dir", cliRestoreDir, "--key-file", keyFile, "--allow-empty-ledger"],
      { encoding: "utf8" }
    );
    assert.equal(runRes.status, 0, runRes.stderr);
    const parsedOut = JSON.parse(runRes.stdout);
    assert.equal(parsedOut.ok, true);
    assert.equal(parsedOut.restored_tenants.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
