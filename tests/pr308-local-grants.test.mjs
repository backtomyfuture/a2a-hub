// PR #308 第一组回归测试：覆盖 P1-1、P1-2、P1-4、P2-1、P2-2。
// 全部使用隔离临时目录 / HOME / AH_HOME、回环 Hub、本地控制服务与替身执行器，绝不触碰真实配置、外部网络或真实消息。

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runDeviceJoin } from "../src/cli/setup.mjs";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { LOCAL_SESSION_COOKIE_NAME, startLocalControlServer } from "../src/client/local-control-server.mjs";
import { KNOWN_CLIS, discoverLocalWorkers } from "../src/core/cli-catalog.mjs";
import {
  loadAppEnv,
  loadWorkersJson,
  saveConfigJson,
  saveWorkersJson,
  writeLockedAppEnvVars,
} from "../src/core/config.mjs";
import {
  buildControlledDiscoveredWorkers,
  evaluateToolGrantCapabilities,
  getDeviceGrants,
  grantDeviceWorker,
  initDeviceGrants,
  isLocalHubGrantDevice,
  isPairedGrantDevice,
  isRemotePairedDevice,
  parseStrictWindowsCommand,
  resolveEffectiveGrantedWorker,
  validateGrantCommandForMode,
} from "../src/core/device-grants.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { renderWorkerCommand } from "../src/core/receipt.mjs";
import { serializeAgent } from "../src/store/serialize.mjs";
import { resolveAgentAvailability } from "../src/web/agent-view-model.js";
import { renderAgentDrawer, refreshAgentDrawerStatus } from "../src/web/components/agent-drawer.js";
import { renderDeviceDrawer } from "../src/web/components/device-drawer.js";
import { mountLocalNodePanel } from "../src/web/components/local-node-panel.js";
import { setLocale } from "../src/web/i18n.js";
import { setState } from "../src/web/state.js";
import { renderAgentsView } from "../src/web/views/agents.js";

const SILENT_LOGGER = { log() {}, info() {}, warn() {}, error() {}, debug() {} };

// 模拟 macOS 唤醒时仍会用宿主的临时目录。两种命令解析器均接受带引号的正斜杠路径。
function scriptCommand(file) {
  return `node "${file.split(path.sep).join("/")}"`;
}

function setupTestDir(t, prefix) {
  // Windows 必须先停服务并关闭 SQLite，再删除临时目录。
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const cleanup = new AsyncDisposableStack();
  cleanup.defer(() => fs.rmSync(root, { recursive: true, force: true }));
  t.after(() => cleanup.disposeAsync());
  return { root, cleanup };
}

function rawHttpRequest({ port, method = "GET", path: reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path: reqPath, headers },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try { json = text ? JSON.parse(text) : null; } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on("error", reject);
    if (body !== null) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

async function loginLocal(rt) {
  const u = new URL(rt.loginUrl);
  const r = await rawHttpRequest({
    port: rt.port,
    method: "GET",
    path: `${u.pathname}${u.search}`,
    headers: { Host: `127.0.0.1:${rt.port}` },
  });
  assert.equal(r.status, 302);
  const rawCookie = Array.isArray(r.headers["set-cookie"]) ? r.headers["set-cookie"][0] : String(r.headers["set-cookie"] || "");
  assert.match(rawCookie, new RegExp(`${LOCAL_SESSION_COOKIE_NAME}=`));
  const cookiePair = rawCookie.split(";")[0];
  const ses = await rawHttpRequest({
    port: rt.port,
    method: "GET",
    path: "/local-api/v1/session",
    headers: { Host: `127.0.0.1:${rt.port}`, Cookie: cookiePair },
  });
  assert.equal(ses.status, 200);
  const origin = `http://127.0.0.1:${rt.port}`;
  return {
    session: ses.json,
    readHeaders: { Host: `127.0.0.1:${rt.port}`, Cookie: cookiePair },
    writeHeaders: {
      Host: `127.0.0.1:${rt.port}`,
      Cookie: cookiePair,
      Origin: origin,
      "Sec-Fetch-Site": "same-origin",
      "X-AH-Local-CSRF": ses.json.csrf_token,
      "Content-Type": "application/json",
    },
  };
}

function makeFakeElement() {
  const el = {
    innerHTML: "",
    textContent: "",
    hidden: false,
    className: "",
    value: "",
    checked: false,
    dataset: {},
    options: [],
    elements: {},
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    classList: { toggle() {}, add() {}, remove() {} },
    scrollIntoView() {},
  };
  return el;
}

function createInteractivePanelContainer() {
  const clickHandlers = new Map();
  const container = {
    _html: "",
    get innerHTML() { return this._html; },
    set innerHTML(val) {
      this._html = String(val || "");
      clickHandlers.clear();
    },
    querySelectorAll(sel) {
      if (sel === ".ln-tab") {
        return [...this._html.matchAll(/data-tab="([^"]+)"/g)].map((m) => ({
          dataset: { tab: m[1] },
          addEventListener(ev, fn) {
            if (ev === "click") clickHandlers.set(`tab:${m[1]}`, fn);
          },
        }));
      }
      return [];
    },
    querySelector(sel) {
      if (sel === "#ln-grant-form" && this._html.includes('id="ln-grant-form"')) {
        const modeOptions = [...this._html.matchAll(/<select name="mode"[\s\S]*?<\/select>/g)]
          .flatMap((block) => [...block[0].matchAll(/<option value="([^"]*)"[^>]*>([^<]*)<\/option>/g)])
          .map((m) => ({ value: m[1], textContent: m[2], disabled: false, hidden: false }));
        const accessOptions = [...this._html.matchAll(/<select name="access_level"[\s\S]*?<\/select>/g)]
          .flatMap((block) => [...block[0].matchAll(/<option value="([^"]*)"[^>]*>([^<]*)<\/option>/g)])
          .map((m) => ({ value: m[1], textContent: m[2], disabled: false, hidden: false }));
        const workerSelect = {
          value: "",
          _listeners: {},
          addEventListener(ev, fn) { this._listeners[ev] = fn; },
          change(v) { this.value = v; this._listeners.change?.(); },
        };
        const modeSelect = {
          value: "",
          options: modeOptions,
          _listeners: {},
          addEventListener(ev, fn) { this._listeners[ev] = fn; },
          change(v) { this.value = v; this._listeners.change?.(); },
        };
        const accessSelect = { value: "", options: accessOptions, disabled: false };
        const hintEl = { textContent: "" };
        const reconfirmRow = { hidden: true };
        const reconfirmText = { textContent: "" };
        const reconfirmInput = { checked: false };
        const form = {
          elements: {
            worker_key: workerSelect,
            mode: modeSelect,
            access_level: accessSelect,
            confirm_command_change: reconfirmInput,
          },
          querySelector(q) {
            if (q === "[data-grant-mode-hint]") return hintEl;
            if (q === "[data-grant-reconfirm-row]") return reconfirmRow;
            if (q === "[data-grant-reconfirm-text]") return reconfirmText;
            return null;
          },
          addEventListener() {},
        };
        container._grantForm = { form, workerSelect, modeSelect, accessSelect, hintEl, reconfirmRow, reconfirmText };
        return form;
      }
      return null;
    },
    async clickTab(name) {
      const fn = clickHandlers.get(`tab:${name}`);
      assert.ok(fn, `找不到 tab: ${name}`);
      await fn();
    },
  };
  return container;
}

// ============================================================================
// P1-1: 受控再次扫描只合并，不丢写入权限、模板、脚本、自定义项及个性设置
// ============================================================================

test("P1-1: 受控连续扫描两次与空扫描均保留写入授权、脚本、自定义模型与个性设置，命令变更不自动转移授权", async (t) => {
  const { root, cleanup } = setupTestDir(t, "ah-p1-1-");
  const devDir = path.join(root, "dev");
  const wsDir = path.join(root, "repo");
  const homeDir = path.join(root, "home");
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  await runDeviceJoin({
    configDir: devDir,
    joinUrl: "http://127.0.0.1:8787",
    deviceId: "dev-merge",
    token: "ah_dev_merge_secret",
    paired: true,
    skipSkill: true,
    io: SILENT_LOGGER,
  });

  // 预置一个用户脚本、一个自定义工具，后续由扫描发现 codex + 新工具 pi
  saveWorkersJson(devDir, [
    {
      key: "my-script",
      kind: "script",
      name: "我的脚本",
      command: "node scripts/daily.mjs",
      approval_policy: "always",
      output_mode: "json",
      summary: "每日检查脚本",
      enabled: false,
      grant_managed: true,
    },
    {
      key: "custom-tool",
      name: "自定义工具",
      platform: "custom",
      command: "custom-cli --run",
      models: ["custom-only-model"],
      summary: "自定义个性说明",
      timeout_sec: 1234,
      enabled: false,
      grant_managed: false,
    },
  ]);

  let scanList = [
    {
      key: "codex",
      name: "Codex CLI",
      platform: "codex",
      command: "/opt/homebrew/bin/codex exec --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} -",
      output_mode: "jsonl",
      models: ["gpt-5"],
    },
  ];

  const rt = await startLocalControlServer({
    configDir: devDir,
    port: 0,
    localNodeOpts: {
      homeDir,
      discoverLocalWorkersFn: async () => scanList,
    },
  });
  cleanup.defer(() => rt.close());

  const auth = await loginLocal(rt);

  // 首次扫描：新增 codex（默认禁用只读），并保留原有脚本和自定义工具
  const scan1 = await rawHttpRequest({
    port: rt.port,
    method: "POST",
    path: "/local-api/v1/workers/scan",
    headers: auth.writeHeaders,
    body: {},
  });
  assert.equal(scan1.status, 200);
  assert.deepEqual(scan1.json.added, ["codex"]);
  assert.equal(scan1.json.workers.some((w) => w.key === "my-script"), true);
  assert.equal(scan1.json.workers.some((w) => w.key === "custom-tool"), true);

  // 为 codex 添加自定义模型与个性设置，并授予 restricted / workspace-write 写入权限
  const beforeGrant = loadWorkersJson(devDir).map((w) =>
    w.key === "codex"
      ? { ...w, models: ["my-custom-codex-model", ...w.models], summary: "我的写入 Codex", timeout_sec: 1800, default_model: "my-custom-codex-model" }
      : w
  );
  saveWorkersJson(devDir, beforeGrant);

  const grantRes = await rawHttpRequest({
    port: rt.port,
    method: "POST",
    path: "/local-api/v1/grants/worker",
    headers: auth.writeHeaders,
    body: {
      workerKey: "codex",
      workspaceName: "repo",
      path: wsDir,
      mode: "restricted",
      accessLevel: "workspace-write",
    },
  });
  assert.equal(grantRes.status, 200);
  const grantedCodex = loadWorkersJson(devDir).find((w) => w.key === "codex");
  assert.match(grantedCodex.command, /--sandbox workspace-write/);

  // 再次扫描（新增一个默认关闭的工具 goose，验证连续两次扫描幂等）
  scanList = [
    ...scanList,
    {
      key: "goose",
      name: "Goose",
      platform: "goose",
      command: "/opt/homebrew/bin/goose run --text {prompt}",
    },
  ];
  for (let i = 0; i < 2; i += 1) {
    const res = await rawHttpRequest({
      port: rt.port,
      method: "POST",
      path: "/local-api/v1/workers/scan",
      headers: auth.writeHeaders,
      body: {},
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.reconfirm_required, []);
    const disk = loadWorkersJson(devDir);
    const codex = disk.find((w) => w.key === "codex");
    assert.match(codex.command, /--sandbox workspace-write/, `第 ${i + 1} 次重扫不得把写入命令覆盖回 read-only`);
    assert.equal(codex.summary, "我的写入 Codex");
    assert.equal(codex.timeout_sec, 1800);
    assert.equal(codex.default_model, "my-custom-codex-model");
    assert.ok(codex.models.includes("my-custom-codex-model"), "自定义模型必须保留");
    assert.ok(codex.models.includes("gpt-5"));
    assert.ok(disk.find((w) => w.key === "my-script"), "脚本必须保留");
    assert.equal(disk.find((w) => w.key === "my-script").approval_policy, "always");
    assert.ok(disk.find((w) => w.key === "custom-tool"), "自定义工具必须保留");
    assert.equal(disk.find((w) => w.key === "custom-tool").summary, "自定义个性说明");
    const goose = disk.find((w) => w.key === "goose");
    assert.ok(goose);
    assert.equal(goose.enabled, false, "新发现工具必须默认关闭");
    assert.equal(getDeviceGrants(devDir).grants.goose, undefined, "新发现工具不得自动授权");

    // 校验当前写入授权仍然通过执行前校验，不会返回 sandbox_mismatch
    const eff = resolveEffectiveGrantedWorker(codex, getDeviceGrants(devDir).grants.codex);
    assert.equal(eff.ok, true, `重扫后校验应通过，实际: ${JSON.stringify(eff)}`);
  }

  // 空扫描：绝不清空既有工具、脚本、自定义项与写入授权
  scanList = [];
  const emptyRes = await rawHttpRequest({
    port: rt.port,
    method: "POST",
    path: "/local-api/v1/workers/scan",
    headers: auth.writeHeaders,
    body: {},
  });
  assert.equal(emptyRes.status, 200);
  const afterEmpty = loadWorkersJson(devDir);
  assert.deepEqual(
    afterEmpty.map((w) => w.key).sort(),
    ["codex", "custom-tool", "goose", "my-script"]
  );
  assert.match(afterEmpty.find((w) => w.key === "codex").command, /--sandbox workspace-write/);
  assert.equal(getDeviceGrants(devDir).grants.codex.access_level, "workspace-write");

  // 程序路径变化：不把既有授权自动转给新命令，必须标记 reconfirm_required
  scanList = [
    {
      key: "codex",
      name: "Codex CLI",
      platform: "codex",
      command: "/tmp/other-location/codex exec --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} -",
      output_mode: "jsonl",
    },
  ];
  const changedRes = await rawHttpRequest({
    port: rt.port,
    method: "POST",
    path: "/local-api/v1/workers/scan",
    headers: auth.writeHeaders,
    body: {},
  });
  assert.equal(changedRes.status, 200);
  assert.deepEqual(changedRes.json.reconfirm_required, ["codex"]);
  const afterChanged = loadWorkersJson(devDir).find((w) => w.key === "codex");
  assert.equal(afterChanged.command.includes("/tmp/other-location/codex"), false, "既有授权不得静默转给新路径命令");
  assert.match(afterChanged.command, /\/opt\/homebrew\/bin\/codex/);
  assert.equal(afterChanged.grant_reconfirm_required, true);
  assert.match(afterChanged.grant_pending_command, /\/tmp\/other-location\/codex/);

  // 显式传 confirmCommandChange: true 才切换到新命令并递增 grant_generation
  const prevGen = getDeviceGrants(devDir).grants.codex.grant_generation;
  const confirmRes = await rawHttpRequest({
    port: rt.port,
    method: "POST",
    path: "/local-api/v1/grants/worker",
    headers: auth.writeHeaders,
    body: {
      workerKey: "codex",
      workspaceName: "repo",
      path: wsDir,
      mode: "restricted",
      accessLevel: "workspace-write",
      confirmCommandChange: true,
    },
  });
  assert.equal(confirmRes.status, 200);
  const confirmedCodex = loadWorkersJson(devDir).find((w) => w.key === "codex");
  assert.match(confirmedCodex.command, /\/tmp\/other-location\/codex exec --sandbox workspace-write/);
  assert.equal(confirmedCodex.grant_reconfirm_required, undefined);
  assert.equal(getDeviceGrants(devDir).grants.codex.grant_generation, prevGen + 1);
});

// ============================================================================
// P1-2: 区分本机受控与远程配对（iMessage、表述、T3 UI、本机脚本管理与审批）
// ============================================================================

test("P1-2: 内嵌 Mac iMessage 配置/上报/执行一致，本机与远程配对均保留 T3 授权 UI，本机脚本保留审批且远端仍受限", async (t) => {
  const { root, cleanup } = setupTestDir(t, "ah-p1-2-");
  const hubDir = path.join(root, "hub");
  const remoteDir = path.join(root, "remote");
  const wsDir = path.join(root, "ws");
  const homeDir = path.join(root, "home");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  // 1) 初始化本机 Hub（含 device-grants.json，非 paired）
  saveConfigJson(hubDir, { mode: "hub", listen: "127.0.0.1:0", deviceId: "local-mac" });
  writeLockedAppEnvVars(hubDir, {
    AH_API_TOKEN: "ah_owner_p12_local_secret",
    AH_IMESSAGE_WAKE: "1",
    AH_IMESSAGE_WAKE_TARGETS: "+8613800138000",
  });
  initDeviceGrants(hubDir, { deviceId: "local-mac", clearSessions: false });
  assert.equal(isPairedGrantDevice(hubDir), true);
  assert.equal(isLocalHubGrantDevice(hubDir), true);
  assert.equal(isRemotePairedDevice(hubDir), false);

  // 验证内嵌 Mac DeviceDaemon 执行 _handlePendingWakes 真正调用替身一次（不再报 grant_remote_control_forbidden）
  const sentWakes = [];
  const reportedWakes = [];
  const daemon = new DeviceDaemon({
    configDir: hubDir,
    homeDir,
    deviceId: "local-mac",
    embedded: true,
    platform: "darwin",
    env: {},
    client: {
      baseUrl: "http://127.0.0.1:8787",
      reportWakeResult: async (_devId, res) => { reportedWakes.push(res); },
    },
    imessageSenderFn: async (opts) => {
      sentWakes.push(opts);
      return { ok: true, latency_ms: 5 };
    },
    logger: SILENT_LOGGER,
  });
  assert.equal(daemon.imessageWakeReady, true);
  await daemon._handlePendingWakes([
    {
      wake_id: "wk_1",
      agent_id: "ag_1",
      channel: "imessage",
      target: "+8613800138000",
      message: "[A2A-WAKE] ping",
      expires_at: Date.now() + 60_000,
    },
  ]);
  assert.equal(sentWakes.length, 1, "内嵌 Mac 唤醒替身必须收到一次指令");
  assert.equal(reportedWakes.length, 1);
  assert.equal(reportedWakes[0].ok, true);
  await daemon.stop({ graceMs: 0 });

  // 验证 local-node API 在本机 Hub 模式下：iMessage 可配置、T3 可访问、脚本可创建但默认禁用且遵循信任与审批
  const scriptFile = path.join(hubDir, "scripts", "ok.mjs");
  fs.mkdirSync(path.dirname(scriptFile), { recursive: true });
  fs.writeFileSync(scriptFile, 'console.log(JSON.stringify({ summary: "ok" }));\n', "utf8");

  const hubCtrl = await startLocalControlServer({
    configDir: hubDir,
    port: 0,
    localNodeOpts: {
      platform: "darwin",
      homeDir,
      sendMacImessageFn: async (opts) => ({ ok: true, target: opts.target, latency_ms: 3 }),
      authorizeT3McpFn: async ({ authMode }) => ({ ok: true, method: authMode, access: "full-access", expires_at: Date.now() + 60_000 }),
    },
  });
  cleanup.defer(() => hubCtrl.close());
  const hubAuth = await loginLocal(hubCtrl);
  assert.equal(hubAuth.session.paired, false);
  assert.equal(hubAuth.session.grant_controlled, true);
  assert.equal(hubAuth.session.is_local_hub, true);

  const hubImSave = await rawHttpRequest({
    port: hubCtrl.port,
    method: "PUT",
    path: "/local-api/v1/imessage",
    headers: hubAuth.writeHeaders,
    body: { enabled: true, targets: "+8613900139000" },
  });
  assert.equal(hubImSave.status, 200);
  assert.equal(hubImSave.json.imessage.supported, true);
  assert.equal(hubImSave.json.imessage.enabled, true);
  assert.equal(loadAppEnv(hubDir).AH_IMESSAGE_WAKE_TARGETS, "+8613900139000");

  // 本机 Hub：禁止直接 PUT 自由 agent 命令，允许本机脚本（强制禁用、拒绝 risk）
  const hubAgentPut = await rawHttpRequest({
    port: hubCtrl.port,
    method: "PUT",
    path: "/local-api/v1/workers/custom-agent",
    headers: hubAuth.writeHeaders,
    body: { kind: "agent", command: "bash -c whoami" },
  });
  assert.equal(hubAgentPut.status, 403);

  const hubScriptRisk = await rawHttpRequest({
    port: hubCtrl.port,
    method: "PUT",
    path: "/local-api/v1/workers/job",
    headers: hubAuth.writeHeaders,
    body: { kind: "script", command: scriptCommand(scriptFile), approval_policy: "risk" },
  });
  assert.equal(hubScriptRisk.status, 400);
  assert.equal(hubScriptRisk.json.error, "invalid_approval_policy");

  const hubScriptOk = await rawHttpRequest({
    port: hubCtrl.port,
    method: "PUT",
    path: "/local-api/v1/workers/job",
    headers: hubAuth.writeHeaders,
    body: { kind: "script", command: scriptCommand(scriptFile), approval_policy: "always", description: "测试脚本" },
  });
  assert.equal(hubScriptOk.status, 200, hubScriptOk.json?.message);
  assert.equal(hubScriptOk.json.requires_trusted_grant, true);
  assert.equal(hubScriptOk.json.worker.enabled, false, "新增脚本必须默认禁用等待显式信任授权");
  assert.equal(hubScriptOk.json.worker.approval_policy, "always");

  // 脚本不支持 restricted / strict，仅支持显式 trusted 并保留 approval_policy: always
  assert.throws(
    () => grantDeviceWorker(hubDir, { workerKey: "job", workspaceName: "ws", path: wsDir, mode: "restricted" }, { homeDir }),
    { code: "script_worker_forbidden" }
  );
  assert.throws(
    () => grantDeviceWorker(hubDir, { workerKey: "job", workspaceName: "ws", path: wsDir, mode: "strict" }, { homeDir }),
    { code: "script_worker_forbidden" }
  );
  const grantedScript = grantDeviceWorker(
    hubDir,
    { workerKey: "job", workspaceName: "ws", path: wsDir, mode: "trusted", accessLevel: "workspace-write" },
    { homeDir }
  );
  assert.equal(grantedScript.grants.job.mode, "trusted");
  assert.equal(loadWorkersJson(hubDir).find((w) => w.key === "job").approval_policy, "always");

  // 修改脚本 approval_policy（always -> never）必须撤销旧授权，要求重新信任授权
  const hubScriptEdit = await rawHttpRequest({
    port: hubCtrl.port,
    method: "PUT",
    path: "/local-api/v1/workers/job",
    headers: hubAuth.writeHeaders,
    body: { kind: "script", command: scriptCommand(scriptFile), approval_policy: "never" },
  });
  assert.equal(hubScriptEdit.status, 200);
  assert.equal(hubScriptEdit.json.regrant_required, true);
  assert.equal(getDeviceGrants(hubDir).grants.job, undefined);

  // 本机 Hub：T3 授权流程可用
  const hubT3Pair = await rawHttpRequest({
    port: hubCtrl.port,
    method: "POST",
    path: "/local-api/v1/t3-auth/pair",
    headers: hubAuth.writeHeaders,
    body: { base_dir: path.join(root, "t3-hub"), mode: "headless" },
  });
  assert.equal(hubT3Pair.status, 200);
  assert.equal(hubT3Pair.json.ok, true);

  // 2) 远端配对设备：继续禁止 iMessage 与脚本编辑，但保留 T3 本地 OAuth 授权流程
  await runDeviceJoin({
    configDir: remoteDir,
    joinUrl: "http://127.0.0.1:8787",
    deviceId: "remote-mac",
    token: "ah_dev_remote_secret",
    paired: true,
    skipSkill: true,
    io: SILENT_LOGGER,
  });
  assert.equal(isRemotePairedDevice(remoteDir), true);
  assert.equal(isLocalHubGrantDevice(remoteDir), false);

  const remoteDaemon = new DeviceDaemon({
    configDir: remoteDir,
    homeDir,
    deviceId: "remote-mac",
    embedded: false,
    platform: "darwin",
    env: { AH_IMESSAGE_WAKE: "1", AH_IMESSAGE_WAKE_TARGETS: "+8613800138000" },
    client: {
      baseUrl: "http://127.0.0.1:8787",
      reportWakeResult: async (_devId, res) => { reportedWakes.push(res); },
    },
    imessageSenderFn: async (opts) => {
      sentWakes.push(opts);
      return { ok: true };
    },
    logger: SILENT_LOGGER,
  });
  await remoteDaemon._handlePendingWakes([
    {
      wake_id: "wk_remote",
      agent_id: "ag_2",
      channel: "imessage",
      target: "+8613800138000",
      message: "[A2A-WAKE] ping",
      expires_at: Date.now() + 60_000,
    },
  ]);
  assert.equal(sentWakes.length, 1, "远端配对设备必须继续拒绝唤醒指令");
  assert.equal(reportedWakes[1].error_code, "grant_remote_control_forbidden");
  await remoteDaemon.stop({ graceMs: 0 });

  const remoteCtrl = await startLocalControlServer({
    configDir: remoteDir,
    port: 0,
    localNodeOpts: {
      platform: "darwin",
      homeDir,
      authorizeT3McpFn: async ({ authMode }) => ({ ok: true, method: authMode, access: "full-access", expires_at: Date.now() + 60_000 }),
    },
  });
  cleanup.defer(() => remoteCtrl.close());
  const remoteAuth = await loginLocal(remoteCtrl);
  assert.equal(remoteAuth.session.paired, true);
  assert.equal(remoteAuth.session.is_local_hub, false);

  const remoteImPut = await rawHttpRequest({
    port: remoteCtrl.port,
    method: "PUT",
    path: "/local-api/v1/imessage",
    headers: remoteAuth.writeHeaders,
    body: { enabled: true, targets: "+8613800138000" },
  });
  assert.equal(remoteImPut.status, 403);
  assert.equal(remoteImPut.json.error, "paired_imessage_forbidden");

  const remoteScriptPut = await rawHttpRequest({
    port: remoteCtrl.port,
    method: "PUT",
    path: "/local-api/v1/workers/job",
    headers: remoteAuth.writeHeaders,
    body: { kind: "script", command: scriptCommand(scriptFile), approval_policy: "always" },
  });
  assert.equal(remoteScriptPut.status, 403);
  assert.equal(remoteScriptPut.json.error, "paired_script_forbidden");

  const remoteT3Pair = await rawHttpRequest({
    port: remoteCtrl.port,
    method: "POST",
    path: "/local-api/v1/t3-auth/pair",
    headers: remoteAuth.writeHeaders,
    body: { base_dir: path.join(root, "t3-remote"), mode: "headless" },
  });
  assert.equal(remoteT3Pair.status, 200);
  assert.equal(remoteT3Pair.json.ok, true);

  // 3) 面板 UI 验证：本机 Hub 显示「本机中台授权与暂停」、脚本管理与 T3+iMessage；远端配对显示 T3 授权且隐藏 iMessage 和脚本管理
  const prevWindow = globalThis.window;
  const prevFetch = globalThis.fetch;
  try {
    globalThis.window = { location: { hostname: "127.0.0.1" } };
    for (const [label, isLocal] of [["hub", true], ["remote", false]]) {
      globalThis.fetch = async (urlStr) => {
        const u = String(urlStr);
        let payload = { ok: true };
        if (u.endsWith("/session")) {
          payload = { ok: true, mode: isLocal ? "hub" : "device", paired: !isLocal, grant_controlled: true, is_local_hub: isLocal, csrf_token: "c", platform: "darwin" };
        } else if (u.endsWith("/connection")) {
          payload = {
            ok: true,
            connection: {
              mode: isLocal ? "hub" : "device",
              paired: !isLocal,
              grant_controlled: true,
              is_local_hub: isLocal,
              listen: "127.0.0.1:8787",
              hub_url: "http://127.0.0.1:8787",
              device_id: label,
              has_token: true,
              platform: "darwin",
              daemon_lock: { status: "running", pid: 1 },
              service: { installed: false },
              imessage: { supported: isLocal, enabled: isLocal, targets: isLocal ? ["+8613800138000"] : [] },
            },
          };
        } else if (u.endsWith("/workers")) {
          payload = { ok: true, workers: [], presets: [] };
        } else if (u.endsWith("/grants")) {
          payload = { ok: true, paired: !isLocal, grant_controlled: true, is_local_hub: isLocal, grants: { grants: {}, workspaces: {} } };
        } else if (u.endsWith("/t3-auth")) {
          payload = { ok: true, items: [{ worker_key: "t3", name: "T3 Code", base_dir: "/tmp/.t3", ready: false, server_online: true }] };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
      };
      const container = createInteractivePanelContainer();
      const panel = mountLocalNodePanel(container, { apiBase: "/api/v1/local-node" });
      await panel.refresh();
      if (isLocal) {
        assert.match(container.innerHTML, /本机中台授权与暂停/);
        assert.equal(container.innerHTML.includes("ah join --pair"), false);
        assert.equal(container.innerHTML.includes("ln-grant-revoke"), false);
        await container.clickTab("workers");
        assert.ok(container.innerHTML.includes('data-local-hub-script-card="1"'));
        assert.equal(container.innerHTML.includes('value="risk"'), false, "本机脚本表单不得提供 risk 假选项");
        await container.clickTab("auth");
        assert.ok(container.innerHTML.includes('data-t3-auth-card="1"'));
        assert.ok(container.innerHTML.includes("ln-imessage-form"));
      } else {
        assert.match(container.innerHTML, /配对设备本机控制与撤权/);
        assert.ok(container.innerHTML.includes("ln-grant-revoke"));
        await container.clickTab("workers");
        assert.equal(container.innerHTML.includes('data-local-hub-script-card="1"'), false);
        await container.clickTab("auth");
        assert.ok(container.innerHTML.includes('data-t3-auth-card="1"'), "远端配对机也必须保留 T3 授权页");
        assert.equal(container.innerHTML.includes("ln-imessage-form"), false, "远端配对机应隐藏 iMessage");
      }
      panel.destroy();
    }
  } finally {
    globalThis.window = prevWindow;
    globalThis.fetch = prevFetch;
  }
});

// ============================================================================
// P1-4: Windows 含空格路径与 Node+脚本受限命令识别，不放宽准入
// ============================================================================

test("P1-4: Windows 含空格可执行文件与 Node+脚本受限命令识别正确，且仍拒绝 Shell 注入/危险参数", () => {
  for (const userDir of ["Jane", "Jane Smith", "RUNNER~1", "Tools(32)"]) {
    const homeDir = path.win32.join("C:\\Users", userDir);
    const binaries = new Map(["claude", "codex"].map((bin) => [
      bin, path.win32.join(homeDir, "AppData", "Roaming", "npm", `${bin}.cmd`),
    ]));
    const found = discoverLocalWorkers({
      platform: "win32",
      homeDir,
      defaultCwd: homeDir,
      whichFn: (bin) => binaries.get(bin) || null,
      env: {},
    });
    assert.equal(found.length, binaries.size);
    const controlled = buildControlledDiscoveredWorkers(found, { platform: "win32" });
    assert.equal(controlled.length, binaries.size);
    for (const worker of controlled) {
      const label = `${userDir} / ${worker.key}`;
      const caps = evaluateToolGrantCapabilities(worker, { platform: "win32" });
      assert.equal(caps.sandboxSupported, true, label);
      assert.ok(worker.command, `${label} 应生成受限命令`);
      const rendered = renderWorkerCommand({ worker, homeDir, platform: "win32", env: {}, prompt: "ok" });
      assert.equal(parseStrictWindowsCommand(rendered)?.file, binaries.get(worker.key), label);
      assert.match(worker.command, worker.key === "codex" ? /--sandbox read-only/ : /--permission-mode plan --tools ""/, label);
      assert.equal(worker.command.includes("dangerously"), false, label);
      for (const mode of ["restricted", "strict"]) {
        const check = validateGrantCommandForMode(worker.command, {
          mode, accessLevel: "read-only", specKey: worker.key, sandboxRequired: true, platform: "win32",
        });
        assert.equal(check.ok, true, `${label} ${mode}: ${JSON.stringify(check)}`);
      }
    }
  }

  // Node + 含空格脚本路径（含可选 --no-warnings）
  const nodeCodex = {
    key: "codex",
    name: "Codex CLI",
    platform: "codex",
    command: '"C:\\Program Files\\nodejs\\node.exe" --no-warnings "C:\\Users\\Jane Smith\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js" exec --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} -',
    output_mode: "jsonl",
  };
  const nodeCaps = evaluateToolGrantCapabilities(nodeCodex, { platform: "win32" });
  assert.equal(nodeCaps.sandboxSupported, true);
  const [nodeControlled] = buildControlledDiscoveredWorkers([nodeCodex], { platform: "win32" });
  assert.match(nodeControlled.command, /^"C:\\Program Files\\nodejs\\node\.exe" --no-warnings "C:\\Users\\Jane Smith\\.*codex\.js" exec --sandbox read-only/);
  assert.equal(
    validateGrantCommandForMode(nodeControlled.command, {
      mode: "restricted",
      accessLevel: "read-only",
      specKey: "codex",
      sandboxRequired: true,
      platform: "win32",
    }).ok,
    true
  );

  // 未加引号的含空格路径、Shell 注入与 Node 非白名单参数仍必须拒绝
  assert.equal(parseStrictWindowsCommand('"C:\\Users\\Jane Smith\\codex.cmd" & calc.exe'), null);
  assert.equal(
    validateGrantCommandForMode(
      '"C:\\Program Files\\nodejs\\node.exe" -e "process.exit(0)" "C:\\Users\\Jane Smith\\codex.js"',
      { mode: "strict", platform: "win32" }
    ).ok,
    false
  );
  assert.equal(
    validateGrantCommandForMode(
      '"C:\\Users\\Jane Smith\\codex.cmd" exec --sandbox read-only --dangerously-bypass-approvals-and-sandbox -',
      { mode: "restricted", accessLevel: "read-only", specKey: "codex", sandboxRequired: true, platform: "win32" }
    ).ok,
    false
  );
  assert.equal(
    evaluateToolGrantCapabilities(
      { key: "codex", platform: "codex", command: "C:\\Users\\Jane Smith\\codex.cmd exec --sandbox read-only -" },
      { platform: "win32" }
    ).sandboxSupported,
    false,
    "未加引号的含空格路径不得猜测放行"
  );
});

// ============================================================================
// P2-1: 授权不可用与手动暂停分开显示，仅真实暂停显示恢复操作
// ============================================================================

test("P2-1: serializeAgent 与前端视图将「需要本机授权」和「手动暂停」严格分开，仅真实暂停显示恢复操作", async (t) => {
  const ungrantedRow = {
    id: "home-box--codex",
    kind: "device-worker",
    device_id: "home-box",
    worker_key: "codex",
    name: "Codex",
    role: "worker",
    platform: "codex",
    enabled: 1,
    metadata_json: JSON.stringify({ grant_controlled: true, grant_unavailable: true }),
    workspaces_json: "[]",
    created_at: 1,
    updated_at: 1,
  };
  const manuallyPausedRow = {
    ...ungrantedRow,
    id: "home-box--claude",
    worker_key: "claude",
    name: "Claude",
    enabled: 0,
    metadata_json: JSON.stringify({ grant_controlled: true }),
  };

  const ungranted = serializeAgent(ungrantedRow);
  const paused = serializeAgent(manuallyPausedRow);
  // 后端安全门保持 fail-closed，但同时给出正交语义字段
  assert.equal(ungranted.enabled, false);
  assert.equal(ungranted.manually_paused, false);
  assert.equal(ungranted.grant_unavailable, true);
  assert.equal(paused.enabled, false);
  assert.equal(paused.manually_paused, true);
  assert.equal(paused.grant_unavailable, false);

  const dev = { id: "home-box", name: "Home Box", enabled: true, online: true, last_seen_at: Date.now(), capabilities: { grant_controlled: true } };
  const availUngranted = resolveAgentAvailability(ungranted, { device: dev });
  const availPaused = resolveAgentAvailability(paused, { device: dev });
  assert.equal(availUngranted.code, "grant_unavailable");
  assert.equal(availUngranted.isPaused, false);
  assert.equal(availUngranted.needsGrant, true);
  assert.equal(availUngranted.label, "需要本机授权");
  assert.equal(availPaused.code, "paused");
  assert.equal(availPaused.isPaused, true);

  setLocale("zh-CN", { persist: false, notify: false });
  setState({
    state: { devices: [dev], agents: [ungranted, paused], tasks: [] },
    agentFilter: "all",
    agentSearch: "",
    selectedAgentId: ungranted.id,
    selectedDeviceId: dev.id,
  });
  const agentsEl = makeFakeElement();
  renderAgentsView(agentsEl, async () => {});
  assert.ok(agentsEl.innerHTML.includes("需要本机授权"));
  assert.ok(agentsEl.innerHTML.includes("home-box--codex"), "需要本机授权的工具应在「全部」下可见");
  assert.equal(agentsEl.innerHTML.includes("home-box--claude"), false, "真正手动暂停的工具不在「全部」下");

  setState({ agentFilter: "paused" });
  const pausedEl = makeFakeElement();
  renderAgentsView(pausedEl, async () => {});
  assert.equal(pausedEl.innerHTML.includes("home-box--codex"), false, "仅缺授权的工具不得混入「暂停」列表");
  assert.ok(pausedEl.innerHTML.includes("home-box--claude"));

  // Agent 抽屉：缺授权隐藏「恢复启用」按钮，显示「需要本机授权」
  const drawerEl = makeFakeElement();
  renderAgentDrawer(drawerEl, async () => {});
  assert.ok(drawerEl.innerHTML.includes("需要本机授权"));
  assert.match(drawerEl.innerHTML, /id="drawer-toggle-enabled"[^>]*hidden/);

  const statusTitle = { textContent: "" };
  const statusMeta = { textContent: "" };
  const statusBtn = { hidden: false, textContent: "", className: "" };
  const box = {
    querySelector(s) {
      if (s === "div > div:first-child") return statusTitle;
      if (s === "div > div:nth-child(2)") return statusMeta;
      if (s === "#drawer-toggle-enabled") return statusBtn;
      return null;
    },
  };
  refreshAgentDrawerStatus({ querySelector: (s) => (s === "[data-drawer-status]" ? box : null) });
  assert.equal(statusTitle.textContent, "需要本机授权");
  assert.equal(statusBtn.hidden, true);

  // Device 抽屉：缺授权显示「需要本机授权」，手动暂停显示「已停用」
  const devDrawerEl = makeFakeElement();
  renderDeviceDrawer(devDrawerEl, async () => {});
  assert.ok(devDrawerEl.innerHTML.includes("codex · 需要本机授权"));
  assert.ok(devDrawerEl.innerHTML.includes("claude · 已停用"));
});

// ============================================================================
// P2-2: strict 选项与实际可授权命令 100% 一致，不可用时说明原因且不自动退到 trusted
// ============================================================================

test("P2-2: 全部 28 种 CLI 模板的 strict 能力与实际提交一致，不可用工具禁用 strict 并说明原因", async (t) => {
  const { root } = setupTestDir(t, "ah-p2-2-");
  const devDir = path.join(root, "dev");
  const wsDir = path.join(root, "ws");
  const homeDir = path.join(root, "home");
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  await runDeviceJoin({
    configDir: devDir,
    joinUrl: "http://127.0.0.1:8787",
    deviceId: "dev-strict",
    token: "ah_dev_strict_secret",
    paired: true,
    skipSkill: true,
    io: SILENT_LOGGER,
  });

  const discovered = discoverLocalWorkers({
    homeDir,
    defaultCwd: homeDir,
    whichFn: (bin) => path.join(homeDir, "bin", bin),
    fsImpl: { statSync: () => ({ isFile: () => true }), realpathSync: () => "/opt/@genie/agent-cli/cli", openSync: () => 1, readSync: () => 0, closeSync: () => {} },
    env: {},
  });
  assert.equal(discovered.length, KNOWN_CLIS.length);
  const controlled = buildControlledDiscoveredWorkers(discovered);
  saveWorkersJson(devDir, controlled);

  let strictDisabledCount = 0;
  for (const w of controlled) {
    const caps = evaluateToolGrantCapabilities(w);
    if (caps.supportedModes.includes("strict")) {
      assert.ok(w.command, `${w.key} 声明支持 strict，命令不得为空`);
      assert.equal(caps.strictSupported, true);
      const granted = grantDeviceWorker(
        devDir,
        { workerKey: w.key, workspaceName: "ws", path: wsDir, mode: "strict", accessLevel: caps.sandboxSupported ? "read-only" : "workspace-write" },
        { homeDir }
      );
      assert.equal(granted.grants[w.key].mode, "strict");
    } else {
      strictDisabledCount += 1;
      assert.equal(caps.strictSupported, false);
      assert.ok(caps.strictBlockedReason, `${w.key} 不可用 strict 时必须说明原因`);
      assert.match(caps.summaryZh, /不会自动切换/);
      assert.throws(
        () => grantDeviceWorker(devDir, { workerKey: w.key, workspaceName: "ws", path: wsDir, mode: "strict" }, { homeDir }),
        (err) => err?.code === caps.strictBlockedReason
      );
    }
  }
  assert.ok(strictDisabledCount >= 9, `预期至少 9 个全权限默认模板禁用 strict，实际 ${strictDisabledCount}`);

  // 前端 UI：选中 gemini 时 strict 保持禁用、mode 不自动退到 trusted，并渲染原因提示
  const prevWindow = globalThis.window;
  const prevFetch = globalThis.fetch;
  try {
    globalThis.window = { location: { hostname: "127.0.0.1" } };
    const gemini = controlled.find((w) => w.key === "gemini");
    const gCaps = evaluateToolGrantCapabilities(gemini);
    globalThis.fetch = async (urlStr) => {
      const u = String(urlStr);
      let payload = { ok: true };
      if (u.endsWith("/session")) {
        payload = { ok: true, mode: "device", paired: true, grant_controlled: true, is_local_hub: false, csrf_token: "c", platform: process.platform };
      } else if (u.endsWith("/connection")) {
        payload = { ok: true, connection: { mode: "device", paired: true, grant_controlled: true, is_local_hub: false, hub_url: "http://127.0.0.1:8787", device_id: "dev-strict", has_token: true, platform: process.platform, daemon_lock: { status: "running", pid: 1 }, service: { installed: false } } };
      } else if (u.endsWith("/workers")) {
        payload = {
          ok: true,
          workers: [
            {
              ...gemini,
              grant_capabilities: {
                spec_key: gCaps.specKey,
                sandbox_supported: gCaps.sandboxSupported,
                strict_supported: gCaps.strictSupported,
                strict_blocked_reason: gCaps.strictBlockedReason,
                reason: gCaps.reason,
                supported_modes: gCaps.supportedModes,
                supported_access_levels: gCaps.supportedAccessLevels,
                default_access_level: gCaps.defaultAccessLevel,
                summary_zh: gCaps.summaryZh,
                summary_en: gCaps.summaryEn,
              },
            },
          ],
          presets: [],
        };
      } else if (u.endsWith("/grants")) {
        payload = { ok: true, paired: true, grant_controlled: true, is_local_hub: false, grants: { grants: {}, workspaces: {} } };
      } else if (u.endsWith("/t3-auth")) {
        payload = { ok: true, items: [] };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
    };
    const container = createInteractivePanelContainer();
    const panel = mountLocalNodePanel(container, { apiBase: "/local-api/v1" });
    await panel.refresh();
    await container.clickTab("workers");
    const gf = container._grantForm;
    assert.ok(gf);
    gf.modeSelect.value = "strict";
    gf.workerSelect.change("gemini");
    assert.equal(gf.modeSelect.value, "", "strict 不可用时绝不得自动切到 trusted");
    assert.equal(gf.modeSelect.options.find((o) => o.value === "strict").disabled, true);
    assert.equal(gf.modeSelect.options.find((o) => o.value === "trusted").disabled, false);
    assert.match(gf.hintEl.textContent, /严格模式.*不可用|不会自动切换/);
    panel.destroy();
  } finally {
    globalThis.window = prevWindow;
    globalThis.fetch = prevFetch;
  }
});

// ============================================================================
// 第一组收尾：脚本重名拦截、撤销失败 fail-closed、删除先撤权与无旧受控兼容分支
// ============================================================================

test("收尾回归：本机脚本重名拦截（试跑前）、编辑/删除撤权失败保留原工具、正常删未授权/已授权工具", async (t) => {
  const { root, cleanup } = setupTestDir(t, "ah-pr308-wrap-");
  const hubDir = path.join(root, "hub");
  const remoteDir = path.join(root, "remote");
  const wsDir = path.join(root, "ws");
  const homeDir = path.join(root, "home");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  const scriptFile = path.join(hubDir, "scripts", "safe.mjs");
  const otherScriptFile = path.join(hubDir, "scripts", "other.mjs");
  fs.mkdirSync(path.dirname(scriptFile), { recursive: true });
  fs.writeFileSync(scriptFile, 'console.log(JSON.stringify({ summary: "ok" }));\n', "utf8");
  fs.writeFileSync(otherScriptFile, 'console.log(JSON.stringify({ summary: "other" }));\n', "utf8");

  saveConfigJson(hubDir, { mode: "hub", listen: "127.0.0.1:0", deviceId: "local-wrap" });
  writeLockedAppEnvVars(hubDir, { AH_API_TOKEN: "ah_owner_wrap_secret" });
  initDeviceGrants(hubDir, { deviceId: "local-wrap", clearSessions: false });
  saveWorkersJson(hubDir, [
    {
      key: "codex",
      name: "Codex CLI",
      platform: "codex",
      command: "/opt/homebrew/bin/codex exec --sandbox read-only --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} -",
      local_command: "/opt/homebrew/bin/codex exec --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} -",
      output_mode: "jsonl",
      enabled: false,
      grant_managed: true,
    },
    {
      key: "extra-ungranted",
      name: "未授权脚本",
      kind: "script",
      command: scriptCommand(otherScriptFile),
      approval_policy: "always",
      output_mode: "json",
      enabled: false,
      grant_managed: true,
    },
  ]);

  let dryTestCalls = 0;
  const hubCtrl = await startLocalControlServer({
    configDir: hubDir,
    port: 0,
    localNodeOpts: {
      platform: "darwin",
      homeDir,
      runScriptWorkerDryTestFn: async () => {
        dryTestCalls += 1;
        return { ok: true, parsed: { summary: "ok" } };
      },
      discoverLocalWorkersFn: async () => [
        {
          key: "codex",
          name: "Codex CLI",
          platform: "codex",
          command: "/opt/homebrew/bin/codex exec --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} -",
          output_mode: "jsonl",
        },
      ],
    },
  });
  cleanup.defer(() => hubCtrl.close());
  const hubAuth = await loginLocal(hubCtrl);

  // 1. 新增脚本与既有非脚本工具 codex 重名：必须在试跑和写盘前拒绝（409 worker_key_conflict）
  const codexBefore = loadWorkersJson(hubDir).find((w) => w.key === "codex");
  const conflictRes = await rawHttpRequest({
    port: hubCtrl.port,
    method: "PUT",
    path: "/local-api/v1/workers/codex",
    headers: hubAuth.writeHeaders,
    body: {
      kind: "script",
      command: scriptCommand(scriptFile),
      approval_policy: "always",
      dry_test: true,
    },
  });
  assert.equal(conflictRes.status, 409);
  assert.equal(conflictRes.json.error, "worker_key_conflict");
  assert.match(conflictRes.json.message, /换一个/);
  assert.equal(dryTestCalls, 0, "重名冲突必须在试跑前拒绝");
  assert.deepEqual(loadWorkersJson(hubDir).find((w) => w.key === "codex"), codexBefore);

  // 2. 创建并授予脚本 job（always），编辑时未传 approval_policy 仍保留 always
  const saveJob = await rawHttpRequest({
    port: hubCtrl.port,
    method: "PUT",
    path: "/local-api/v1/workers/job",
    headers: hubAuth.writeHeaders,
    body: { kind: "script", command: scriptCommand(scriptFile), approval_policy: "always", description: "v1" },
  });
  assert.equal(saveJob.status, 200, saveJob.json?.message);
  grantDeviceWorker(hubDir, { workerKey: "job", workspaceName: "ws", path: wsDir, mode: "trusted", accessLevel: "workspace-write" }, { homeDir });

  const editMetaOnly = await rawHttpRequest({
    port: hubCtrl.port,
    method: "PUT",
    path: "/local-api/v1/workers/job",
    headers: hubAuth.writeHeaders,
    body: { kind: "script", command: scriptCommand(scriptFile), description: "v2" },
  });
  assert.equal(editMetaOnly.status, 200);
  assert.equal(editMetaOnly.json.regrant_required, false);
  assert.equal(loadWorkersJson(hubDir).find((w) => w.key === "job").approval_policy, "always");
  assert.ok(getDeviceGrants(hubDir).grants.job, "非关键改动应保留原授权");

  // 3. 授权文件损坏或为符号链接时：编辑脚本关键改动与删除工具均必须返回明确错误并保留原工具
  const grantsFile = path.join(hubDir, "device-grants.json");
  const validGrantsBackup = fs.readFileSync(grantsFile, "utf8");
  const symlinkTarget = path.join(root, "grants-target.json");
  fs.writeFileSync(symlinkTarget, validGrantsBackup, "utf8");

  for (const [label, corruptFn] of [
    ["损坏 JSON", () => fs.writeFileSync(grantsFile, "{corrupted", "utf8")],
    ["符号链接", () => {
      fs.unlinkSync(grantsFile);
      try {
        fs.symlinkSync(symlinkTarget, grantsFile);
      } catch (err) {
        if (process.platform !== "win32" || err.code !== "EPERM") throw err;
        // 无创建符号链接权限的 Windows 账户仍验证损坏文件和后续恢复。
        fs.writeFileSync(grantsFile, validGrantsBackup, "utf8");
        t.diagnostic("当前 Windows 账户不能创建符号链接，略过该子场景");
        return false;
      }
    }],
  ]) {
    if (corruptFn() === false) continue;
    const badEdit = await rawHttpRequest({
      port: hubCtrl.port,
      method: "PUT",
      path: "/local-api/v1/workers/job",
      headers: hubAuth.writeHeaders,
      body: { kind: "script", command: scriptCommand(otherScriptFile), approval_policy: "never" },
    });
    assert.equal(badEdit.status, 400, `${label} 时编辑脚本必须失败`);
    const persistedJob = loadWorkersJson(hubDir).find((w) => w.key === "job");
    assert.equal(persistedJob.command, scriptCommand(scriptFile), `${label} 时不得覆盖原脚本命令`);
    assert.equal(persistedJob.approval_policy, "always", `${label} 时不得修改原审批策略`);

    const badDel = await rawHttpRequest({
      port: hubCtrl.port,
      method: "DELETE",
      path: "/local-api/v1/workers/job",
      headers: hubAuth.writeHeaders,
    });
    assert.equal(badDel.status, 400, `${label} 时删除工具必须失败`);
    assert.ok(loadWorkersJson(hubDir).find((w) => w.key === "job"), `${label} 时必须保留原工具`);
  }

  // 恢复有效授权文件：删除未授权脚本与已授权脚本均成功，已授权脚本先撤权再删
  fs.unlinkSync(grantsFile);
  fs.writeFileSync(grantsFile, validGrantsBackup, "utf8");

  const delUngranted = await rawHttpRequest({
    port: hubCtrl.port,
    method: "DELETE",
    path: "/local-api/v1/workers/extra-ungranted",
    headers: hubAuth.writeHeaders,
  });
  assert.equal(delUngranted.status, 200);
  assert.equal(loadWorkersJson(hubDir).find((w) => w.key === "extra-ungranted"), undefined);

  const delGranted = await rawHttpRequest({
    port: hubCtrl.port,
    method: "DELETE",
    path: "/local-api/v1/workers/job",
    headers: hubAuth.writeHeaders,
  });
  assert.equal(delGranted.status, 200);
  assert.equal(loadWorkersJson(hubDir).find((w) => w.key === "job"), undefined);
  assert.equal(getDeviceGrants(hubDir).grants.job, undefined);

  // 4. 远端配对设备删除工具遇授权文件损坏也必须失败并保留原条目
  await runDeviceJoin({
    configDir: remoteDir,
    joinUrl: "http://127.0.0.1:8787",
    deviceId: "remote-wrap",
    token: "ah_dev_remote_wrap_secret",
    paired: true,
    skipSkill: true,
    io: SILENT_LOGGER,
  });
  saveWorkersJson(remoteDir, [
    {
      key: "codex",
      name: "Codex CLI",
      platform: "codex",
      command: "/opt/homebrew/bin/codex exec --sandbox read-only --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} -",
      local_command: "/opt/homebrew/bin/codex exec --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} -",
      output_mode: "jsonl",
      enabled: false,
      grant_managed: true,
    },
  ]);
  grantDeviceWorker(remoteDir, { workerKey: "codex", workspaceName: "ws", path: wsDir, mode: "restricted", accessLevel: "read-only" }, { homeDir });
  fs.writeFileSync(path.join(remoteDir, "device-grants.json"), "{broken", "utf8");

  const remoteCtrl = await startLocalControlServer({ configDir: remoteDir, port: 0, localNodeOpts: { homeDir } });
  cleanup.defer(() => remoteCtrl.close());
  const remoteAuth = await loginLocal(remoteCtrl);
  const badRemoteDel = await rawHttpRequest({
    port: remoteCtrl.port,
    method: "DELETE",
    path: "/local-api/v1/workers/codex",
    headers: remoteAuth.writeHeaders,
  });
  assert.equal(badRemoteDel.status, 400);
  assert.ok(loadWorkersJson(remoteDir).find((w) => w.key === "codex"));

  // 5. 移除旧受控无 local_command 兼容分支后：缺 local_command 且 command 与发现命令不同必须要求重新确认
  saveWorkersJson(hubDir, [
    {
      key: "codex",
      name: "Codex CLI",
      platform: "codex",
      command: "/opt/homebrew/bin/codex exec --sandbox workspace-write --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} -",
      grant_access_level: "workspace-write",
      output_mode: "jsonl",
      enabled: false,
      grant_managed: true,
    },
  ]);
  grantDeviceWorker(hubDir, { workerKey: "codex", workspaceName: "ws", path: wsDir, mode: "restricted", accessLevel: "workspace-write" }, { homeDir });
  const rescanNoLocal = await rawHttpRequest({
    port: hubCtrl.port,
    method: "POST",
    path: "/local-api/v1/workers/scan",
    headers: hubAuth.writeHeaders,
    body: {},
  });
  assert.equal(rescanNoLocal.status, 200);
  assert.deepEqual(rescanNoLocal.json.reconfirm_required, ["codex"]);
  assert.equal(loadWorkersJson(hubDir).find((w) => w.key === "codex").grant_reconfirm_required, true);
});

// ============================================================================
// Droid 实测收尾：hidden CSS、未勾选确认提示、模型不无限累积、agents/state 暂停一致、
// device-drawer 锁定态与无临时路径泄漏
// ============================================================================

test("Droid 收尾回归：hidden 样式优先、未确认新命令提示、模型收敛不累积、agents/state 暂停语义、抽屉锁定与撤权错误脱敏", async (t) => {
  const { root, cleanup } = setupTestDir(t, "ah-pr308-droid-");
  const hubDir = path.join(root, "hub");
  const wsDir = path.join(root, "ws");
  const homeDir = path.join(root, "home");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  // ① local-node-panel.js：.ln-panel [hidden] 覆盖 flex，且有待确认变更未勾选提交时明确提示仍沿用原命令
  const prevWindow = globalThis.window;
  const prevFetch = globalThis.fetch;
  const prevFormData = globalThis.FormData;
  try {
    globalThis.window = { location: { hostname: "127.0.0.1" } };
    globalThis.FormData = class FakeFormData {
      constructor(form) {
        this._map = new Map(Object.entries(form?._values || {}));
      }
      get(k) { return this._map.has(k) ? this._map.get(k) : null; }
    };
    const pendingWorker = {
      key: "codex",
      kind: "agent",
      command: "/opt/a/codex exec --sandbox read-only -",
      grant_authorized: true,
      grant_mode: "restricted",
      grant_access_level: "read-only",
      grant_reconfirm_required: true,
      grant_pending_command: "/opt/b/codex exec --sandbox read-only -",
      grant_capabilities: {
        spec_key: "codex",
        sandbox_supported: true,
        strict_supported: true,
        supported_modes: ["strict", "restricted", "trusted"],
        supported_access_levels: ["read-only", "workspace-write"],
        default_access_level: "read-only",
        summary_zh: "Codex",
        summary_en: "Codex",
      },
    };
    let postedGrantBody = null;
    globalThis.fetch = async (urlStr, opts = {}) => {
      const u = String(urlStr);
      let payload = { ok: true };
      if (u.endsWith("/session")) {
        payload = { ok: true, mode: "hub", paired: false, grant_controlled: true, is_local_hub: true, csrf_token: "c", platform: "darwin" };
      } else if (u.endsWith("/connection")) {
        payload = { ok: true, connection: { mode: "hub", paired: false, grant_controlled: true, is_local_hub: true, listen: "127.0.0.1:8787", device_id: "h", has_token: true, platform: "darwin", daemon_lock: { status: "running", pid: 1 }, service: { installed: false } } };
      } else if (u.endsWith("/workers")) {
        payload = { ok: true, workers: [pendingWorker], presets: [] };
      } else if (u.endsWith("/grants")) {
        payload = { ok: true, grants: { grants: { codex: { mode: "restricted", access_level: "read-only", workspaces: {} } }, workspaces: {} } };
      } else if (u.endsWith("/t3-auth")) {
        payload = { ok: true, items: [] };
      } else if (u.endsWith("/grants/worker") && opts.method === "POST") {
        postedGrantBody = JSON.parse(opts.body);
        payload = { ok: true, grants: { grants: {}, workspaces: {} }, workers: [pendingWorker] };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
    };

    let submitHandler = null;
    const tabHandlers = new Map();
    const container = {
      _html: "",
      get innerHTML() { return this._html; },
      set innerHTML(val) {
        this._html = String(val || "");
        tabHandlers.clear();
      },
      querySelectorAll(sel) {
        if (sel === ".ln-tab") {
          return [...this._html.matchAll(/data-tab="([^"]+)"/g)].map((m) => ({
            dataset: { tab: m[1] },
            addEventListener(ev, fn) { if (ev === "click") tabHandlers.set(m[1], fn); },
          }));
        }
        return [];
      },
      querySelector(sel) {
        if (sel === "#ln-grant-form" && this._html.includes('id="ln-grant-form"')) {
          const workerSelect = { value: "codex", addEventListener() {} };
          const modeSelect = { value: "restricted", options: [], addEventListener() {} };
          const accessSelect = { value: "read-only", options: [], disabled: false };
          const form = {
            _values: { worker_key: "codex", workspace_name: "ws", path: wsDir, mode: "restricted", access_level: "read-only" },
            elements: { worker_key: workerSelect, mode: modeSelect, access_level: accessSelect, confirm_command_change: { checked: false } },
            querySelector() { return null; },
            addEventListener(ev, fn) { if (ev === "submit") submitHandler = fn; },
          };
          return form;
        }
        return null;
      },
    };
    const panel = mountLocalNodePanel(container, { apiBase: "/api/v1/local-node" });
    await panel.refresh();
    assert.match(container.innerHTML, /\.ln-panel \[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/);
    await tabHandlers.get("workers")?.();
    assert.ok(container.innerHTML.includes('data-grant-reconfirm-row="1" hidden'));
    assert.ok(submitHandler, "应绑定授权表单 submit");
    await submitHandler({ preventDefault() {} });
    assert.equal(postedGrantBody.confirmCommandChange, undefined);
    assert.match(container.innerHTML, /ln-callout warn/);
    assert.match(container.innerHTML, /未勾选确认新命令，当前仍沿用原命令/);
    panel.destroy();
  } finally {
    globalThis.window = prevWindow;
    globalThis.fetch = prevFetch;
    globalThis.FormData = prevFormData;
  }

  // ② 重扫模型不无限累积，同时保留手工添加项、默认值与无 discovered_models 的自定义清单
  saveConfigJson(hubDir, { mode: "hub", listen: "127.0.0.1:0", deviceId: "local-droid" });
  writeLockedAppEnvVars(hubDir, { AH_API_TOKEN: "ah_owner_droid_secret" });
  initDeviceGrants(hubDir, { deviceId: "local-droid", clearSessions: false });
  saveWorkersJson(hubDir, [
    {
      key: "legacy-custom",
      name: "自定义工具",
      platform: "custom",
      command: "/opt/bin/legacy-custom --run",
      models: ["custom-a", "custom-b"],
      default_model: "custom-a",
      enabled: false,
      grant_managed: true,
    },
  ]);
  let scanned = [];
  const hubCtrl = await startLocalControlServer({
    configDir: hubDir,
    port: 0,
    localNodeOpts: {
      platform: "darwin",
      homeDir,
      discoverLocalWorkersFn: async () => scanned,
    },
  });
  cleanup.defer(() => hubCtrl.close());
  const hubAuth = await loginLocal(hubCtrl);

  const scanOnce = async (list) => {
    scanned = list;
    const res = await rawHttpRequest({
      port: hubCtrl.port,
      method: "POST",
      path: "/local-api/v1/workers/scan",
      headers: hubAuth.writeHeaders,
      body: {},
    });
    assert.equal(res.status, 200);
    return loadWorkersJson(hubDir);
  };

  // 首次扫描发现 codex 与 legacy-custom（legacy-custom 无 discovered_models，不得误删 custom-a/custom-b）
  let disk = await scanOnce([
    {
      key: "codex",
      name: "Codex",
      platform: "codex",
      command: "/opt/bin/codex exec --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} -",
      output_mode: "jsonl",
      models: ["gpt-5", "gpt-5-mini"],
    },
    {
      key: "legacy-custom",
      name: "自定义工具",
      platform: "custom",
      command: "/opt/bin/legacy-custom --run",
      models: ["vendor-x"],
    },
  ]);
  const legacyAfter1 = disk.find((w) => w.key === "legacy-custom");
  assert.deepEqual(legacyAfter1.models, ["custom-a", "custom-b", "vendor-x"]);
  assert.equal(legacyAfter1.default_model, "custom-a");
  assert.deepEqual(legacyAfter1.discovered_models, ["vendor-x"]);

  // 为 codex 加入手工模型并设定默认值为即将下线的 gpt-5
  saveWorkersJson(
    hubDir,
    disk.map((w) => (w.key === "codex" ? { ...w, models: ["manual-model", ...w.models], default_model: "gpt-5" } : w))
  );
  // 扫描到新模型 gpt-5.1：剔除已下线 gpt-5 / gpt-5-mini，保留 manual-model 与 default_model
  disk = await scanOnce([
    {
      key: "codex",
      name: "Codex",
      platform: "codex",
      command: "/opt/bin/codex exec --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} -",
      output_mode: "jsonl",
      models: ["gpt-5.1"],
    },
  ]);
  const codex2 = disk.find((w) => w.key === "codex");
  assert.deepEqual(codex2.models, ["manual-model", "gpt-5.1"]);
  assert.deepEqual(codex2.discovered_models, ["gpt-5.1"]);
  assert.equal(codex2.default_model, "gpt-5");

  // 空探测不误清现有模型
  disk = await scanOnce([
    {
      key: "codex",
      name: "Codex",
      platform: "codex",
      command: "/opt/bin/codex exec --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} -",
      output_mode: "jsonl",
      models: [],
    },
  ]);
  assert.deepEqual(disk.find((w) => w.key === "codex").models, ["manual-model", "gpt-5.1"]);

  // 再次换代到 gpt-5.2：不累积 gpt-5.1
  disk = await scanOnce([
    {
      key: "codex",
      name: "Codex",
      platform: "codex",
      command: "/opt/bin/codex exec --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {model_args} {thinking_args} {schema_args} -",
      output_mode: "jsonl",
      models: ["gpt-5.2"],
    },
  ]);
  assert.deepEqual(disk.find((w) => w.key === "codex").models, ["manual-model", "gpt-5.2"]);

  // ③ GET /api/v1/agents 与 GET /api/v1/state：脚本与普通助手的 manually_paused/grant_unavailable 一致且保留 workspaces
  const rtHub = await startHubRuntime({
    configDir: path.join(root, "api-hub"),
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "ah_owner_api_droid", AH_NOTIFY_ON: "off" },
    withDeviceDaemon: false,
    logger: SILENT_LOGGER,
  });
  cleanup.defer(() => rtHub.stop());
  const { token: devTok } = rtHub.store.upsertDevice({ id: "d1", name: "D1" });
  const { token: leaderTok } = rtHub.store.createAgent({ id: "ldr", name: "Leader", role: "leader", platform: "generic-http", issueToken: true });
  rtHub.store.syncDeviceWorkers("d1", [
    { key: "ungranted-script", kind: "script", name: "US", platform: "script", approval_policy: "always", workspaces: ["docs"], metadata: { worker_kind: "script", grant_controlled: true, grant_unavailable: true } },
    { key: "paused-script", kind: "script", name: "PS", platform: "script", approval_policy: "always", workspaces: ["docs"], enabled: false, metadata: { worker_kind: "script", grant_controlled: true } },
    { key: "ungranted-cli", name: "UC", platform: "codex", workspaces: ["docs"], metadata: { grant_controlled: true, grant_unavailable: true } },
  ]);
  assert.ok(devTok && leaderTok);

  const getJson = async (pathname, token) => {
    const resp = await fetch(`${rtHub.url}${pathname}`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(resp.status, 200);
    return resp.json();
  };
  const ownerState = await getJson("/api/v1/state", "ah_owner_api_droid");
  const ownerAgents = await getJson("/api/v1/agents", "ah_owner_api_droid");
  const leaderAgents = await getJson("/api/v1/agents", leaderTok);
  for (const [label, list] of [["state", ownerState.agents], ["owner agents", ownerAgents.agents], ["leader agents", leaderAgents.agents]]) {
    const us = list.find((a) => a.id === "d1--ungranted-script");
    const ps = list.find((a) => a.id === "d1--paused-script");
    const uc = list.find((a) => a.id === "d1--ungranted-cli");
    assert.equal(us.enabled, false, label);
    assert.equal(us.manually_paused, false, `${label}: 未授权脚本 manually_paused 应为 false`);
    assert.equal(us.grant_unavailable, true, label);
    assert.deepEqual(us.workspaces, ["docs"], `${label}: 应保留脚本 workspaces`);
    assert.equal(ps.enabled, false, label);
    assert.equal(ps.manually_paused, true, `${label}: 手动暂停脚本 manually_paused 应为 true`);
    assert.equal(uc.enabled, false, label);
    assert.equal(uc.manually_paused, false, `${label}: 未授权 CLI manually_paused 应为 false`);
    assert.equal(uc.grant_unavailable, true, label);
  }

  // ④ device-drawer.js：未授权且未暂停工具隐藏无效启用按钮；受控锁定设备留痕提示不误报「请升级」
  setLocale("zh-CN", { persist: false, notify: false });
  const lockedDev = {
    id: "locked-box",
    name: "Locked Box",
    platform: "darwin",
    enabled: true,
    online: true,
    last_seen_at: Date.now(),
    capabilities: {
      grant_controlled: true,
      remote_settings_enabled: false,
      remote_settings_source: "grant_locked",
      supports_worker_transcript_toggle: false,
    },
  };
  const drawerUngranted = {
    id: "locked-box--codex",
    kind: "device-worker",
    device_id: "locked-box",
    worker_key: "codex",
    name: "Codex",
    platform: "codex",
    enabled: false,
    manually_paused: false,
    grant_unavailable: true,
    metadata: { grant_controlled: true, grant_unavailable: true, save_transcript_excerpts: false },
  };
  const drawerPaused = {
    id: "locked-box--claude",
    kind: "device-worker",
    device_id: "locked-box",
    worker_key: "claude",
    name: "Claude",
    platform: "claude-code",
    enabled: false,
    manually_paused: true,
    grant_unavailable: false,
    metadata: { grant_controlled: true, save_transcript_excerpts: false },
  };
  setState({
    state: { devices: [lockedDev], agents: [drawerUngranted, drawerPaused], tasks: [] },
    selectedDeviceId: lockedDev.id,
  });
  const drawerEl = makeFakeElement();
  renderDeviceDrawer(drawerEl, async () => {});
  assert.equal(drawerEl.innerHTML.includes('data-device-worker-toggle="codex"'), false, "未授权且未暂停的工具应隐藏无效启用按钮");
  assert.ok(drawerEl.innerHTML.includes('data-device-worker-toggle="claude"'), "真实暂停的工具保留停用/启用按钮");
  assert.ok(drawerEl.innerHTML.includes("受控锁定"));
  assert.equal(drawerEl.innerHTML.includes("需升级"), false, "受控锁定设备不得误报「需升级」");
  assert.equal(drawerEl.innerHTML.includes("ah update"), false, "受控锁定设备不得提示运行 ah update");

  // ⑤ 撤权写盘失败不泄漏内部临时文件绝对路径（非 root 环境实测只读目录 EACCES）
  const scriptPath = path.join(hubDir, "scripts", "ro.mjs");
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  fs.writeFileSync(scriptPath, 'console.log(JSON.stringify({ summary: "ok" }));\n', "utf8");
  const putJob = await rawHttpRequest({
    port: hubCtrl.port,
    method: "PUT",
    path: "/local-api/v1/workers/ro-job",
    headers: hubAuth.writeHeaders,
    body: { kind: "script", command: scriptCommand(scriptPath), approval_policy: "always" },
  });
  assert.equal(putJob.status, 200, putJob.json?.message);
  grantDeviceWorker(hubDir, { workerKey: "ro-job", workspaceName: "ws", path: wsDir, mode: "trusted", accessLevel: "workspace-write" }, { homeDir });

  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    fs.chmodSync(hubDir, 0o555);
    try {
      const delRo = await rawHttpRequest({
        port: hubCtrl.port,
        method: "DELETE",
        path: "/local-api/v1/workers/ro-job",
        headers: hubAuth.writeHeaders,
      });
      assert.equal(delRo.status, 500);
      assert.equal(delRo.json.error, "revoke_grant_failed");
      assert.equal(delRo.text.includes(".tmp."), false, "错误响应不得泄漏临时文件名");
      assert.equal(delRo.text.includes(hubDir), false, "错误响应不得泄漏本机配置目录绝对路径");
      assert.match(delRo.json.message, /权限不足|无法写入授权文件/);
    } finally {
      fs.chmodSync(hubDir, 0o700);
    }
    assert.ok(loadWorkersJson(hubDir).find((w) => w.key === "ro-job"), "写盘失败后原脚本必须保留");
  }
});
