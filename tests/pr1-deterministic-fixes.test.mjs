import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { AgentDaemon } from "../src/client/agent-daemon.mjs";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { TaskService } from "../src/core/task-service.mjs";
import { HubStore } from "../src/store/db.mjs";
import { ensurePhase7Indexes } from "../src/store/schema.mjs";
import { renderResultStep } from "../src/web/components/add-modal.js";

function makeTempDir(prefix = "ah-pr1-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMemoryLogger() {
  const entries = [];
  const push = (level, args) => {
    entries.push({ level, text: args.map((a) => String(a)).join(" ") });
  };
  return {
    entries,
    log: (...args) => push("log", args),
    info: (...args) => push("info", args),
    warn: (...args) => push("warn", args),
    error: (...args) => push("error", args),
  };
}

function listPhase7Indexes(db) {
  return db
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'index'
         AND name IN (
           'idx_messages_task_kind',
           'idx_messages_request_id',
           'idx_tasks_from_source_state',
           'idx_tasks_unresolved_failed'
         )
       ORDER BY name`
    )
    .all()
    .map((r) => r.name);
}

test("ensurePhase7Indexes: 缺索引老库清洗坏 JSON、补齐单条缺失索引，且全量存在时冷启动 0 次 UPDATE messages", () => {
  const dir = makeTempDir("ah-pr1-idx-");
  const dbPath = path.join(dir, "hub.db");
  let store = null;
  try {
    // 1. 先创建标准库并写入一条正常任务，随后移除全部 4 条 Phase 7 索引模拟老库，再写入坏 JSON 消息
    store = new HubStore(dbPath);
    const now = Date.now();
    store.db
      .prepare(
        `INSERT INTO tasks (id, context_id, title, from_node, to_agent_id, source, state, input_text, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run("tsk_1", "ctx_1", "t", "owner", "w1", "manual", "submitted", "hi", now, now);
    store.close();
    store = null;

    // 2. 删除全部 4 条 Phase 7 索引模拟老库升级并写入坏 JSON，再次打开 HubStore 应清洗坏 JSON 并补齐全部 4 条索引
    const rawDb = new DatabaseSync(dbPath);
    for (const idx of [
      "idx_messages_task_kind",
      "idx_messages_request_id",
      "idx_tasks_from_source_state",
      "idx_tasks_unresolved_failed",
    ]) {
      rawDb.exec(`DROP INDEX IF EXISTS ${idx};`);
    }
    rawDb
      .prepare(
        `INSERT INTO messages (task_id, context_id, from_node, kind, body, data_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run("tsk_1", "ctx_1", "owner", "dispatch", "hi", "{not-valid-json", now);
    rawDb.close();

    store = new HubStore(dbPath);
    assert.deepEqual(listPhase7Indexes(store.db), [
      "idx_messages_request_id",
      "idx_messages_task_kind",
      "idx_tasks_from_source_state",
      "idx_tasks_unresolved_failed",
    ]);
    const cleanedRow = store.db.prepare("SELECT data_json FROM messages WHERE task_id = 'tsk_1'").get();
    assert.equal(cleanedRow.data_json, "{}", "缺 idx_messages_request_id 时应把坏 JSON 清洗为 {}");
    store.close();
    store = null;

    // 3. 仅缺单条非 JSON 索引（idx_messages_task_kind 或 idx_tasks_from_source_state）时仍能精准补齐
    for (const singleIdx of ["idx_messages_task_kind", "idx_tasks_from_source_state"]) {
      const dbEdit = new DatabaseSync(dbPath);
      dbEdit.exec(`DROP INDEX IF EXISTS ${singleIdx};`);
      // 插入一个临时触发器确认仅缺非 JSON 索引时不会触发 UPDATE messages 全表扫描
      dbEdit.exec("CREATE TABLE IF NOT EXISTS _msg_update_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, msg_id INTEGER);");
      dbEdit.exec("DELETE FROM _msg_update_audit;");
      dbEdit.exec(
        "CREATE TRIGGER IF NOT EXISTS _trg_msg_update AFTER UPDATE ON messages BEGIN INSERT INTO _msg_update_audit (msg_id) VALUES (NEW.id); END;"
      );
      dbEdit.close();

      store = new HubStore(dbPath);
      assert.ok(listPhase7Indexes(store.db).includes(singleIdx), `仅缺失 ${singleIdx} 时应补齐该索引`);
      const hits = store.db.prepare("SELECT COUNT(*) AS cnt FROM _msg_update_audit").get();
      assert.equal(hits.cnt, 0, `仅缺失 ${singleIdx} 时不应执行 UPDATE messages`);
      store.close();
      store = null;
    }

    // 4. 4 条索引全部已存在时，二次打开 new HubStore() 必须 0 次 UPDATE messages 且直接早退
    const auditDb = new DatabaseSync(dbPath);
    auditDb.exec("DELETE FROM _msg_update_audit;");
    auditDb.close();

    store = new HubStore(dbPath);
    const hitsAfterWarmStart = store.db.prepare("SELECT COUNT(*) AS cnt FROM _msg_update_audit").get();
    assert.equal(hitsAfterWarmStart.cnt, 0, "全部 Phase 7 索引已存在时冷启动应 0 次 UPDATE messages");

    // 校验 ensurePhase7Indexes 直接传入一个伪装 sqlite_master 全绿的轻量 db 不会调用 ANALYZE 或 UPDATE
    const execSqls = [];
    const fakeDb = {
      prepare() {
        return {
          all() {
            return [
              { name: "idx_messages_task_kind" },
              { name: "idx_messages_request_id" },
              { name: "idx_tasks_from_source_state" },
              { name: "idx_tasks_unresolved_failed" },
            ];
          },
        };
      },
      exec(sql) {
        execSqls.push(sql);
      },
    };
    ensurePhase7Indexes(fakeDb);
    assert.equal(execSqls.length, 0, "四条索引全部存在时不应执行任何 UPDATE / CREATE INDEX / ANALYZE");
  } finally {
    store?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("DeviceDaemon: Hub 不可达绝不输出已连接；首次 sync 成功后输出 1 次；断连恢复仅输出 1 次且不刷屏", async () => {
  const dir1 = makeTempDir("ah-pr1-dev-fail-");
  const dir2 = makeTempDir("ah-pr1-dev-ok-");
  try {
    // 场景 A：首次 syncNow 持续失败 -> 绝不输出“已连接”
    const logFail = makeMemoryLogger();
    let syncAttemptsFail = 0;
    let stopRef = null;
    const daemonFail = new DeviceDaemon({
      configDir: dir1,
      deviceId: "dev-offline",
      hubUrl: "http://127.0.0.1:19999",
      configWatchIntervalMs: 0,
      modelProbeIntervalMs: 0,
      manageLocalRetention: false,
      logger: logFail,
      client: {
        async syncDevice() {
          syncAttemptsFail += 1;
          if (syncAttemptsFail >= 2 && stopRef) {
            await stopRef.stop({ graceMs: 0 });
          }
          throw new Error("connect ECONNREFUSED");
        },
        async pollDevice() {
          return { tasks: [] };
        },
      },
    });
    stopRef = daemonFail;
    daemonFail._backoffWithJitterMs = () => 10;
    await daemonFail.start();
    assert.equal(
      logFail.entries.some((e) => e.text.includes("已连接")),
      false,
      "Hub 不可达时绝不能输出已连接"
    );
    assert.ok(
      logFail.entries.some((e) => e.level === "warn" && e.text.includes("同步失败")),
      "Hub 不可达时应输出同步失败重试日志"
    );

    // 场景 B：首次 sync 成功（允许先经历 1 次失败）-> 恰好输出 1 次已连接；断连后恢复 -> 仅输出 1 次恢复，连续正常轮询不刷屏
    const logOk = makeMemoryLogger();
    let syncStep = 0;
    let pollStep = 0;
    const daemonOk = new DeviceDaemon({
      configDir: dir2,
      deviceId: "dev-recover",
      hubUrl: "http://127.0.0.1:8787",
      configWatchIntervalMs: 0,
      modelProbeIntervalMs: 0,
      manageLocalRetention: false,
      reconnectSyncMinIntervalMs: 60_000,
      logger: logOk,
      client: {
        async syncDevice() {
          syncStep += 1;
          if (syncStep === 1) throw new Error("Hub booting");
          return { ok: true };
        },
        async pollDevice() {
          pollStep += 1;
          if (pollStep === 1) return { tasks: [] };
          if (pollStep === 2) throw new Error("temporary network drop");
          if (pollStep >= 5) {
            await daemonOk.stop({ graceMs: 0 });
          }
          return { tasks: [] };
        },
      },
    });
    daemonOk._backoffWithJitterMs = () => 10;
    await daemonOk.start();

    const connectedLines = logOk.entries.filter((e) => e.text.includes("已连接"));
    assert.equal(connectedLines.length, 1, "首次 sync 成功后应输出恰好 1 次已连接");
    assert.equal(connectedLines[0].text, "✓ 设备节点 dev-recover 已连接 -> http://127.0.0.1:8787");

    const recoveredLines = logOk.entries.filter((e) => e.text.includes("连接已恢复"));
    assert.equal(recoveredLines.length, 1, "从断连恢复后应输出恰好 1 次连接已恢复，后续正常轮询不重复刷屏");
    assert.equal(recoveredLines[0].text, "[device-daemon] 设备节点 dev-recover 连接已恢复");

    // 场景 C：无 hubUrl（仅传入无 baseUrl 的 mock client）时省略 ` -> ...`
    const dir3 = makeTempDir("ah-pr1-dev-nourl-");
    try {
      const logNoUrl = makeMemoryLogger();
      const daemonNoUrl = new DeviceDaemon({
        configDir: dir3,
        deviceId: "dev-nourl",
        configWatchIntervalMs: 0,
        modelProbeIntervalMs: 0,
        manageLocalRetention: false,
        logger: logNoUrl,
        client: {
          async syncDevice() {
            return { ok: true };
          },
          async pollDevice() {
            await daemonNoUrl.stop({ graceMs: 0 });
            return { tasks: [] };
          },
        },
      });
      await daemonNoUrl.start();
      const line = logNoUrl.entries.find((e) => e.text.includes("已连接"));
      assert.equal(line?.text, "✓ 设备节点 dev-nourl 已连接");
    } finally {
      fs.rmSync(dir3, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test("AgentDaemon: Hub 不可达绝不输出已连接；首次注册成功输出 1 次；断连恢复输出 1 次且不刷屏", async () => {
  const dir1 = makeTempDir("ah-pr1-ag-fail-");
  const dir2 = makeTempDir("ah-pr1-ag-ok-");
  try {
    // 场景 A：registerOnline 持续失败 -> 绝不输出“已连接”
    const logFail = makeMemoryLogger();
    let regAttempts = 0;
    const agFail = new AgentDaemon({
      configDir: dir1,
      agentId: "ag-offline",
      hubUrl: "http://127.0.0.1:19999",
      reconnectDelaysMs: [10],
      logger: logFail,
      client: {
        async registerAgent() {
          regAttempts += 1;
          if (regAttempts >= 2) {
            await agFail.stop({ graceMs: 0 });
          }
          throw new Error("connect ECONNREFUSED");
        },
        async pollAgent() {
          return { tasks: [] };
        },
      },
    });
    await agFail.start();
    assert.equal(
      logFail.entries.some((e) => e.text.includes("已连接")),
      false,
      "Hub 不可达时 AgentDaemon 绝不能输出已连接"
    );

    // 场景 B：首次失败后注册成功 -> 恰好 1 次已连接；随后 poll 失败再重连成功 -> 1 次连接已恢复
    const logOk = makeMemoryLogger();
    let regCount = 0;
    let pollCount = 0;
    const agOk = new AgentDaemon({
      configDir: dir2,
      agentId: "ag-recover",
      hubUrl: "http://127.0.0.1:8787",
      reconnectDelaysMs: [10],
      idleWaitMs: 0,
      logger: logOk,
      client: {
        async registerAgent() {
          regCount += 1;
          if (regCount === 1) throw new Error("initial timeout");
          return { ok: true, agent: { id: "ag-recover" } };
        },
        async pollAgent() {
          pollCount += 1;
          if (pollCount === 2) throw new Error("poll disconnect");
          if (pollCount >= 5) {
            await agOk.stop({ graceMs: 0 });
          }
          return { tasks: [] };
        },
      },
    });
    await agOk.start();

    const connectedLines = logOk.entries.filter((e) => e.text.includes("已连接"));
    assert.equal(connectedLines.length, 1, "首次 registerOnline 成功后应输出恰好 1 次已连接");
    assert.equal(connectedLines[0].text, "✓ Agent 节点 ag-recover 已连接 -> http://127.0.0.1:8787");

    const recoveredLines = logOk.entries.filter((e) => e.text.includes("连接已恢复"));
    assert.equal(recoveredLines.length, 1, "断连后再次 registerOnline 成功应输出恰好 1 次连接已恢复");
    assert.equal(recoveredLines[0].text, "[agent-daemon] Agent 节点 ag-recover 连接已恢复");
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test("bin/ah.mjs daemon: 带 ISO 时间戳与 pid 前缀、启动前不虚假报告已连接、成功连上后输出已连接及信号退出日志", async () => {
  const dir = makeTempDir("ah-pr1-cli-daemon-");
  const dirLive = makeTempDir("ah-pr1-cli-daemon-live-");
  const ahBin = fileURLToPath(new URL("../bin/ah.mjs", import.meta.url));
  // 剥离宿主机代理环境变量，避免 bin/ah.mjs 走代理双进程自重启导致 child.pid/SIGTERM 指向外层包装进程
  const cleanEnv = { ...process.env };
  for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "NODE_USE_ENV_PROXY", "__AH_PROXY_REEXEC"]) {
    delete cleanEnv[k];
  }
  let failServer = null;
  let server = null;
  try {
    // 1. 连向恒返 502 的本地 Mock Hub（毫秒级确定性失败，避免 Windows 连接关闭端口 TCP SYN 2s 重试引发 flaky）：
    // 启动日志必须为“正在启动设备节点...”，绝不能出现“已连接”，且跨过至少 1 次退避存活并每行均带 [ISO] [pid=...]
    failServer = http.createServer((req, res) => {
      res.statusCode = 502;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ message: "Application failed to respond" }));
    });
    await new Promise((resolve) => failServer.listen(0, "127.0.0.1", resolve));
    const failPort = failServer.address().port;

    fs.writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({ mode: "device", paired: true, deviceId: "dev-cli-test", hubUrl: `http://127.0.0.1:${failPort}` }, null, 2)
    );
    const child = spawn(process.execPath, [ahBin, "daemon", "--config", dir], {
      env: cleanEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let errOut = "";
    child.stdout.on("data", (d) => {
      out += d.toString();
    });
    child.stderr.on("data", (d) => {
      errOut += d.toString();
    });

    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error(`等待多次同步失败重试日志超时\nout=${out}\nerr=${errOut}`)), 20_000);
      const timer = setInterval(() => {
        const retryHits = errOut.match(/同步失败/g) || [];
        // 必须存活至少跨过 1 次退避进入第 2 次同步重试，证明不会因 sleepAbortable unref 静默以退出码 0 死亡
        if (out.includes("正在启动设备节点") && retryHits.length >= 2) {
          clearInterval(timer);
          clearTimeout(deadline);
          resolve();
        }
      }, 30);
    });
    const closedP = new Promise((resolve) => child.once("close", (code) => resolve(code)));
    child.kill("SIGTERM");
    const exitCode = await closedP;
    if (process.platform !== "win32") {
      assert.equal(exitCode, 0);
    }

    const combined = `${out}\n${errOut}`;
    assert.equal(combined.includes("已连接"), false, "Hub 不可达时 CLI daemon 绝不能打印已连接");
    assert.ok(combined.includes("正在启动设备节点 dev-cli-test"), "启动前应打印正在启动设备节点");
    if (process.platform !== "win32") {
      assert.ok(combined.includes("收到退出信号 SIGTERM"), "收到 SIGTERM 时应打印信号日志");
      assert.ok(combined.includes("守护进程已退出"), "退出时应打印退出日志");
    }

    const lines = combined
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const prefixRe = new RegExp(`^\\[\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?Z\\] \\[pid=${child.pid}\\] `);
    const doublePrefixRe = /^\[\d{4}-\d{2}-\d{2}T[^\]]+\].*\[\d{4}-\d{2}-\d{2}T[^\]]+\]/;
    for (const line of lines) {
      assert.match(line, prefixRe, `每行 daemon 日志应带 ISO 时间戳与 pid=${child.pid}: ${line}`);
      assert.equal(doublePrefixRe.test(line), false, `不应重复拼接时间戳前缀: ${line}`);
    }

    // 2. 连向可达 Mock Hub（agent 模式）：成功注册后应打印带前缀的“✓ Agent 节点 ... 已连接”
    server = http.createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url?.startsWith("/api/v1/agents/register")) {
        res.end(JSON.stringify({ ok: true, agent: { id: "ag-cli-live" } }));
        return;
      }
      res.end(JSON.stringify({ ok: true, seq: 1, tasks: [] }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;

    fs.writeFileSync(
      path.join(dirLive, "config.json"),
      JSON.stringify(
        { mode: "agent", agentId: "ag-cli-live", hubUrl: `http://127.0.0.1:${port}`, token: "ag_test_tok" },
        null,
        2
      )
    );
    const childLive = spawn(process.execPath, [ahBin, "daemon", "--config", dirLive], {
      env: cleanEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let liveOut = "";
    let liveErr = "";
    childLive.stdout.on("data", (d) => {
      liveOut += d.toString();
    });
    childLive.stderr.on("data", (d) => {
      liveErr += d.toString();
    });
    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error(`等待已连接日志超时\nout=${liveOut}\nerr=${liveErr}`)), 8000);
      const timer = setInterval(() => {
        if (liveOut.includes("✓ Agent 节点 ag-cli-live 已连接")) {
          clearInterval(timer);
          clearTimeout(deadline);
          resolve();
        }
      }, 30);
    });
    const liveClosedP = new Promise((resolve) => childLive.once("close", (code) => resolve(code)));
    childLive.kill("SIGTERM");
    const liveExitCode = await liveClosedP;
    if (process.platform !== "win32") {
      assert.equal(liveExitCode, 0);
    }
    const liveLines = `${liveOut}\n${liveErr}`
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const livePrefixRe = new RegExp(`^\\[\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?Z\\] \\[pid=${childLive.pid}\\] `);
    for (const line of liveLines) {
      assert.match(line, livePrefixRe, `live daemon 日志行应带单次前缀: ${line}`);
    }
  } finally {
    if (failServer) {
      await new Promise((resolve) => failServer.close(resolve));
    }
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dirLive, { recursive: true, force: true });
  }
});

test("确定性清理: add-modal.js tokenCaption 与 TaskService._buildFtsSearchExpr 边界验证", () => {
  const html = renderResultStep({
    kind: "agent",
    title: "已创建",
    connectMode: "mcp",
    mcpOnboarding: { endpoint: "https://hub.example.com/api/v1/mcp" },
    token: "ag_secret_123",
    copyText: "prompt",
    copyLabel: "复制",
  });
  assert.ok(html.includes("专属连接密码（仅本次显示，妥善发给对应 Agent）"));
  assert.ok(html.includes("复制激活提示词"));

  const fakeSvc = Object.create(TaskService.prototype);
  assert.equal(fakeSvc._buildFtsSearchExpr("中文关键词"), null);
  assert.equal(fakeSvc._buildFtsSearchExpr("login_auth"), '"login_auth"*');
});

test("GatewayClient: 独立子进程遇到 502 瞬断退避重试时保持事件循环存活直至提交成功", async () => {
  let attempts = 0;
  const server = http.createServer((req, res) => {
    attempts += 1;
    res.setHeader("Content-Type", "application/json");
    if (attempts <= 2) {
      res.statusCode = 502;
      res.end(JSON.stringify({ message: "Application failed to respond" }));
      return;
    }
    res.statusCode = 200;
    res.end(JSON.stringify({ ok: true, attempt: attempts }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const gwUrl = new URL("../src/client/gateway-client.mjs", import.meta.url).href;
  const cleanEnv = { ...process.env };
  for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
    delete cleanEnv[k];
  }
  try {
    const script = `
      import { GatewayClient } from ${JSON.stringify(gwUrl)};
      const client = new GatewayClient(${JSON.stringify(`http://127.0.0.1:${port}`)}, {
        transientRetryDelaysMs: [80, 120],
      });
      const res = await client.requestWithTransientRetry("POST", "/api/v1/tasks/tsk_1/complete", {
        body: { summary: "ok" },
      });
      console.log(JSON.stringify(res));
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      env: cleanEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let errOut = "";
    child.stdout.on("data", (d) => {
      out += d.toString();
    });
    child.stderr.on("data", (d) => {
      errOut += d.toString();
    });
    const exitCode = await new Promise((resolve) => child.once("close", (code) => resolve(code)));
    assert.equal(exitCode, 0, `子进程应在 502 退避重试后成功退出: stderr=${errOut}`);
    assert.equal(attempts, 3, "应经历 2 次 502 退避等待并在第 3 次成功");
    const parsed = JSON.parse(out.trim());
    assert.deepEqual(parsed, { ok: true, attempt: 3 });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
