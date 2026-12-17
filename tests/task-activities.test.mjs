import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { TaskService } from "../src/core/task-service.mjs";
import { CURRENT_SCHEMA_VERSION, HubStore, hashToken } from "../src/store/db.mjs";
import { agentDisplayName } from "../src/web/utils.js";

const AH = path.resolve("bin/ah.mjs");
const LOOPBACK = "127.0.0.1";

function issueTestOAuthToken(store, { actorId, clientName = "M1 Test MCP" } = {}) {
  const client = store.createOAuthClient({
    clientName,
    redirectUris: [`http://${LOOPBACK}:41999/callback`],
  });
  const now = Date.now();
  const accessToken = `ah_oa_${crypto.randomBytes(24).toString("base64url")}`;
  const refreshToken = `ah_or_${crypto.randomBytes(24).toString("base64url")}`;
  store.createOAuthGrant({
    clientId: client.client_id,
    clientName,
    actorId,
    accessTokenHash: hashToken(accessToken),
    accessTokenExpiresAt: now + 3600_000,
    refreshTokenHash: hashToken(refreshToken),
    refreshTokenExpiresAt: now + 30 * 86400_000,
    now,
  });
  return accessToken;
}

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function mcpCall(url, token, method, params = {}, id = 1) {
  const resp = await fetch(`${url}/api/v1/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return { status: resp.status, json: await resp.json() };
}

test("M1 Store: Schema v7 -> v8 迁移、索引、幂等/409冲突、游标分页与级联删除", () => {
  const dir = makeTmpDir("ah-m1-store-");
  const dbPath = path.join(dir, "hub.db");
  try {
    // 1) 构造一个最小 v7 旧库，验证自动升级至 v8 并创建 task_activities 与索引
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta (key, value) VALUES ('schema_version', '7');
    `);
    legacy.close();

    const store = new HubStore(dbPath);
    try {
      assert.equal(CURRENT_SCHEMA_VERSION, 8);
      assert.equal(store.getMeta("schema_version"), "8");
      const indexes = store.db
        .prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='task_activities'")
        .all()
        .map((r) => r.name);
      assert.ok(indexes.includes("idx_activities_root_id"));
      assert.ok(indexes.includes("idx_activities_task_id"));
      assert.ok(indexes.includes("idx_activities_task_dedupe"));

      // 2) 创建父子任务链并测试 appendTaskActivity 幂等与同 key 异体 409
      store.createAgent({ id: "leader-1", name: "Leader 1", role: "leader" });
      store.createAgent({ id: "worker-1", name: "Worker 1", role: "worker" });
      const taskSvc = new TaskService(store);
      const rootTask = taskSvc.dispatchTasks({
        fromNode: "leader-1",
        to: ["worker-1"],
        contextId: "ctx_m1_store",
        title: "根任务",
        text: "执行根任务",
      }).tasks[0];
      const childTask = taskSvc.dispatchTasks({
        fromNode: "leader-1",
        to: ["worker-1"],
        contextId: "ctx_m1_store",
        parentTaskId: rootTask.id,
        title: "子任务",
        text: "执行子任务",
      }).tasks[0];

      const r1 = store.appendTaskActivity({
        task_id: rootTask.id,
        root_task_id: rootTask.id,
        context_id: "ctx_m1_store",
        actor_id: "worker-1",
        kind: "progress",
        body: "已完成依赖扫描",
        dedupe_key: "scan-1",
      });
      assert.equal(r1.deduplicated, false);
      assert.equal(r1.activity.kind, "progress");

      const r1Dup = store.appendTaskActivity({
        task_id: rootTask.id,
        root_task_id: rootTask.id,
        context_id: "ctx_m1_store",
        actor_id: "worker-1",
        kind: "progress",
        body: "已完成依赖扫描",
        dedupe_key: "scan-1",
      });
      assert.equal(r1Dup.deduplicated, true);
      assert.equal(r1Dup.activity.id, r1.activity.id);

      assert.throws(
        () =>
          store.appendTaskActivity({
            task_id: rootTask.id,
            root_task_id: rootTask.id,
            context_id: "ctx_m1_store",
            actor_id: "worker-1",
            kind: "finding",
            body: "篡改了正文内容",
            dedupe_key: "scan-1",
          }),
        (err) => err?.statusCode === 409 && err?.code === "dedupe_conflict"
      );

      const r2 = store.appendTaskActivity({
        task_id: childTask.id,
        root_task_id: rootTask.id,
        context_id: "ctx_m1_store",
        actor_id: "worker-1",
        kind: "finding",
        body: "发现慢查询索引缺失",
      });
      const r3 = store.appendTaskActivity({
        task_id: childTask.id,
        root_task_id: rootTask.id,
        context_id: "ctx_m1_store",
        actor_id: "worker-1",
        kind: "progress",
        body: "正在补写回归用例",
      });

      // 3) 游标分页：按 root_task_id 聚合查询与按 task_id 单任务查询
      const page1 = taskSvc.listTaskActivities(rootTask.id, { scope: "chain", afterId: 0, limit: 2 });
      assert.equal(page1.activities.length, 2);
      assert.equal(page1.next_after_id, r2.activity.id);

      const page2 = taskSvc.listTaskActivities(rootTask.id, { scope: "chain", afterId: page1.next_after_id, limit: 2 });
      assert.equal(page2.activities.length, 1);
      assert.equal(page2.activities[0].id, r3.activity.id);
      assert.equal(page2.next_after_id, r3.activity.id);

      const childOnly = store.listTaskActivities({ taskId: childTask.id, afterId: 0, limit: 10 });
      assert.equal(childOnly.length, 2);

      // 4) 终态任务删除级联清理 task_activities
      store.db.prepare("UPDATE tasks SET state = 'completed', completed_at = ? WHERE id = ?").run(Date.now(), childTask.id);
      taskSvc.deleteTask(childTask.id);
      assert.equal(store.listTaskActivities({ taskId: childTask.id }).length, 0);
      assert.equal(store.listTaskActivities({ rootTaskId: rootTask.id }).length, 1);

      // 5) 线程删除级联清理剩余 task_activities
      store.db.prepare("UPDATE tasks SET state = 'completed', completed_at = ? WHERE id = ?").run(Date.now(), rootTask.id);
      taskSvc.deleteThread("ctx_m1_store");
      assert.equal(store.listTaskActivities({ rootTaskId: rootTask.id }).length, 0);
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("M1 REST + MCP: 权限/状态/长度/文件证据边界、零状态机副作用与 a2a_report 校验", async () => {
  const dir = makeTmpDir("ah-m1-rest-mcp-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: `${LOOPBACK}:0`,
    env: { AH_API_TOKEN: "m1_owner_tok" },
    withDeviceDaemon: false,
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "m1_owner_tok" });
    const l1Res = await owner.post("/api/v1/agents", { id: "leader-1", name: "Leader 1", role: "leader", platform: "generic-http" });
    const w1Res = await owner.post("/api/v1/agents", { id: "worker-1", name: "Worker 1", role: "worker", platform: "generic-http" });
    const w2Res = await owner.post("/api/v1/agents", { id: "worker-2", name: "Worker 2", role: "worker", platform: "generic-http" });

    const leader = new GatewayClient(rt.url, { token: l1Res.token });
    const worker1 = new GatewayClient(rt.url, { token: w1Res.token });
    const worker2 = new GatewayClient(rt.url, { token: w2Res.token });

    // 上传两个文件：一个给任务引用（授权），一个不引用（未授权）
    const allowedFile = (await leader.uploadFile({
      name: "allowed.txt",
      mime: "text/plain",
      buffer: Buffer.from("allowed content"),
    })).file;
    const secretFile = (await owner.uploadFile({
      name: "secret.txt",
      mime: "text/plain",
      buffer: Buffer.from("secret content"),
    })).file;

    const d1 = await leader.post("/api/v1/tasks", {
      to: "worker-1",
      title: "主链路任务",
      text: "请分析问题并上报工作动态",
      attachments: [{ file_id: allowedFile.id }],
    });
    const task1 = d1.tasks[0];

    // 非 working 状态（submitted）上报应被拒绝 409
    await assert.rejects(
      () => worker1.reportActivity(task1.id, { kind: "progress", body: "还未认领" }),
      (err) => err?.status === 409
    );

    // 认领任务进入 working
    const claimed = await worker1.claimTask(task1.id);
    const claimToken = claimed.claim_token || claimed.task?.claim_token;
    assert.ok(claimToken);

    // 记录上报前状态机快照（state、lease_until、updated_at、changed_seq、leader updates）
    const beforeTask = rt.store.getTask(task1.id);
    const beforeSeq = rt.store.currentSeq();
    const beforeUpdates = await leader.get("/api/v1/agents/leader-1/updates?since=0");

    // 越权上报（非目标 worker-2）应被拒绝 403
    await assert.rejects(
      () => worker2.reportActivity(task1.id, { kind: "progress", body: "冒名上报", claimToken }),
      (err) => err?.status === 403
    );

    // 错误 claim_token 应被拒绝 409
    await assert.rejects(
      () => worker1.reportActivity(task1.id, { kind: "progress", body: "旧租约令牌", claimToken: "wrong_claim_tok" }),
      (err) => err?.status === 409
    );

    // 超 2000 字应被拒绝 400
    await assert.rejects(
      () => worker1.reportActivity(task1.id, { kind: "progress", body: "x".repeat(2001), claimToken }),
      (err) => err?.status === 400
    );

    // 引用未授权文件证据应被拒绝 403
    await assert.rejects(
      () =>
        worker1.reportActivity(task1.id, {
          kind: "finding",
          body: "试图窃取未授权文件",
          evidence: [{ type: "file", file_id: secretFile.id }],
          claimToken,
        }),
      (err) => err?.status === 403
    );

    // 合法上报（含已授权文件证据 + dedupe_key）
    const rep1 = await worker1.reportActivity(task1.id, {
      kind: "finding",
      body: "已定位根因：连接池未释放",
      evidence: [{ type: "file", file_id: allowedFile.id, label: "allowed.txt" }],
      dedupe_key: "root-cause-1",
      claimToken,
    });
    assert.equal(rep1.deduplicated, false);
    assert.equal(rep1.activity.kind, "finding");
    assert.equal(rep1.activity.source_type, "agent_self_report");
    assert.equal(rep1.activity.a2a_event.type, "TaskStatusUpdateEvent");
    assert.equal(rep1.activity.a2a_event.final, false);
    assert.equal(rep1.activity.a2a_event.status.state, "working");
    assert.deepEqual(rep1.pending_instructions, []);

    // 验证零编排状态机副作用：state / lease_until / updated_at / seq / leader updates 均完全不变
    const afterTask = rt.store.getTask(task1.id);
    const afterSeq = rt.store.currentSeq();
    const afterUpdates = await leader.get("/api/v1/agents/leader-1/updates?since=0");
    assert.equal(afterTask.state, beforeTask.state);
    assert.equal(afterTask.lease_until, beforeTask.lease_until);
    assert.equal(afterTask.updated_at, beforeTask.updated_at);
    assert.equal(afterSeq, beforeSeq);
    assert.equal(afterUpdates.next_seq, beforeUpdates.next_seq);

    // 另一条独立任务链（验证 chain 隔离）
    const d2 = await leader.post("/api/v1/tasks", {
      to: "worker-2",
      title: "独立链任务",
      text: "独立任务",
    });
    const task2 = d2.tasks[0];
    const claimed2 = await worker2.claimTask(task2.id);
    await worker2.reportActivity(task2.id, {
      kind: "progress",
      body: "另一条链的动态",
      claimToken: claimed2.claim_token || claimed2.task?.claim_token,
    });

    const chain1List = await owner.listTaskActivities(task1.id, { scope: "chain" });
    assert.equal(chain1List.activities.length, 1);
    assert.equal(chain1List.activities[0].body, "已定位根因：连接池未释放");

    // MCP 层校验：worker 可调用 a2a_report 并通过 outputSchema；controller 不可见且调用返回 403
    rt.store.createAgent({ id: "ctl_m1", name: "Controller M1", kind: "controller", role: "leader" });
    const workerOAuth = issueTestOAuthToken(rt.store, { actorId: "worker-1" });
    const ctlOAuth = issueTestOAuthToken(rt.store, { actorId: "ctl_m1" });

    const wTools = await mcpCall(rt.url, workerOAuth, "tools/list", {}, 1);
    assert.ok(wTools.json.result.tools.some((t) => t.name === "a2a_report"));

    const ctlTools = await mcpCall(rt.url, ctlOAuth, "tools/list", {}, 2);
    assert.equal(ctlTools.json.result.tools.some((t) => t.name === "a2a_report"), false);

    const mcpRep = await mcpCall(
      rt.url,
      workerOAuth,
      "tools/call",
      {
        name: "a2a_report",
        arguments: {
          task_id: task1.id,
          kind: "progress",
          text: "通过 MCP 上报阶段进度",
          claim_token: claimToken,
          dedupe_key: "mcp-prog-1",
        },
      },
      3
    );
    assert.equal(mcpRep.status, 200);
    assert.equal(Boolean(mcpRep.json.result.isError), false, JSON.stringify(mcpRep.json.result));
    assert.equal(mcpRep.json.result.structuredContent.ok, true);
    assert.equal(mcpRep.json.result.structuredContent.activity.body, "通过 MCP 上报阶段进度");
    assert.deepEqual(mcpRep.json.result.structuredContent.pending_instructions, []);

    const ctlRep = await mcpCall(
      rt.url,
      ctlOAuth,
      "tools/call",
      {
        name: "a2a_report",
        arguments: { task_id: task1.id, body: "控制端越权上报" },
      },
      4
    );
    assert.equal(ctlRep.json.result.isError, true);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("M1 DeviceDaemon Loopback + WarmWorkerPool 隔离 + ah report 客户端脱敏与容错", async () => {
  const dir = makeTmpDir("ah-m1-daemon-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: `${LOOPBACK}:0`,
    env: { AH_API_TOKEN: "m1_daemon_owner" },
    withDeviceDaemon: false,
  });
  let daemon = null;
  try {
    const owner = new GatewayClient(rt.url, { token: "m1_daemon_owner" });
    const devRes = await owner.post("/api/v1/devices", { id: "mac-m1", name: "Mac M1" });
    const devClient = new GatewayClient(rt.url, { token: devRes.token });

    const seenColdEnvs = [];
    const capturedReportUrls = [];
    const capturedReportTokens = [];

    const mockRunner = async (_cmd, _stdin, _timeoutSec, _cwd, env) => {
      seenColdEnvs.push({ ...env });
      capturedReportUrls.push(env.AH_REPORT_URL);
      capturedReportTokens.push(env.AH_REPORT_TOKEN);

      // 模拟冷执行子进程异步调用 `ah report` 上报包含敏感字样的关键发现（避免 spawnSync 阻塞同进程 Loopback HTTP）
      await execFileAsync(
        process.execPath,
        [
          AH,
          "report",
          "--finding",
          "--dedupe",
          "cli-step-1",
          "命中凭据 ah_owner_secret12345678 与 sk-proj-abcdefghijklmnop 需脱敏",
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            AH_REPORT_URL: env.AH_REPORT_URL,
            AH_REPORT_TOKEN: env.AH_REPORT_TOKEN,
          },
        }
      );
      return { code: 0, stdout: "cold task done", stderr: "", timedOut: false, aborted: false };
    };

    const daemonCfgDir = makeTmpDir("ah-m1-daemon-cfg-");
    try {
      fs.writeFileSync(
        path.join(daemonCfgDir, "workers.json"),
        JSON.stringify([
          {
            key: "echo-cli",
            name: "Echo CLI",
            command: "echo ok",
            kind: "cli",
            enabled: true,
          },
          {
            key: "claude-warm",
            name: "Claude Warm",
            command: "claude -p --output-format stream-json",
            platform: "claude",
            warm_protocol: "claude-stream-json",
            kind: "cli",
            enabled: true,
          },
        ])
      );
      daemon = new DeviceDaemon({
        client: devClient,
        deviceId: "mac-m1",
        deviceName: "Mac M1",
        configDir: daemonCfgDir,
        runner: mockRunner,
        pollIntervalMs: 50,
        logger: { info() {}, warn() {}, error() {}, debug() {} },
      });

      await daemon.syncNow();
      const echoAgent = rt.store.listAgents().find((a) => a.device_id === "mac-m1" && a.worker_key === "echo-cli");
      assert.ok(echoAgent, "syncNow 应注册 echo-cli worker");

      // 派发两个冷执行任务，验证单实例 Loopback 端口复用、claim_token 不外泄、任务结束立即吊销
      const t1 = (await owner.post("/api/v1/tasks", { to: echoAgent.id, title: "冷任务1", text: "run 1" })).tasks[0];
      const claimed1 = await devClient.post("/api/v1/tasks/claim", { device_id: "mac-m1", agent_ids: [echoAgent.id] });
      assert.equal(claimed1.task.id, t1.id);
      await daemon.executeTask(claimed1.task);

      assert.equal(seenColdEnvs.length, 1);
      assert.ok(capturedReportUrls[0].startsWith(`http://${LOOPBACK}:`));
      assert.ok(capturedReportTokens[0].startsWith("ah_rpt_"));
      // 严禁暴露真实 claim_token
      for (const [k, v] of Object.entries(seenColdEnvs[0])) {
        assert.notEqual(String(v), String(claimed1.task.claim_token), `env ${k} 不得包含 claim_token`);
      }

      // 任务结束后原 reportToken 应立即吊销返回 401
      const revokedResp = await fetch(capturedReportUrls[0], {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${capturedReportTokens[0]}`,
        },
        body: JSON.stringify({ kind: "progress", body: "任务结束后继续上报" }),
      });
      assert.equal(revokedResp.status, 401);

      // 验证 CLI 上报内容已在客户端脱敏后落库
      const list1 = await owner.listTaskActivities(t1.id, { scope: "task" });
      assert.equal(list1.activities.length, 1);
      assert.equal(list1.activities[0].kind, "finding");
      assert.equal(list1.activities[0].body.includes("ah_owner_secret12345678"), false);
      assert.equal(list1.activities[0].body.includes("sk-proj-abcdefghijklmnop"), false);
      assert.ok(list1.activities[0].body.includes("[REDACTED]"));

      // 第二个冷任务应复用同一单实例 Loopback 端口
      const t2 = (await owner.post("/api/v1/tasks", { to: echoAgent.id, title: "冷任务2", text: "run 2" })).tasks[0];
      const claimed2 = await devClient.post("/api/v1/tasks/claim", { device_id: "mac-m1", agent_ids: [echoAgent.id] });
      await daemon.executeTask(claimed2.task);
      assert.equal(capturedReportUrls[1], capturedReportUrls[0], "同一 DeviceDaemon 应复用单实例 Loopback 端口");
      assert.notEqual(capturedReportTokens[1], capturedReportTokens[0], "每个任务应颁发独立短效 reportToken");

      // 验证 WarmWorkerPool 路径绝不注入 AH_REPORT_TOKEN / AH_REPORT_URL
      let warmSeenEnv = null;
      daemon.runner = (await import("../src/core/proc.mjs")).runDetachedCommand;
      daemon.warmPool = {
        enabled: true,
        execute: async ({ env }) => {
          warmSeenEnv = { ...env };
          return { code: 0, stdout: "warm ok", stderr: "", timedOut: false, aborted: false, warm: true };
        },
        stopAll: async () => {},
      };
      const warmAgent = rt.store.listAgents().find((a) => a.device_id === "mac-m1" && a.worker_key === "claude-warm");
      assert.ok(warmAgent, "syncNow 应注册 claude-warm worker");
      const tWarm = (await owner.post("/api/v1/tasks", { to: warmAgent.id, title: "热池任务", text: "run warm" })).tasks[0];
      const claimedWarm = await devClient.post("/api/v1/tasks/claim", { device_id: "mac-m1", agent_ids: [warmAgent.id] });
      await daemon.executeTask(claimedWarm.task);
      assert.ok(warmSeenEnv, "应走 WarmWorkerPool 分支");
      assert.equal(warmSeenEnv.AH_REPORT_TOKEN, undefined, "WarmWorkerPool 绝不注入 AH_REPORT_TOKEN");
      assert.equal(warmSeenEnv.AH_REPORT_URL, undefined, "WarmWorkerPool 绝不注入 AH_REPORT_URL");

      // 验证 ah report 各种异常场景均退出码 0（不阻断主任务）
      const noEnv = spawnSync(process.execPath, [AH, "report", "无环境变量"], {
        encoding: "utf8",
        env: { PATH: process.env.PATH },
      });
      assert.equal(noEnv.status, 0);
      assert.match(noEnv.stderr, /警告/);

      const tooLong = spawnSync(process.execPath, [AH, "report", "a".repeat(2001)], {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          AH_REPORT_URL: capturedReportUrls[0],
          AH_REPORT_TOKEN: "ah_rpt_dummy",
        },
      });
      assert.equal(tooLong.status, 0);
      assert.match(tooLong.stderr, /2000/);

      // 模拟代理返回 500：仍应 exit 0
      const errSrv = http.createServer((_req, res) => {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, message: "boom" }));
      });
      await new Promise((r) => errSrv.listen(0, LOOPBACK, r));
      const errPort = errSrv.address().port;
      try {
        const errRes = await execFileAsync(process.execPath, [AH, "report", "后端报错测试"], {
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            AH_REPORT_URL: `http://${LOOPBACK}:${errPort}/report`,
            AH_REPORT_TOKEN: "ah_rpt_dummy",
          },
        });
        assert.match(errRes.stderr, /不阻断主任务/);
      } finally {
        await new Promise((r) => errSrv.close(r));
      }

      await daemon.stop({ graceMs: 200 });
      daemon = null;
    } finally {
      fs.rmSync(daemonCfgDir, { recursive: true, force: true });
    }
  } finally {
    if (daemon) await daemon.stop({ graceMs: 100 });
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("M1 缺陷回归：Web 渲染 / 链视图游标 / 非字符串 body / 证据控制字符 / 带引号脱敏 / 代理 JSON null", async () => {
  // 1-3) Web 渲染：actor_id、ISO created_at、{type:"link", ref:"https://..."} 链接与 file 证据
  const vm = await import("node:vm");
  const threadsSrc = fs.readFileSync(path.resolve(path.dirname(AH), "../src/web/views/threads.js"), "utf8");
  const startIdx = threadsSrc.indexOf("function isSafeHttpUrl(");
  const endIdx = threadsSrc.indexOf("function renderActivitiesSection(");
  assert.ok(startIdx > 0 && endIdx > startIdx, "应能定位 threads.js 活动渲染函数");
  const snippet = threadsSrc.slice(startIdx, endIdx);
  const ctx = vm.createContext({
    URL,
    escapeHtml: (s) =>
      String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;"),
    agentDisplayName,
    formatRelativeTime: (ms) => {
      assert.equal(typeof ms, "number", "formatRelativeTime 必须收到数值毫秒");
      assert.ok(Number.isFinite(ms), "formatRelativeTime 毫秒数必须有限");
      return "刚刚";
    },
    formatDateTime: (ms) => {
      assert.equal(typeof ms, "number", "formatDateTime 必须收到数值毫秒");
      assert.ok(Number.isFinite(ms), "formatDateTime 毫秒数必须有限");
      return new Date(ms).toISOString();
    },
  });
  vm.runInContext(`${snippet}\nthis.__exports = { isSafeHttpUrl, parseActivityTimeMs, renderActivityEvidence, renderActivityItem };`, ctx);
  const { renderActivityItem } = ctx.__exports;
  const agentMap = new Map([["worker-alpha", { id: "worker-alpha", name: "Alpha 执行者" }]]);
  const safeHref = ["https", "://", "example.invalid", "/pr/188"].join("");
  const html = renderActivityItem(
    {
      id: 1,
      task_id: "task_demo",
      actor_id: "worker-alpha",
      kind: "finding",
      body: "发现根因",
      created_at: "2026-12-17T03:44:57.907Z",
      evidence: [
        { type: "link", ref: safeHref, label: "PR #188" },
        { type: "file", uri: "hub://files/file_abc", label: "log.txt" },
        { type: "link", ref: "java\tscript:alert(1)", label: "bad" },
      ],
    },
    agentMap,
  );
  assert.ok(html.includes("Alpha 执行者"), "Web 应读取 actor_id 渲染真实执行人");
  assert.ok(!html.includes("未知成员"), "Web 不应退化为未知成员");
  assert.ok(!html.includes("[object Map]"), "Web 不应把 Map 对象渲染为 [object Map]");
  const sysHtml = renderActivityItem(
    {
      id: 2,
      task_id: "task_demo",
      actor_id: "system",
      kind: "system",
      source_type: "system",
      body: "租约已回收",
      created_at: "2026-12-17T03:44:58.000Z",
    },
    agentMap,
  );
  assert.ok(sysHtml.includes("Hub 系统"), "系统事件应显示 Hub 系统");
  assert.ok(!sysHtml.includes("[object Map]"), "系统事件不应显示 [object Map]");
  assert.ok(html.includes("刚刚") && html.includes("2026-12-17T03:44:57.907Z"), "Web 应正确解析 ISO 时间");
  assert.ok(!html.includes("NaN") && !html.includes("Invalid Date"), "Web 时间不应出现 NaN 或 Invalid Date");
  assert.ok(html.includes(`href="${safeHref}"`), "Web 应将 {type:'link', ref} 渲染为可点击链接");
  assert.ok(html.includes('href="/api/v1/files/file_abc"'), "Web 应支持从 file.uri 解析文件链接");
  assert.ok(!html.includes("javascript:"), "Web 不应对非法协议渲染链接");

  // 4, 5, 7, 8) Hub + Loopback 代理回归
  const dir = makeTmpDir("ah-m1-reg-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: `${LOOPBACK}:0`,
    env: { AH_API_TOKEN: "m1_reg_owner" },
    withDeviceDaemon: false,
  });
  let daemon = null;
  try {
    const owner = new GatewayClient(rt.url, { token: "m1_reg_owner" });
    await owner.post("/api/v1/agents", { id: "reg-leader", name: "Reg Leader", role: "leader", platform: "generic-http" });
    const regA = await owner.post("/api/v1/agents", { id: "reg-worker-a", name: "Reg Worker A", role: "worker", platform: "generic-http" });
    const regB = await owner.post("/api/v1/agents", { id: "reg-worker-b", name: "Reg Worker B", role: "worker", platform: "generic-http" });
    const clientA = new GatewayClient(rt.url, { token: regA.token });
    const clientB = new GatewayClient(rt.url, { token: regB.token });

    // 构建同一任务链：root -> childA (worker A), childB (worker B)
    const rootTask = (await owner.post("/api/v1/tasks", { to: "reg-leader", title: "Root Chain", text: "root" })).tasks[0];
    const childA = (
      await owner.post("/api/v1/tasks", {
        to: "reg-worker-a",
        parent_task_id: rootTask.id,
        context_id: rootTask.context_id,
        title: "Child A",
        text: "work A",
      })
    ).tasks[0];
    const childB = (
      await owner.post("/api/v1/tasks", {
        to: "reg-worker-b",
        parent_task_id: rootTask.id,
        context_id: rootTask.context_id,
        title: "Child B",
        text: "work B",
      })
    ).tasks[0];

    const claimA = await clientA.claimTask(childA.id);
    const claimB = await clientB.claimTask(childB.id);
    const tokenA = claimA.claim_token || claimA.task?.claim_token;
    const tokenB = claimB.claim_token || claimB.task?.claim_token;

    // 4) 链视图游标不卡死：A 先写 4 条，B 再写 2 条，B 以 limit=2 读链视图应直接拿到自己的 2 条
    for (let i = 1; i <= 4; i++) {
      await clientA.reportActivity(childA.id, {
        claimToken: tokenA,
        body: `A 进度 ${i}`,
      });
    }
    for (let i = 1; i <= 2; i++) {
      await clientB.reportActivity(childB.id, {
        claimToken: tokenB,
        body: `B 进度 ${i}`,
      });
    }
    const page1 = await clientB.get(`/api/v1/tasks/${childB.id}/activities?scope=chain&limit=2`);
    assert.equal(page1.activities.length, 2, "Worker B 应跳过 A 的 4 条不可读记录并读到自己的 2 条");
    assert.deepEqual(
      page1.activities.map((x) => x.body),
      ["B 进度 1", "B 进度 2"],
    );
    assert.ok(page1.next_after_id > 0, "next_after_id 应前进");

    // A 再追加 2 条不可读记录，B 从 page1.next_after_id 续读，游标仍应推进而不卡死
    const a5 = await clientA.reportActivity(childA.id, {
      claimToken: tokenA,
      body: "A 进度 5",
    });
    const a6 = await clientA.reportActivity(childA.id, {
      claimToken: tokenA,
      body: "A 进度 6",
    });
    const page2 = await clientB.get(`/api/v1/tasks/${childB.id}/activities?scope=chain&limit=2&after_id=${page1.next_after_id}`);
    assert.equal(page2.activities.length, 0);
    assert.equal(page2.next_after_id, a6.activity.id, "末尾全为不可读记录时游标应推进到最新扫描位置");
    assert.ok(a5.activity.id < a6.activity.id);

    // 5) 非字符串 body 必须返回 400（禁止存成 "[object Object]"）
    for (const badBody of [{ a: 1 }, [1, 2], 12345, true]) {
      const r = await fetch(`${rt.url}/api/v1/tasks/${childB.id}/activities`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${regB.token}`,
        },
        body: JSON.stringify({ claim_token: tokenB, body: badBody }),
      });
      assert.equal(r.status, 400, `非字符串 body (${JSON.stringify(badBody)}) 应返回 400`);
    }

    // 7) 证据协议控制字符绕过 & 非 http/https 链接必须返回 400
    const badFtp = ["ftp", "://", "example.invalid/a"].join("");
    for (const badEv of [
      [{ type: "link", ref: "java\tscript:alert(1)" }],
      ["java\nscript:alert(1)"],
      ["java\rscript:alert(1)"],
      [{ type: "url", ref: badFtp }],
    ]) {
      const r = await fetch(`${rt.url}/api/v1/tasks/${childB.id}/activities`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${regB.token}`,
        },
        body: JSON.stringify({ claim_token: tokenB, body: "ev test", evidence: badEv }),
      });
      assert.equal(r.status, 400, `非法证据 (${JSON.stringify(badEv)}) 应返回 400`);
    }

    // 6) ah report 对带引号密钥、JWT、Slack 令牌脱敏
    let capturedBody = "";
    const capSrv = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        capturedBody = parsed.body || "";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise((r) => capSrv.listen(0, LOOPBACK, r));
    const capPort = capSrv.address().port;
    try {
      const jwtSample = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
      const slackSample = "xoxb-1234567890-abcdef123456";
      const rawMsg = `api_key: "supersecret123" {"password": "it's-a-secret-pw"} password = "pa'ss-word-123" token: 'say "hi" secret-123' ${slackSample} ${jwtSample}`;
      await execFileAsync(process.execPath, [AH, "report", rawMsg], {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          AH_REPORT_URL: `http://${LOOPBACK}:${capPort}/report`,
          AH_REPORT_TOKEN: "ah_rpt_dummy",
        },
      });
      for (const secret of ["supersecret123", "it's-a-secret-pw", "pa'ss-word-123", 'say "hi" secret-123', slackSample, jwtSample]) {
        assert.ok(!capturedBody.includes(secret), `敏感值不应原样上报: ${secret}`);
      }
      assert.ok(capturedBody.includes("[REDACTED]"), "脱敏后应包含 [REDACTED]");
    } finally {
      await new Promise((r) => capSrv.close(r));
    }

    // 8) 本机代理收到 JSON null 或数组请求体返回 400 且不泄露内部错误栈
    const daemonCfgDir = makeTmpDir("a2a-m1-reg-daemon-");
    try {
      daemon = new DeviceDaemon({
        client: clientB,
        configDir: daemonCfgDir,
        deviceId: "reg-dev",
        deviceName: "Reg Dev",
        logger: { info() {}, warn() {}, error() {}, debug() {} },
      });
      const reportUrl = await daemon._ensureReportServer();
      const reportToken = daemon._issueReportToken({
        taskId: childB.id,
        agentId: "reg-worker-b",
        claimToken: tokenB,
      });
      for (const rawJson of ["null", "[1,2,3]", '"hello"', "123"]) {
        const resp = await fetch(reportUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${reportToken}`,
          },
          body: rawJson,
        });
        const data = await resp.json();
        assert.equal(resp.status, 400, `代理收到 ${rawJson} 应返回 400`);
        assert.equal(data.error, "invalid_json");
        assert.ok(!String(data.message || "").includes("Cannot read properties"), "不应泄露内部 TypeError 文案");
      }
      await daemon.stop({ graceMs: 200 });
      daemon = null;
    } finally {
      fs.rmSync(daemonCfgDir, { recursive: true, force: true });
    }
  } finally {
    if (daemon) await daemon.stop({ graceMs: 100 });
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
