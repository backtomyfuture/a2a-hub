import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HubStore } from "../src/store/hub-store.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { saveConfigJson, saveWorkersJson, writeLockedAppEnvVars, loadAppEnv } from "../src/core/config.mjs";
import { pairTestDevice } from "./join-fixture.mjs";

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

test("旧库重绑保留 ID、备注、暂停状态，且重启后新凭据继续有效", async (t) => {
  const { configDir, start } = setup(t);
  const legacy = new HubStore(path.join(configDir, "hub.db"));
  const { token } = legacy.upsertDevice({ id: "office", name: "Office" });
  legacy.syncDeviceWorkers("office", [{ key: "codex", workspaces: ["old"] }]);
  legacy.updateAgent("office--codex", { note: "保留我的默认设置", enabled: false });
  legacy.updateDevice("office", { enabled: false });
  legacy.close();

  const rt = await start();
  const owner = new GatewayClient(rt.url, { token: rt.ownerToken });
  const paired = await pairTestDevice(owner, { id: "office", name: "Office", rebind: true });
  assert.equal(paired.device.enabled, true, "重连应自动恢复 enabled=true");
  assert.equal(rt.store.authenticateToken(token), null, "重绑后旧凭据应立即失效");

  const next = await start();
  assert.equal(next.store.authenticateToken(paired.token).device.id, "office");
  next.store.syncDeviceWorkers("office", [{ key: "codex", workspaces: ["new"] }]);
  const worker = next.store.getAgent("office--codex");
  assert.equal(worker.enabled, false);
  assert.equal(worker.note, "保留我的默认设置");
  assert.deepEqual(worker.workspaces, ["new"]);
});

test("内嵌电脑无需短码，不接受同名配对，默认自动启用并跨重启保留机主口令与暂停状态", async (t) => {
  const { configDir, start } = setup(t);
  saveConfigJson(configDir, { mode: "hub", deviceId: "local" });
  writeLockedAppEnvVars(configDir, { AH_API_TOKEN: "fixture-owner" });
  saveWorkersJson(configDir, [{ key: "echo", command: "node -v", enabled: true }]);

  const rt = await start(true);
  const owner = new GatewayClient(rt.url, { token: rt.ownerToken });
  await assert.rejects(pairTestDevice(owner, { id: "local", name: "Local", rebind: true }), { code: "cannot_reconnect_hub_device" });
  await rt.deviceDaemon.syncNow();
  assert.equal(rt.store.getAgent("local--echo").enabled, true);

  await owner.patch("/api/v1/agents/local--echo", { enabled: false });
  assert.equal(rt.store.getAgent("local--echo").enabled, false);

  const next = await start(true);
  await next.deviceDaemon.syncNow();
  assert.equal(next.store.getAgent("local--echo").enabled, false, "Hub SSOT 暂停状态跨重启与同步保留");
  assert.equal(loadAppEnv(configDir).AH_API_TOKEN, "fixture-owner");
});
