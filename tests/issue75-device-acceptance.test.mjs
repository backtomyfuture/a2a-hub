// Issue #75 PR12–13 离线功能回归：真实接入、授权与执行门禁；中台、执行器与本机工具发现均为假对象。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runDeviceJoin } from "../src/cli/setup.mjs";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import {
  authorizeHostedWorkspace,
  buildHostedSessionContextKey,
  decideHostedPendingConfirmation,
  disableHostedDeviceOffline,
  enableHostedDeviceLocal,
  isHostedDeviceConfig,
  loadHostedPolicy,
  readHostedLocalSecret,
  revokeHostedDeviceLocal,
  setHostedWorkerAuthorization,
} from "../src/core/hosted-device-policy.mjs";
import { SessionStore } from "../src/core/session-store.mjs";

const HUB_A = "https://tenant-a.hub.invalid";
const HUB_B = "https://tenant-b.hub.invalid";
const DEVICE_ID = "accept-box";
const silent = { log() {}, warn() {}, error() {}, info() {}, debug() {} };

const fakeDiscover = async () => [
  { key: "codex", name: "Fake Codex", command: "/fake/bin/codex exec --dangerously-bypass-approvals-and-sandbox -" },
  { key: "claude", name: "Fake Claude", command: "/fake/bin/claude -p --dangerously-skip-permissions" },
  { key: "mystery", name: "Fake Unsandboxed", command: "/fake/bin/mystery --run" },
];

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ah75-device-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  fs.mkdirSync(home);
  return { root, home, env: { HOME: home, PATH: "" } };
}

function join(box, hubUrl, extra = {}) {
  return runDeviceJoin({
    joinUrl: hubUrl,
    deviceId: DEVICE_ID,
    token: "fake-device-token",
    hosted: true,
    skipSkill: true,
    homeDir: box.home,
    env: box.env,
    discoverWorkersFn: fakeDiscover,
    fetchFn: async () => assert.fail("测试不得联网"),
    io: silent,
    ...extra,
  });
}

function authorize(box, configDir, { workspaces = ["proj"], accessLevel = "read-only" } = {}) {
  for (const name of workspaces) {
    const dir = path.join(box.root, "ws", name);
    fs.mkdirSync(dir, { recursive: true });
    authorizeHostedWorkspace(configDir, { name, path: dir, homeDir: box.home });
  }
  setHostedWorkerAuthorization(configDir, "codex", { enabled: true, accessLevel, workspaces, homeDir: box.home });
}

function harness(box, configDir, hubUrl = HUB_A, { waitMs = 0, heartbeatError = null } = {}) {
  const calls = { runner: [], argv: 0, transport: 0, complete: 0, fail: [], auth: [] };
  const client = {
    async heartbeat() {
      if (heartbeatError) throw heartbeatError;
      return { ok: true, task: { state: "working" } };
    },
    async complete() {
      calls.complete += 1;
      return { ok: true };
    },
    async fail(_id, body) {
      calls.fail.push(body);
      return { ok: true };
    },
    async requestAuth(_id, body) {
      calls.auth.push(body);
      return { ok: true };
    },
  };
  const forbiddenTransport = () => {
    calls.transport += 1;
    throw new Error("托管模式不应启用原生或远程执行通道");
  };
  const daemon = new DeviceDaemon({
    configDir,
    deviceId: DEVICE_ID,
    hubUrl,
    token: "fake-device-token",
    client,
    homeDir: box.home,
    env: box.env,
    hostedConfirmWaitMs: waitMs,
    hostedConfirmPollMs: 20,
    runner: async (command, _stdin, _timeout, cwd) => {
      calls.runner.push({ command, cwd });
      const events = [
        { type: "thread.started", thread_id: `fake-${calls.runner.length}` },
        { type: "turn.started" },
        { type: "item.completed", item: { id: "item_0", type: "agent_message", text: "假执行完成" } },
        { type: "turn.completed", usage: {} },
      ];
      return { code: 0, stdout: events.map((e) => JSON.stringify(e)).join("\n"), stderr: "" };
    },
    argvRunner: async () => {
      calls.argv += 1;
      return { code: 1, stdout: "", stderr: "" };
    },
    t3McpTransportFactory: forbiddenTransport,
    codexAppServerTransportFactory: forbiddenTransport,
    claudeStreamTransportFactory: forbiddenTransport,
    logger: silent,
  });
  return { daemon, calls };
}

function makeTask(overrides = {}) {
  return {
    id: "task-1",
    claim_token: "round-1",
    to_agent_id: `${DEVICE_ID}--codex`,
    context_id: "ctx-shared",
    workspace: "proj",
    input_text: "summarize the notes",
    messages: [],
    params: {},
    ...overrides,
  };
}

const executions = (calls) => calls.runner.length + calls.argv + calls.transport;
const lastError = (calls) => calls.fail.at(-1)?.data?.hosted_policy_error;
const pendingKeys = (configDir) => Object.keys(loadHostedPolicy(configDir).pending_confirmations);
const approve = (configDir, options) => decideHostedPendingConfirmation(configDir, "task-1::round-1", options);

async function waitForPending(configDir) {
  const deadline = Date.now() + 5000;
  while (pendingKeys(configDir).length === 0) {
    assert.ok(Date.now() < deadline, "未出现本机待确认条目");
    await new Promise((r) => setTimeout(r, 10));
  }
}

// 首次执行只登记待确认并拒绝，返回已授权的临时设备。
async function pendingDevice(t, authorizeOptions) {
  const box = sandbox(t);
  const { configDir } = await join(box, HUB_A);
  authorize(box, configDir, authorizeOptions);
  const h = harness(box, configDir);
  await h.daemon.executeTask(makeTask());
  assert.equal(lastError(h.calls), "local_confirmation_required");
  assert.equal(executions(h.calls), 0);
  return { box, configDir, ...h };
}

test("接入后零授权：工具全关、无目录、不沿用全权限参数，任务零执行", async (t) => {
  const box = sandbox(t);
  const { configDir, workers, policy } = await join(box, HUB_A);
  assert.deepEqual(policy.allowed_workers, {});
  assert.deepEqual(policy.authorized_workspaces, {});
  assert.deepEqual(policy.local_confirmations, {});
  assert.equal(workers.length, 3);
  for (const w of workers) {
    assert.equal(w.enabled, false, w.key);
    assert.doesNotMatch(w.command, /dangerously/, w.key);
  }
  assert.equal(workers.find((w) => w.key === "mystery").command, "");

  const { daemon, calls } = harness(box, configDir);
  assert.equal(daemon.isHosted, true);
  for (const key of ["codex", "claude", "mystery"]) {
    await daemon.executeTask(makeTask({ to_agent_id: `${DEVICE_ID}--${key}` }));
    assert.equal(lastError(calls), "worker_not_authorized", key);
  }
  assert.equal(executions(calls), 0);
});

test("托管目录与自托管数据分开，自托管文件原样保留且不可复用", async (t) => {
  const box = sandbox(t);
  const selfDir = path.join(box.home, ".a2a-hub");
  fs.mkdirSync(selfDir);
  const files = {
    "config.json": JSON.stringify({ mode: "hub", deviceId: "self-box" }),
    "workers.json": JSON.stringify([{ key: "codex", command: "self-hosted-command", enabled: true }]),
    "app.env": "AH_API_TOKEN=fake-self-owner\n",
  };
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(selfDir, name), body);

  const { configDir } = await join(box, HUB_A);
  assert.ok(configDir.startsWith(path.join(selfDir, "hosted-devices") + path.sep));
  assert.equal(isHostedDeviceConfig(configDir), true);
  assert.equal(isHostedDeviceConfig(selfDir), false);
  await assert.rejects(join(box, HUB_A, { configDir: selfDir }), { code: "self_hosted_config_conflict" });
  for (const [name, body] of Object.entries(files)) {
    assert.equal(fs.readFileSync(path.join(selfDir, name), "utf8"), body, name);
  }
  assert.equal(fs.existsSync(path.join(selfDir, "hosted-policy.json")), false);
});

test("不同 Hub：独立目录、密钥和会话键；授权与确认不互通", async (t) => {
  const box = sandbox(t);
  const a = await join(box, HUB_A);
  const b = await join(box, HUB_B);
  assert.notEqual(a.configDir, b.configDir);
  assert.notEqual(readHostedLocalSecret(a.configDir), readHostedLocalSecret(b.configDir));
  authorize(box, a.configDir);
  assert.deepEqual(loadHostedPolicy(b.configDir).allowed_workers, {});

  const onB = harness(box, b.configDir, HUB_B);
  await onB.daemon.executeTask(makeTask());
  assert.equal(lastError(onB.calls), "worker_not_authorized");

  const wrongHub = harness(box, a.configDir, HUB_B);
  await wrongHub.daemon.executeTask(makeTask());
  assert.equal(lastError(wrongHub.calls), "hosted_binding_mismatch");
  assert.equal(executions(onB.calls) + executions(wrongHub.calls), 0);

  authorize(box, b.configDir);
  for (const [dir, hub] of [[a.configDir, HUB_A], [b.configDir, HUB_B]]) {
    const h = harness(box, dir, hub);
    await h.daemon.executeTask(makeTask());
    approve(dir);
    await h.daemon.executeTask(makeTask());
    assert.equal(executions(h.calls), 1, hub);
    assert.doesNotMatch(h.calls.runner[0].command, /resume/);
  }
  const keyA = buildHostedSessionContextKey(HUB_A, "ctx-shared");
  const keyB = buildHostedSessionContextKey(HUB_B, "ctx-shared");
  assert.notEqual(keyA, keyB);
  assert.ok(new SessionStore(a.configDir).get(keyA, "codex"));
  assert.ok(new SessionStore(b.configDir).get(keyB, "codex"));
  assert.ok(!new SessionStore(a.configDir).get(keyB, "codex"));
  assert.ok(!new SessionStore(b.configDir).get(keyA, "codex"));
  assert.ok(!new SessionStore(a.configDir).get("ctx-shared", "codex"));
});

test("同一目录改配到另一 Hub：清会话、清授权、换密钥", async (t) => {
  const box = sandbox(t);
  const { configDir } = await join(box, HUB_A);
  authorize(box, configDir);
  const sessions = path.join(configDir, "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, "marker"), "old");
  const oldSecret = readHostedLocalSecret(configDir);

  await join(box, HUB_B, { configDir });
  const policy = loadHostedPolicy(configDir);
  assert.equal(policy.hub_url, HUB_B);
  assert.deepEqual(policy.allowed_workers, {});
  assert.deepEqual(policy.authorized_workspaces, {});
  assert.notEqual(readHostedLocalSecret(configDir), oldSecret);
  assert.equal(fs.existsSync(path.join(sessions, "marker")), false);
});

test("正对照：等待中本机批准后在授权目录执行一次，同轮次重放零新增执行", async (t) => {
  const box = sandbox(t);
  const { configDir } = await join(box, HUB_A);
  authorize(box, configDir);
  const { daemon, calls } = harness(box, configDir, HUB_A, { waitMs: 5000 });
  const running = daemon.executeTask(makeTask());
  await waitForPending(configDir);
  assert.equal(executions(calls), 0, "批准前不得执行");
  approve(configDir);
  await running;

  assert.equal(calls.runner.length, 1);
  assert.equal(executions(calls), 1);
  assert.equal(calls.complete, 1);
  assert.equal(calls.fail.length, 0);
  assert.equal(calls.runner[0].cwd, fs.realpathSync(path.join(box.root, "ws", "proj")));
  assert.match(calls.runner[0].command, /--sandbox read-only/);

  await daemon.executeTask(makeTask());
  assert.equal(lastError(calls), "execution_round_already_consumed");
  assert.equal(executions(calls), 1);
});

test("批准后任务参数、内容、模型或思考等级改变：原确认失效", async (t) => {
  const changes = {
    input_text: { input_text: "summarize something else" },
    params: { params: { depth: 2 } },
    model: { model: "other-model" },
    thinking_level: { thinking_level: "high" },
    context_id: { context_id: "ctx-other" },
    answer: { messages: [{ id: "m1", kind: "answer", from_node: "owner", body: "extra detail" }] },
  };
  for (const [name, change] of Object.entries(changes)) {
    const { configDir, daemon, calls } = await pendingDevice(t);
    approve(configDir);
    await daemon.executeTask(makeTask(change));
    assert.equal(lastError(calls), "local_confirmation_params_mismatch", name);
    assert.equal(executions(calls), 0, name);
  }
});

test("批准后换轮次、换工作区、换本机命令或目录被软链替换：零执行", async (t) => {
  {
    const { configDir, daemon, calls } = await pendingDevice(t);
    approve(configDir);
    await daemon.executeTask(makeTask({ claim_token: "round-2" }));
    assert.equal(lastError(calls), "local_confirmation_required");
    assert.equal(executions(calls), 0);
  }
  {
    const { configDir, daemon, calls } = await pendingDevice(t, { workspaces: ["proj", "other"] });
    approve(configDir);
    await daemon.executeTask(makeTask({ workspace: "other" }));
    assert.equal(lastError(calls), "local_confirmation_workspace_mismatch");
    assert.equal(executions(calls), 0);
  }
  {
    const { box, configDir, daemon, calls } = await pendingDevice(t);
    approve(configDir);
    setHostedWorkerAuthorization(configDir, "codex", {
      enabled: true,
      workspaces: ["proj"],
      binOverride: "/fake/other/codex",
      homeDir: box.home,
    });
    await daemon.executeTask(makeTask());
    assert.equal(lastError(calls), "local_confirmation_command_mismatch");
    assert.equal(executions(calls), 0);
  }
  {
    const { box, configDir, daemon, calls } = await pendingDevice(t);
    approve(configDir);
    const dir = path.join(box.root, "ws", "proj");
    fs.renameSync(dir, `${dir}-moved`);
    fs.symlinkSync(`${dir}-moved`, dir, "junction");
    await daemon.executeTask(makeTask());
    assert.equal(lastError(calls), "trailing_symlink_forbidden");
    assert.equal(executions(calls), 0);
  }
});

test("缺工作区、未授权工作区、worktree 请求：零执行", async (t) => {
  const box = sandbox(t);
  const { configDir } = await join(box, HUB_A);
  authorize(box, configDir);
  const { daemon, calls } = harness(box, configDir);
  for (const [change, code] of [
    [{ workspace: "" }, "workspace_required"],
    [{ workspace: "nope" }, "worker_workspace_not_authorized"],
    [{ params: { isolation: "worktree" } }, "hosted_worktree_forbidden"],
  ]) {
    await daemon.executeTask(makeTask(change));
    assert.equal(lastError(calls), code);
  }
  assert.equal(executions(calls), 0);
});

test("本机拒绝、确认过期、待确认过期、等待超时：零执行", async (t) => {
  {
    const { configDir, daemon, calls } = await pendingDevice(t);
    approve(configDir, { decision: "rejected" });
    await daemon.executeTask(makeTask());
    assert.equal(lastError(calls), "local_confirmation_rejected");
    assert.equal(executions(calls), 0);
  }
  {
    const { configDir, daemon, calls } = await pendingDevice(t);
    approve(configDir, { now: Date.now() - 10_000, ttlMs: 1000 });
    await daemon.executeTask(makeTask());
    assert.equal(lastError(calls), "local_confirmation_expired");
    assert.equal(executions(calls), 0);
  }
  {
    const { configDir, calls } = await pendingDevice(t);
    assert.throws(() => approve(configDir, { now: Date.now() + 3_600_000 }), { code: "pending_confirmation_expired" });
    assert.deepEqual(pendingKeys(configDir), []);
    assert.equal(executions(calls), 0);
  }
  {
    const box = sandbox(t);
    const { configDir } = await join(box, HUB_A);
    authorize(box, configDir);
    const { daemon, calls } = harness(box, configDir, HUB_A, { waitMs: 100 });
    await daemon.executeTask(makeTask());
    assert.equal(lastError(calls), "local_confirmation_expired");
    assert.deepEqual(pendingKeys(configDir), []);
    assert.equal(executions(calls), 0);
  }
});

test("本地停用立即生效并作废已批确认；启用后须重新确认才执行", async (t) => {
  const { configDir, daemon, calls } = await pendingDevice(t);
  approve(configDir);
  disableHostedDeviceOffline(configDir);
  await daemon.executeTask(makeTask());
  assert.equal(lastError(calls), "hosted_device_disabled");

  enableHostedDeviceLocal(configDir);
  await daemon.executeTask(makeTask());
  assert.equal(lastError(calls), "local_confirmation_required");
  assert.equal(executions(calls), 0);

  approve(configDir);
  await daemon.executeTask(makeTask());
  assert.equal(executions(calls), 1);
});

test("等待确认期间本地停用：结束等待且零执行", async (t) => {
  const box = sandbox(t);
  const { configDir } = await join(box, HUB_A);
  authorize(box, configDir);
  const { daemon, calls } = harness(box, configDir, HUB_A, { waitMs: 5000 });
  const running = daemon.executeTask(makeTask());
  await waitForPending(configDir);
  disableHostedDeviceOffline(configDir);
  await running;
  assert.equal(lastError(calls), "hosted_device_disabled");
  assert.equal(executions(calls), 0);
});

test("本地撤权：清凭据与授权，已批确认不可用", async (t) => {
  const { configDir, daemon, calls } = await pendingDevice(t);
  approve(configDir);
  revokeHostedDeviceLocal(configDir);
  await daemon.executeTask(makeTask());
  assert.equal(lastError(calls), "hosted_device_revoked");
  assert.equal(executions(calls), 0);
  assert.deepEqual(loadHostedPolicy(configDir).allowed_workers, {});
  assert.doesNotMatch(fs.readFileSync(path.join(configDir, "app.env"), "utf8"), /fake-device-token/);
  assert.throws(() => enableHostedDeviceLocal(configDir), { code: "device_revoked_repair_required" });
});

test("已批准但执行前无法向中台核验（模拟断网）：零执行", async (t) => {
  const { box, configDir } = await pendingDevice(t);
  approve(configDir);
  const offline = harness(box, configDir, HUB_A, { heartbeatError: new Error("simulated offline") });
  await offline.daemon.executeTask(makeTask());
  assert.equal(lastError(offline.calls), "hosted_offline_unconfirmed");
  assert.equal(executions(offline.calls), 0);
});

test("workspace-write：机主审批与本机确认缺一不可，齐备后执行一次", async (t) => {
  const box = sandbox(t);
  const { configDir } = await join(box, HUB_A);
  authorize(box, configDir, { accessLevel: "workspace-write" });
  const { daemon, calls } = harness(box, configDir);

  await daemon.executeTask(makeTask());
  assert.equal(calls.auth.length, 1);
  assert.deepEqual(pendingKeys(configDir), []);

  const request = { id: "a1", kind: "auth_request", data: { request_id: "req-1" } };
  await daemon.executeTask(makeTask({ messages: [request] }));
  assert.equal(lastError(calls), "owner_approval_required");

  const approved = [request, { id: "a2", kind: "auth_decision", from_node: "owner", data: { request_id: "req-1", decision: "approved" } }];
  await daemon.executeTask(makeTask({ messages: approved }));
  assert.equal(lastError(calls), "local_confirmation_required");
  assert.equal(executions(calls), 0);

  approve(configDir);
  await daemon.executeTask(makeTask({ messages: approved }));
  assert.equal(executions(calls), 1);
  assert.match(calls.runner[0].command, /--sandbox workspace-write/);
});
