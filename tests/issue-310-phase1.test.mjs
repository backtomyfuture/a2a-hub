// Issue #310 Phase 1 专项回归测试：
// - Hub SSOT enabled（含离线切换、enable-all、DeviceDaemon 跳过禁用工具探测与驱逐热池且不改 workers.json）
// - Hub SSOT 二元 approval_policy（never|always，拒 risk，不写回本机 workers.json，local_approval_policy 严格并集）
// - 设备级 workspaceRoot（默认 ~/a2a-workspace 自动创建，非 T3 省略默认 cwd，T3 回退 ~/.t3/scratch，用户 cwd 优先）
// - 统一常开 /settings 管道（device_workspace_root + worker_workspace_root，旧路由 404）
// - 配对远端设备恢复原生通道与过程摘录开关（无 grant lock）
// - 设备详情抽屉与本机面板（物理启停、disconnect 保留 workers.json、旧 /grants/* 404）
// - 云端宿主机隔离（has_local_device: false 隐藏 /#local-node，/api/v1/worker-presets 不探测宿主机）
// - parseStrictWindowsCommand 从 device-grants.mjs 提取至 proc.mjs 后行为保持严格

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startLocalControlServer } from "../src/client/local-control-server.mjs";
import { runHubSetup } from "../src/cli/setup.mjs";
import {
  loadAppEnv,
  loadConfigJson,
  loadWorkersJson,
  saveConfigJson,
  saveWorkersJson,
  writeLockedAppEnvVars,
} from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { parseStrictWindowsCommand } from "../src/core/proc.mjs";
import { pairTestDevice } from "./join-fixture.mjs";

const SILENT = { log() {}, info() {}, warn() {}, error() {}, debug() {} };

function mkTmp(prefix = "ah-p1-310-") {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test("Phase1: Hub SSOT enabled（离线可切、enable-all、DeviceDaemon 跳过禁用工具探测与驱逐热池）", async (t) => {
  const root = mkTmp();
  const hubDir = path.join(root, "hub");
  const devDir = path.join(root, "dev");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(devDir, { recursive: true });

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p1_owner_tok", AH_NOTIFY_ON: "off" },
    withDeviceDaemon: false,
    logger: SILENT,
  });
  t.after(async () => {
    await rt.stop();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const owner = new GatewayClient(rt.url, { token: "p1_owner_tok" });
  const dev = await pairTestDevice(owner, { id: "mac-ssot", name: "Mac SSOT" });
  saveWorkersJson(devDir, [
    { key: "claude", name: "Claude", platform: "claude-code", command: "mock-claude -p {prompt}", enabled: true },
    { key: "codex", name: "Codex", platform: "codex", command: "mock-codex exec {prompt}", enabled: true },
  ]);

  const evicted = [];
  const probed = [];
  let skipKeysSeen = null;
  const daemon = new DeviceDaemon({
    configDir: devDir,
    deviceId: "mac-ssot",
    hubUrl: rt.url,
    token: dev.token,
    probeModelsFn: async (w) => {
      probed.push(w.key);
      return { models: ["m1"], detected_model: "m1" };
    },
    collectDoctorReportFn: async ({ skipLoginWorkerKeys }) => {
      skipKeysSeen = skipLoginWorkerKeys;
      return { ok: true, summary: { ok: 1, info: 0, warn: 0, fail: 0 }, checks: [] };
    },
    logger: SILENT,
  });
  daemon.warmPool = {
    evictByWorker(wk) { evicted.push(wk); },
    async closeAll() {},
    size: 0,
  };
  await daemon.syncNow();
  assert.equal(rt.store.getAgent("mac-ssot--claude").enabled, true);
  assert.equal(rt.store.getAgent("mac-ssot--codex").enabled, true);

  // 模拟离线：直接把设备置为离线后仍可在 Hub 切换单个工具与批量启用
  rt.store.db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").run(Date.now() - 10 * 60_000, "mac-ssot");
  await owner.patch("/api/v1/agents/mac-ssot--claude", { enabled: false });
  assert.equal(rt.store.getAgent("mac-ssot--claude").enabled, false);
  assert.equal(loadWorkersJson(devDir).find((w) => w.key === "claude").enabled, true, "不得写回本地 workers.json");

  // 再次同步后 DeviceDaemon 应记住 Hub-disabled key 并驱逐热池、跳过探测与登录检查
  await daemon.syncNow();
  assert.ok(daemon._hubDisabledWorkerKeys.has("claude"));
  assert.ok(evicted.includes("claude"));
  probed.length = 0;
  await daemon.refreshCapabilities({ force: true });
  assert.equal(probed.includes("claude"), false, "Hub 禁用的工具不应被探测模型");
  await daemon._runAndReportDoctor({ requestId: "req-skip-login" });
  assert.ok(skipKeysSeen instanceof Set && skipKeysSeen.has("claude"));

  // 离线批量启用
  rt.store.db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").run(Date.now() - 10 * 60_000, "mac-ssot");
  await owner.patch("/api/v1/agents/mac-ssot--codex", { enabled: false });
  const enAll = await owner.post("/api/v1/devices/mac-ssot/workers/enable-all", {});
  assert.equal(enAll.ok, true);
  assert.equal(enAll.updated_count, 2);
  assert.equal(rt.store.getAgent("mac-ssot--claude").enabled, true);
  assert.equal(rt.store.getAgent("mac-ssot--codex").enabled, true);
});

test("Phase1: Hub SSOT 二元 approval_policy（拒 risk、本机 Hub 不写回 workers.json、严格并集生效）", async (t) => {
  const root = mkTmp();
  const hubDir = path.join(root, "hub");
  fs.mkdirSync(hubDir, { recursive: true });
  saveConfigJson(hubDir, { mode: "hub", deviceId: "local-ap" });
  const nodeCmd = `"${process.execPath}" -e "console.log(1)" {prompt}`;
  saveWorkersJson(hubDir, [
    { key: "claude", name: "Claude", platform: "claude-code", command: nodeCmd, approval_policy: "never", enabled: true },
    { key: "legacy", name: "Legacy", platform: "codex", command: nodeCmd, approval_policy: "risk", enabled: true },
  ]);
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "ap_owner_tok", AH_NOTIFY_ON: "off" },
    withDeviceDaemon: true,
    logger: SILENT,
  });
  t.after(async () => {
    await rt.stop();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const owner = new GatewayClient(rt.url, { token: "ap_owner_tok" });
  await rt.deviceDaemon.syncNow();

  // API 拒绝非二元 approval_policy ("risk")
  await assert.rejects(
    () => owner.patch("/api/v1/agents/local-ap--claude", { approval_policy: "risk" }),
    (err) => err.status === 400
  );

  // 开启本机 Hub 工具 approval_policy=always 后，不得写回本地 workers.json（避免永久锁死）
  await owner.patch("/api/v1/agents/local-ap--claude", { approval_policy: "always" });
  assert.equal(rt.store.getAgent("local-ap--claude").approval_policy, "always");
  assert.equal(loadWorkersJson(hubDir).find((w) => w.key === "claude").approval_policy, "never");

  // 派单立即进 auth-required，随后切回 never 立即生效
  const dAlways = await owner.dispatchTask({ to: "local-ap--claude", title: "check", input_text: "hi" });
  assert.equal(dAlways.tasks[0].state, "auth-required");
  await owner.patch("/api/v1/agents/local-ap--claude", { approval_policy: "never" });
  await rt.deviceDaemon.syncNow();
  assert.equal(rt.store.getAgent("local-ap--claude").approval_policy, "never");
  assert.equal(rt.store.getAgent("local-ap--claude").metadata?.local_approval_policy, "never");

  // 本地 legacy "risk" 在 metadata.local_approval_policy 记录为 "always"，Hub agents.approval_policy 保持 "never"，并集强制审批
  const leg = rt.store.getAgent("local-ap--legacy");
  assert.equal(leg.approval_policy, "never");
  assert.equal(leg.metadata?.local_approval_policy, "always");
  const dLegacy = await owner.dispatchTask({ to: "local-ap--legacy", title: "legacy", input_text: "hi" });
  assert.equal(dLegacy.tasks[0].state, "auth-required");
});

test("Phase1: 默认工作区 ~/a2a-workspace 自动创建与默认 cwd 优先级（非 T3 / T3 ~/.t3/scratch / 用户 cwd）", async (t) => {
  const root = mkTmp();
  const fakeHome = path.join(root, "home");
  const setupDir = path.join(root, "setup-hub");
  const devDir = path.join(root, "dev");
  const customCwd = path.join(root, "custom-cwd");
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(devDir, { recursive: true });
  fs.mkdirSync(customCwd, { recursive: true });

  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  await runHubSetup({
    configDir: setupDir,
    listen: "127.0.0.1:0",
    deviceId: "hub-ws",
    noDevice: false,
    skipSkill: true,
    env: { HOME: fakeHome, USERPROFILE: fakeHome },
    io: SILENT,
  });
  const defaultWs = path.join(fakeHome, "a2a-workspace");
  assert.equal(fs.existsSync(defaultWs), true, "ah up 初始化时应自动创建 ~/a2a-workspace");

  // 验证执行默认 cwd 优先级
  const seenCwds = [];
  saveWorkersJson(devDir, [
    { key: "claude-def", name: "ClaudeDef", platform: "claude-code", command: "mock-claude {prompt}" },
    { key: "claude-cust", name: "ClaudeCust", platform: "claude-code", command: "mock-claude {prompt}", cwd: customCwd },
    { key: "t3", name: "T3", platform: "t3", command: "mock-t3 thread start {cwd} -" },
  ]);
  const daemon = new DeviceDaemon({
    configDir: devDir,
    deviceId: "cwd-box",
    hubUrl: "http://127.0.0.1:9",
    homeDir: fakeHome,
    env: { HOME: fakeHome, USERPROFILE: fakeHome },
    client: {
      async syncDevice() { return { ok: true }; },
      async heartbeat(id, opts) {
        if (opts?.verifyOnly) {
          const now = Date.now();
          return { ok: true, verify_only: true, server_now: now, task: { id, state: "working", lease_until: now + 60_000 } };
        }
        return { ok: true, task: { state: "working" } };
      },
      async complete() {},
      async fail(id, p) { throw new Error(`unexpected fail ${id}: ${JSON.stringify(p)}`); },
    },
    runner: async (_cmd, _stdin, _timeout, cwd) => {
      seenCwds.push(cwd);
      return { code: 0, stdout: JSON.stringify({ result: "ok" }), stderr: "" };
    },
    logger: SILENT,
  });
  daemon.workers = loadWorkersJson(devDir);
  daemon._workersMtime = fs.statSync(path.join(devDir, "workers.json")).mtimeMs;

  await daemon.executeTask({ id: "t1", claim_token: "c1", to_agent_id: "cwd-box--claude-def", input_text: "hi", messages: [] });
  await daemon.executeTask({ id: "t2", claim_token: "c2", to_agent_id: "cwd-box--claude-cust", input_text: "hi", messages: [] });
  await daemon.executeTask({ id: "t3", claim_token: "c3", to_agent_id: "cwd-box--t3", input_text: "hi", messages: [] });

  assert.equal(fs.realpathSync(seenCwds[0]), fs.realpathSync(defaultWs), "未自定义 cwd 的非 T3 AI 工具应落在 ~/a2a-workspace");
  assert.equal(fs.realpathSync(seenCwds[1]), fs.realpathSync(customCwd), "用户自定义 cwd 应优先");
  assert.equal(seenCwds[2], path.join(fakeHome, ".t3", "scratch"), "T3 无工作区且未自定义 cwd 应落在 ~/.t3/scratch");
});

test("Phase1: 云端宿主机隔离（has_local_device=false 隐藏 /#local-node、worker-presets 不探测宿主机）与本机控制面板物理启停/断开", async (t) => {
  const root = mkTmp();
  const cloudHubDir = path.join(root, "cloud-hub");
  const nodeDir = path.join(root, "node");
  fs.mkdirSync(cloudHubDir, { recursive: true });
  fs.mkdirSync(nodeDir, { recursive: true });

  const rt = await startHubRuntime({
    configDir: cloudHubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "cloud_owner_tok", AH_NO_DEVICE: "1" },
    withDeviceDaemon: false,
    logger: SILENT,
  });
  let localRt = null;
  t.after(async () => {
    if (localRt) await localRt.close();
    await rt.stop();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const owner = new GatewayClient(rt.url, { token: "cloud_owner_tok" });
  const stateSnap = await owner.get("/api/v1/state");
  assert.equal(stateSnap.has_local_device, false);

  const presetsRes = await owner.get("/api/v1/worker-presets");
  assert.ok(Array.isArray(presetsRes.presets) && presetsRes.presets.length > 0);
  assert.equal(presetsRes.presets.every((p) => p.installed === false), true, "云端模式不得探测宿主机可执行文件");

  // settings-drawer 在 has_local_device=false 时隐藏 /#local-node 卡片
  const { store } = await import("../src/web/state.js");
  const { renderSettingsDrawer } = await import("../src/web/components/settings-drawer.js");
  store.state = { ...stateSnap, has_local_device: false, devices: [], agents: [], tasks: [], threads: [], schedules: [] };
  const fakeDrawer = { innerHTML: "", querySelector() { return null; }, querySelectorAll() { return []; } };
  renderSettingsDrawer(fakeDrawer, async () => {});
  assert.equal(fakeDrawer.innerHTML.includes("data-local-node-settings-card"), false);

  // 独立 ah ui：物理启停服务与断开（保留 workers.json）
  saveConfigJson(nodeDir, { mode: "device", hubUrl: "http://127.0.0.1:8787", deviceId: "node-1" });
  writeLockedAppEnvVars(nodeDir, { AH_API_TOKEN: "ah_dev_secret_tok" });
  saveWorkersJson(nodeDir, [{ key: "keep-worker", name: "Keep", command: "node -v", enabled: true }]);
  const svcCalls = [];
  localRt = await startLocalControlServer({
    configDir: nodeDir,
    port: 0,
    localNodeOpts: {
      controlServiceFn: async ({ action }) => {
        svcCalls.push(action);
        return { ok: true, action };
      },
    },
  });

  const loginResp = await fetch(localRt.loginUrl, { redirect: "manual" });
  const cookie = loginResp.headers.get("set-cookie")?.split(";")[0] || "";
  const sesRes = await fetch(`${localRt.url}/local-api/v1/session`, { headers: { Cookie: cookie } });
  const { csrf_token: csrf } = await sesRes.json();
  const headers = {
    Cookie: cookie,
    Origin: localRt.url,
    "Sec-Fetch-Site": "same-origin",
    "X-AH-Local-CSRF": csrf,
    "Content-Type": "application/json",
  };

  assert.equal((await fetch(`${localRt.url}/local-api/v1/grants`, { headers })).status, 404);
  assert.equal((await fetch(`${localRt.url}/local-api/v1/confirmations`, { headers })).status, 404);
  assert.equal((await fetch(`${localRt.url}/local-api/v1/service/stop`, { method: "POST", headers, body: "{}" })).status, 200);
  assert.equal((await fetch(`${localRt.url}/local-api/v1/service/start`, { method: "POST", headers, body: "{}" })).status, 200);
  const discRes = await fetch(`${localRt.url}/local-api/v1/connection/disconnect`, { method: "POST", headers, body: "{}" });
  assert.equal(discRes.status, 200);
  assert.deepEqual(svcCalls, ["stop", "start"]);
  assert.equal(loadConfigJson(nodeDir).hubUrl, undefined);
  assert.equal(loadAppEnv(nodeDir).AH_API_TOKEN, undefined);
  assert.equal(loadWorkersJson(nodeDir)[0].key, "keep-worker", "断开连接必须保留 workers.json");
});

test("Phase1: DeviceDetails 工具矩阵仅对固定脚本暴露「执行前问我」，AI 工具隐藏并提供历史 always 恢复入口", async () => {
  const { store, setState } = await import("../src/web/state.js");
  const { renderDeviceDrawer, clearDeviceDrawerCache } = await import("../src/web/components/device-drawer.js");
  const { renderAgentDrawer } = await import("../src/web/components/agent-drawer.js");
  const { renderAddWorkerModal, resetAddWorkerModalState } = await import("../src/web/components/add-worker-modal.js");
  clearDeviceDrawerCache();

  const agents = [
    { id: "dev-ui--claude", kind: "device-worker", device_id: "dev-ui", worker_key: "claude", name: "Claude", enabled: false, approval_policy: "never", metadata: {} },
    { id: "dev-ui--legacy-ai", kind: "device-worker", device_id: "dev-ui", worker_key: "legacy-ai", name: "Legacy AI", enabled: true, approval_policy: "always", metadata: {} },
    { id: "dev-ui--scr", kind: "device-worker", device_id: "dev-ui", worker_key: "scr", name: "Script", enabled: true, approval_policy: "never", metadata: { worker_kind: "script" } },
    { id: "dev-ui--scr-lock", kind: "device-worker", device_id: "dev-ui", worker_key: "scr-lock", name: "Locked Script", enabled: true, approval_policy: "never", metadata: { worker_kind: "script", local_approval_policy: "always" } },
    { id: "cloud-muse", kind: "cloud", name: "Muse", role: "leader", enabled: true, approval_policy: "never", metadata: {} },
  ];
  store.state = {
    devices: [{ id: "dev-ui", name: "My Mac", platform: "darwin", online: true, enabled: true, last_seen_at: Date.now(), capabilities: {} }],
    agents,
    tasks: [],
  };
  setState({ selectedDeviceId: "dev-ui" });

  const makeExpandableRoot = () => {
    const moreButtons = new Map();
    return {
      innerHTML: "",
      moreButtons,
      querySelector() { return null; },
      querySelectorAll(sel) {
        if (sel === "[data-toggle-tool-more]") {
          moreButtons.clear();
          const matches = [...this.innerHTML.matchAll(/data-toggle-tool-more="([^"]+)"/g)];
          return matches.map((m) => {
            const wk = m[1];
            return {
              getAttribute(attr) { return attr === "data-toggle-tool-more" ? wk : null; },
              addEventListener(ev, fn) { if (ev === "click") moreButtons.set(wk, fn); },
            };
          });
        }
        return [];
      },
    };
  };

  // 1) Device Details 顶层工具矩阵：3 列布局，不展示「执行前问我」列头或 AI 工具开关
  const root = makeExpandableRoot();
  renderDeviceDrawer(root, async () => {});
  assert.ok(root.innerHTML.includes("快捷命令"));
  assert.ok(root.innerHTML.includes('id="device-enable-all-btn"'));
  assert.equal(root.innerHTML.includes('data-agent-approval-toggle="dev-ui--claude"'), false, "AI CLI 不得暴露执行前问我开关");
  assert.equal(root.innerHTML.includes('data-agent-approval-toggle="dev-ui--legacy-ai"'), false, "历史 always AI CLI 也不得暴露复选开关");
  const headMatch = /<div class="dev-tool-head">([\s\S]*?)<\/div>/.exec(root.innerHTML);
  assert.ok(headMatch, "应渲染工具矩阵表头");
  assert.equal(headMatch[1].includes("执行前问我"), false, "工具矩阵表头不应包含「执行前问我」列");

  // 展开固定脚本（scr / scr-lock）与 AI 工具（claude / legacy-ai）
  root.moreButtons.get("claude")();
  root.moreButtons.get("legacy-ai")();
  root.moreButtons.get("scr")();
  root.moreButtons.get("scr-lock")();
  assert.equal(root.innerHTML.includes('data-agent-approval-toggle="dev-ui--claude"'), false);
  assert.equal(root.innerHTML.includes('data-ai-legacy-approval-row="claude"'), false, "正常 AI 工具展开项不应出现任何审批提示");
  assert.ok(root.innerHTML.includes('data-ai-legacy-approval-row="legacy-ai"'), "历史 always 的 AI 工具应显示恢复提示");
  assert.ok(root.innerHTML.includes('data-agent-reset-approval="dev-ui--legacy-ai"'), "历史 always 的 AI 工具应提供一键恢复直接执行按钮");
  assert.ok(root.innerHTML.includes('data-agent-approval-toggle="dev-ui--scr"'), "固定脚本展开项应提供执行前问我开关");
  assert.ok(/data-agent-approval-toggle="dev-ui--scr-lock"[^>]*checked[^>]*disabled/.test(root.innerHTML), "本机规则锁定的固定脚本应勾选且禁用");
  assert.ok(root.innerHTML.includes("本机规则要求"));
  setState({ selectedDeviceId: null });

  // 2) Agent Details 抽屉：仅固定脚本渲染 approval_policy 下拉；AI CLI / 云端助手隐藏；历史 always 显示一键恢复按钮
  const blankRoot = () => ({ innerHTML: "", querySelector() { return null; }, querySelectorAll() { return []; } });
  setState({ selectedAgentId: "dev-ui--claude" });
  const rClaude = blankRoot();
  renderAgentDrawer(rClaude, async () => {});
  assert.equal(rClaude.innerHTML.includes('name="approval_policy"'), false, "AI CLI 详情抽屉不得显示 approval_policy 下拉");
  assert.equal(rClaude.innerHTML.includes("data-agent-legacy-approval-note"), false);

  setState({ selectedAgentId: "cloud-muse" });
  const rCloud = blankRoot();
  renderAgentDrawer(rCloud, async () => {});
  assert.equal(rCloud.innerHTML.includes('name="approval_policy"'), false, "云端 AI 助手详情抽屉不得显示 approval_policy 下拉");

  setState({ selectedAgentId: "dev-ui--legacy-ai" });
  const rLegacy = blankRoot();
  renderAgentDrawer(rLegacy, async () => {});
  assert.equal(rLegacy.innerHTML.includes('name="approval_policy"'), false);
  assert.ok(rLegacy.innerHTML.includes('id="drawer-reset-approval-btn"'), "历史 always AI 助手应提供一键恢复直接执行");

  setState({ selectedAgentId: "dev-ui--scr" });
  const rScr = blankRoot();
  renderAgentDrawer(rScr, async () => {});
  assert.ok(rScr.innerHTML.includes('<select name="approval_policy"'), "固定脚本详情抽屉必须保留 approval_policy 下拉");

  setState({ selectedAgentId: "dev-ui--scr-lock" });
  const rScrLock = blankRoot();
  renderAgentDrawer(rScrLock, async () => {});
  assert.ok(/<select name="approval_policy"[^>]*disabled/.test(rScrLock.innerHTML), "本机规则锁定的固定脚本下拉应禁用");
  setState({ selectedAgentId: null });

  // 3) Add Worker 弹窗：AI 工具页签无 approval_policy，快捷命令页签保留
  setState({ showAddWorkerDeviceId: "dev-ui" });
  resetAddWorkerModalState("agent");
  const rAddAi = blankRoot();
  renderAddWorkerModal(rAddAi, async () => {});
  assert.equal(rAddAi.innerHTML.includes('name="approval_policy"'), false, "添加 AI 工具弹窗不得显示 approval_policy");

  resetAddWorkerModalState("script");
  const rAddScr = blankRoot();
  renderAddWorkerModal(rAddScr, async () => {});
  assert.ok(rAddScr.innerHTML.includes('<select name="approval_policy">'), "添加快捷命令弹窗必须保留 approval_policy");
  setState({ showAddWorkerDeviceId: null });

  // 4) 一键恢复直接执行交互：点击 #drawer-reset-approval-btn 应发送 { approval_policy: "never" }
  const { api } = await import("../src/web/api.js");
  const origUpdateAgent = api.updateAgent;
  const prevDoc = globalThis.document;
  globalThis.document = { getElementById() { return null; } };
  const patches = [];
  api.updateAgent = async (id, body) => {
    patches.push({ id, body });
    const target = agents.find((a) => a.id === id);
    if (target && body.approval_policy !== undefined) target.approval_policy = body.approval_policy;
    return { ok: true, agent: target };
  };
  try {
    let resetClick = null;
    const interactiveRoot = {
      innerHTML: "",
      querySelector(sel) {
        if (sel === "#drawer-reset-approval-btn" && this.innerHTML.includes('id="drawer-reset-approval-btn"')) {
          return {
            disabled: false,
            addEventListener(ev, fn) { if (ev === "click") resetClick = fn; },
          };
        }
        return null;
      },
      querySelectorAll() { return []; },
    };
    setState({ selectedAgentId: "dev-ui--legacy-ai" });
    renderAgentDrawer(interactiveRoot, async () => {});
    assert.equal(typeof resetClick, "function", "应绑定一键恢复直接执行点击事件");
    await resetClick({ currentTarget: { disabled: false } });
    assert.deepEqual(patches, [{ id: "dev-ui--legacy-ai", body: { approval_policy: "never" } }]);
    assert.equal(interactiveRoot.innerHTML.includes("data-agent-legacy-approval-note"), false, "恢复后提示卡应立即消失");
    setState({ selectedAgentId: null });
  } finally {
    api.updateAgent = origUpdateAgent;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test("Phase1: parseStrictWindowsCommand 提取后正确解析含空格命令并拒绝 Shell 元字符", () => {
  const okNode = parseStrictWindowsCommand('"C:\\Program Files\\nodejs\\node.exe" "C:\\My Scripts\\run.js" --flag');
  assert.ok(okNode && Array.isArray(okNode.args));
  assert.equal(okNode.args[0], "C:\\My Scripts\\run.js");
  assert.equal(parseStrictWindowsCommand("node.exe a.js & whoami"), null);
  assert.equal(parseStrictWindowsCommand("node.exe a.js | more"), null);
  assert.equal(parseStrictWindowsCommand('node.exe "unclosed'), null);
});

test("device-drawer 展开/收起工具「更多」保留滚动位置、最小化露出溢出卡片且不重复请求自检", async () => {
  const { store, setState } = await import("../src/web/state.js");
  const { api } = await import("../src/web/api.js");
  const { renderDeviceDrawer, clearDeviceDrawerCache } = await import("../src/web/components/device-drawer.js");
  clearDeviceDrawerCache();

  const origGetDoctor = api.getDeviceDoctor;
  let doctorCalls = 0;
  api.getDeviceDoctor = async () => {
    doctorCalls += 1;
    return { report: { summary: { ok: 1, info: 0, warn: 0, fail: 0 }, checks: [] } };
  };

  try {
    store.state = {
      devices: [
        { id: "dev-scroll-1", name: "Mac 1", platform: "darwin", online: true, enabled: true, last_seen_at: Date.now(), capabilities: {} },
        { id: "dev-scroll-2", name: "Mac 2", platform: "darwin", online: true, enabled: true, last_seen_at: Date.now(), capabilities: {} },
      ],
      agents: [
        { id: "dev-scroll-1--claude", kind: "device-worker", device_id: "dev-scroll-1", worker_key: "claude", name: "Claude", enabled: true, metadata: {} },
        { id: "dev-scroll-1--codex", kind: "device-worker", device_id: "dev-scroll-1", worker_key: "codex", name: "Codex", enabled: true, metadata: {} },
        { id: "dev-scroll-2--claude", kind: "device-worker", device_id: "dev-scroll-2", worker_key: "claude", name: "Claude", enabled: true, metadata: {} },
      ],
      tasks: [],
    };
    setState({ selectedDeviceId: "dev-scroll-1" });

    let currentPanel = null;
    let cardRect = { top: 200, bottom: 320 };
    const panelRect = { top: 0, bottom: 600 };
    const moreButtons = new Map();
    const focusCalls = [];

    const makePanel = (deviceId) => ({
      scrollTop: 0,
      getAttribute(attr) { return attr === "data-device-drawer-panel" ? deviceId : null; },
      getBoundingClientRect() { return panelRect; },
      querySelector(sel) {
        if (sel.startsWith('[data-device-tool-row="')) {
          return { getBoundingClientRect: () => cardRect };
        }
        return null;
      },
    });

    const root = {
      _html: "",
      get innerHTML() { return this._html; },
      set innerHTML(val) {
        this._html = val;
        const m = /data-device-drawer-panel="([^"]+)"/.exec(val);
        currentPanel = m ? makePanel(m[1]) : null;
      },
      querySelector(sel) {
        if (sel === ".drawer-panel") return currentPanel;
        const btnMatch = /^\[data-toggle-tool-more="([^"]+)"\]$/.exec(sel);
        if (btnMatch && this._html.includes(`data-toggle-tool-more="${btnMatch[1]}"`)) {
          return { focus(opts) { focusCalls.push({ wk: btnMatch[1], opts }); } };
        }
        return null;
      },
      querySelectorAll(sel) {
        if (sel === "[data-toggle-tool-more]") {
          moreButtons.clear();
          return [...this._html.matchAll(/data-toggle-tool-more="([^"]+)"/g)].map((m) => ({
            getAttribute(attr) { return attr === "data-toggle-tool-more" ? m[1] : null; },
            addEventListener(ev, fn) { if (ev === "click") moreButtons.set(m[1], fn); },
          }));
        }
        return [];
      },
    };

    renderDeviceDrawer(root, async () => {});
    // 等待首次 loadDoctor 写入缓存
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(doctorCalls, 1);

    // 1) 滚动到底部后展开已完全可见的工具：scrollTop 必须保持 420，不跳回 0，也不重复拉取自检
    currentPanel.scrollTop = 420;
    cardRect = { top: 200, bottom: 480 };
    moreButtons.get("codex")();
    assert.equal(currentPanel.scrollTop, 420, "展开工具后 scrollTop 必须保持原位");
    assert.equal(root.innerHTML.includes('data-tool-more-body="codex"'), true);
    assert.equal(doctorCalls, 1, "已缓存自检时展开/收起不应重复请求 doctor");
    assert.deepEqual(focusCalls.at(-1), { wk: "codex", opts: { preventScroll: true } });

    // 2) 收起工具：scrollTop 仍保持 420
    moreButtons.get("codex")();
    assert.equal(currentPanel.scrollTop, 420, "收起工具后 scrollTop 必须保持原位");
    assert.equal(root.innerHTML.includes('data-tool-more-body="codex"'), false);

    // 3) 展开底部溢出的工具：只向下微调露出卡片（+12px 留白，且不超过 card.top 保护工具标题）
    currentPanel.scrollTop = 300;
    cardRect = { top: 520, bottom: 700 };
    moreButtons.get("claude")();
    assert.equal(currentPanel.scrollTop, 412, "溢出底部时应仅向下微调 overflow+12");

    // 4) 展开超高卡片时，最多滚动 card.top 避免把工具标题滚出顶部
    currentPanel.scrollTop = 300;
    cardRect = { top: 80, bottom: 900 };
    moreButtons.get("codex")();
    assert.equal(currentPanel.scrollTop, 380, "超高卡片不得把工具标题滚出抽屉顶部");

    // 5) 切换到另一台设备时，不沿用上一台设备的 scrollTop
    setState({ selectedDeviceId: "dev-scroll-2" });
    renderDeviceDrawer(root, async () => {});
    assert.equal(currentPanel.scrollTop, 0, "切换不同设备应从顶部开始");
  } finally {
    api.getDeviceDoctor = origGetDoctor;
    clearDeviceDrawerCache();
  }
});
