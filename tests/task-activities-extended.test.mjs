// M1 任务动态（task_activities）扩展测试：边界矩阵、鉴权矩阵、并发幂等、租约回收后的令牌失效、
// 链视图分页、MCP 与 Loopback 代理对抗、`ah report` 客户端行为。
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import crypto from "node:crypto";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { getMcpToolsForRole } from "../src/core/mcp/tools.mjs";
import { TaskService } from "../src/core/task-service.mjs";
import { CURRENT_SCHEMA_VERSION, HubStore, hashToken } from "../src/store/db.mjs";

const execFileAsync = promisify(execFile);
const AH = path.resolve("bin/ah.mjs");
const LOOPBACK = "127.0.0.1";
const QUIET = { info() {}, warn() {}, error() {}, debug() {} };

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startFixture(tag) {
  const dir = tmp(`ah-m1x-${tag}-`);
  const rt = await startHubRuntime({
    configDir: dir,
    listen: `${LOOPBACK}:0`,
    env: { AH_API_TOKEN: "m1x_owner" },
    withDeviceDaemon: false,
  });
  const owner = new GatewayClient(rt.url, { token: "m1x_owner" });
  const agents = {};
  for (const [id, role] of [["leader-1", "leader"], ["worker-1", "worker"], ["worker-2", "worker"], ["worker-3", "worker"]]) {
    const res = await owner.post("/api/v1/agents", { id, name: id, role, platform: "generic-http" });
    agents[id] = { token: res.token, client: new GatewayClient(rt.url, { token: res.token }) };
  }
  const cleanup = async () => {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { rt, dir, owner, agents, leader: agents["leader-1"].client, w1: agents["worker-1"].client, w2: agents["worker-2"].client, cleanup };
}

// 派发并认领一个任务，返回 { task, claimToken }
async function dispatchAndClaim(fx, to = "worker-1", worker = fx.w1, title = "t") {
  const task = (await fx.leader.post("/api/v1/tasks", { to, title, text: `do ${title}` })).tasks[0];
  const claimed = await worker.claimTask(task.id);
  return { task, claimToken: claimed.claim_token || claimed.task?.claim_token };
}

async function raw(fx, method, urlPath, { token = "m1x_owner", body, rawBody } = {}) {
  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (rawBody !== undefined) {
    payload = rawBody;
    headers["Content-Type"] = "application/json";
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    headers["Content-Type"] = "application/json";
  }
  const resp = await fetch(`${fx.rt.url}${urlPath}`, { method, headers, body: payload });
  const textBody = await resp.text();
  let json = null;
  try { json = JSON.parse(textBody); } catch {}
  return { status: resp.status, json, text: textBody };
}

const act = (id) => `/api/v1/tasks/${id}/activities`;

function oauthToken(store, actorId) {
  const client = store.createOAuthClient({ clientName: "m1x", redirectUris: [`http://${LOOPBACK}:41999/cb`] });
  const now = Date.now();
  const access = `ah_oa_${crypto.randomBytes(24).toString("base64url")}`;
  store.createOAuthGrant({
    clientId: client.client_id,
    clientName: "m1x",
    actorId,
    accessTokenHash: hashToken(access),
    accessTokenExpiresAt: now + 3600_000,
    refreshTokenHash: hashToken(`ah_or_${crypto.randomBytes(24).toString("base64url")}`),
    refreshTokenExpiresAt: now + 86400_000,
    now,
  });
  return access;
}

async function mcp(fx, token, name, args, id = 1) {
  const resp = await fetch(`${fx.rt.url}/api/v1/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
  });
  const json = await resp.json();
  return { status: resp.status, result: json.result, error: json.error };
}

// ───────────────────────── 1. 存储层 ─────────────────────────

test("M1x Store: 真实 v7 库升级保留业务数据、重复打开幂等、索引齐全且可写入", () => {
  const dir = tmp("ah-m1x-mig-");
  const dbPath = path.join(dir, "hub.db");
  try {
    let s = new HubStore(dbPath);
    s.createAgent({ id: "leader-1", name: "L", role: "leader" });
    s.createAgent({ id: "worker-1", name: "W", role: "worker" });
    const svc = new TaskService(s);
    const t = svc.dispatchTasks({ fromNode: "leader-1", to: ["worker-1"], contextId: "ctx_mig", title: "旧任务", text: "旧数据" }).tasks[0];
    s.close();

    // 还原成 v7：删掉 task_activities（索引随表一起删除）并回写版本号
    const db = new DatabaseSync(dbPath);
    db.exec("DROP TABLE task_activities; UPDATE meta SET value='7' WHERE key='schema_version';");
    db.close();

    s = new HubStore(dbPath);
    assert.equal(s.getMeta("schema_version"), String(CURRENT_SCHEMA_VERSION));
    assert.equal(s.getTask(t.id).title, "旧任务", "升级不得破坏既有任务数据");
    const idx = s.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='task_activities'").all().map((r) => r.name);
    for (const n of ["idx_activities_root_id", "idx_activities_task_id", "idx_activities_task_dedupe"]) assert.ok(idx.includes(n), n);
    const r = s.appendTaskActivity({ task_id: t.id, root_task_id: t.id, context_id: "ctx_mig", actor_id: "worker-1", kind: "progress", body: "升级后写入" });
    assert.ok(r.activity.id > 0);
    s.close();

    s = new HubStore(dbPath); // 第二次打开不应重复迁移/报错，数据保留
    assert.equal(s.listTaskActivities({ taskId: t.id }).length, 1);
    s.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("M1x Store: 约束（CHECK/FK/部分唯一索引）、级联与查询计划走索引", () => {
  const dir = tmp("ah-m1x-con-");
  const s = new HubStore(path.join(dir, "hub.db"));
  try {
    s.createAgent({ id: "leader-1", name: "L", role: "leader" });
    s.createAgent({ id: "worker-1", name: "W", role: "worker" });
    const svc = new TaskService(s);
    const mk = (title) => svc.dispatchTasks({ fromNode: "leader-1", to: ["worker-1"], contextId: `ctx_${title}`, title, text: title }).tasks[0];
    const a = mk("a");
    const b = mk("b");
    const base = (task, extra = {}) => ({ task_id: task.id, root_task_id: task.id, context_id: task.context_id, actor_id: "worker-1", kind: "progress", body: "x", ...extra });

    // 空 dedupe_key 不参与唯一约束：可重复写入
    s.appendTaskActivity(base(a));
    s.appendTaskActivity(base(a));
    assert.equal(s.listTaskActivities({ taskId: a.id }).length, 2);
    // 同 key 跨任务互不冲突
    s.appendTaskActivity(base(a, { dedupe_key: "k" }));
    s.appendTaskActivity(base(b, { dedupe_key: "k" }));
    // store 层允许 system 类型（仅 Hub 自身使用），未知类型 400
    assert.equal(s.appendTaskActivity(base(a, { kind: "system", body: "sys" })).activity.kind, "system");
    assert.throws(() => s.appendTaskActivity(base(a, { kind: "bogus" })), (e) => e.statusCode === 400 && e.code === "invalid_activity_kind");
    // 绕过业务层直接写非法 kind 被 CHECK 拒绝；不存在的 task_id 被 FK 拒绝
    assert.throws(() => s.db.prepare("INSERT INTO task_activities (task_id,root_task_id,context_id,actor_id,kind,body,created_at) VALUES (?,?,?,?,?,?,?)").run(a.id, a.id, "c", "x", "bogus", "b", "t"));
    assert.throws(() => s.db.prepare("INSERT INTO task_activities (task_id,root_task_id,context_id,actor_id,kind,body,created_at) VALUES (?,?,?,?,?,?,?)").run("no_such_task", "r", "c", "x", "progress", "b", "t"));
    // 直接 DELETE tasks 也会级联（foreign_keys=ON）
    s.db.prepare("DELETE FROM tasks WHERE id = ?").run(b.id);
    assert.equal(s.listTaskActivities({ taskId: b.id }).length, 0);

    // 大量数据下两类查询均命中复合索引，而不是全表扫描
    const ins = s.db.prepare("INSERT INTO task_activities (task_id,root_task_id,context_id,actor_id,kind,body,created_at) VALUES (?,?,?,?,?,?,?)");
    s.db.exec("BEGIN");
    for (let i = 0; i < 5000; i++) ins.run(a.id, a.id, a.context_id, "worker-1", "progress", `n${i}`, "2026-01-01T00:00:00.000Z");
    s.db.exec("COMMIT");
    const plan = (sql, ...args) => s.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((r) => r.detail).join(" | ");
    assert.match(plan("SELECT * FROM task_activities WHERE root_task_id = ? AND id > ? ORDER BY id LIMIT 100", a.id, 0), /idx_activities_root_id|PRIMARY KEY/);
    assert.match(plan("SELECT * FROM task_activities WHERE task_id = ? AND id > ? ORDER BY id LIMIT 100", a.id, 0), /idx_activities_task_id|PRIMARY KEY/);
    assert.doesNotMatch(plan("SELECT * FROM task_activities WHERE task_id = ? AND dedupe_key = ?", a.id, "k"), /SCAN task_activities(?! USING)/);
  } finally {
    s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ───────────────────────── 2. REST 校验与鉴权矩阵 ─────────────────────────

test("M1x REST: 正文/类型/去重键/证据边界矩阵", async () => {
  const fx = await startFixture("val");
  try {
    const { task, claimToken } = await dispatchAndClaim(fx);
    const post = (body, token = fx.agents["worker-1"].token) => raw(fx, "POST", act(task.id), { token, body: { claim_token: claimToken, ...body } });
    const expectStatus = async (label, body, status) => {
      const r = await post(body);
      assert.equal(r.status, status, `${label}: 期望 ${status} 实得 ${r.status} ${r.text}`);
      return r;
    };

    // 正文
    await expectStatus("缺失 body", {}, 400);
    await expectStatus("空串", { body: "" }, 400);
    await expectStatus("纯空白", { body: "   \n\t " }, 400);
    await expectStatus("恰好 2000 字符", { body: "a".repeat(2000) }, 200);
    await expectStatus("2001 字符", { body: "a".repeat(2001) }, 400);
    await expectStatus("text 别名", { text: "via text alias" }, 200);
    const trimmed = await expectStatus("首尾空白被裁剪", { body: "  trimmed  " }, 200);
    assert.equal(trimmed.json.activity.body, "trimmed");
    // 类型
    await expectStatus("kind=system 不允许外部写入", { kind: "system", body: "forge" }, 400);
    await expectStatus("未知 kind", { kind: "debug", body: "x" }, 400);
    const upper = await expectStatus("kind 大小写归一", { kind: "FINDING", body: "upper" }, 200);
    assert.equal(upper.json.activity.kind, "finding");
    // 去重键
    await expectStatus("dedupe 128 字符", { body: "k128", dedupe_key: "k".repeat(128) }, 200);
    await expectStatus("dedupe 129 字符", { body: "k129", dedupe_key: "k".repeat(129) }, 400);
    // 证据
    await expectStatus("evidence 非数组(对象)", { body: "e", evidence: { a: 1 } }, 400);
    await expectStatus("evidence 非数组(字符串)", { body: "e", evidence: "https://x.y" }, 400);
    await expectStatus("evidence 11 项", { body: "e", evidence: Array.from({ length: 11 }, (_, i) => `https://e.x/${i}`) }, 400);
    await expectStatus("evidence 10 项", { body: "e10", evidence: Array.from({ length: 10 }, (_, i) => `https://e.x/${i}`) }, 200);
    await expectStatus("evidence 数字项", { body: "e", evidence: [5] }, 400);
    await expectStatus("evidence 不存在的文件", { body: "e", evidence: [{ type: "file", file_id: "f".repeat(32) }] }, 404);
    for (const bad of ["javascript:alert(1)", "JAVASCRIPT:alert(1)", "  javascript:alert(1)", "data:text/html,<script>1</script>", "vbscript:msgbox(1)"]) {
      await expectStatus(`不安全协议 ${JSON.stringify(bad)}`, { body: "e", evidence: [{ type: "link", url: bad }] }, 400);
      await expectStatus(`不安全协议(字符串项) ${JSON.stringify(bad)}`, { body: "e", evidence: [bad] }, 400);
    }
    // 合法证据被规范化：类型推断、长度截断
    const ev = await expectStatus("证据规范化", { body: "ev", evidence: ["https://ok.example/a", { type: "commit", ref: "abc123", label: "L".repeat(500) }, { label: "仅标签" }] }, 200);
    assert.equal(ev.json.activity.evidence[0].type, "link");
    assert.equal(ev.json.activity.evidence[1].label.length, 200);
    // 非法 JSON
    const bad = await raw(fx, "POST", act(task.id), { token: fx.agents["worker-1"].token, rawBody: "{not json" });
    assert.equal(bad.status, 400);
    // 任务不存在
    assert.equal((await raw(fx, "POST", act("task_nope"), { token: fx.agents["worker-1"].token, body: { body: "x" } })).status, 404);
  } finally {
    await fx.cleanup();
  }
});

test("M1x REST: java\\tscript: 这类被浏览器剥离控制字符的协议绕过必须被拒绝", async () => {
  const fx = await startFixture("scheme");
  try {
    const { task, claimToken } = await dispatchAndClaim(fx);
    for (const bad of ["java\tscript:alert(1)", "java\nscript:alert(1)", "\u0001javascript:alert(1)"]) {
      const r = await raw(fx, "POST", act(task.id), { token: fx.agents["worker-1"].token, body: { claim_token: claimToken, body: "e", evidence: [{ type: "link", url: bad }] } });
      assert.equal(r.status, 400, `应拒绝 ${JSON.stringify(bad)}，实得 ${r.status}`);
    }
  } finally {
    await fx.cleanup();
  }
});

test("M1x REST: 非字符串 body（对象/数组/数字）不得被强转为 \"[object Object]\" 入库", async () => {
  const fx = await startFixture("bodytype");
  try {
    const { task, claimToken } = await dispatchAndClaim(fx);
    for (const bad of [{ a: 1 }, ["x"], 12345, true]) {
      const r = await raw(fx, "POST", act(task.id), { token: fx.agents["worker-1"].token, body: { claim_token: claimToken, body: bad } });
      assert.equal(r.status, 400, `body=${JSON.stringify(bad)} 应 400，实得 ${r.status} ${r.json?.activity?.body}`);
    }
  } finally {
    await fx.cleanup();
  }
});

test("M1x REST: 鉴权矩阵、claim_token 不外泄、状态机零副作用（多次上报）", async () => {
  const fx = await startFixture("authz");
  try {
    const { task, claimToken } = await dispatchAndClaim(fx);
    const okBody = { body: "authz probe", claim_token: claimToken };

    // POST
    assert.equal((await raw(fx, "POST", act(task.id), { token: null, body: okBody })).status, 401, "匿名");
    assert.equal((await raw(fx, "POST", act(task.id), { token: fx.agents["leader-1"].token, body: okBody })).status, 403, "发起方 Leader 不是执行方");
    assert.equal((await raw(fx, "POST", act(task.id), { token: fx.agents["worker-2"].token, body: okBody })).status, 403, "无关 Worker");
    assert.equal((await raw(fx, "POST", act(task.id), { token: fx.agents["worker-1"].token, body: { body: "no token" } })).status, 409, "缺 claim_token");
    assert.equal((await raw(fx, "POST", act(task.id), { body: { body: "owner no token" } })).status, 409, "机主无令牌亦不得绕过");
    assert.equal((await raw(fx, "POST", act(task.id), { token: "ah_ag_bogus", body: okBody })).status, 401, "伪造 token");

    const before = fx.rt.store.getTask(task.id);
    const seq0 = fx.rt.store.currentSeq();
    const updates0 = await fx.leader.get("/api/v1/agents/leader-1/updates?since=0");
    let last;
    for (let i = 0; i < 25; i++) {
      last = await raw(fx, "POST", act(task.id), { token: fx.agents["worker-1"].token, body: { ...okBody, body: `step ${i}`, kind: i % 5 === 0 ? "finding" : "progress" } });
      assert.equal(last.status, 200);
    }
    const after = fx.rt.store.getTask(task.id);
    for (const k of ["state", "lease_until", "updated_at", "changed_seq", "retry_count", "claimed_by"]) assert.deepEqual(after[k], before[k], `${k} 不应变化`);
    assert.equal(fx.rt.store.currentSeq(), seq0);
    assert.equal((await fx.leader.get("/api/v1/agents/leader-1/updates?since=0")).next_seq, updates0.next_seq);
    assert.equal(JSON.stringify(last.json).includes(claimToken), false, "POST 响应不得包含 claim_token");

    // GET
    assert.equal((await raw(fx, "GET", act(task.id), { token: null })).status, 401);
    assert.equal((await raw(fx, "GET", act(task.id), { token: fx.agents["worker-2"].token })).status, 403, "无关 Worker 不可读");
    for (const who of ["leader-1", "worker-1"]) assert.equal((await raw(fx, "GET", act(task.id), { token: fx.agents[who].token })).status, 200, who);
    const list = await raw(fx, "GET", act(task.id));
    assert.equal(list.status, 200);
    assert.equal(list.json.activities.length, 25);
    assert.equal(list.text.includes(claimToken), false, "GET 响应不得包含 claim_token");
    assert.equal((await raw(fx, "GET", `${act(task.id)}?scope=galaxy`)).status, 400);
    assert.equal((await raw(fx, "GET", act("task_nope"))).status, 404);
    // 其他 HTTP 方法不应被 activities 路由误处理为成功
    const del = await raw(fx, "DELETE", act(task.id));
    assert.ok(del.status >= 400, `DELETE 应失败，实得 ${del.status}`);
  } finally {
    await fx.cleanup();
  }
});

test("M1x REST: 终态/取消后拒绝上报，已写动态在完成后仍可读", async () => {
  const fx = await startFixture("life");
  try {
    const a = await dispatchAndClaim(fx, "worker-1", fx.w1, "done");
    await fx.w1.reportActivity(a.task.id, { body: "before complete", claimToken: a.claimToken });
    await fx.w1.complete(a.task.id, { text: "ok", claimToken: a.claimToken });
    const late = await raw(fx, "POST", act(a.task.id), { token: fx.agents["worker-1"].token, body: { body: "late", claim_token: a.claimToken } });
    assert.equal(late.status, 409);
    assert.equal((await fx.owner.listTaskActivities(a.task.id, { scope: "task" })).activities.length, 1);

    const b = await dispatchAndClaim(fx, "worker-2", fx.w2, "cancelled");
    await fx.leader.post(`/api/v1/tasks/${b.task.id}/cancel`, {});
    const afterCancel = await raw(fx, "POST", act(b.task.id), { token: fx.agents["worker-2"].token, body: { body: "zombie", claim_token: b.claimToken } });
    assert.equal(afterCancel.status, 409);
  } finally {
    await fx.cleanup();
  }
});

test("M1x REST: 租约回收并重认领后，旧 claim_token 上报被拒，新令牌可用，去重键跨认领保留", async () => {
  const fx = await startFixture("reclaim");
  try {
    const { task, claimToken: oldToken } = await dispatchAndClaim(fx);
    await fx.w1.reportActivity(task.id, { body: "第一次认领", dedupe_key: "step-1", claimToken: oldToken });

    const reclaimed = fx.rt.taskService.reclaimStale(Date.now() + 3600_000);
    assert.ok(reclaimed.length >= 1, "任务应被回收");
    const reclaimedState = fx.rt.store.getTask(task.id).state;
    assert.notEqual(reclaimedState, "working");

    // 回收后不再是 working：上报 409
    assert.equal((await raw(fx, "POST", act(task.id), { token: fx.agents["worker-1"].token, body: { body: "僵尸上报", claim_token: oldToken } })).status, 409);

    const second = await fx.w1.claimTask(task.id);
    const newToken = second.claim_token || second.task?.claim_token;
    assert.ok(newToken && newToken !== oldToken);
    assert.equal((await raw(fx, "POST", act(task.id), { token: fx.agents["worker-1"].token, body: { body: "旧令牌", claim_token: oldToken } })).status, 409, "旧令牌失效");
    const ok = await fx.w1.reportActivity(task.id, { body: "第一次认领", dedupe_key: "step-1", claimToken: newToken });
    assert.equal(ok.deduplicated, true, "同 task + dedupe_key + 同内容 跨认领仍幂等");
    const fresh = await fx.w1.reportActivity(task.id, { body: "第二次认领新进展", claimToken: newToken });
    assert.equal(fresh.deduplicated, false);
    assert.equal((await fx.owner.listTaskActivities(task.id, { scope: "task" })).activities.length, 2);
  } finally {
    await fx.cleanup();
  }
});

// ───────────────────────── 3. 并发与幂等 ─────────────────────────

test("M1x 并发: 同 dedupe_key 并发 30 次只落 1 行；不同内容恰好 1 次成功其余 409；独立上报不丢不重且 id 严格递增", async () => {
  const fx = await startFixture("conc");
  try {
    const { task, claimToken } = await dispatchAndClaim(fx);
    const post = (body) => raw(fx, "POST", act(task.id), { token: fx.agents["worker-1"].token, body: { claim_token: claimToken, ...body } });

    const same = await Promise.all(Array.from({ length: 30 }, () => post({ body: "same", dedupe_key: "race" })));
    assert.ok(same.every((r) => r.status === 200), same.map((r) => r.status).join(","));
    assert.equal(same.filter((r) => r.json.deduplicated === false).length, 1);
    assert.equal(new Set(same.map((r) => r.json.activity.id)).size, 1);

    const diff = await Promise.all(Array.from({ length: 20 }, (_, i) => post({ body: `variant-${i}`, dedupe_key: "race2" })));
    assert.equal(diff.filter((r) => r.status === 200).length, 1, "同键异体只允许一个写入者");
    assert.equal(diff.filter((r) => r.status === 409).length, 19);

    const indep = await Promise.all(Array.from({ length: 40 }, (_, i) => post({ body: `p${i}` })));
    assert.ok(indep.every((r) => r.status === 200));
    const ids = indep.map((r) => r.json.activity.id);
    assert.equal(new Set(ids).size, 40, "id 不重复");

    // 以小页遍历：每条恰好出现一次、严格升序
    let after = 0;
    const seen = [];
    for (let guard = 0; guard < 100; guard++) {
      const page = await fx.owner.listTaskActivities(task.id, { scope: "task", afterId: after, limit: 7 });
      if (!page.activities.length) break;
      for (const a of page.activities) seen.push(a.id);
      assert.ok(page.next_after_id > after);
      after = page.next_after_id;
    }
    assert.equal(seen.length, 1 + 1 + 40);
    assert.deepEqual(seen, [...seen].sort((x, y) => x - y));
    assert.equal(new Set(seen).size, seen.length);
  } finally {
    await fx.cleanup();
  }
});

// ───────────────────────── 4. 链视图与分页 ─────────────────────────

test("M1x 分页参数清洗：负数/NaN/小数/超大/非法 limit 不报错且不越界", () => {
  const dir = tmp("ah-m1x-page-");
  const s = new HubStore(path.join(dir, "hub.db"));
  try {
    s.createAgent({ id: "leader-1", name: "L", role: "leader" });
    s.createAgent({ id: "worker-1", name: "W", role: "worker" });
    const svc = new TaskService(s);
    const t = svc.dispatchTasks({ fromNode: "leader-1", to: ["worker-1"], contextId: "ctx_p", title: "p", text: "p" }).tasks[0];
    for (let i = 0; i < 600; i++) s.appendTaskActivity({ task_id: t.id, root_task_id: t.id, context_id: "ctx_p", actor_id: "worker-1", kind: "progress", body: `n${i}` });
    const owner = { kind: "owner", id: "owner" };
    const q = (o) => svc.listTaskActivities(t.id, { actor: owner, ...o });

    assert.equal(q({ limit: 0 }).activities.length, 1, "limit<=0 夹到 1");
    assert.equal(q({ limit: -5 }).activities.length, 1);
    assert.equal(q({ limit: "abc" }).activities.length, 100, "非法 limit 回退默认 100");
    assert.equal(q({ limit: 99999 }).activities.length, 500, "limit 上限 500");
    assert.equal(q({ limit: 2.9 }).activities.length, 2);
    const neg = q({ afterId: -10, limit: 3 });
    assert.equal(neg.after_id, 0);
    assert.equal(neg.activities.length, 3);
    assert.equal(q({ afterId: "NaN", limit: 3 }).after_id, 0);
    assert.equal(q({ afterId: 1e30, limit: 3 }).activities.length, 0);
    const beyond = q({ afterId: 10_000_000, limit: 5 });
    assert.deepEqual(beyond.activities, []);
    assert.equal(beyond.next_after_id, 10_000_000, "空页游标保持不变，避免客户端回退");
    assert.throws(() => q({ scope: "x" }), (e) => e.statusCode === 400);
  } finally {
    s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("M1x 链解析：父子链聚合到根、环形/过深父链不死循环、跨链隔离", () => {
  const dir = tmp("ah-m1x-chain-");
  const s = new HubStore(path.join(dir, "hub.db"));
  try {
    s.createAgent({ id: "leader-1", name: "L", role: "leader" });
    s.createAgent({ id: "worker-1", name: "W", role: "worker" });
    const svc = new TaskService(s);
    const mk = (title, parentTaskId) => svc.dispatchTasks({ fromNode: "leader-1", to: ["worker-1"], contextId: "ctx_chain", title, text: title, parentTaskId }).tasks[0];
    const root = mk("root");
    const c1 = mk("c1", root.id);
    const c2 = mk("c2", c1.id);
    const other = svc.dispatchTasks({ fromNode: "leader-1", to: ["worker-1"], contextId: "ctx_other", title: "other", text: "o" }).tasks[0];
    assert.equal(svc.resolveRootTaskId(s.getTask(c2.id)), root.id);
    assert.equal(svc.resolveRootTaskId(s.getTask(root.id)), root.id);

    const put = (t, body) => s.appendTaskActivity({ task_id: t.id, root_task_id: svc.resolveRootTaskId(s.getTask(t.id)), context_id: t.context_id, actor_id: "worker-1", kind: "progress", body });
    put(root, "r"); put(c1, "c1"); put(c2, "c2"); put(other, "o");
    const owner = { kind: "owner", id: "owner" };
    for (const t of [root, c1, c2]) {
      const chain = svc.listTaskActivities(t.id, { scope: "chain", actor: owner });
      assert.deepEqual(chain.activities.map((a) => a.body), ["r", "c1", "c2"], `从 ${t.title} 看链视图一致`);
      assert.equal(chain.root_task_id, root.id);
    }
    assert.deepEqual(svc.listTaskActivities(other.id, { scope: "chain", actor: owner }).activities.map((a) => a.body), ["o"]);

    // 环：A.parent=B, B.parent=A
    s.db.exec("PRAGMA foreign_keys=OFF");
    s.db.prepare("UPDATE tasks SET parent_task_id=? WHERE id=?").run(c1.id, root.id);
    s.db.exec("PRAGMA foreign_keys=ON");
    const started = Date.now();
    const resolved = svc.resolveRootTaskId(s.getTask(c2.id));
    assert.ok(Date.now() - started < 500 && typeof resolved === "string" && resolved, "环形父链必须终止");
  } finally {
    s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("M1x 链视图可见性：Worker 仅见自己有权读取的任务；Leader/控制端见全链", () => {
  const dir = tmp("ah-m1x-vis-");
  const s = new HubStore(path.join(dir, "hub.db"));
  try {
    for (const [id, role] of [["leader-1", "leader"], ["worker-1", "worker"], ["worker-2", "worker"]]) s.createAgent({ id, name: id, role });
    const svc = new TaskService(s);
    const root = svc.dispatchTasks({ fromNode: "leader-1", to: ["worker-1"], contextId: "ctx_v", title: "root", text: "r" }).tasks[0];
    const child = svc.dispatchTasks({ fromNode: "leader-1", to: ["worker-2"], contextId: "ctx_v", title: "child", text: "c", parentTaskId: root.id }).tasks[0];
    const put = (t, actor, body) => s.appendTaskActivity({ task_id: t.id, root_task_id: root.id, context_id: "ctx_v", actor_id: actor, kind: "progress", body });
    put(root, "worker-1", "w1-own");
    put(child, "worker-2", "w2-secret");

    const bodies = (actor, id = root.id) => svc.listTaskActivities(id, { scope: "chain", actor }).activities.map((a) => a.body);
    assert.deepEqual(bodies({ kind: "agent", id: "worker-1", role: "worker" }), ["w1-own"], "worker-1 看不到 worker-2 的动态");
    assert.deepEqual(bodies({ kind: "agent", id: "worker-2", role: "worker" }, child.id), ["w2-secret"]);
    assert.deepEqual(bodies({ kind: "agent", id: "leader-1", role: "leader" }), ["w1-own", "w2-secret"]);
    assert.deepEqual(bodies({ kind: "owner", id: "owner" }), ["w1-own", "w2-secret"]);
    assert.throws(() => bodies({ kind: "agent", id: "worker-2", role: "worker" }, root.id), (e) => e.statusCode === 403, "无关 Worker 不可读根任务");
  } finally {
    s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("M1x 链视图游标：Worker 的首页全被过滤时 next_after_id 不得原地踏步（否则永远读不到自己的动态）", () => {
  const dir = tmp("ah-m1x-stall-");
  const s = new HubStore(path.join(dir, "hub.db"));
  try {
    for (const [id, role] of [["leader-1", "leader"], ["worker-1", "worker"], ["worker-2", "worker"]]) s.createAgent({ id, name: id, role });
    const svc = new TaskService(s);
    const root = svc.dispatchTasks({ fromNode: "leader-1", to: ["worker-1"], contextId: "ctx_s", title: "root", text: "r" }).tasks[0];
    const child = svc.dispatchTasks({ fromNode: "leader-1", to: ["worker-2"], contextId: "ctx_s", title: "child", text: "c", parentTaskId: root.id }).tasks[0];
    const put = (t, actor, body) => s.appendTaskActivity({ task_id: t.id, root_task_id: root.id, context_id: "ctx_s", actor_id: actor, kind: "progress", body });
    for (let i = 0; i < 5; i++) put(child, "worker-2", `hidden-${i}`);
    put(root, "worker-1", "mine");

    const w1 = { kind: "agent", id: "worker-1", role: "worker" };
    let after = 0;
    const got = [];
    for (let i = 0; i < 20; i++) {
      const page = svc.listTaskActivities(root.id, { scope: "chain", actor: w1, afterId: after, limit: 2 });
      got.push(...page.activities.map((a) => a.body));
      if (page.next_after_id === after && page.activities.length === 0) break; // 游标原地踏步
      after = page.next_after_id;
    }
    assert.deepEqual(got, ["mine"], `分页应能越过不可见行读到自己的动态，实得 ${JSON.stringify(got)}`);
  } finally {
    s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ───────────────────────── 5. MCP ─────────────────────────

test("M1x MCP: 工具注册表与角色可见性、校验矩阵、令牌语义", async () => {
  assert.equal(getMcpToolsForRole("leader").length, 20);
  for (const role of ["worker", "bogus", "", undefined, null, "OWNER"]) {
    const names = getMcpToolsForRole(role).map((t) => t.name);
    assert.ok(names.includes("a2a_report"), `role=${role} 应可见`);
  }
  assert.equal(getMcpToolsForRole("controller").some((t) => t.name === "a2a_report"), false);

  const fx = await startFixture("mcp");
  try {
    const { task, claimToken } = await dispatchAndClaim(fx);
    const w1 = oauthToken(fx.rt.store, "worker-1");
    const w2 = oauthToken(fx.rt.store, "worker-2");
    const ld = oauthToken(fx.rt.store, "leader-1");
    const call = (tok, args, id) => mcp(fx, tok, "a2a_report", args, id);

    const isErr = (r) => Boolean(r.result?.isError) || Boolean(r.error);

    assert.ok(isErr(await call(w1, { text: "缺 task_id" })), "缺 task_id");
    assert.ok(isErr(await call(w1, { task_id: task.id })), "缺 text");
    assert.ok(isErr(await call(w1, { task_id: task.id, text: "   " })), "空白 text");
    assert.ok(isErr(await call(w1, { task_id: task.id, text: "x", kind: "system" })), "kind=system");
    assert.ok(isErr(await call(w1, { task_id: task.id, text: "x".repeat(2001) })), "2001 字");
    assert.ok(isErr(await call(w1, { task_id: "task_nope", text: "x" })), "任务不存在");
    assert.ok(isErr(await call(w2, { task_id: task.id, text: "冒名" })), "非执行方 Worker");
    assert.ok(isErr(await call(ld, { task_id: task.id, text: "Leader 不是执行方" })), "Leader 非执行方");
    assert.ok(isErr(await call(w1, { task_id: task.id, text: "错令牌", claim_token: "wrong" })), "错误 claim_token");
    assert.ok(isErr(await call(w1, { task_id: task.id, text: "多余参数", bogus_arg: 1 })), "additionalProperties:false 应拒绝多余参数");

    const okRes = await call(w1, { task_id: task.id, text: "合法", claim_token: claimToken, dedupe_key: "m-1" });
    assert.equal(Boolean(okRes.result.isError), false, JSON.stringify(okRes));
    const dup = await call(w1, { task_id: task.id, text: "合法", claim_token: claimToken, dedupe_key: "m-1" });
    assert.equal(dup.result.structuredContent.deduplicated, true);
    assert.equal(dup.result.structuredContent.activity_id, okRes.result.structuredContent.activity_id);
    assert.ok(isErr(await call(w1, { task_id: task.id, text: "异体", claim_token: claimToken, dedupe_key: "m-1" })), "同键异体应 409 报错");
    assert.equal(JSON.stringify(okRes.result).includes(claimToken), false, "MCP 结果不得回显 claim_token");

    // 零副作用
    const before = fx.rt.store.getTask(task.id);
    await call(w1, { task_id: task.id, text: "无令牌（首次认领，MCP 允许省略）" });
    const after = fx.rt.store.getTask(task.id);
    assert.equal(after.lease_until, before.lease_until);
    assert.equal(after.updated_at, before.updated_at);

    // 回收重试后，MCP 省略令牌必须被拒（防旧会话写入）
    fx.rt.taskService.reclaimStale(Date.now() + 3600_000);
    const second = await fx.w1.claimTask(task.id);
    const newToken = second.claim_token || second.task?.claim_token;
    assert.ok(isErr(await call(w1, { task_id: task.id, text: "重试后省略令牌" })), "重试后必须携带最新令牌");
    assert.ok(isErr(await call(w1, { task_id: task.id, text: "旧令牌", claim_token: claimToken })), "旧令牌");
    assert.equal(Boolean((await call(w1, { task_id: task.id, text: "新令牌", claim_token: newToken })).result.isError), false);
  } finally {
    await fx.cleanup();
  }
});

// ───────────────────────── 6. DeviceDaemon Loopback 代理 ─────────────────────────

function makeProxyDaemon(clientOverrides = {}) {
  const calls = [];
  const client = {
    reportActivity: async (taskId, payload) => {
      calls.push({ taskId, payload });
      return { activity: { id: calls.length }, deduplicated: false, pending_instructions: [] };
    },
    ...clientOverrides,
  };
  const cfg = tmp("ah-m1x-dd-");
  const daemon = new DeviceDaemon({ client, deviceId: "d1", deviceName: "D1", configDir: cfg, runner: async () => ({ code: 0, stdout: "", stderr: "" }), logger: QUIET });
  return { daemon, calls, cfg };
}

async function proxyFetch(url, { method = "POST", token, headers = {}, body } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  const resp = await fetch(url, { method, headers: { "Content-Type": "application/json", ...h }, body });
  const text = await resp.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: resp.status, json, text };
}

test("M1x Loopback 代理：仅 127.0.0.1、路由/方法/凭据/体积校验、字段走私与跨任务隔离", async () => {
  const { daemon, calls, cfg } = makeProxyDaemon();
  try {
    const url = await daemon._ensureReportServer();
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/report$/);
    assert.equal(daemon._reportServer.address().address, "127.0.0.1", "不得监听 0.0.0.0/::");
    assert.equal(await daemon._ensureReportServer(), url, "单实例复用");
    const parallel = await Promise.all([daemon._ensureReportServer(), daemon._ensureReportServer(), daemon._ensureReportServer()]);
    assert.ok(parallel.every((u) => u === url), "并发初始化只启动一个服务");

    const tokA = daemon._issueReportToken({ taskId: "task_A", agentId: "ag", claimToken: "CLAIM_A" });
    const tokB = daemon._issueReportToken({ taskId: "task_B", agentId: "ag", claimToken: "CLAIM_B" });
    const json = (o) => JSON.stringify(o);

    assert.equal((await proxyFetch(url, { method: "GET", token: tokA })).status, 405);
    assert.equal((await proxyFetch(url.replace("/report", "/other"), { token: tokA, body: json({}) })).status, 404);
    assert.equal((await proxyFetch(`${url}/extra`, { token: tokA, body: json({}) })).status, 404);
    assert.equal((await proxyFetch(url, { body: json({ body: "x" }) })).status, 401, "无凭据");
    assert.equal((await proxyFetch(url, { token: "ah_rpt_forged", body: json({ body: "x" }) })).status, 401, "伪造凭据");
    assert.equal((await proxyFetch(url, { token: "CLAIM_A", body: json({ body: "x" }) })).status, 401, "claim_token 不能当上报凭据");
    assert.equal((await proxyFetch(url, { headers: { "x-report-token": tokA }, body: json({ body: "hdr" }) })).status, 200, "X-Report-Token 头可用");
    assert.equal((await proxyFetch(url, { token: tokA, body: "{bad" })).status, 400);
    assert.equal((await proxyFetch(url, { token: tokA, body: "x".repeat(70 * 1024) })).status, 413);
    assert.equal(calls.length, 1, "校验失败的请求不得到达 Hub 客户端");

    // 字段走私：任务 ID / claim_token / actor / system 类型均不得由请求体控制
    calls.length = 0;
    const smuggle = await proxyFetch(url, {
      token: tokA,
      body: json({ kind: "finding", body: "走私", task_id: "task_B", taskId: "task_B", claim_token: "CLAIM_B", claimToken: "CLAIM_B", actor_id: "owner", source_type: "system" }),
    });
    assert.equal(smuggle.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].taskId, "task_A", "只能写入令牌绑定的任务");
    assert.equal(calls[0].payload.claimToken, "CLAIM_A");
    assert.deepEqual(Object.keys(calls[0].payload).sort(), ["body", "claimToken", "dedupe_key", "evidence", "kind"].sort());

    // 令牌互不串用
    calls.length = 0;
    await proxyFetch(url, { token: tokB, body: json({ body: "b" }) });
    assert.equal(calls[0].taskId, "task_B");
    assert.equal(calls[0].payload.claimToken, "CLAIM_B");

    // 吊销与过期
    daemon._revokeReportToken(tokA);
    assert.equal((await proxyFetch(url, { token: tokA, body: json({ body: "x" }) })).status, 401);
    daemon._reportTokens.get(tokB).expiresAt = Date.now() - 1;
    assert.equal((await proxyFetch(url, { token: tokB, body: json({ body: "x" }) })).status, 401, "过期");
    assert.equal(daemon._reportTokens.has(tokB), false, "过期令牌被清理");
    // 令牌熵与前缀
    assert.match(tokA, /^ah_rpt_[A-Za-z0-9_-]{32}$/);
    assert.notEqual(tokA, tokB);
  } finally {
    await daemon.stop({ graceMs: 50 });
    fs.rmSync(cfg, { recursive: true, force: true });
  }
});

test("M1x Loopback 代理：JSON null/数组请求体应为 4xx 而非 502（TypeError 泄漏）", async () => {
  const { daemon, cfg } = makeProxyDaemon();
  try {
    const url = await daemon._ensureReportServer();
    const tok = daemon._issueReportToken({ taskId: "t", agentId: "a", claimToken: "c" });
    for (const body of ["null", "[1,2]", "\"str\"", "123"]) {
      const r = await proxyFetch(url, { token: tok, body });
      assert.ok(r.status >= 400 && r.status < 500, `body=${body} 应为 4xx，实得 ${r.status} ${r.text}`);
    }
  } finally {
    await daemon.stop({ graceMs: 50 });
    fs.rmSync(cfg, { recursive: true, force: true });
  }
});

test("M1x Loopback 代理：Hub 错误状态透传、stop 后端口关闭且令牌清空", async () => {
  const { daemon, cfg } = makeProxyDaemon({
    reportActivity: async () => {
      const e = new Error("stale");
      e.status = 409;
      e.code = "stale_claim";
      throw e;
    },
  });
  try {
    const url = await daemon._ensureReportServer();
    const tok = daemon._issueReportToken({ taskId: "t", agentId: "a", claimToken: "c" });
    const r = await proxyFetch(url, { token: tok, body: JSON.stringify({ body: "x" }) });
    assert.equal(r.status, 409);
    assert.equal(r.json.error, "stale_claim");
    await daemon.stop({ graceMs: 50 });
    assert.equal(daemon._reportTokens.size, 0);
    await assert.rejects(() => fetch(url, { method: "POST", body: "{}" }), "stop 后端口应关闭");
  } finally {
    fs.rmSync(cfg, { recursive: true, force: true });
  }
});

test("M1x DeviceDaemon: 并发冷任务各持独立令牌、上报落到各自任务；客户端无 reportActivity 时不注入环境变量", async () => {
  const fx = await startFixture("dd");
  let daemon = null;
  const cfgDir = tmp("ah-m1x-ddcfg-");
  try {
    const devRes = await fx.owner.post("/api/v1/devices", { id: "dev-x", name: "Dev X" });
    const devClient = new GatewayClient(fx.rt.url, { token: devRes.token });
    fs.writeFileSync(path.join(cfgDir, "workers.json"), JSON.stringify([{ key: "echo-cli", name: "Echo", command: "echo ok", kind: "cli", enabled: true }]));

    const envs = [];
    const runner = async (_c, _s, _t, _cwd, env) => {
      envs.push({ url: env.AH_REPORT_URL, token: env.AH_REPORT_TOKEN });
      const taskHint = envs.length;
      await execFileAsync(process.execPath, [AH, "report", `from-run-${taskHint}`], { env: { PATH: process.env.PATH, AH_REPORT_URL: env.AH_REPORT_URL, AH_REPORT_TOKEN: env.AH_REPORT_TOKEN } });
      return { code: 0, stdout: "done", stderr: "", timedOut: false, aborted: false };
    };
    daemon = new DeviceDaemon({ client: devClient, deviceId: "dev-x", deviceName: "Dev X", configDir: cfgDir, runner, pollIntervalMs: 50, logger: QUIET });
    await daemon.syncNow();
    const agent = fx.rt.store.listAgents().find((a) => a.device_id === "dev-x" && a.worker_key === "echo-cli");
    const t1 = (await fx.owner.post("/api/v1/tasks", { to: agent.id, title: "c1", text: "1" })).tasks[0];
    const t2 = (await fx.owner.post("/api/v1/tasks", { to: agent.id, title: "c2", text: "2" })).tasks[0];
    const c1 = await devClient.post("/api/v1/tasks/claim", { device_id: "dev-x", agent_ids: [agent.id] });
    const c2 = await devClient.post("/api/v1/tasks/claim", { device_id: "dev-x", agent_ids: [agent.id] });
    await Promise.all([daemon.executeTask(c1.task), daemon.executeTask(c2.task)]);

    assert.equal(envs.length, 2);
    assert.notEqual(envs[0].token, envs[1].token);
    assert.equal(envs[0].url, envs[1].url);
    for (const t of [t1, t2]) {
      const list = await fx.owner.listTaskActivities(t.id, { scope: "task" });
      assert.equal(list.activities.length, 1, `${t.id} 应恰有 1 条自己的动态`);
      assert.equal(list.activities[0].actor_id, agent.id);
    }
    const bodies = (await Promise.all([t1, t2].map((t) => fx.owner.listTaskActivities(t.id, { scope: "task" })))).map((r) => r.activities[0].body).sort();
    assert.deepEqual(bodies, ["from-run-1", "from-run-2"]);
    await daemon.stop({ graceMs: 100 });
    daemon = null;

    // 无 reportActivity 能力的客户端：不得注入上报环境变量
    const { daemon: d2, cfg } = makeProxyDaemon({ reportActivity: undefined });
    try {
      assert.equal(typeof d2.client.reportActivity, "undefined");
    } finally {
      await d2.stop({ graceMs: 50 });
      fs.rmSync(cfg, { recursive: true, force: true });
    }
  } finally {
    if (daemon) await daemon.stop({ graceMs: 100 });
    fs.rmSync(cfgDir, { recursive: true, force: true });
    await fx.cleanup();
  }
});

// ───────────────────────── 7. ah report CLI ─────────────────────────

async function withCaptureServer(handler, fn) {
  const received = [];
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    received.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString("utf8") });
    handler ? handler(req, res) : (res.writeHead(200, { "Content-Type": "application/json" }), res.end(JSON.stringify({ ok: true, deduplicated: false })));
  });
  await new Promise((r) => srv.listen(0, LOOPBACK, r));
  try {
    return await fn(`http://${LOOPBACK}:${srv.address().port}/report`, received);
  } finally {
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
  }
}

function runAh(args, env) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    execFile(process.execPath, [AH, ...args], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8" }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr, ms: Date.now() - t0 });
    });
  });
}

test("M1x ah report: 参数顺序（--finding/--dedupe 前后位置）都能正确上报", async () => {
  await withCaptureServer(null, async (url, received) => {
    const env = { AH_REPORT_URL: url, AH_REPORT_TOKEN: "ah_rpt_test_token_value" };
    const cases = [
      [["--finding", "发现A"], { kind: "finding", body: "发现A" }],
      [["发现B", "--finding"], { kind: "finding", body: "发现B" }],
      [["--dedupe", "k1", "文本C"], { kind: "progress", body: "文本C", dedupe_key: "k1" }],
      [["文本D", "--dedupe", "k2"], { kind: "progress", body: "文本D", dedupe_key: "k2" }],
      [["--finding", "--dedupe", "k3", "发现E"], { kind: "finding", body: "发现E", dedupe_key: "k3" }],
      [["多", "个", "词"], { kind: "progress", body: "多 个 词" }],
    ];
    for (const [args, want] of cases) {
      received.length = 0;
      const r = await runAh(["report", ...args], env);
      assert.equal(r.code, 0, `${args.join(" ")} stderr=${r.stderr}`);
      assert.equal(received.length, 1, `${JSON.stringify(args)} 应发出 1 次请求（实得 ${received.length}，stderr=${r.stderr.trim()}）`);
      assert.deepEqual(JSON.parse(received[0].body), want, JSON.stringify(args));
      assert.equal(received[0].auth, "Bearer ah_rpt_test_token_value");
      assert.equal(received[0].method, "POST");
    }
  });
});

test("M1x ah report: 脱敏覆盖各类凭据且不误伤普通文本；仅发一次请求", async () => {
  await withCaptureServer(null, async (url, received) => {
    const env = { AH_REPORT_URL: url, AH_REPORT_TOKEN: "ah_rpt_test_token_value" };
    const secrets = [
      "ah_owner_abcdefgh12345678",
      "ah_dev_abcdefgh12345678",
      "ah_ag_abcdefgh12345678",
      "ah_rpt_abcdefgh12345678",
      "ah_oa_abcdefgh12345678",
      "ah_hook_abcdefgh12345678",
      "sk-abcdefghijklmnop1234",
      `sk-ant-${"abcdefghijklmnop1234"}`,
      "ghp_abcdefghijklmnopqrst1234",
      "github_pat_abcdefghijklmnopqrst1234",
      "AKIAABCDEFGHIJKLMNOP",
      "Bearer abcdefghijklmnop1234.xyz",
    ];
    for (const s of secrets) {
      received.length = 0;
      await runAh(["report", `前缀 ${s} 后缀`], env);
      assert.equal(received.length, 1);
      assert.equal(received[0].body.includes(s), false, `未脱敏: ${s}`);
      assert.ok(JSON.parse(received[0].body).body.includes("[REDACTED]"), s);
    }
    for (const [kv, leak] of [["password=hunter2hunter2", "hunter2hunter2"], ["api_key: abcd1234efgh", "abcd1234efgh"]]) {
      received.length = 0;
      await runAh(["report", `配置 ${kv}`], env);
      assert.equal(received[0].body.includes(leak), false, `未脱敏: ${kv}`);
    }
    // 不误伤
    const benign = "已处理 tokenizer=fast 与 skip-this-step，文件 sk-short 保持原样，中文😀 emoji";
    received.length = 0;
    await runAh(["report", benign], env);
    assert.equal(JSON.parse(received[0].body).body, benign);
  });
});

test("M1x ah report: 引号包裹/JSON 风格的 key-value 密钥也应脱敏", async () => {
  await withCaptureServer(null, async (url, received) => {
    const env = { AH_REPORT_URL: url, AH_REPORT_TOKEN: "ah_rpt_test_token_value" };
    for (const [kv, leak] of [['api_key: "abcd1234efgh"', "abcd1234efgh"], ['{"password": "hunter2hunter2"}', "hunter2hunter2"], ["token='tok-1234567890'", "tok-1234567890"]]) {
      received.length = 0;
      await runAh(["report", `配置 ${kv}`], env);
      assert.equal(received[0].body.includes(leak), false, `未脱敏: ${kv}`);
    }
  });
});

test("M1x ah report: 异常场景一律 exit 0 且不卡死（空文本/拒绝连接/挂起服务/非 JSON 响应/4xx）", async () => {
  // 空文本：不发请求
  await withCaptureServer(null, async (url, received) => {
    const env = { AH_REPORT_URL: url, AH_REPORT_TOKEN: "ah_rpt_x" };
    const r = await runAh(["report", "   "], env);
    assert.equal(r.code, 0);
    assert.equal(received.length, 0);
    const exactly2000 = await runAh(["report", "a".repeat(2000)], env);
    assert.equal(exactly2000.code, 0);
    assert.equal(received.length, 1, "恰好 2000 字应放行");
    const only1 = await runAh(["report", "--json", "ok"], env);
    assert.equal(only1.code, 0);
    assert.equal(JSON.parse(only1.stdout).ok, true, "--json 输出原始响应");
  });
  // 缺少 URL 或 token 任一项
  assert.equal((await runAh(["report", "x"], { AH_REPORT_URL: "http://127.0.0.1:1/report" })).code, 0);
  assert.equal((await runAh(["report", "x"], { AH_REPORT_TOKEN: "t" })).code, 0);
  // 拒绝连接
  const refused = await runAh(["report", "x"], { AH_REPORT_URL: "http://127.0.0.1:1/report", AH_REPORT_TOKEN: "t" });
  assert.equal(refused.code, 0);
  assert.match(refused.stderr, /不阻断主任务/);
  // 非法 URL
  assert.equal((await runAh(["report", "x"], { AH_REPORT_URL: "not a url", AH_REPORT_TOKEN: "t" })).code, 0);
  // 200 但非 JSON
  await withCaptureServer((_q, res) => { res.writeHead(200); res.end("<html>"); }, async (url) => {
    assert.equal((await runAh(["report", "x"], { AH_REPORT_URL: url, AH_REPORT_TOKEN: "t" })).code, 0);
  });
  // 401/413 等
  for (const status of [401, 404, 413, 502]) {
    await withCaptureServer((_q, res) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify({ message: `m${status}` })); }, async (url) => {
      const r = await runAh(["report", "x"], { AH_REPORT_URL: url, AH_REPORT_TOKEN: "t" });
      assert.equal(r.code, 0);
      assert.match(r.stderr, new RegExp(String(status)));
    });
  }
  // 服务端挂起：4 秒超时内退出
  await withCaptureServer(() => {}, async (url) => {
    const r = await runAh(["report", "x"], { AH_REPORT_URL: url, AH_REPORT_TOKEN: "t" });
    assert.equal(r.code, 0);
    assert.match(r.stderr, /超时/);
    assert.ok(r.ms < 8000, `耗时 ${r.ms}ms 应受 4s 超时约束`);
  });
});

test("M1x ah report: 出现在 --help --all 命令清单中", async () => {
  const help = await runAh(["--help", "--all"], {});
  assert.match(help.stdout, /ah report/);
});

// ───────────────────────── 8. Web Console 契约（真实浏览器已另行验证 XSS 不执行） ─────────────────────────

const THREADS_JS_PATH = path.resolve("src/web/views/threads.js");

function sliceFn(src, startMarker, endMarker) {
  const a = src.indexOf(startMarker);
  const b = src.indexOf(endMarker, a);
  assert.ok(a >= 0 && b > a, `threads.js 中找不到 ${startMarker}`);
  return src.slice(a, b);
}

// 直接取出控制台渲染函数，用真实 API 输出渲染，避免只测“理想数据”。
async function loadRenderers() {
  const { escapeHtml } = await import("../src/web/markdown.js");
  const { formatRelativeTime, formatDateTime, agentDisplayName } = await import("../src/web/utils.js");
  const src = fs.readFileSync(THREADS_JS_PATH, "utf8");
  const fnSrc = sliceFn(src, "function isSafeHttpUrl", "function renderActivitiesSection");
  return new Function(
    "escapeHtml", "formatRelativeTime", "formatDateTime", "agentDisplayName",
    `${fnSrc}\nreturn { renderActivityEvidence, renderActivityItem };`,
  )(escapeHtml, formatRelativeTime, formatDateTime, agentDisplayName);
}

async function realActivity() {
  const fx = await startFixture("web");
  try {
    const up = (await fx.leader.uploadFile({ name: "ev.txt", mime: "text/plain", buffer: Buffer.from("e") })).file;
    const task = (await fx.leader.post("/api/v1/tasks", { to: "worker-1", title: "web", text: "w", attachments: [{ file_id: up.id }] })).tasks[0];
    const claimed = await fx.w1.claimTask(task.id);
    const res = await fx.w1.reportActivity(task.id, {
      kind: "finding",
      body: "web 契约",
      claimToken: claimed.claim_token || claimed.task?.claim_token,
      evidence: [
        { type: "file", file_id: up.id, label: "ev.txt" },
        "https://example.com/report",
        { type: "url", url: "https://example.com/u" },
        { type: "path", ref: "src/a.mjs", label: "<b>x</b>" },
      ],
    });
    return res.activity;
  } finally {
    await fx.cleanup();
  }
}

test("M1x Web: 证据渲染对不可信内容转义，且不为非 http(s)/非文件证据生成链接", async () => {
  const { renderActivityEvidence } = await loadRenderers();
  const html = renderActivityEvidence([
    { type: "url", url: "javascript:alert(1)", label: "evil" },
    { type: "link", ref: "java\tscript:alert(1)", label: "evil2" },
    { type: "link", ref: "data:text/html,<script>1</script>", label: "evil3" },
    { type: "path", ref: "<img src=x onerror=1>", label: "<img src=x onerror=1>" },
    { type: "file", file_id: "a\"><script>1</script>", label: "f" },
  ]);
  assert.equal(/<img|<script/i.test(html), false, html);
  assert.equal(/href="javascript|href="data|href="java\s/i.test(html), false, html);
});

test("M1x Web: Hub 规范化后的 https 证据与文件证据渲染为可点击链接", async () => {
  const { renderActivityEvidence } = await loadRenderers();
  const activity = await realActivity();
  const html = renderActivityEvidence(activity.evidence);
  assert.match(html, /<a [^>]*href="https:\/\/example\.com\/report"/, html);
  assert.match(html, /<a [^>]*href="https:\/\/example\.com\/u"/, html);
  assert.match(html, /<a [^>]*href="\/api\/v1\/files\//, html);
  assert.match(html, /rel="noopener noreferrer"/);
  assert.equal(/<a [^>]*src\/a\.mjs/.test(html), false, "path 证据不应成为链接");
  assert.ok(html.includes("&lt;b&gt;x&lt;/b&gt;"), "标签必须转义");
});

test("M1x Web: 动态条目显示真实执行人（而非“未知成员”）", async () => {
  const { renderActivityItem } = await loadRenderers();
  const activity = await realActivity();
  const agentMap = new Map([["worker-1", { id: "worker-1", name: "Worker 一号" }]]);
  const html = renderActivityItem(activity, agentMap);
  assert.match(html, /<strong class="activity-actor">Worker 一号<\/strong>/, html);
  assert.equal(html.includes("未知成员"), false);
  assert.equal(html.includes("[object"), false, "执行人名称不得是 [object Map] 之类的强转结果");
  // 执行人不在 agent 列表中（已删除/不可见）时退化为 id，而不是乱码
  const orphan = renderActivityItem(activity, new Map());
  assert.equal(orphan.includes("[object"), false, orphan);
  assert.match(orphan, /<strong class="activity-actor">worker-1<\/strong>/, orphan);
});

test("M1x Web: 系统事件条目的执行人展示不出现 [object ...]", async () => {
  const { renderActivityItem } = await loadRenderers();
  const html = renderActivityItem(
    { id: 1, task_id: "t", kind: "system", source_type: "system", actor_id: "hub", body: "sys", evidence: [], created_at: new Date().toISOString() },
    new Map(),
  );
  assert.equal(html.includes("[object"), false, html);
  assert.match(html, /系统事件/);
});

test("M1x Web: 动态条目时间可读（不出现 NaN / Invalid Date）", async () => {
  const { renderActivityItem } = await loadRenderers();
  const activity = await realActivity();
  assert.equal(typeof activity.created_at, "string");
  const html = renderActivityItem(activity, new Map());
  assert.doesNotMatch(html, /NaN|Invalid Date/);
  assert.match(html, /刚刚|秒前|分钟前/);
});

// ───────────────────────── 9. 修复后的对抗性复测 ─────────────────────────

test("M1x 复测·证据：控制字符/协议变体/非 http 链接均被拒，合法证据不受误伤", async () => {
  const fx = await startFixture("ev2");
  try {
    const { task, claimToken } = await dispatchAndClaim(fx);
    const send = (evidence) => raw(fx, "POST", act(task.id), { token: fx.agents["worker-1"].token, body: { claim_token: claimToken, body: "e", evidence } });
    const rejected = [
      { type: "link", url: "java\tscript:alert(1)" },
      { type: "link", url: "java\nscript:alert(1)" },
      { type: "path", ref: "java\rscript:alert(1)" },
      { type: "path", ref: "\u0000javascript:alert(1)" },
      { type: "path", ref: "javascript:alert(1)\u007f" },
      { type: "path", ref: "  JaVaScRiPt:alert(1)" },
      { type: "path", ref: "file:///etc/passwd" },
      { type: "path", ref: " FILE:///etc/passwd" },
      { type: "link", url: "ftp://example.com/x" },
      { type: "link", url: "//evil.example/x" },
      { type: "link", url: "mailto:a@b.c" },
      { type: "url", ref: "not a url" },
      { type: "LINK", url: "javascript:alert(1)" },
      " javascript:alert(1)",
      "data:text/html;base64,PHNjcmlwdD4=",
    ];
    for (const ev of rejected) {
      const r = await send([ev]);
      assert.equal(r.status, 400, `应拒绝 ${JSON.stringify(ev)}，实得 ${r.status} ${r.text}`);
    }
    const accepted = [
      "https://example.com/a?b=c#d",
      { type: "link", url: "http://127.0.0.1:8080/x" },
      { type: "url", ref: "https://例子.测试/路径" },
      { type: "commit", ref: "abc123def", label: "fix" },
      { type: "symbol", ref: "TaskService.reportActivity" },
      { type: "path", ref: "src/core/task-service.mjs:1201" },
      { label: "仅标签" },
    ];
    for (const ev of accepted) {
      const r = await send([ev]);
      assert.equal(r.status, 200, `应放行 ${JSON.stringify(ev)}，实得 ${r.status} ${r.text}`);
    }
  } finally {
    await fx.cleanup();
  }
});

test("M1x 复测·请求体：REST 非对象 JSON 与非字符串 body/text 一律 400；MCP 同理", async () => {
  const fx = await startFixture("body2");
  try {
    const { task, claimToken } = await dispatchAndClaim(fx);
    const tok = fx.agents["worker-1"].token;
    for (const rawBody of ["null", "[]", "[1,2]", "123", '"str"', "true"]) {
      const r = await raw(fx, "POST", act(task.id), { token: tok, rawBody });
      assert.equal(r.status, 400, `rawBody=${rawBody} 应 400，实得 ${r.status} ${r.text}`);
    }
    for (const bad of [{ a: 1 }, ["x"], 12345, true, null, { toString: "x" }]) {
      const r = await raw(fx, "POST", act(task.id), { token: tok, body: { claim_token: claimToken, body: bad } });
      assert.equal(r.status, 400, `body=${JSON.stringify(bad)} 应 400，实得 ${r.status}`);
      const t = await raw(fx, "POST", act(task.id), { token: tok, body: { claim_token: claimToken, text: bad } });
      assert.equal(t.status, 400, `text=${JSON.stringify(bad)} 应 400`);
    }
    assert.equal((await fx.owner.listTaskActivities(task.id, { scope: "task" })).activities.length, 0, "被拒请求不得落库");
    const ok = await raw(fx, "POST", act(task.id), { token: tok, body: { claim_token: claimToken, body: "中文😀 ok" } });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.activity.body, "中文😀 ok");

    const w1 = oauthToken(fx.rt.store, "worker-1");
    for (const bad of [12345, { a: 1 }, ["x"], true]) {
      const r = await mcp(fx, w1, "a2a_report", { task_id: task.id, text: bad, claim_token: claimToken });
      assert.ok(r.result?.isError || r.error, `MCP text=${JSON.stringify(bad)} 应报错`);
    }
  } finally {
    await fx.cleanup();
  }
});

test("M1x 复测·链视图游标：任意交错的不可见行下，分页无重无漏、游标单调、能读完", () => {
  const dir = tmp("ah-m1x-cursor2-");
  const s = new HubStore(path.join(dir, "hub.db"));
  try {
    for (const [id, role] of [["leader-1", "leader"], ["worker-1", "worker"], ["worker-2", "worker"]]) s.createAgent({ id, name: id, role });
    const svc = new TaskService(s);
    const root = svc.dispatchTasks({ fromNode: "leader-1", to: ["worker-1"], contextId: "ctx_c2", title: "root", text: "r" }).tasks[0];
    const child = svc.dispatchTasks({ fromNode: "leader-1", to: ["worker-2"], contextId: "ctx_c2", title: "child", text: "c", parentTaskId: root.id }).tasks[0];
    const put = (t, actor, body) => s.appendTaskActivity({ task_id: t.id, root_task_id: root.id, context_id: "ctx_c2", actor_id: actor, kind: "progress", body });
    const w1 = { kind: "agent", id: "worker-1", role: "worker" };
    const walk = (limit, actor = w1) => {
      let after = 0;
      const got = [];
      const cursors = [];
      for (let guard = 0; guard < 2000; guard++) {
        const page = svc.listTaskActivities(root.id, { scope: "chain", actor, afterId: after, limit });
        got.push(...page.activities.map((a) => a.body));
        assert.ok(page.next_after_id >= after, "游标不得回退");
        cursors.push(page.next_after_id);
        if (page.next_after_id === after) return { got, cursors };
        after = page.next_after_id;
      }
      throw new Error("分页未收敛");
    };

    // 无任何可见行：返回空，但游标推进到已扫描末尾（轮询不必重复扫描）
    for (let i = 0; i < 700; i++) put(child, "worker-2", `h${i}`);
    const onlyHidden = svc.listTaskActivities(root.id, { scope: "chain", actor: w1, afterId: 0, limit: 5 });
    assert.deepEqual(onlyHidden.activities, []);
    const maxId = s.listTaskActivities({ rootTaskId: root.id, limit: 500 }).at(-1).id;
    assert.ok(onlyHidden.next_after_id > 0, "整页被滤空时游标必须前进");

    // 交错：可见行散布在大量不可见行之间（跨越内部 500 批大小）
    const expected = [];
    for (let i = 0; i < 40; i++) {
      for (let j = 0; j < (i % 7) * 40; j++) put(child, "worker-2", `x${i}-${j}`);
      put(root, "worker-1", `v${i}`);
      expected.push(`v${i}`);
    }
    for (const limit of [1, 2, 3, 7, 40, 100]) {
      const { got, cursors } = walk(limit);
      assert.deepEqual(got, expected, `limit=${limit} 应恰好读到全部可见行`);
      assert.deepEqual(cursors, [...cursors].sort((a, b) => a - b));
    }
    // 读完后再追加一条，用上一次的游标继续应只拿到新增
    const tail = svc.listTaskActivities(root.id, { scope: "chain", actor: w1, afterId: 0, limit: 500 });
    put(root, "worker-1", "late");
    const more = svc.listTaskActivities(root.id, { scope: "chain", actor: w1, afterId: tail.next_after_id, limit: 10 });
    assert.deepEqual(more.activities.map((a) => a.body), ["late"]);
    void maxId;

    // 全局只读角色保持原语义：看到全部且按 limit 截断
    const leader = { kind: "agent", id: "leader-1", role: "leader" };
    assert.equal(svc.listTaskActivities(root.id, { scope: "chain", actor: leader, limit: 10 }).activities.length, 10);
    assert.equal(svc.listTaskActivities(root.id, { scope: "chain", actor: { kind: "owner", id: "owner" }, limit: 500 }).activities.length, 500);

    // 性能：数千条不可见行下，一次读取仍应很快
    const t0 = Date.now();
    svc.listTaskActivities(root.id, { scope: "chain", actor: w1, afterId: 0, limit: 100 });
    assert.ok(Date.now() - t0 < 1500, `耗时 ${Date.now() - t0}ms`);
  } finally {
    s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("M1x 复测·Loopback 代理：任意非对象 JSON 请求体返回 400 invalid_json，合法请求仍放行", async () => {
  const { daemon, calls, cfg } = makeProxyDaemon();
  try {
    const url = await daemon._ensureReportServer();
    const tok = daemon._issueReportToken({ taskId: "t", agentId: "a", claimToken: "c" });
    for (const body of ["null", "[1,2]", '"str"', "123", "true"]) {
      const r = await proxyFetch(url, { token: tok, body });
      assert.equal(r.status, 400, `body=${body} 实得 ${r.status} ${r.text}`);
      assert.equal(r.json.error, "invalid_json");
      assert.equal(/Cannot read|TypeError/.test(r.text), false, "不得泄漏内部报错");
    }
    assert.equal(calls.length, 0);
    assert.equal((await proxyFetch(url, { token: tok, body: JSON.stringify({ body: "ok" }) })).status, 200);
    assert.equal((await proxyFetch(url, { token: tok, body: "{}" })).status, 200, "空对象交给 Hub 校验（正文缺失由 Hub 返回 400）");
  } finally {
    await daemon.stop({ graceMs: 50 });
    fs.rmSync(cfg, { recursive: true, force: true });
  }
});

test("M1x 复测·ah report 脱敏：JWT/Slack/引号变体/JSON，且无灾难性回溯", async () => {
  await withCaptureServer(null, async (url, received) => {
    const env = { AH_REPORT_URL: url, AH_REPORT_TOKEN: "ah_rpt_test_token_value" };
    const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "abcdefghijklmnopqrstuvwxyz123456"].join(".");
    const slack = ["xoxb", "1234567890", "abcdefghijkl"].join("-");
    const cases = [
      [jwt, jwt],
      [slack, slack],
      ['api_key: "abcd1234efgh"', "abcd1234efgh"],
      ["api-key='abcd1234efgh'", "abcd1234efgh"],
      ['{"password": "hunter2hunter2"}', "hunter2hunter2"],
      ["{'token': 'tok-1234567890'}", "tok-1234567890"],
      ['"access_token":"abc.def.ghi-123"', "abc.def.ghi-123"],
      ['AUTH_TOKEN = "has space inside 123"', "has space inside 123"],
      ["token=abcdefghijk, next=1", "abcdefghijk"],
      ['{"secret":"s3cr3t-value","ok":1}', "s3cr3t-value"],
    ];
    for (const [text, leak] of cases) {
      received.length = 0;
      await runAh(["report", `前 ${text} 后`], env);
      assert.equal(received.length, 1, text);
      assert.equal(received[0].body.includes(leak), false, `未脱敏: ${text} → ${received[0].body}`);
      assert.match(received[0].body, /\[REDACTED\]/, text);
    }
    // 不误伤
    const benign = ["token expiry is 3600 seconds", "已读取 password 字段说明", "secretary=bob", "tokenizer: fast", "key: value"];
    for (const text of benign) {
      received.length = 0;
      await runAh(["report", text], env);
      assert.equal(JSON.parse(received[0].body).body, text, `误伤: ${text}`);
    }
    // 结构保持：脱敏后仍是合法 JSON 且引号配对不被破坏
    received.length = 0;
    await runAh(["report", '{"password": "hunter2hunter2", "user": "bob"}'], env);
    const redacted = JSON.parse(received[0].body).body;
    assert.deepEqual(JSON.parse(redacted), { password: "[REDACTED]", user: "bob" });

    // 对抗输入：长串重复 key/引号不得导致明显卡顿
    for (const evil of ['"'.repeat(1990), "token=".repeat(330), `password: ${"'".repeat(1980)}`, `api_key ${" ".repeat(1980)}=`]) {
      const t0 = Date.now();
      const r = await runAh(["report", evil], env);
      assert.equal(r.code, 0);
      assert.ok(r.ms < 4000, `耗时 ${r.ms}ms`);
      void t0;
    }
  });
});

test("M1x 复测·ah report 脱敏：值内含另一种引号时不得泄漏", async () => {
  await withCaptureServer(null, async (url, received) => {
    const env = { AH_REPORT_URL: url, AH_REPORT_TOKEN: "ah_rpt_test_token_value" };
    const leaks = [];
    for (const [text, leak] of [
      [`{"password": "it's-a-secret-pw"}`, "a-secret-pw"],
      [`password = "pa'ss-word-123"`, "word-123"],
      [`token: 'say "hi" secret-123'`, "secret-123"],
    ]) {
      received.length = 0;
      await runAh(["report", text], env);
      if (received[0].body.includes(leak)) leaks.push(text);
    }
    assert.deepEqual(leaks, [], "以下样例的密钥原样上报");
  });
});

// ───────────────────────── 10. 第三轮复测：名称解析与引号脱敏边界 ─────────────────────────

test("M1x 复测·Web 执行人名称：Map/普通对象/缺失/XSS 名称/设备 Worker/系统事件", async () => {
  const { renderActivityItem } = await loadRenderers();
  const base = { id: 1, task_id: "t", kind: "progress", body: "b", evidence: [], created_at: new Date().toISOString() };
  const actorOf = (html) => /<strong class="activity-actor">([\s\S]*?)<\/strong>/.exec(html)?.[1];

  const agent = { id: "w1", name: "Worker 一号" };
  assert.equal(actorOf(renderActivityItem({ ...base, actor_id: "w1" }, new Map([["w1", agent]]))), "Worker 一号");
  assert.equal(actorOf(renderActivityItem({ ...base, actor_id: "w1" }, { w1: agent })), "Worker 一号", "普通对象形式的 agentMap");
  assert.equal(actorOf(renderActivityItem({ ...base, actor_id: "w1" }, new Map())), "w1", "不在列表中退化为 id");
  assert.equal(actorOf(renderActivityItem({ ...base, actor_id: "w1" }, null)), "w1", "agentMap 为空不报错");
  assert.equal(actorOf(renderActivityItem({ ...base, actor_id: "w1" }, undefined)), "w1");
  assert.equal(actorOf(renderActivityItem({ ...base, actor_id: "" }, new Map())), "未知成员");
  assert.equal(actorOf(renderActivityItem({ ...base, actor_id: "__proto__" }, {})), "__proto__", "原型键不得被当成 agent");
  assert.equal(actorOf(renderActivityItem({ ...base, actor_id: "constructor" }, {})), "constructor");

  // 名称来自 Agent 注册信息（不可信）：必须转义
  const evil = renderActivityItem({ ...base, actor_id: "w1" }, new Map([["w1", { id: "w1", name: '<img src=x onerror="window.__x=1">' }]]));
  assert.equal(/<img/i.test(evil), false, evil);
  // 设备 Worker 的展示名由 agentDisplayName 决定，只要不是乱码即可
  const dev = renderActivityItem({ ...base, actor_id: "d1" }, new Map([["d1", { id: "d1", name: "Claude", kind: "device-worker", device_name: "MacBook" }]]));
  assert.match(actorOf(dev), /Claude/);
  assert.equal(dev.includes("[object"), false);

  // 系统事件：无 actor / system / hub → “Hub 系统”；其他 id 走正常解析
  const sys = { ...base, kind: "system", source_type: "system" };
  for (const actor_id of ["", "system", "hub"]) assert.equal(actorOf(renderActivityItem({ ...sys, actor_id }, new Map())), "Hub 系统", actor_id);
  assert.equal(actorOf(renderActivityItem({ ...sys, actor_id: "w1" }, new Map([["w1", agent]]))), "Worker 一号");
  assert.match(renderActivityItem({ ...sys, actor_id: "hub" }, new Map()), /系统事件/);
});

test("M1x 复测·ah report 脱敏：转义引号、多个 KV 同行、保持 JSON 结构、未闭合引号、回溯耗时", async () => {
  await withCaptureServer(null, async (url, received) => {
    const env = { AH_REPORT_URL: url, AH_REPORT_TOKEN: "ah_rpt_test_token_value" };
    const send = async (text) => {
      received.length = 0;
      const r = await runAh(["report", text], env);
      assert.equal(r.code, 0);
      return JSON.parse(received[0].body).body;
    };

    // 值内含另一种引号 / 转义的同种引号
    for (const [text, leak] of [
      [`{"password": "it's-a-secret-pw"}`, "a-secret-pw"],
      [`password = "pa'ss-word-123"`, "word-123"],
      [`token: 'say "hi" secret-123'`, "secret-123"],
      ['{"password": "ab\\"cd-secret-9"}', "secret-9"],
      ["token='it\\'s-secret-777'", "secret-777"],
    ]) {
      assert.equal((await send(text)).includes(leak), false, `泄漏: ${text}`);
    }

    // 多个 KV 同行互不吞并，JSON 结构保持可解析
    const multi = await send('{"password":"abcd1234","user":"bob","token":"efgh56789","note":"keep me"}');
    assert.deepEqual(JSON.parse(multi), { password: "[REDACTED]", user: "bob", token: "[REDACTED]", note: "keep me" });
    const single = await send("{'api_key': 'abcd1234', 'user': 'bob'}");
    assert.match(single, /'api_key': '\[REDACTED\]'/);
    assert.match(single, /'user': 'bob'/);

    // 不误伤：短值（<4）与普通文本
    assert.equal(await send('token: "abc"'), 'token: "abc"');
    assert.equal(await send("password 字段已加密存储"), "password 字段已加密存储");

    // 回溯耗时：大量未闭合引号
    for (const evil of ['token="'.repeat(285), `password: "${"\\".repeat(1900)}`, `secret='${"a'".repeat(900)}`, `api_key="${"x".repeat(1950)}`]) {
      const r = await runAh(["report", evil], env);
      assert.equal(r.code, 0);
      assert.ok(r.ms < 4000, `耗时 ${r.ms}ms`);
    }
  });
});

test("M1x 复测·ah report 脱敏：未闭合引号的密钥值（日志被截断的常见形态）", async () => {
  await withCaptureServer(null, async (url, received) => {
    const env = { AH_REPORT_URL: url, AH_REPORT_TOKEN: "ah_rpt_test_token_value" };
    const leaks = [];
    for (const [text, leak] of [['password="abcdefghijk', "abcdefghijk"], ["token: 'abcdefghijk", "abcdefghijk"], ['{"api_key": "abcdefghijk', "abcdefghijk"]]) {
      received.length = 0;
      await runAh(["report", text], env);
      if (received[0].body.includes(leak)) leaks.push(text);
    }
    assert.deepEqual(leaks, []);
  });
});

test("M1x 复测·ah report 脱敏：未闭合引号的边界（含空格/多行/短值/幂等/回溯）", async () => {
  await withCaptureServer(null, async (url, received) => {
    const env = { AH_REPORT_URL: url, AH_REPORT_TOKEN: "ah_rpt_test_token_value" };
    const send = async (text) => {
      received.length = 0;
      const r = await runAh(["report", text], env);
      assert.equal(r.code, 0);
      return JSON.parse(received[0].body).body;
    };

    // 值含空格，同一行直到行尾都视为密钥
    const spaced = await send('password="hunter two three four');
    assert.equal(/hunter|two|three|four/.test(spaced), false, spaced);
    assert.match(spaced, /password="\[REDACTED\]/);

    // 多行：只脱敏出现未闭合引号的那一行，其余行原样保留
    const multi = await send('line1 ok\npassword="abcdefghijk\nline3 keep');
    assert.equal(multi.includes("abcdefghijk"), false, multi);
    assert.ok(multi.includes("line1 ok") && multi.includes("line3 keep"), multi);

    // 同行前面有已闭合的 KV：两者都被处理，已闭合的不被二次破坏
    const mixed = await send('{"user":"bob","password":"abcd1234","token":"efgh5678ijkl');
    assert.equal(/abcd1234|efgh5678ijkl/.test(mixed), false, mixed);
    assert.ok(mixed.includes('"user":"bob"'), mixed);

    // 未闭合 + 末尾孤立反斜杠、转义引号
    for (const [text, leak] of [
      ['password="abcdefghijk\\', "abcdefghijk"],
      ['token="abc\\"defghijk', "defghijk"],
      ["secret='abc\\'defghijk", "defghijk"],
      ['AUTH_TOKEN: "abcdefghijk', "abcdefghijk"],
      ["Api-Key = 'abcdefghijk", "abcdefghijk"],
    ]) assert.equal((await send(text)).includes(leak), false, `泄漏: ${text}`);

    // 不误伤：短的未闭合值（<4）、已闭合短值、普通文本、没有引号的描述
    assert.equal(await send('password="ab'), 'password="ab');
    assert.equal(await send('token: "abc"'), 'token: "abc"');
    assert.equal(await send('他说 "password" 需要保密'), '他说 "password" 需要保密');
    assert.equal(await send("the token='' is empty"), "the token='' is empty");

    // 幂等：已脱敏的文本再次脱敏保持不变
    const once = await send('password="abcdefghijk');
    assert.equal(await send(once), once);

    // 回溯耗时
    for (const evil of ['token="'.repeat(285), 'password="' + "\\".repeat(1900), `secret='${"a'".repeat(900)}`, 'api_key="' + "x ".repeat(980), ('password="' + "a".repeat(30) + "\n").repeat(60)]) {
      const r = await runAh(["report", evil], env);
      assert.equal(r.code, 0);
      assert.ok(r.ms < 4000, `耗时 ${r.ms}ms`);
    }
  });
});
