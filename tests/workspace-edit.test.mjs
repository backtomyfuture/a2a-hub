import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { loadWorkersJson, saveConfigJson, saveWorkersJson } from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { applyWorkspaceRoot, buildWorkspaceState, resolveRemoteWorkspaceEdit } from "../src/core/workspace-edit.mjs";

function makeSandbox() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ah-ws-root-")));
  const home = path.join(tmp, "home");
  const docs = path.join(home, "Documents");
  const icons = path.join(home, "Downloads", "agent-icons");
  for (const n of ["alpha", "beta"]) fs.mkdirSync(path.join(docs, n), { recursive: true });
  for (const n of ["logo", "banner"]) fs.mkdirSync(path.join(icons, n), { recursive: true });
  const cfg = path.join(tmp, "cfg");
  fs.mkdirSync(cfg, { recursive: true });
  const worker = { key: "claude", name: "Claude", platform: "claude", command: "claude -p {prompt}", enabled: true };
  saveWorkersJson(cfg, [worker, { key: "other", name: "Other", command: "x", enabled: true, workspace_root: docs }]);
  const opts = { homeDir: home, env: {} };
  const rootOf = (key = "claude") => loadWorkersJson(cfg).find((w) => w.key === key)?.workspace_root;
  return { tmp, home, docs, icons, cfg, worker, opts, rootOf };
}

test("apply: 自定义目录写入绝对路径，默认删除字段，关闭写空串，只动目标 Worker", () => {
  const sb = makeSandbox();
  try {
    const res = applyWorkspaceRoot(sb.cfg, "claude", { mode: "custom", path: sb.icons }, sb.opts);
    assert.deepEqual([res.ok, res.changed, res.path], [true, true, sb.icons]);
    assert.equal(sb.rootOf(), sb.icons);
    assert.equal(sb.rootOf("other"), sb.docs, "其它 Worker 不受影响");

    const state = buildWorkspaceState(loadWorkersJson(sb.cfg)[0], sb.opts);
    assert.deepEqual([state.root_mode, state.root_path, state.configured_path], ["custom", sb.icons, sb.icons]);

    const same = applyWorkspaceRoot(sb.cfg, "claude", { mode: "custom", path: sb.icons }, sb.opts);
    assert.deepEqual([same.ok, same.changed], [true, false]);

    assert.equal(applyWorkspaceRoot(sb.cfg, "claude", { mode: "disabled" }, sb.opts).ok, true);
    assert.equal(sb.rootOf(), "");
    assert.equal(buildWorkspaceState(loadWorkersJson(sb.cfg)[0], sb.opts).root_mode, "disabled");

    assert.equal(applyWorkspaceRoot(sb.cfg, "claude", { mode: "default" }, sb.opts).ok, true);
    assert.equal(Object.hasOwn(loadWorkersJson(sb.cfg)[0], "workspace_root"), false);
    assert.equal(applyWorkspaceRoot(sb.cfg, "claude", { mode: "default" }, sb.opts).changed, false);
  } finally {
    fs.rmSync(sb.tmp, { recursive: true, force: true });
  }
});

test("apply: ~/ 展开；非法路径逐类拒绝且 workers.json 字节不变", () => {
  const sb = makeSandbox();
  try {
    assert.equal(applyWorkspaceRoot(sb.cfg, "claude", { mode: "custom", path: "~/Downloads/agent-icons" }, sb.opts).ok, true);
    assert.equal(sb.rootOf(), sb.icons);

    const before = fs.readFileSync(path.join(sb.cfg, "workers.json"), "utf8");
    fs.symlinkSync(sb.icons, path.join(sb.home, "link"));
    fs.writeFileSync(path.join(sb.home, "file.txt"), "x");
    const code = (p) => applyWorkspaceRoot(sb.cfg, "claude", { mode: "custom", path: p }, sb.opts).code;
    assert.equal(code(""), "missing_path");
    assert.equal(code("Downloads"), "relative_path_forbidden");
    assert.equal(code(`${sb.home}/Downloads/../Documents`), "relative_path_forbidden");
    assert.equal(code("$HOME/Documents"), "env_var_forbidden");
    assert.equal(code(path.join(sb.home, "nope")), "path_not_found");
    assert.equal(code(path.join(sb.home, "file.txt")), "path_not_directory");
    assert.equal(code(path.join(sb.home, "link")), "trailing_symlink_forbidden");
    assert.equal(code(path.parse(sb.home).root), "root_forbidden");
    assert.equal(code(sb.home), "home_forbidden");
    assert.equal(code(`${sb.home}/`), "home_forbidden", "末尾斜杠不能绕过");
    assert.equal(applyWorkspaceRoot(sb.cfg, "claude", { mode: "bogus" }, sb.opts).code, "invalid_request");
    assert.equal(applyWorkspaceRoot(sb.cfg, "ghost", { mode: "default" }, sb.opts).code, "worker_not_found");
    assert.equal(fs.readFileSync(path.join(sb.cfg, "workers.json"), "utf8"), before);
  } finally {
    fs.rmSync(sb.tmp, { recursive: true, force: true });
  }
});

test("apply: T3 存在可信清单时拒绝（清单优先于根目录）；state 标出覆盖", () => {
  const sb = makeSandbox();
  try {
    const t3Home = path.join(sb.tmp, "t3");
    fs.mkdirSync(t3Home);
    fs.writeFileSync(path.join(t3Home, "trusted-folders.json"), JSON.stringify({ version: 1, folders: [] }));
    saveWorkersJson(sb.cfg, [{ key: "t3", platform: "t3", name: "T3", command: "t3 {cwd}", enabled: true }]);
    const opts = { homeDir: sb.home, env: { T3CODE_HOME: t3Home } };
    assert.equal(applyWorkspaceRoot(sb.cfg, "t3", { mode: "custom", path: sb.icons }, opts).code, "t3_trusted_override");
    assert.equal(buildWorkspaceState(loadWorkersJson(sb.cfg)[0], opts).trusted_override, "empty");
    fs.rmSync(path.join(t3Home, "trusted-folders.json"));
    assert.equal(applyWorkspaceRoot(sb.cfg, "t3", { mode: "custom", path: sb.icons }, opts).ok, true);
    assert.equal(buildWorkspaceState(loadWorkersJson(sb.cfg)[0], opts).trusted_override, undefined);
  } finally {
    fs.rmSync(sb.tmp, { recursive: true, force: true });
  }
});

test("state: 下拉建议只含 home 下真实存在且不是当前根的目录", () => {
  const sb = makeSandbox();
  try {
    const state = buildWorkspaceState(sb.worker, sb.opts);
    assert.deepEqual([state.root_mode, state.root_path], ["default", sb.docs]);
    assert.deepEqual(state.suggestions, [path.join(sb.home, "Downloads")], "Documents 是当前根，Desktop 等不存在");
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

test("远端设备端到端：默认关闭拒绝，开启后控制台设置经 poll 写入 workers.json 并刷新可选文件夹", async () => {
  const sb = makeSandbox();
  const hubDir = path.join(sb.tmp, "hub");
  fs.mkdirSync(hubDir, { recursive: true });
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "ws_root_owner" },
    withDeviceDaemon: false,
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "ws_root_owner" });
    const makeDaemon = async (id, env) => {
      const dev = await owner.post("/api/v1/devices", { id, name: id });
      const cfg = path.join(sb.tmp, `cfg-${id}`);
      fs.mkdirSync(cfg, { recursive: true });
      saveWorkersJson(cfg, [{ ...sb.worker, workspace_root: sb.docs }]);
      const daemon = new DeviceDaemon({
        configDir: cfg,
        deviceId: id,
        hubUrl: rt.url,
        token: dev.token,
        homeDir: sb.home,
        env,
        runner: async () => ({ code: 0, stdout: "{}", stderr: "" }),
      });
      await daemon.syncNow();
      return { daemon, cfg, token: dev.token };
    };
    const post = (devId, body, client = owner) => client.post(`/api/v1/devices/${devId}/workers/claude/workspace-root`, body);
    const agentOf = (devId) => rt.store.getAgent(`${devId}--claude`);

    // 1) 默认关闭：Hub 403；绕过 Hub 强塞请求，设备本机也拒绝且不改文件
    const closed = await makeDaemon("closed-box", {});
    assert.equal(agentOf("closed-box").metadata.workspace_edit.remote_edit, false);
    await assert.rejects(() => post("closed-box", { mode: "default" }), (e) => e.status === 403 && e.code === "remote_edit_disabled");
    rt.broker.requestWorkspaceApply("closed-box", { workerKey: "claude", root: { mode: "custom", path: sb.icons }, requestId: "forced" });
    await closed.daemon.runOnce();
    assert.equal(loadWorkersJson(closed.cfg)[0].workspace_root, sb.docs);
    assert.equal(agentOf("closed-box").metadata.workspace_edit.applied.code, "remote_edit_disabled");

    // 2) 开启后：初始状态含根目录路径与文件夹；非机主令牌被拒
    const open = await makeDaemon("open-box", { AH_REMOTE_WORKSPACE_EDIT: "1" });
    let a = agentOf("open-box");
    assert.deepEqual([a.metadata.workspace_state.root_mode, a.metadata.workspace_state.root_path], ["custom", sb.docs]);
    assert.deepEqual(a.workspaces, ["alpha", "beta"]);
    await assert.rejects(
      () => post("open-box", { mode: "default" }, new GatewayClient(rt.url, { token: open.token })),
      (e) => e.status === 403 && e.code === "owner_required"
    );

    // 3) 机主改成 Downloads/agent-icons：202 → 设备 poll 取走写盘 → 回传 applied，并立刻看到新目录下的文件夹
    const accepted = await post("open-box", { mode: "custom", path: sb.icons });
    assert.equal(accepted.pending, true);
    await open.daemon.runOnce();
    a = agentOf("open-box");
    assert.equal(a.metadata.workspace_edit.applied.request_id, accepted.request_id);
    assert.equal(a.metadata.workspace_edit.applied.ok, true);
    assert.equal(a.metadata.workspace_state.root_path, sb.icons);
    assert.deepEqual(a.workspaces, ["banner", "logo"]);
    assert.equal(loadWorkersJson(open.cfg)[0].workspace_root, sb.icons);

    // 4) 非法目录：设备拒绝，文件与可选文件夹不变，原因码回传
    const bad = await post("open-box", { mode: "custom", path: sb.home });
    await open.daemon.runOnce();
    const applied = agentOf("open-box").metadata.workspace_edit.applied;
    assert.deepEqual([applied.request_id, applied.ok, applied.code], [bad.request_id, false, "home_forbidden"]);
    assert.equal(loadWorkersJson(open.cfg)[0].workspace_root, sb.icons);
    assert.deepEqual(agentOf("open-box").workspaces, ["banner", "logo"]);

    // 5) 关闭 → 恢复默认
    await post("open-box", { mode: "disabled" });
    await open.daemon.runOnce();
    assert.deepEqual(agentOf("open-box").workspaces, []);
    await post("open-box", { mode: "default" });
    await open.daemon.runOnce();
    assert.equal(agentOf("open-box").metadata.workspace_state.root_mode, "default");

    // 6) Hub 侧基本格式校验
    for (const body of [{ mode: "x" }, { mode: "custom" }, { mode: "custom", path: "a\nb" }]) {
      await assert.rejects(() => post("open-box", body), (e) => e.status === 400 && e.code === "invalid_workspace_root");
    }
  } finally {
    await rt.stop();
    fs.rmSync(sb.tmp, { recursive: true, force: true });
  }
});

test("本机 Hub 设备默认开启：控制台设置由内嵌守护写入 workers.json", async () => {
  const sb = makeSandbox();
  const hubDir = path.join(sb.tmp, "hub");
  fs.mkdirSync(hubDir, { recursive: true });
  saveConfigJson(hubDir, { mode: "hub", deviceId: "local-hub-ws", listen: "127.0.0.1:0" });
  saveWorkersJson(hubDir, [{ ...sb.worker, workspace_root: sb.docs }]);
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "ws_root_local" },
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "ws_root_local" });
    const waitFor = async (pred, what) => {
      for (let i = 0; i < 100; i++) {
        const a = rt.store.getAgent("local-hub-ws--claude");
        if (a && pred(a)) return a;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`超时未等到: ${what}`);
    };
    await waitFor((a) => a.metadata?.workspace_edit?.remote_edit === true, "本机守护首次同步");
    const accepted = await owner.post("/api/v1/devices/local-hub-ws/workers/claude/workspace-root", { mode: "custom", path: sb.icons });
    const done = await waitFor((a) => a.metadata?.workspace_edit?.applied?.request_id === accepted.request_id, "落盘回执");
    assert.equal(done.metadata.workspace_edit.applied.ok, true);
    assert.deepEqual(done.workspaces, ["banner", "logo"]);
    assert.equal(loadWorkersJson(hubDir)[0].workspace_root, sb.icons);
  } finally {
    await rt.stop();
    fs.rmSync(sb.tmp, { recursive: true, force: true });
  }
});
