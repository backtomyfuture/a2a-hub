import { grantDeviceWorker } from "../src/core/device-grants.mjs";
import { pairTestDevice } from "./pair-fixture.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { runInboxCommand, runScheduleCommand } from "../src/client/inbox.mjs";
import {
  DEFAULT_TIMEZONE,
  defaultHubTimezone,
  estimateCronIntervalMin,
  getZonedParts,
  nextCronRunMs,
  normalizeTimezone,
  parseCronExpr,
  parseEveryToMinutes,
} from "../src/core/cron.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { ExternalNotifier } from "../src/core/notifier.mjs";
import { ScheduleService, resolveScheduleRunDisplaySummary } from "../src/core/schedules.mjs";
import { TaskService, normalizeFlowAction } from "../src/core/task-service.mjs";
import { HubStore, hashToken } from "../src/store/db.mjs";

function issueTestOAuthToken(store, { actorId, clientName = "Schedules Test Client" } = {}) {
  const client = store.createOAuthClient({
    clientName,
    redirectUris: ["http://127.0.0.1:41999/callback"],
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

function issueTestOAuthController(store, { name = "外部控制端" } = {}) {
  const { controller } = store.createController({ name });
  const accessToken = issueTestOAuthToken(store, { actorId: controller.id, clientName: name });
  return { controller, accessToken };
}

// 守护红线：5 段 Cron、宏、闰年 2/29 与 23 小时夏令时拨快日计算精确；
// 默认时区固定为 Asia/Shanghai（仅认 AH_TIMEZONE，不受容器 TZ=UTC 宿主环境影响，防 8 小时偏移）。
test("cron engine & default timezone: 5-field syntax, DST spring-forward, and UTC container immunity", () => {
  assert.equal(DEFAULT_TIMEZONE, "Asia/Shanghai");
  assert.equal(defaultHubTimezone({ TZ: "UTC" }), "Asia/Shanghai", "容器 TZ=UTC 时默认时区仍须固定为 Asia/Shanghai");
  assert.equal(defaultHubTimezone({ TZ: "UTC", AH_TIMEZONE: "America/New_York" }), "America/New_York");
  assert.equal(defaultHubTimezone({ AH_TIMEZONE: "Invalid/Zone" }), "Asia/Shanghai");

  assert.equal(normalizeTimezone(""), "Asia/Shanghai");
  assert.equal(normalizeTimezone("UTC"), "UTC");
  assert.throws(() => normalizeTimezone("Mars/Olympus"), /无效的 IANA 时区/);
  assert.throws(() => parseCronExpr("0 8 * *"), /5 段格式/);
  assert.throws(() => parseCronExpr("61 8 * * *"), /超出允许范围/);

  const anchorUtcMidnight = Date.parse("2026-11-26T00:00:00Z"); // 北京时间 08:00:00
  const nextUtc = nextCronRunMs("0 8 * * *", anchorUtcMidnight, "UTC");
  const nextShanghai = nextCronRunMs("0 8 * * *", anchorUtcMidnight, "Asia/Shanghai");
  assert.equal(nextUtc, Date.parse("2026-11-26T08:00:00Z"));
  assert.equal(nextShanghai, Date.parse("2026-11-27T00:00:00Z"));

  assert.equal(estimateCronIntervalMin("*/15 * * * *", anchorUtcMidnight, "Asia/Shanghai"), 15);
  assert.equal(estimateCronIntervalMin("@daily", anchorUtcMidnight, "Asia/Shanghai"), 1440);
  assert.equal(parseEveryToMinutes("15m"), 15);
  assert.equal(parseEveryToMinutes("2h"), 120);
  assert.equal(parseEveryToMinutes("6d"), 8640);
  assert.equal(parseEveryToMinutes("1w"), 10080);
  assert.equal(parseEveryToMinutes("6天"), 8640);
  assert.throws(() => parseEveryToMinutes("forever"), /无法识别周期简写/);

  const leapNext = nextCronRunMs("30 6 29 2 *", Date.parse("2026-03-01T00:00:00Z"), "UTC");
  const p = getZonedParts(leapNext, "UTC");
  assert.deepEqual({ year: p.year, month: p.month, day: p.day, hour: p.hour, minute: p.minute }, {
    year: 2028,
    month: 2,
    day: 29,
    hour: 6,
    minute: 30,
  });

  // 美东夏令时拨快日（2026-03-08 仅 23 小时）：周日 00:30 EST 查周一 00:00 EDT 绝不能跨过 00:00
  const nySpringAnchor = Date.parse("2026-03-08T05:30:00Z");
  const nyMondayMidnight = nextCronRunMs("0 0 * * 1", nySpringAnchor, "America/New_York");
  const nyParts = getZonedParts(nyMondayMidnight, "America/New_York");
  assert.deepEqual({ year: nyParts.year, month: nyParts.month, day: nyParts.day, hour: nyParts.hour, minute: nyParts.minute }, {
    year: 2026,
    month: 3,
    day: 9,
    hour: 0,
    minute: 0,
  });
});

// 守护红线：旧版 9 列 schedules 存量数据库升级后保留全部历史数据，并补齐 driver / timezone / last_duration_ms 等新列。
test("store migration: legacy 9-column schedules table upgrades cleanly without data loss", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-sch-mig-"));
  const dbPath = path.join(dir, "hub.db");
  try {
    const bootstrap = new HubStore(dbPath);
    bootstrap.createAgent({ id: "grok-bot", kind: "cloud", name: "Grok Bot" });
    bootstrap.close();

    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      DROP TABLE schedules;
      CREATE TABLE schedules (
        id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        name TEXT NOT NULL,
        cron_expr TEXT NOT NULL DEFAULT '',
        interval_min INTEGER NOT NULL DEFAULT 60,
        summary TEXT NOT NULL DEFAULT '',
        last_run_at INTEGER,
        last_task_id TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (agent_id, id)
      );
      INSERT INTO schedules (id, agent_id, name, cron_expr, interval_min, summary, last_run_at, enabled)
      VALUES ('legacy-job', 'grok-bot', '旧版续签', '0 9 * * *', 1440, '旧摘要', 1700000000000, 1);
    `);
    rawDb.close();

    const store = new HubStore(dbPath);
    const migrated = store.getSchedule("grok-bot", "legacy-job");
    assert.ok(migrated);
    assert.equal(migrated.name, "旧版续签");
    assert.equal(migrated.driver, "edge");
    assert.equal(migrated.timezone, "Asia/Shanghai");
    assert.equal(migrated.interval_min, 1440);
    assert.equal(migrated.last_run_at, 1700000000000);
    assert.equal(migrated.last_duration_ms, null);
    assert.equal(migrated.triggerable, false, "存量旧表迁移后外部条目 triggerable 默认必须为 false");
    const taskSvc = new TaskService(store);
    const schSvc = new ScheduleService(store, taskSvc);
    assert.throws(
      () => schSvc.triggerNow("grok-bot", "legacy-job"),
      (err) => err.statusCode === 409 && err.code === "not_triggerable"
    );
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("store migration: 去掉 schedules 对 agents 的外键时包事务并保留数据，结束后恢复 foreign_keys", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-sch-fk-"));
  const dbPath = path.join(dir, "hub.db");
  try {
    const bootstrap = new HubStore(dbPath);
    bootstrap.createAgent({ id: "grok-bot", kind: "cloud", name: "Grok Bot" });
    bootstrap.close();

    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec("PRAGMA foreign_keys = ON;");
    rawDb.exec(`
      DROP TABLE schedules;
      CREATE TABLE schedules (
        id TEXT NOT NULL,
        agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        driver TEXT NOT NULL DEFAULT 'edge',
        cron_expr TEXT NOT NULL DEFAULT '',
        interval_min INTEGER NOT NULL DEFAULT 60,
        timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
        summary TEXT NOT NULL DEFAULT '',
        task_template_json TEXT NOT NULL DEFAULT '{}',
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER,
        updated_at INTEGER,
        PRIMARY KEY (agent_id, id)
      );
      INSERT INTO schedules (id, agent_id, name, interval_min, summary, created_at, updated_at)
      VALUES ('fk-job', 'grok-bot', '带外键的旧条目', 60, '留着', 1700000000000, 1700000000000);
      DELETE FROM meta WHERE key = 'schema_version';
    `);
    const fksBefore = rawDb.prepare("PRAGMA foreign_key_list(schedules)").all();
    assert.ok(fksBefore.some((fk) => String(fk.table) === "agents"));
    rawDb.close();

    const store = new HubStore(dbPath);
    const migrated = store.getSchedule("grok-bot", "fk-job");
    assert.ok(migrated);
    assert.equal(migrated.name, "带外键的旧条目");
    const fksAfter = store.db.prepare("PRAGMA foreign_key_list(schedules)").all();
    assert.equal(fksAfter.some((fk) => String(fk.table) === "agents"), false);
    const fkPragma = store.db.prepare("PRAGMA foreign_keys").get();
    assert.equal(Number(fkPragma.foreign_keys ?? Object.values(fkPragma)[0]), 1);
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 守护红线（回归 Bug #1 & #2）：
// 1) `ah schedule ok/fail/noop` 未传 --cron / --timezone 时严禁清空既有 cron_expr 或重置 timezone；
// 2) `ah schedule run` 直接传递参数数组（不经 shell 破坏引号），且子进程被信号杀死（如 SIGKILL）必须判失败并返回非 0 退出码。
test("CLI ah schedule: preserves cron/timezone on ok/fail/noop, preserves quotes in run, and treats SIGKILL as failed", async () => {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-cli-hub-"));
  const cliDir = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-cli-agent-"));
  const ownerToken = "ah_cli_owner_secret";

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: { AH_API_TOKEN: ownerToken },
  });

  try {
    const owner = new GatewayClient(rt.url, { token: ownerToken });
    const museCreated = await owner.post("/api/v1/agents", {
      id: "muse",
      name: "Muse Bot",
      role: "worker",
      platform: "muse",
    });

    fs.writeFileSync(
      path.join(cliDir, "config.json"),
      JSON.stringify({ mode: "agent", agentId: "muse", hubUrl: rt.url, agentToken: museCreated.token }),
      { mode: 0o600 }
    );

    // 先建立带显式 cron_expr 与非默认时区 America/New_York 的条目
    await owner.upsertSchedule("muse", "ny-report", {
      name: "美东收盘归档",
      driver: "edge",
      cron_expr: "0 17 * * 1-5",
      timezone: "America/New_York",
    });

    const silentIo = { log: () => {}, error: () => {} };
    await runScheduleCommand(["ok", "ny-report", "收盘归档完成"], { configDir: cliDir, io: silentIo });
    await runScheduleCommand(["noop", "ny-report"], { configDir: cliDir, io: silentIo });
    await runScheduleCommand(["fail", "ny-report", "接口限流"], { configDir: cliDir, io: silentIo });

    const afterCliReports = rt.store.getSchedule("muse", "ny-report");
    assert.equal(afterCliReports.cron_expr, "0 17 * * 1-5", "ok/noop/fail 上报不得清空已有 cron_expr");
    assert.equal(afterCliReports.timezone, "America/New_York", "ok/noop/fail 上报不得重置已有时区");

    // 验证 `ah schedule run` 不经 shell，原样保留参数中的引号与空格
    const quoteExit = await runScheduleCommand(
      ["run", "quoted-cmd", "--name", "带引号命令", "--every", "1d", "--", process.execPath, "-e", "console.log('hello \"quoted\" world')"],
      { configDir: cliDir, io: silentIo }
    );
    assert.equal(quoteExit, 0);
    const quotedSch = rt.schedules.listWithStatus("muse").find((s) => s.id === "quoted-cmd");
    assert.equal(quotedSch.health, "healthy");
    assert.equal(quotedSch.last_run.summary, 'hello "quoted" world');

    // 验证子进程被 SIGKILL 信号杀死时绝不能误报为 completed (code 0)
    const sigExit = await runScheduleCommand(
      ["run", "killed-cmd", "--every", "6d", "--", process.execPath, "-e", "process.kill(process.pid, 'SIGKILL')"],
      { configDir: cliDir, io: silentIo, spawnFn: spawn }
    );
    assert.notEqual(sigExit, 0, "被 SIGKILL 终止的子进程退出码必须为非 0");
    const killedSch = rt.schedules.listWithStatus("muse").find((s) => s.id === "killed-cmd");
    assert.equal(killedSch.health, "failing", "被信号杀死的包装任务必须标记为失败");
    assert.match(
      killedSch.last_run.error_message,
      process.platform === "win32" ? /命令退出码 1|SIGKILL/ : /SIGKILL/,
    );
  } finally {
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(cliDir, { recursive: true, force: true });
  }
});

// 守护红线（回归 Bug #3 & #4）：
// 1) 08:00 开跑、耗时 20 分钟的 cron 任务，次日 08:19:30 运行途中严禁误报超时；超过「排期 + 上次耗时 + 宽限期」才告警一次；
// 2) 只设 every 的任务按「开工时刻 + 周期」推算下次排期（不随完成时间一路后漂），且本轮多跑 20 分钟在默认宽限内不误报；
// 3) 容器 TZ=UTC 下未指定 timezone 的条目仍严格按 Asia/Shanghai 计算。
test("missed-alert accuracy: compensates last_duration_ms, eliminates every drift, and honors Asia/Shanghai under UTC host", async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-missed-acc-"));
  const ownerToken = "ah_missed_owner_tok";
  const alerts = [];

  const rt = await startHubRuntime({
    configDir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: {
      TZ: "UTC",
      AH_API_TOKEN: ownerToken,
      AH_BARK_URL: "https://bark.example.test/push",
    },
  });
  rt.notifier.fetchFn = async (_url, init) => {
    alerts.push(JSON.parse(init.body));
    return { ok: true, status: 200 };
  };

  try {
    const owner = new GatewayClient(rt.url, { token: ownerToken });
    const grokCreated = await owner.post("/api/v1/agents", {
      id: "grok-bot",
      name: "Grok Bot",
      role: "worker",
      platform: "generic-http",
    });

    // 场景 A：北京时间 08:00 开跑（即 UTC 00:00），耗时 20 分钟，在 08:20 上报完成（显式设窄宽限 grace_sec=900 复现原缺陷条件）
    const day1FinishMs = Date.parse("2026-11-26T00:20:00Z"); // 北京时间 2026-11-26 08:20
    rt.schedules.recordEdgeRun(
      "grok-bot",
      "ipad-resign",
      {
        name: "iPad 证书重签",
        cron_expr: "0 8 * * *", // 不传 timezone，验证 TZ=UTC 下仍按 Asia/Shanghai 解析为次日 UTC 00:00
        grace_sec: 900,
        duration_ms: 20 * 60_000,
        summary: "重签完成",
      },
      { actor: { kind: "agent", id: "grok-bot", role: "worker" }, now: day1FinishMs }
    );

    const savedCron = rt.store.getSchedule("grok-bot", "ipad-resign");
    assert.equal(savedCron.timezone, "Asia/Shanghai");
    assert.equal(savedCron.next_run_at, Date.parse("2026-11-27T00:00:00Z"), "北京时间 08:00 对应 UTC 00:00");
    assert.equal(savedCron.last_duration_ms, 20 * 60_000);

    // 次日北京时间 08:19:30（任务正在跑第 19.5 分钟）：预期完成时刻为 08:20，严禁在 08:19:30 误报！
    const day2InFlightMs = Date.parse("2026-11-27T00:19:30Z");
    const tickInFlight = rt.schedules.tick(day2InFlightMs);
    assert.equal(tickInFlight.missed_alerts.length, 0, "次日 08:19:30 重任务仍在正常耗时窗口内，严禁误报");
    assert.equal(alerts.length, 0);

    // 次日北京时间 08:36:00（已超过 08:20 预期完成 + 15 分钟宽限）：此时真挂了，触发一次告警
    const day2TrulyLateMs = Date.parse("2026-11-27T00:36:00Z");
    const tickLate1 = rt.schedules.tick(day2TrulyLateMs);
    assert.equal(tickLate1.missed_alerts.length, 1);
    assert.equal(alerts.length, 1);

    // 同一失联周期后续 tick 不重复轰炸
    const tickLate2 = rt.schedules.tick(day2TrulyLateMs + 120_000);
    assert.equal(tickLate2.missed_alerts.length, 0);

    // 场景 B：every='1h' 周期任务在 08:05 完成（耗时 5 分钟 -> 实际 08:00 开工），下次排期应锚定 09:00 而非 09:05
    const everyRun1Finish = Date.parse("2026-11-26T00:05:00Z");
    rt.schedules.recordEdgeRun(
      "grok-bot",
      "hourly-sync",
      { every: "1h", duration_ms: 5 * 60_000, summary: "第1轮完成" },
      { actor: { kind: "agent", id: "grok-bot", role: "worker" }, now: everyRun1Finish }
    );
    const hourlyRow1 = rt.store.getSchedule("grok-bot", "hourly-sync");
    assert.equal(hourlyRow1.next_run_at, Date.parse("2026-11-26T01:00:00Z"), "下次排期起点应锚定 09:00，不随完成时间后漂");

    // 第 2 轮在 09:00 开工但跑了 25 分钟（比上轮多跑 20 分钟，在 09:25 完成）：在默认 30 分钟宽限内不应误报
    const checkAt0924 = Date.parse("2026-11-26T01:24:00Z");
    const tickHourly = rt.schedules.tick(checkAt0924);
    assert.equal(tickHourly.missed_alerts.length, 0, "本轮比上轮多耗时 20 分钟仍在宽限期内，不应误报");

    // 验证 Grok Bot 重新打卡后自动解除 ipad-resign 的失联状态
    const grok = new GatewayClient(rt.url, { token: grokCreated.token });
    await grok.post("/api/v1/schedules/ipad-resign/runs", { summary: "补签恢复" });
    const recovered = (await owner.get("/api/v1/schedules")).schedules.find((s) => s.id === "ipad-resign");
    assert.equal(recovered.missed, false);
    assert.equal(recovered.health, "healthy");
  } finally {
    await rt.stop();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// 守护红线（回归 Bug #5、#8 及安全与精简边界）：
// 1) Worker 与 Leader 均无权新建、修改、暂停、删除或触发 driver='hub' 定时条目；Leader 无权改动其他 Agent 的定时条目；
// 2) 外部任务成功上报（含 {}、{every,duration_ms}、{title}）不建 Task、不刷屏对话线程，仅失败、带附件或 record_task:true 才建 Task；
// 3) 短路径与长路径 /runs 默认均返回精简 JSON（full=1 返回完整对象），已移除 /ping；
// 4) 失败通知外发前自动脱敏 Bearer / ah_* / URL token 凭据并截断。
test("security, zero-thread-noise check-ins, 3-rule outcome, unified compact responses, and alert secret redaction", async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-sec-noise-"));
  const ownerToken = "ah_sec_owner_tok";
  const alerts = [];

  const rt = await startHubRuntime({
    configDir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: {
      AH_API_TOKEN: ownerToken,
      AH_FEISHU_WEBHOOK: "https://open.feishu.cn/open-apis/bot/v2/hook/test",
    },
  });
  rt.notifier.fetchFn = async (_url, init) => {
    alerts.push(JSON.parse(init.body));
    return { ok: true, status: 200 };
  };

  try {
    const owner = new GatewayClient(rt.url, { token: ownerToken });
    const leaderCreated = await owner.post("/api/v1/agents", {
      id: "muse-leader",
      name: "Muse Leader",
      role: "leader",
      platform: "muse",
    });
    const instinctCreated = await owner.post("/api/v1/agents", {
      id: "instinct",
      name: "Instinct Bot",
      role: "worker",
      platform: "generic-http",
    });

    const leader = new GatewayClient(rt.url, { token: leaderCreated.token });
    const instinct = new GatewayClient(rt.url, { token: instinctCreated.token });

    // 机主为 instinct 创建一条中台派发（driver='hub'）任务
    await owner.upsertSchedule("instinct", "daily-review", {
      name: "每日代码巡检",
      driver: "hub",
      cron_expr: "0 9 * * *",
      task_template: { to: ["instinct"], input_text: "执行巡检" },
    });

    // 安全红线 1：Worker 本人不可修改、暂停、删除、上报覆盖或手动触发已有的 driver='hub' 条目
    await assert.rejects(
      () => instinct.upsertSchedule("instinct", "daily-review", { cron_expr: "* * * * *" }),
      (err) => err.status === 403 && err.code === "owner_or_leader_required"
    );
    await assert.rejects(
      () => instinct.upsertSchedule("instinct", "daily-review", { enabled: false }),
      (err) => err.status === 403 && err.code === "owner_or_leader_required"
    );
    await assert.rejects(
      () => instinct.del("/api/v1/schedules/daily-review?agent_id=instinct"),
      (err) => err.status === 403 && err.code === "owner_or_leader_required"
    );
    await assert.rejects(
      () => instinct.post("/api/v1/schedules/daily-review/runs", { summary: "spoof" }),
      (err) => err.status === 409 && err.code === "hub_schedule_managed_by_hub"
    );
    await assert.rejects(
      () => instinct.post("/api/v1/schedules/daily-review/trigger", { agent_id: "instinct" }),
      (err) => err.status === 403
    );

    // 安全红线 2：Leader 不可跨节点修改其他 Agent 的 edge 定时条目（且不能越过 30 分钟护栏新建 Hub 定时）
    await assert.rejects(
      () => leader.upsertSchedule("muse-leader", "leader-hub-too-fast", { driver: "hub", cron_expr: "*/5 * * * *" }),
      (err) => err.status === 400 && err.code === "leader_interval_too_short"
    );
    await assert.rejects(
      () => leader.upsertSchedule("instinct", "edge-hijack", { driver: "edge", every: "15m" }),
      (err) => err.status === 403 && err.code === "forbidden"
    );
    await assert.rejects(
      () =>
        owner.upsertSchedule("instinct", "bad-exec", {
          driver: "hub",
          cron_expr: "0 9 * * *",
          task_template: { params: { command: "rm -rf /" } },
        }),
      (err) => err.status === 400 && err.code === "exec_control_key_forbidden"
    );

    // 移除同义路由 /ping 后访问应返回 404，无效 outcome（如已删的 started）返回 400
    await assert.rejects(
      () => instinct.post("/api/v1/schedules/my-job/ping", {}),
      (err) => err.status === 404
    );
    await assert.rejects(
      () => instinct.post("/api/v1/schedules/my-job/runs", { outcome: "started" }),
      (err) => err.status === 400 && err.code === "invalid_outcome"
    );

    // 守护红线（Bug #8 + 三规则判定）：连续成功上报与 noop 均不产生任何 Task 或 Thread
    const r1 = await instinct.post("/api/v1/schedules/fast-sync/runs", {});
    const r2 = await instinct.reportScheduleRun("instinct", "fast-sync", { every: "15m", duration_ms: 1200 });
    const r3 = await instinct.post("/api/v1/schedules/fast-sync/runs", { title: "仅标题也算成功", summary: "同步 12 条" });
    const r4 = await instinct.post("/api/v1/schedules/fast-sync/runs", { noop: true });

    assert.deepEqual([r1.outcome, r2.outcome, r3.outcome, r4.outcome], ["completed", "completed", "completed", "noop"]);
    // 短路径与长路径默认均为精简回包（不含 schedule 大对象），加 full=1 才返回完整详情
    assert.equal("schedule" in r1, false);
    assert.equal("schedule" in r2, false);
    const fullRes = await instinct.post("/api/v1/schedules/fast-sync/runs?full=1", {
      window_key: "win-1",
      summary: "带幂等键完整回包",
    });
    assert.ok(fullRes.schedule?.id === "fast-sync");
    const dupRes = await instinct.post("/api/v1/schedules/fast-sync/runs?full=1", {
      window_key: "win-1",
      summary: "重试",
    });
    assert.equal(dupRes.idempotent, true);

    assert.equal(rt.store.listTasks({ to_agent_id: "instinct" }).length, 0, "外部成功打卡与空转严禁向 tasks 表插入记录");
    const threadsBeforeFail = (await owner.get("/api/v1/threads")).threads;
    assert.equal(threadsBeforeFail.length, 0, "高频外部成功打卡严禁污染对话线程列表");

    const fastSyncView = (await owner.get("/api/v1/schedules")).schedules.find((s) => s.id === "fast-sync");
    assert.equal(fastSyncView.health, "healthy");
    assert.equal(fastSyncView.success_rate, 100);
    assert.equal(fastSyncView.triggerable, false, "首次上报自动建档默认不允许反向触发");
    assert.equal(fastSyncView.last_run.summary, "带幂等键完整回包");
    assert.equal(fastSyncView.recent_runs.length, 5);

    // 守护红线：上报 error 时自动建 failed 任务并推送告警，且 stderr 中的敏感 Token 必须被脱敏
    alerts.length = 0;
    const failRes = await instinct.post("/api/v1/schedules/fast-sync/runs", {
      error: "请求 https://internal.local/api?token= plain_query_secret 失败: Authorization: Bearer sk_live_999888, agent=ah_ag_secret123",
    });
    assert.equal(failRes.outcome, "failed");
    assert.ok(failRes.task_id, "失败上报应生成可追溯的 failed 任务记录");
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(alerts.length, 1);
    const pushedText = alerts[0].content.text;
    assert.equal(pushedText.includes("sk_live_999888"), false, "推送正文严禁泄露 Bearer Token");
    assert.equal(pushedText.includes("ah_ag_secret123"), false, "推送正文严禁泄露 ah_ag_* Token");
    assert.ok(pushedText.includes("[REDACTED]"));

    // 守护红线：带附件的成功上报同样归档为 completed 任务，方便在控制台下载产物
    const uploaded = await instinct.uploadFile({ buffer: Buffer.from("signed-ipa-log"), name: "sign.log", mime: "text/plain" });
    const attRes = await instinct.post("/api/v1/schedules/fast-sync/runs", {
      summary: "附带签名日志",
      attachments: [{ uri: uploaded.file.uri }],
    });
    assert.equal(attRes.outcome, "completed");
    assert.ok(attRes.task_id, "携带附件的成功上报应建档任务以挂载文件授权");

    // 软静默（Mute）开关与恢复监控免误报
    await owner.upsertSchedule("instinct", "fast-sync", { enabled: false });
    const checkMuted = await instinct.checkAgent("instinct");
    assert.deepEqual(checkMuted.muted_schedules, ["fast-sync"]);
    const threeDaysLater = Date.now() + 3 * 24 * 3600_000;
    rt.schedules.upsertForAgent("instinct", "fast-sync", { enabled: true }, { now: threeDaysLater });
    const resumed = rt.schedules.listWithStatus("instinct", threeDaysLater).find((s) => s.id === "fast-sync");
    assert.equal(resumed.missed, false, "从静默恢复瞬间不得误判为 missed");
  } finally {
    await rt.stop();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// 守护红线：中台派发（driver='hub'）支持休眠 fire_once 合并补跑一次、扇出兄弟任务防重入跳过，
// 以及本机 DeviceDaemon 使用内联 `node -e`（零临时脚本文件）完成端到端真实子进程执行与回执闭环。
test("hub-driven cron E2E: fire_once catch-up, fanout sibling overlap guard, and DeviceDaemon inline node -e execution", async (t) => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-sch-daemon-"));
  const ownerToken = "ah_daemon_cron_tok";

  const inlineEval = "const fs=require('node:fs');const p=fs.readFileSync(process.argv[1],'utf8');console.log(JSON.stringify({summary:'内联巡检完成:'+p.length}))";
  fs.writeFileSync(
    path.join(configDir, "config.json"),
    JSON.stringify({ deviceId: "localbox", deviceName: "本机测试节点" }, null, 2),
    { mode: 0o600 }
  );
  fs.writeFileSync(
    path.join(configDir, "workers.json"),
    JSON.stringify(
      [
        {
          key: "cronbot",
          name: "Local Cron Bot",
          platform: "cli",
          summary: "本机内联巡检 Worker",
          command: `"${process.execPath}" -e "${inlineEval}" {prompt_file}`,
          approval_policy: "never",
          enabled: true,
        },
      ],
      null,
      2
    ),
    { mode: 0o600 }
  );

  const rt = await startHubRuntime({
    configDir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: true,
    env: { AH_API_TOKEN: ownerToken },
  });

  try {
    const owner = new GatewayClient(rt.url, { token: ownerToken });
    const peerCreated = await owner.post("/api/v1/agents", {
      id: "peer-worker",
      name: "Peer Worker",
      role: "worker",
      platform: "generic-http",
    });
    const peer = new GatewayClient(rt.url, { token: peerCreated.token });
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "ah-granted-"));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    grantDeviceWorker(configDir, { workerKey: "cronbot", mode: "trusted", accessLevel: "workspace-write", workspaceName: "repo", path: fs.realpathSync(workspace) });
    await rt.deviceDaemon.syncNow();
    const workerId = "localbox--cronbot";

    const waitDeadline = Date.now() + 5000;
    while (Date.now() < waitDeadline) {
      if (rt.store.getAgent(workerId)) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(rt.store.getAgent(workerId), "DeviceDaemon 应已将本地 cronbot 同步至 Hub");

    // 建一条扇出到本机 cronbot + 云端 peer-worker 的每小时 Hub 定时任务
    const baseT = Date.parse("2026-11-26T00:00:00Z");
    rt.schedules.upsertForAgent(
      workerId,
      "joint-check",
      {
        name: "联合巡检",
        driver: "hub",
        cron_expr: "0 * * * *",
        timezone: "UTC",
        misfire_policy: "fire_once",
        overlap_policy: "skip",
        task_template: {
          to: [workerId, "peer-worker"],
          title: "每小时联合巡检",
          input_text: "请检查运行状态",
        },
      },
      { now: baseT }
    );

    // 模拟休眠跨越 5 个整点窗口后唤醒：fire_once 只合并派发 1 轮（共 2 条扇出任务）
    const after5h = Date.parse("2026-11-26T05:10:00Z");
    const tick1 = rt.schedules.tick(after5h);
    assert.equal(tick1.dispatched.length, 1);
    assert.equal(tick1.dispatched[0].task_ids.length, 2);
    const [localTaskId, peerTaskId] = tick1.dispatched[0].task_ids;

    // 等待本机 DeviceDaemon 通过 `node -e` 执行完 localTaskId
    let localDone = null;
    const execDeadline = Date.now() + 8000;
    while (Date.now() < execDeadline) {
      const cur = rt.store.getTask(localTaskId);
      if (cur?.state === "completed" || cur?.state === "failed") {
        localDone = cur;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(localDone?.state, "completed");
    assert.match(localDone.receipt.summary, /^内联巡检完成:\d+$/);

    // 此时兄弟任务 peerTaskId 仍在 submitted 未完成：下一整点 06:01 tick 必须因 overlap_policy='skip' 跳过重入
    const tickOverlap = rt.schedules.tick(Date.parse("2026-11-26T06:01:00Z"));
    assert.equal(tickOverlap.dispatched.length, 0, "扇出兄弟子任务未完结前严禁重入派发");
    assert.equal(tickOverlap.skipped[0].reason, "overlap_skipped");

    await peer.claimTask(peerTaskId);
    await peer.complete(peerTaskId, { summary: "云端协同完成" });

    // 在同一模拟时钟（06:05Z，下次触发为 07:00Z）核验健康状态，并推进至实时时钟验证 HTTP 列表接口
    const simView = rt.schedules.listWithStatus(workerId, Date.parse("2026-11-26T06:05:00Z")).find((s) => s.id === "joint-check");
    assert.equal(simView.health, "healthy");
    assert.equal(simView.success_rate, 100);

    const liveTick = rt.schedules.tick(Date.now());
    for (const tid of liveTick.dispatched[0]?.task_ids || []) {
      const cur = rt.store.getTask(tid);
      if (cur && cur.state === "submitted") {
        // 本机 DeviceDaemon 通过内存长轮询可能在微任务内先一步认领，遇到 409 并发认领冲突时交由其继续执行即可。
        try {
          await owner.post(`/api/v1/tasks/${tid}/claim`, {});
          await owner.post(`/api/v1/tasks/${tid}/complete`, { summary: "实时窗口巡检完成" });
        } catch (err) {
          if (err?.status !== 409) throw err;
        }
      }
    }
    const schView = (await owner.get("/api/v1/schedules")).schedules.find((s) => s.id === "joint-check");
    assert.ok(schView.health === "healthy" || schView.health === "running");
    assert.equal(schView.success_rate, 100);
  } finally {
    await rt.stop();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// 守护红线（回归 Bug #6 & #7 + 新版抽屉/弹窗重构）：
// 1) 新建 Hub 定时弹窗切换人话频率（如从每天切到固定间隔）时，实时预览与表单结构正确；
// 2) 编辑外部自管条目（如 120m 自定义周期）时在抽屉内只读展示排期（不含 <select name="every">），提交表单绝不附带 every/cron_expr/interval_min/timezone 覆盖原排期；
// 3) 列表与抽屉渲染防 XSS，且一键复制命令对引号安全转义；
// 4) 编辑 Hub 定时即使目标 Agent 已被禁用（enabled=false）依然可修改目标并保存。
test("Web Console schedules view, drawer & modal: human picker, editing Edge omits period fields, disabled target editable, and XSS/quote safety", async () => {
  const {
    buildEdgeQuickSnippets,
    renderSchedulesView,
  } = await import("../src/web/views/schedules.js");
  const { renderScheduleDrawer, refreshScheduleDrawerStatus } = await import("../src/web/components/schedule-drawer.js");
  const { renderScheduleModal, resetScheduleModalState } = await import("../src/web/components/schedule-modal.js");
  const { api } = await import("../src/web/api.js");
  const { setState } = await import("../src/web/state.js");

  // 1) 验证含引号任务名的命令片段安全转义
  const snippets = buildEdgeQuickSnippets({
    hubUrl: "https://ahub.example.com/",
    schId: "ipad-sign",
    schName: `Grok's "iPad" 续签`,
    every: "6d",
  });
  assert.ok(snippets.botPrompt.includes("https://ahub.example.com/api/v1/schedules/ipad-sign/runs"));
  assert.ok(snippets.cliWrap.includes("--every 6d"));

  function makeMockContainer() {
    const listeners = new Map();
    const elements = new Map();
    const getOrCreate = (sel) => {
      if (!elements.has(sel)) {
        const classes = new Set();
        elements.set(sel, {
          value: "",
          textContent: "",
          innerHTML: "",
          checked: false,
          classList: {
            add: (c) => classes.add(c),
            remove: (c) => classes.delete(c),
            toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : force ? classes.add(c) : classes.delete(c)),
            has: (c) => classes.has(c),
          },
          addEventListener(ev, fn) {
            listeners.set(`${sel}:${ev}`, fn);
          },
          focus() {},
          getAttribute: () => null,
        });
      }
      return elements.get(sel);
    };
    return {
      innerHTML: "",
      elements,
      querySelector: getOrCreate,
      querySelectorAll(sel) {
        if (sel === "[data-sch-freq]" || sel === "[data-sch-collab-mode]") {
          return [];
        }
        return [];
      },
      trigger(sel, ev, eventObj) {
        const fn = listeners.get(`${sel}:${ev}`);
        if (!fn) throw new Error(`未绑定事件 ${sel}:${ev}`);
        return fn(eventObj);
      },
    };
  }

  const now = Date.now();
  setState({
    scheduleFilter: "all",
    scheduleSearch: "",
    selectedScheduleKey: null,
    scheduleDrawerTab: "edit",
    showScheduleModal: null,
    scheduleModalPrefill: null,
    state: {
      hub_url: "https://ahub.example.com",
      devices: [
        { id: "dev-mac", name: "MacBook Pro", platform: "darwin", enabled: true, online: true, is_local: true },
        { id: "dev-win", name: "Win Desk", platform: "win32", enabled: true, online: true },
      ],
      agents: [
        { id: "dev-mac--claude", name: "Claude Code", kind: "device-worker", device_id: "dev-mac", device_name: "MacBook Pro", online: true, enabled: true },
        { id: "dev-win--codex", name: "Codex", kind: "device-worker", device_id: "dev-win", device_name: "Win Desk", online: true, enabled: false },
        { id: "grok-bot", name: "Grok <img src=x onerror=alert(1)>", kind: "cloud", online: true, enabled: true },
      ],
      playbooks: [
        { id: "research-synth", name: "深度调研与汇总", icon: "🔍", steps: [{ key: "gather", name: "调研", mode: "parallel" }, { key: "synthesize", name: "汇总", mode: "single" }] },
      ],
      schedules: [
        {
          id: "custom-2h",
          agent_id: "grok-bot",
          agent_name: "Grok",
          name: "<script>alert(1)</script>双小时巡检",
          driver: "edge",
          cron_expr: "",
          interval_min: 120,
          timezone: "Asia/Shanghai",
          triggerable: false,
          enabled: true,
          health: "healthy",
          last_tick_at: now - 30_000,
          last_outcome: "noop",
          next_expected_at: now + 3600_000,
          summary: '测试 "><svg onload=alert(2)>',
          resolved_targets: ["grok-bot"],
          device_ids: [],
          recent_runs: [{ id: null, context_id: null, state: "noop", created_at: now - 30_000, duration_ms: 150, summary: "" }],
        },
        {
          id: "hub-cross-job",
          agent_id: "__hub__",
          agent_name: "Claude Code、Codex",
          name: "跨设备联合巡检",
          driver: "hub",
          cron_expr: "30 8 * * 1-5",
          interval_min: 1440,
          timezone: "Asia/Shanghai",
          enabled: true,
          health: "healthy",
          steps_count: 1,
          total_steps: 2,
          summarize_by: "grok-bot",
          resolved_targets: ["dev-mac--claude", "dev-win--codex", "grok-bot"],
          device_ids: ["dev-mac", "dev-win"],
          task_template: {
            steps: [{ name: "多方并行执行", agents: ["dev-mac--claude", "dev-win--codex"] }],
            summarize_by: "grok-bot",
            input_text: "联合巡检",
          },
          last_tick_at: now - 60_000,
          recent_runs: [{ id: "t1", context_id: "ctx_h1", state: "completed", created_at: now - 60_000, duration_ms: 500, summary: "完成" }],
        },
      ],
    },
  });

  // 2) 主列表仅按触发源展示，设备维度通过搜索覆盖，仍须转义。
  const listSourceEl = makeMockContainer();
  renderSchedulesView(listSourceEl, async () => {});
  assert.match(listSourceEl.innerHTML, /按时间运行|定时运行/);
  assert.match(listSourceEl.innerHTML, /助手自己管理|助手自行管理/);
  assert.match(listSourceEl.innerHTML, /跨设备联合巡检/);
  assert.match(listSourceEl.innerHTML, /&lt;script&gt;alert\(1\)&lt;\/script&gt;双小时巡检/);
  assert.doesNotMatch(listSourceEl.innerHTML, /kpi-strip|data-sch-group=|1 步 \+ 收尾|\(收尾\)/);
  assert.equal(listSourceEl.innerHTML.includes("<script>alert(1)</script>"), false, "任务名必须转义防 XSS");
  assert.equal(listSourceEl.innerHTML.includes("<svg onload=alert(2)>"), false, "摘要必须转义防 XSS");
  assert.equal(listSourceEl.innerHTML.includes("<img src=x"), false, "Agent 名必须转义防 XSS");

  for (const query of ["MacBook Pro", "Win Desk"]) {
    setState({ scheduleSearch: query });
    const listDeviceEl = makeMockContainer();
    renderSchedulesView(listDeviceEl, async () => {});
    assert.match(listDeviceEl.innerHTML, /跨设备联合巡检/, "任一参与电脑都应搜到该任务");
    assert.doesNotMatch(listDeviceEl.innerHTML, /双小时巡检/);
  }
  setState({ scheduleSearch: "" });

  // 3) 新建自动化时保留时区、超时及实时预览，高级项默认折叠。
  resetScheduleModalState("hub", null);
  setState({ showScheduleModal: "hub" });
  const modalEl = makeMockContainer();
  renderScheduleModal(modalEl, async () => {});
  assert.ok(modalEl.innerHTML.includes('id="sch-modal-hub-form"'));
  assert.match(modalEl.innerHTML, /高级设置|高级选项/);
  assert.ok(modalEl.innerHTML.includes('name="timezone"') && modalEl.innerHTML.includes('name="timeout_sec"'));
  assert.equal(modalEl.innerHTML.includes('data-sch-adv="thinkingLevel"'), false, "方案 B: 高级选项不再提供全局 thinking_level");
  assert.equal(modalEl.innerHTML.includes('name="misfire_policy"'), false, "精简版中台定时表单不再暴露 misfire_policy");
  assert.equal(modalEl.innerHTML.includes('name="overlap_policy"'), false, "精简版中台定时表单不再暴露 overlap_policy");
  assert.ok(modalEl.innerHTML.includes("data-sch-preview-text"));
  assert.equal(modalEl.innerHTML.includes("<details class=\"adv-details\" open>"), false, "新建弹窗高级选项默认折叠");

  // 4) 编辑 Hub 定时抽屉：包含已暂停参与 Agent（dev-win--codex）仍可编辑，且 refreshScheduleDrawerStatus 不破坏表单草稿
  setState({ showScheduleModal: null, selectedScheduleKey: "__hub__:::hub-cross-job", scheduleDrawerTab: "edit" });
  const hubDrawerEl = makeMockContainer();
  renderScheduleDrawer(hubDrawerEl, async () => {});
  assert.ok(hubDrawerEl.innerHTML.includes('id="sch-drawer-hub-form"'));
  assert.ok(hubDrawerEl.innerHTML.includes('value="dev-win--codex"'), "被暂停的已选参与 Agent 在编辑抽屉中仍应保留可见");
  assert.ok(hubDrawerEl.innerHTML.includes("已暂停"));
  hubDrawerEl.innerHTML += "<!-- hub-form-draft-alive -->";
  refreshScheduleDrawerStatus(hubDrawerEl);
  assert.ok(hubDrawerEl.innerHTML.endsWith("<!-- hub-form-draft-alive -->"), "长轮询局部刷新不得破坏 Hub 抽屉表单草稿");

  // 5) 编辑已有 120m 外部自管条目抽屉：排期只读展示，提交仅发观测字段，严禁含 every / cron_expr / interval_min / timezone
  setState({ selectedScheduleKey: "grok-bot:::custom-2h", scheduleDrawerTab: "edit" });
  const edgeDrawerEl = makeMockContainer();
  renderScheduleDrawer(edgeDrawerEl, async () => {});
  assert.ok(edgeDrawerEl.innerHTML.includes('id="edge-readonly-period"'), "外部条目抽屉应渲染只读周期");
  assert.ok(edgeDrawerEl.innerHTML.includes("每 2 小时"));
  assert.equal(edgeDrawerEl.innerHTML.includes('name="every"'), false, "编辑外部条目不得渲染 every 控件");
  assert.ok(edgeDrawerEl.innerHTML.includes('name="triggerable"'));

  const origUpsert = api.upsertSchedule;
  const origDoc = globalThis.document;
  let submittedArgs = null;
  api.upsertSchedule = async (schId, payload, agentId) => {
    submittedArgs = { agentId, schId, payload };
    return { ok: true };
  };
  globalThis.document = { getElementById: () => null };
  try {
    const OriginalFormData = globalThis.FormData;
    globalThis.FormData = class MockFormData {
      constructor() {
        this._map = new Map([
          ["name", "双小时巡检（改名）"],
          ["summary", "仅修改备注"],
          ["grace_sec", "300"],
          ["enabled", "1"],
          ["every", "15m"],
          ["cron_expr", "* * * * *"],
        ]);
      }
      get(k) {
        return this._map.has(k) ? this._map.get(k) : null;
      }
    };
    try {
      await edgeDrawerEl.trigger("#sch-drawer-edge-form", "submit", {
        preventDefault() {},
        currentTarget: {},
      });
    } finally {
      globalThis.FormData = OriginalFormData;
    }
    assert.ok(submittedArgs, "外部抽屉提交应调用 api.upsertSchedule");
    assert.equal(submittedArgs.agentId, "grok-bot");
    assert.equal(submittedArgs.schId, "custom-2h");
    assert.equal("every" in submittedArgs.payload, false, "严禁发送 every");
    assert.equal("cron_expr" in submittedArgs.payload, false, "严禁发送 cron_expr");
    assert.equal("interval_min" in submittedArgs.payload, false, "严禁发送 interval_min");
    assert.equal("timezone" in submittedArgs.payload, false, "严禁发送 timezone");
    assert.equal(submittedArgs.payload.summary, "仅修改备注");
    assert.equal(submittedArgs.payload.grace_sec, 300);
  } finally {
    api.upsertSchedule = origUpsert;
    globalThis.document = origDoc;
    setState({ selectedScheduleKey: null, showScheduleModal: null });
  }
});

// 守护红线：
// 1) tick()/triggerNow() 失败严禁静默吞错或立即跳过本期，应记日志、发脱敏 schedule.failed 告警、保持 next_run_at 等待冷却后重试，并在连续失败 3 次后推进；
// 2) 单条坏 Cron 记录严禁连坐阻断队列中排在后面的健康定时任务。
test("tick failure observability, retry retention, exhaustion advance, and corrupt-row isolation", async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-tick-fail-"));
  const ownerToken = "ah_tick_fail_owner";
  const alerts = [];
  const loggedErrors = [];

  const rt = await startHubRuntime({
    configDir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: {
      AH_API_TOKEN: ownerToken,
      AH_BARK_URL: "https://bark.example.test/push",
    },
    logger: {
      log: () => {},
      warn: () => {},
      error: (msg) => loggedErrors.push(String(msg)),
    },
  });
  rt.notifier.fetchFn = async (_url, init) => {
    alerts.push(JSON.parse(init.body));
    return { ok: true, status: 200 };
  };

  try {
    const owner = new GatewayClient(rt.url, { token: ownerToken });
    await owner.post("/api/v1/agents", { id: "worker-ok", name: "Worker OK", role: "worker", platform: "generic" });
    await owner.post("/api/v1/agents", { id: "worker-good2", name: "Worker Good2", role: "worker", platform: "generic" });

    const baseT = Date.parse("2026-11-26T00:10:00Z");
    const due1 = Date.parse("2026-11-26T01:00:00Z");
    const due2 = Date.parse("2026-11-26T02:00:00Z");

    rt.schedules.upsertForAgent(
      "worker-ok",
      "retry-job",
      {
        name: "可重试巡检",
        driver: "hub",
        cron_expr: "0 * * * *",
        timezone: "UTC",
        grace_sec: 600,
        task_template: { to: ["worker-ok"], input_text: "巡检" },
      },
      { now: baseT }
    );
    assert.equal(rt.store.getSchedule("worker-ok", "retry-job").next_run_at, due1);

    const origDispatch = rt.taskService.dispatchTasks.bind(rt.taskService);
    let failDispatch = true;
    let dispatchCalls = 0;
    rt.taskService.dispatchTasks = (...args) => {
      dispatchCalls += 1;
      if (failDispatch) {
        throw new Error("模拟派单异常 Bearer sk_test_secret_999");
      }
      return origDispatch(...args);
    };

    // 第 1 次失败：记录日志、发一次脱敏告警、保留 next_run_at=due1 等待重试
    const r1 = rt.schedules.tick(due1 + 5_000);
    assert.equal(r1.failed.length, 1);
    assert.equal(r1.failed[0].attempts, 1);
    assert.equal(r1.failed[0].exhausted, false);
    assert.equal(dispatchCalls, 1);
    assert.ok(loggedErrors.some((m) => m.includes("retry-job") && m.includes("[REDACTED]")));
    assert.equal(rt.store.getSchedule("worker-ok", "retry-job").next_run_at, due1, "首次失败不得提前推进 next_run_at");

    await new Promise((r) => setTimeout(r, 25));
    assert.equal(alerts.length, 1);
    assert.match(alerts[0].title, /派发失败/);
    assert.equal(alerts[0].body.includes("sk_test_secret_999"), false, "告警详情必须脱敏");
    assert.ok(alerts[0].body.includes("[REDACTED]"));

    const view1 = rt.schedules.listWithStatus("worker-ok", due1 + 10_000).find((s) => s.id === "retry-job");
    assert.equal(view1.health, "failing");
    assert.equal(view1.missed, false);
    assert.match(view1.last_run.error_message, /派发失败.*\[REDACTED\]/);

    // 60 秒冷却内再次 tick：不重打 dispatchTasks，不发重复告警
    const rCooldown = rt.schedules.tick(due1 + 20_000);
    assert.equal(dispatchCalls, 1);
    assert.ok(rCooldown.skipped.some((s) => s.id === "retry-job" && s.reason === "failure_cooldown"));
    assert.equal(alerts.length, 1);

    // 过冷却后仍失败（第 2 次）：attempts=2，仍保留 due1，且不再重复推告警
    const r2 = rt.schedules.tick(due1 + 70_000);
    assert.equal(r2.failed.length, 1);
    assert.equal(r2.failed[0].attempts, 2);
    assert.equal(dispatchCalls, 2);
    assert.equal(rt.store.getSchedule("worker-ok", "retry-job").next_run_at, due1);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(alerts.length, 1);

    // 恢复正常后重试成功：正常派发并将 next_run_at 推进到 due2
    failDispatch = false;
    const rRecover = rt.schedules.tick(due1 + 140_000);
    assert.equal(rRecover.dispatched.length, 1);
    assert.equal(rt.store.getSchedule("worker-ok", "retry-job").next_run_at, due2);

    // 连续 3 次失败后耗尽重试并推进到下一周期
    failDispatch = true;
    rt.schedules.upsertForAgent(
      "worker-ok",
      "exhaust-job",
      {
        name: "耗尽测试",
        driver: "hub",
        cron_expr: "0 * * * *",
        timezone: "UTC",
        grace_sec: 600,
        task_template: { to: ["worker-ok"], input_text: "test" },
      },
      { now: baseT }
    );
    const e1 = rt.schedules.tick(due1 + 10_000);
    const e2 = rt.schedules.tick(due1 + 75_000);
    const e3 = rt.schedules.tick(due1 + 140_000);
    assert.equal(e1.failed.find((x) => x.id === "exhaust-job")?.attempts, 1);
    assert.equal(e2.failed.find((x) => x.id === "exhaust-job")?.attempts, 2);
    const ex3 = e3.failed.find((x) => x.id === "exhaust-job");
    assert.equal(ex3?.attempts, 3);
    assert.equal(ex3?.exhausted, true);
    assert.equal(rt.store.getSchedule("worker-ok", "exhaust-job").next_run_at, due2);

    // 单条损坏隔离：在 SQLite 直接插入一条排在前面的坏 Cron，不能影响排在后面的健康条目派发
    failDispatch = false;
    rt.taskService.dispatchTasks = origDispatch;
    rt.store.db.prepare(`
      INSERT INTO schedules (id, agent_id, name, driver, cron_expr, interval_min, timezone, next_run_at, enabled)
      VALUES ('aaa-corrupt', 'worker-ok', '损坏条目', 'hub', 'bad-cron-expr', 60, 'UTC', ?, 1)
    `).run(due2);
    rt.schedules.upsertForAgent(
      "worker-good2",
      "zzz-healthy",
      {
        name: "后续健康任务",
        driver: "hub",
        cron_expr: "0 * * * *",
        timezone: "UTC",
        task_template: { to: ["worker-good2"], input_text: "ok" },
      },
      { now: due1 + 60_000 }
    );
    const isoRes = rt.schedules.tick(due2 + 10_000);
    assert.ok(isoRes.failed.some((f) => f.id === "aaa-corrupt"), "损坏记录应被单独记录失败");
    assert.ok(isoRes.dispatched.some((d) => d.id === "zzz-healthy"), "损坏记录后的健康定时任务必须正常派发");
  } finally {
    await rt.stop();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// 守护红线：
// 1) 扇出定时任务中有部分目标暂停时，其余启用目标必须正常派发而不被 409 连坐跳过；
// 2) 扇出副目标失败必须回写主 schedule 为 failing，且不能被先/后完成的主目标成功状态覆盖。
test("fanout partial pause does not block healthy targets and peer failure sticks on owner schedule", async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-fanout-fix-"));
  const ownerToken = "ah_fanout_owner";

  const rt = await startHubRuntime({
    configDir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: { AH_API_TOKEN: ownerToken },
  });

  try {
    const owner = new GatewayClient(rt.url, { token: ownerToken });
    const aCreated = await owner.post("/api/v1/agents", { id: "agent-a", name: "Agent A", role: "worker", platform: "generic-http" });
    const bCreated = await owner.post("/api/v1/agents", { id: "agent-b", name: "Agent B", role: "worker", platform: "generic-http" });
    const cliA = new GatewayClient(rt.url, { token: aCreated.token });
    const cliB = new GatewayClient(rt.url, { token: bCreated.token });

    const baseT = Date.parse("2026-11-26T00:10:00Z");
    const t1 = Date.parse("2026-11-26T01:05:00Z");
    const t2 = Date.parse("2026-11-26T02:05:00Z");
    const t3 = Date.parse("2026-11-26T03:05:00Z");

    rt.schedules.upsertForAgent(
      "agent-a",
      "fanout-job",
      {
        name: "双节点扇出",
        driver: "hub",
        cron_expr: "0 * * * *",
        timezone: "UTC",
        overlap_policy: "skip",
        task_template: { to: ["agent-a", "agent-b"], input_text: "测试扇出" },
      },
      { now: baseT }
    );

    // 暂停 agent-b 后 tick：agent-a 必须照常派发
    rt.store.updateAgent("agent-b", { enabled: false });
    const tickPartial = rt.schedules.tick(t1);
    assert.equal(tickPartial.dispatched.length, 1);
    assert.equal(tickPartial.dispatched[0].task_ids.length, 1);
    const partialTid = tickPartial.dispatched[0].task_ids[0];
    assert.equal(rt.store.getTask(partialTid).to_agent_id, "agent-a");
    await cliA.claimTask(partialTid);
    await cliA.complete(partialTid, { summary: "仅 A 完成" });

    // 恢复 agent-b：A 先完成，B 后失败 -> 主 schedule 必须为 failing
    rt.store.updateAgent("agent-b", { enabled: true });
    const tickRun1 = rt.schedules.tick(t2);
    assert.equal(tickRun1.dispatched[0].task_ids.length, 2);
    const [a1, b1] = tickRun1.dispatched[0].task_ids;
    await cliA.claimTask(a1);
    await cliA.complete(a1, { summary: "A 完成" });
    await cliB.claimTask(b1);
    await cliB.fail(b1, { error: "B 执行失败" });
    const afterBfail = rt.schedules.listWithStatus("agent-a", t2 + 10_000).find((s) => s.id === "fanout-job");
    assert.equal(afterBfail.health, "failing");

    // 下一轮：B 先失败，A 后完成 -> 主 schedule 仍必须保持 failing，不得被 A 完成覆盖
    const tickRun2 = rt.schedules.tick(t3);
    assert.equal(tickRun2.dispatched[0].task_ids.length, 2);
    const [a2, b2] = tickRun2.dispatched[0].task_ids;
    await cliB.claimTask(b2);
    await cliB.fail(b2, { error: "B 再次失败" });
    await cliA.claimTask(a2);
    await cliA.complete(a2, { summary: "A 完成" });
    const afterAlate = rt.schedules.listWithStatus("agent-a", t3 + 10_000).find((s) => s.id === "fanout-job");
    assert.equal(afterAlate.health, "failing", "主目标后完成不得覆盖同轮副目标的失败状态");
  } finally {
    await rt.stop();
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// 守护红线：
// 1) 新建 hub 定时若 task_template.to 含不存在的目标返回 400 invalid_target；
// 2) 缩短已有 edge 定时周期不因旧 last_tick_at 立即误炸超时告警；
// 3) listRecentScheduleTasks 窗口函数防止高频任务挤爆低频任务历史；
// 4) 恢复 `ah inbox pop --lease` 传参；
// 5) Web 前端使用 hub_timezone、搜索/面板打开保护草稿以及 home.js 正确展示 noop 打卡与 running 状态。
test("target validation, edge period shrink safety, per-schedule window query, inbox pop --lease, and web view fixes", async () => {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-misc-hub-"));
  const cliDir = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-misc-cli-"));
  const ownerToken = "ah_misc_owner_tok";

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: { AH_API_TOKEN: ownerToken, AH_TIMEZONE: "Asia/Tokyo" },
  });

  try {
    const owner = new GatewayClient(rt.url, { token: ownerToken });
    const workerCreated = await owner.post("/api/v1/agents", { id: "worker-1", name: "Worker 1", role: "worker", platform: "generic-http" });
    const workerClient = new GatewayClient(rt.url, { token: workerCreated.token });

    // 1) 校验 task_template.to 存在性
    await assert.rejects(
      () =>
        owner.upsertSchedule("worker-1", "bad-target", {
          driver: "hub",
          cron_expr: "0 9 * * *",
          task_template: { to: ["worker-1", "ghost-agent"], input_text: "hi" },
        }),
      (err) => err.status === 400 && err.code === "invalid_target"
    );

    // 验证 /api/v1/state 输出 hub_timezone
    const stateRes = await owner.get("/api/v1/state");
    assert.equal(stateRes.hub_timezone, "Asia/Tokyo");

    // 2) 已有 5 天前跑过的 edge 任务把周期从 7d 改为 15m，不得立刻炸出 missed 告警
    const now = Date.now();
    rt.schedules.recordEdgeRun(
      "worker-1",
      "shrink-edge",
      { every: "7d", summary: "五天前跑过" },
      { actor: { kind: "agent", id: "worker-1", role: "worker" }, now: now - 5 * 86_400_000 }
    );
    const shrunk = rt.schedules.upsertForAgent("worker-1", "shrink-edge", { every: "15m" }, { now }).schedule;
    assert.ok(shrunk.next_run_at > now, "缩短周期后 next_run_at 必须以当前时刻重新推算至未来");
    const tickAfterShrink = rt.schedules.tick(now + 1_000);
    assert.equal(tickAfterShrink.missed_alerts.some((a) => a.id === "shrink-edge"), false);

    // 3) 窗口函数防挤占：先写 3 条低频历史，再写 30 条高频更新记录，低频 3 条仍须完整保留
    rt.schedules.upsertForAgent("worker-1", "low-freq", { name: "低频任务", driver: "edge", every: "7d" }, { now });
    rt.schedules.upsertForAgent("worker-1", "high-freq", { name: "高频任务", driver: "edge", every: "5m" }, { now });
    for (let i = 0; i < 3; i++) {
      rt.taskService.ingestScheduleTask({
        agentId: "worker-1",
        scheduleId: "low-freq",
        outcome: "completed",
        summary: `低频第 ${i + 1} 次`,
        now: now - 100_000 + i * 1000,
      });
    }
    for (let i = 0; i < 30; i++) {
      rt.taskService.ingestScheduleTask({
        agentId: "worker-1",
        scheduleId: "high-freq",
        outcome: "completed",
        summary: `高频第 ${i + 1} 次`,
        now: now - 50_000 + i * 1000,
      });
    }
    const lowView = rt.schedules.listWithStatus(null, now).find((s) => s.id === "low-freq");
    assert.equal(lowView.recent_runs.length, 3, "高频任务不得挤爆低频任务的 recent_runs 统计窗口");
    assert.equal(lowView.success_rate, 100);

    // 4) 恢复 `ah inbox pop --lease` 传参
    fs.writeFileSync(
      path.join(cliDir, "config.json"),
      JSON.stringify({ mode: "agent", agentId: "worker-1", hubUrl: rt.url, agentToken: workerCreated.token }),
      { mode: 0o600 }
    );
    const dispatched = await owner.post("/api/v1/tasks", { to: "worker-1", title: "租约测试", input_text: "test" });
    const tid = dispatched.tasks[0].id;
    const silentIo = { log: () => {}, error: () => {} };
    await runInboxCommand(["pop", "--lease", "180"], { configDir: cliDir, io: silentIo });
    const claimedTask = rt.store.getTask(tid);
    assert.equal(claimedTask.state, "working");
    const actualLeaseMs = claimedTask.lease_until - claimedTask.claimed_at;
    assert.ok(actualLeaseMs >= 175_000 && actualLeaseMs <= 185_000, `期望 lease 约 180s，实际为 ${actualLeaseMs}ms`);
    await workerClient.complete(tid, { summary: "done" });

    // 5) Web 前端：hub_timezone 生效、isSchedulePanelOpen 与搜索局部重绘不毁草稿、home.js 状态与时间口径一致
    const {
      isSchedulePanelOpen,
      renderSchedulesView,
    } = await import("../src/web/views/schedules.js");
    const { renderScheduleModal, resetScheduleModalState } = await import("../src/web/components/schedule-modal.js");
    const { renderHomeView } = await import("../src/web/views/home.js");
    const { setState } = await import("../src/web/state.js");

    function makeRichMockContainer() {
      const listeners = new Map();
      const elements = new Map();
      return {
        innerHTML: "",
        elements,
        querySelector(sel) {
          if (!elements.has(sel)) {
            const classes = new Set();
            elements.set(sel, {
              value: "",
              textContent: "",
              innerHTML: "",
              classList: {
                add: (c) => classes.add(c),
                remove: (c) => classes.delete(c),
                toggle: (c, force) => (force ? classes.add(c) : classes.delete(c)),
                has: (c) => classes.has(c),
              },
              addEventListener(ev, fn) {
                listeners.set(`${sel}:${ev}`, fn);
              },
              focus() {},
              getAttribute: () => null,
            });
          }
          return elements.get(sel);
        },
        querySelectorAll() {
          return [];
        },
        trigger(sel, ev, eventObj) {
          const fn = listeners.get(`${sel}:${ev}`);
          if (!fn) throw new Error(`未绑定事件 ${sel}:${ev}`);
          return fn(eventObj);
        },
      };
    }

    setState({
      scheduleFilter: "all",
      scheduleSearch: "",
      showScheduleModal: "hub",
      selectedScheduleKey: null,
      state: {
        hub_url: rt.url,
        hub_timezone: "America/Los_Angeles",
        agents: [
          { id: "worker-1", name: "Worker 1", kind: "cloud", online: true, enabled: true },
        ],
        devices: [],
        tasks: [],
        pending_actions: [],
        schedules: [
          {
            id: "edge-noop",
            agent_id: "worker-1",
            agent_name: "Worker 1",
            name: "空转巡检",
            driver: "edge",
            interval_min: 15,
            enabled: true,
            health: "healthy",
            last_tick_at: now - 30_000,
            last_run_at: null,
            last_outcome: "noop",
          },
          {
            id: "hub-running",
            agent_id: "worker-1",
            agent_name: "Worker 1",
            name: "执行中任务",
            driver: "hub",
            cron_expr: "0 9 * * *",
            enabled: true,
            health: "running",
            last_tick_at: now - 10_000,
            last_run_at: now - 10_000,
          },
        ],
      },
    });

    resetScheduleModalState("hub", null);
    assert.equal(isSchedulePanelOpen(), true);
    const modalContainer = makeRichMockContainer();
    renderScheduleModal(modalContainer, async () => {});
    assert.ok(modalContainer.innerHTML.includes('value="America/Los_Angeles"'), "表单默认时区应采用 hub_timezone");

    const schContainer = makeRichMockContainer();
    renderSchedulesView(schContainer, async () => {});
    schContainer.innerHTML += "<!-- draft-kept -->";
    schContainer.trigger("#sch-search-input", "input", { target: { value: "空转" } });
    assert.ok(schContainer.innerHTML.endsWith("<!-- draft-kept -->"), "搜索输入只应局部刷新列表，绝不能重绘破坏页面结构");
    assert.ok(schContainer.querySelector("#schedules-list-region").innerHTML.includes("空转巡检"));
    assert.equal(schContainer.querySelector("#schedules-list-region").innerHTML.includes("执行中任务"), false);

    setState({ showScheduleModal: null, selectedScheduleKey: null });
    assert.equal(isSchedulePanelOpen(), false);

    const homeContainer = makeRichMockContainer();
    renderHomeView(homeContainer, async () => {});
    assert.match(homeContainer.innerHTML, /自动化/);
    assert.doesNotMatch(homeContainer.innerHTML, /kpi-num-unit|1\/2|待首报|需关注异常/);
    assert.doesNotMatch(schContainer.innerHTML, /待首报/, "已有上报记录的空转任务不能显示为待首报");
  } finally {
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(cliDir, { recursive: true, force: true });
  }
});

test("Issue #33: edge cron 早于名义时点打卡归属本轮并顺延下次预期，高频周期不误吞下轮", async () => {
  const { computeEdgeNextCronRunMs } = await import("../src/core/schedules.mjs");
  const { parseCronExpr } = await import("../src/core/cron.mjs");
  const tz = "Asia/Shanghai";

  // 1) 实测案例：health-daily (30 21 * * *) 在 21:28:26 打卡，应顺延至次日 21:30，而非当日 21:30
  const dailyCron = parseCronExpr("30 21 * * *");
  const earlyCheckin = Date.parse("2026-11-28T21:28:26+08:00");
  const tomorrowSlot = Date.parse("2026-11-29T21:30:00+08:00");
  assert.equal(computeEdgeNextCronRunMs(dailyCron, earlyCheckin, tz), tomorrowSlot);

  // 2) 远早于名义时点（如下午 15:00 手动跑一次）不得跳过今晚 21:30
  const afternoonRun = Date.parse("2026-11-28T15:00:00+08:00");
  const tonightSlot = Date.parse("2026-11-28T21:30:00+08:00");
  assert.equal(computeEdgeNextCronRunMs(dailyCron, afternoonRun, tz), tonightSlot);

  // 3) 高频 cron (*/5 * * * *) 受周期 25% (=75s) 约束：10:01 打卡不吞 10:05；10:04:30 打卡归属 10:05 顺延至 10:10
  const every5m = parseCronExpr("*/5 * * * *");
  assert.equal(
    computeEdgeNextCronRunMs(every5m, Date.parse("2026-11-28T10:01:00+08:00"), tz),
    Date.parse("2026-11-28T10:05:00+08:00")
  );
  assert.equal(
    computeEdgeNextCronRunMs(every5m, Date.parse("2026-11-28T10:04:30+08:00"), tz),
    Date.parse("2026-11-28T10:10:00+08:00")
  );

  // 4) 端到端验证：recordEdgeRun 在 21:28:26 打卡后，23:30:01（名义时点 + 2h 宽限后）tick 仍为 healthy 且无 missed 告警
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-sch-early-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
  });
  try {
    rt.store.createAgent({ id: "muse", name: "Muse", role: "leader", transport: "longpoll" });
    const res = rt.schedules.recordEdgeRun(
      "muse",
      "health-daily",
      {
        name: "健康日报",
        cron_expr: "30 21 * * *",
        timezone: tz,
        outcome: "completed",
        duration_ms: 80_000,
        summary: "Notion 已写入",
      },
      { now: earlyCheckin }
    );
    assert.equal(res.schedule.next_run_at, tomorrowSlot, "早打卡后 next_run_at 应直接顺延至次日 21:30");

    const afterGrace = Date.parse("2026-11-28T23:30:01+08:00");
    const tickRes = rt.schedules.tick(afterGrace);
    assert.equal(tickRes.missed_alerts.length, 0, "当日 23:30 不应再误报 missed");
    const [status] = rt.schedules.listWithStatus("muse", afterGrace);
    assert.equal(status.health, "healthy");
    assert.equal(status.missed, false);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 守护红线：
// 1) 存量带 `REFERENCES agents(id) ON DELETE CASCADE` 外键的 schedules 表自动无损重建去外键；
// 2) deleteAgent 仅删除该 Agent 的 driver='edge' 监控，绝不级联删除 driver='hub' 定时（含 __hub__ 与历史绑定条目）；
// 3) workflow_runs.schedule_id 列平滑迁移。
test("store migration strips schedules FK and deleteAgent preserves hub schedules while removing edge schedules", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-sch-fk-"));
  const dbPath = path.join(dir, "hub.db");
  try {
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL DEFAULT '', os_info TEXT NOT NULL DEFAULT '', transport TEXT NOT NULL DEFAULT 'longpoll', poll_interval_min INTEGER NOT NULL DEFAULT 5, max_concurrent INTEGER NOT NULL DEFAULT 4, summary TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', token_hash TEXT, token_prefix TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, last_seen_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE agents (id TEXT PRIMARY KEY, kind TEXT NOT NULL, device_id TEXT, worker_key TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'worker', platform TEXT NOT NULL DEFAULT 'generic', summary TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', skills_json TEXT NOT NULL DEFAULT '[]', tools_json TEXT NOT NULL DEFAULT '[]', models_json TEXT NOT NULL DEFAULT '[]', default_model TEXT NOT NULL DEFAULT '', approval_policy TEXT NOT NULL DEFAULT 'never', transport TEXT NOT NULL DEFAULT 'poll', poll_interval_min INTEGER NOT NULL DEFAULT 5, webhook_url TEXT NOT NULL DEFAULT '', webhook_secret TEXT NOT NULL DEFAULT '', webhook_header TEXT NOT NULL DEFAULT 'X-A2A-Signature', token_hash TEXT, token_prefix TEXT NOT NULL DEFAULT '', scopes_json TEXT NOT NULL DEFAULT '[]', metadata_json TEXT NOT NULL DEFAULT '{}', enabled INTEGER NOT NULL DEFAULT 1, last_seen_at INTEGER, active_task_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, context_id TEXT NOT NULL, parent_task_id TEXT, run_id TEXT, step_index INTEGER, from_node TEXT NOT NULL, to_agent_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', input_text TEXT NOT NULL DEFAULT '', params_json TEXT NOT NULL DEFAULT '{}', attachments_json TEXT NOT NULL DEFAULT '[]', model TEXT NOT NULL DEFAULT '', state TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 5, source TEXT NOT NULL DEFAULT 'direct', schedule_id TEXT, progress_json TEXT NOT NULL DEFAULT '{}', receipt_json TEXT, error_message TEXT, retry_count INTEGER NOT NULL DEFAULT 0, max_retries INTEGER NOT NULL DEFAULT 2, timeout_sec INTEGER NOT NULL DEFAULT 600, claimed_by TEXT, claimed_at INTEGER, lease_until INTEGER, leader_notified INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER, resolved_at INTEGER, changed_seq INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE workflow_runs (id TEXT PRIMARY KEY, context_id TEXT NOT NULL, playbook_id TEXT, playbook_name TEXT NOT NULL DEFAULT '', from_node TEXT NOT NULL DEFAULT 'owner', title TEXT NOT NULL DEFAULT '', goal_text TEXT NOT NULL DEFAULT '', attachments_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'running', current_step_index INTEGER NOT NULL DEFAULT 0, steps_json TEXT NOT NULL DEFAULT '[]', step_states_json TEXT NOT NULL DEFAULT '[]', final_summary TEXT NOT NULL DEFAULT '', error_message TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER);
      CREATE TABLE schedules (
        id TEXT NOT NULL,
        agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        driver TEXT NOT NULL DEFAULT 'edge',
        cron_expr TEXT NOT NULL DEFAULT '',
        interval_min INTEGER NOT NULL DEFAULT 60,
        timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
        summary TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (agent_id, id)
      );
      INSERT INTO agents (id, kind, name, created_at, updated_at) VALUES ('a1', 'cloud', 'Agent 1', 1000, 1000);
      INSERT INTO schedules (id, agent_id, name, driver, cron_expr, interval_min, summary, enabled)
      VALUES ('legacy-hub', 'a1', '历史Hub定时', 'hub', '0 9 * * *', 1440, '旧摘要', 1),
             ('legacy-edge', 'a1', '历史Edge打卡', 'edge', '', 60, '打卡', 1);
    `);
    rawDb.close();

    const store = new HubStore(dbPath);
    const tableSql = store.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='schedules'").get()?.sql || "";
    assert.equal(/REFERENCES\s+agents/i.test(tableSql), false, "迁移后 schedules 建表 SQL 严禁再含 REFERENCES agents 外键");
    const wfCols = store.db.prepare("PRAGMA table_info(workflow_runs)").all().map((c) => c.name);
    assert.ok(wfCols.includes("schedule_id"), "workflow_runs 应自动迁移增加 schedule_id 列");

    // 虚拟归属 __hub__ 可直接写入
    const hubSch = store.upsertSchedule({
      id: "virtual-hub",
      agent_id: "__hub__",
      name: "全局中台定时",
      driver: "hub",
      cron_expr: "0 8 * * *",
      task_template: { mode: "direct", to: ["a1"], input_text: "hi" },
    });
    assert.equal(hubSch.agent_id, "__hub__");

    // 删除 a1：清理 legacy-edge，但保留 legacy-hub 与 virtual-hub
    assert.equal(store.deleteAgent("a1"), true);
    assert.equal(store.getSchedule("a1", "legacy-edge"), null, "删除 Agent 应清理其 edge 监控");
    assert.ok(store.getSchedule("a1", "legacy-hub"), "删除 Agent 绝不能误删 driver=hub 定时");
    assert.ok(store.getSchedule("__hub__", "virtual-hub"), "删除参与 Agent 绝不能影响 __hub__ 定时");
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 守护红线：
// 1) 中台级 REST API（POST/PUT/DELETE /api/v1/schedules、trigger、ack）严格仅机主可用（Worker/Leader 返回 403）；
// 2) 修改 Hub 定时执行人/模式时保留历史执行记录；
// 3) 端到端覆盖 fanout_summarize（2 步并行+汇总）与 playbook（默认跳过人工确认），验证 workflow_runs.schedule_id 同步、
//    paused_error 与多目标任一失败精准反映到 listWithStatus、overlap 防重入与 target_paused 跳过。
test("hub schedules REST API, fanout_summarize & playbook E2E, history retention on target change, and workflow sync", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-hub-wf-sch-"));
  const ownerToken = "ah_hub_wf_owner";
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: { AH_API_TOKEN: ownerToken },
  });

  try {
    const owner = new GatewayClient(rt.url, { token: ownerToken });
    const aRes = await owner.post("/api/v1/agents", { id: "alpha", name: "Alpha", role: "worker", platform: "generic-http" });
    const bRes = await owner.post("/api/v1/agents", { id: "beta", name: "Beta", role: "worker", platform: "generic-http" });
    const mRes = await owner.post("/api/v1/agents", { id: "muse", name: "Muse", role: "leader", platform: "muse" });

    const cliA = new GatewayClient(rt.url, { token: aRes.token });
    const cliB = new GatewayClient(rt.url, { token: bRes.token });
    const cliM = new GatewayClient(rt.url, { token: mRes.token });

    // 1) 权限校验：Worker 无权调中台级定时写接口；Leader 对 ≥30 分钟中台定时拥有管理权（<30 分钟被拦截）
    await assert.rejects(
      () => cliM.post("/api/v1/schedules", { name: "过频", cron_expr: "*/10 * * * *", task_template: { to: ["alpha"], input_text: "x" } }),
      (err) => err.status === 400 && err.code === "leader_interval_too_short"
    );
    await assert.rejects(
      () => cliA.post("/api/v1/schedules", { name: "越权", cron_expr: "0 9 * * *", task_template: { to: ["alpha"], input_text: "x" } }),
      (err) => err.status === 403
    );

    // 2) 创建多目标并行 + 收尾汇总定时任务（steps + summarize_by）
    const created = await owner.post("/api/v1/schedules", {
      id: "daily-fanout-sum",
      name: "每日双路并行汇总",
      cron_expr: "0 9 * * *",
      timezone: "UTC",
      task_template: {
        steps: [{ name: "双路收集", agents: ["alpha", "beta"] }],
        summarize_by: "muse",
        summarize_prompt: "请汇总两路结果",
        input_text: "收集今日信息",
      },
    });
    assert.equal(created.schedule.agent_id, "__hub__");
    assert.equal(created.schedule.driver, "hub");

    // 立即触发 -> 生成 workflow_run（带 schedule_id）与第 1 步 2 个并行任务
    const trig1 = await owner.post("/api/v1/schedules/daily-fanout-sum/trigger", {});
    assert.ok(trig1.workflow_run?.id);
    assert.equal(trig1.workflow_run.schedule_id, "daily-fanout-sum");
    assert.equal(trig1.tasks.length, 2);

    // 运行中时，tick() 到期必须被 overlap_skipped 拦截
    rt.store.upsertSchedule({ id: "daily-fanout-sum", agent_id: "__hub__", next_run_at: Date.now() - 1000 }, { eventType: null });
    const overlapTick = rt.schedules.tick(Date.now());
    assert.ok(overlapTick.skipped.some((s) => s.id === "daily-fanout-sum" && s.reason === "overlap_skipped"));

    // 第 1 步两个 Agent 完成 -> 自动触发第 2 步 muse 汇总（且第 1 步完成后不得提前抢写 last_outcome="completed"）
    const [tA, tB] = trig1.tasks;
    await cliA.claimTask(tA.id);
    await cliA.complete(tA.id, { summary: "Alpha 产出" });
    await cliB.claimTask(tB.id);
    await cliB.complete(tB.id, { summary: "Beta 产出" });

    // 第 1 步刚完时 workflow 处于第 2 步 running，listWithStatus 应识别为 running，且 last_outcome 未被抢写为 completed
    const midStatus = (await owner.get("/api/v1/schedules")).schedules.find((s) => s.id === "daily-fanout-sum");
    assert.equal(midStatus.health, "running");
    assert.equal(midStatus.last_outcome, null, "多步流进行中不得被 task-service 抢写 last_outcome");
    assert.equal(midStatus.steps_count, 1);
    assert.equal(midStatus.total_steps, 2);
    assert.equal(midStatus.summarize_by, "muse");
    assert.deepEqual(midStatus.resolved_targets, ["alpha", "beta", "muse"]);

    const step2Tasks = rt.store.listTasks({ run_id: trig1.workflow_run.id, step_index: 1 });
    assert.equal(step2Tasks.length, 1);
    assert.equal(step2Tasks[0].to_agent_id, "muse");
    assert.equal(step2Tasks[0].schedule_id, "daily-fanout-sum");

    await cliM.claimTask(step2Tasks[0].id);
    await cliM.complete(step2Tasks[0].id, { summary: "Muse 汇总结论" });

    const doneStatus = (await owner.get("/api/v1/schedules")).schedules.find((s) => s.id === "daily-fanout-sum");
    assert.equal(doneStatus.health, "healthy");
    assert.equal(doneStatus.last_outcome, "completed");
    assert.equal(doneStatus.last_run.workflow_status, "completed");
    assert.equal(doneStatus.last_run.targets_summary.length, 3);
    assert.equal(doneStatus.recent_runs.filter((r) => r.source === "workflow").length, 1, "2 步协作应聚合为 1 轮次记录而非 3 条碎片");
    assert.equal(doneStatus.recent_runs.filter((r) => r.state === "skipped_overlap").length, 1, "并发防重入跳过也应保留在时间线中");

    // 3) 修改执行人（甚至某目标已禁用）并去掉收尾 -> 必须保存成功且历史 recent_runs 完整保留
    rt.store.updateAgent("beta", { enabled: false });
    await owner.put("/api/v1/schedules/daily-fanout-sum", {
      name: "改版后直派",
      cron_expr: "30 9 * * *",
      task_template: { to: ["alpha", "beta"], input_text: "改版任务" },
    });
    const afterEdit = (await owner.get("/api/v1/schedules")).schedules.find((s) => s.id === "daily-fanout-sum");
    assert.equal(afterEdit.name, "改版后直派");
    assert.equal(afterEdit.steps_count, 1);
    assert.equal(afterEdit.total_steps, 1);
    assert.equal(afterEdit.summarize_by, null);
    assert.equal(afterEdit.recent_runs.filter((r) => r.source === "workflow").length, 1, "修改执行人与步骤不得丢失历史记录");
    rt.store.updateAgent("beta", { enabled: true });

    // 4) 多步定时（统一 steps 数组，默认 confirm_after: false）：无人值守顺畅推进并感知失败与 ack
    await owner.post("/api/v1/schedules", {
      id: "nightly-dev",
      name: "夜间功能巡检开发",
      cron_expr: "0 2 * * *",
      timezone: "UTC",
      task_template: {
        steps: [
          { name: "技术方案", agents: ["muse"], instruction: "制定方案" },
          { name: "编码修复", agents: ["alpha"], instruction: "修改代码" },
          { name: "测试验收", agents: ["beta"], instruction: "运行测试" },
        ],
        input_text: "夜间自动修复并验证",
      },
    });
    const pbTrig = await owner.post("/api/v1/schedules/nightly-dev/trigger", {});
    const pbRunId = pbTrig.workflow_run.id;
    assert.equal(pbTrig.workflow_run.steps.every((s) => s.confirm_after === false), true, "默认应关闭确认卡点");

    // 第 1 步完成直接进第 2 步（不卡在 waiting_confirm）
    await cliM.claimTask(pbTrig.tasks[0].id);
    await cliM.complete(pbTrig.tasks[0].id, { summary: "方案完成" });
    const pbRunMid = rt.store.getWorkflowRun(pbRunId);
    assert.equal(pbRunMid.status, "running");
    assert.equal(pbRunMid.current_step_index, 1);

    // 第 2 步失败 -> workflow 进入 paused_error，定时条目标红 failing，ack 后消红
    const codeTask = rt.store.listTasks({ run_id: pbRunId, step_index: 1 })[0];
    await cliA.claimTask(codeTask.id);
    await cliA.fail(codeTask.id, { error: "编译报错" });
    const pbFailView = (await owner.get("/api/v1/schedules")).schedules.find((s) => s.id === "nightly-dev");
    assert.equal(pbFailView.health, "failing");
    assert.match(pbFailView.last_run.error_message, /编译报错/);

    await owner.post("/api/v1/schedules/nightly-dev/ack", {});
    const pbAckedView = (await owner.get("/api/v1/schedules")).schedules.find((s) => s.id === "nightly-dev");
    assert.notEqual(pbAckedView.health, "failing");

    // 5) 删除中台定时条目
    await owner.del("/api/v1/schedules/nightly-dev");
    const afterDel = (await owner.get("/api/v1/schedules")).schedules.some((s) => s.id === "nightly-dev");
    assert.equal(afterDel, false);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 守护红线：cron-human.js 人话时间双向转换、极简标签格式化与浏览器端下次触发预览精确可靠
test("cron-human.js: bidirectional conversion, human labels, and next-run preview", async () => {
  const {
    cronToHumanState,
    formatHumanSchedule,
    humanToCron,
    previewNextRunText,
  } = await import("../src/web/cron-human.js");

  assert.deepEqual(humanToCron({ freq: "daily", hour: 8, minute: 30 }).cron_expr, "30 8 * * *");
  assert.deepEqual(humanToCron({ freq: "weekdays", hour: 9, minute: 0 }).cron_expr, "0 9 * * 1-5");
  assert.deepEqual(humanToCron({ freq: "weekly", hour: 8, minute: 30, weekdays: [5, 1, 3] }).cron_expr, "30 8 * * 1,3,5");
  assert.deepEqual(humanToCron({ freq: "monthly", hour: 10, minute: 0, monthDay: 1 }).cron_expr, "0 10 1 * *");
  assert.deepEqual(humanToCron({ freq: "interval", intervalVal: 15, intervalUnit: "m" }).cron_expr, "*/15 * * * *");
  assert.deepEqual(humanToCron({ freq: "interval", intervalVal: 6, intervalUnit: "d" }), {
    cron_expr: "",
    every: "6d",
    interval_min: 8640,
  });

  assert.equal(cronToHumanState("30 8 * * *").freq, "daily");
  assert.equal(cronToHumanState("0 9 * * 1-5").freq, "weekdays");
  assert.deepEqual(cronToHumanState("30 8 * * 1,3,5").weekdays, [1, 3, 5]);
  assert.equal(cronToHumanState("0 10 1 * *").monthDay, 1);
  assert.equal(cronToHumanState("*/15 * * * *").intervalVal, 15);
  assert.equal(cronToHumanState("", 8640).intervalUnit, "d");
  assert.equal(cronToHumanState("15 9 1,15 * *").freq, "custom");

  assert.equal(formatHumanSchedule({ cron_expr: "30 8 * * *" }), "每天 08:30");
  assert.equal(formatHumanSchedule({ cron_expr: "0 9 * * 1-5" }), "工作日 09:00");
  assert.equal(formatHumanSchedule({ cron_expr: "30 8 * * 1,3,5" }), "每周一、三、五 08:30");
  assert.equal(formatHumanSchedule({ cron_expr: "0 10 1 * *" }), "每月 1 日 10:00");
  assert.equal(formatHumanSchedule({ cron_expr: "*/15 * * * *" }), "每 15 分钟");
  assert.equal(formatHumanSchedule({ cron_expr: "", interval_min: 8640 }), "每 6 天");
  assert.equal(formatHumanSchedule({ cron_expr: "15 9 1,15 * *" }), "15 9 1,15 * *");

  const anchor = Date.parse("2026-11-26T10:00:00+08:00");
  assert.equal(previewNextRunText({ cron_expr: "0 20 * * *" }, "Asia/Shanghai", anchor), "下次触发：今天 20:00");
  assert.equal(previewNextRunText({ cron_expr: "30 8 * * *" }, "Asia/Shanghai", anchor), "下次触发：明天 08:30");
  assert.equal(previewNextRunText({ cron_expr: "0 9 4 12 *" }, "Asia/Shanghai", anchor), "下次触发：12月4日 09:00");
  assert.equal(previewNextRunText({ cron_expr: "invalid-cron" }, "Asia/Shanghai", anchor), "Cron 表达式格式有误");
});

// Phase 2 守护红线：
// 1) Leader 管理全部 Hub 定时（含机主创建的）+ created_by/updated_by 来源审计列迁移与解析；
// 2) ≥30 分钟防刷护栏（拦截 every/interval_min/复杂 Cron 如 */5 与 0,15,30,45），机主 5 分钟依然放行；
// 3) Worker / Device 严禁写入 Hub 定时（403）；
// 4) Edge 自管定时铁律：Leader 尝试修改/删除/触发/ack Edge 定时严格 403 edge_self_managed；
// 5) ExternalNotifier 收到 schedule.leader_changed 立即推送机主（无论 AH_NOTIFY_ON）；
// 6) Edge 抽屉「派任务让它调整」按钮写入 showDispatchModal + dispatchGoalPrefill，Hub 抽屉展示来源审计。
test("Phase 2: Leader Hub schedule governance, 30m guardrail, Edge immutability, notifier audit, and drawer UX", async () => {
  const { LEADER_MIN_INTERVAL_MIN } = await import("../src/core/schedules.mjs");
  assert.equal(LEADER_MIN_INTERVAL_MIN, 30);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-sch-phase2-"));
  const ownerToken = "ah_p2_owner_tok";
  const sentAlerts = [];

  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: {
      AH_API_TOKEN: ownerToken,
      AH_NOTIFY_ON: "action",
      AH_BARK_URL: "https://bark.example.test/push",
    },
  });
  rt.notifier.fetchFn = async (_url, init) => {
    sentAlerts.push(JSON.parse(init.body));
    return { ok: true, status: 200 };
  };

  try {
    const owner = new GatewayClient(rt.url, { token: ownerToken });
    const museRes = await owner.post("/api/v1/agents", { id: "muse", name: "Muse", role: "leader", platform: "muse" });
    const workerRes = await owner.post("/api/v1/agents", { id: "worker-a", name: "Worker A", role: "worker", platform: "generic-http" });
    const devRes = await pairTestDevice(owner, { id: "mac-1", name: "Mac 1" });

    const muse = new GatewayClient(rt.url, { token: museRes.token });
    const worker = new GatewayClient(rt.url, { token: workerRes.token });
    const device = new GatewayClient(rt.url, { token: devRes.token });

    // 1) 机主可创建 5 分钟 / 15 分钟高频 Hub 定时；Leader 试图设 <30 分钟被精确拦截
    const ownerFast = await owner.post("/api/v1/schedules", {
      id: "owner-fast-job",
      name: "机主高频巡检",
      every: "5m",
      task_template: { to: ["worker-a"], input_text: "快速检查" },
    });
    assert.equal(ownerFast.schedule.created_by, "owner");
    assert.equal(ownerFast.schedule.updated_by, "owner");

    const ownerFifteen = await owner.post("/api/v1/schedules", {
      id: "owner-15m-job",
      name: "机主15分定时",
      interval_min: 15,
      task_template: { to: ["worker-a"], input_text: "15m check" },
    });
    assert.equal(ownerFifteen.schedule.interval_min, 15);

    for (const badTiming of [
      { every: "15m" },
      { interval_min: 10 },
      { cron_expr: "*/5 * * * *" },
      { cron_expr: "0,15,30,45 * * * *" },
      { cron_expr: "0,10,20,30,40,50 * * * *" },
      { cron_expr: "10,50 * * * *" },
    ]) {
      await assert.rejects(
        () =>
          muse.post("/api/v1/schedules", {
            name: "高频探测",
            ...badTiming,
            task_template: { to: ["worker-a"], input_text: "ping" },
          }),
        (err) => err.status === 400 && err.code === "leader_interval_too_short"
      );
    }

    // 2) 权限边界：Worker 查看 /api/v1/schedules 只能看自身（查他人 403），Device 全拒；两者调用中台 Hub 写/触发/消红接口严格 403
    const workerSelfList = await worker.get("/api/v1/schedules");
    assert.ok(Array.isArray(workerSelfList.schedules));
    assert.ok(workerSelfList.schedules.every((s) => s.agent_id === "worker-a" || (s.driver === "hub" && (s.resolved_targets || s.task_template?.to || []).includes("worker-a"))));
    await assert.rejects(() => worker.get("/api/v1/schedules?agent_id=muse"), (err) => err.status === 403);
    await assert.rejects(() => device.get("/api/v1/schedules"), (err) => err.status === 403);
    for (const badCli of [worker, device]) {
      await assert.rejects(
        () =>
          badCli.post("/api/v1/schedules", {
            name: "非法创建",
            every: "1h",
            task_template: { to: ["worker-a"], input_text: "bad" },
          }),
        (err) => err.status === 403
      );
      await assert.rejects(
        () => badCli.put("/api/v1/schedules/owner-fast-job", { enabled: false }),
        (err) => err.status === 403
      );
      await assert.rejects(
        () => badCli.post("/api/v1/schedules/owner-fast-job/trigger", {}),
        (err) => err.status === 403
      );
      await assert.rejects(
        () => badCli.post("/api/v1/schedules/owner-fast-job/ack", {}),
        (err) => err.status === 403
      );
      await assert.rejects(() => badCli.del("/api/v1/schedules/owner-fast-job"), (err) => err.status === 403);
    }

    // 3) Leader 新建/修改/暂停/恢复/触发/删除 Hub 定时（含机主建的定时）+ 来源审计 + 通知推送
    const leaderCreated = await muse.post("/api/v1/schedules", {
      id: "leader-hourly",
      name: "总管每小时日报",
      every: "1h",
      task_template: { to: ["worker-a"], input_text: "汇总状态" },
    });
    assert.equal(leaderCreated.schedule.created_by, "muse");
    assert.equal(leaderCreated.schedule.updated_by, "muse");

    // 边界 30 分钟正好放行
    const leader30m = await muse.post("/api/v1/schedules", {
      id: "leader-30m",
      name: "总管半小时巡检",
      cron_expr: "*/30 * * * *",
      task_template: { to: ["worker-a"], input_text: "30m check" },
    });
    assert.equal(leader30m.schedule.interval_min, 30);

    // Leader 修改机主建的定时（不改周期可改名/暂停，updated_by 记为 muse，created_by 保持 owner；但恢复 <30m 高频定时必被拦截）
    await muse.put("/api/v1/schedules/owner-fast-job", { name: "机主高频巡检（总管调整名）" });
    await muse.put("/api/v1/schedules/owner-fast-job", { enabled: false });
    await assert.rejects(
      () => muse.put("/api/v1/schedules/owner-fast-job", { enabled: true }),
      (err) => err.status === 400 && err.code === "leader_interval_too_short"
    );

    const listFromLeader = (await muse.get("/api/v1/schedules")).schedules;
    const editedOwnerSch = listFromLeader.find((s) => s.id === "owner-fast-job");
    assert.equal(editedOwnerSch.created_by, "owner");
    assert.equal(editedOwnerSch.created_by_name, "机主");
    assert.equal(editedOwnerSch.updated_by, "muse");
    assert.equal(editedOwnerSch.updated_by_name, "Muse");

    await owner.put("/api/v1/schedules/owner-fast-job", { enabled: true });

    // ≥30m 的定时可由 Leader 正常暂停与恢复
    await muse.put("/api/v1/schedules/leader-hourly", { enabled: false });
    await muse.put("/api/v1/schedules/leader-hourly", { enabled: true });

    const ownerTrig = await muse.post("/api/v1/schedules/owner-fast-job/trigger", {});
    assert.equal(ownerTrig.task.from_node, "muse", "Leader 触发定时任务的 from_node 须记录为 Leader 自身 ID");

    const leaderSchView = listFromLeader.find((s) => s.id === "leader-hourly");
    assert.equal(leaderSchView.created_by, "muse");
    assert.equal(leaderSchView.created_by_name, "Muse");

    await muse.del("/api/v1/schedules/owner-fast-job");
    assert.equal(rt.store.getSchedule("__hub__", "owner-fast-job"), null);

    // 验证 ExternalNotifier 推送了 created / updated / paused / resumed / deleted 审计通知
    await new Promise((r) => setTimeout(r, 20));
    const expectedTitles = [
      "a2a-hub · 总管新建了定时任务",
      "a2a-hub · 总管修改了定时任务",
      "a2a-hub · 总管暂停了定时任务",
      "a2a-hub · 总管恢复了定时任务",
      "a2a-hub · 总管删除了定时任务",
    ];
    for (const t of expectedTitles) {
      assert.ok(sentAlerts.some((a) => a.title === t), `缺少审计推送标题: ${t}`);
    }
    const createdAlert = sentAlerts.find((a) => a.title === "a2a-hub · 总管新建了定时任务" && a.body.includes("总管每小时日报"));
    assert.ok(createdAlert, "审计推送正文应包含定时名称");
    assert.ok(createdAlert.body.includes("总管: Muse"), `审计推送正文应包含总管显示名: ${createdAlert.body}`);

    // 4) Edge 自管定时铁律：Leader 不可修改/删除/触发/ack Edge 定时
    await worker.post("/api/v1/schedules/worker-edge-cron/runs", {
      name: "外部脚本日报",
      cron_expr: "0 8 * * *",
      summary: "ok",
    });

    for (const fn of [
      () => muse.put("/api/v1/schedules/worker-edge-cron", { name: "篡改" }),
      () => muse.del("/api/v1/schedules/worker-edge-cron"),
      () => muse.post("/api/v1/schedules/worker-edge-cron/trigger", {}),
      () => muse.post("/api/v1/schedules/worker-edge-cron/ack", {}),
      () => Promise.resolve().then(() => rt.schedules.upsertForAgent("worker-a", "worker-edge-cron", { name: "篡改" }, { actor: { kind: "agent", id: "muse", role: "leader" } })),
      () => Promise.resolve().then(() => rt.schedules.deleteForAgent("worker-a", "worker-edge-cron", { actor: { kind: "agent", id: "muse", role: "leader" } })),
    ]) {
      await assert.rejects(fn, (err) => (err.status === 403 || err.statusCode === 403) && err.code === "edge_self_managed");
    }

    // 5) Web 前端：Edge 抽屉「派任务让它调整」按钮与 Hub 抽屉来源审计展示
    const { renderScheduleDrawer } = await import("../src/web/components/schedule-drawer.js");
    const { renderDispatchModal, resetDispatchModalState } = await import("../src/web/components/dispatch-modal.js");
    const { setState, store } = await import("../src/web/state.js");

    function makeDrawerMock() {
      const listeners = new Map();
      const elements = new Map();
      return {
        innerHTML: "",
        querySelector(sel) {
          if (!elements.has(sel)) {
            elements.set(sel, {
              addEventListener(ev, fn) {
                listeners.set(`${sel}:${ev}`, fn);
              },
              getAttribute: () => null,
            });
          }
          return elements.get(sel);
        },
        querySelectorAll() {
          return [];
        },
        trigger(sel, ev, eventObj) {
          const fn = listeners.get(`${sel}:${ev}`);
          if (!fn) throw new Error(`未绑定事件 ${sel}:${ev}`);
          return fn(eventObj);
        },
      };
    }

    const latestSchedules = (await owner.get("/api/v1/schedules")).schedules;
    const latestAgents = rt.store.listAgents();
    setState({
      scheduleDrawerTab: "edit",
      showDispatchModal: false,
      dispatchGoalPrefill: "",
      dispatchPreselect: [],
      selectedScheduleKey: "worker-a:::worker-edge-cron",
      state: {
        hub_url: rt.url,
        agents: latestAgents,
        devices: [],
        schedules: latestSchedules,
      },
    });

    const drawerRoot = makeDrawerMock();
    renderScheduleDrawer(drawerRoot, async () => {});
    assert.ok(drawerRoot.innerHTML.includes("派任务让它调整"), "Edge 抽屉应包含「派任务让它调整」按钮");
    assert.ok(drawerRoot.innerHTML.includes("sch-edge-dispatch-adjust"));

    drawerRoot.trigger("#sch-edge-dispatch-adjust", "click", {});
    assert.equal(store.showDispatchModal, true);
    assert.equal(store.dispatchMode, "quick");
    assert.deepEqual(store.dispatchPreselect, ["worker-a"]);
    assert.ok(store.dispatchGoalPrefill.includes("外部脚本日报"));
    assert.ok(store.dispatchGoalPrefill.includes("worker-edge-cron"));

    resetDispatchModalState();
    const modalRoot = makeDrawerMock();
    renderDispatchModal(modalRoot, async () => {});
    assert.ok(modalRoot.innerHTML.includes("外部脚本日报"), "dispatch-modal 应预填 dispatchGoalPrefill");

    // Hub 抽屉显示来源审计
    setState({ selectedScheduleKey: "__hub__:::leader-hourly", scheduleDrawerTab: "edit" });
    const hubDrawerRoot = makeDrawerMock();
    renderScheduleDrawer(hubDrawerRoot, async () => {});
    assert.ok(hubDrawerRoot.innerHTML.includes("由 Muse 创建"), `Hub 抽屉应展示来源审计: ${hubDrawerRoot.innerHTML.slice(0, 800)}`);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P1/P2 回归钉子：恢复高频拦截、非改排期放行、权限白名单、Playbook跳过、paused_error解锁、__hub__过滤与安全检查", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-sch-reg-"));
  const ownerToken = "ah_reg_owner_tok";
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: { AH_API_TOKEN: ownerToken, AH_TIMEZONE: "Asia/Shanghai" },
  });

  try {
    const owner = new GatewayClient(rt.url, { token: ownerToken });
    const museRes = await owner.post("/api/v1/agents", { id: "muse", name: "Muse", role: "leader", platform: "muse" });
    const a1Res = await owner.post("/api/v1/agents", { id: "agent-1", name: "Agent 1", role: "worker", platform: "generic-http" });
    const a2Res = await owner.post("/api/v1/agents", { id: "agent-2", name: "Agent 2", role: "worker", platform: "generic-http" });
    const ctlRes = issueTestOAuthController(rt.store, { name: "外部控制端" });
    const devRes = await pairTestDevice(owner, { id: "dev-x", name: "Dev X" });

    const muse = new GatewayClient(rt.url, { token: museRes.token });
    const a1 = new GatewayClient(rt.url, { token: a1Res.token });
    const ctl = new GatewayClient(rt.url, { token: ctlRes.accessToken });

    // P2-1: 禁止创建保留 ID __hub__ 与 owner 的 Agent
    for (const reservedId of ["__hub__", "owner"]) {
      await assert.rejects(
        () => owner.post("/api/v1/agents", { id: reservedId, name: `冒充${reservedId}`, role: "worker" }),
        (err) => err.status === 400 && err.code === "reserved_agent_id"
      );
      assert.throws(
        () => rt.store.createAgent({ id: reservedId, name: `直接创建${reservedId}` }),
        (err) => err.statusCode === 400 && err.code === "reserved_agent_id"
      );
    }

    // P2-3: core/schedules.mjs 不得反向依赖 web/cron-human.js
    const schedulesSrc = fs.readFileSync(path.resolve("src/core/schedules.mjs"), "utf8");
    assert.equal(schedulesSrc.includes("cron-human"), false, "core 层不得反向依赖 src/web/cron-human.js");

    // P1-1 & P1-2: 机主暂停的高频 <30m 定时不可被 Leader 恢复；但未改排期（含重传相同排期）改名/暂停放行
    await owner.post("/api/v1/schedules", {
      id: "owner-paused-5m",
      name: "机主已暂停高频",
      every: "5m",
      enabled: false,
      task_template: { to: ["agent-1"], input_text: "fast" },
    });
    await assert.rejects(
      () => muse.put("/api/v1/schedules/owner-paused-5m", { enabled: true }),
      (err) => err.status === 400 && err.code === "leader_interval_too_short"
    );
    await owner.put("/api/v1/schedules/owner-paused-5m", { enabled: true });
    const renamedSameTiming = await muse.put("/api/v1/schedules/owner-paused-5m", {
      name: "重传相同排期改名",
      every: "5m",
      interval_min: 5,
      timezone: "Asia/Shanghai",
    });
    assert.equal(renamedSameTiming.schedule.name, "重传相同排期改名");
    const pausedSameTiming = await muse.put("/api/v1/schedules/owner-paused-5m", {
      enabled: false,
      interval_min: 5,
    });
    assert.equal(pausedSameTiming.schedule.enabled, false);

    // P1-2 前端: 编辑已有定时未动时间控件时，buildHubSchedulePayload 不携带排期字段
    const { createHubFormDraft, buildHubSchedulePayload } = await import("../src/web/components/schedule-form.js");
    const ownerFastRow = rt.schedules.listWithStatus().find((s) => s.id === "owner-paused-5m");
    const draftEdit = createHubFormDraft({
      existing: ownerFastRow,
      agents: rt.store.listAgents(),
    });
    draftEdit.name = "前端仅改名";
    const editPayload = buildHubSchedulePayload(draftEdit, { isCreate: false });
    assert.equal(editPayload.cron_expr, undefined);
    assert.equal(editPayload.every, undefined);
    assert.equal(editPayload.interval_min, undefined);
    assert.equal(editPayload.timezone, undefined);

    // 跨午夜（50,10 0,23 * * *）与每月 1 号短间隔 Cron（0,10 0 1 * *）被护栏拦截
    for (const badCron of ["50,10 0,23 * * *", "0,10 0 1 * *"]) {
      await assert.rejects(
        () => muse.post("/api/v1/schedules", {
          name: "跨界高频",
          cron_expr: badCron,
          task_template: { to: ["agent-1"], input_text: "ping" },
        }),
        (err) => err.status === 400 && err.code === "leader_interval_too_short"
      );
    }

    // P2-2: 步骤中或 params 中夹带执行控制字段被拦截，且步骤非白名单字段与已废除字段被拒绝
    await assert.rejects(
      () => owner.post("/api/v1/schedules", {
        name: "恶意覆盖",
        every: "1h",
        task_template: {
          steps: [{ name: "坏步", agents: ["agent-1"], command: "id" }],
          input_text: "bad",
        },
      }),
      (err) => err.status === 400 && err.code === "exec_control_key_forbidden"
    );
    await assert.rejects(
      () => owner.post("/api/v1/schedules", {
        name: "废除字段",
        every: "1h",
        task_template: {
          mode: "playbook",
          playbook_id: "research-synth",
          input_text: "bad",
        },
      }),
      (err) => err.status === 400 && err.code === "invalid_mode"
    );

    // P1-3: 服务层白名单默认拒绝（controller / device 直调 upsertForAgent / deleteForAgent 操作他人 Edge 一律 403）
    await a1.post("/api/v1/schedules/agent1-edge/runs", { name: "A1自管", every: "1h", summary: "ok" });
    for (const badActor of [
      { kind: "controller", id: "ctl_x" },
      { kind: "device", id: "dev_x" },
      { kind: "device", id: "agent-1" },
    ]) {
      assert.throws(
        () => rt.schedules.upsertForAgent("agent-1", "agent1-edge", { name: "越权改" }, { actor: badActor }),
        (err) => err.statusCode === 403
      );
      assert.throws(
        () => rt.schedules.deleteForAgent("agent-1", "agent1-edge", { actor: badActor }),
        (err) => err.statusCode === 403
      );
      assert.throws(
        () => rt.schedules.recordEdgeRun("agent-1", "agent1-edge", { summary: "冒报" }, { actor: badActor }),
        (err) => err.statusCode === 403
      );
    }
    // controller 经 MCP 创建 Hub 定时审计记为 controller:<id>，不伪装成 owner
    const ctlHubRpc = await ctl.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 77,
      method: "tools/call",
      params: {
        name: "a2a_create_schedule",
        arguments: {
          schedule_id: "ctl-hub-1h",
          name: "控制端定时",
          every: "1h",
          to: ["agent-1"],
          input_text: "hello",
        },
      },
    });
    assert.equal(ctlHubRpc.result.isError, false);
    assert.equal(ctlHubRpc.result.structuredContent.schedule.created_by, `controller:${ctlRes.controller.id}`);

    // P1-6: GET /api/v1/agents/:agentId/schedules 包含打给该 Agent 的 __hub__ 定时，muted_schedules 仅含自身 edge 静默项
    await owner.post("/api/v1/schedules", {
      id: "hub-for-a1",
      name: "中台派给A1",
      every: "1h",
      enabled: false,
      task_template: { to: ["agent-1"], input_text: "check" },
    });
    await owner.put("/api/v1/schedules/agent1-edge", { agent_id: "agent-1", enabled: false });
    const a1RestSchedules = await a1.get("/api/v1/schedules?agent_id=agent-1");
    assert.equal(a1RestSchedules.schedules.some((s) => s.id === "hub-for-a1"), false, "Worker 不应看到 Hub 定时");
    assert.deepEqual(a1RestSchedules.muted_schedules, ["agent1-edge"]);
    const ownerA1Schedules = await owner.get("/api/v1/schedules?agent_id=agent-1");
    assert.ok(ownerA1Schedules.schedules.some((s) => s.id === "hub-for-a1" && s.agent_id === "__hub__"));

    // P1-4: 多步定时任一步骤目标全禁用时 tick() 记 skipped_paused 而非 failed
    const baseNow = Date.parse("2026-12-01T00:00:00Z");
    rt.schedules.upsertHubSchedule("pb-partial-paused", {
      name: "步骤目标禁用",
      every: "1h",
      task_template: {
        steps: [
          { name: "调研", agents: ["agent-1"] },
          { name: "汇总", agents: ["agent-2"] },
        ],
        input_text: "测试步骤禁用",
      },
    }, { now: baseNow });
    rt.store.updateAgent("agent-2", { enabled: false });
    const pbTick = rt.schedules.tick(baseNow + 61 * 60_000);
    assert.equal(pbTick.failed.length, 0, "步骤目标禁用不得记 failed");
    assert.ok(pbTick.skipped.some((s) => s.id === "pb-partial-paused" && s.reason === "target_paused"));
    const pbRow = rt.store.getSchedule("__hub__", "pb-partial-paused");
    assert.equal(pbRow.recent_ticks.at(-1)?.outcome, "skipped_paused");
    assert.match(pbRow.recent_ticks.at(-1)?.summary || "", /汇总/);
    assert.equal(pbRow.last_task_id, null);
    rt.store.updateAgent("agent-2", { enabled: true });

    // P1-5: per_run 模式下进入 paused_error 后，下轮 tick 不被永久 overlap_skipped 锁死；acknowledge() 同步收口 paused_error
    rt.schedules.upsertHubSchedule("fanout-paused-err", {
      name: "汇总报错恢复测试",
      every: "1h",
      task_template: {
        steps: [{ name: "双路执行", agents: ["agent-1", "agent-2"] }],
        summarize_by: "muse",
        input_text: "两路汇总",
      },
    }, { now: baseNow });
    const tDue1 = baseNow + 61 * 60_000;
    const tick1 = rt.schedules.tick(tDue1);
    assert.ok(tick1.dispatched.some((d) => d.id === "fanout-paused-err"));
    const run1 = rt.store.listRecentScheduleWorkflowRuns(["fanout-paused-err"], 5)[0];
    assert.ok(run1);
    const runTasks = rt.store.listTasks({ run_id: run1.id });
    rt.taskService.claimTaskById(runTasks[0].id, { claimant: runTasks[0].to_agent_id });
    rt.taskService.fail(runTasks[0].id, { actorId: runTasks[0].to_agent_id, error: "模拟步1失败", retryable: false });
    rt.taskService.claimTaskById(runTasks[1].id, { claimant: runTasks[1].to_agent_id });
    rt.taskService.complete(runTasks[1].id, { actorId: runTasks[1].to_agent_id, summary: "ok", text: "ok" });
    const pausedWf = rt.store.getWorkflowRun(run1.id);
    assert.equal(pausedWf.status, "paused_error");

    // 下轮到点 tick 不被 overlap_skipped 锁死，能够正常派发新一轮
    const tDue2 = tDue1 + 61 * 60_000;
    const tick2 = rt.schedules.tick(tDue2);
    assert.equal(tick2.skipped.some((s) => s.id === "fanout-paused-err" && s.reason === "overlap_skipped"), false);
    assert.ok(tick2.dispatched.some((d) => d.id === "fanout-paused-err"));

    // 取消新轮任务后对旧 paused_error 做 acknowledge()，应同步把旧 paused_error workflow_run 收口为 canceled 并清红
    const run2 = rt.store.listRecentScheduleWorkflowRuns(["fanout-paused-err"], 5).find((w) => w.id !== run1.id);
    rt.workflowService.cancelRun(run2.id, { reason: "清理测试" });
    rt.schedules.ackHubSchedule("fanout-paused-err", { now: tDue2 + 5000 });
    const closedOldWf = rt.store.getWorkflowRun(run1.id);
    assert.equal(closedOldWf.status, "canceled");
    assert.ok(closedOldWf.completed_at);

    // P2-4: 存量按具体 agent_id 归属的 Hub 定时，workflow 完成时 _syncScheduleActivity("__hub__", ...) 能精准回写
    rt.schedules.upsertForAgent("agent-1", "legacy-hub-wf", {
      name: "存量归属Hub流程",
      driver: "hub",
      every: "1h",
      task_template: {
        steps: [{ name: "双路执行", agents: ["agent-1", "agent-2"] }],
        summarize_by: "muse",
        input_text: "legacy",
      },
    }, { now: baseNow });
    const legTrig = rt.schedules.triggerNow("agent-1", "legacy-hub-wf", { now: baseNow + 1000 });
    const legTasks = legTrig.tasks;
    for (const lt of legTasks) {
      rt.taskService.claimTaskById(lt.id, { claimant: lt.to_agent_id });
      rt.taskService.complete(lt.id, { actorId: lt.to_agent_id, summary: "done", text: "done" });
    }
    const legWfTasks = rt.store.listTasks({ run_id: legTrig.workflow_run.id });
    const sumTask = legWfTasks.find((t) => t.to_agent_id === "muse");
    assert.ok(sumTask);
    rt.taskService.claimTaskById(sumTask.id, { claimant: "muse" });
    rt.taskService.complete(sumTask.id, { actorId: "muse", summary: "汇总完", text: "汇总完" });
    const legAfter = rt.store.getSchedule("agent-1", "legacy-hub-wf");
    assert.equal(legAfter.last_outcome, "completed");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Issue #87 Hub 定时统一分步工作流：单步简写、1+1收尾、静默通知、6步上限与白名单校验、旧模板告警、空回执恢复与权限边界", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-sch-unify-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_tok_87", AH_NOTIFY_ON: "action" },
    withDeviceDaemon: false,
  });

  const alerts = [];
  const origDispatchAlert = rt.notifier._dispatchAlert.bind(rt.notifier);
  rt.notifier._dispatchAlert = (payload) => {
    alerts.push(payload);
    return origDispatchAlert(payload);
  };

  try {
    const baseUrl = rt.url;
    const baseNow = Date.now();
    const ownerHeaders = { "content-type": "application/json", authorization: "Bearer owner_tok_87" };
    const a1 = rt.store.createAgent({ id: "w1", name: "Worker 1", kind: "agent", role: "worker", enabled: true });
    const a2 = rt.store.createAgent({ id: "w2", name: "Worker 2", kind: "agent", role: "worker", enabled: true });
    const sum = rt.store.createAgent({ id: "sum-bot", name: "Summarizer", kind: "agent", role: "worker", enabled: true });
    const leader = rt.store.createAgent({ id: "leader-1", name: "Leader 1", kind: "cloud", role: "leader", enabled: true });
    const leaderOAuthToken = issueTestOAuthToken(rt.store, { actorId: "leader-1" });
    const ctl = issueTestOAuthController(rt.store, { name: "Controller 1" });

    // 1) 单步简写 `to` + model/thinking_level/params 自动规范化为 1 步 steps（清理 to/mode）且触发走 workflow；
    // 单步无独立 instruction 时传给 Agent 的 input_text 为干净原始目标（无【协作总目标】壳）；默认无 summarize_by 静默完成
    const resTo = await fetch(`${baseUrl}/api/v1/schedules/short-to-1`, {
      method: "PUT",
      headers: ownerHeaders,
      body: JSON.stringify({
        name: "单步简写静默巡检",
        every: "1h",
        task_template: {
          to: ["w1"],
          input_text: "请检查服务状态并只回报异常",
          model: "gpt-5",
          thinking_level: "medium",
          params: { scope: "prod" },
        },
      }),
    });
    assert.equal(resTo.status, 200);
    const shortSch = (await resTo.json()).schedule;
    assert.equal(shortSch.task_template.to, undefined);
    assert.equal(shortSch.task_template.mode, undefined);
    assert.equal(shortSch.task_template.steps.length, 1);
    assert.deepEqual(shortSch.task_template.steps[0].agents, ["w1"]);
    assert.equal(shortSch.task_template.model, undefined, "方案B: 顶层不再保留 model");
    assert.equal(shortSch.task_template.thinking_level, undefined, "方案B: 顶层不再保留 thinking_level");
    assert.equal(shortSch.task_template.steps[0].model, "gpt-5", "单步简写 model 应自动下沉到 steps[0]");
    assert.equal(shortSch.task_template.steps[0].thinking_level, "medium", "单步简写 thinking_level 应自动下沉到 steps[0]");
    assert.deepEqual(shortSch.task_template.params, { scope: "prod" });
    assert.equal(shortSch.context_mode, "per_run", "中台定时固定每轮独立记录");
    const shortView = rt.schedules.listWithStatus().find((s) => s.id === "short-to-1");
    assert.equal(shortView.steps_count, 1);
    assert.equal(shortView.total_steps, 1);

    const shortTrig = rt.schedules.triggerNow("__hub__", "short-to-1", { now: baseNow });
    assert.ok(shortTrig.workflow_run?.id);
    assert.equal(shortTrig.tasks.length, 1);
    assert.equal(shortTrig.tasks[0].model, "gpt-5");
    assert.equal(shortTrig.tasks[0].thinking_level, "medium");
    assert.equal(shortTrig.tasks[0].input_text, "请检查服务状态并只回报异常", "单步无自定义指令时不得套【协作总目标】壳");
    assert.equal(shortTrig.tasks[0].source, "workflow");

    rt.taskService.claimTaskById(shortTrig.tasks[0].id, { claimant: "w1" });
    rt.taskService.complete(shortTrig.tasks[0].id, { actorId: "w1", summary: "正常", text: "一切正常" });
    const shortAfter = rt.store.getSchedule("__hub__", "short-to-1");
    assert.equal(shortAfter.last_outcome, "completed");
    assert.equal(alerts.length, 0, "AH_NOTIFY_ON=action 且无收尾步时，静默完成不应产生主动通知");

    // 2) 「1 人执行 + 1 人收尾」合法且展开为 2 步 workflow，收尾人收到第 1 步产出
    const resOnePlusOne = await fetch(`${baseUrl}/api/v1/schedules/one-plus-one`, {
      method: "PUT",
      headers: ownerHeaders,
      body: JSON.stringify({
        name: "1人执行加1人收尾",
        every: "1h",
        task_template: {
          input_text: "每日数据采集并汇报",
          steps: [{ name: "采集日志", agents: ["w1"], instruction: "收集今日错误数" }],
          summarize_by: "sum-bot",
          summarize_prompt: "请汇总第1步错误数",
        },
      }),
    });
    assert.equal(resOnePlusOne.status, 200);
    const onePlusOneView = rt.schedules.listWithStatus().find((s) => s.id === "one-plus-one");
    assert.equal(onePlusOneView.steps_count, 1);
    assert.equal(onePlusOneView.total_steps, 2);
    const trig11 = rt.schedules.triggerNow("__hub__", "one-plus-one", { now: baseNow + 2000 });
    assert.equal(trig11.workflow_run.steps.length, 2);
    rt.taskService.claimTaskById(trig11.tasks[0].id, { claimant: "w1" });
    rt.taskService.complete(trig11.tasks[0].id, { actorId: "w1", summary: "错误数为3", text: "发现3条超时日志" });
    const run11Tasks = rt.store.listTasks({ run_id: trig11.workflow_run.id });
    const sumTask11 = run11Tasks.find((t) => t.to_agent_id === "sum-bot");
    assert.ok(sumTask11, "第1步完成后应自动派发收尾步给 sum-bot");
    assert.match(sumTask11.input_text, /发现3条超时日志/);
    rt.taskService.claimTaskById(sumTask11.id, { claimant: "sum-bot" });
    rt.taskService.complete(sumTask11.id, { actorId: "sum-bot", summary: "已汇总", text: "最终结论：3条超时" });
    assert.equal(rt.store.getSchedule("__hub__", "one-plus-one").last_outcome, "completed");

    // 3) 自定义 3 步串联端到端 + 6 执行步 + 1 收尾步（共 7 步）成功 + 校验拒绝（7 步/空 agents/非白名单/EXEC_CONTROL_KEYS/废除字段）
    const sixSteps = Array.from({ length: 6 }, (_, i) => ({
      name: `阶段${i + 1}`,
      agents: i === 0 ? ["w1", "w2"] : ["w1"],
      instruction: `执行第${i + 1}步`,
    }));
    const resSix = await fetch(`${baseUrl}/api/v1/schedules/six-plus-sum`, {
      method: "PUT",
      headers: ownerHeaders,
      body: JSON.stringify({
        name: "六步加收尾上限验证",
        every: "1h",
        task_template: { input_text: "六步全流程", steps: sixSteps, summarize_by: "sum-bot" },
      }),
    });
    assert.equal(resSix.status, 200);
    const sixView = rt.schedules.listWithStatus().find((s) => s.id === "six-plus-sum");
    assert.equal(sixView.steps_count, 6);
    assert.equal(sixView.total_steps, 7);
    const trigSix = rt.schedules.triggerNow("__hub__", "six-plus-sum", { now: baseNow + 3000 });
    assert.equal(trigSix.workflow_run.steps.length, 7);

    // 3 步串联跑通
    const resThree = await fetch(`${baseUrl}/api/v1/schedules/three-steps`, {
      method: "PUT",
      headers: ownerHeaders,
      body: JSON.stringify({
        name: "三步流",
        every: "1h",
        task_template: {
          input_text: "三步总目标",
          steps: [
            { name: "步1", agents: ["w1"], instruction: "一" },
            { name: "步2", agents: ["w2"], instruction: "二" },
            { name: "步3", agents: ["w1"], instruction: "三" },
          ],
        },
      }),
    });
    assert.equal(resThree.status, 200);
    const trigThree = rt.schedules.triggerNow("__hub__", "three-steps", { now: baseNow + 4000 });
    for (let stepIdx = 0; stepIdx < 3; stepIdx++) {
      const curTasks = rt.store.listTasks({ run_id: trigThree.workflow_run.id }).filter((t) => t.step_index === stepIdx);
      assert.equal(curTasks.length, 1);
      rt.taskService.claimTaskById(curTasks[0].id, { claimant: curTasks[0].to_agent_id });
      rt.taskService.complete(curTasks[0].id, { actorId: curTasks[0].to_agent_id, summary: `ok-${stepIdx}`, text: `产出-${stepIdx}` });
    }
    assert.equal(rt.store.getWorkflowRun(trigThree.workflow_run.id).status, "completed");

    // 各种 400 校验拒绝
    for (const [label, tpl, expectedCode] of [
      ["7个执行步", { input_text: "x", steps: [...sixSteps, { name: "第7", agents: ["w1"] }] }, "too_many_steps"],
      ["空agents", { input_text: "x", steps: [{ name: "空", agents: [] }] }, "missing_step_agents"],
      ["非白名单字段", { input_text: "x", steps: [{ name: "坏字段", agents: ["w1"], extra_foo: 1 }] }, "invalid_step_field"],
      ["步骤不允许confirm_after", { input_text: "x", steps: [{ name: "卡点", agents: ["w1"], confirm_after: true }] }, "invalid_step_field"],
      ["多步顶层不允许model", { input_text: "x", model: "gpt-5", steps: [{ name: "步1", agents: ["w1"] }] }, "deprecated_template_field"],
      ["多步顶层不允许thinking_level", { input_text: "x", thinking_level: "high", steps: [{ name: "步1", agents: ["w1"] }] }, "deprecated_template_field"],
      ["步骤name为非法对象不抛500", { input_text: "x", steps: [{ name: { toString: 1 }, agents: ["w1"] }] }, "invalid_step"],
      ["步骤含EXEC_CONTROL_KEYS", { input_text: "x", steps: [{ name: "注入", agents: ["w1"], command: "rm -rf /" }] }, "exec_control_key_forbidden"],
      ["废除mode字段", { input_text: "x", mode: "direct", steps: [{ agents: ["w1"] }] }, "invalid_mode"],
      ["废除playbook_id字段", { input_text: "x", playbook_id: "research-synth", steps: [{ agents: ["w1"] }] }, "deprecated_template_field"],
      ["废除step_agents字段", { input_text: "x", step_agents: { a: ["w1"] }, steps: [{ agents: ["w1"] }] }, "deprecated_template_field"],
    ]) {
      const badRes = await fetch(`${baseUrl}/api/v1/schedules/bad-check`, {
        method: "PUT",
        headers: ownerHeaders,
        body: JSON.stringify({ name: label, every: "1h", task_template: tpl }),
      });
      assert.equal(badRes.status, 400, `${label} 应返回 400`);
      const badBody = await badRes.json();
      assert.equal(badBody.error, expectedCode, `${label} 错误码应为 ${expectedCode}`);
    }

    // 4) 中台定时固定 per_run / skip / fire_once（即使传入 rolling 也强制 per_run），且运行中防重入、paused_error 不阻塞下轮
    rt.schedules.upsertHubSchedule("fixed-policy-hub", {
      name: "固定极简运行策略",
      every: "1h",
      context_mode: "rolling",
      overlap_policy: "allow",
      misfire_policy: "skip",
      task_template: {
        input_text: "持续任务",
        steps: [{ name: "主步骤", agents: ["w1"], instruction: "干活" }],
      },
    }, { now: baseNow });
    const fixedSch = rt.store.getSchedule("__hub__", "fixed-policy-hub");
    assert.equal(fixedSch.context_mode, "per_run");
    assert.equal(fixedSch.pinned_context_id, null);
    assert.equal(fixedSch.overlap_policy, "skip");
    assert.equal(fixedSch.misfire_policy, "fire_once");

    const rTick1 = rt.schedules.tick(baseNow + 61 * 60_000);
    assert.ok(rTick1.dispatched.some((d) => d.id === "fixed-policy-hub"));
    // 上轮仍在 running 时下轮 tick 自动防重入跳过
    const rTickOverlap = rt.schedules.tick(baseNow + 122 * 60_000);
    assert.ok(rTickOverlap.skipped.some((s) => s.id === "fixed-policy-hub" && s.reason === "overlap_skipped"));
    // 上轮失败停在 paused_error 时：保留 P1-5 契约，新一轮正常触发且使用全新 context_id
    const rollRun = rt.store.listRecentScheduleWorkflowRuns(["fixed-policy-hub"], 5)[0];
    const rollTask = rt.store.listTasks({ run_id: rollRun.id })[0];
    rt.taskService.claimTaskById(rollTask.id, { claimant: "w1" });
    rt.taskService.fail(rollTask.id, { actorId: "w1", error: "模拟失败", retryable: false });
    assert.equal(rt.store.getWorkflowRun(rollRun.id).status, "paused_error");
    const rTick2 = rt.schedules.tick(baseNow + 183 * 60_000);
    assert.ok(rTick2.dispatched.some((d) => d.id === "fixed-policy-hub" && d.context_id !== rollRun.context_id));

    // 5) 活跃协作流期间 acknowledge() 不得推进 next_run_at
    const beforeAckNextRun = rt.store.getSchedule("__hub__", "fixed-policy-hub").next_run_at;
    rt.schedules.ackHubSchedule("fixed-policy-hub", { now: baseNow + 250 * 60_000 });
    assert.equal(rt.store.getSchedule("__hub__", "fixed-policy-hub").next_run_at, beforeAckNextRun, "活跃运行期间 acknowledge 不得误判超时顺延 next_run_at");

    // 6) 空回执导致 paused_error 可通过 retryStep 恢复并推进；无任何产出时 skipFailedAndContinue 无 force 抛 409 no_completed_output_to_skip
    rt.schedules.upsertHubSchedule("empty-receipt-recover", {
      name: "空回执恢复",
      every: "1h",
      task_template: {
        input_text: "带收尾任务",
        steps: [{ name: "采样", agents: ["w1"], instruction: "采样" }],
        summarize_by: "sum-bot",
      },
    }, { now: baseNow });
    const eTrig = rt.schedules.triggerNow("__hub__", "empty-receipt-recover", { now: baseNow + 6000 });
    rt.taskService.claimTaskById(eTrig.tasks[0].id, { claimant: "w1" });
    rt.taskService.complete(eTrig.tasks[0].id, { actorId: "w1", summary: "", text: "" });
    assert.equal(rt.store.getWorkflowRun(eTrig.workflow_run.id).status, "paused_error");
    assert.throws(
      () => rt.workflowService.skipFailedAndContinue(eTrig.workflow_run.id, {}),
      (err) => err?.code === "no_completed_output_to_skip",
    );
    const retried = rt.workflowService.retryStep(eTrig.workflow_run.id, { actor: { kind: "owner", id: "owner" } });
    assert.equal(retried.tasks.length, 1);
    rt.taskService.claimTaskById(retried.tasks[0].id, { claimant: "w1" });
    rt.taskService.complete(retried.tasks[0].id, { actorId: "w1", summary: "有效采样", text: "数据=42" });
    const eSumTask = rt.store.listTasks({ run_id: eTrig.workflow_run.id }).find((t) => t.to_agent_id === "sum-bot");
    assert.ok(eSumTask, "重试拿到有效回执后应继续进入收尾步");
    rt.taskService.claimTaskById(eSumTask.id, { claimant: "sum-bot" });
    rt.taskService.complete(eSumTask.id, { actorId: "sum-bot", summary: "完成", text: "数据=42" });
    assert.equal(rt.store.getWorkflowRun(eTrig.workflow_run.id).status, "completed");

    // 7) Leader / Controller 权限边界：Leader REST 可读 schedule_id 关联 workflow 详情（不可写）；OAuth Controller 经 MCP a2a_get_workflow 可读、REST 纵深拦截 403
    const leaderReadRes = await fetch(`${baseUrl}/api/v1/workflows/runs/${eTrig.workflow_run.id}`, {
      headers: { authorization: `Bearer ${leader.token}` },
    });
    assert.equal(leaderReadRes.status, 200);
    const leaderReadBody = await leaderReadRes.json();
    assert.equal(leaderReadBody.run.id, eTrig.workflow_run.id);
    assert.ok(leaderReadBody.tasks.length >= 2);

    const ctlRestDenied = await fetch(`${baseUrl}/api/v1/workflows/runs/${eTrig.workflow_run.id}`, {
      headers: { authorization: `Bearer ${ctl.accessToken}` },
    });
    assert.equal(ctlRestDenied.status, 403);

    const ctlMcpReadRes = await fetch(`${baseUrl}/api/v1/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ctl.accessToken}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 86,
        method: "tools/call",
        params: { name: "a2a_inspect", arguments: { view: "workflow", run_id: eTrig.workflow_run.id } },
      }),
    });
    assert.equal(ctlMcpReadRes.status, 200);
    const ctlMcpReadBody = await ctlMcpReadRes.json();
    assert.equal(ctlMcpReadBody.result.isError, false);
    assert.equal(ctlMcpReadBody.result.structuredContent.workflow_run.id, eTrig.workflow_run.id);

    for (const actionPath of ["confirm", "send-back", "retry", "skip", "cancel"]) {
      const forbidRes = await fetch(`${baseUrl}/api/v1/workflows/runs/${rollRun.id}/${actionPath}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${leader.token}` },
        body: JSON.stringify({ note: "attempt" }),
      });
      assert.equal(forbidRes.status, 403, `Leader 不得调用 workflow ${actionPath}`);
    }

    // Leader 通过 MCP a2a_get_workflow 读取 schedule_id 关联 run 且可看到任务列表（非 OAuth 静态 token 拦截 401）
    const staticMcpDeny = await fetch(`${baseUrl}/api/v1/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${leader.token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 87,
        method: "tools/call",
        params: { name: "a2a_inspect", arguments: { view: "workflow", run_id: eTrig.workflow_run.id } },
      }),
    });
    assert.equal(staticMcpDeny.status, 401);

    const mcpRes = await fetch(`${baseUrl}/api/v1/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${leaderOAuthToken}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 87,
        method: "tools/call",
        params: { name: "a2a_inspect", arguments: { view: "workflow", run_id: eTrig.workflow_run.id } },
      }),
    });
    assert.equal(mcpRes.status, 200);
    const mcpBody = await mcpRes.json();
    assert.equal(mcpBody.result.isError, false);
    assert.equal(mcpBody.result.structuredContent.run.id, eTrig.workflow_run.id);
    assert.ok(mcpBody.result.structuredContent.tasks.length >= 2);

    // 8) 三方评审回归：旧库遗留模板 tick 显式报错、普通 worker 403、失败单告警去重、旧轮重试不覆盖新轮头部
    rt.store.upsertSchedule({
      id: "legacy-direct-row",
      agent_id: "__hub__",
      name: "旧库直写定时",
      driver: "hub",
      interval_min: 60,
      timezone: "Asia/Shanghai",
      task_template: { mode: "direct", to: ["w1"], input_text: "旧定时" },
      next_run_at: baseNow + 1000,
      enabled: true,
      now: baseNow,
    });
    const legacyTick = rt.schedules.tick(baseNow + 2000);
    assert.ok(legacyTick.failed.some((f) => f.id === "legacy-direct-row"), "旧库无 steps 定时应显式记派发失败而非静默 skipped_paused");
    assert.equal(legacyTick.skipped.some((s) => s.id === "legacy-direct-row"), false);
    assert.match(rt.store.getSchedule("__hub__", "legacy-direct-row").recent_ticks.at(-1)?.summary || "", /旧版定时格式已下线/);

    const workerReadRes = await fetch(`${baseUrl}/api/v1/workflows/runs/${eTrig.workflow_run.id}`, {
      headers: { authorization: `Bearer ${sum.token}` },
    });
    assert.equal(workerReadRes.status, 403, "普通 worker 不得越权读取中台定时协作流");

    // 失败告警去重：协作流任务失败只推 1 条 workflow.paused_error，不重复推 task.failed
    alerts.length = 0;
    rt.schedules.upsertHubSchedule("single-alert-dedupe", {
      name: "单告警去重验证",
      every: "1h",
      task_template: { input_text: "测单告警", steps: [{ agents: ["w1"] }] },
    }, { now: baseNow });
    const dedupeTrig = rt.schedules.triggerNow("__hub__", "single-alert-dedupe", { now: baseNow + 9000 });
    rt.taskService.claimTaskById(dedupeTrig.tasks[0].id, { claimant: "w1" });
    rt.taskService.fail(dedupeTrig.tasks[0].id, { actorId: "w1", error: "执行报错", retryable: false });
    assert.equal(alerts.filter((a) => a.event?.type === "workflow.paused_error").length, 1);
    assert.equal(alerts.filter((a) => a.event?.type === "task.failed").length, 0, "协作流任务失败不得重复推送 task.failed");

    // 旧轮重试完成后不得覆盖新轮头部结果，且 listWithStatus 排序不被较晚的 completed_at 劫持
    const newerTrig = rt.schedules.triggerNow("__hub__", "single-alert-dedupe", { now: baseNow + 10_000 });
    rt.taskService.claimTaskById(newerTrig.tasks[0].id, { claimant: "w1" });
    rt.taskService.complete(newerTrig.tasks[0].id, { actorId: "w1", summary: "新轮成功", text: "ok" });
    assert.equal(rt.store.getSchedule("__hub__", "single-alert-dedupe").last_outcome, "completed");
    const oldRetried = rt.workflowService.retryStep(dedupeTrig.workflow_run.id);
    rt.taskService.claimTaskById(oldRetried.tasks[0].id, { claimant: "w1" });
    rt.taskService.fail(oldRetried.tasks[0].id, { actorId: "w1", error: "旧轮再次失败", retryable: false });
    assert.equal(rt.store.getSchedule("__hub__", "single-alert-dedupe").last_outcome, "completed", "旧轮重试失败不得覆盖新轮 completed");
    const dedupeStatus = rt.schedules.listWithStatus().find((s) => s.id === "single-alert-dedupe");
    assert.equal(dedupeStatus.last_run?.run_id, newerTrig.workflow_run.id, "旧轮延迟收口不得抢占 listWithStatus 最新轮次");
    assert.equal(dedupeStatus.health, "healthy");

    // 9) PR #89 复审加固回归：
    // 9a. acknowledge() 同步清理 paused_error 的 step_states_json 为 canceled
    rt.schedules.ackHubSchedule("single-alert-dedupe", { now: baseNow + 15_000 });
    const ackedOldRun = rt.store.getWorkflowRun(dedupeTrig.workflow_run.id);
    assert.equal(ackedOldRun.status, "canceled");
    assert.equal(ackedOldRun.step_states[0]?.status, "canceled", "acknowledge 后 paused_error 步骤状态应同步改为 canceled");

    // 9b. MCP a2a_create_schedule 顶层传旧字段/EXEC_CONTROL_KEYS 直接 400 拒绝
    for (const [label, badArgs] of [
      ["顶层 mode", { name: "非法旧字段", every: "1h", mode: "direct", to: ["w1"] }],
      ["顶层 playbook_id", { name: "非法旧模板", every: "1h", playbook_id: "research-synth", to: ["w1"] }],
      ["顶层 command", { name: "非法控制字段", every: "1h", command: "rm -rf /", to: ["w1"] }],
    ]) {
      const badMcpRes = await fetch(`${baseUrl}/api/v1/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${leaderOAuthToken}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 88,
          method: "tools/call",
          params: { name: "a2a_create_schedule", arguments: badArgs },
        }),
      });
      assert.equal(badMcpRes.status, 200);
      const badMcpBody = await badMcpRes.json();
      assert.equal(badMcpBody.result.isError, true, `MCP a2a_create_schedule ${label} 必须拒绝`);
    }

    // 9c. Controller 经 MCP 手动触发保留自身 from_node 且可取消自己触发的 run
    const ctlTrigRes = await fetch(`${baseUrl}/api/v1/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ctl.accessToken}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 89,
        method: "tools/call",
        params: { name: "a2a_run_schedule_now", arguments: { schedule_id: "single-alert-dedupe" } },
      }),
    });
    assert.equal(ctlTrigRes.status, 200);
    const ctlTrigRpc = await ctlTrigRes.json();
    assert.equal(ctlTrigRpc.result.isError, false);
    const ctlTrigBody = ctlTrigRpc.result.structuredContent;
    assert.equal(ctlTrigBody.workflow_run.from_node, ctl.controller.id, "Controller 经 MCP 手动触发不得被错记为 owner");
    const ctlCancelOut = rt.workflowService.cancelRun(ctlTrigBody.workflow_run.id, {
      fromNode: ctl.controller.id,
    });
    assert.equal(ctlCancelOut.workflow_run.status, "canceled", "Controller 应能取消自己手动触发的定时协作流");

    // 9d. 并行步跳过空回执时，_formatTasksOutput 过滤空回执不向下游注入 (无正文)
    const fmtOut = rt.workflowService._formatTasksOutput([
      { state: "completed", to_agent_id: "w1", receipt: { summary: "有效结论", text: "详细结果A" } },
      { state: "completed", to_agent_id: "w2", receipt: { summary: "", text: "" } },
    ]);
    assert.equal(fmtOut, "详细结果A");
    assert.ok(!fmtOut.includes("(无正文)"));
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Issue #90: 门禁 gate、flow_action 早退、Fail-closed、CLI 哨兵与 notifier 静默回归", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-gate-early-exit-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "gate_owner_tok", AH_TIMEZONE: "Asia/Shanghai" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "gate_owner_tok" });
    await owner.post("/api/v1/agents", { id: "checker", platform: "custom", name: "Checker", role: "worker" });
    await owner.post("/api/v1/agents", { id: "signer", platform: "custom", name: "Signer", role: "worker" });
    await owner.post("/api/v1/agents", { id: "deployer", platform: "custom", name: "Deployer", role: "worker" });
    await owner.post("/api/v1/agents", { id: "leader", platform: "muse", name: "Leader", role: "leader" });

    // 捕获内部 emitChange 事件与 ExternalNotifier 行为
    const emittedEvents = [];
    const origEmitChange = rt.store.emitChange.bind(rt.store);
    const notified = [];
    const notifier = new ExternalNotifier(
      {
        AH_FEISHU_WEBHOOK: "https://open.feishu.cn/hook/gate-test",
        AH_BARK_URL: "https://api.day.app/gatekey",
        AH_NOTIFY_ON: "all",
      },
      {
        fetchFn: async (url, opts) => {
          notified.push({ url, body: JSON.parse(opts.body) });
          return { ok: true, status: 200 };
        },
        hubUrlResolver: () => rt.url,
      }
    );
    rt.store.emitChange = (evt) => {
      emittedEvents.push(evt);
      notifier.handleEvent(evt);
      return origEmitChange(evt);
    };

    // 1) 非法 flow_action 与非法 gate 校验
    assert.equal(normalizeFlowAction(undefined), "");
    assert.equal(normalizeFlowAction(null), "");
    assert.equal(normalizeFlowAction("  "), "");
    assert.equal(normalizeFlowAction(" CONTINUE "), "continue");
    assert.equal(normalizeFlowAction("Stop"), "stop");
    assert.throws(() => normalizeFlowAction("abort"), (e) => e.statusCode === 400 && e.code === "invalid_flow_action");
    assert.throws(() => normalizeFlowAction({}), (e) => e.statusCode === 400 && e.code === "invalid_flow_action");

    await assert.rejects(
      () =>
        owner.post("/api/v1/schedules", {
          id: "bad-gate",
          driver: "hub",
          every: "1h",
          task_template: {
            input_text: "bad",
            steps: [{ name: "检查", agents: ["checker"], gate: "yes" }],
          },
        }),
      (e) => e.status === 400 && e.code === "invalid_step"
    );

    // 2) ictrl-resign-check 全流程回归：3 步 + summarize_by，第 1 步 gate=true
    const createdResign = await owner.post("/api/v1/schedules", {
      id: "ictrl-resign-check",
      name: "iPad 重签巡检",
      driver: "hub",
      every: "6h",
      task_template: {
        input_text: "检查证书是否临期，临期才重签部署并汇报",
        steps: [
          { name: "检查有效期", agents: ["checker"], instruction: "检查到期日", gate: true },
          { name: "重签证书", agents: ["signer"], instruction: "执行重签", gate: false },
          { name: "部署验证", agents: ["deployer"], instruction: "上传验证" },
        ],
        summarize_by: "leader",
        summarize_prompt: "汇总重签结果并通知机主",
      },
    });
    const resignMeta = rt.schedules.listWithStatus().find((s) => s.id === "ictrl-resign-check");
    assert.equal(resignMeta.steps_count, 3);
    assert.equal(resignMeta.total_steps, 4);
    assert.equal(createdResign.schedule.task_template.steps[0].gate, true);
    assert.equal("gate" in createdResign.schedule.task_template.steps[1], false, "gate=false 落库应省略以保持简洁");
    assert.equal("gate" in createdResign.schedule.task_template.steps[2], false);

    // 2a. 无需重签：step-1 回执 flow_action="stop" → 仅 1 个任务、后续 3 步 skipped、notifier 静默
    const runA = await owner.post("/api/v1/schedules/ictrl-resign-check/trigger", {});
    assert.equal(runA.tasks.length, 1);
    const taskA1 = runA.tasks[0];
    assert.ok(taskA1.input_text.includes("flow_action=\"continue\""));
    assert.ok(taskA1.input_text.includes("[A2A_FLOW: STOP]"));

    await owner.post(`/api/v1/tasks/${taskA1.id}/claim`, {});
    // 验证非法 flow_action 走 HTTP 400
    await assert.rejects(
      () => owner.post(`/api/v1/tasks/${taskA1.id}/complete`, { summary: "bad", text: "bad", flow_action: "abort" }),
      (e) => e.status === 400 && e.code === "invalid_flow_action"
    );

    const compA1 = await owner.post(`/api/v1/tasks/${taskA1.id}/complete`, {
      summary: "证书剩余 18 天，无需重签",
      text: "检查完毕，当前有效期充足。",
      flow_action: "STOP",
    });
    assert.equal(compA1.task.receipt.flow_action, "stop");

    const wfAfterStop = rt.store.getWorkflowRun(runA.workflow_run.id);
    assert.equal(wfAfterStop.status, "completed");
    assert.equal(wfAfterStop.error_message, null);
    assert.ok(wfAfterStop.final_summary.includes("当前有效期充足"));
    assert.equal(wfAfterStop.step_states[0].status, "completed");
    assert.equal(wfAfterStop.step_states[0].flow_action, "stop");
    for (let i = 1; i < 4; i++) {
      assert.equal(wfAfterStop.step_states[i].status, "skipped");
      assert.ok(wfAfterStop.step_states[i].skip_reason.includes("第 1 步「检查有效期」判定无需继续：证书剩余 18 天，无需重签"));
      assert.equal(wfAfterStop.step_states[i].task_ids.length, 0);
    }
    const allTasksRunA = rt.store.listTasks({ run_id: wfAfterStop.id });
    assert.equal(allTasksRunA.length, 1, "早退后绝不得创建后续步骤或收尾任务");
    const stopEvt = emittedEvents.find((e) => e.type === "workflow.completed" && e.runId === wfAfterStop.id);
    assert.equal(stopEvt?.early_stopped, true);

    await new Promise((r) => setTimeout(r, 30));
    assert.equal(notified.length, 0, "early_stopped=true 即使 AH_NOTIFY_ON=all 也必须静默");
    const schAfterStop = rt.schedules.listWithStatus().find((s) => s.id === "ictrl-resign-check");
    assert.equal(schAfterStop.last_outcome, "completed");
    assert.equal(schAfterStop.health, "healthy");

    // 2b. 需要重签：step-1 回执 flow_action="continue" → 全 4 步正常执行并推完成通知
    const runB = await owner.post("/api/v1/schedules/ictrl-resign-check/trigger", {});
    const b1 = runB.tasks[0];
    await owner.post(`/api/v1/tasks/${b1.id}/claim`, {});
    await owner.post(`/api/v1/tasks/${b1.id}/complete`, { summary: "已临期，需要重签", text: "剩余 2 天", flow_action: "continue" });

    let wfB = rt.store.getWorkflowRun(runB.workflow_run.id);
    assert.equal(wfB.status, "running");
    assert.equal(wfB.current_step_index, 1);
    const b2 = rt.store.getTask(wfB.step_states[1].task_ids[0]);
    assert.equal(b2.input_text.includes("[A2A_FLOW: CONTINUE]"), false, "普通步不注入门禁协议提示");
    await owner.post(`/api/v1/tasks/${b2.id}/claim`, {});
    await owner.post(`/api/v1/tasks/${b2.id}/complete`, { summary: "已重签", text: "重签包已产出" });

    wfB = rt.store.getWorkflowRun(runB.workflow_run.id);
    assert.equal(wfB.current_step_index, 2);
    const b3 = rt.store.getTask(wfB.step_states[2].task_ids[0]);
    await owner.post(`/api/v1/tasks/${b3.id}/claim`, {});
    await owner.post(`/api/v1/tasks/${b3.id}/complete`, { summary: "已部署", text: "设备验证通过" });

    wfB = rt.store.getWorkflowRun(runB.workflow_run.id);
    assert.equal(wfB.current_step_index, 3);
    const b4 = rt.store.getTask(wfB.step_states[3].task_ids[0]);
    await owner.post(`/api/v1/tasks/${b4.id}/claim`, {});
    await owner.post(`/api/v1/tasks/${b4.id}/complete`, { summary: "全流程已闭环", text: "重签并部署验证完成" });

    wfB = rt.store.getWorkflowRun(runB.workflow_run.id);
    assert.equal(wfB.status, "completed");
    assert.equal(rt.store.listTasks({ run_id: wfB.id }).length, 4);
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(notified.length > 0, "正常全流程完成在 AH_NOTIFY_ON=all 下应正常通知");

    // 3) Fail-closed 注入测试 + retryStep 重派 + skipFailedAndContinue 人工放行
    notified.length = 0;
    const runC = await owner.post("/api/v1/schedules/ictrl-resign-check/trigger", {});
    const c1 = runC.tasks[0];
    await owner.post(`/api/v1/tasks/${c1.id}/claim`, {});
    await owner.post(`/api/v1/tasks/${c1.id}/complete`, { summary: "已检查", text: "但我忘了传 flow_action" });

    let wfC = rt.store.getWorkflowRun(runC.workflow_run.id);
    assert.equal(wfC.status, "paused_error", "gate=true 漏传 flow_action 必须 Fail-closed 暂停");
    assert.equal(wfC.current_step_index, 0);
    assert.equal(wfC.step_states[0].status, "paused_error");
    assert.equal(wfC.step_states[0].gate_blocked, true);
    assert.ok(wfC.error_message.includes("检查关卡"));
    assert.equal(rt.store.listTasks({ run_id: wfC.id }).length, 1, "绝不派发第 2 步");
    assert.ok(emittedEvents.some((e) => e.type === "workflow.paused_error" && e.runId === wfC.id));

    // retryStep 可直接重派门禁步并清除 gate_blocked
    const retriedC = rt.workflowService.retryStep(wfC.id);
    assert.equal(retriedC.tasks.length, 1);
    wfC = rt.store.getWorkflowRun(wfC.id);
    assert.equal(wfC.status, "running");
    assert.equal(wfC.step_states[0].round, 2);
    assert.equal(wfC.step_states[0].gate_blocked, false);

    // 再次漏传，验证 skipFailedAndContinue 可清除 gate_blocked 并带着第 1 步产出放行至第 2 步
    const c1r2 = retriedC.tasks[0];
    await owner.post(`/api/v1/tasks/${c1r2.id}/claim`, {});
    await owner.post(`/api/v1/tasks/${c1r2.id}/complete`, { summary: "复查完成", text: "仍然忘了传 flow_action" });
    wfC = rt.store.getWorkflowRun(wfC.id);
    assert.equal(wfC.status, "paused_error");
    assert.equal(wfC.step_states[0].gate_blocked, true);

    const skippedC = rt.workflowService.skipFailedAndContinue(wfC.id, { note: "机主人工放行" });
    wfC = rt.store.getWorkflowRun(wfC.id);
    assert.equal(wfC.status, "running");
    assert.equal(wfC.current_step_index, 1);
    assert.equal(wfC.step_states[0].status, "completed");
    assert.equal(wfC.step_states[0].gate_blocked, false);
    assert.ok(skippedC.tasks[0].input_text.includes("仍然忘了传 flow_action"));
    await owner.post(`/api/v1/workflows/runs/${wfC.id}/cancel`, { reason: "测试清理" });

    // 4) 并行 gate 步测试：1 continue + 1 漏传 → Fail-closed；1 continue + 1 stop → 早退
    const parallelRun1 = rt.workflowService.startRun({
      fromNode: "owner",
      title: "并行门禁测试",
      goalText: "并行检查是否需要继续",
      steps: [
        { name: "并行门禁", agents: ["checker", "signer"], gate: true, instruction: "各自检查" },
        { name: "后续部署", agents: ["deployer"], instruction: "部署" },
      ],
    });
    const [p1a, p1b] = parallelRun1.tasks;
    await owner.post(`/api/v1/tasks/${p1a.id}/claim`, {});
    await owner.post(`/api/v1/tasks/${p1a.id}/complete`, { summary: "A同意继续", text: "ok", flow_action: "continue" });
    await owner.post(`/api/v1/tasks/${p1b.id}/claim`, {});
    await owner.post(`/api/v1/tasks/${p1b.id}/complete`, { summary: "B未表态", text: "ok without action" });
    const wfP1 = rt.store.getWorkflowRun(parallelRun1.workflow_run.id);
    assert.equal(wfP1.status, "paused_error");
    assert.equal(wfP1.step_states[0].gate_blocked, true);
    assert.equal(rt.store.listTasks({ run_id: wfP1.id }).length, 2);
    await owner.post(`/api/v1/workflows/runs/${wfP1.id}/cancel`, { reason: "清理" });

    const parallelRun2 = rt.workflowService.startRun({
      fromNode: "owner",
      title: "并行早退测试",
      goalText: "并行检查早退优先",
      steps: [
        { name: "并行门禁", agents: ["checker", "signer"], gate: true, instruction: "各自检查" },
        { name: "后续部署", agents: ["deployer"], instruction: "部署" },
      ],
    });
    const [p2a, p2b] = parallelRun2.tasks;
    await owner.post(`/api/v1/tasks/${p2a.id}/claim`, {});
    await owner.post(`/api/v1/tasks/${p2a.id}/complete`, { summary: "A要求继续", text: "go", flow_action: "continue" });
    await owner.post(`/api/v1/tasks/${p2b.id}/claim`, {});
    await owner.post(`/api/v1/tasks/${p2b.id}/complete`, { summary: "B判定已满足条件", text: "no need", flow_action: "stop" });
    const wfP2 = rt.store.getWorkflowRun(parallelRun2.workflow_run.id);
    assert.equal(wfP2.status, "completed");
    assert.equal(wfP2.step_states[0].flow_action, "stop");
    assert.equal(wfP2.step_states[1].status, "skipped");
    assert.ok(wfP2.step_states[1].skip_reason.includes("B判定已满足条件"));
    assert.equal(rt.store.listTasks({ run_id: wfP2.id }).length, 2);

    // 5) 普通步（gate=false）不传照常继续；主动传 stop 也能早退
    const normalRun = rt.workflowService.startRun({
      fromNode: "owner",
      title: "普通步早退测试",
      goalText: "测试普通步",
      steps: [
        { name: "普通第一步", agents: ["checker"], gate: false, instruction: "执行" },
        { name: "普通第二步", agents: ["deployer"], instruction: "收尾" },
      ],
    });
    const n1 = normalRun.tasks[0];
    await owner.post(`/api/v1/tasks/${n1.id}/claim`, {});
    await owner.post(`/api/v1/tasks/${n1.id}/complete`, { summary: "无需第二步", text: "已经处理完", flow_action: "stop" });
    const wfNormal = rt.store.getWorkflowRun(normalRun.workflow_run.id);
    assert.equal(wfNormal.status, "completed");
    assert.equal(wfNormal.step_states[1].status, "skipped");

    // 6) CLI 末行哨兵兼容：[A2A_FLOW: STOP] / **[A2A_FLOW: CONTINUE]** / 正文中间不误触发
    const cliRunMid = rt.workflowService.startRun({
      fromNode: "owner",
      title: "CLI哨兵中间行不误触发",
      goalText: "测试",
      steps: [
        { name: "检查", agents: ["checker"], gate: true, instruction: "检查" },
        { name: "部署", agents: ["deployer"], instruction: "部署" },
      ],
    });
    await owner.post(`/api/v1/tasks/${cliRunMid.tasks[0].id}/claim`, {});
    await owner.post(`/api/v1/tasks/${cliRunMid.tasks[0].id}/complete`, {
      summary: "正文中间带哨兵",
      text: "[A2A_FLOW: STOP]\n后面还有普通说明文字，因此不应命中末行哨兵",
    });
    const wfCliMid = rt.store.getWorkflowRun(cliRunMid.workflow_run.id);
    assert.equal(wfCliMid.status, "paused_error", "正文中间出现哨兵绝不可匹配，gate=true 应触发 fail-closed");
    assert.equal(wfCliMid.step_states[0].gate_blocked, true);
    await owner.post(`/api/v1/workflows/runs/${wfCliMid.id}/cancel`, { reason: "清理" });

    const cliRunStop = rt.workflowService.startRun({
      fromNode: "owner",
      title: "CLI哨兵末行早退",
      goalText: "测试",
      steps: [
        { name: "检查", agents: ["checker"], gate: true, instruction: "检查" },
        { name: "部署", agents: ["deployer"], instruction: "部署" },
      ],
    });
    await owner.post(`/api/v1/tasks/${cliRunStop.tasks[0].id}/claim`, {});
    await owner.post(`/api/v1/tasks/${cliRunStop.tasks[0].id}/complete`, {
      summary: "CLI 判定无需继续",
      text: "一切正常\n`[A2A_FLOW: STOP]`\n\n",
    });
    const wfCliStop = rt.store.getWorkflowRun(cliRunStop.workflow_run.id);
    assert.equal(wfCliStop.status, "completed");
    assert.equal(wfCliStop.step_states[0].flow_action, "stop");
    assert.equal(wfCliStop.step_states[1].status, "skipped");

    const cliRunCont = rt.workflowService.startRun({
      fromNode: "owner",
      title: "CLI哨兵末行放行",
      goalText: "测试",
      steps: [
        { name: "检查", agents: ["checker"], gate: true, instruction: "检查" },
        { name: "部署", agents: ["deployer"], instruction: "部署" },
      ],
    });
    await owner.post(`/api/v1/tasks/${cliRunCont.tasks[0].id}/claim`, {});
    await owner.post(`/api/v1/tasks/${cliRunCont.tasks[0].id}/complete`, {
      summary: "CLI 判定继续",
      text: "需要更新\n**[A2A_FLOW: CONTINUE]**",
    });
    const wfCliCont = rt.store.getWorkflowRun(cliRunCont.workflow_run.id);
    assert.equal(wfCliCont.status, "running");
    assert.equal(wfCliCont.current_step_index, 1);
    await owner.post(`/api/v1/workflows/runs/${wfCliCont.id}/cancel`, { reason: "清理" });

    // 7) 末步 / 单步 gate=true 绝不误拦截
    const singleGateRun = rt.workflowService.startRun({
      fromNode: "owner",
      title: "单步门禁不误拦",
      goalText: "单步执行",
      steps: [{ name: "唯一一步", agents: ["checker"], gate: true, instruction: "干活" }],
    });
    assert.equal(singleGateRun.tasks[0].input_text.includes("[A2A_FLOW:"), false, "末步不应注入门禁提示");
    await owner.post(`/api/v1/tasks/${singleGateRun.tasks[0].id}/claim`, {});
    await owner.post(`/api/v1/tasks/${singleGateRun.tasks[0].id}/complete`, { summary: "干完了", text: "无 flow_action" });
    const wfSingleGate = rt.store.getWorkflowRun(singleGateRun.workflow_run.id);
    assert.equal(wfSingleGate.status, "completed", "末步/单步 gate=true 绝不可误拦截");

    // 8) ah inbox done --flow-action 透传与非法值报错
    const inboxRun = rt.workflowService.startRun({
      fromNode: "owner",
      title: "CLI inbox flow-action",
      goalText: "测试 inbox",
      steps: [
        { name: "检查", agents: ["checker"], gate: true, instruction: "检查" },
        { name: "部署", agents: ["deployer"], instruction: "部署" },
      ],
    });
    const inboxTask = inboxRun.tasks[0];
    await owner.post(`/api/v1/tasks/${inboxTask.id}/claim`, {});
    await assert.rejects(
      () => runInboxCommand(["done", inboxTask.id, "--hub", rt.url, "--token", "gate_owner_tok", "--flow-action", "abort"], { configDir: dir, io: { log() {} } }),
      (e) => e.code === "invalid_flow_action"
    );
    const logs = [];
    const code = await runInboxCommand(
      ["done", inboxTask.id, "--hub", rt.url, "--token", "gate_owner_tok", "--summary", "inbox早退", "--text", "ok", "--flow-action", "stop"],
      { configDir: dir, io: { log: (s) => logs.push(s) } }
    );
    assert.equal(code, 0);
    assert.equal(JSON.parse(logs[0]).receipt.flow_action, "stop");
    assert.equal(rt.store.getWorkflowRun(inboxRun.workflow_run.id).status, "completed");

    // 9) P1-1 回归：并行步 [a, b] 中 a 判 stop、b 失败 → paused_error → 机主跳过失败项时仍须尊重 stop 优先，绝不误派第 2 步
    const parallelStopFailRun = rt.workflowService.startRun({
      fromNode: "owner",
      title: "并行 stop+失败 跳过回归",
      goalText: "双人检查后部署",
      steps: [
        { name: "并行检查", agents: ["checker", "signer"], gate: true, instruction: "检查是否允许部署" },
        { name: "线上部署", agents: ["deployer"], instruction: "执行部署" },
      ],
    });
    const [sfA, sfB] = parallelStopFailRun.tasks;
    await owner.post(`/api/v1/tasks/${sfA.id}/claim`, {});
    await owner.post(`/api/v1/tasks/${sfB.id}/claim`, {});
    await owner.post(`/api/v1/tasks/${sfA.id}/complete`, { summary: "发现阻断项，禁止部署", text: "stop", flow_action: "stop" });
    await owner.post(`/api/v1/tasks/${sfB.id}/fail`, { error: "网络超时" });
    assert.equal(rt.store.getWorkflowRun(parallelStopFailRun.workflow_run.id).status, "paused_error");
    await owner.post(`/api/v1/workflows/runs/${parallelStopFailRun.workflow_run.id}/skip`, {});
    const wfSfDone = rt.store.getWorkflowRun(parallelStopFailRun.workflow_run.id);
    assert.equal(wfSfDone.status, "completed", "跳过失败项时若有已完成节点判 stop，应直接早退完成");
    assert.equal(wfSfDone.step_states[0].flow_action, "stop");
    assert.equal(wfSfDone.step_states[1].status, "skipped", "绝不可派发下游部署步骤");
    assert.ok(wfSfDone.step_states[1].skip_reason.includes("发现阻断项，禁止部署"));
    assert.equal(rt.store.listTasks({ run_id: wfSfDone.id }).length, 2, "不应新建第 2 步任务");

    // 10) P1-2 回归：normalizeWorkflowSteps / startRun 对非布尔 gate（如字符串 "false"）严格 400 invalid_step
    assert.throws(
      () =>
        rt.workflowService.startRun({
          fromNode: "owner",
          title: "非法 gate 字符串",
          goalText: "测试",
          steps: [
            { name: "检查", agents: ["checker"], gate: "false", instruction: "检查" },
            { name: "部署", agents: ["deployer"], instruction: "部署" },
          ],
        }),
      (e) => e.statusCode === 400 && e.code === "invalid_step"
    );

    // 11) confirm_after + stop 优先早退 + 早退后禁止重开 + Leader webhook 透传 early_stopped
    const webhookPayloads = [];
    const origSendToAgent = rt.webhooks?.sendToAgent?.bind(rt.webhooks);
    if (rt.webhooks) {
      rt.webhooks.sendToAgent = async (agentId, payload) => {
        webhookPayloads.push({ agentId, payload });
        return { ok: true };
      };
    }
    try {
      const confirmStopRun = rt.workflowService.startRun({
        fromNode: "leader",
        title: "confirm_after 与 stop 优先级回归",
        goalText: "检查后确认",
        steps: [
          { name: "检查", agents: ["checker"], gate: true, confirm_after: true, instruction: "检查" },
          { name: "部署", agents: ["deployer"], instruction: "部署" },
        ],
      });
      await owner.post(`/api/v1/tasks/${confirmStopRun.tasks[0].id}/claim`, {});
      await owner.post(`/api/v1/tasks/${confirmStopRun.tasks[0].id}/complete`, { summary: "无需操作", text: "ok", flow_action: "stop" });
      const wfConfirmStop = rt.store.getWorkflowRun(confirmStopRun.workflow_run.id);
      assert.equal(wfConfirmStop.status, "completed", "stop 应优先于 confirm_after 直接早退完成");
      assert.equal(wfConfirmStop.step_states[1].status, "skipped");
      await new Promise((r) => setTimeout(r, 15));
      assert.ok(
        webhookPayloads.some((w) => w.agentId === "leader" && w.payload.event === "workflow.completed" && w.payload.early_stopped === true),
        "Leader Webhook 收到早退 workflow.completed 应携带 early_stopped: true"
      );

      // 早退是终态，旧客户端不能重新打开流程。
      await assert.rejects(owner.post(`/api/v1/workflows/runs/${wfConfirmStop.id}/send-back`, {
        target_step_index: 0, feedback: "请重新核对",
      }), (err) => err.status === 410);
      const ended = rt.store.getWorkflowRun(wfConfirmStop.id);
      assert.equal(ended.status, "completed");
      assert.equal(ended.step_states[1].status, "skipped");
    } finally {
      if (rt.webhooks && origSendToAgent) rt.webhooks.sendToAgent = origSendToAgent;
    }
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("schedules route: Hub 与总管自身 Edge 同名共存时 PUT/DELETE 未传 agent_id 返回 409 ambiguous_schedule_id", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-sch-ambig-"));
  const ownerToken = "ah_ambig_owner_tok";
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: { AH_API_TOKEN: ownerToken },
  });

  try {
    const owner = new GatewayClient(rt.url, { token: ownerToken });
    const leaderRes = await owner.post("/api/v1/agents", {
      id: "leader-main",
      name: "Leader Main",
      role: "leader",
      platform: "generic-http",
    });
    await owner.post("/api/v1/agents", {
      id: "worker-b",
      name: "Worker B",
      role: "worker",
      platform: "generic-http",
    });
    const leader = new GatewayClient(rt.url, { token: leaderRes.token });

    // 同名 ID "shared-job" 同时存在于 Hub 与 leader-main 名下 Edge
    await owner.post("/api/v1/schedules", {
      id: "shared-job",
      name: "中台共享定时",
      every: "1h",
      task_template: { to: ["worker-b"], input_text: "hub run" },
    });
    await leader.post("/api/v1/schedules/shared-job/runs", {
      name: "总管自管 Edge 定时",
      every: "1h",
      summary: "edge ok",
    });

    // 不传 agent_id 时 PUT 与 DELETE 均必须拒绝并返回 409 ambiguous_schedule_id，不误改任何一方
    await assert.rejects(
      () => leader.put("/api/v1/schedules/shared-job", { name: "未消歧修改" }),
      (err) => err.status === 409 && err.code === "ambiguous_schedule_id"
    );
    await assert.rejects(
      () => leader.del("/api/v1/schedules/shared-job"),
      (err) => err.status === 409 && err.code === "ambiguous_schedule_id"
    );
    assert.equal(rt.store.getSchedule("__hub__", "shared-job")?.name, "中台共享定时");
    assert.equal(rt.store.getSchedule("leader-main", "shared-job")?.name, "总管自管 Edge 定时");

    // 显式指定 agent_id=__hub__ 精确修改/删除 Hub 定时
    await leader.put("/api/v1/schedules/shared-job", {
      agent_id: "__hub__",
      name: "中台共享定时-已改",
    });
    assert.equal(rt.store.getSchedule("__hub__", "shared-job")?.name, "中台共享定时-已改");
    assert.equal(rt.store.getSchedule("leader-main", "shared-job")?.name, "总管自管 Edge 定时");

    // 显式指定 agent_id=leader-main 精确修改自身 Edge 定时
    await leader.put("/api/v1/schedules/shared-job", {
      agent_id: "leader-main",
      name: "总管Edge-已改",
    });
    assert.equal(rt.store.getSchedule("leader-main", "shared-job")?.name, "总管Edge-已改");
    assert.equal(rt.store.getSchedule("__hub__", "shared-job")?.name, "中台共享定时-已改");

    await leader.del("/api/v1/schedules/shared-job?agent_id=__hub__");
    assert.equal(rt.store.getSchedule("__hub__", "shared-job"), null);
    assert.equal(rt.store.getSchedule("leader-main", "shared-job")?.name, "总管Edge-已改");

    await leader.del("/api/v1/schedules/shared-job?agent_id=leader-main");
    assert.equal(rt.store.getSchedule("leader-main", "shared-job"), null);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Edge schedule: retry-then-cancel 产生 canceled 任务后，/ack 必须同步消红恢复 healthy", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-sch-edge-cancel-ack-"));
  const ownerToken = "ah_edge_cancel_owner_tok";
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: { AH_API_TOKEN: ownerToken },
  });

  try {
    const owner = new GatewayClient(rt.url, { token: ownerToken });
    const botRes = await owner.post("/api/v1/agents", {
      id: "muse",
      name: "Muse",
      role: "leader",
      platform: "generic-http",
    });
    const bot = new GatewayClient(rt.url, { token: botRes.token });

    const failRun = await bot.post("/api/v1/schedules/mail-watch/runs", {
      name: "个人邮箱重要邮件监控",
      every: "10m",
      error: "gws exited code 5",
    });
    const failedTaskId = failRun.task_id;
    assert.ok(failedTaskId);

    // 模拟在控制台概览点击「重新执行」后又取消该重试任务，再有后续 noop 打卡
    const retried = await owner.post(`/api/v1/tasks/${failedTaskId}/retry`, {});
    const canceledTaskId = retried.task.id;
    await owner.post(`/api/v1/tasks/${canceledTaskId}/cancel`, { reason: "控制台概览取消任务" });
    await bot.post("/api/v1/schedules/mail-watch/runs", { noop: true, summary: "无重要新邮件" });

    let sch = (await owner.get("/api/v1/schedules")).schedules.find((s) => s.id === "mail-watch");
    assert.equal(sch.health, "failing");
    assert.equal(sch.last_run?.id, canceledTaskId);
    assert.equal(sch.last_run?.state, "canceled");

    // 机主点击「忽略异常」必须将 Edge 的 canceled 任务一并标为 resolved_at，不能卡死在 failing
    await owner.ackSchedule("muse", "mail-watch");
    sch = (await owner.get("/api/v1/schedules")).schedules.find((s) => s.id === "mail-watch");
    assert.equal(sch.health, "healthy");
    assert.ok(sch.last_run?.resolved_at);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Issue #261 阶段 2: 历史定时 JSON final_summary 与 Edge 裸 JSON 在 SQL 投影和卡片/抽屉均展示人话", async () => {
  // 1) resolveScheduleRunDisplaySummary 纯函数矩阵
  assert.equal(
    resolveScheduleRunDisplaySummary({
      finalSummary: '{"status":"ok","items":[1,2',
      taskRow: {
        receipt_notify_title: "巡检完成",
        receipt_notify_body: "发现 2 条待跟进项",
        receipt_summary: '{"status":"ok"}',
        receipt_text_head: '{"status":"ok"}',
      },
    }),
    "巡检完成\n发现 2 条待跟进项"
  );
  assert.equal(
    resolveScheduleRunDisplaySummary({
      finalSummary: '### 来自「脚本」(s1) 的结果\n{"ok":true}',
      taskRow: {
        receipt_summary: "[已完成] 今日无异常",
        receipt_text_head: '{"ok":true}',
      },
    }),
    "[已完成] 今日无异常"
  );
  assert.equal(
    resolveScheduleRunDisplaySummary({
      finalSummary: "普通非 JSON 汇总结论",
      taskRow: { receipt_notify_title: "不应覆盖" },
    }),
    "普通非 JSON 汇总结论"
  );
  assert.equal(
    resolveScheduleRunDisplaySummary({
      finalSummary: '{"only":"data"}',
      taskRow: { receipt_summary: "(执行完成)", receipt_text_head: '{"only":"data"}' },
    }),
    '{"only":"data"}'
  );
  // P2-4: 复合摘要不受成员排列顺序影响（人话在前+JSON在后 / JSON在前+人话在后）
  assert.equal(
    resolveScheduleRunDisplaySummary({
      finalSummary: '### 来自「甲」(a1) 的结果\n今日一切正常\n\n### 来自「乙」(b1) 的结果\n{"only":42}',
      taskRow: { receipt_summary: '{"only":42}' },
    }),
    "### 来自「甲」(a1) 的结果\n今日一切正常"
  );
  assert.equal(
    resolveScheduleRunDisplaySummary({
      finalSummary: '### 来自「乙」(b1) 的结果\n{"only":42}\n\n### 来自「甲」(a1) 的结果\n今日一切正常',
      taskRow: { receipt_summary: '{"only":42}' },
    }),
    "### 来自「甲」(a1) 的结果\n今日一切正常"
  );
  assert.equal(
    resolveScheduleRunDisplaySummary({
      finalSummary: '### 来自「甲」(a1) 的结果\n{"a":1}\n\n### 来自「乙」(b1) 的结果\n{"b":2}',
      taskRow: { receipt_notify_title: "全 JSON 回退标题", receipt_notify_body: "已汇总完成" },
    }),
    "全 JSON 回退标题\n已汇总完成"
  );
  // P2-4 复审补充：JSON 段附带人工意见、交付物行、跳过注记，以及 [1,2] 数组前缀与截断 JSON
  assert.equal(
    resolveScheduleRunDisplaySummary({
      finalSummary: "### 甲\n{\"n\":1}\n人工复核通过\n\n### 乙\n意见乙",
      taskRow: { receipt_notify_title: "不应回退" },
    }),
    "### 甲\n人工复核通过\n\n### 乙\n意见乙"
  );
  assert.equal(
    resolveScheduleRunDisplaySummary({
      finalSummary: "### 甲\n{\"n\":1}\n交付物：报告(https://example.com/a)\n> 注：本步存在跳过未完成的节点（b）。\n\n### 乙\n意见乙",
      taskRow: { receipt_notify_title: "不应回退" },
    }),
    "### 甲\n交付物：报告(https://example.com/a)\n> 注：本步存在跳过未完成的节点（b）。\n\n### 乙\n意见乙"
  );
  assert.equal(
    resolveScheduleRunDisplaySummary({
      finalSummary: "[1,2]\n交付物：报告(https://example.com/a)",
      taskRow: { receipt_notify_title: "不应回退" },
    }),
    "交付物：报告(https://example.com/a)"
  );
  assert.equal(
    resolveScheduleRunDisplaySummary({
      finalSummary: "### 甲\n[1,2]\n交付物：报告(https://example.com/a)\n\n### 乙\n意见乙",
      taskRow: { receipt_notify_title: "不应回退" },
    }),
    "### 甲\n交付物：报告(https://example.com/a)\n\n### 乙\n意见乙"
  );
  assert.equal(
    resolveScheduleRunDisplaySummary({
      finalSummary: '### 甲\n{"a":"x \\"y\\" } z"}\n人工备注\n\n### 乙\n意见乙',
    }),
    "### 甲\n人工备注\n\n### 乙\n意见乙"
  );
  assert.equal(
    resolveScheduleRunDisplaySummary({
      finalSummary: "### 甲\n{\"a\":1,\"long\":\"xxxx\n...(内容较长已节选)\n交付物：报告(https://example.com/a)\n> 注：本步存在跳过未完成的节点（b）。\n\n### 乙\n意见乙",
    }),
    "### 甲\n交付物：报告(https://example.com/a)\n> 注：本步存在跳过未完成的节点（b）。\n\n### 乙\n意见乙"
  );
  assert.equal(
    resolveScheduleRunDisplaySummary({
      finalSummary: "[1] 参考文献说明",
    }),
    "[1] 参考文献说明"
  );
  // R3 扩测边界：18001 字符截断数字数组、连续 9 个 JSON 对象/数组 + 人工意见、### 后 16000 空格线性耗时
  const longNumericArr = `[${Array.from({ length: 4000 }, (_, i) => i).join(",")}]`;
  assert.ok(longNumericArr.length > 18000);
  const truncNumericArrSummary = `${longNumericArr.slice(0, 16000)}\n...(内容较长已节选)\n交付物：报告(https://example.com/a)\n> 注：本步存在跳过未完成的节点（b）。`;
  assert.equal(
    resolveScheduleRunDisplaySummary({
      finalSummary: truncNumericArrSummary,
      taskRow: { receipt_notify_title: "不应回退" },
    }),
    "交付物：报告(https://example.com/a)\n> 注：本步存在跳过未完成的节点（b）。"
  );
  const nineJsonObjects = Array.from({ length: 9 }, (_, i) => JSON.stringify({ idx: i + 1 })).join("\n");
  assert.equal(
    resolveScheduleRunDisplaySummary({
      finalSummary: `### 甲\n${nineJsonObjects}\n人工意见保留\n\n### 乙\n意见乙`,
      taskRow: { receipt_notify_title: "不应回退" },
    }),
    "### 甲\n人工意见保留\n\n### 乙\n意见乙"
  );
  const nineJsonArrays = Array.from({ length: 9 }, (_, i) => JSON.stringify([i + 1, i + 2])).join("\n");
  assert.equal(
    resolveScheduleRunDisplaySummary({
      finalSummary: `### 甲\n${nineJsonArrays}\n人工意见保留\n\n### 乙\n意见乙`,
      taskRow: { receipt_notify_title: "不应回退" },
    }),
    "### 甲\n人工意见保留\n\n### 乙\n意见乙"
  );
  // R4/R5 验收回归：统一 1MB 解析预算内均走严格 JSON.parse，精确剥离 70KB/300KB 数组与空键名对象，拒绝非法未加引号值
  assert.equal(
    resolveScheduleRunDisplaySummary({
      finalSummary: JSON.stringify(Array(35000).fill(1)) + "\n人工意见",
      taskRow: { receipt_notify_title: "不应回退" },
    }),
    "人工意见"
  );
  assert.equal(
    resolveScheduleRunDisplaySummary({
      finalSummary: JSON.stringify(Array(150000).fill(1)) + "\n超大数组后的人工意见",
      taskRow: { receipt_notify_title: "不应回退" },
    }),
    "超大数组后的人工意见"
  );
  assert.equal(
    resolveScheduleRunDisplaySummary({
      finalSummary: `{"pad":"${"x".repeat(70_000)}"}\n必须保留的人工意见`,
      taskRow: { receipt_notify_title: "不应回退" },
    }),
    "必须保留的人工意见"
  );
  assert.equal(
    resolveScheduleRunDisplaySummary({
      finalSummary: JSON.stringify({ "": "a".repeat(280_000) }) + "\n人工意见",
      taskRow: { receipt_notify_title: "不应回退" },
    }),
    "人工意见"
  );
  assert.ok(
    resolveScheduleRunDisplaySummary({
      finalSummary: `{"note":${"a".repeat(280_000)}}\n人工意见`,
      taskRow: { receipt_notify_title: "不应回退" },
    }).startsWith('{"note":aaaa'),
    "非法 JSON（值未加引号）不应被误判剥离，应保留原文前缀"
  );
  // 预算耗尽与非 JSON 保护：超 1MB 解析预算或非 JSON 前缀仍保守保留剩余文本，绝不误吞人工意见
  const overScanLimitJson = `{"pad":"${"x".repeat(1_100_000)}"}\n必须保留的人工意见`;
  assert.ok(
    resolveScheduleRunDisplaySummary({
      finalSummary: overScanLimitJson,
      taskRow: { receipt_notify_title: "不应回退" },
    }).startsWith('{"pad":"'),
    "超 1MB 解析预算时应保守保留原始剩余文本而非误判为截断 JSON 回退覆盖"
  );
  const overUtf8BudgetJson = JSON.stringify(["中".repeat(400_000)]) + "\n人工意见";
  assert.ok(
    resolveScheduleRunDisplaySummary({
      finalSummary: overUtf8BudgetJson,
      taskRow: { receipt_notify_title: "不应回退" },
    }).startsWith('["中中中中'),
    "多字节字符 UTF-8 超 1MB 预算时应触发预算上限并保守保留原文本前缀"
  );
  const oversizeNonJson = `[普通非JSON前缀 ${"x".repeat(300_000)}]\n人工意见`;
  assert.ok(
    resolveScheduleRunDisplaySummary({
      finalSummary: oversizeNonJson,
      taskRow: { receipt_notify_title: "不应回退" },
    }).startsWith("[普通非JSON前缀 "),
    "非 JSON 文本仍应保守保留原文"
  );
  // ### 后接 16000 个空格无换行必须保持线性耗时 (< 50ms)
  const manySpacesHead = `### ${" ".repeat(16000)}尾文本`;
  const t0 = performance.now();
  const manySpacesOut = resolveScheduleRunDisplaySummary({ finalSummary: manySpacesHead });
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 50, `预期线性耗时 < 50ms，实际 ${elapsedMs.toFixed(2)}ms`);
  assert.equal(manySpacesOut, manySpacesHead.slice(0, 300));

  // 2) 真实 HubStore SQL 查询提取 receipt_notify_title / receipt_notify_body + ScheduleService.listWithStatus
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-sch-stage2-"));
  const ownerToken = "ah_sch_stage2_owner_tok";
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: { AH_API_TOKEN: ownerToken },
  });
  try {
    const owner = new GatewayClient(rt.url, { token: ownerToken });
    const botRes = await owner.post("/api/v1/agents", { id: "script-bot", name: "打卡脚本", kind: "agent", role: "worker", platform: "generic-http" });
    const bot = new GatewayClient(rt.url, { token: botRes.token });

    // Hub 历史旧 workflow_run（final_summary 为截断 JSON）
    const hubSch = await owner.post("/api/v1/schedules", {
      id: "legacy-hub-json",
      name: "历史打卡",
      driver: "hub",
      cron_expr: "0 9 * * *",
      task_template: { to: ["script-bot"], input_text: "执行打卡" },
    });
    const legacyWfId = "wf_legacy_json_1";
    const legacyCtx = "ctx_legacy_json_1";
    const legacyData = { ok: true, detail: "x".repeat(400), notify: { urgency: "none", title: "非工作日", body: "今日无需打卡" } };
    const legacyText = JSON.stringify(legacyData, null, 2);
    const now = Date.now();
    const legacyTask = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: ["script-bot"],
      title: "历史打卡",
      inputText: "执行打卡",
      contextId: legacyCtx,
      runId: legacyWfId,
      stepIndex: 0,
      source: "workflow",
      scheduleId: hubSch.schedule.id,
    }).tasks[0];
    rt.store.db.prepare(
      "UPDATE tasks SET state = 'completed', receipt_json = ?, completed_at = ?, updated_at = ? WHERE id = ?"
    ).run(
      JSON.stringify({ summary: legacyText.slice(0, 240), text: legacyText, data: legacyData }),
      now,
      now,
      legacyTask.id
    );
    rt.store.createWorkflowRun({
      id: legacyWfId,
      context_id: legacyCtx,
      schedule_id: hubSch.schedule.id,
      from_node: "owner",
      title: "历史打卡",
      goal_text: "执行打卡",
      status: "completed",
      current_step_index: 0,
      steps: [{ key: "s1", name: "打卡", agents: ["script-bot"] }],
      step_states: [{ index: 0, key: "s1", name: "打卡", status: "completed", task_ids: [legacyTask.id] }],
      now,
    });
    rt.store.updateWorkflowRun(legacyWfId, {
      status: "completed",
      final_summary: legacyText.slice(0, 240),
      completed_at: now,
    });

    // Edge 历史旧任务（receipt.text 为 JSON + urgency: "none" 的 notify）
    await bot.post("/api/v1/schedules/edge-json/runs", { name: "Edge 巡检", every: "60m", noop: true, summary: "初始化" });
    const edgeTask = rt.taskService.dispatchTasks({
      fromNode: "owner",
      to: ["script-bot"],
      title: "Edge 巡检",
      inputText: "巡检",
      contextId: "ctx_edge_json_1",
      source: "schedule",
      scheduleId: "edge-json",
    }).tasks[0];
    rt.store.db.prepare(
      "UPDATE tasks SET state = 'completed', receipt_json = ?, completed_at = ?, updated_at = ? WHERE id = ?"
    ).run(
      JSON.stringify({ summary: legacyText.slice(0, 240), text: legacyText, data: legacyData }),
      now,
      now,
      edgeTask.id
    );

    const hubRows = rt.store.listRecentTasksByScheduleIds([hubSch.schedule.id], 10);
    assert.equal(hubRows[0].receipt_notify_title, "非工作日");
    assert.equal(hubRows[0].receipt_notify_body, "今日无需打卡");
    const edgeRows = rt.store.listRecentScheduleTasks("script-bot", 10);
    assert.equal(edgeRows[0].receipt_notify_title, "非工作日");
    assert.equal(edgeRows[0].receipt_notify_body, "今日无需打卡");

    const listed = (await owner.get("/api/v1/schedules")).schedules;
    const hubItem = listed.find((s) => s.id === "legacy-hub-json");
    const edgeItem = listed.find((s) => s.id === "edge-json");
    assert.equal(hubItem.last_run.summary, "非工作日\n今日无需打卡");
    assert.equal(hubItem.recent_runs[0].summary, "非工作日\n今日无需打卡");
    assert.equal(edgeItem.last_run.summary, "非工作日\n今日无需打卡");
    assert.equal(edgeItem.recent_runs.find((r) => r.id === edgeTask.id)?.summary, "非工作日\n今日无需打卡");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
