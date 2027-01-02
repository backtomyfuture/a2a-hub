import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HubStore } from "../src/store/hub-store.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { saveConfigJson, saveWorkersJson, writeLockedAppEnvVars, loadAppEnv } from "../src/core/config.mjs";
import { grantDeviceWorker, revokeDeviceLocal, disableDeviceLocal } from "../src/core/device-grants.mjs";
import { pairTestDevice } from "./pair-fixture.mjs";

const logger = { info() {}, warn() {}, error() {}, log() {} };
function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ah-upgrade-"));
  const configDir = path.join(root, "hub");
  fs.mkdirSync(configDir);
  let rt;
  t.after(async () => { await rt?.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, configDir, async start(withDeviceDaemon = false) {
    await rt?.stop();
    rt = await startHubRuntime({ configDir, listen: "127.0.0.1:0", withDeviceDaemon, logger, env: {} });
    return rt;
  } };
}

test("旧库升级只备份一次，重绑保留 ID、备注和暂停状态，重启后新凭据继续有效", async (t) => {
  const { configDir, start } = setup(t);
  const legacy = new HubStore(path.join(configDir, "hub.db"));
  const { token } = legacy.upsertDevice({ id: "office", name: "Office" });
  legacy.syncDeviceWorkers("office", [{ key: "codex", workspaces: ["old"] }]);
  legacy.updateAgent("office--codex", { note: "保留我的默认设置", enabled: false });
  legacy.updateDevice("office", { enabled: false });
  legacy.close();
  const backupFiles = () => fs.readdirSync(configDir).filter(s => s.startsWith("hub.db.bak-pre-pair-"));
  const rt = await start();
  assert.equal(backupFiles().length, 1);
  const backup = new HubStore(path.join(configDir, backupFiles()[0]));
  try { assert.equal(backup.authenticateToken(token).device.id, "office"); } finally { backup.close(); }
  assert.equal(rt.store.authenticateToken(token), null);
  assert.deepEqual(rt.store.getAgent("office--codex").workspaces, []);
  const owner = new GatewayClient(rt.url, { token: rt.ownerToken });
  const paired = await pairTestDevice(owner, { id: "office", name: "Office", rebind: true });
  assert.equal(paired.device.enabled, false);
  const next = await start();
  assert.equal(backupFiles().length, 1);
  assert.equal(next.store.authenticateToken(paired.token).device.id, "office");
  next.store.syncDeviceWorkers("office", [{ key: "codex", workspaces: ["new"], metadata: { grant_controlled: true } }]);
  const worker = next.store.getAgent("office--codex");
  assert.equal(worker.enabled, false);
  assert.equal(worker.note, "保留我的默认设置");
  assert.deepEqual(worker.workspaces, ["new"]);
});

test("内嵌电脑无需短码，不接受同名配对，授权和暂停跨重启生效，机主口令保持不变", async (t) => {
  const { configDir, start, root } = setup(t);
  saveConfigJson(configDir, { mode: "hub", deviceId: "local" });
  writeLockedAppEnvVars(configDir, { AH_API_TOKEN: "fixture-owner" });
  saveWorkersJson(configDir, [{ key: "echo", command: "node -v", enabled: true }]);
  const rt = await start(true);
  const owner = new GatewayClient(rt.url, { token: rt.ownerToken });
  await assert.rejects(pairTestDevice(owner, { id: "local", name: "Local" }), { code: "id_conflict" });
  await rt.deviceDaemon.syncNow();
  assert.equal(rt.store.getAgent("local--echo").enabled, false);
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  grantDeviceWorker(configDir, { workerKey: "echo", mode: "trusted", accessLevel: "workspace-write", workspaceName: "docs", path: fs.realpathSync(project) });
  const next = await start(true);
  await next.deviceDaemon.syncNow();
  assert.equal(next.store.getAgent("local--echo").enabled, true);
  assert.deepEqual(next.store.getAgent("local--echo").workspaces, ["docs"]);
  assert.throws(() => revokeDeviceLocal(configDir), { code: "embedded_device" });
  assert.equal(loadAppEnv(configDir).AH_API_TOKEN, "fixture-owner");
  disableDeviceLocal(configDir);
  const paused = await start(true);
  assert.equal(paused.store.getAgent("local--echo").enabled, false);
  await assert.rejects(paused.deviceDaemon.syncNow(), { code: "device_disabled" });
});
