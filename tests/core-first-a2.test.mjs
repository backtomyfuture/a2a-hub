// Issue #75 A2 正向集成与单元回归测试：
// 1. src/core/device-grants.mjs 约定导出 API、视图结构（disabled/revoked/grants 按 workerKey 索引）、原子落盘与严格路径/命令校验
// 2. A1 配对初始零工具 -> 执行端未授权拒绝 -> 授权单个目录和工具执行 -> 重启保持 -> 目录失效/符号链接/realpath 变动执行前拒绝
// 3. 离线暂停（中止在途执行、不拉单）可恢复；永久撤权（离线可用、中止在途进程、清凭据与会话、不可直接恢复、重连须重新授权）
// 4. 服务端撤权（Hub 401/403）本地止损、两台电脑互不影响、跨中台/跨设备配置防串用、旧版自部署配置行为 100% 保留、旧程序回退安全
// 5. local-node 回环管理路由（/grants/*）与 local-node-panel.js 受控模式渲染闭环

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runDevicePairJoin } from "../src/cli/pair.mjs";
import { runDeviceJoin } from "../src/cli/setup.mjs";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import {
  LOCAL_SESSION_COOKIE_NAME,
  startLocalControlServer,
} from "../src/client/local-control-server.mjs";
import {
  loadConfigJson,
  loadWorkersJson,
  readEnvFile,
  saveConfigJson,
  saveWorkersJson,
  writeLockedAppEnvVars,
} from "../src/core/config.mjs";
import {
  deviceGrantsPath,
  disableDeviceLocal,
  enableDeviceLocal,
  getDeviceGrants,
  grantDeviceWorker,
  isPairedGrantDevice,
  revokeDeviceLocal,
  validateGrantWorkerCommand,
} from "../src/core/device-grants.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { shellQuote } from "../src/core/receipt.mjs";
import { SessionStore } from "../src/core/session-store.mjs";
import { mountLocalNodePanel } from "../src/web/components/local-node-panel.js";
import {
  mkTmp,
  readJsonl,
  rmTmp,
  writeExecutableNodeWrapper,
} from "./fixtures/pr1-test-helpers.mjs";

const SILENT_LOGGER = { log() {}, info() {}, warn() {}, error() {}, debug() {} };

async function waitUntil(predicate, { timeoutMs = 15_000, intervalMs = 25, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await predicate();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`等待超时 (${timeoutMs}ms): ${label}${lastErr ? ` (${lastErr.message})` : ""}`);
}

function createStubCli(binDir, logFile, name = "a2-stub-cli") {
  fs.mkdirSync(binDir, { recursive: true });
  return writeExecutableNodeWrapper(
    binDir,
    name,
    `
import fs from "node:fs";

const argv = process.argv.slice(2);
function getFlag(flag) {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : "";
}
const prompt = fs.readFileSync(getFlag("--prompt-file"), "utf8");
const tag = getFlag("--tag");
const logPath = ${JSON.stringify(logFile)};
const cwd = fs.realpathSync(process.cwd());
const taskId = process.env.AH_TASK_ID || "";

function record(ev) {
  fs.appendFileSync(logPath, JSON.stringify({
    ...ev,
    tag,
    task_id: taskId,
    cwd,
    pid: process.pid,
    ts: Date.now(),
  }) + "\\n", "utf8");
}

if (prompt.includes("[SLEEP_LONG]")) {
  record({ event: "started", mode: "sleep" });
  const stop = (sig) => {
    record({ event: "aborted", signal: sig });
    process.exit(143);
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
  setTimeout(() => {
    record({ event: "finished", mode: "sleep" });
    process.stdout.write(JSON.stringify({ result: "SHOULD_NOT_COMPLETE", session_id: "sess_sleep" }));
  }, 20_000);
} else {
  record({ event: "executed", prompt });
  process.stdout.write(JSON.stringify({
    result: "OK:" + tag + ":" + cwd,
    session_id: "sess_" + tag + "_" + taskId,
  }));
}
`
  );
}

async function pairDeviceAgainstHub({ hubUrl, ownerToken, configDir, deviceId, name = deviceId }) {
  return await runDevicePairJoin({
    configDir,
    explicitConfigDir: true,
    joinUrl: hubUrl,
    deviceId,
    name,
    skipSkill: true,
    pollIntervalMs: 25,
    io: SILENT_LOGGER,
    onPending: async ({ userCode }) => {
      const resp = await fetch(`${hubUrl}/api/v1/pair/confirm`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ user_code: userCode }),
      });
      assert.equal(resp.status, 200, "机主确认配对应成功");
    },
  });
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
          try {
            json = text ? JSON.parse(text) : null;
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on("error", reject);
    if (body !== null) {
      req.write(typeof body === "string" ? body : JSON.stringify(body));
    }
    req.end();
  });
}

async function loginLocalControl(rt) {
  const u = new URL(rt.loginUrl);
  const r = await rawHttpRequest({
    port: rt.port,
    method: "GET",
    path: `${u.pathname}${u.search}`,
    headers: { Host: `127.0.0.1:${rt.port}` },
  });
  assert.equal(r.status, 302);
  const setCookie = Array.isArray(r.headers["set-cookie"]) ? r.headers["set-cookie"][0] : String(r.headers["set-cookie"] || "");
  assert.match(setCookie, new RegExp(`${LOCAL_SESSION_COOKIE_NAME}=`));
  const cookiePair = setCookie.split(";")[0];
  const ses = await rawHttpRequest({
    port: rt.port,
    method: "GET",
    path: "/local-api/v1/session",
    headers: { Host: `127.0.0.1:${rt.port}`, Cookie: cookiePair },
  });
  assert.equal(ses.status, 200);
  return { cookiePair, csrfToken: ses.json.csrf_token, session: ses.json };
}

async function dispatchOne(client, { input, input_text, title, ...rest }) {
  const text = input_text ?? input ?? "";
  const res = await client.dispatchTask({
    title: title || text.slice(0, 40) || "a2-task",
    input_text: text,
    ...rest,
  });
  return res.tasks?.[0] || res.task;
}

test("A2-1: device-grants 核心 API 契约、路径/命令边界、损坏 fail-closed 与离线状态转换", async () => {
  const tmp = mkTmp("ah-a2-unit-");
  const devDir = path.join(tmp, "dev-paired");
  const wsA = path.join(tmp, "ws-alpha");
  const wsB = path.join(tmp, "ws-beta");
  const filePath = path.join(tmp, "plain.txt");
  const symlinkWs = path.join(tmp, "ws-symlink");
  const fakeHome = path.join(tmp, "fake-home");
  const sshDir = path.join(fakeHome, ".ssh");
  const nestedInCfg = path.join(devDir, "inside-cfg");

  try {
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });
    fs.mkdirSync(sshDir, { recursive: true });
    fs.writeFileSync(filePath, "hello", "utf8");
    fs.symlinkSync(wsA, symlinkWs);

    await runDeviceJoin({
      configDir: devDir,
      joinUrl: "http://127.0.0.1:8787",
      deviceId: "mac-a2",
      token: "ah_dev_unit_secret_token",
      paired: true,
      skipSkill: true,
      io: SILENT_LOGGER,
    });
    fs.mkdirSync(nestedInCfg, { recursive: true });

    assert.equal(isPairedGrantDevice(devDir), true);
    const initial = getDeviceGrants(devDir);
    assert.equal(initial.disabled, false);
    assert.equal(initial.revoked, false);
    assert.deepEqual(initial.grants, {});

    // 拒绝各类不安全目录
    for (const bad of [
      { path: "relative/dir", code: "invalid_path" },
      { path: `${wsA}/../ws-beta`, code: "invalid_path" },
      { path: "$HOME/project", code: "invalid_path" },
      { path: path.join(tmp, "missing-dir"), code: "path_not_found" },
      { path: filePath, code: "path_not_directory" },
      { path: symlinkWs, code: "trailing_symlink_forbidden" },
      { path: "/", code: "root_forbidden" },
      { path: fakeHome, code: "home_forbidden" },
      { path: sshDir, code: "sensitive_dir_forbidden" },
      { path: nestedInCfg, code: "config_dir_overlap_forbidden" },
      { path: tmp, code: "config_dir_overlap_forbidden" },
    ]) {
      assert.throws(
        () =>
          grantDeviceWorker(
            devDir,
            { workerKey: "codex", workspaceName: "repo", path: bad.path },
            { homeDir: fakeHome }
          ),
        (err) => Boolean(err?.code),
        `应拒绝危险或非法路径: ${bad.path}`
      );
    }

    // 拒绝危险命令与脚本 Worker
    assert.equal(validateGrantWorkerCommand({ key: "sh-run", command: "bash -c 'echo hi'" }).ok, false);
    assert.equal(validateGrantWorkerCommand({ key: "claude", command: "claude -p --dangerously-skip-permissions" }).ok, false);
    assert.equal(validateGrantWorkerCommand({ key: "codex", command: "codex exec --yolo -" }).ok, false);
    assert.equal(validateGrantWorkerCommand({ key: "codex", command: "codex exec --sandbox danger-full-access -" }).ok, false);
    assert.equal(validateGrantWorkerCommand({ key: "s1", kind: "script", command: "node a.mjs" }).ok, false);
    assert.equal(validateGrantWorkerCommand({ key: "s2", type: "script", command: "node a.mjs" }).ok, false);
    assert.equal(validateGrantWorkerCommand({ key: "codex", command: "codex exec --sandbox read-only --json -" }).ok, true);

    assert.throws(
      () => grantDeviceWorker(devDir, { workerKey: "codex", workspaceName: "alpha", path: wsA }, { homeDir: fakeHome }),
      { code: "grant_worker_not_found" }
    );
    assert.deepEqual(getDeviceGrants(devDir).grants, {});
    saveWorkersJson(devDir, [{ key: "codex", command: "codex exec --sandbox read-only --json -", enabled: false }]);
    // 合法授权并支持同工具多目录累加
    const after1 = grantDeviceWorker(
      devDir,
      { workerKey: "codex", workspaceName: "alpha", path: wsA },
      { homeDir: fakeHome }
    );
    assert.equal(after1.disabled, false);
    assert.equal(after1.revoked, false);
    assert.ok(after1.grants.codex);
    assert.equal(after1.grants.codex.workspaces.alpha.real_path, fs.realpathSync(wsA));

    const after2 = grantDeviceWorker(
      devDir,
      { workerKey: "codex", workspaceName: "beta", path: wsB },
      { homeDir: fakeHome }
    );
    assert.deepEqual(after2.grants.codex.workspace_names, ["alpha", "beta"]);

    // 离线暂停可恢复，且保留授权与凭据
    const paused = disableDeviceLocal(devDir);
    assert.equal(paused.disabled, true);
    assert.equal(paused.revoked, false);
    assert.ok(paused.grants.codex, "暂停不应清空既有授权");
    assert.equal(readEnvFile(path.join(devDir, "app.env")).AH_API_TOKEN, "ah_dev_unit_secret_token");

    const resumed = enableDeviceLocal(devDir);
    assert.equal(resumed.disabled, false);
    assert.equal(resumed.revoked, false);
    assert.deepEqual(resumed.grants.codex.workspace_names, ["alpha", "beta"]);

    // 损坏的 device-grants.json 必须 fail-closed
    const backupGrants = fs.readFileSync(deviceGrantsPath(devDir), "utf8");
    fs.writeFileSync(deviceGrantsPath(devDir), "{broken json", "utf8");
    const brokenView = getDeviceGrants(devDir);
    assert.equal(brokenView.corrupted, true);
    assert.equal(brokenView.disabled, true);
    assert.deepEqual(brokenView.grants, {});
    assert.throws(() => enableDeviceLocal(devDir), /损坏/);
    fs.writeFileSync(deviceGrantsPath(devDir), backupGrants, "utf8");

    // 永久撤权：离线清凭据、清会话、清空授权，无法直接恢复
    const sess = new SessionStore(devDir);
    sess.save("ctx-1", "codex", { sessionId: "s-1", taskId: "t-1" });
    assert.equal(fs.existsSync(path.join(devDir, "sessions")), true);

    const revoked = revokeDeviceLocal(devDir);
    assert.equal(revoked.revoked, true);
    assert.equal(revoked.disabled, true);
    assert.deepEqual(revoked.grants, {});
    assert.equal(readEnvFile(path.join(devDir, "app.env")).AH_API_TOKEN, undefined);
    assert.equal(fs.existsSync(path.join(devDir, "sessions")), false);
    assert.throws(() => enableDeviceLocal(devDir), (err) => err?.code === "device_revoked_repair_required");
    assert.throws(
      () => grantDeviceWorker(devDir, { workerKey: "codex", workspaceName: "alpha", path: wsA }, { homeDir: fakeHome }),
      (err) => err?.code === "device_revoked_repair_required"
    );
  } finally {
    rmTmp(tmp);
  }
});

test("A2-2: 完整闭环 — 配对零工具拒绝 -> 本机授权执行 -> 重启保持 -> 目录失效/变软链执行前拒绝 -> 旧程序安全", async () => {
  const tmp = mkTmp("ah-a2-exec-");
  const hubDir = path.join(tmp, "hub");
  const devDir = path.join(tmp, "dev-paired");
  const binDir = path.join(tmp, "bin");
  const logFile = path.join(tmp, "calls.jsonl");
  const wsDir = path.join(tmp, "project-repo");
  const wsOtherDir = path.join(tmp, "other-repo");
  const ownerToken = "ah_owner_a2_exec_token";

  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(wsOtherDir, { recursive: true });
  const stubBin = createStubCli(binDir, logFile);

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: ownerToken, AH_NOTIFY_ON: "off" },
    withDeviceDaemon: false,
    logger: SILENT_LOGGER,
  });

  let daemon = null;
  let daemon2 = null;
  try {
    // 1. A1 短码配对：cfg.paired=true，初始零工具
    const paired = await pairDeviceAgainstHub({
      hubUrl: rt.url,
      ownerToken,
      configDir: devDir,
      deviceId: "mac-exec",
      name: "Mac Exec",
    });
    assert.equal(paired.config.paired, true);
    assert.deepEqual(loadWorkersJson(devDir), []);

    // 即使在 workers.json 中放入一个替身 Worker（甚至故意写成 enabled: true），未授权前也绝不能上报或执行
    const workerDef = {
      key: "stub",
      name: "Stub CLI",
      command: `${shellQuote(stubBin)} --tag exec --prompt-file {prompt_file}`,
      enabled: true,
    };
    saveWorkersJson(devDir, [workerDef]);

    const devToken = readEnvFile(path.join(devDir, "app.env")).AH_API_TOKEN;
    const ownerClient = new GatewayClient(rt.url, { token: ownerToken });
    const devClient = new GatewayClient(rt.url, { token: devToken });

    daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "mac-exec",
      hubUrl: rt.url,
      client: devClient,
      pollTimeoutSec: 2,
      configWatchIntervalMs: 100,
      logger: SILENT_LOGGER,
    });
    await daemon.syncNow();
    assert.equal(rt.store.listAgents({ device_id: "mac-exec" }).length, 0, "未授权前不应上报任何工具");

    // 绕过 sync 直接向执行端投喂未授权任务：必须执行前拒绝且零子进程启动
    const fakeUnauthTask = {
      id: "t_unauth_direct",
      to_agent_id: "mac-exec--stub",
      context_id: "ctx_unauth",
      workspace: "repo",
      input_text: "hello",
      params: {},
    };
    const directFailures = [];
    const directDaemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "mac-exec",
      hubUrl: rt.url,
      client: {
        fail: async (id, payload) => {
          directFailures.push({ id, payload });
        },
      },
      logger: SILENT_LOGGER,
    });
    directDaemon.workers = [workerDef];
    await directDaemon.executeTask(fakeUnauthTask);
    assert.equal(directFailures.length, 1);
    assert.equal(directFailures[0].payload.data?.grant_error, "worker_not_authorized");
    assert.equal(readJsonl(logFile).length, 0, "未授权时零进程启动");

    // 2. 本机显式授权单个工具与单个目录
    const grantedView = grantDeviceWorker(devDir, {
      workerKey: "stub",
      workspaceName: "repo",
      path: wsDir,
    });
    assert.ok(grantedView.grants.stub?.workspaces?.repo);

    // 旧程序回退安全：磁盘 workers.json 强制保持 enabled: false 且 workspace_root=""
    const diskWorkers = loadWorkersJson(devDir);
    assert.equal(diskWorkers[0].enabled, false, "旧程序加载受控配置时不得把工具当作全权限启用");
    assert.equal(diskWorkers[0].workspace_root, "");

    // 启动真实 daemon 循环：同步上线仅暴露授权目录 ["repo"]
    const loop1 = daemon.start();
    await waitUntil(() => {
      const ag = rt.store.listAgents({ device_id: "mac-exec" }).find((a) => a.id === "mac-exec--stub");
      return ag && Array.isArray(ag.workspaces) && ag.workspaces.includes("repo") ? ag : null;
    }, { label: "authorized agent synced" });

    // 拒绝未指定 workspace、worktree 隔离与云端伪造字段
    const badNoWs = await dispatchOne(ownerClient, {
      to: "mac-exec--stub",
      input: "no workspace should fail",
    });
    await waitUntil(() => rt.store.getTask(badNoWs.id)?.state === "failed", { label: "no workspace rejected" });
    assert.equal(readJsonl(logFile).length, 0, "未指定授权目录应零进程启动");

    const badWorktree = await dispatchOne(ownerClient, {
      to: "mac-exec--stub",
      workspace: "repo",
      input: "worktree should fail",
      params: { isolation: "worktree" },
    });
    await waitUntil(() => rt.store.getTask(badWorktree.id)?.state === "failed", { label: "worktree rejected" });
    assert.equal(readJsonl(logFile).length, 0, "worktree 应零进程启动");

    const badSpoof = await dispatchOne(ownerClient, {
      to: "mac-exec--stub",
      workspace: "repo",
      input: "spoof param should fail",
      params: { bypass_local_grants: true },
    });
    await waitUntil(() => rt.store.getTask(badSpoof.id)?.state === "failed", { label: "spoof rejected" });
    assert.equal(readJsonl(logFile).length, 0, "云端伪造字段应零进程启动");

    // 3. 合法任务在授权目录执行成功
    const ok1 = await dispatchOne(ownerClient, {
      to: "mac-exec--stub",
      workspace: "repo",
      input: "run authorized task 1",
    });
    const done1 = await waitUntil(() => {
      const tk = rt.store.getTask(ok1.id);
      return tk?.state === "completed" ? tk : null;
    }, { label: "first authorized task completed" });
    assert.ok(done1.receipt?.text?.includes(fs.realpathSync(wsDir)));
    assert.equal(readJsonl(logFile).length, 1);

    // 4. 重启 DeviceDaemon 后授权持久化保持，可继续执行
    await daemon.stop();
    await loop1;
    daemon = null;

    daemon2 = new DeviceDaemon({
      configDir: devDir,
      deviceId: "mac-exec",
      hubUrl: rt.url,
      client: devClient,
      pollTimeoutSec: 2,
      configWatchIntervalMs: 100,
      logger: SILENT_LOGGER,
    });
    const loop2 = daemon2.start();
    const ok2 = await dispatchOne(ownerClient, {
      to: "mac-exec--stub",
      workspace: "repo",
      input: "run authorized task 2 after restart",
    });
    await waitUntil(() => rt.store.getTask(ok2.id)?.state === "completed", { label: "post-restart task completed" });
    assert.equal(readJsonl(logFile).length, 2);

    // 5. 目录变动：删除目录 -> 执行前拒绝（零子进程）
    fs.rmSync(wsDir, { recursive: true, force: true });
    const afterDelFailures = [];
    const checkDaemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "mac-exec",
      hubUrl: rt.url,
      client: {
        fail: async (id, payload) => {
          afterDelFailures.push({ id, payload });
        },
      },
      logger: SILENT_LOGGER,
    });
    checkDaemon.workers = [workerDef];

    await checkDaemon.executeTask({
      id: "t_dir_deleted",
      to_agent_id: "mac-exec--stub",
      context_id: "ctx_del",
      workspace: "repo",
      input_text: "deleted dir",
      params: {},
    });
    assert.equal(afterDelFailures.at(-1)?.payload?.data?.grant_error, "path_not_found");
    assert.equal(readJsonl(logFile).length, 2);

    // 目录变动：原路径替换为指向另一目录的符号链接 -> 执行前拒绝
    fs.symlinkSync(wsOtherDir, wsDir);
    await checkDaemon.executeTask({
      id: "t_dir_symlink",
      to_agent_id: "mac-exec--stub",
      context_id: "ctx_sym",
      workspace: "repo",
      input_text: "symlink swap",
      params: {},
    });
    assert.equal(afterDelFailures.at(-1)?.payload?.data?.grant_error, "trailing_symlink_forbidden");
    assert.equal(readJsonl(logFile).length, 2);

    // 目录变动：原路径替换为普通文件 -> 执行前拒绝
    fs.unlinkSync(wsDir);
    fs.writeFileSync(wsDir, "not a directory", "utf8");
    await checkDaemon.executeTask({
      id: "t_dir_file",
      to_agent_id: "mac-exec--stub",
      context_id: "ctx_file",
      workspace: "repo",
      input_text: "file swap",
      params: {},
    });
    assert.equal(afterDelFailures.at(-1)?.payload?.data?.grant_error, "path_not_directory");
    assert.equal(readJsonl(logFile).length, 2);

    await daemon2.stop();
    await loop2;
    daemon2 = null;
  } finally {
    if (daemon) await daemon.stop();
    if (daemon2) await daemon2.stop();
    await rt.stop();
    rmTmp(tmp);
  }
});

test("A2-3: 离线暂停可恢复、永久撤权中止在途子进程并清凭据与会话、重连须重新授权", async () => {
  const tmp = mkTmp("ah-a2-revoke-");
  const hubDir = path.join(tmp, "hub");
  const devDir = path.join(tmp, "dev-revoke");
  const binDir = path.join(tmp, "bin");
  const logFile = path.join(tmp, "calls.jsonl");
  const wsDir = path.join(tmp, "ws-main");
  const ownerToken = "ah_owner_a2_revoke_token";

  fs.mkdirSync(wsDir, { recursive: true });
  const stubBin = createStubCli(binDir, logFile);

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: ownerToken, AH_NOTIFY_ON: "off" },
    withDeviceDaemon: false,
    logger: SILENT_LOGGER,
  });

  let daemon = null;
  let daemonReconnected = null;
  try {
    await pairDeviceAgainstHub({
      hubUrl: rt.url,
      ownerToken,
      configDir: devDir,
      deviceId: "mac-rev",
      name: "Mac Revoke",
    });

    const workerDef = {
      key: "stub",
      name: "Stub CLI",
      command: `${shellQuote(stubBin)} --tag rev --prompt-file {prompt_file}`,
      enabled: false,
    };
    saveWorkersJson(devDir, [workerDef]);
    grantDeviceWorker(devDir, { workerKey: "stub", workspaceName: "main", path: wsDir });

    const devToken = readEnvFile(path.join(devDir, "app.env")).AH_API_TOKEN;
    const ownerClient = new GatewayClient(rt.url, { token: ownerToken });
    const devClient = new GatewayClient(rt.url, { token: devToken });

    daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "mac-rev",
      hubUrl: rt.url,
      client: devClient,
      pollTimeoutSec: 2,
      configWatchIntervalMs: 100,
      logger: SILENT_LOGGER,
    });
    const loop = daemon.start();

    await waitUntil(() => rt.store.listAgents({ device_id: "mac-rev" }).some((a) => a.id === "mac-rev--stub"), {
      label: "mac-rev agent online",
    });

    // 先跑通一单产生会话文件
    const t0 = await dispatchOne(ownerClient, {
      to: "mac-rev--stub",
      workspace: "main",
      context_id: "ctx-rev-1",
      input: "warmup session",
    });
    await waitUntil(() => rt.store.getTask(t0.id)?.state === "completed", { label: "warmup completed" });
    assert.equal(fs.existsSync(path.join(devDir, "sessions")), true);

    // 1. 离线暂停期间不接单，恢复后自动继续执行
    disableDeviceLocal(devDir);
    assert.equal(getDeviceGrants(devDir).disabled, true);
    const pausedTask = await dispatchOne(ownerClient, {
      to: "mac-rev--stub",
      workspace: "main",
      input: "queued while paused",
    });
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(rt.store.getTask(pausedTask.id)?.state, "submitted", "暂停期间不得认领新任务");

    enableDeviceLocal(devDir);
    await waitUntil(() => rt.store.getTask(pausedTask.id)?.state === "completed", {
      label: "task executed after resume",
    });

    // 2. 启动一个长耗时任务，随后触发永久撤权 -> 必须中止在途子进程、清凭据、清会话、停机
    const sleepTask = await dispatchOne(ownerClient, {
      to: "mac-rev--stub",
      workspace: "main",
      input: "[SLEEP_LONG] abort me on revoke",
    });
    const started = await waitUntil(() => readJsonl(logFile).find((e) => e.task_id === sleepTask.id && e.event === "started"), {
      label: "sleep subprocess started",
    });

    const revOut = revokeDeviceLocal(devDir);
    assert.equal(revOut.revoked, true);
    assert.equal(revOut.disabled, true);
    assert.deepEqual(revOut.grants, {});
    assert.equal(revOut.credentials_wiped, true);
    assert.equal(revOut.sessions_cleared, true);

    if (process.platform === "win32") {
      // taskkill 强制终止 Windows 进程，进程不能记录 POSIX 信号；直接验证 PID 已退出。
      await waitUntil(() => {
        try { process.kill(started.pid, 0); return false; }
        catch (err) { if (err.code === "ESRCH") return true; throw err; }
      }, { label: "sleep subprocess exited after revoke" });
    } else {
      await waitUntil(() => readJsonl(logFile).some((e) => e.task_id === sleepTask.id && e.event === "aborted"), {
        label: "sleep subprocess aborted by revoke",
      });
    }
    await loop;
    daemon = null;

    const logs = readJsonl(logFile);
    assert.equal(logs.filter((e) => e.task_id === sleepTask.id && e.event === "finished").length, 0);
    assert.equal(readEnvFile(path.join(devDir, "app.env")).AH_API_TOKEN, undefined, "撤权应清除 AH_API_TOKEN");
    assert.equal(fs.existsSync(path.join(devDir, "sessions")), false, "撤权应清空 sessions 目录");
    assert.equal(loadWorkersJson(devDir).every((w) => w.enabled === false), true, "撤权应禁用 workers.json");

    // 3. 删除 Hub 旧设备后重新配对同一目录 -> 恢复连接但必须重新授权（初始零授权）
    const delResp = await fetch(`${rt.url}/api/v1/devices/mac-rev`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(delResp.status, 200);

    await pairDeviceAgainstHub({
      hubUrl: rt.url,
      ownerToken,
      configDir: devDir,
      deviceId: "mac-rev",
      name: "Mac Revoke Reconnected",
    });
    const afterRepair = getDeviceGrants(devDir);
    assert.equal(afterRepair.revoked, false);
    assert.equal(afterRepair.disabled, false);
    assert.deepEqual(afterRepair.grants, {}, "重连后旧授权不得自动恢复，必须重新授权");

    saveWorkersJson(devDir, [workerDef]);
    const newToken = readEnvFile(path.join(devDir, "app.env")).AH_API_TOKEN;
    assert.ok(newToken && newToken !== devToken);
    daemonReconnected = new DeviceDaemon({
      configDir: devDir,
      deviceId: "mac-rev",
      hubUrl: rt.url,
      client: new GatewayClient(rt.url, { token: newToken }),
      pollTimeoutSec: 2,
      logger: SILENT_LOGGER,
    });
    await daemonReconnected.syncNow();
    assert.equal(rt.store.listAgents({ device_id: "mac-rev" }).length, 0, "重连未重新授权前仍为零工具");

    // 重新授权后恢复可用
    grantDeviceWorker(devDir, { workerKey: "stub", workspaceName: "main", path: wsDir });
    await daemonReconnected.syncNow();
    assert.equal(rt.store.listAgents({ device_id: "mac-rev" }).length, 1);
  } finally {
    if (daemon) await daemon.stop();
    if (daemonReconnected) await daemonReconnected.stop();
    await rt.stop();
    rmTmp(tmp);
  }
});

test("A2-4: 服务端撤权止损、多电脑隔离、跨中台防串用与旧版自部署配置兼容", async () => {
  const tmp = mkTmp("ah-a2-iso-");
  const hubDir = path.join(tmp, "hub");
  const devADir = path.join(tmp, "dev-a");
  const devBDir = path.join(tmp, "dev-b");
  const legacyDir = path.join(tmp, "dev-legacy");
  const wrongHubDir = path.join(tmp, "dev-wrong-hub");
  const binDir = path.join(tmp, "bin");
  const logFile = path.join(tmp, "calls.jsonl");
  const wsA = path.join(tmp, "ws-a");
  const wsB = path.join(tmp, "ws-b");
  const legacyRoot = path.join(tmp, "legacy-root");
  const legacyWs = path.join(legacyRoot, "work");
  const ownerToken = "ah_owner_a2_iso_token";

  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });
  fs.mkdirSync(legacyWs, { recursive: true });
  const stubBin = createStubCli(binDir, logFile);

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: ownerToken, AH_NOTIFY_ON: "off" },
    withDeviceDaemon: false,
    logger: SILENT_LOGGER,
  });

  let daemonA = null;
  let daemonB = null;
  let daemonLegacy = null;
  try {
    const ownerClient = new GatewayClient(rt.url, { token: ownerToken });

    // 两台配对电脑 A 和 B
    await pairDeviceAgainstHub({ hubUrl: rt.url, ownerToken, configDir: devADir, deviceId: "mac-a" });
    await pairDeviceAgainstHub({ hubUrl: rt.url, ownerToken, configDir: devBDir, deviceId: "mac-b" });

    saveWorkersJson(devADir, [{ key: "stub", name: "Stub A", command: `${shellQuote(stubBin)} --tag devA --prompt-file {prompt_file}`, enabled: false }]);
    saveWorkersJson(devBDir, [{ key: "stub", name: "Stub B", command: `${shellQuote(stubBin)} --tag devB --prompt-file {prompt_file}`, enabled: false }]);
    grantDeviceWorker(devADir, { workerKey: "stub", workspaceName: "repoA", path: wsA });
    grantDeviceWorker(devBDir, { workerKey: "stub", workspaceName: "repoB", path: wsB });

    // 传统自部署旧设备（非 paired）
    const legResp = await fetch(`${rt.url}/api/v1/devices`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ id: "legacy-mac", name: "Legacy Mac" }),
    });
    assert.equal(legResp.status, 201);
    const legDev = await legResp.json();
    fs.mkdirSync(legacyDir, { recursive: true });
    saveConfigJson(legacyDir, { mode: "device", deviceId: "legacy-mac", hubUrl: rt.url });
    writeLockedAppEnvVars(legacyDir, { AH_API_TOKEN: legDev.token });
    saveWorkersJson(legacyDir, [
      {
        key: "stub",
        name: "Legacy Stub",
        command: `${shellQuote(stubBin)} --tag legacy --prompt-file {prompt_file}`,
        workspace_root: legacyRoot,
        enabled: true,
      },
    ]);
    assert.equal(isPairedGrantDevice(legacyDir), false);

    daemonA = new DeviceDaemon({
      configDir: devADir,
      deviceId: "mac-a",
      hubUrl: rt.url,
      client: new GatewayClient(rt.url, { token: readEnvFile(path.join(devADir, "app.env")).AH_API_TOKEN }),
      pollTimeoutSec: 1,
      logger: SILENT_LOGGER,
    });
    daemonB = new DeviceDaemon({
      configDir: devBDir,
      deviceId: "mac-b",
      hubUrl: rt.url,
      client: new GatewayClient(rt.url, { token: readEnvFile(path.join(devBDir, "app.env")).AH_API_TOKEN }),
      pollTimeoutSec: 1,
      logger: SILENT_LOGGER,
    });
    daemonLegacy = new DeviceDaemon({
      configDir: legacyDir,
      deviceId: "legacy-mac",
      hubUrl: rt.url,
      client: new GatewayClient(rt.url, { token: legDev.token }),
      pollTimeoutSec: 1,
      logger: SILENT_LOGGER,
    });

    const loopA = daemonA.start();
    const loopB = daemonB.start();
    const loopLegacy = daemonLegacy.start();

    await waitUntil(() => {
      const ids = new Set(rt.store.listAgents().map((a) => a.id));
      return ids.has("mac-a--stub") && ids.has("mac-b--stub") && ids.has("legacy-mac--stub");
    }, { label: "all three devices synced" });

    // 1. 服务端撤销 mac-a -> mac-a 本地自动落盘撤权、清凭据并停机，mac-b 与 legacy-mac 不受影响
    const delA = await fetch(`${rt.url}/api/v1/devices/mac-a`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(delA.status, 200);

    await waitUntil(() => getDeviceGrants(devADir).revoked === true, { label: "mac-a revoked by hub" });
    await loopA;
    daemonA = null;
    assert.equal(getDeviceGrants(devADir).revoked_by, "hub");
    assert.equal(readEnvFile(path.join(devADir, "app.env")).AH_API_TOKEN, undefined);

    // mac-b 正常执行
    const taskB = await dispatchOne(ownerClient, { to: "mac-b--stub", workspace: "repoB", input: "hello B" });
    const doneB = await waitUntil(() => {
      const tk = rt.store.getTask(taskB.id);
      return tk?.state === "completed" ? tk : null;
    }, { label: "mac-b unaffected" });
    assert.ok(doneB.receipt?.text?.includes("OK:devB:"));

    // 旧版自部署配置完全不受 A2 影响（不传 workspace 与传 workspace_root 子目录均可照常执行）
    const taskLeg = await dispatchOne(ownerClient, { to: "legacy-mac--stub", input: "legacy no workspace" });
    const doneLeg = await waitUntil(() => {
      const tk = rt.store.getTask(taskLeg.id);
      return tk?.state === "completed" ? tk : null;
    }, { label: "legacy device unaffected" });
    assert.ok(doneLeg.receipt?.text?.includes("OK:legacy:"));

    // 2. 跨中台/跨设备配置防串用：把 devB 的 device-grants.json 拷到绑定另一 Hub 的目录必须被拒
    fs.mkdirSync(wrongHubDir, { recursive: true });
    saveConfigJson(wrongHubDir, { mode: "device", paired: true, deviceId: "mac-b", hubUrl: "https://other-hub.example.test" });
    saveWorkersJson(wrongHubDir, [{ key: "stub", command: `${shellQuote(stubBin)} --tag wrong --prompt-file {prompt_file}`, enabled: false }]);
    fs.copyFileSync(deviceGrantsPath(devBDir), deviceGrantsPath(wrongHubDir));
    const wrongFails = [];
    const wrongDaemon = new DeviceDaemon({
      configDir: wrongHubDir,
      deviceId: "mac-b",
      hubUrl: "https://other-hub.example.test",
      client: {
        fail: async (id, payload) => {
          wrongFails.push({ id, payload });
        },
      },
      logger: SILENT_LOGGER,
    });
    assert.deepEqual(wrongDaemon._buildSyncPayload(), [], "跨中台复制的授权文件不应上报任何工具");
    await wrongDaemon.executeTask({
      id: "t_wrong_hub",
      to_agent_id: "mac-b--stub",
      context_id: "ctx_wrong",
      workspace: "repoB",
      input_text: "cross hub attempt",
      params: {},
    });
    assert.equal(wrongFails.length, 1);
    assert.equal(wrongFails[0].payload.data?.grant_error, "grant_hub_mismatch");

    await daemonB.stop();
    await loopB;
    daemonB = null;
    await daemonLegacy.stop();
    await loopLegacy;
    daemonLegacy = null;
  } finally {
    if (daemonA) await daemonA.stop();
    if (daemonB) await daemonB.stop();
    if (daemonLegacy) await daemonLegacy.stop();
    await rt.stop();
    rmTmp(tmp);
  }
});

test("A2-5: local-node 回环管理路由（/grants/*）与 local-node-panel.js 受控模式闭环", async () => {
  const tmp = mkTmp("ah-a2-local-ui-");
  const devDir = path.join(tmp, "dev-ui");
  const wsDir = path.join(tmp, "ws-ui");
  fs.mkdirSync(wsDir, { recursive: true });

  await runDeviceJoin({
    configDir: devDir,
    joinUrl: "http://127.0.0.1:8787",
    deviceId: "mac-ui",
    token: "ah_dev_secret_for_ui_redaction",
    paired: true,
    skipSkill: true,
    io: SILENT_LOGGER,
  });

  const rt = await startLocalControlServer({
    configDir: devDir,
    port: 0,
    localNodeOpts: {
      discoverLocalWorkersFn: async () => [
        {
          key: "codex",
          name: "Codex CLI",
          platform: "codex",
          command: "codex exec --dangerously-bypass-approvals-and-sandbox -",
          output_mode: "jsonl",
        },
      ],
    },
  });

  try {
    const { cookiePair, csrfToken, session } = await loginLocalControl(rt);
    assert.equal(session.paired, true);

    const origin = `http://127.0.0.1:${rt.port}`;
    const writeHeaders = {
      Host: `127.0.0.1:${rt.port}`,
      Cookie: cookiePair,
      Origin: origin,
      "Sec-Fetch-Site": "same-origin",
      "X-AH-Local-CSRF": csrfToken,
      "Content-Type": "application/json",
    };
    const readHeaders = {
      Host: `127.0.0.1:${rt.port}`,
      Cookie: cookiePair,
    };

    // 1. 禁止手动覆盖长期凭据、自定义自由命令与 iMessage
    const badTok = await rawHttpRequest({
      port: rt.port,
      method: "POST",
      path: "/local-api/v1/connection",
      headers: writeHeaders,
      body: { token: "ah_dev_manual_override" },
    });
    assert.equal(badTok.status, 403);
    assert.equal(badTok.json.error, "paired_manual_token_forbidden");

    const badCmd = await rawHttpRequest({
      port: rt.port,
      method: "PUT",
      path: "/local-api/v1/workers/custom",
      headers: writeHeaders,
      body: { kind: "agent", command: "bash -c whoami" },
    });
    assert.equal(badCmd.status, 403);

    const badIm = await rawHttpRequest({
      port: rt.port,
      method: "PUT",
      path: "/local-api/v1/imessage",
      headers: writeHeaders,
      body: { enabled: true },
    });
    assert.equal(badIm.status, 403);

    // 2. 扫描 CLI：仅写入受限命令且默认禁用，不含全权限标志
    const scanRes = await rawHttpRequest({
      port: rt.port,
      method: "POST",
      path: "/local-api/v1/workers/scan",
      headers: writeHeaders,
      body: {},
    });
    assert.equal(scanRes.status, 200);
    assert.equal(scanRes.json.workers.length, 1);
    assert.equal(scanRes.json.workers[0].enabled, false);
    assert.equal(scanRes.json.workers[0].command.includes("dangerously"), false);
    assert.equal(scanRes.json.workers[0].command.includes("--sandbox read-only"), true);

    // 3. 通过 /grants/worker 授权单个工具与目录，检查 GET /grants 与 GET /doctor
    const grantRes = await rawHttpRequest({
      port: rt.port,
      method: "POST",
      path: "/local-api/v1/grants/worker",
      headers: writeHeaders,
      body: { workerKey: "codex", workspaceName: "ui-repo", path: wsDir },
    });
    assert.equal(grantRes.status, 200);
    assert.ok(grantRes.json.grants.grants.codex?.workspaces?.["ui-repo"]);

    const docRes = await rawHttpRequest({
      port: rt.port,
      method: "GET",
      path: "/local-api/v1/doctor",
      headers: readHeaders,
    });
    assert.equal(docRes.status, 200);
    assert.equal(docRes.text.includes("ah_dev_secret_for_ui_redaction"), false, "响应绝不回显明文凭据");
    assert.ok(docRes.json.report.checks.some((c) => c.category === "device_grants"));

    // 4. 离线暂停与恢复
    const disRes = await rawHttpRequest({
      port: rt.port,
      method: "POST",
      path: "/local-api/v1/grants/disable",
      headers: writeHeaders,
      body: {},
    });
    assert.equal(disRes.status, 200);
    assert.equal(disRes.json.grants.disabled, true);

    const enRes = await rawHttpRequest({
      port: rt.port,
      method: "POST",
      path: "/local-api/v1/grants/enable",
      headers: writeHeaders,
      body: {},
    });
    assert.equal(enRes.status, 200);
    assert.equal(enRes.json.grants.disabled, false);

    // 5. local-node-panel.js 受控模式渲染核验
    const origWindow = globalThis.window;
    const origFetch = globalThis.fetch;
    try {
      globalThis.window = { location: { hostname: "127.0.0.1" } };
      globalThis.fetch = async (urlStr) => {
        const p = String(urlStr);
        const map = {
          "/local-api/v1/session": { ok: true, mode: "device", paired: true, csrf_token: csrfToken, platform: "darwin" },
          "/local-api/v1/connection": {
            ok: true,
            connection: {
              mode: "device",
              paired: true,
              hub_url: "http://127.0.0.1:8787",
              device_id: "mac-ui",
              has_token: true,
              daemon_lock: { status: "stopped" },
              service: { installed: false },
            },
          },
          "/local-api/v1/workers": { ok: true, paired: true, workers: grantRes.json.workers, presets: [] },
          "/local-api/v1/grants": { ok: true, paired: true, grants: enRes.json.grants },
        };
        const payload = map[p] || { ok: true };
        return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
      };
      const container = {
        innerHTML: "",
        querySelector: () => null,
        querySelectorAll: () => [],
      };
      const panel = mountLocalNodePanel(container, { apiBase: "/local-api/v1" });
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(container.innerHTML.includes('data-paired-grants-card="1"'));
      assert.ok(container.innerHTML.includes("ln-grant-disable"));
      assert.ok(container.innerHTML.includes("ln-grant-revoke"));
      assert.equal(container.innerHTML.includes("ah_dev_secret_for_ui_redaction"), false);
      panel.destroy();
    } finally {
      globalThis.window = origWindow;
      globalThis.fetch = origFetch;
    }

    // 6. 移除单个目录授权 + 永久撤权
    const delWsRes = await rawHttpRequest({
      port: rt.port,
      method: "DELETE",
      path: "/local-api/v1/grants/workers/codex?workspace=ui-repo",
      headers: writeHeaders,
    });
    assert.equal(delWsRes.status, 200);
    assert.deepEqual(delWsRes.json.grants.grants, {});

    const revRes = await rawHttpRequest({
      port: rt.port,
      method: "POST",
      path: "/local-api/v1/grants/revoke",
      headers: writeHeaders,
      body: {},
    });
    assert.equal(revRes.status, 200);
    assert.equal(revRes.json.grants.revoked, true);
    assert.equal(revRes.json.credentials_wiped, true);
    assert.equal(readEnvFile(path.join(devDir, "app.env")).AH_API_TOKEN, undefined);
  } finally {
    await rt.close();
    rmTmp(tmp);
  }
});
