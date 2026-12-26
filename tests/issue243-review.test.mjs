import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";

async function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), "ah-review-"));
  const config = { configDir: dir, listen: "127.0.0.1:0", withDeviceDaemon: false, env: { AH_API_TOKEN: "review-owner" } };
  let rt = await startHubRuntime(config);
  t.after(async () => {
    await rt.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const agents = ["a", "b", "c"].map((id) => rt.store.createAgent({ id, name: id, role: "worker" }));
  const owner = () => new GatewayClient(rt.url, { token: config.env.AH_API_TOKEN });
  const path = (id, action) => `/api/v1/workflows/runs/${id}/${action}`;
  return {
    owner,
    other: new GatewayClient(rt.url, { token: agents[0].token }),
    path,
    restart: async () => { await rt.stop(); rt = await startHubRuntime(config); },
    start: (steps) => owner().startWorkflow({ goal_text: "test", steps }),
    read: async (id) => (await owner().getWorkflow(id)).run,
    async review(id, i) {
      const step = (await this.read(id)).step_states[i];
      assert.equal(step.status, "waiting_confirm");
      assert.ok(step.review_ref);
      return { step_index: i, review_ref: step.review_ref };
    },
    post: (id, action, body) => owner().post(path(id, action), body),
    done(task, text = "draft") {
      const claim = rt.taskService.claimTaskById(task.id);
      rt.taskService.complete(task.id, { actorId: task.to_agent_id, claimToken: claim.claim_token, text, summary: "ok" });
    },
  };
}

const draft = { name: "draft", key: "draft", agents: ["a"], confirm_after: true };
const next = { name: "finish", agents: ["c"] };
const status = (expected) => (e) => e.status === expected;

test("#243 两台设备同时确认 A，旧请求不能放行 B，重启后 B 的原标识仍有效", async (t) => {
  const h = await sandbox(t);
  const { workflow_run: { id }, tasks } = await h.start([
    { ...draft, depends_on: [] },
    { ...draft, name: "edit", key: "edit", agents: ["b"], depends_on: [] },
    { ...next, depends_on: ["draft", "edit"] },
  ]);
  tasks.forEach((task) => h.done(task));
  const a = await h.review(id, 0);
  const b = await h.review(id, 1);
  await assert.rejects(h.post(id, "confirm", { note: "legacy" }), status(400));
  await assert.rejects(h.post(id, "confirm", { ...a, step_index: 1 }), status(409));
  await assert.rejects(h.other.post(h.path(id, "confirm"), a), status(403));
  const results = await Promise.allSettled([h.post(id, "confirm", a), h.post(id, "confirm", a)]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(results.find((r) => r.status === "rejected").reason.status, 409);
  await h.restart();
  assert.deepEqual(await h.review(id, 1), b);
  assert.equal((await h.read(id)).step_states[2].status, "pending");
  const finished = await h.post(id, "confirm", b);
  assert.equal(finished.tasks.length, 1);
  h.done(finished.tasks[0]);
  assert.equal((await h.read(id)).status, "completed");
  await assert.rejects(h.post(id, "confirm", b), status(409));
});

test("#243 修改与重复请求竞争，只派原助手一次，旧版失效，最终下游只收新版", async (t) => {
  const h = await sandbox(t);
  const { workflow_run: { id }, tasks } = await h.start([draft, next]);
  h.done(tasks[0], "first-unique");
  const v1 = await h.review(id, 0);
  const req = { ...v1, feedback: "请缩短" };
  for (const extra of [{ feedback: " " }, { agents: ["c"] }, { target_step_index: 0 }, { force: false }]) {
    await assert.rejects(h.post(id, "revise", { ...req, ...extra }), status(400));
  }
  await assert.rejects(h.other.post(h.path(id, "revise"), req), status(403));
  const results = await Promise.allSettled([h.post(id, "revise", req), h.post(id, "revise", req)]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(results.find((r) => r.status === "rejected").reason.status, 409);
  const [revision] = results.find((r) => r.status === "fulfilled").value.tasks;
  assert.equal(revision.to_agent_id, "a");
  assert.match(revision.input_text, /first-unique/);
  assert.match(revision.input_text, /请缩短/);
  h.done(revision, "second-unique");
  const v2 = await h.review(id, 0);
  assert.notEqual(v2.review_ref, v1.review_ref);
  await assert.rejects(h.post(id, "confirm", v1), status(409));
  await assert.rejects(h.post(id, "revise", req), status(409));
  const run = await h.read(id);
  assert.deepEqual(run.step_states[0].all_task_ids, [tasks[0].id, revision.id]);
  assert.equal(run.step_states[1].status, "pending");
  const r = await h.post(id, "confirm", v2);
  assert.equal(r.tasks.length, 1);
  assert.match(r.tasks[0].input_text, /second-unique/);
  assert.doesNotMatch(r.tasks[0].input_text, /first-unique/);
});

test("#243 规则异常手动放行不会隐式批准草稿", async (t) => {
  const h = await sandbox(t);
  const { workflow_run: { id }, tasks } = await h.start([
    { ...draft, gate_rule: { source: "text", op: "contains", value: "approved", on_false: "pause" } }, next,
  ]);
  h.done(tasks[0]);
  assert.equal((await h.read(id)).status, "paused_error");
  await h.post(id, "skip", { note: "仅解除异常" });
  const ref = await h.review(id, 0);
  assert.equal((await h.read(id)).step_states[1].status, "pending");
  assert.equal((await h.post(id, "confirm", ref)).tasks.length, 1);
});

test("#243 旧补丁混入有效步骤也必须拒绝，不能静默多派单", async (t) => {
  const h = await sandbox(t);
  for (const [k, v] of Object.entries({
    playbook_id: "", skip_steps: ["draft"], step_agents: null, instruction_overrides: {},
    confirm_overrides: {}, skip_confirm: false,
  })) {
    await assert.rejects(h.owner().startWorkflow({ goal_text: "test", steps: [draft], [k]: v }), status(400));
  }
  assert.deepEqual((await h.owner().listWorkflows()).runs, []);
});

test("#243 任务记录与首页共用同一交付版本，确认和修改竞争只允许一次派发", async (t) => {
  const h = await sandbox(t);
  const { workflow_run: { id, context_id }, tasks } = await h.start([draft, next]);
  h.done(tasks[0]);
  const ref = await h.review(id, 0);
  const { thread } = await h.owner().get("/api/v1/threads/" + context_id);
  assert.equal(thread.workflow_run.step_states[0].review_ref, ref.review_ref);
  const results = await Promise.allSettled([
    h.post(id, "revise", { ...ref, feedback: "补充依据" }),
    h.post(id, "confirm", ref),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(results.find((r) => r.status === "rejected").reason.status, 409);
  const run = await h.read(id);
  assert.equal(run.step_states.flatMap((s) => s.all_task_ids || s.task_ids || []).length, 2);
});

test("#244 等待期间另一分支已完成，修改并确认后恢复派单，重启不重复派发", async (t) => {
  const h = await sandbox(t);
  const { workflow_run: { id }, tasks } = await h.start([
    { ...draft, depends_on: [] },
    { key: "research", name: "research", agents: ["b"], depends_on: [] },
    { ...next, depends_on: ["research"] },
  ]);
  h.done(tasks[0]);
  h.done(tasks[1], "research complete");
  const revision = await h.post(id, "revise", { ...await h.review(id, 0), feedback: "补充来源" });
  assert.deepEqual(revision.tasks.map((task) => task.to_agent_id), ["a"]);
  h.done(revision.tasks[0]);
  const result = await h.post(id, "confirm", await h.review(id, 0));
  assert.deepEqual(result.tasks.map((task) => task.to_agent_id), ["c"]);
  assert.match(result.tasks[0].input_text, /research complete/);
  await h.restart();
  assert.deepEqual((await h.read(id)).step_states[2].task_ids, [result.tasks[0].id]);
});
