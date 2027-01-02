import { pairTestDevice } from "./pair-fixture.mjs";
// 独立对抗性验收：品牌无关的 Leader、受控工作区派单、空同步、迁移与失败恢复。
// 只用临时目录、回环 Hub 和本地替身，不访问外网、不读取真实配置。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { exportHubToArchive, restoreExportArchiveToDir } from "../src/core/export.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";

const OWNER = "ah_owner_synthetic";
const DEVICE = "acc-box";
const LIMIT = { timeout: 30_000 };
const silent = { log() {}, info() {}, warn() {}, error() {}, debug() {} };

function setup(t) {
  // t.after 按注册顺序运行，改用逆序清理，避免 Windows 删除仍被 SQLite 占用的目录。
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ah-policy-"));
  cleanup.defer(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, cleanup };
}

async function boot({ root, cleanup }, configDir = path.join(root, "hub")) {
  const rt = await startHubRuntime({
    configDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: OWNER, AH_NOTIFY_ON: "off" },
    withDeviceDaemon: false,
    logger: silent,
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await rt.stop();
  };
  cleanup.defer(stop);
  const api = async (method, pathname, body, token = OWNER) => {
    const res = await fetch(`${rt.url}${pathname}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  };
  return { rt, api, stop };
}

const expectOk = (res) => {
  assert.ok(res.status >= 200 && res.status < 300, `HTTP ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body;
};

const worker = (key, workspaces, extra = {}) => ({
  key,
  name: key,
  approval_policy: "never",
  workspaces,
  metadata: { workspace_required: true },
  ...extra,
});

async function hubWithDevice(t, workers) {
  const hub = await boot(setup(t));
  const reg = await pairTestDevice({ post: async (path, body) => expectOk(await hub.api("POST", path, body)) }, { id: DEVICE, name: "Acc" });
  hub.deviceToken = reg.token;
  hub.sync = async (list) =>
    expectOk(await hub.api("POST", `/api/v1/devices/${DEVICE}/sync`, { workers: list }, hub.deviceToken));
  hub.dispatch = (to, extra = {}, token) =>
    hub.api("POST", "/api/v1/tasks", { to, title: "acc", input_text: "synthetic", ...extra }, token);
  hub.claim = () => hub.api("POST", "/api/v1/tasks/claim", {}, hub.deviceToken);
  hub.taskCount = () => hub.rt.store.listTasks({ limit: 100 }).length;
  await hub.sync(workers);
  return hub;
}

const id = (key) => `${DEVICE}--${key}`;

// ---- 1. Leader 与品牌无关 ----

const BRANDS = [
  ["dots", "chatgpt-dot"],
  ["grok-bots", "grok-bot"],
  ["muse", "muse"],
  ["custom", "generic"],
  ["unknown-brand", "never-heard-of-it"],
];

test("不同品牌的 Leader 同权派单，同品牌 Worker 无派单权", LIMIT, async (t) => {
  const hub = await hubWithDevice(t, [worker("one", ["main"])]);
  for (const [name, platform] of BRANDS) {
    for (const role of ["leader", "worker"]) {
      await t.test(`${name} / ${role}`, async () => {
        const created = expectOk(
          await hub.api("POST", "/api/v1/agents", { id: `${name}-${role}`, name: `${name} ${role}`, platform, role })
        );
        // MCP 单轨模板不在创建时下发令牌，需单独轮换获取。
        const token =
          created.token ||
          hub.rt.store.rotateAgentToken?.(created.agent.id)?.token ||
          expectOk(await hub.api("POST", `/api/v1/agents/${created.agent.id}/rotate-token`, {})).token;
        const before = hub.taskCount();
        const res = await hub.dispatch(id("one"), { workspace: "main" }, token);
        if (role === "leader") {
          assert.equal(res.status, 201, JSON.stringify(res.body));
          assert.equal(res.body.tasks[0].from_node, `${name}-${role}`);
        } else {
          assert.equal(res.status, 403, JSON.stringify(res.body));
          assert.equal(hub.taskCount(), before);
        }
      });
    }
  }
});

// ---- 2. 受控工作区派单 ----

test("受控 Worker 唯一授权工作区：省略 workspace 时自动带入", LIMIT, async (t) => {
  const hub = await hubWithDevice(t, [worker("one", ["solo"])]);
  const body = expectOk(await hub.dispatch(id("one")));
  assert.equal(body.tasks[0].workspace, "solo");
});

for (const [label, workspaces] of [["多个授权", ["alpha", "beta"]], ["零授权", []]]) {
  test(`受控 Worker ${label}且省略 workspace：派前拒绝并说明原因`, LIMIT, async (t) => {
    const hub = await hubWithDevice(t, [worker("w", workspaces)]);
    const res = await hub.dispatch(id("w"));
    assert.ok(res.status >= 400 && res.status < 500, `应 4xx，实际 ${res.status}`);
    assert.match(String(res.body.error?.message || res.body.error || res.body.message), /工作区|workspace/i);
    assert.equal(hub.taskCount(), 0, "被拒绝的派单不得落库");
  });
}

test("受控扇出中任一目标缺工作区：整批拒绝，不留半批任务", LIMIT, async (t) => {
  const hub = await hubWithDevice(t, [worker("one", ["solo"]), worker("many", ["alpha", "beta"])]);
  const res = await hub.dispatch([id("one"), id("many")]);
  assert.ok(res.status >= 400 && res.status < 500, `应 4xx，实际 ${res.status}: ${JSON.stringify(res.body)}`);
  assert.equal(hub.taskCount(), 0);
});

test("受控扇出各自只有一个工作区：每个任务带自己的工作区", LIMIT, async (t) => {
  const hub = await hubWithDevice(t, [worker("a", ["wa"]), worker("b", ["wb"])]);
  const body = expectOk(await hub.dispatch([id("a"), id("b")]));
  const got = Object.fromEntries(body.tasks.map((x) => [x.to_agent_id, x.workspace]));
  assert.deepEqual(got, { [id("a")]: "wa", [id("b")]: "wb" });
});

test("受控 Worker 显式指定工作区：授权内接受、授权外拒绝", LIMIT, async (t) => {
  const hub = await hubWithDevice(t, [worker("many", ["alpha", "beta"])]);
  assert.equal(expectOk(await hub.dispatch(id("many"), { workspace: "beta" })).tasks[0].workspace, "beta");
  const res = await hub.dispatch(id("many"), { workspace: "not-granted" });
  assert.ok(res.status >= 400 && res.status < 500, `应 4xx，实际 ${res.status}`);
  assert.equal(hub.taskCount(), 1);
});

test("协作流步骤指向多工作区受控 Worker 且未指定：启动前拒绝", LIMIT, async (t) => {
  const hub = await hubWithDevice(t, [worker("many", ["alpha", "beta"])]);
  const res = await hub.api("POST", "/api/v1/workflows/runs", {
    title: "acc",
    goal_text: "synthetic",
    steps: [{ name: "s1", to: id("many"), instruction: "x" }],
  });
  assert.ok([400, 409, 422].includes(res.status), `应为派前校验错误，实际 ${res.status}: ${JSON.stringify(res.body)}`);
  assert.match(JSON.stringify(res.body), /工作区|workspace/i);
  assert.equal(hub.rt.store.listWorkflowRuns({ limit: 10 }).length, 0);
  assert.equal(hub.taskCount(), 0);
});

test("兼容：未声明 workspace_required 的 Worker 仍可省略 workspace", LIMIT, async (t) => {
  const hub = await hubWithDevice(t, [worker("legacy", ["alpha", "beta"], { metadata: {} })]);
  assert.equal(expectOk(await hub.dispatch(id("legacy"))).tasks[0].workspace || "", "");
});

// ---- 3. 空同步与同 key 恢复 ----

async function disabledWorkerWithEdge(t) {
  const list = [worker("keep", ["main"])];
  const hub = await hubWithDevice(t, list);
  expectOk(await hub.api("PATCH", `/api/v1/agents/${id("keep")}`, { note: "机主备注", enabled: false }));
  expectOk(
    await hub.api("POST", "/api/v1/schedules", {
      id: "edge-check",
      driver: "edge",
      agent_id: id("keep"),
      name: "edge check",
      every: "30m",
    })
  );
  assert.ok(hub.rt.store.getSchedule(id("keep"), "edge-check"));
  return { hub, list };
}

function assertPreserved(hub, phase) {
  const agent = hub.rt.store.getAgent(id("keep"));
  assert.ok(agent, `${phase}: Worker 记录应保留`);
  assert.equal(Boolean(agent.enabled), false, `${phase}: 停用状态应保留`);
  assert.equal(agent.note, "机主备注", `${phase}: 备注应保留`);
  assert.ok(hub.rt.store.getSchedule(id("keep"), "edge-check"), `${phase}: Edge 定时应保留`);
}

test("空同步保留停用、备注和 Edge 定时，且停止派单", LIMIT, async (t) => {
  const { hub } = await disabledWorkerWithEdge(t);
  await hub.sync([]);
  const res = await hub.dispatch(id("keep"), { workspace: "main" });
  assert.ok(res.status >= 400, `空同步后不得派单，实际 ${res.status}`);
  assert.equal(hub.taskCount(), 0);
  assertPreserved(hub, "空同步后");
});

test("空同步后同 key 恢复：不自动启用、不丢备注和 Edge", LIMIT, async (t) => {
  const { hub, list } = await disabledWorkerWithEdge(t);
  await hub.sync([]);
  await hub.sync(list.map((w) => ({ ...w, enabled: true, note: "设备上报备注" })));
  const res = await hub.dispatch(id("keep"), { workspace: "main" });
  assert.ok(res.status >= 400, `恢复后仍应停用，实际派单 ${res.status}`);
  assertPreserved(hub, "恢复后");
});

test("停用前已排队的任务：空同步再恢复后不得被认领", LIMIT, async (t) => {
  const list = [worker("keep", ["main"])];
  const hub = await hubWithDevice(t, list);
  expectOk(await hub.dispatch(id("keep"), { workspace: "main" }));
  expectOk(await hub.api("PATCH", `/api/v1/agents/${id("keep")}`, { enabled: false }));
  await hub.sync([]);
  assert.equal(expectOk(await hub.claim()).task ?? null, null, "空同步后不得认领");
  await hub.sync(list);
  assert.equal(expectOk(await hub.claim()).task ?? null, null, "恢复同 key 后停用仍应阻止认领");
});

test("启用中的 Worker 授权消失（空同步）：已排队任务不得认领，也不得新派", LIMIT, async (t) => {
  const hub = await hubWithDevice(t, [worker("keep", ["main"])]);
  const task = expectOk(await hub.dispatch(id("keep"), { workspace: "main" })).tasks[0];
  await hub.sync([]);
  assert.equal(expectOk(await hub.claim()).task ?? null, null, "授权消失后不得认领");
  assert.notEqual(hub.rt.store.getTask(task.id).state, "working");
  assert.ok((await hub.dispatch(id("keep"), { workspace: "main" })).status >= 400);
  assert.equal(hub.taskCount(), 1);
});

// ---- 4. 取消与认领 ----

test("排队任务取消后不可被认领，空同步往返也不复活", LIMIT, async (t) => {
  const list = [worker("one", ["main"])];
  const hub = await hubWithDevice(t, list);
  const task = expectOk(await hub.dispatch(id("one"), { workspace: "main" })).tasks[0];
  expectOk(await hub.api("POST", `/api/v1/tasks/${task.id}/cancel`, {}));
  assert.equal(expectOk(await hub.claim()).task ?? null, null);
  await hub.sync([]);
  await hub.sync(list);
  assert.equal(expectOk(await hub.claim()).task ?? null, null);
  assert.equal(hub.rt.store.getTask(task.id).state, "canceled");
});

test("认领后取消：旧认领轮次的完成与失败回执不得改写终态", LIMIT, async (t) => {
  const hub = await hubWithDevice(t, [worker("one", ["main"])]);
  const task = expectOk(await hub.dispatch(id("one"), { workspace: "main" })).tasks[0];
  const claimed = expectOk(await hub.claim());
  assert.equal(claimed.task?.id, task.id);
  const claimToken = claimed.task.claim_token;
  assert.ok(claimToken);
  expectOk(await hub.api("POST", `/api/v1/tasks/${task.id}/cancel`, {}));
  for (const [action, body] of [["complete", { text: "late" }], ["fail", { error: "late", retryable: true }]]) {
    await hub.api("POST", `/api/v1/tasks/${task.id}/${action}`, { ...body, claim_token: claimToken }, hub.deviceToken);
    assert.equal(hub.rt.store.getTask(task.id).state, "canceled", `迟到的 ${action} 不得改写终态`);
  }
  assert.equal(expectOk(await hub.claim()).task ?? null, null);
});

// ---- 5. 迁移与前置检查去重 ----

const items = (...ids) => JSON.stringify({ items: ids.map((x) => ({ id: x, title: `条目 ${x}` })) });

// 前置检查的网络替身：直接注入 fetch 与 DNS 解析，任何请求都不出本机。
function stubCheck(hub) {
  const net = { status: 200, body: items("item-1") };
  hub.rt.schedules.fetchFn = async () => new Response(net.body, { status: net.status });
  hub.rt.schedules.lookupFn = async () => [{ address: "93.184.216.34", family: 4 }];
  return net;
}

async function createCheckSchedule(hub) {
  expectOk(await hub.api("POST", "/api/v1/agents", { id: "checker", name: "Checker", platform: "generic-http" }));
  expectOk(
    await hub.api("POST", "/api/v1/schedules", {
      id: "watch",
      driver: "hub",
      name: "watch",
      every: "30m",
      task_template: {
        title: "watch",
        input_text: "synthetic",
        check: { type: "http", url: "https://check.example.com/items", pick: "$.items", dedup_key: "$.id" },
        steps: [{ name: "处理", agents: ["checker"] }],
      },
    })
  );
}

const trigger = (hub) => hub.api("POST", "/api/v1/schedules/watch/trigger", {});

async function cancelOpenRuns(hub) {
  for (const run of hub.rt.store.listWorkflowRuns({ limit: 20 })) {
    if (run.status !== "running") continue;
    expectOk(await hub.api("POST", `/api/v1/workflows/runs/${run.id}/cancel`, {}));
  }
}

test("前置检查请求失败不写去重标记，恢复后只派一次", LIMIT, async (t) => {
  const hub = await boot(setup(t));
  const net = stubCheck(hub);
  await createCheckSchedule(hub);
  net.status = 500;
  await trigger(hub);
  assert.equal(hub.rt.store.listTasks({ limit: 20 }).length, 0);
  net.status = 200;
  expectOk(await trigger(hub));
  assert.equal(hub.rt.store.listTasks({ limit: 20 }).length, 1);
  await cancelOpenRuns(hub);
  expectOk(await trigger(hub));
  assert.equal(hub.rt.store.listTasks({ limit: 20 }).length, 1, "同一条目不得重复派单");
});

test("检查命中但目标暂停导致派单失败：不消费条目，启用后补派一次", LIMIT, async (t) => {
  const hub = await boot(setup(t));
  stubCheck(hub);
  await createCheckSchedule(hub);
  expectOk(await hub.api("PATCH", "/api/v1/agents/checker", { enabled: false }));
  await trigger(hub);
  assert.equal(hub.rt.store.listTasks({ limit: 20 }).length, 0);
  expectOk(await hub.api("PATCH", "/api/v1/agents/checker", { enabled: true }));
  expectOk(await trigger(hub));
  assert.equal(hub.rt.store.listTasks({ limit: 20 }).length, 1);
});

test("迁移恢复后：旧任务不重放，已处理条目仍去重，新条目正常派单", LIMIT, async (t) => {
  const fixture = setup(t);
  const { root } = fixture;
  const srcDir = path.join(root, "src");
  const src = await boot(fixture, srcDir);
  stubCheck(src);
  await createCheckSchedule(src);
  expectOk(await trigger(src));
  const [oldTask] = src.rt.store.listTasks({ limit: 20 });
  assert.ok(oldTask);
  await src.stop();

  const archive = path.join(root, "backup.tar.gz");
  const destDir = path.join(root, "dest");
  await exportHubToArchive({ configDir: srcDir, outputPath: archive });
  await restoreExportArchiveToDir(archive, destDir);

  const dest = await boot(fixture, destDir);
  const net = stubCheck(dest);
  assert.equal(dest.rt.store.getTask(oldTask.id).state, "canceled");
  assert.equal(Boolean(dest.rt.store.getSchedule("__hub__", "watch").enabled), false);

  expectOk(await dest.api("PATCH", "/api/v1/agents/checker", { enabled: true }));
  assert.equal(expectOk(await dest.api("POST", "/api/v1/tasks/claim", { agent_id: "checker" })).task ?? null, null);

  const before = dest.rt.store.listTasks({ limit: 20 }).length;
  const dup = await trigger(dest);
  assert.equal(dest.rt.store.listTasks({ limit: 20 }).length, before, `迁移后 item-1 不得重复派单: ${JSON.stringify(dup.body)}`);

  await cancelOpenRuns(dest);
  net.body = items("item-1", "item-2");
  expectOk(await trigger(dest));
  assert.equal(dest.rt.store.listTasks({ limit: 20 }).length, before + 1, "新条目应派单一次");
  const claimed = expectOk(await dest.api("POST", "/api/v1/tasks/claim", { agent_id: "checker" })).task;
  assert.ok(claimed && claimed.id !== oldTask.id, "恢复后只能认领到新任务");
});
