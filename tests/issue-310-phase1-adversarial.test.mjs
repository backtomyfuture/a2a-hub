// Issue #310 Phase 1 对抗性回归测试。

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DeviceDaemon, isSafeReplayGuardedRepairCommand } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startLocalControlServer } from "../src/client/local-control-server.mjs";
import { loadConfigJson, loadWorkersJson, saveWorkersJson, saveConfigJson } from "../src/core/config.mjs";
import { validateRemoteDeviceSettingsPatch } from "../src/core/device-settings.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { parseStrictWindowsCommand } from "../src/core/proc.mjs";
import { applyDeviceWorkspaceRoot, applyWorkspaceRoot } from "../src/core/workspace-edit.mjs";
import { pairTestDevice } from "./join-fixture.mjs";

const SILENT = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
const OWNER = "adv_owner_tok";

const cleanups = new WeakMap();
function defer(t, fn) {
  let list = cleanups.get(t);
  if (!list) {
    list = [];
    cleanups.set(t, list);
    t.after(async () => {
      let firstErr = null;
      for (let i = list.length - 1; i >= 0; i -= 1) {
        try { await list[i](); } catch (err) { if (!firstErr) firstErr = err; }
      }
      if (firstErr) throw firstErr;
    });
  }
  list.push(fn);
}

function mkTmp(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ah-adv-310-")));
  defer(t, () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

async function startHub(t, workers) {
  const root = mkTmp(t);
  const hubDir = path.join(root, "hub");
  const devDir = path.join(root, "dev");
  fs.mkdirSync(hubDir);
  fs.mkdirSync(devDir);
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: OWNER, AH_NOTIFY_ON: "off" },
    withDeviceDaemon: false,
    logger: SILENT,
  });
  defer(t, () => rt.stop());
  const owner = new GatewayClient(rt.url, { token: OWNER });
  const dev = await pairTestDevice(owner, { id: "adv-dev", name: "Adv" });
  saveWorkersJson(devDir, workers);
  const ran = [];
  const daemon = new DeviceDaemon({
    configDir: devDir,
    homeDir: root,
    deviceId: "adv-dev",
    hubUrl: rt.url,
    token: dev.token,
    pollTimeoutSec: 0,
    runner: async (cmd) => {
      ran.push(cmd);
      return { ok: true, code: 0, stdout: "done", stderr: "" };
    },
    probeModelsFn: async () => ({ models: [], detected_model: "" }),
    validateWorker: () => ({ ok: true }),
    logger: SILENT,
  });
  return { rt, owner, dev, devDir, daemon, ran, root };
}

const worker = (extra = {}) => ({ key: "w1", name: "W1", platform: "cli", command: "mock-cli {prompt}", enabled: true, ...extra });
const AID = "adv-dev--w1";

async function dispatchAndRun({ owner, rt, daemon }) {
  const res = await owner.post("/api/v1/tasks", { to: AID, message: "hi" });
  const id = res.task?.id || res.tasks?.[0]?.id;
  await daemon.runOnce();
  await Promise.allSettled([...daemon._activeTasks.values()]);
  return rt.store.getTask(id);
}

test("中台重新启用工具后，在线守护进程应能继续接单（不依赖重启/配置变更）", async (t) => {
  const h = await startHub(t, [worker()]);
  await h.daemon.syncNow();
  await h.owner.patch(`/api/v1/agents/${AID}`, { enabled: false });
  await h.daemon.syncNow();
  await h.owner.patch(`/api/v1/agents/${AID}`, { enabled: true });
  const task = await dispatchAndRun(h);
  assert.notEqual(task.state, "submitted", "任务滞留 submitted：_hubDisabledWorkerKeys 未刷新");
});

test("升级场景：旧版写入本机 workers.json 的 enabled=false 在中台启用后应可接单", async (t) => {
  const h = await startHub(t, [worker({ enabled: false })]);
  await h.daemon.syncNow();
  await h.owner.patch(`/api/v1/agents/${AID}`, { enabled: true });
  await h.daemon.syncNow();
  assert.equal(h.rt.store.getAgent(AID).enabled, true);
  const task = await dispatchAndRun(h);
  assert.notEqual(task.state, "submitted", "中台显示已启用，但守护进程按本地 enabled=false 永不认领");
});

test("工具重新出现在同步清单后应清除 metadata.local_missing", async (t) => {
  const h = await startHub(t, [worker()]);
  const entry = { key: "w1", name: "W1", platform: "cli", metadata: {} };
  h.rt.store.syncDeviceWorkers("adv-dev", [entry], {});
  h.rt.store.syncDeviceWorkers("adv-dev", [], {});
  assert.equal(h.rt.store.getAgent(AID).metadata.local_missing, true);
  h.rt.store.syncDeviceWorkers("adv-dev", [entry], {});
  assert.notEqual(h.rt.store.getAgent(AID).metadata.local_missing, true);
});

test("本机已移除的工具不应继续接受派单", async (t) => {
  const h = await startHub(t, [worker()]);
  h.rt.store.syncDeviceWorkers("adv-dev", [{ key: "w1", name: "W1", platform: "cli" }], {});
  h.rt.store.syncDeviceWorkers("adv-dev", [], {});
  await assert.rejects(() => h.owner.post("/api/v1/tasks", { to: AID, message: "hi" }));
});

test("POST /api/v1/agents 不得把 approval_policy=risk 静默降级为 never", async (t) => {
  const h = await startHub(t, []);
  let created = null;
  try {
    created = await h.owner.post("/api/v1/agents", { id: "cloud-x", name: "Cloud X", approval_policy: "risk" });
  } catch (err) {
    assert.equal(err.status, 400);
    return;
  }
  assert.equal(h.rt.store.getAgent(created.agent.id).approval_policy, "always");
});

test("非机主（device / leader / worker）不得启用工具、改审批或下发设置", async (t) => {
  const h = await startHub(t, [worker()]);
  await h.daemon.syncNow();
  await h.owner.patch(`/api/v1/agents/${AID}`, { enabled: false, approval_policy: "always" });
  const tokens = [h.dev.token];
  for (const role of ["leader", "worker"]) {
    const r = await h.owner.post("/api/v1/agents", { id: `adv-${role}`, name: role, role });
    const rotated = h.rt.store.rotateAgentToken(r.agent.id);
    assert.ok(rotated?.token, "应能签发 Agent Token");
    tokens.push(rotated.token);
  }
  for (const token of tokens) {
    const c = new GatewayClient(h.rt.url, { token });
    const denied = (p) => assert.rejects(p, (e) => e.status === 401 || e.status === 403);
    await denied(() => c.post("/api/v1/devices/adv-dev/workers/enable-all", {}));
    await denied(() => c.patch(`/api/v1/agents/${AID}`, { enabled: true, approval_policy: "never" }));
    await denied(() => c.post("/api/v1/devices/adv-dev/settings", { device_workspace_root: { mode: "disabled" } }));
  }
  const agent = h.rt.store.getAgent(AID);
  assert.equal(agent.enabled, false);
  assert.equal(agent.approval_policy, "always");
});

test("本机 always/risk 规则：中台设 never 不能绕过（预检 + 执行端双重拦截）", async (t) => {
  for (const local of ["always", "risk"]) {
    await t.test(local, async (st) => {
      const h = await startHub(st, [worker({ approval_policy: local })]);
      await h.daemon.syncNow();
      await h.owner.patch(`/api/v1/agents/${AID}`, { approval_policy: "never" });
      const task = await dispatchAndRun(h);
      assert.equal(task.state, "auth-required");
      assert.equal(h.ran.length, 0);
    });
  }
  await t.test("同步之后才收紧本机规则：执行端仍须拦截", async (st) => {
    const h = await startHub(st, [worker()]);
    await h.daemon.syncNow();
    const res = await h.owner.post("/api/v1/tasks", { to: AID, message: "hi" });
    saveWorkersJson(h.devDir, [worker({ approval_policy: "always" })]);
    h.daemon._workersMtime = null;
    await h.daemon.runOnce();
    await Promise.allSettled([...h.daemon._activeTasks.values()]);
    assert.equal(h.ran.length, 0);
    assert.equal(h.rt.store.getTask(res.task?.id || res.tasks[0].id).state, "auth-required");
  });
});

test("离线切换的 enabled/approval_policy 经设备同步后保持不变", async (t) => {
  const h = await startHub(t, [worker()]);
  await h.daemon.syncNow();
  await h.owner.patch(`/api/v1/agents/${AID}`, { enabled: false, approval_policy: "always" });
  await h.daemon.syncNow();
  const a = h.rt.store.getAgent(AID);
  assert.deepEqual([a.enabled, a.approval_policy], [false, "always"]);
  assert.equal(loadWorkersJson(h.devDir)[0].enabled, true);
});

test("远程设置载荷拒绝执行控制字段与原型键走私", () => {
  const keys = ["command", "resume_command", "cwd", "approval_policy", "repair_command", "allow_schema_repair", "__proto__"];
  for (const k of keys) {
    for (const [section, base] of [
      ["device_workspace_root", { mode: "default" }],
      ["worker_workspace_root", { worker_key: "w1", mode: "inherit" }],
      ["imessage", { enabled: true }],
      ["worker_transcript_excerpts", { worker_key: "w1", enabled: true }],
    ]) {
      const raw = JSON.parse(`{"${section}":${JSON.stringify(base).slice(0, -1)},"${k}":"x"}}`);
      assert.equal(validateRemoteDeviceSettingsPatch(raw).ok, false, `${section}.${k}`);
    }
    const top = JSON.parse(`{"device_workspace_root":{"mode":"default"},"${k}":"x"}`);
    assert.equal(validateRemoteDeviceSettingsPatch(top).ok, false, `top.${k}`);
  }
});

test("工作区根目录路径攻击全部拒绝且不写盘", (t) => {
  const root = mkTmp(t);
  const home = path.join(root, "HomeDir");
  const real = path.join(home, "real");
  const cfgDir = path.join(root, "cfg");
  fs.mkdirSync(real, { recursive: true });
  fs.mkdirSync(cfgDir);
  saveWorkersJson(cfgDir, [worker()]);
  const dirLinkType = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(real, path.join(home, "link"), dirLinkType);
  fs.symlinkSync(home, path.join(root, "home-link"), dirLinkType);
  fs.writeFileSync(path.join(home, "file"), "x");
  const bad = [
    "", "relative/x", "~", "~other/x", "/", "//", home, `${home}/`, "~/", `${home}/.`,
    `${home}/link`, `${home}/link/`, `${home}/link//`, `${home}/link/.`, `${root}/home-link`,
    `${home}/real/../real`, "$HOME/x", "${HOME}/x", "%USERPROFILE%\\x", `${home}/nope`, `${home}/file`,
    `${real}\u0000`, `${real}\nx`, `/${"a".repeat(1100)}`,
  ];
  for (const p of bad) {
    const req = { mode: "custom", path: p };
    assert.equal(applyDeviceWorkspaceRoot(cfgDir, req, { homeDir: home }).ok, false, `device 应拒绝 ${JSON.stringify(p)}`);
    assert.equal(applyWorkspaceRoot(cfgDir, "w1", req, { homeDir: home }).ok, false, `worker 应拒绝 ${JSON.stringify(p)}`);
  }
  assert.equal(fs.existsSync(path.join(cfgDir, "config.json")), false);
  assert.equal(loadWorkersJson(cfgDir)[0].workspace_root, undefined);
});

test("大小写不敏感文件系统上不得用改写大小写绕过主目录限制", (t) => {
  const root = mkTmp(t);
  const home = path.join(root, "HomeDir");
  fs.mkdirSync(home);
  const variant = path.join(root, "homedir");
  if (!fs.existsSync(variant)) return t.skip("大小写敏感文件系统");
  saveConfigJson(root, {});
  const res = applyDeviceWorkspaceRoot(root, { mode: "custom", path: variant }, { homeDir: home });
  assert.equal(res.ok, false);
});

test("取消或认领轮次失效的任务不得启动执行器", async (t) => {
  const h = await startHub(t, [worker()]);
  await h.daemon.syncNow();
  const res = await h.owner.post("/api/v1/tasks", { to: AID, message: "hi" });
  const id = res.task?.id || res.tasks[0].id;
  const claim = await new GatewayClient(h.rt.url, { token: h.dev.token }).claimTask(id);
  const claimed = claim.task;
  await h.owner.post(`/api/v1/tasks/${id}/cancel`, {});
  const verdict = await h.daemon._verifyTaskActiveBeforeLaunch(claimed, { claimToken: claim.claim_token || claimed.claim_token });
  assert.equal(verdict.ok, false);
});

test("Windows 严格分词器与受保护修复命令拒绝元字符和壳内建", () => {
  for (const cmd of [
    "a.exe & b", "a.exe && b", "a.exe | b", "a.exe > f", "a.exe < f", "a.exe %PATH%", 'a.exe "%PATH%"',
    "a.exe '%PATH%'", "a.exe !x!", "a.exe ^& b", 'a.exe "x" ^| y', "a.exe\nb", "a.exe $(x)", "a.exe `x`",
    'a.exe "a\\"b" & c', "X=1 a.exe", "~\\a.exe", ".\\a.exe", "\\\\srv\\share\\a.exe",
  ]) {
    assert.equal(parseStrictWindowsCommand(cmd), null, cmd);
  }
  for (const cmd of ["cmd /c dir", "cmd.exe /c dir", "powershell -c x", "start calc", "echo x"]) {
    assert.equal(isSafeReplayGuardedRepairCommand(cmd, { platform: "win32", specKey: "claude" }), false, cmd);
  }
  assert.deepEqual(parseStrictWindowsCommand('"C:\\Program Files (x86)\\T\\a.exe" -v'), {
    file: "C:\\Program Files (x86)\\T\\a.exe",
    args: ["-v"],
  });
  assert.equal(parseStrictWindowsCommand('"C:\\PROGRA~1\\a.exe"').file, "C:\\PROGRA~1\\a.exe");
});

// 静态回归：被禁用的 <select> 不进入 FormData，兜底值不得把中台策略改写成 never。
test("助手详情保存时不得因审批下拉被本机规则禁用而提交 never", () => {
  const src = fs.readFileSync(new URL("../src/web/components/agent-drawer.js", import.meta.url), "utf8");
  const disabledByLocalRule = src.includes('local_approval_policy === "always" ? "disabled"');
  const blindFallback = src.includes('approval_policy: String(fd.get("approval_policy") || "never")');
  assert.ok(!(disabledByLocalRule && blindFallback));
});

test("设备级根目录变更后立即回传 device_workspace_state 与继承工具的目录", async (t) => {
  const h = await startHub(t, [worker()]);
  await h.daemon.syncNow();
  const next = path.join(h.root, "projects");
  fs.mkdirSync(path.join(next, "repo-a"), { recursive: true });
  await h.owner.post("/api/v1/devices/adv-dev/settings", { device_workspace_root: { mode: "custom", path: next } });
  await h.daemon.runOnce();
  assert.equal(h.rt.broker.getDeviceCapabilities("adv-dev").device_workspace_state.root_path, next);
  assert.deepEqual(h.rt.store.getAgent(AID).workspaces, ["repo-a"]);
  fs.mkdirSync(path.join(next, "repo-b"));
  fs.utimesSync(next, new Date(), new Date(Date.now() + 5000));
  await h.daemon._flushLocalConfigChanges();
  assert.deepEqual(h.rt.store.getAgent(AID).workspaces, ["repo-a", "repo-b"]);
});

test("独立本机面板的启停/断开写接口拒绝缺失 CSRF 与跨站 Origin", async (t) => {
  const dir = mkTmp(t);
  saveConfigJson(dir, { mode: "device", deviceId: "d1", hubUrl: "http://127.0.0.1:1" });
  const calls = [];
  const local = await startLocalControlServer({
    configDir: dir,
    port: 0,
    logger: SILENT,
    controlServiceFn: async ({ action }) => {
      calls.push(action);
      return { ok: true };
    },
  });
  defer(t, () => local.close());
  const login = await fetch(local.loginUrl, { redirect: "manual" });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const session = await (await fetch(`${local.url}/local-api/v1/session`, { headers: { Cookie: cookie } })).json();
  const good = { Cookie: cookie, Origin: local.url, "X-AH-Local-CSRF": session.csrf_token, "Content-Type": "application/json" };
  for (const route of ["service/start", "service/stop", "connection/disconnect"]) {
    for (const headers of [
      { ...good, "X-AH-Local-CSRF": "" },
      { ...good, Origin: "http://evil.example" },
      { ...good, "X-Forwarded-For": "1.2.3.4" },
    ]) {
      const res = await fetch(`${local.url}/local-api/v1/${route}`, { method: "POST", headers, body: "{}" });
      assert.equal(res.status, 403, route);
    }
  }
  assert.deepEqual(calls, []);
  assert.equal(loadConfigJson(dir).hubUrl, "http://127.0.0.1:1");
});
