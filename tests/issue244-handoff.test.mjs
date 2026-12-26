import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { classifyTaskCategory } from "../src/core/telemetry.mjs";

async function makeHub(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-issue244-"));
  const ownerToken = "issue244-owner-token";
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: { AH_API_TOKEN: ownerToken },
  });
  t.after(async () => {
    try {
      await rt.stop();
    } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const owner = new GatewayClient(rt.url, { token: ownerToken });
  const completeTask = (
    task,
    { text = "", summary = "", data = undefined, transfer = undefined, attachments = undefined } = {}
  ) => {
    const claim = rt.taskService.claimTaskById(task.id);
    return rt.taskService.complete(task.id, {
      actorId: task.to_agent_id,
      claimToken: claim.claim_token,
      text,
      summary,
      ...(data !== undefined ? { data } : {}),
      ...(transfer !== undefined ? { transfer } : {}),
      ...(attachments !== undefined ? { attachments } : {}),
    });
  };
  const failTask = (task, error = "boom") => {
    const claim = rt.taskService.claimTaskById(task.id);
    return rt.taskService.fail(task.id, {
      actorId: task.to_agent_id,
      claimToken: claim.claim_token,
      error,
      retryable: false,
    });
  };
  const getRun = async (id) => (await owner.getWorkflow(id)).run;
  const countBlobs = () => {
    const blobsDir = path.join(dir, "files", "blobs");
    return fs.existsSync(blobsDir) ? fs.readdirSync(blobsDir).length : 0;
  };
  const readBlobById = (fileId) => {
    const res = rt.fileStore.readBuffer(fileId);
    assert.ok(res?.buffer, `blob should exist for ${fileId}`);
    return res.buffer.toString("utf8");
  };

  return { dir, rt, owner, completeTask, failTask, getRun, countBlobs, readBlobById };
}

test("issue244 P1-2: skip note 在空确认时保留，双意见并存时保序且传递至直接下游与 L1，锁外长文暂存被复用", async (t) => {
  const h = await makeHub(t);
  const { rt, owner } = h;
  rt.store.createAgent({ id: "b1", name: "B1", role: "worker" });
  rt.store.createAgent({ id: "b2", name: "B2", role: "worker" });
  rt.store.createAgent({ id: "c", name: "C", role: "worker" });
  rt.store.createAgent({ id: "d", name: "D", role: "worker" });

  // 1) 空确认（纯空白）保留 skip note，同时验证 >6000 字上游产出走锁外 stageBlob 且锁内不调 fileStore.put
  const s1 = await owner.startWorkflow({
    goal_text: "empty confirm preserves skip note",
    steps: [
      { key: "sb", name: "Step B", agents: ["b1", "b2"], confirm_after: true },
      { key: "sc", name: "Step C", agents: ["c"] },
      { key: "sd", name: "Step D", agents: ["d"] },
    ],
  });
  const longB1 = `B1-LONG-BODY-${"L".repeat(6500)}`;
  h.completeTask(s1.tasks.find((x) => x.to_agent_id === "b1"), { text: longB1, summary: "b1 done" });
  h.failTask(s1.tasks.find((x) => x.to_agent_id === "b2"), "B2 crashed");

  const skip1 = await owner.post(`/api/v1/workflows/runs/${s1.workflow_run.id}/skip`, {
    note: "忽略 B2 故障",
  });
  assert.equal(skip1.workflow_run.status, "waiting_confirm");
  assert.equal(skip1.workflow_run.step_states[0].confirm_note, "忽略 B2 故障");

  let stagedOutsideLock = 0;
  let putInsideLock = 0;
  const origStage = rt.fileStore.stageBlob.bind(rt.fileStore);
  const origPut = rt.fileStore.put.bind(rt.fileStore);
  rt.fileStore.stageBlob = (...args) => {
    if (rt.store._txDepth === 0) stagedOutsideLock += 1;
    return origStage(...args);
  };
  rt.fileStore.put = (...args) => {
    if (rt.store._txDepth > 0) putInsideLock += 1;
    return origPut(...args);
  };

  const conf1 = await owner.post(`/api/v1/workflows/runs/${s1.workflow_run.id}/confirm`, {
    step_index: 0,
    review_ref: skip1.workflow_run.step_states[0].review_ref,
    note: "   ",
  });
  rt.fileStore.stageBlob = origStage;
  rt.fileStore.put = origPut;

  assert.equal(stagedOutsideLock, 1, "confirmStep 应在锁外预暂存长交接附件");
  assert.equal(putInsideLock, 0, "锁内不应回退执行同步 fileStore.put");
  assert.equal(conf1.workflow_run.step_states[0].confirm_note, "忽略 B2 故障");
  assert.match(conf1.tasks[0].input_text, /【机主确认补充说明】\n忽略 B2 故障/);
  assert.ok(conf1.tasks[0].attachments.some((a) => a.name === "step_1_handoff.md"));

  h.completeTask(conf1.tasks[0], { text: "C done", summary: "c ok" });
  const stepDTasks = rt.store.listTasks({ run_id: s1.workflow_run.id, step_index: 2 });
  assert.equal(stepDTasks.length, 1);
  assert.match(stepDTasks[0].input_text, /【前置已确认决策与关键背景（L1）】[\s\S]*忽略 B2 故障/);

  // 2) skip note 与 confirm note 均存在且不同 -> 两条都保留且按跳过在前、确认在后顺序标注
  const s2 = await owner.startWorkflow({
    goal_text: "both skip and confirm notes preserved in order",
    steps: [
      { key: "sb", name: "Step B", agents: ["b1", "b2"], confirm_after: true },
      { key: "sc", name: "Step C", agents: ["c"] },
      { key: "sd", name: "Step D", agents: ["d"] },
    ],
  });
  h.completeTask(s2.tasks.find((x) => x.to_agent_id === "b1"), { text: "B1 ok", summary: "ok" });
  h.failTask(s2.tasks.find((x) => x.to_agent_id === "b2"), "B2 timeout");
  const skip2 = await owner.post(`/api/v1/workflows/runs/${s2.workflow_run.id}/skip`, {
    note: "忽略 B2 超时",
  });
  const conf2 = await owner.post(`/api/v1/workflows/runs/${s2.workflow_run.id}/confirm`, {
    step_index: 0,
    review_ref: skip2.workflow_run.step_states[0].review_ref,
    note: "请重点核查 B1 数据",
  });
  const expectedMerged = "跳过说明：忽略 B2 超时\n确认备注：请重点核查 B1 数据";
  assert.equal(conf2.workflow_run.step_states[0].confirm_note, expectedMerged);
  assert.match(conf2.tasks[0].input_text, /【机主确认补充说明】\n跳过说明：忽略 B2 超时\n确认备注：请重点核查 B1 数据/);
  assert.ok(
    conf2.tasks[0].input_text.indexOf("忽略 B2 超时") < conf2.tasks[0].input_text.indexOf("请重点核查 B1 数据")
  );
  h.completeTask(conf2.tasks[0], { text: "C2 done", summary: "c2 ok" });
  const stepD2 = rt.store.listTasks({ run_id: s2.workflow_run.id, step_index: 2 })[0];
  assert.match(stepD2.input_text, /跳过说明：忽略 B2 超时 确认备注：请重点核查 B1 数据/);

  // 3) 两条意见内容完全相同时去重，不重复拼接
  const s3 = await owner.startWorkflow({
    goal_text: "identical skip and confirm notes deduplicated",
    steps: [{ key: "sb", name: "Step B", agents: ["b1", "b2"], confirm_after: true }],
  });
  h.completeTask(s3.tasks.find((x) => x.to_agent_id === "b1"), { text: "B1 ok", summary: "ok" });
  h.failTask(s3.tasks.find((x) => x.to_agent_id === "b2"), "B2 err");
  const skip3 = await owner.post(`/api/v1/workflows/runs/${s3.workflow_run.id}/skip`, { note: "保留 B1 结果" });
  const conf3 = await owner.post(`/api/v1/workflows/runs/${s3.workflow_run.id}/confirm`, {
    step_index: 0,
    review_ref: skip3.workflow_run.step_states[0].review_ref,
    note: "保留 B1 结果",
  });
  assert.equal(conf3.workflow_run.step_states[0].confirm_note, "保留 B1 结果");
});

test("issue244 P1-2: skip 后中间 revise 失败回滚保留 skip note，成功进入新一轮则清空旧轮跳过备注", async (t) => {
  const h = await makeHub(t);
  const { rt, owner } = h;
  rt.store.createAgent({ id: "w1", name: "W1", role: "worker" });
  rt.store.createAgent({ id: "w2", name: "W2", role: "worker" });

  const s = await owner.startWorkflow({
    goal_text: "skip then revise then confirm",
    steps: [
      {
        key: "draft",
        name: "Draft",
        agents: ["w1"],
        confirm_after: true,
        gate_rule: { source: "text", op: "contains", value: "approved", on_false: "pause" },
      },
      { key: "next", name: "Next", agents: ["w2"] },
    ],
  });
  h.completeTask(s.tasks[0], { text: "v1 without marker", summary: "v1" });
  assert.equal((await h.getRun(s.workflow_run.id)).status, "paused_error");

  const skipped1 = await owner.post(`/api/v1/workflows/runs/${s.workflow_run.id}/skip`, {
    note: "第一轮人工放行",
  });
  const ref1 = skipped1.workflow_run.step_states[0].review_ref;
  assert.equal(skipped1.workflow_run.step_states[0].confirm_note, "第一轮人工放行");

  // 失败的 revise（原助手已暂停）不会破坏原稿 waiting_confirm 与 skip note
  rt.store.updateAgent("w1", { enabled: false });
  await assert.rejects(
    owner.post(`/api/v1/workflows/runs/${s.workflow_run.id}/revise`, {
      step_index: 0,
      review_ref: ref1,
      feedback: "补 marker",
    }),
    (e) => e.status === 409 && e.code === "revise_agent_unavailable"
  );
  assert.equal((await h.getRun(s.workflow_run.id)).step_states[0].confirm_note, "第一轮人工放行");

  // 恢复原助手并成功 revise 到第 2 轮：旧轮 skip note 不得泄漏到第 2 轮及下游
  rt.store.updateAgent("w1", { enabled: true });
  const rev2 = await owner.post(`/api/v1/workflows/runs/${s.workflow_run.id}/revise`, {
    step_index: 0,
    review_ref: ref1,
    feedback: "补 approved 标记",
  });
  assert.equal(rev2.workflow_run.step_states[0].confirm_note, "");
  h.completeTask(rev2.tasks[0], { text: "v2 approved", summary: "v2" });
  const run2 = await h.getRun(s.workflow_run.id);
  const conf2 = await owner.post(`/api/v1/workflows/runs/${s.workflow_run.id}/confirm`, {
    step_index: 0,
    review_ref: run2.step_states[0].review_ref,
    note: "",
  });
  assert.equal(conf2.workflow_run.step_states[0].confirm_note, "");
  assert.doesNotMatch(conf2.tasks[0].input_text, /第一轮人工放行/);

  // 第 2 轮若再次门控暂停并写入新 skip note，随后空确认应保留第 2 轮新备注（不带第 1 轮旧备注）
  const s2 = await owner.startWorkflow({
    goal_text: "round 2 skipped again",
    steps: [
      {
        key: "draft",
        name: "Draft",
        agents: ["w1"],
        confirm_after: true,
        gate_rule: { source: "text", op: "contains", value: "approved", on_false: "pause" },
      },
      { key: "next", name: "Next", agents: ["w2"] },
    ],
  });
  h.completeTask(s2.tasks[0], { text: "r1 bad", summary: "r1" });
  const sk1 = await owner.post(`/api/v1/workflows/runs/${s2.workflow_run.id}/skip`, { note: "旧轮跳过说明" });
  const r2 = await owner.post(`/api/v1/workflows/runs/${s2.workflow_run.id}/revise`, {
    step_index: 0,
    review_ref: sk1.workflow_run.step_states[0].review_ref,
    feedback: "再试一次",
  });
  h.completeTask(r2.tasks[0], { text: "r2 still bad", summary: "r2" });
  assert.equal((await h.getRun(s2.workflow_run.id)).status, "paused_error");
  const sk2 = await owner.post(`/api/v1/workflows/runs/${s2.workflow_run.id}/skip`, { note: "新轮跳过说明" });
  const confR2 = await owner.post(`/api/v1/workflows/runs/${s2.workflow_run.id}/confirm`, {
    step_index: 0,
    review_ref: sk2.workflow_run.step_states[0].review_ref,
    note: "",
  });
  assert.equal(confR2.workflow_run.step_states[0].confirm_note, "新轮跳过说明");
  assert.match(confR2.tasks[0].input_text, /新轮跳过说明/);
  assert.doesNotMatch(confR2.tasks[0].input_text, /旧轮跳过说明/);
});

test("issue244 P2-1: reviseStep 传递纯 receipt.data（含 summary 无 text、标量、元数据过滤、transfer），保留 schema/附件/权限", async (t) => {
  const h = await makeHub(t);
  const { rt, owner } = h;
  const writer = rt.store.createAgent({ id: "writer", name: "Writer", role: "worker" });
  rt.store.createAgent({ id: "editor", name: "Editor", role: "worker" });
  const writerClient = new GatewayClient(rt.url, { token: writer.token });

  const initFile = rt.fileStore.put({
    buffer: Buffer.from("source material"),
    name: "source.txt",
    mime: "text/plain",
    ownerNode: "owner",
  });
  const foreignTask = (await owner.dispatchTask({ to: "writer", input_text: "other ctx" })).tasks[0];
  const foreignFile = rt.fileStore.put({
    buffer: Buffer.from("secret other context"),
    name: "foreign.txt",
    mime: "text/plain",
    ownerNode: "owner",
    taskId: foreignTask.id,
  });
  h.completeTask(foreignTask, { text: "foreign done", summary: "foreign done" });

  const schema = {
    type: "object",
    required: ["headline", "body"],
    properties: { headline: { type: "string" }, body: { type: "string" } },
  };
  const s = await owner.startWorkflow({
    goal_text: "structured draft revision",
    attachments: [{ id: initFile.id, uri: initFile.uri, name: initFile.name }],
    steps: [
      { key: "draft", name: "起草", agents: ["writer"], confirm_after: true, params: { receipt_schema: schema } },
      { key: "format", name: "排版", agents: ["editor"] },
    ],
  });
  h.completeTask(s.tasks[0], {
    text: "",
    summary: "draft v1",
    data: { headline: "H1-UNIQUE-DATA", body: "BODY-V1-DATA" },
    attachments: [{ id: foreignFile.id, uri: foreignFile.uri, name: foreignFile.name }],
  });
  const ref = (await h.getRun(s.workflow_run.id)).step_states[0].review_ref;

  // 权限边界保持不变：非机主不可调用 revise
  await assert.rejects(
    writerClient.post(`/api/v1/workflows/runs/${s.workflow_run.id}/revise`, {
      step_index: 0,
      review_ref: ref,
      feedback: "越权修改",
    }),
    (e) => e.status === 403
  );

  const rev = await owner.post(`/api/v1/workflows/runs/${s.workflow_run.id}/revise`, {
    step_index: 0,
    review_ref: ref,
    feedback: "把标题改得更有力量",
  });
  const revInput = rev.tasks[0].input_text;
  assert.match(revInput, /draft v1/, "无 text 有 summary 时仍保留 summary");
  assert.match(revInput, /"headline": "H1-UNIQUE-DATA"/, "必须传递纯 receipt.data 字段");
  assert.match(revInput, /"body": "BODY-V1-DATA"/);
  assert.deepEqual(rev.tasks[0].params.receipt_schema, schema, "必须保留 receipt_schema");
  assert.ok(rev.tasks[0].attachments.some((a) => a.name === "source.txt"), "必须保留合法初始附件");
  assert.ok(!rev.tasks[0].attachments.some((a) => a.name === "foreign.txt"), "必须继续拦截异上下文附件");

  // 确认推进下游时保持既有行为（不改动非 revise 流程）
  h.completeTask(rev.tasks[0], {
    text: "",
    summary: "draft v2 summary only",
    data: { headline: "H2-DATA-NOT-IN-UPSTREAM", body: "B2" },
  });
  const ref2 = (await h.getRun(s.workflow_run.id)).step_states[0].review_ref;
  const conf = await owner.post(`/api/v1/workflows/runs/${s.workflow_run.id}/confirm`, {
    step_index: 0,
    review_ref: ref2,
  });
  assert.match(conf.tasks[0].input_text, /draft v2 summary only/);
  assert.doesNotMatch(conf.tasks[0].input_text, /H2-DATA-NOT-IN-UPSTREAM/);

  const mixed = await owner.startWorkflow({
    goal_text: "mixed delivery",
    steps: [{ name: "草稿", agents: ["writer"], confirm_after: true, params: { receipt_schema: schema } }],
  });
  h.completeTask(mixed.tasks[0], { text: "详见结构化结果", data: { headline: "mixed-title", body: "mixed-body" } });
  const mixedId = mixed.workflow_run.id;
  const mixedRevision = await owner.post(`/api/v1/workflows/runs/${mixedId}/revise`, {
    step_index: 0, review_ref: (await h.getRun(mixedId)).step_states[0].review_ref, feedback: "修改标题",
  });
  assert.match(mixedRevision.tasks[0].input_text, /详见结构化结果/);
  assert.match(mixedRevision.tasks[0].input_text, /mixed-body/);

  // 标量根 receipt_schema（data=false，无 text/summary）
  const sBool = await owner.startWorkflow({
    goal_text: "scalar bool schema revise",
    steps: [{ key: "check", name: "判定", agents: ["writer"], confirm_after: true, params: { receipt_schema: { type: "boolean" } } }],
  });
  h.completeTask(sBool.tasks[0], { text: "", summary: "", data: false });
  const refBool = (await h.getRun(sBool.workflow_run.id)).step_states[0].review_ref;
  const revBool = await owner.post(`/api/v1/workflows/runs/${sBool.workflow_run.id}/revise`, {
    step_index: 0,
    review_ref: refBool,
    feedback: "请复核",
  });
  assert.match(revBool.tasks[0].input_text, /结构化回执数据（receipt\.data）：\nfalse/);
  assert.deepEqual(revBool.tasks[0].params.receipt_schema, { type: "boolean" });

  // 未声明 receipt_schema 时剔除运行元数据键；仅有元数据键时不泄露
  const sMeta = await owner.startWorkflow({
    goal_text: "strip runtime metadata keys",
    steps: [{ key: "draft", name: "草稿", agents: ["writer"], confirm_after: true }],
  });
  h.completeTask(sMeta.tasks[0], {
    text: "",
    summary: "biz summary",
    data: { worker_key: "codex", session_id: "sess-secret-1", headline: "BizTitle" },
  });
  const refMeta = (await h.getRun(sMeta.workflow_run.id)).step_states[0].review_ref;
  const revMeta = await owner.post(`/api/v1/workflows/runs/${sMeta.workflow_run.id}/revise`, {
    step_index: 0,
    review_ref: refMeta,
    feedback: "优化表述",
  });
  assert.match(revMeta.tasks[0].input_text, /BizTitle/);
  assert.doesNotMatch(revMeta.tasks[0].input_text, /sess-secret-1|worker_key/);

  const sMetaOnly = await owner.startWorkflow({
    goal_text: "meta only receipt data",
    steps: [{ key: "draft", name: "草稿", agents: ["writer"], confirm_after: true }],
  });
  h.completeTask(sMetaOnly.tasks[0], {
    text: "",
    summary: "meta-only summary",
    data: { worker_key: "codex", session_id: "sess-secret-2" },
  });
  const refMetaOnly = (await h.getRun(sMetaOnly.workflow_run.id)).step_states[0].review_ref;
  const revMetaOnly = await owner.post(`/api/v1/workflows/runs/${sMetaOnly.workflow_run.id}/revise`, {
    step_index: 0,
    review_ref: refMetaOnly,
    feedback: "补充正文",
  });
  assert.match(revMetaOnly.tasks[0].input_text, /meta-only summary/);
  assert.doesNotMatch(revMetaOnly.tasks[0].input_text, /结构化回执数据|sess-secret-2|worker_key/);

  // 含 transfer 且无 text 时也必须携带纯 receipt.data
  const sTrans = await owner.startWorkflow({
    goal_text: "transfer plus data revise",
    steps: [{ key: "draft", name: "草稿", agents: ["writer"], confirm_after: true, params: { receipt_schema: schema } }],
  });
  h.completeTask(sTrans.tasks[0], {
    text: "",
    summary: "transfer v1",
    data: { headline: "TRANSFER-DATA-H1", body: "TRANSFER-DATA-BODY" },
    transfer: { decisions: ["采用方案甲"] },
  });
  const refTrans = (await h.getRun(sTrans.workflow_run.id)).step_states[0].review_ref;
  const revTrans = await owner.post(`/api/v1/workflows/runs/${sTrans.workflow_run.id}/revise`, {
    step_index: 0,
    review_ref: refTrans,
    feedback: "完善细节",
  });
  assert.match(revTrans.tasks[0].input_text, /采用方案甲/);
  assert.match(revTrans.tasks[0].input_text, /TRANSFER-DATA-H1/);
});

test("issue244 P2-1: 长 receipt.data JSON 在 revise 时走锁外暂存与既有附件机制，失败不遗留孤儿 blob", async (t) => {
  const h = await makeHub(t);
  const { rt, owner } = h;
  rt.store.createAgent({ id: "writer", name: "Writer", role: "worker" });

  const schema = {
    type: "object",
    required: ["headline", "body"],
    properties: { headline: { type: "string" }, body: { type: "string" } },
  };
  const s = await owner.startWorkflow({
    goal_text: "long json revise handoff",
    steps: [{ key: "draft", name: "起草", agents: ["writer"], confirm_after: true, params: { receipt_schema: schema } }],
  });
  const longBody = `JSON-LONG-${"J".repeat(7500)}`;
  h.completeTask(s.tasks[0], {
    text: "",
    summary: "long json v1",
    data: { headline: "LONG-JSON-HEAD", body: longBody },
  });
  const ref = (await h.getRun(s.workflow_run.id)).step_states[0].review_ref;

  // 1) 失败时锁外暂存必须被回收，零孤儿 blob
  const blobsBeforeFail = h.countBlobs();
  rt.store.updateAgent("writer", { enabled: false });
  await assert.rejects(
    owner.post(`/api/v1/workflows/runs/${s.workflow_run.id}/revise`, {
      step_index: 0,
      review_ref: ref,
      feedback: "失败回滚测试",
    }),
    (e) => e.status === 409 && e.code === "revise_agent_unavailable"
  );
  assert.equal(h.countBlobs(), blobsBeforeFail, "revise 失败不得遗留磁盘孤儿 blob");

  // 2) 正常修改时应复用锁外 stageBlob，锁内零 fileStore.put，完整 JSON 写入 review_feedback_*.md
  rt.store.updateAgent("writer", { enabled: true });
  let stagedOutsideLock = 0;
  let putInsideLock = 0;
  const origStage = rt.fileStore.stageBlob.bind(rt.fileStore);
  const origPut = rt.fileStore.put.bind(rt.fileStore);
  rt.fileStore.stageBlob = (...args) => {
    if (rt.store._txDepth === 0) stagedOutsideLock += 1;
    return origStage(...args);
  };
  rt.fileStore.put = (...args) => {
    if (rt.store._txDepth > 0) putInsideLock += 1;
    return origPut(...args);
  };
  const rev = await owner.post(`/api/v1/workflows/runs/${s.workflow_run.id}/revise`, {
    step_index: 0,
    review_ref: ref,
    feedback: "精简段落",
  });
  rt.fileStore.stageBlob = origStage;
  rt.fileStore.put = origPut;

  assert.equal(stagedOutsideLock, 1, "reviseStep 应在锁外预暂存长 JSON 原稿");
  assert.equal(putInsideLock, 0, "锁内应复用预暂存 blob，不得重复执行 fileStore.put");
  const handoffAtt = rev.tasks[0].attachments.find((a) => /^review_feedback_[a-z0-9]+\.md$/.test(a.name));
  assert.ok(handoffAtt, "长 JSON 必须通过既有 review_feedback_*.md 附件机制交接");
  const blobContent = h.readBlobById(handoffAtt.id);
  assert.match(blobContent, /long json v1/);
  assert.ok(blobContent.includes(longBody), "附件必须保留完整长 JSON 内容");
  assert.deepEqual(rev.tasks[0].params.receipt_schema, schema);

  // 3) 超出 maxPerTask(12000) 的超大 JSON 仍可从交接附件完整解析
  const hugeBody = `HUGE-${"H".repeat(13000)}`;
  h.completeTask(rev.tasks[0], {
    text: "",
    summary: "huge json v2",
    data: { headline: "HUGE-JSON-HEAD", body: hugeBody },
  });
  const ref2 = (await h.getRun(s.workflow_run.id)).step_states[0].review_ref;
  const rev2 = await owner.post(`/api/v1/workflows/runs/${s.workflow_run.id}/revise`, {
    step_index: 0,
    review_ref: ref2,
    feedback: "继续压缩",
  });
  const hugeAtt = rev2.tasks[0].attachments.find(
    (a) => a.id !== handoffAtt.id && /^review_feedback_[a-z0-9]+\.md$/.test(a.name)
  );
  assert.ok(hugeAtt);
  const hugeBlob = h.readBlobById(hugeAtt.id);
  const json = hugeBlob.split("结构化回执数据（receipt.data）：\n")[1];
  assert.deepEqual(JSON.parse(json), { headline: "HUGE-JSON-HEAD", body: hugeBody });
});

test("issue244 P2-2: obsolete_workflow_task 文案与遥测标题剥离正则同步更新", async (t) => {
  const h = await makeHub(t);
  const { rt, owner } = h;
  rt.store.createAgent({ id: "w1", name: "W1", role: "worker" });
  rt.store.createAgent({ id: "w2", name: "W2", role: "worker" });

  const s = await owner.startWorkflow({
    goal_text: "obsolete workflow task hint check",
    steps: [{ key: "p", name: "P", agents: ["w1", "w2"], confirm_after: true }],
  });
  h.completeTask(s.tasks[0], { text: "ok", summary: "ok" });
  h.failTask(s.tasks[1], "fail");
  await owner.post(`/api/v1/workflows/runs/${s.workflow_run.id}/skip`, {});

  assert.throws(
    () => rt.taskService.retryTask(s.tasks[1].id, { fromNode: "owner", actor: { kind: "owner", id: "owner" } }),
    (err) => {
      assert.equal(err.statusCode, 409);
      assert.equal(err.code, "obsolete_workflow_task");
      assert.match(err.message, /提出修改意见/);
      assert.doesNotMatch(err.message, /退回修改/);
      return true;
    }
  );

  assert.equal(
    classifyTaskCategory({
      title: "竞品调研 (第2轮)",
      input_text:
        "【协作总目标】\n调研 AI 工具市场格局\n\n【机主修改意见】\n请补充 Playwright 浏览器自动化与 code review 对比",
    }),
    "research",
    "【机主修改意见】中的 Playwright/code review 不得劫持任务分类"
  );
  assert.equal(
    classifyTaskCategory({
      title: "行业报告 (第2轮)",
      input_text:
        "【协作总目标】\n撰写行业分析报告\n\n【本轮待修改原稿（第 1 轮）】\n初稿提到了 Playwright 与 code review",
    }),
    "research",
    "【本轮待修改原稿】中的 Playwright/code review 不得劫持任务分类"
  );
  assert.equal(
    classifyTaskCategory({
      title: "历史报告 (第2轮)",
      input_text:
        "【协作总目标】\n撰写历史分析报告\n\n【退回修改意见】\n初稿提到了 Playwright 与 code review",
    }),
    "research",
    "旧标题【退回修改意见】应保持兼容"
  );
});
