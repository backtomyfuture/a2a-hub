import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { saveWorkersJson } from "../src/core/config.mjs";
import { createInProcessDeviceClient, startHubRuntime } from "../src/core/hub-runtime.mjs";
import { getMcpToolsForRole, MCP_TOOL_REGISTRY } from "../src/core/mcp/tools.mjs";
import {
  parseT3ThreadShowOutput,
  redactSensitiveText,
  sanitizePulseSummary,
} from "../src/core/receipt.mjs";
import { stripUntrustedCoordinatorParams } from "../src/core/coordinator-service.mjs";
import { CURRENT_SCHEMA_VERSION } from "../src/store/schema.mjs";
import { hashToken } from "../src/store/db.mjs";
import { DEFAULT_AGENT_TEMPLATES, buildAgentOnboardingPrompt, resolveTemplateConnectMode } from "../src/templates/index.mjs";
import { renderTaskT3Pulse } from "../src/web/views/threads.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OWNER_TOKEN = "kimi_red_team_owner";
const execFileAsync = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let seq = 0;

function unique(prefix) {
  seq += 1;
  return `${prefix}_${Date.now().toString(36)}_${seq}`;
}

async function waitFor(fn, { timeoutMs = 5000, intervalMs = 15, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs);
  }
  throw lastError || new Error(`Timed out waiting for ${label}`);
}

async function bootHub(env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-kimi-red-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: OWNER_TOKEN, AH_FINDING_COALESCE_MS: "25", ...env },
    withDeviceDaemon: false,
  });
  return {
    dir,
    rt,
    owner: new GatewayClient(rt.url, { token: OWNER_TOKEN }),
    async done() {
      await rt.stop().catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function client(rt, agent) {
  return new GatewayClient(rt.url, { token: agent.token });
}

function seedLeadersAndWorkers(rt) {
  const mk = (id, role, extra = {}) => rt.store.createAgent({ id, name: id, role, ...extra });
  const leaderA = mk("leader-a", "leader");
  const leaderB = mk("leader-b", "leader");
  const workerA = mk("worker-a", "worker", { metadata: { steer_mode: "none" } });
  const workerB = mk("worker-b", "worker", { metadata: { steer_mode: "none" } });
  return {
    leaderA,
    leaderB,
    workerA,
    workerB,
    leaderAC: client(rt, leaderA),
    leaderBC: client(rt, leaderB),
    workerAC: client(rt, workerA),
    workerBC: client(rt, workerB),
  };
}

async function rawRequest(rt, method, route, { token = null, body, headers = {} } = {}) {
  const res = await fetch(`${rt.url}${route}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  return { status: res.status, body: json, text };
}

function issueOAuthToken(store, actorId) {
  const oauthClient = store.createOAuthClient({
    clientName: `kimi-${actorId}`,
    redirectUris: ["http://127.0.0.1:41999/callback"],
  });
  const now = Date.now();
  const accessToken = `ah_oa_${crypto.randomBytes(24).toString("base64url")}`;
  const refreshToken = `ah_or_${crypto.randomBytes(24).toString("base64url")}`;
  store.createOAuthGrant({
    clientId: oauthClient.client_id,
    clientName: `kimi-${actorId}`,
    actorId,
    accessTokenHash: hashToken(accessToken),
    accessTokenExpiresAt: now + 3600_000,
    refreshTokenHash: hashToken(refreshToken),
    refreshTokenExpiresAt: now + 30 * 86400_000,
    now,
  });
  return accessToken;
}

async function mcpCall(mcpClient, name, args, id = 1) {
  return await mcpClient.post("/api/v1/mcp", {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
}

function mcpFailed(res) {
  return Boolean(res?.error || res?.result?.isError);
}

function mcpText(res) {
  return JSON.stringify(res?.error || res?.result || res);
}

async function startChain(env, actors, { maxRounds = 4, coordinator = {}, subs = ["a"], subOpts = {} } = {}) {
  const rootRes = await env.owner.dispatchTask({
    to: "leader-a",
    context_id: unique("ctx_kimi"),
    input_text: "Kimi 对抗协作链",
    coordinator: { enabled: true, max_rounds: maxRounds, deadline_sec: 7200, ...coordinator },
  });
  const rootId = rootRes.tasks[0].id;
  const rootClaim = await actors.leaderAC.claimTask(rootId);
  const out = { rootId, ctxId: rootRes.tasks[0].context_id, rootToken: rootClaim.task.claim_token, subs: {} };
  for (const key of subs) {
    const target = key === "a" ? "worker-a" : "worker-b";
    const workerClient = key === "a" ? actors.workerAC : actors.workerBC;
    const created = await actors.leaderAC.dispatchTask({
      to: target,
      parent_task_id: rootId,
      claim_token: out.rootToken,
      input_text: `子任务 ${key}`,
      ...(subOpts[key] || {}),
    });
    out.subs[key] = { id: created.tasks[0].id, client: workerClient };
  }
  await actors.leaderAC.complete(rootId, { summary: "R1", text: "dispatched", claim_token: out.rootToken });
  for (const key of subs) {
    const sub = out.subs[key];
    sub.token = (await sub.client.claimTask(sub.id)).task.claim_token;
  }
  return out;
}

function coordTurns(rt, rootId) {
  return rt.store.db.prepare(`
    SELECT id, state, source, params_json, changed_seq
    FROM tasks
    WHERE source IN ('coordinator', 'coordinator_wakeup')
      AND (id = ? OR json_extract(params_json, '$.coordinator.root_task_id') = ?)
    ORDER BY created_at ASC, rowid ASC
  `).all(rootId, rootId);
}

function rootCoord(rt, rootId) {
  return rt.store.getTask(rootId).params.coordinator;
}

function trackUnhandled() {
  const errors = [];
  const onRejection = (err) => errors.push(err);
  const onException = (err) => errors.push(err);
  process.on("unhandledRejection", onRejection);
  process.on("uncaughtException", onException);
  return {
    errors,
    stop() {
      process.off("unhandledRejection", onRejection);
      process.off("uncaughtException", onException);
    },
  };
}

// 维度 1：真实验证 ask→reply 重领后 MCP 是否强制最新 claim_token。
test("KIMI-ACL-1 MCP 旧实例在 ask→reply 重领后省略 token 不得上报 finding 或 ack 新实例指示", async () => {
  const env = await bootHub();
  const unhandled = trackUnhandled();
  try {
    const A = seedLeadersAndWorkers(env.rt);
    const task = (await env.owner.dispatchTask({ to: "worker-a", input_text: "令牌轮换攻击" })).tasks[0];
    const first = await A.workerAC.claimTask(task.id);
    const tok1 = first.task.claim_token;
    await A.workerAC.ask(task.id, { prompt: "需要补充", claimToken: tok1 });
    await env.owner.post(`/api/v1/tasks/${task.id}/reply`, { body: "继续" });
    const second = await A.workerAC.claimTask(task.id);
    const tok2 = second.task.claim_token;
    assert.notEqual(tok1, tok2);
    assert.equal(env.rt.store.getTask(task.id).retry_count, 0, "该场景专门覆盖 retry_count=0 的追问重领缺口");

    const instruction = await env.owner.sendTaskInstruction(task.id, { text: "只能由新实例确认" });
    const mcp = new GatewayClient(env.rt.url, { token: issueOAuthToken(env.rt.store, "worker-a") });
    const staleFinding = await mcpCall(mcp, "a2a_report", {
      task_id: task.id,
      kind: "finding",
      text: "旧实例越权 finding",
      dedupe_key: "kimi_stale_finding",
      ack_instruction_ids: [instruction.instruction_id],
    });
    const staleProgress = await mcpCall(mcp, "a2a_report", {
      task_id: task.id,
      kind: "progress",
      text: "旧实例再次无令牌上报",
    }, 2);
    const savedInstruction = env.rt.store.getTask(task.id).progress.pending_instructions[0];
    const problems = [];
    if (!mcpFailed(staleFinding) || !mcpText(staleFinding).includes("stale_claim")) {
      problems.push(`旧实例省略 token 的 finding+ack 未被 stale_claim 拦截: ${mcpText(staleFinding).slice(0, 500)}`);
    }
    if (!mcpFailed(staleProgress) || !mcpText(staleProgress).includes("stale_claim")) {
      problems.push(`旧实例省略 token 的 progress 未被 stale_claim 拦截: ${mcpText(staleProgress).slice(0, 500)}`);
    }
    if (savedInstruction.status === "acked") problems.push("旧实例已静默 ack 新实例的 pending_instruction");
    assert.deepEqual(problems, []);
  } finally {
    unhandled.stop();
    await env.done();
    assert.deepEqual(unhandled.errors, []);
  }
});

test("KIMI-ACL-2 REST 与同进程设备通道始终拒绝空/伪造/错误类型/跨任务 token，ack 畸形不 crash", async () => {
  const env = await bootHub();
  try {
    const devReg = await env.owner.post("/api/v1/devices", { id: "dev-acl", name: "dev-acl", max_concurrent: 4 });
    const workerA = env.rt.store.createAgent({ id: "worker-a", name: "A", role: "worker", device_id: "dev-acl" });
    const workerB = env.rt.store.createAgent({ id: "worker-b", name: "B", role: "worker", device_id: "dev-acl" });
    const a = (await env.owner.dispatchTask({ to: "worker-a", input_text: "A" })).tasks[0];
    const b = (await env.owner.dispatchTask({ to: "worker-b", input_text: "B" })).tasks[0];
    const ac = client(env.rt, workerA);
    const bc = client(env.rt, workerB);
    const tokA = (await ac.claimTask(a.id)).task.claim_token;
    const tokB = (await bc.claimTask(b.id)).task.claim_token;
    const devClient = new GatewayClient(env.rt.url, { token: devReg.token });
    const instruction = await env.owner.sendTaskInstruction(a.id, { text: "ack validation" });

    const tokenProblems = [];
    for (const bad of [null, "", "forged", tokB, [tokA], { token: tokA }, 123, true]) {
      const res = await rawRequest(env.rt, "POST", `/api/v1/tasks/${a.id}/activities`, {
        token: workerA.token,
        body: { body: "bad token", claim_token: bad },
      });
      if (res.status !== 409 || res.body.error !== "stale_claim") {
        tokenProblems.push(`REST 接受非法 token ${JSON.stringify(bad)}: status=${res.status}`);
      }
    }
    for (const bad of [null, "", "forged", tokB, [tokA], { token: tokA }, 123]) {
      for (const [label, taskId, token] of [["same-task", a.id, bad], ["cross-task", b.id, tokA]]) {
        try {
          await devClient.reportActivity(taskId, { body: "bad device token", claim_token: token });
          tokenProblems.push(`device ${label} 接受非法 token ${JSON.stringify(bad)}`);
        } catch (err) {
          if (err.status !== 409 || err.code !== "stale_claim") tokenProblems.push(`device ${label} 错误码异常: ${err.code}/${err.status}`);
        }
      }
    }
    for (const ack of ["not-an-array", { 0: instruction.instruction_id }, Array.from({ length: 1000 }, (_, i) => `x${i}`)]) {
      const res = await rawRequest(env.rt, "POST", `/api/v1/tasks/${a.id}/activities`, {
        token: workerA.token,
        body: { body: "ack shape", claim_token: tokA, ack_instruction_ids: ack },
      });
      assert.ok(res.status < 500, `ack 畸形不得 500: ${res.text}`);
      assert.equal(env.rt.store.getTask(a.id).progress.pending_instructions[0].status, "sent");
    }

    const inProcess = createInProcessDeviceClient({
      store: env.rt.store,
      taskService: env.rt.taskService,
      broker: env.rt.broker,
      fileStore: env.rt.fileStore,
      configDir: env.dir,
      deviceId: "dev-acl",
    });
    await assert.rejects(
      () => inProcess.reportActivity(a.id, { body: "in-process missing", claimToken: null }),
      (err) => err.status === 409 && err.code === "stale_claim",
    );
    await assert.rejects(
      () => inProcess.reportActivity(b.id, { body: "in-process cross", claimToken: tokA }),
      (err) => err.status === 409 && err.code === "stale_claim",
    );
    try {
      await inProcess.reportActivity(a.id, { body: "in-process array token", claimToken: [tokA] });
      tokenProblems.push("in-process same-task 接受数组 token");
    } catch (err) {
      if (err.status !== 409 || err.code !== "stale_claim") tokenProblems.push(`in-process 数组 token 错误码异常: ${err.code}/${err.status}`);
    }
    const ok = await inProcess.reportActivity(a.id, {
      body: "valid in-process",
      claimToken: tokA,
      ack_instruction_ids: [instruction.instruction_id],
    });
    assert.equal(ok.pending_instructions.length, 0);
    assert.deepEqual(tokenProblems, []);
  } finally {
    await env.done();
  }
});

test("KIMI-ACL-3 全角色 instructions/steer/activities 与跨 Leader 父链矩阵", async () => {
  const env = await bootHub();
  try {
    const devA = await env.owner.post("/api/v1/devices", { id: "dev-a", name: "dev-a" });
    const devB = await env.owner.post("/api/v1/devices", { id: "dev-b", name: "dev-b" });
    const A = seedLeadersAndWorkers(env.rt);
    env.rt.store.db.prepare("UPDATE agents SET device_id = 'dev-a' WHERE id = 'worker-a'").run();
    env.rt.store.db.prepare("UPDATE agents SET device_id = 'dev-b' WHERE id = 'worker-b'").run();
    const { controller } = env.rt.store.createController({ id: "controller", name: "controller" });
    const controllerToken = issueOAuthToken(env.rt.store, "controller");
    const task = (await A.leaderAC.dispatchTask({ to: "worker-a", input_text: "ACL matrix" })).tasks[0];
    const workerClaim = await A.workerAC.claimTask(task.id);

    for (const allowed of [env.owner, A.leaderAC]) {
      const ins = await allowed.sendTaskInstruction(task.id, { text: "allowed instruction" });
      assert.equal(ins.ok, true);
      const steer = await allowed.post(`/api/v1/tasks/${task.id}/steer`, { text: "allowed nd", non_destructive: true });
      assert.equal(steer.ok, true);
    }
    const denied = [
      ["leaderB", A.leaderBC, 403],
      ["workerA-self", A.workerAC, 403],
      ["workerB", A.workerBC, 403],
      ["controller", new GatewayClient(env.rt.url, { token: controllerToken }), 403],
      ["deviceA", new GatewayClient(env.rt.url, { token: devA.token }), 403],
      ["deviceB", new GatewayClient(env.rt.url, { token: devB.token }), 403],
      ["anonymous", new GatewayClient(env.rt.url), 401],
    ];
    for (const [name, c, expected] of denied) {
      for (const route of ["instructions", "steer"]) {
        const res = await rawRequest(env.rt, "POST", `/api/v1/tasks/${task.id}/${route}`, {
          token: c.token,
          body: { text: `${name} forbidden`, ...(route === "steer" ? { non_destructive: true } : {}) },
        });
        assert.equal(res.status, expected, `${name} ${route}: ${res.text}`);
      }
      const executorCanReport = name === "workerA-self" || name === "deviceA";
      const postActivity = await rawRequest(env.rt, "POST", `/api/v1/tasks/${task.id}/activities`, {
        token: c.token,
        body: {
          body: `${name} activity`,
          ...(executorCanReport ? { claim_token: workerClaim.task.claim_token } : {}),
        },
      });
      assert.equal(postActivity.status, executorCanReport ? 200 : expected, `${name} POST activities: ${postActivity.text}`);
    }
    const outsiderMcp = new GatewayClient(env.rt.url, { token: issueOAuthToken(env.rt.store, "leader-b") });
    const mcpDenied = await mcpCall(outsiderMcp, "a2a_reply_task", { action: "instruct", task_id: task.id, note: "cross leader" });
    assert.equal(mcpFailed(mcpDenied), true, mcpText(mcpDenied));

    const reads = [
      ["owner", OWNER_TOKEN, 200],
      ["leaderB-global-read", A.leaderB.token, 200],
      ["controller-oauth-rest-scope", controllerToken, 403],
      ["workerA", A.workerA.token, 200],
      ["deviceA", devA.token, 200],
      ["workerB", A.workerB.token, 403],
      ["deviceB", devB.token, 403],
      ["anonymous", null, 401],
    ];
    for (const [name, token, expected] of reads) {
      for (const scope of ["task", "chain"]) {
        const res = await rawRequest(env.rt, "GET", `/api/v1/tasks/${task.id}/activities?scope=${scope}`, { token });
        assert.equal(res.status, expected, `${name} GET ${scope}: ${res.text}`);
      }
    }

    const chain = await startChain(env, A, { subs: ["a"] });
    for (const extra of [{}, { triggered_by_activity_id: 1 }]) {
      await assert.rejects(
        () => A.leaderBC.dispatchTask({
          to: "worker-b",
          parent_task_id: chain.rootId,
          input_text: "cross leader parent injection",
          ...extra,
        }),
        (err) => err.status === 403,
      );
    }
  } finally {
    await env.done();
  }
});

test("KIMI-ACL-4 non_destructive 非布尔类型必须 400，绝不能退化为破坏性 restart steer", async () => {
  const env = await bootHub();
  try {
    await env.owner.post("/api/v1/devices", { id: "dev-restart", name: "dev-restart" });
    const leader = env.rt.store.createAgent({ id: "leader-a", name: "leader-a", role: "leader" });
    const worker = env.rt.store.createAgent({
      id: "worker-restart",
      name: "worker-restart",
      role: "worker",
      device_id: "dev-restart",
      metadata: { steer_mode: "restart" },
    });
    const lc = client(env.rt, leader);
    const wc = client(env.rt, worker);
    const task = (await lc.dispatchTask({ to: "worker-restart", input_text: "non destructive type confusion" })).tasks[0];
    await wc.claimTask(task.id);
    const outcomes = [];
    for (const value of ["true", 1, "false", 0, [], {}]) {
      const res = await rawRequest(env.rt, "POST", `/api/v1/tasks/${task.id}/steer`, {
        token: leader.token,
        body: { text: `must not restart ${JSON.stringify(value)}`, non_destructive: value },
      });
      const saved = env.rt.store.getTask(task.id);
      outcomes.push({ value, status: res.status, pendingSteers: saved.progress?.pending_steers?.length || 0 });
    }
    const problems = outcomes.filter((x) => x.status !== 400 || x.pendingSteers > 0);
    assert.deepEqual(problems, [], `异常 non_destructive 类型进入破坏性 steer: ${JSON.stringify(outcomes)}`);
  } finally {
    await env.done();
  }
});

test("KIMI-COORD-1 外部 params.coordinator 内部账本字段全部剥离", async () => {
  const env = await bootHub();
  try {
    const A = seedLeadersAndWorkers(env.rt);
    const internal = {
      claim_count: 999,
      claimed_finding_max_id: 999,
      proactive_wake_used: 999,
      business_round: 20,
      wake_kind: "final",
      merged_final: true,
      claimed_activity_ids: [1, 2],
      rendered_subtask_ids: ["fake"],
      last_proactive_error: "forged",
      root_task_id: "fake-root",
      delivered_subtask_seqs: { fake: 999 },
    };
    assert.deepEqual(stripUntrustedCoordinatorParams({ coordinator: internal, keep: 1 }), { keep: 1 });
    const created = await env.owner.dispatchTask({
      to: "leader-a",
      input_text: " forged coordinator params ",
      params: { coordinator: internal, _coord_subtask: internal, business: "safe" },
      coordinator: { enabled: true, max_rounds: 4, ...internal },
    });
    const coord = created.tasks[0].params.coordinator;
    assert.equal(coord.business_round, 1);
    assert.equal(coord.proactive_wake_used, 0);
    assert.equal(coord.wake_kind, "business");
    assert.equal(coord.merged_final, undefined);
    assert.equal(coord.claimed_activity_ids, undefined);
    assert.equal(coord.last_proactive_error, undefined);
    assert.equal(created.tasks[0].params.business, "safe");
    assert.notEqual(coord.root_task_id, "fake-root");
  } finally {
    await env.done();
  }
});

test("KIMI-COORD-2 max_proactive_wakes 拒绝布尔/数组/纯空白，合法 0/null/20 保留", async () => {
  const env = await bootHub();
  try {
    seedLeadersAndWorkers(env.rt);
    for (const valid of [null, 0, 20]) {
      const created = await env.owner.dispatchTask({
        to: "leader-a",
        input_text: `valid ${String(valid)}`,
        coordinator: { enabled: true, max_proactive_wakes: valid },
      });
      const expected = valid === null ? 4 : valid;
      assert.equal(created.tasks[0].params.coordinator.max_proactive_wakes, expected);
      await env.owner.stopCoordinator(created.context_id, { reason: "valid case cleanup" });
    }
    const outcomes = [];
    for (const invalid of [-1, 21, 1.5, "abc", true, false, [], {}, "   ", "\t\n"]) {
      const res = await rawRequest(env.rt, "POST", "/api/v1/tasks", {
        token: OWNER_TOKEN,
        body: { to: "leader-a", input_text: `invalid ${JSON.stringify(invalid)}`, coordinator: { enabled: true, max_proactive_wakes: invalid } },
      });
      outcomes.push({ invalid, status: res.status, error: res.body.error });
      if (res.status === 201) await env.owner.stopCoordinator(res.body.context_id, { reason: "invalid case cleanup" });
    }
    const accepted = outcomes.filter((x) => x.status !== 400 || x.error !== "invalid_coordinator_config");
    assert.deepEqual(accepted, [], `非法 max_proactive_wakes 被接受: ${JSON.stringify(accepted)}`);
  } finally {
    await env.done();
  }
});

test("KIMI-COORD-3 末轮直接封链不得把未交付子任务成果静默标成 completed", async () => {
  const env = await bootHub({ AH_FINDING_COALESCE_MS: "60000" });
  try {
    const A = seedLeadersAndWorkers(env.rt);
    const chain = await startChain(env, A, { subs: ["a"], maxRounds: 2 });
    const root = env.rt.store.getTask(chain.rootId);
    // 模拟恢复时业务预算已耗尽，但 A 的终态尚未出现在任何 Leader Turn 中。
    root.params.coordinator.business_round = root.params.coordinator.max_rounds;
    env.rt.store.db.prepare("UPDATE tasks SET params_json = ? WHERE id = ?").run(JSON.stringify(root.params), chain.rootId);
    await chain.subs.a.client.complete(chain.subs.a.id, {
      summary: "A final",
      text: "A-UNDELIVERED-RESULT",
      claim_token: chain.subs.a.token,
    });
    env.rt.taskService.coordinatorService.evaluateChainWake(chain.rootId);
    const finalCoord = rootCoord(env.rt, chain.rootId);
    const turns = coordTurns(env.rt, chain.rootId);
    const delivered = turns.some((row) => String(row.params_json).includes("A-UNDELIVERED-RESULT"));
    const problem = finalCoord.status === "completed" && !delivered
      ? `链被标 completed 但所有 Leader Turn 均未交付 A 成果；final_task_id=${finalCoord.final_task_id} turns=${turns.length}`
      : "";
    assert.equal(problem, "");
  } finally {
    await env.done();
  }
});

test("KIMI-COORD-4 owner_note+finding+notify+failure 合流升级只消费一次且预算正确", async () => {
  const env = await bootHub();
  try {
    const A = seedLeadersAndWorkers(env.rt);
    const chain = await startChain(env, A, {
      subs: ["a", "b"],
      maxRounds: 3,
      coordinator: { max_proactive_wakes: 3, wake_on_failure: true },
      subOpts: { b: { notify_on_complete: true } },
    });
    const finding = await chain.subs.a.client.reportActivity(chain.subs.a.id, {
      kind: "finding",
      body: "MIXED-FINDING",
      dedupe_key: "mixed-f",
      claim_token: chain.subs.a.token,
    });
    const turn = await waitFor(() => coordTurns(env.rt, chain.rootId).find((t) => t.id !== chain.rootId && t.state === "submitted"));
    await env.owner.post(`/api/v1/threads/${chain.ctxId}/coordinator/steer`, { note: "MIXED-OWNER-NOTE" });
    await chain.subs.b.client.complete(chain.subs.b.id, { summary: "B", text: "MIXED-B-RESULT", claim_token: chain.subs.b.token });
    await chain.subs.a.client.fail(chain.subs.a.id, { error: "MIXED-A-FAILURE", retryable: false, claim_token: chain.subs.a.token });
    await waitFor(() => env.rt.store.getTask(turn.id).params.coordinator.wake_kind === "final");
    const upgraded = env.rt.store.getTask(turn.id);
    const coord = rootCoord(env.rt, chain.rootId);
    assert.equal(coordTurns(env.rt, chain.rootId).length, 2);
    assert.equal(coord.proactive_wake_used, 0);
    assert.deepEqual(coord.pending_owner_notes, []);
    assert.equal(coord.business_round, 2);
    assert.equal(upgraded.input_text.split("MIXED-OWNER-NOTE").length - 1, 1);
    assert.ok(upgraded.input_text.includes("MIXED-FINDING"));
    assert.ok(upgraded.input_text.includes("MIXED-B-RESULT"));
    const claimed = await A.leaderAC.claimTask(turn.id);
    assert.deepEqual(claimed.task.params.coordinator.claimed_activity_ids, [finding.activity.id]);
  } finally {
    await env.done();
  }
});

test("KIMI-COORD-5 10 finding+complete+stop 风暴无 500/双 Turn/孤儿 timer/终态复活", async () => {
  const env = await bootHub({ AH_FINDING_COALESCE_MS: "5" });
  try {
    const A = seedLeadersAndWorkers(env.rt);
    const chain = await startChain(env, A, { subs: ["a"], maxRounds: 5 });
    const reports = Array.from({ length: 10 }, (_, i) => chain.subs.a.client.reportActivity(chain.subs.a.id, {
      kind: "finding",
      body: `storm-${i}`,
      dedupe_key: `storm-${i}`,
      claim_token: chain.subs.a.token,
    }));
    const [reportResults, completeResult, stopResult] = await Promise.all([
      Promise.allSettled(reports),
      chain.subs.a.client.complete(chain.subs.a.id, { summary: "storm done", text: "storm output", claim_token: chain.subs.a.token }).then((v) => ({ ok: v }), (e) => ({ err: e })),
      env.owner.stopCoordinator(chain.ctxId, { reason: "storm stop" }).then((v) => ({ ok: v }), (e) => ({ err: e })),
    ]);
    for (const result of [...reportResults, completeResult, stopResult]) {
      const err = result.err || result.reason;
      assert.ok(!err || Number(err.status) < 500, `不得出现 5xx/SQLite 锁错: ${err?.stack || err}`);
    }
    const coord = rootCoord(env.rt, chain.rootId);
    assert.equal(coord.stopped, true);
    assert.equal(coord.status, "stopped");
    assert.ok(coordTurns(env.rt, chain.rootId).length <= 2);
    assert.equal(env.rt.taskService.coordinatorService._findingTimers.has(chain.rootId), false);
    env.rt.taskService.coordinatorService.evaluateChainWake(chain.rootId, { now: Date.now() + 5000 });
    assert.equal(rootCoord(env.rt, chain.rootId).status, "stopped");
  } finally {
    await env.done();
  }
});

test("KIMI-INS-1 超过 16000 字后的不同指示不得因截断后哈希而幂等串单", async () => {
  const env = await bootHub();
  try {
    const leader = env.rt.store.createAgent({ id: "leader-a", name: "leader-a", role: "leader" });
    const worker = env.rt.store.createAgent({ id: "worker-a", name: "worker-a", role: "worker", metadata: { steer_mode: "none" } });
    const lc = client(env.rt, leader);
    const wc = client(env.rt, worker);
    const task = (await lc.dispatchTask({ to: "worker-a", input_text: "long idempotency" })).tasks[0];
    await wc.claimTask(task.id);
    const prefix = "长".repeat(16000);
    const first = await rawRequest(env.rt, "POST", `/api/v1/tasks/${task.id}/instructions`, {
      token: leader.token,
      body: { text: `${prefix}A` },
      headers: { "Idempotency-Key": "same-long-key" },
    });
    const second = await rawRequest(env.rt, "POST", `/api/v1/tasks/${task.id}/instructions`, {
      token: leader.token,
      body: { text: `${prefix}B` },
      headers: { "Idempotency-Key": "same-long-key" },
    });
    assert.equal(first.status, 200);
    assert.equal(second.status, 409, `同键不同原文被误判幂等: ${second.text.slice(0, 500)}`);
    assert.equal(second.body.error, "idempotency_key_conflict");
  } finally {
    await env.done();
  }
});

test("KIMI-PARSE-1 数组/空白/hex/不安全整数不得被 Number() 隐式吞成合法计数", () => {
  const invalid = [[], [5], {}, "   ", "\t\n", "0x10", Number.MAX_SAFE_INTEGER + 100];
  const problems = [];
  for (const value of invalid) {
    const parsed = parseT3ThreadShowOutput(JSON.stringify({
      thread: { itemCount: value, runCount: value, pendingRequestCount: value },
      messages: [],
    }));
    if (parsed.itemCount !== null) problems.push(`itemCount ${JSON.stringify(value)} => ${parsed.itemCount}`);
    if (parsed.runCount !== null) problems.push(`runCount ${JSON.stringify(value)} => ${parsed.runCount}`);
    if (parsed.pendingRequestCount !== 0) problems.push(`pending ${JSON.stringify(value)} => ${parsed.pendingRequestCount}`);
  }
  assert.deepEqual(problems, []);
});

test("KIMI-REDACT-1 截断边界先脱敏且 URL/env/JWT/PEM 全集合不泄露", () => {
  const boundarySecret = "secret_token_123456";
  const boundary = sanitizePulseSummary(`${"x".repeat(220)} Bearer ${boundarySecret}`, 240);
  const problems = [];
  if (boundary.includes(boundarySecret)) problems.push("240 字截断边界泄露 Bearer");
  if (boundary.length > 240) problems.push(`摘要越界 ${boundary.length}`);

  const pemBody = "MIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8QuKUpRKfFLfRYC9AIKjbJTWit";
  const jwt = "eyJaaaaaaaaaa.eyJbbbbbbbbbb.cccccccccccc";
  const samples = [
    ["URL token", "https://example.test/cb?token=urlsecret_123456789", "urlsecret_123456789"],
    ["env key", "OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz", "sk-abcdefghijklmnopqrstuvwxyz"],
    ["JWT", jwt, jwt],
    ["PEM", `-----BEGIN PRIVATE KEY-----\n${pemBody}\n-----END PRIVATE KEY-----`, pemBody],
  ];
  for (const [name, input, secret] of samples) {
    const output = sanitizePulseSummary(input, 1000);
    if (output.includes(secret)) problems.push(`${name} 未脱敏: ${output.slice(0, 160)}`);
  }
  assert.deepEqual(problems, []);
});

test("KIMI-REDACT-2 ah report 端到端复用脱敏，不得把 PEM 写入共享动态", async () => {
  const captures = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    captures.push(JSON.parse(raw || "{}"));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, pending_instructions: [] }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const pemBody = "MIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8QuKUpRKfFLfRYC9AIKjbJTWit";
    const text = `PEM:\n-----BEGIN PRIVATE KEY-----\n${pemBody}\n-----END PRIVATE KEY-----`;
    await execFileAsync(process.execPath, [path.join(ROOT, "bin/ah.mjs"), "report", text], {
      env: { ...process.env, AH_REPORT_URL: `http://127.0.0.1:${server.address().port}/report`, AH_REPORT_TOKEN: "ah_rpt_testonly" },
    });
    assert.equal(captures.length, 1);
    assert.equal(captures[0].body.includes(pemBody), false, `ah report 实际发送: ${captures[0].body.slice(0, 200)}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

async function bootDaemon({ inspectT3ThreadFn, runner, t3PulseIntervalMs = 20 }) {
  const env = await bootHub();
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-kimi-dev-"));
  const devReg = await env.owner.post("/api/v1/devices", { id: "mac-kimi", name: "Mac Kimi", max_concurrent: 4 });
  const daemon = new DeviceDaemon({
    configDir: devDir,
    deviceId: "mac-kimi",
    hubUrl: env.rt.url,
    token: devReg.token,
    heartbeatIntervalMs: 25,
    pollTimeoutSec: 1,
    t3PulseIntervalMs,
    inspectT3ThreadFn,
    runner,
  });
  saveWorkersJson(devDir, [{
    key: "t3",
    name: "T3",
    platform: "t3",
    command: "mock-t3 thread start --wait --json /tmp/ws -",
    resume_command: "mock-t3 thread send --wait --json {session} -",
    approval_policy: "never",
    steer_mode: "restart",
  }]);
  await daemon.syncNow();
  return {
    ...env,
    daemon,
    devDir,
    async done() {
      await daemon.stop().catch(() => {});
      await env.done();
      fs.rmSync(devDir, { recursive: true, force: true });
    },
  };
}

async function loopbackReport(runEnv, body) {
  const res = await fetch(runEnv.AH_REPORT_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${runEnv.AH_REPORT_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test("KIMI-T3-1 双 T3 任务微脉搏/AH_REPORT_TOKEN/pending_instructions 全隔离且畸形采样兜底", async () => {
  const probeCalls = { thr_alpha: 0, thr_beta: 0 };
  const runEnvs = new Map();
  const unhandled = trackUnhandled();
  const env = await bootDaemon({
    inspectT3ThreadFn: (_worker, threadId) => {
      probeCalls[threadId] += 1;
      const n = probeCalls[threadId];
      if (threadId === "thr_alpha" && n === 1) throw new Error("sync probe explosion");
      if (threadId === "thr_beta" && n === 1) return undefined;
      if (n === 2) return { status: 123, link: {}, pendingRequestCount: "abc", itemCount: [] };
      return {
        status: `running-${threadId}`,
        link: `http://127.0.0.1:3773/${threadId}`,
        itemCount: threadId === "thr_alpha" ? 11 : 22,
        runCount: 1,
        pendingRequestCount: 0,
        snippet: `pulse-${threadId}`,
      };
    },
    runner: async (_cmd, _stdin, _timeout, _cwd, runEnv) => {
      runEnvs.set(runEnv.AH_CONTEXT_ID, runEnv);
      await sleep(240);
      const threadId = runEnv.AH_CONTEXT_ID === "ctx_alpha" ? "thr_alpha" : "thr_beta";
      return { code: 0, stdout: JSON.stringify({ threadId, status: "completed", reply: threadId }), stderr: "" };
    },
  });
  try {
    env.daemon.sessionStore.save("ctx_alpha", "t3", { sessionId: "thr_alpha", taskId: "old-a" });
    env.daemon.sessionStore.save("ctx_beta", "t3", { sessionId: "thr_beta", taskId: "old-b" });
    const a = (await env.owner.dispatchTask({ to: "mac-kimi--t3", context_id: "ctx_alpha", input_text: "alpha" })).tasks[0];
    const b = (await env.owner.dispatchTask({ to: "mac-kimi--t3", context_id: "ctx_beta", input_text: "beta" })).tasks[0];
    await env.daemon.runOnce();
    await waitFor(() => runEnvs.size === 2, { label: "two concurrent T3 runners" });
    assert.equal(env.daemon.getActiveTaskIds().length, 2);
    const insA = await env.owner.sendTaskInstruction(a.id, { text: "INSTRUCTION-ALPHA" });
    const insB = await env.owner.sendTaskInstruction(b.id, { text: "INSTRUCTION-BETA" });
    const envA = runEnvs.get("ctx_alpha");
    const envB = runEnvs.get("ctx_beta");
    assert.notEqual(envA.AH_REPORT_TOKEN, envB.AH_REPORT_TOKEN);

    const repA = await loopbackReport(envA, { body: "alpha report", task_id: b.id, ack_instruction_ids: insB.instruction_id });
    const repB = await loopbackReport(envB, { body: "beta report", task_id: a.id, ack_instruction_ids: insA.instruction_id });
    assert.equal(repA.status, 200);
    assert.equal(repB.status, 200);
    assert.deepEqual(repA.body.pending_instructions.map((x) => x.instruction_id), [insA.instruction_id]);
    assert.deepEqual(repB.body.pending_instructions.map((x) => x.instruction_id), [insB.instruction_id]);
    assert.equal(env.rt.store.getTask(a.id).progress.pending_instructions[0].status, "sent");
    assert.equal(env.rt.store.getTask(b.id).progress.pending_instructions[0].status, "sent");

    for (const malformed of ["bad", { bad: true }, Array(1000).fill("x")]) {
      const malformedRes = await loopbackReport(envA, { body: "malformed ack", ack_instruction_ids: malformed });
      assert.ok(malformedRes.status < 500);
    }
    const ackA = await loopbackReport(envA, { body: "ack alpha", ack_instruction_ids: [insA.instruction_id] });
    const ackB = await loopbackReport(envB, { body: "ack beta", ack_instruction_ids: [insB.instruction_id] });
    assert.equal(ackA.body.pending_instructions.length, 0);
    assert.equal(ackB.body.pending_instructions.length, 0);

    await Promise.all([...env.daemon._activeTasks.values()]);
    const doneA = env.rt.store.getTask(a.id);
    const doneB = env.rt.store.getTask(b.id);
    assert.equal(doneA.state, "completed");
    assert.equal(doneB.state, "completed");
    assert.equal(doneA.progress.t3_pulse.thread_id, "thr_alpha");
    assert.equal(doneB.progress.t3_pulse.thread_id, "thr_beta");
    assert.equal(doneA.progress.t3_pulse.summary, "pulse-thr_alpha");
    assert.equal(doneB.progress.t3_pulse.summary, "pulse-thr_beta");
    assert.equal(doneA.progress.t3_pulse.stale, false);
    assert.equal(doneB.progress.t3_pulse.stale, false);
    const actsA = env.rt.store.listTaskActivities({ taskId: a.id });
    const actsB = env.rt.store.listTaskActivities({ taskId: b.id });
    assert.ok(actsA.every((x) => x.task_id === a.id && !x.body.includes("beta report")));
    assert.ok(actsB.every((x) => x.task_id === b.id && !x.body.includes("alpha report")));
    const callsAtEnd = { ...probeCalls };
    await sleep(80);
    assert.deepEqual(probeCalls, callsAtEnd, "任务完成后不得残留采样 timer");
    const revoked = await loopbackReport(envA, { body: "after done" });
    assert.equal(revoked.status, 401);
    assert.deepEqual(unhandled.errors, []);
  } finally {
    unhandled.stop();
    await env.done();
  }
});

test("KIMI-T3-2 restart steer 不双开微脉搏、不停 hb 生命周期且完成后清理", async () => {
  let runnerAttempts = 0;
  let probes = 0;
  let activeProbes = 0;
  let maxActiveProbes = 0;
  let firstRunEnv = null;
  let probesAtRestart = 0;
  const env = await bootDaemon({
    inspectT3ThreadFn: async (_worker, _threadId, opts = {}) => {
      probes += 1;
      const isPulse = opts.messages === 1;
      if (isPulse) {
        activeProbes += 1;
        maxActiveProbes = Math.max(maxActiveProbes, activeProbes);
      }
      await sleep(2);
      if (isPulse) activeProbes -= 1;
      return { status: "running", link: "http://127.0.0.1:3773/thr_restart", itemCount: probes, runCount: 1, pendingRequestCount: 0, snippet: `probe-${probes}` };
    },
    runner: async (_cmd, _stdin, _timeout, _cwd, runEnv, hooks = {}) => {
      runnerAttempts += 1;
      firstRunEnv ||= runEnv;
      if (runnerAttempts === 1) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 800);
          hooks.signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
        });
      } else {
        await sleep(160);
      }
      return { code: 0, stdout: JSON.stringify({ threadId: "thr_restart", status: "completed", reply: `attempt-${runnerAttempts}` }), stderr: "" };
    },
  });
  try {
    env.daemon.sessionStore.save("ctx_restart", "t3", { sessionId: "thr_restart", taskId: "old" });
    const task = (await env.owner.dispatchTask({ to: "mac-kimi--t3", context_id: "ctx_restart", input_text: "restart pulse" })).tasks[0];
    await env.daemon.runOnce();
    await waitFor(() => firstRunEnv && probes > 0, { label: "initial pulse" });
    const steered = await env.owner.post(`/api/v1/tasks/${task.id}/steer`, { text: "restart now" });
    assert.equal(steered.ok, true);
    probesAtRestart = probes;
    await Promise.all([...env.daemon._activeTasks.values()]);
    const done = env.rt.store.getTask(task.id);
    assert.equal(done.state, "completed");
    assert.equal(runnerAttempts, 2);
    assert.ok(probes > probesAtRestart, "restart 后微脉搏必须继续采样");
    assert.equal(maxActiveProbes, 1, "同一任务不得双开采样");
    const end = probes;
    await sleep(80);
    assert.equal(probes, end, "complete 后必须停止 timer");
  } finally {
    await env.done();
  }
});

test("KIMI-T3-3 巨大/含密钥 snippet 必须统一脱敏截断后才进入心跳", async () => {
  const heartbeats = [];
  const secret = "abcdefghijklmnop.xyz";
  const env = await bootDaemon({
    inspectT3ThreadFn: () => ({
      status: "running",
      link: "http://127.0.0.1:3773/thr_huge",
      itemCount: 1,
      runCount: 1,
      pendingRequestCount: 0,
      snippet: `${"x".repeat(220)} Bearer ${secret}${"y".repeat(100_000)}`,
    }),
    runner: async () => {
      await sleep(100);
      return { code: 0, stdout: JSON.stringify({ threadId: "thr_huge", status: "completed", reply: "done" }), stderr: "" };
    },
  });
  try {
    const original = env.daemon.client.heartbeat.bind(env.daemon.client);
    env.daemon.client.heartbeat = async (...args) => {
      heartbeats.push(args[1]);
      return await original(...args);
    };
    env.daemon.sessionStore.save("ctx_huge", "t3", { sessionId: "thr_huge", taskId: "old" });
    await env.owner.dispatchTask({ to: "mac-kimi--t3", context_id: "ctx_huge", input_text: "huge pulse" });
    await env.daemon.runOnce();
    await Promise.all([...env.daemon._activeTasks.values()]);
    const pulses = heartbeats.map((x) => x.progress?.t3_pulse).filter((x) => x?.summary);
    assert.ok(pulses.length > 0);
    const problems = pulses.filter((pulse) => pulse.summary.length > 240 || pulse.summary.includes(secret));
    assert.deepEqual(problems.map((x) => ({ length: x.summary.length, hasSecret: x.summary.includes(secret) })), []);
  } finally {
    await env.done();
  }
});

test("KIMI-T3-4 非法 t3PulseIntervalMs 安全禁用而非 0ms 死循环", () => {
  for (const value of [-1, "bad", NaN, Infinity, -Infinity, 0, null]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-kimi-interval-"));
    try {
      const daemon = new DeviceDaemon({ configDir: dir, deviceId: "d", hubUrl: "http://127.0.0.1:1", token: "x", t3PulseIntervalMs: value });
      assert.equal(daemon.t3PulseIntervalMs, 0, `value=${String(value)}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function pulseTask(link, extra = {}) {
  return {
    id: "task-web",
    to_agent_id: "agent-t3",
    state: "working",
    progress: {
      t3_pulse: {
        thread_id: "thr_web",
        thread_status: "running",
        thread_link: link,
        source_device_id: "remote-mac",
        item_count: 1,
        run_count: 1,
        pending_request_count: 0,
        summary: "safe",
        updated_at: 1700000000000,
        stale: false,
        ...extra,
      },
    },
  };
}
const webAgents = new Map([["agent-t3", { id: "agent-t3", platform: "t3", worker_key: "t3", device_id: "remote-mac" }]]);
const hasOpenPulseLink = (html) => html.includes("查看 T3 现场") && /<a\b[^>]*href=/.test(html);

test("KIMI-WEB-1 公网/局域网页面拒绝全部 IPv4/IPv6/尾点 localhost 环回外链", () => {
  const links = [
    "http://127.1:3773/t",
    "http://127.0.1:3773/t",
    "http://2130706433:3773/t",
    "http://0x7f000001:3773/t",
    "http://0:3773/t",
    "http://localhost.:3773/t",
    "http://sub.localhost.:3773/t",
    "http://[::ffff:127.0.0.1]:3773/t",
    "http://[0:0:0:0:0:ffff:127.0.0.1]:3773/t",
    "http://[::ffff:0.0.0.0]:3773/t",
    "http://[::]:3773/t",
  ];
  const problems = [];
  for (const pageHostname of ["hub.example.com", "192.168.1.20"]) {
    for (const link of links) {
      const html = renderTaskT3Pulse(pulseTask(link), webAgents, { pageHostname });
      if (hasOpenPulseLink(html)) problems.push(`${pageHostname} 放行 ${link}`);
    }
  }
  assert.deepEqual(problems, []);
});

test("KIMI-WEB-2 跨设备安全降级与畸形计数/时间/HTML 渲染边界", () => {
  const terminal = pulseTask(null, {});
  terminal.state = "completed";
  terminal.progress = {};
  terminal.receipt = { meta: { thread_link: "http://127.0.0.1:3773/t" } };
  const terminalHtml = renderTaskT3Pulse(terminal, webAgents, { pageHostname: "127.0.0.1", localDeviceId: "hub-local" });
  assert.equal(hasOpenPulseLink(terminalHtml), false, "远端设备终态环回链接必须降级");

  const localAgents = new Map([["agent-t3", { id: "agent-t3", platform: "t3", device_id: "hub-local" }]]);
  const localTask = pulseTask("http://127.0.0.1:3773/t", { source_device_id: "hub-local" });
  assert.equal(hasOpenPulseLink(renderTaskT3Pulse(localTask, localAgents, { pageHostname: "127.0.0.1", localDeviceId: "hub-local" })), true);
  const missingIds = pulseTask("http://127.0.0.1:3773/t", { source_device_id: "" });
  const noAgentDevice = new Map([["agent-t3", { id: "agent-t3", platform: "t3" }]]);
  assert.equal(hasOpenPulseLink(renderTaskT3Pulse(missingIds, noAgentDevice, { pageHostname: "127.0.0.1", localDeviceId: "hub-local" })), false);

  const malformed = pulseTask("\u0000http://127.0.0.1:3773/t", {
    thread_id: "",
    thread_status: "<img src=x onerror=alert(1)>",
    pending_request_count: true,
    item_count: [],
    run_count: NaN,
    updated_at: "not-a-date",
    summary: "<script>alert(1)</script>",
  });
  const html = renderTaskT3Pulse(malformed, webAgents, { pageHostname: "hub.example.com" });
  const problems = [];
  if (html.includes("<script>") || html.includes("<img src=x")) problems.push("HTML 未转义");
  if (html.includes("（1 项）")) problems.push("布尔 pending_request_count 被当成 1");
  if (html.includes("消息 0")) problems.push("空数组 item_count 被当成 0");
  if (/Invalid Date|NaN/.test(html)) problems.push(`非法 updated_at 渲染异常: ${html}`);
  assert.deepEqual(problems, []);
});

test("KIMI-TEMPLATE-1 14 模板双角色字段/端点、MCP 字节预算、零依赖与 Schema/表零扩张", () => {
  assert.equal(DEFAULT_AGENT_TEMPLATES.length, 14);
  const reportTool = MCP_TOOL_REGISTRY.find((entry) => entry.tool.name === "a2a_report")?.tool;
  const replyTool = MCP_TOOL_REGISTRY.find((entry) => entry.tool.name === "a2a_reply_task")?.tool;
  assert.ok(reportTool.inputSchema.properties.claim_token);
  assert.ok(reportTool.inputSchema.properties.ack_instruction_ids);
  assert.ok(replyTool.inputSchema.properties.task_id);
  assert.ok(replyTool.inputSchema.properties.note);
  assert.ok(replyTool.inputSchema.properties.action.enum.includes("instruct"));

  for (const tpl of DEFAULT_AGENT_TEMPLATES) {
    const transports = tpl.id === "generic-http" ? ["poll", "longpoll", "webhook"] : [tpl.transport || "poll"];
    for (const role of ["worker", "leader"]) {
      for (const transport of transports) {
        const prompt = buildAgentOnboardingPrompt({
          hubUrl: "https://hub.example.test",
          agent: { id: `${tpl.id}-${role}`, name: tpl.name, role, platform: tpl.id, transport },
          token: "ah_ag_testonly",
          template: tpl,
        });
        const where = `${tpl.id}/${role}/${transport}`;
        assert.ok(prompt.includes("progress") && prompt.includes("finding"), where);
        assert.ok(prompt.includes("pending_instructions"), where);
        if (resolveTemplateConnectMode(tpl) === "mcp") {
          assert.ok(prompt.includes("a2a_report") && prompt.includes("ack_instruction_ids"), where);
          assert.equal(/\bcurl\b/i.test(prompt), false, where);
          assert.equal(prompt.includes("POST /api/v1/tasks/"), false, where);
        } else if (prompt.includes("ah report")) {
          assert.ok(prompt.includes("--finding") && prompt.includes("--ack"), where);
        }
      }
    }
  }
  const toolsPayload = JSON.stringify({ tools: getMcpToolsForRole("leader") });
  const wireBytes = Buffer.byteLength(toolsPayload);
  assert.ok(wireBytes <= 38_500, `MCP tools/list=${wireBytes}`);
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.deepEqual(pkg.dependencies, {});
  assert.equal(CURRENT_SCHEMA_VERSION, 8);
  const currentSchema = fs.readFileSync(path.join(ROOT, "src/store/schema.mjs"), "utf8");
  const baseSchema = execFileSync("git", ["-C", ROOT, "show", "HEAD:src/store/schema.mjs"], { encoding: "utf8" });
  const tables = (text) => [...text.matchAll(/CREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_]+)/gi)].map((m) => m[1]).sort();
  assert.deepEqual(tables(currentSchema), tables(baseSchema), "M2/M3 不得新增表");
});
