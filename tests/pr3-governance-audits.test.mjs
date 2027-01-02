import { verifiedClaim } from "./claim-fixture.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { activeTaskFiles } from "../src/core/active-task.mjs";
import { HubStore } from "../src/store/db.mjs";

function makeTempDir(prefix = "ah-pr3-audit-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeWorkersJson(configDir, workers) {
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, "workers.json"), JSON.stringify(workers, null, 2), "utf8");
}

function explainDetails(db, sql, ...params) {
  return db
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...params)
    .map((r) => String(r.detail || ""));
}

test("PR3-Audit-1: 新建 HubStore 不再创建 idx_tasks_schedule_only，且 5 类定时查询 100% 命中部分/组合索引", () => {
  const dir = makeTempDir("ah-pr3-idx-");
  try {
    const store = new HubStore(path.join(dir, "hub.db"));
    store.createAgent({ id: "dev-a--codex", kind: "worker", name: "Codex" });

    // 插入普通任务与定时任务（贴近真实低占比定时任务分布）并更新统计信息
    for (let i = 0; i < 100; i += 1) {
      const isSched = i % 10 === 0;
      store.db
        .prepare(
          `INSERT INTO tasks (
             id, context_id, from_node, to_agent_id, title, input_text,
             state, source, schedule_id, created_at, updated_at, changed_seq
           ) VALUES (?, ?, 'owner', 'dev-a--codex', ?, 'body', ?, ?, ?, ?, ?, ?)`
        )
        .run(
          `tsk_${i}`,
          `ctx_${i % 5}`,
          `task ${i}`,
          i % 4 === 0 ? "failed" : "completed",
          isSched ? "schedule" : "direct",
          isSched ? `sched_${(i / 10) % 2}` : null,
          1000 + i,
          1000 + i,
          i + 1
        );
    }
    store.db.exec("ANALYZE");

    const indexes = new Set(
      store.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'tasks'")
        .all()
        .map((r) => String(r.name))
    );
    assert.equal(indexes.has("idx_tasks_schedule_only"), false, "不应再创建全表重复索引 idx_tasks_schedule_only");
    assert.equal(indexes.has("idx_tasks_schedule_recent"), true, "应保留部分索引 idx_tasks_schedule_recent");
    assert.equal(indexes.has("idx_tasks_schedule"), true, "应保留组合索引 idx_tasks_schedule");

    const queries = [
      {
        name: "单 schedule_id 按时间倒序查询 (listTasks)",
        sql: "SELECT * FROM tasks WHERE schedule_id = ? ORDER BY created_at DESC LIMIT 20",
        params: ["sched_0"],
      },
      {
        name: "全网定时任务近期窗口查询 (listRecentScheduleTasks 全局)",
        sql: `SELECT id, ROW_NUMBER() OVER (PARTITION BY to_agent_id, schedule_id ORDER BY created_at DESC) AS rn
              FROM tasks WHERE schedule_id IS NOT NULL`,
        params: [],
      },
      {
        name: "单 Agent 定时任务近期窗口查询 (listRecentScheduleTasks 按 Agent)",
        sql: `SELECT id, ROW_NUMBER() OVER (PARTITION BY to_agent_id, schedule_id ORDER BY created_at DESC) AS rn
              FROM tasks WHERE schedule_id IS NOT NULL AND to_agent_id = ?`,
        params: ["dev-a--codex"],
      },
      {
        name: "多 schedule_id IN 聚合窗口查询 (listRecentTasksByScheduleIds)",
        sql: `SELECT id, ROW_NUMBER() OVER (PARTITION BY schedule_id ORDER BY created_at DESC, id DESC) AS rn
              FROM tasks WHERE schedule_id IN (?, ?)`,
        params: ["sched_0", "sched_1"],
      },
      {
        name: "同上下文/同 schedule_id 未解决失败 sibling 检查 (hasFailedScheduleSiblingTask)",
        sql: `SELECT id, state FROM tasks
              WHERE schedule_id = ? AND context_id = ?
                AND state IN ('failed', 'rejected', 'canceled')
                AND resolved_at IS NULL
              LIMIT 1`,
        params: ["sched_0", "ctx_0"],
      },
    ];

    for (const q of queries) {
      const details = explainDetails(store.db, q.sql, ...q.params);
      const joined = details.join(" | ");
      assert.equal(
        /\bSCAN\s+tasks(?!\s+USING\s+(?:COVERING\s+)?INDEX\b)/i.test(joined),
        false,
        `${q.name} 不得退化为全表扫描 SCAN tasks: ${joined}`
      );
      assert.ok(
        joined.includes("idx_tasks_schedule_recent") || joined.includes("idx_tasks_schedule"),
        `${q.name} 必须命中 idx_tasks_schedule_recent 或 idx_tasks_schedule: ${joined}`
      );
    }

    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("PR3-Audit-2: 终态回执遭遇持续 502 重试耗尽时不误标 failed、不泄漏槽位并记录明确警告", async () => {
  const dir = makeTempDir("ah-pr3-502-");
  const devDir = path.join(dir, "device");
  const homeDir = path.join(dir, "home");
  const wsDir = path.join(dir, "ws");
  fs.mkdirSync(devDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });

  let completeCalls = 0;
  let failCalls = 0;
  let pollCount = 0;

  const taskPayload = {
    id: "tsk_pr3_502",
    context_id: "ctx_pr3_502",
    to_agent_id: "box-pr3--node-worker",
    claim_token: "ct_pr3_502",
    title: "PR3 502 exhaust audit",
    input_text: "run node command",
    messages: [{ role: "user", kind: "instruction", body: "run node command" }],
    params: {},
  };

  const server = http.createServer((req, res) => {
    const urlPath = new URL(req.url, "http://127.0.0.1").pathname;
    req.resume();
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      if (req.method === "POST" && urlPath === "/api/v1/devices/box-pr3/sync") {
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === "GET" && urlPath === "/api/v1/devices/box-pr3/poll") {
        pollCount += 1;
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            seq: 1,
            tasks: pollCount === 1 ? [taskPayload] : [],
          })
        );
        return;
      }
      if (req.method === "POST" && urlPath === `/api/v1/tasks/${taskPayload.id}/claim`) {
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: true, task: taskPayload }));
        return;
      }
      if (req.method === "POST" && urlPath === `/api/v1/tasks/${taskPayload.id}/heartbeat`) {
        res.statusCode = 200;
        res.end(JSON.stringify(verifiedClaim(taskPayload.id)));
        return;
      }
      if (req.method === "POST" && urlPath === `/api/v1/tasks/${taskPayload.id}/complete`) {
        completeCalls += 1;
        res.statusCode = 502;
        res.end(JSON.stringify({ error: "bad_gateway", message: "Application failed to respond" }));
        return;
      }
      if (req.method === "POST" && urlPath === `/api/v1/tasks/${taskPayload.id}/fail`) {
        failCalls += 1;
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not_found", path: urlPath }));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const hubUrl = `http://127.0.0.1:${port}`;

  const warnings = [];
  const workerCmd = `${JSON.stringify(process.execPath)} -e "console.log('work-done')"`;
  writeWorkersJson(devDir, [
    {
      key: "node-worker",
      name: "Node Worker",
      platform: "generic",
      command: workerCmd,
      cwd: wsDir,
      approval_policy: "never",
      enabled: true,
    },
  ]);

  // 使用 node:http 直连本机环回 Mock Hub，彻底绕开 NODE_USE_ENV_PROXY=1 + HTTP_PROXY 全局代理注入
  const directFetch = (url, init = {}) =>
    new Promise((resolve, reject) => {
      const target = new URL(url);
      const req = http.request(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port,
          path: `${target.pathname}${target.search}`,
          method: init.method || "GET",
          headers: init.headers || {},
          agent: false,
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            resolve({
              ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300,
              status: res.statusCode || 0,
              headers: {
                get: (k) => {
                  const v = res.headers[String(k || "").toLowerCase()];
                  return Array.isArray(v) ? v.join(", ") : v ?? null;
                },
              },
              text: async () => text,
              json: async () => JSON.parse(text || "null"),
            });
          });
        }
      );
      if (init.signal) {
        if (init.signal.aborted) {
          req.destroy(init.signal.reason || new Error("aborted"));
          return;
        }
        const onAbort = () => req.destroy(init.signal.reason || new Error("aborted"));
        init.signal.addEventListener("abort", onAbort, { once: true });
        req.once("close", () => init.signal.removeEventListener("abort", onAbort));
      }
      req.on("error", reject);
      if (init.body !== undefined && init.body !== null) {
        req.write(typeof init.body === "string" || Buffer.isBuffer(init.body) ? init.body : String(init.body));
      }
      req.end();
    });
  const client = new GatewayClient(hubUrl, {
    token: "tok-pr3",
    fetchFn: directFetch,
    transientRetryDelaysMs: [10, 10],
    heartbeatRetryDelaysMs: [5],
  });

  const daemon = new DeviceDaemon({
    configDir: devDir,
    deviceId: "box-pr3",
    hubUrl,
    token: "tok-pr3",
    client,
    homeDir,
    pollTimeoutSec: 1,
    modelProbeIntervalMs: 0,
    configWatchIntervalMs: 0,
    manageLocalRetention: false,
    logger: {
      info() {},
      warn(msg) {
        warnings.push(String(msg));
      },
      error() {},
    },
  });

  try {
    const started = await daemon.runOnce();
    assert.equal(started, 1, "应成功认领并启动 1 个真实命令任务");

    await Promise.allSettled([...daemon._activeTasks.values()]);
    assert.equal(daemon._activeTasks.size, 0, "任务执行完毕后不得泄漏 _activeTasks 槽位");
    assert.equal(completeCalls, 3, "complete 应经历 1 次首试 + 2 次瞬断退避重试共 3 次尝试");
    assert.equal(failCalls, 0, "502 重试耗尽绝不允许反手调用 fail(retryable: false)");
    assert.equal(
      fs.existsSync(activeTaskFiles(devDir, taskPayload.id).receiptPath),
      false,
      "回执未送达时不应误写 hub-receipt.ok"
    );
    assert.ok(
      warnings.some((w) => w.includes("终态回执因网关瞬断未送达，不误标为 failed，等待租约回收")),
      `应记录终态回执未送达保护警告，实际 warnings=${JSON.stringify(warnings)}`
    );

    const runsDir = path.join(devDir, "runs");
    const runSubdirs = fs.existsSync(runsDir) ? fs.readdirSync(runsDir) : [];
    assert.ok(runSubdirs.length >= 1, "应落盘任务运行目录");
    const stdoutLog = fs.readFileSync(path.join(runsDir, runSubdirs[0], "stdout.log"), "utf8");
    assert.ok(stdoutLog.includes("work-done"), "真实子进程命令应实际执行并产出 work-done");
  } finally {
    await daemon.stop().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("PR3-Audit-3: 失败 Worker 探测按指数退避跳过窗口期重复调用，且达阈值时仅告警 1 次不刷屏", async () => {
  const dir = makeTempDir("ah-pr3-probe-");
  const devDir = path.join(dir, "device");
  const homeDir = path.join(dir, "home");
  fs.mkdirSync(devDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  writeWorkersJson(devDir, [
    {
      key: "cursor",
      name: "Cursor",
      platform: "cursor",
      command: "mock-cursor {prompt}",
      enabled: true,
    },
  ]);

  let probeCalls = 0;
  const warnings = [];
  const daemon = new DeviceDaemon({
    configDir: devDir,
    deviceId: "box-probe-pr3",
    hubUrl: "http://127.0.0.1:9",
    homeDir,
    validateWorker: null,
    modelProbeIntervalMs: 0,
    configWatchIntervalMs: 0,
    manageLocalRetention: false,
    probeDegradeThreshold: 3,
    probeBackoffScheduleMs: [60_000, 120_000],
    probeModelsFn: async () => {
      probeCalls += 1;
      return { models: [], model_catalog: [], detected_model: "", authoritative: false };
    },
    client: {
      async syncDevice() {
        return { ok: true };
      },
    },
    logger: {
      info() {},
      warn(msg) {
        warnings.push(String(msg));
      },
      error() {},
    },
  });

  try {
    // 第 1 次周期探测失败：记录第 1 次失败并进入 60s 退避窗口，尚未达到阈值 3
    await daemon.refreshCapabilities({ reason: "periodic" });
    assert.equal(probeCalls, 1);
    assert.equal(daemon._probeFailCounts.get("cursor"), 1);
    assert.equal(warnings.length, 0);

    // 退避窗口内连续周期探测必须跳过，不重复触发实际探针调用
    await daemon.refreshCapabilities({ reason: "periodic" });
    await daemon.refreshCapabilities({ reason: "periodic" });
    assert.equal(probeCalls, 1, "退避窗口内周期探测必须被抑制");

    // 第 2 次显式触发失败：仍未达到阈值 3，不告警
    await daemon.refreshCapabilities({ reason: "manual" });
    assert.equal(probeCalls, 2);
    assert.equal(daemon._probeFailCounts.get("cursor"), 2);
    assert.equal(warnings.length, 0);

    // 第 3 次失败：达到 probeDegradeThreshold=3，输出 1 次告警
    await daemon.refreshCapabilities({ reason: "manual" });
    assert.equal(probeCalls, 3);
    assert.equal(daemon._probeFailCounts.get("cursor"), 3);
    assert.equal(warnings.length, 1, "达到阈值时应仅输出 1 次降级退避告警");
    assert.ok(warnings[0].includes("连续 3 次探测模型目录失败"));

    // 后续再次失败与退避窗口内周期探测：绝不重复刷屏告警
    await daemon.refreshCapabilities({ reason: "manual" });
    await daemon.refreshCapabilities({ reason: "periodic" });
    assert.equal(probeCalls, 4, "manual 触发第 4 次，随后的 periodic 应被退避窗口跳过");
    assert.equal(daemon._probeFailCounts.get("cursor"), 4);
    assert.equal(warnings.length, 1, "同一退避周期内不得重复刷屏告警");
  } finally {
    await daemon.stop().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
