// 统一工作区根目录编辑（设备级 config.json workspaceRoot + 单工具 workers.json workspace_root 覆盖）
// 与始终开启的 POST /api/v1/devices/:id/settings 统一管道回归测试。
import { pairTestDevice } from "./join-fixture.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { loadConfigJson, loadWorkersJson, saveConfigJson, saveWorkersJson } from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import {
  applyDeviceWorkspaceRoot,
  applyWorkspaceRoot,
  buildDeviceWorkspaceState,
  buildWorkspaceState,
} from "../src/core/workspace-edit.mjs";

function makeSandbox() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ah-wsedit-")));
  const home = path.join(root, "home");
  const cfgDir = path.join(root, "cfg");
  const defaultWs = path.join(home, "a2a-workspace");
  const projects = path.join(home, "Projects");
  const subRepo = path.join(projects, "repo-one");
  const outside = path.join(root, "outside");
  fs.mkdirSync(defaultWs, { recursive: true });
  fs.mkdirSync(subRepo, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.mkdirSync(cfgDir, { recursive: true });
  const link = path.join(home, "link-to-outside");
  try { fs.symlinkSync(outside, link, "dir"); } catch {}
  return { root, home, cfgDir, defaultWs, projects, subRepo, outside, link };
}

test("workspace-edit: 设备级默认 ~/a2a-workspace、建议列表、严格路径校验与单工具 inherit/default/custom/disabled 语义", () => {
  const sb = makeSandbox();
  try {
    saveConfigJson(sb.cfgDir, { mode: "device", deviceId: "d1" });
    saveWorkersJson(sb.cfgDir, [{ key: "claude", name: "Claude", command: "claude -p {prompt}", enabled: true }]);

    const initDevState = buildDeviceWorkspaceState({ deviceWorkspaceRoot: undefined, homeDir: sb.home, env: {} });
    assert.equal(initDevState.root_mode, "default");
    assert.equal(initDevState.root_path, sb.defaultWs);
    assert.ok(initDevState.suggestions.includes(sb.projects));

    // 拦截根路径、主目录、相对路径、..、环境变量与末端符号链接
    const bad = (p) => applyDeviceWorkspaceRoot(sb.cfgDir, { mode: "custom", path: p }, { homeDir: sb.home, env: {} }).code;
    assert.equal(bad(path.parse(sb.root).root), "root_forbidden");
    assert.equal(bad(sb.home), "home_forbidden");
    assert.equal(bad("relative/dir"), "relative_path_forbidden");
    assert.equal(bad(`${sb.home}/Projects/../a2a-workspace`), "relative_path_forbidden");
    assert.equal(bad("$HOME/Projects"), "env_var_forbidden");
    if (fs.existsSync(sb.link)) {
      assert.equal(bad(sb.link), "trailing_symlink_forbidden");
    }

    // 设备级改为 custom -> 写入 config.json workspaceRoot
    const setDev = applyDeviceWorkspaceRoot(sb.cfgDir, { mode: "custom", path: sb.projects }, { homeDir: sb.home, env: {} });
    assert.equal(setDev.ok, true);
    assert.equal(loadConfigJson(sb.cfgDir).workspaceRoot, sb.projects);

    // 未覆盖的工具自动继承设备级根目录
    const w0 = loadWorkersJson(sb.cfgDir)[0];
    const inherited = buildWorkspaceState(w0, { deviceWorkspaceRoot: sb.projects, homeDir: sb.home, env: {} });
    assert.equal(inherited.inherited, true);
    assert.equal(inherited.root_mode, "inherit");
    assert.equal(inherited.root_path, sb.projects);

    // 工具级显式设为 default（当设备级为 custom 时落地 ~/a2a-workspace）
    const setWDef = applyWorkspaceRoot(sb.cfgDir, "claude", { mode: "default" }, { deviceWorkspaceRoot: sb.projects, homeDir: sb.home, env: {} });
    assert.equal(setWDef.ok, true);
    assert.equal(loadWorkersJson(sb.cfgDir)[0].workspace_root, sb.defaultWs);

    // 工具级设为 inherit -> 删除 workspace_root 字段
    const setWInh = applyWorkspaceRoot(sb.cfgDir, "claude", { mode: "inherit" }, { deviceWorkspaceRoot: sb.projects, homeDir: sb.home, env: {} });
    assert.equal(setWInh.ok, true);
    assert.equal("workspace_root" in loadWorkersJson(sb.cfgDir)[0], false);

    // 工具级设为 disabled -> 写入 ""
    const setWOff = applyWorkspaceRoot(sb.cfgDir, "claude", { mode: "disabled" }, { deviceWorkspaceRoot: sb.projects, homeDir: sb.home, env: {} });
    assert.equal(setWOff.ok, true);
    assert.equal(loadWorkersJson(sb.cfgDir)[0].workspace_root, "");

    // 设备级设为 disabled -> 写入 config.json workspaceRoot: ""
    const setDevOff = applyDeviceWorkspaceRoot(sb.cfgDir, { mode: "disabled" }, { homeDir: sb.home, env: {} });
    assert.equal(setDevOff.ok, true);
    assert.equal(loadConfigJson(sb.cfgDir).workspaceRoot, "");

    // 设备级恢复 default -> 删除 workspaceRoot
    const setDevDef = applyDeviceWorkspaceRoot(sb.cfgDir, { mode: "default" }, { homeDir: sb.home, env: {} });
    assert.equal(setDevDef.ok, true);
    assert.equal("workspaceRoot" in loadConfigJson(sb.cfgDir), false);
  } finally {
    fs.rmSync(sb.root, { recursive: true, force: true });
  }
});

test("workspace-edit: 统一 POST /api/v1/devices/:id/settings 下发设备级与工具级根目录，旧 /workspace-root 路由返回 404", async () => {
  const sb = makeSandbox();
  const hubDir = path.join(sb.root, "hub");
  const devDir = path.join(sb.root, "dev");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(devDir, { recursive: true });
  saveWorkersJson(devDir, [{ key: "claude", name: "Claude", command: "claude -p {prompt}", enabled: true }]);

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "ws_owner_tok" },
    withDeviceDaemon: false,
  });
  let daemon;
  try {
    const owner = new GatewayClient(rt.url, { token: "ws_owner_tok" });
    const dev = await pairTestDevice(owner, { id: "ws-box", name: "WS Box" });
    daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "ws-box",
      hubUrl: rt.url,
      token: dev.token,
      homeDir: sb.home,
      env: {},
      runner: async () => ({ code: 0, stdout: "{}", stderr: "" }),
    });
    await daemon.syncNow();

    // 旧独立路由已删除 -> 404
    const oldRes = await fetch(`${rt.url}/api/v1/devices/ws-box/workers/claude/workspace-root`, {
      method: "POST",
      headers: { Authorization: "Bearer ws_owner_tok", "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "custom", path: sb.projects }),
    });
    assert.equal(oldRes.status, 404);

    // 统一 /settings 修改设备级根目录 -> config.json 落盘并同步 repo-one
    const devSet = await owner.post("/api/v1/devices/ws-box/settings", {
      device_workspace_root: { mode: "custom", path: sb.projects },
    });
    await daemon.runOnce();
    assert.equal(rt.broker.getDeviceSettingsResult("ws-box")?.request_id, devSet.request_id);
    assert.equal(rt.broker.getDeviceSettingsResult("ws-box")?.ok, true);
    assert.equal(loadConfigJson(devDir).workspaceRoot, sb.projects);
    assert.deepEqual(rt.store.getAgent("ws-box--claude")?.workspaces, ["repo-one"]);

    // 统一 /settings 修改工具级覆盖为 disabled
    const wkSet = await owner.post("/api/v1/devices/ws-box/settings", {
      worker_workspace_root: { worker_key: "claude", mode: "disabled" },
    });
    await daemon.runOnce();
    assert.equal(rt.broker.getDeviceSettingsResult("ws-box")?.request_id, wkSet.request_id);
    assert.equal(rt.broker.getDeviceSettingsResult("ws-box")?.ok, true);
    assert.equal(loadWorkersJson(devDir)[0].workspace_root, "");
    assert.deepEqual(rt.store.getAgent("ws-box--claude")?.workspaces, []);

    // 非机主 / 含 EXEC_CONTROL_KEYS 均被拒
    await assert.rejects(
      () => owner.post("/api/v1/devices/ws-box/settings", {
        worker_workspace_root: { worker_key: "claude", mode: "custom", path: sb.projects, command: "whoami" },
      }),
      (err) => err.status === 400
    );
  } finally {
    await daemon?.stop().catch(() => {});
    await rt.stop();
    fs.rmSync(sb.root, { recursive: true, force: true });
  }
});
