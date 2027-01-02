import { pairTestDevice } from "./pair-fixture.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import {
  changedDeviceSyncedFields,
  isRemoteDeviceWorker,
  readonlyFieldsFor,
} from "../src/core/device-sync-fields.mjs";

test("设备同步字段判定: 远端 device-worker 只读，本机与云端 Agent 不受限，hubDeviceId 为空按远端处理", () => {
  const remote = { kind: "device-worker", device_id: "workstation" };
  const local = { kind: "device-worker", device_id: "hub-mac" };
  const cloud = { kind: "cloud", device_id: "" };

  assert.equal(isRemoteDeviceWorker(remote, "hub-mac"), true);
  assert.equal(isRemoteDeviceWorker(local, "hub-mac"), false);
  assert.equal(isRemoteDeviceWorker(cloud, "hub-mac"), false);
  assert.equal(isRemoteDeviceWorker(local, ""), true, "hubDeviceId 为空时 fail-closed 视为远端");

  assert.deepEqual(readonlyFieldsFor(remote, "hub-mac"), ["name", "summary", "role", "approval_policy"]);
  assert.deepEqual(readonlyFieldsFor(local, "hub-mac"), []);
  assert.deepEqual(readonlyFieldsFor(cloud, "hub-mac"), []);
});

test("设备同步字段变更: 同值（含空白）视为 no-op，skills 变更已停用返回空数组", () => {
  const existing = { name: "Claude", summary: "重构", skills: ["coding", "tests"], role: "worker", approval_policy: "never", note: "x" };
  assert.deepEqual(changedDeviceSyncedFields(existing, { name: " Claude ", skills: ["coding", "tests"] }), []);
  assert.deepEqual(changedDeviceSyncedFields(existing, { summary: null }), ["summary"]);
  assert.deepEqual(changedDeviceSyncedFields(existing, { approval_policy: "always", note: "y" }), ["approval_policy"]);
  assert.deepEqual(changedDeviceSyncedFields(existing, { skills: ["coding"] }), []);
  assert.deepEqual(changedDeviceSyncedFields(existing, { default_model: "m1", enabled: false }), []);
});

test("远端 device-worker PATCH: 同步字段实质变更返回 409 且不落库，同值与中台字段可保存", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-readonly-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "ro_owner_tok" },
    withDeviceDaemon: false,
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "ro_owner_tok" });
    const devCreated = await pairTestDevice(owner, { id: "workstation", name: "工作站", max_concurrent: 2 });
    const devClient = new GatewayClient(rt.url, { token: devCreated.token });
    await devClient.syncDevice("workstation", [
      { key: "claude", name: "Claude CLI", summary: "代码重构", skills: ["coding"] },
    ]);
    const agentId = "workstation--claude";
    const patchAgent = (body) =>
      fetch(`${rt.url}/api/v1/agents/${agentId}`, {
        method: "PATCH",
        headers: { Authorization: "Bearer ro_owner_tok", "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    const list = await owner.get("/api/v1/agents");
    const listed = list.agents.find((a) => a.id === agentId);
    assert.deepEqual(listed.readonly_fields, ["name", "summary", "role", "approval_policy"]);
    assert.deepEqual(listed.skills, []);

    // 实质变更同步字段 -> 409，且中台库不变
    const conflict = await patchAgent({ name: "被改名", note: "备注" });
    assert.equal(conflict.status, 409);
    const conflictBody = await conflict.json();
    assert.deepEqual(conflictBody.readonly_fields, ["name"]);
    const afterConflict = (await owner.get(`/api/v1/agents/${agentId}`)).agent;
    assert.equal(afterConflict.name, "Claude CLI");
    assert.equal(afterConflict.note, "", "混合提交被整体拒绝，中台字段也不应写入");

    // 同值全量 PATCH（旧前端行为，含不同 skills）放行且忽略 skills
    const noop = await patchAgent({ name: "Claude CLI", summary: "代码重构", skills: ["different", "tags"], role: "worker", approval_policy: "never", default_model: "" });
    assert.equal(noop.status, 200);
    const afterNoop = (await owner.get(`/api/v1/agents/${agentId}`)).agent;
    assert.deepEqual(afterNoop.skills, []);
    const rawRow = rt.store.db.prepare("SELECT skills_json FROM agents WHERE id = ?").get(agentId);
    assert.equal(rawRow.skills_json, "[]");

    // 单独修改中台字段成功
    const mid = await patchAgent({ note: "只在中台", default_model: "" });
    assert.equal(mid.status, 200);
    assert.equal((await owner.get(`/api/v1/agents/${agentId}`)).agent.note, "只在中台");

    // 设备再次同步后，中台字段保留
    await devClient.syncDevice("workstation", [
      { key: "claude", name: "Claude CLI", summary: "代码重构", skills: ["coding"] },
    ]);
    assert.equal((await owner.get(`/api/v1/agents/${agentId}`)).agent.note, "只在中台");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
