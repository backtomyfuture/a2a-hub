import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { saveConfigJson, saveWorkersJson } from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { applyT3TrustedWorkspaces, resolveRemoteWorkspaceEdit } from "../src/core/workspace-edit.mjs";
import { loadT3TrustedFolders } from "../src/core/workspace.mjs";

function makeSandbox() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ah-ws-edit-"));
  const root = path.join(tmp, "docs");
  const t3Home = path.join(tmp, "t3home");
  for (const n of ["alpha", "beta", "gamma"]) fs.mkdirSync(path.join(root, n), { recursive: true });
  fs.mkdirSync(t3Home, { recursive: true });
  const file = path.join(t3Home, "trusted-folders.json");
  const worker = { key: "t3", platform: "t3", workspace_root: root };
  const opts = { env: { T3CODE_HOME: t3Home }, homeDir: tmp };
  const writeFile = (obj) => fs.writeFileSync(file, typeof obj === "string" ? obj : JSON.stringify(obj), "utf8");
  const readFile = () => JSON.parse(fs.readFileSync(file, "utf8"));
  return { tmp, root, t3Home, file, worker, opts, writeFile, readFile };
}

test("apply: 只增删有效条目，保留无效条目、未知字段与别处的跨目录条目", () => {
  const sb = makeSandbox();
  try {
    const elsewhere = path.join(sb.tmp, "elsewhere", "proj");
    fs.mkdirSync(elsewhere, { recursive: true });
    sb.writeFile({
      version: 1,
      t3_ui_extra: { keep: true },
      folders: [
        { name: "alpha", path: path.join(sb.root, "alpha"), note: "keep-me" },
        { name: "far", path: elsewhere },
        { name: "Ghost", path: path.join(sb.tmp, "missing-dir") },
      ],
    });

    // 勾选 far + beta，取消 alpha
    const res = applyT3TrustedWorkspaces(sb.worker, ["far", "beta"], sb.opts);
    assert.equal(res.ok, true);
    assert.deepEqual(res.added, ["beta"]);
    assert.deepEqual(res.removed, ["alpha"]);

    const saved = sb.readFile();
    assert.deepEqual(saved.t3_ui_extra, { keep: true });
    assert.deepEqual(saved.folders.map((f) => f.name), ["far", "Ghost", "beta"]);
    assert.equal(saved.folders[2].path, path.join(sb.root, "beta"));

    const loaded = loadT3TrustedFolders(sb.opts);
    assert.deepEqual(loaded.workspaces, ["beta", "far"]);
    assert.equal(loaded.skippedByName.get("Ghost").code, "path_not_found", "无效条目原样保留并继续被报告");
    assert.deepEqual(fs.readdirSync(sb.t3Home), ["trusted-folders.json"], "不留临时文件");
  } finally {
    fs.rmSync(sb.tmp, { recursive: true, force: true });
  }
});

test("apply: 任一条目非法则整体拒绝且文件字节不变（逐条返回原因码）", () => {
  const sb = makeSandbox();
  try {
    fs.symlinkSync(path.join(sb.root, "alpha"), path.join(sb.root, "link"));
    const original = JSON.stringify({
      version: 1,
      folders: [
        { name: "alpha", path: path.join(sb.root, "alpha") },
        { name: "Ghost", path: path.join(sb.tmp, "missing-dir") },
      ],
    });
    sb.writeFile(original);

    const res = applyT3TrustedWorkspaces(
      sb.worker,
      ["alpha", "beta", "link", "ghost", "nope", "../etc", "GAMMA", "gamma"],
      sb.opts
    );
    assert.equal(res.ok, false);
    const codes = Object.fromEntries(res.errors.map((e) => [e.name, e.code]));
    assert.equal(codes.link, "trailing_symlink_forbidden");
    assert.equal(codes.ghost, "name_conflict", "与无效条目 Ghost 大小写不敏感同名");
    assert.equal(codes.nope, "path_not_found");
    assert.equal(codes["../etc"], "invalid_name");
    assert.equal(codes.gamma, "duplicate_name");
    assert.equal(codes.beta, undefined, "合法项不报错，但整体不生效");
    assert.equal(fs.readFileSync(sb.file, "utf8"), original);
    assert.ok(res.errors.every((e) => !JSON.stringify(e).includes(sb.tmp)), "错误信息不含本机路径");
  } finally {
    fs.rmSync(sb.tmp, { recursive: true, force: true });
  }
});

test("apply: 文件不存在时创建（空名单写入显式 []），文件损坏或为符号链接时拒绝改写", () => {
  const sb = makeSandbox();
  try {
    const created = applyT3TrustedWorkspaces(sb.worker, ["alpha"], sb.opts);
    assert.equal(created.ok, true);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(sb.file).mode & 0o777, 0o600);
    }
    assert.deepEqual(sb.readFile(), { version: 1, folders: [{ name: "alpha", path: path.join(sb.root, "alpha") }] });

    const closed = applyT3TrustedWorkspaces(sb.worker, [], sb.opts);
    assert.equal(closed.ok, true);
    assert.deepEqual(sb.readFile(), { version: 1, folders: [] });
    assert.equal(loadT3TrustedFolders(sb.opts).status, "empty_explicit", "清空 = 关闭暴露，不回退扫描");

    const noop = applyT3TrustedWorkspaces(sb.worker, [], sb.opts);
    assert.deepEqual([noop.ok, noop.changed], [true, false]);

    sb.writeFile("{ not json");
    const broken = applyT3TrustedWorkspaces(sb.worker, ["alpha"], sb.opts);
    assert.equal(broken.code, "trusted_file_unusable");
    assert.equal(fs.readFileSync(sb.file, "utf8"), "{ not json");

    fs.rmSync(sb.file);
    const real = path.join(sb.tmp, "real.json");
    fs.writeFileSync(real, JSON.stringify({ version: 1, folders: [] }));
    fs.symlinkSync(real, sb.file);
    assert.equal(applyT3TrustedWorkspaces(sb.worker, ["alpha"], sb.opts).code, "trusted_file_symlink");
  } finally {
    fs.rmSync(sb.tmp, { recursive: true, force: true });
  }
});

test("resolveRemoteWorkspaceEdit: 显式开关优先，缺省取调用方默认值", () => {
  assert.equal(resolveRemoteWorkspaceEdit({}, false), false);
  assert.equal(resolveRemoteWorkspaceEdit({}, true), true);
  assert.equal(resolveRemoteWorkspaceEdit({ AH_REMOTE_WORKSPACE_EDIT: "1" }, false), true);
  assert.equal(resolveRemoteWorkspaceEdit({ AH_REMOTE_WORKSPACE_EDIT: "0" }, true), false);
  assert.equal(resolveRemoteWorkspaceEdit({ AH_REMOTE_WORKSPACE_EDIT: "garbage" }, true), true);
});

test("远端设备端到端：默认关闭拒绝，开启后控制台勾选经 poll 落盘并回传结果，路径不外泄", async () => {
  const sb = makeSandbox();
  const hubDir = path.join(sb.tmp, "hub");
  fs.mkdirSync(hubDir, { recursive: true });
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "ws_edit_owner" },
    withDeviceDaemon: false,
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "ws_edit_owner" });
    const makeDaemon = async (id, { allow, env }) => {
      const dev = await owner.post("/api/v1/devices", { id, name: id });
      const cfg = path.join(sb.tmp, `cfg-${id}`);
      fs.mkdirSync(cfg, { recursive: true });
      fs.writeFileSync(path.join(cfg, "workers.json"), JSON.stringify([{ ...sb.worker, name: "T3", command: "t3 {cwd} -" }]));
      const daemon = new DeviceDaemon({
        configDir: cfg,
        deviceId: id,
        hubUrl: rt.url,
        token: dev.token,
        homeDir: sb.tmp,
        env: { T3CODE_HOME: sb.t3Home, ...env },
        allowRemoteWorkspaceEdit: allow,
        runner: async () => ({ code: 0, stdout: "{}", stderr: "" }),
      });
      await daemon.syncNow();
      return { daemon, token: dev.token };
    };
    const post = (devId, names, client = owner) =>
      client.post(`/api/v1/devices/${devId}/workers/t3/workspace-trust`, { workspaces: names });
    const agentOf = (devId) => rt.store.getAgent(`${devId}--t3`);

    // 1) 默认关闭：Hub 直接 403；即使绕过 Hub 强塞请求，设备本机也拒绝且不改文件
    const closed = await makeDaemon("closed-box", { allow: undefined, env: {} });
    assert.equal(agentOf("closed-box").metadata.workspace_edit.remote_edit, false);
    await assert.rejects(() => post("closed-box", ["alpha"]), (e) => e.status === 403 && e.code === "remote_edit_disabled");
    rt.broker.requestWorkspaceApply("closed-box", { workerKey: "t3", workspaces: ["alpha"], requestId: "forced" });
    await closed.daemon.runOnce();
    assert.equal(fs.existsSync(sb.file), false);
    assert.equal(agentOf("closed-box").metadata.workspace_edit.applied.code, "remote_edit_disabled");

    // 2) 开启后：初始为扫描模式，候选只含 name；非机主令牌被拒
    const open = await makeDaemon("open-box", { allow: undefined, env: { AH_REMOTE_WORKSPACE_EDIT: "1" } });
    let meta = agentOf("open-box").metadata;
    assert.equal(meta.workspace_state.mode, "scan");
    assert.deepEqual(meta.workspace_state.candidates, ["alpha", "beta", "gamma"]);
    assert.equal(meta.workspace_edit.remote_edit, true);
    await assert.rejects(
      () => post("open-box", ["alpha"], new GatewayClient(rt.url, { token: open.token })),
      (e) => e.status === 403 && e.code === "owner_required"
    );

    // 3) 机主勾选 alpha+beta：202 待生效 → 设备 poll 取走并落盘 → 回传 applied
    const accepted = await post("open-box", ["alpha", "beta"]);
    assert.equal(accepted.pending, true);
    await open.daemon.runOnce();
    meta = agentOf("open-box").metadata;
    assert.equal(meta.workspace_edit.applied.request_id, accepted.request_id);
    assert.equal(meta.workspace_edit.applied.ok, true);
    assert.deepEqual(meta.workspace_edit.applied.added, ["alpha", "beta"]);
    assert.equal(meta.workspace_state.mode, "list");
    assert.deepEqual(agentOf("open-box").workspaces, ["alpha", "beta"]);
    assert.deepEqual(sb.readFile().folders.map((f) => f.name), ["alpha", "beta"]);

    // 4) 含非法项：整体不生效，逐条原因回传
    fs.rmSync(path.join(sb.root, "gamma"), { recursive: true });
    const bad = await post("open-box", ["alpha", "gamma"]);
    await open.daemon.runOnce();
    const applied = agentOf("open-box").metadata.workspace_edit.applied;
    assert.equal(applied.request_id, bad.request_id);
    assert.equal(applied.ok, false);
    assert.deepEqual(applied.errors, [{ name: "gamma", code: "path_not_found" }]);
    assert.deepEqual(agentOf("open-box").workspaces, ["alpha", "beta"]);

    // 5) 清空：显式 []，派单端看到空名单
    await post("open-box", []);
    await open.daemon.runOnce();
    assert.equal(agentOf("open-box").metadata.workspace_state.mode, "empty");
    assert.deepEqual(agentOf("open-box").workspaces, []);

    // 6) 非法请求体与路径不外泄
    await assert.rejects(() => post("open-box", ["../x"]), (e) => e.status === 400 && e.code === "invalid_workspaces");
    assert.equal(JSON.stringify(agentOf("open-box")).includes(sb.tmp), false);
  } finally {
    await rt.stop();
    fs.rmSync(sb.tmp, { recursive: true, force: true });
  }
});

test("本机 Hub 设备默认开启：控制台勾选由内嵌守护落盘", async () => {
  const sb = makeSandbox();
  const hubDir = path.join(sb.tmp, "hub");
  fs.mkdirSync(hubDir, { recursive: true });
  saveConfigJson(hubDir, { mode: "hub", deviceId: "local-hub-ws", listen: "127.0.0.1:0" });
  saveWorkersJson(hubDir, [{ ...sb.worker, name: "T3", command: "t3 thread start {cwd} -", enabled: true }]);
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "ws_edit_local", T3CODE_HOME: sb.t3Home },
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "ws_edit_local" });
    const waitFor = async (pred, what) => {
      for (let i = 0; i < 100; i++) {
        const a = rt.store.getAgent("local-hub-ws--t3");
        if (a && pred(a)) return a;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`超时未等到: ${what}`);
    };
    await waitFor((a) => a.metadata?.workspace_edit?.remote_edit === true, "本机守护首次同步");
    const accepted = await owner.post("/api/v1/devices/local-hub-ws/workers/t3/workspace-trust", { workspaces: ["beta"] });
    const done = await waitFor((a) => a.metadata?.workspace_edit?.applied?.request_id === accepted.request_id, "落盘回执");
    assert.equal(done.metadata.workspace_edit.applied.ok, true);
    assert.deepEqual(done.workspaces, ["beta"]);
    assert.deepEqual(sb.readFile().folders.map((f) => f.name), ["beta"]);
  } finally {
    await rt.stop();
    fs.rmSync(sb.tmp, { recursive: true, force: true });
  }
});
