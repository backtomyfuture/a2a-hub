import { pairTestDevice } from "./pair-fixture.mjs";
// #75 A2 异常回归：本机授权、暂停、撤权与旧配置。全部走临时目录、本地回环 Hub 和替身 runner。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";

const OWNER_TOKEN = "a2_owner_tok";
const silent = { log() {}, info() {}, warn() {}, error() {}, debug() {} };

// 按用例动态导入：实现缺失时只让依赖它的用例失败，旧配置用例仍可独立给出结论。
const grantsApi = () => import("../src/core/device-grants.mjs");

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else if (entry.isFile()) out.push(p);
  }
  return out;
}

const snapshot = (dir) => new Map(walk(dir).map((p) => [p, fs.readFileSync(p, "utf8")]));

const sessionFiles = (dir) => {
  const sessions = path.join(dir, "sessions");
  return fs.existsSync(sessions) ? walk(sessions) : [];
};

async function setup(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ah-a2-")));
  const hubDir = path.join(root, "hub");
  const startHub = (listen) =>
    startHubRuntime({
      configDir: hubDir,
      listen,
      env: { AH_API_TOKEN: OWNER_TOKEN, AH_NOTIFY_ON: "off" },
      withDeviceDaemon: false,
      logger: silent,
    });
  const ctx = { root, daemons: [] };
  ctx.rt = await startHub("127.0.0.1:0");
  const listen = new URL(ctx.rt.url).host;
  ctx.owner = new GatewayClient(ctx.rt.url, { token: OWNER_TOKEN });

  ctx.stopHub = async () => {
    await ctx.rt.stop();
    ctx.rt = null;
  };
  ctx.startHub = async () => {
    ctx.rt = await startHub(listen);
  };

  ctx.addDevice = async (id, { paired = true } = {}) => {
    const dir = path.join(root, id);
    const workspaceRoot = path.join(root, `${id}-ws`);
    const project = path.join(workspaceRoot, "proj");
    const other = path.join(workspaceRoot, "other");
    for (const d of [dir, project, other]) fs.mkdirSync(d, { recursive: true });
    const { token } = await pairTestDevice(ctx.owner, { id, name: id });

    const write = (name, text) => fs.writeFileSync(path.join(dir, name), text, { mode: 0o600 });
    write(
      "config.json",
      JSON.stringify({
        mode: "device",
        deviceId: id,
        hubUrl: ctx.rt.url,
        ...(paired ? { paired: true, autoEnableWorkers: false } : {}),
      })
    );
    write("app.env", `AH_API_TOKEN=${token}\nAH_REMOTE_DEVICE_SETTINGS=0\n`);
    write(
      "workers.json",
      JSON.stringify([
        {
          key: "claude",
          name: "Claude",
          command: "mock-claude {prompt}",
          resume_command: "mock-claude --resume {session} {prompt}",
          approval_policy: "never",
          workspace_root: workspaceRoot,
        },
      ])
    );
    return { id, dir, token, workspaceRoot, project, other, calls: [] };
  };

  ctx.grant = async (dev) => {
    const { grantDeviceWorker } = await grantsApi();
    await grantDeviceWorker(dev.dir, { workerKey: "claude", workspaceName: "proj", path: dev.project, mode: "trusted" });
  };

  // 每次调用模拟一个新进程：凭据与授权只从磁盘读取。
  ctx.newDaemon = async (dev) => {
    const daemon = new DeviceDaemon({
      configDir: dev.dir,
      deviceId: dev.id,
      hubUrl: ctx.rt.url,
      env: {},
      runner: async (command, _stdin, _timeout, cwd) => {
        dev.calls.push({ command, cwd });
        return { code: 0, stdout: JSON.stringify({ result: "OK", session_id: `sess_${dev.id}` }), stderr: "" };
      },
      pollTimeoutSec: 1,
      heartbeatIntervalMs: 25,
      configWatchIntervalMs: 0,
      modelProbeIntervalMs: 0,
      manageLocalRetention: false,
      logger: silent,
    });
    ctx.daemons.push(daemon);
    // 撤权后的进程允许同步失败；正向用例由后续执行断言兜底。
    await daemon.syncNow().catch(() => {});
    return daemon;
  };

  ctx.dispatch = async (dev, extra = {}) => {
    const res = await ctx.owner.dispatchTask({
      to: `${dev.id}--claude`,
      title: "a2",
      input_text: "hello",
      workspace: "proj",
      ...extra,
    });
    return { ...res.tasks[0], context_id: res.context_id };
  };
  ctx.task = async (id) => (await ctx.owner.getTask(id)).task;

  ctx.drain = async (daemon) => {
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
  };
  // 拒绝路径既可能静默跳过，也可能报错；两者都可接受，只看替身调用次数。
  ctx.drainDenied = async (daemon) => {
    await ctx.drain(daemon).catch(() => {});
    await ctx.drain(daemon).catch(() => {});
  };
  // Hub 可能在派发时就拒绝未授权目标，这同样满足“不执行”。
  ctx.tryDispatch = async (dev, extra) => {
    try {
      return await ctx.dispatch(dev, extra);
    } catch (err) {
      assert.ok(err.status >= 400 && err.status < 500, `派发应以 4xx 拒绝，实际: ${err.message}`);
      return null;
    }
  };
  ctx.runOk = async (daemon, dev, extra) => {
    const before = dev.calls.length;
    const task = await ctx.dispatch(dev, extra);
    await ctx.drain(daemon);
    assert.equal((await ctx.task(task.id)).state, "completed");
    assert.equal(dev.calls.length, before + 1);
    assert.equal(fs.realpathSync(dev.calls.at(-1).cwd), dev.project);
    return task;
  };

  t.after(async () => {
    for (const daemon of ctx.daemons) await daemon.stop({ graceMs: 0 }).catch(() => {});
    if (ctx.rt) await ctx.rt.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return ctx;
}

test("新配对电脑：工具已写进 workers.json 但未授权时不执行", async (t) => {
  const ctx = await setup(t);
  const dev = await ctx.addDevice("box-a");
  const daemon = await ctx.newDaemon(dev);
  await ctx.tryDispatch(dev);
  await ctx.drainDenied(daemon);
  assert.equal(dev.calls.length, 0);
});

test("双设备同名工具：授权互不串用，撤权一台不影响另一台", async (t) => {
  const { getDeviceGrants, revokeDeviceLocal } = await grantsApi();
  const ctx = await setup(t);
  const a = await ctx.addDevice("box-a");
  const b = await ctx.addDevice("box-b");
  await ctx.grant(a);

  let daemonA = await ctx.newDaemon(a);
  const daemonB = await ctx.newDaemon(b);
  assert.deepEqual(Object.keys((await getDeviceGrants(b.dir)).grants), []);
  await ctx.runOk(daemonA, a);
  await ctx.tryDispatch(b);
  await ctx.drainDenied(daemonB);
  assert.equal(b.calls.length, 0);
  assert.equal(a.calls.length, 1);

  await ctx.grant(b);
  const daemonB2 = await ctx.newDaemon(b);
  await ctx.drain(daemonB2); // 清掉授权前遗留的任务（若有）
  const contextId = (await ctx.runOk(daemonB2, b)).context_id;
  const bSessions = sessionFiles(b.dir).length;
  const bAppEnv = fs.readFileSync(path.join(b.dir, "app.env"), "utf8");

  await daemonA.stop();
  await revokeDeviceLocal(a.dir);

  assert.equal((await getDeviceGrants(b.dir)).revoked, false);
  assert.ok((await getDeviceGrants(b.dir)).grants.claude);
  assert.equal(sessionFiles(b.dir).length, bSessions);
  assert.equal(fs.readFileSync(path.join(b.dir, "app.env"), "utf8"), bAppEnv);
  const before = b.calls.length;
  await ctx.runOk(daemonB2, b, { context_id: contextId });
  assert.equal(b.calls.length, before + 1);
  assert.match(b.calls.at(-1).command, /--resume\s+(?:'sess_box-b'|"sess_box-b"|sess_box-b)(?=\s|$)/);
});

test("重启保持：授权与暂停状态跨设备进程和 Hub 重启持久化", async (t) => {
  const { getDeviceGrants, disableDeviceLocal, enableDeviceLocal } = await grantsApi();
  const ctx = await setup(t);
  const dev = await ctx.addDevice("box-a");
  await ctx.grant(dev);
  let daemon = await ctx.newDaemon(dev);
  await ctx.runOk(daemon, dev);
  const queued = await ctx.dispatch(dev);
  await daemon.stop();

  await ctx.stopHub();
  await disableDeviceLocal(dev.dir); // Hub 离线时也必须能暂停
  await ctx.startHub();

  daemon = await ctx.newDaemon(dev);
  await ctx.drainDenied(daemon);
  let view = await getDeviceGrants(dev.dir);
  assert.equal(view.disabled, true);
  assert.equal(view.revoked, false);
  assert.ok(view.grants.claude, "暂停应保留授权");
  assert.equal(dev.calls.length, 1);
  assert.notEqual((await ctx.task(queued.id)).state, "completed");
  await daemon.stop();

  await enableDeviceLocal(dev.dir);
  view = await getDeviceGrants(dev.dir);
  assert.equal(view.disabled, false);
  assert.ok(view.grants.claude);

  daemon = await ctx.newDaemon(dev);
  await ctx.drain(daemon); // 暂停期间排队的任务是否续跑不作约定
  await ctx.runOk(daemon, dev);
});

test("运行中的设备进程：认领后暂停或撤权，拉起前必须重新检查", async (t) => {
  const { disableDeviceLocal, revokeDeviceLocal } = await grantsApi();
  for (const [label, stop] of [["pause", disableDeviceLocal], ["revoke", revokeDeviceLocal]]) {
    await t.test(label, async (t2) => {
      const ctx = await setup(t2);
      const dev = await ctx.addDevice("box-a");
      await ctx.grant(dev);
      const daemon = await ctx.newDaemon(dev);
      await ctx.runOk(daemon, dev);
      const task = await ctx.dispatch(dev);
      const claimed = (await daemon.client.claimTask(task.id)).task;

      await stop(dev.dir);
      await daemon.executeTask(claimed).catch(() => {});

      assert.equal(dev.calls.length, 1);
      assert.notEqual((await ctx.task(task.id)).state, "completed");
    });
  }
});

test("已授权但超出目录：未授权工作区、默认目录与失效路径都不能越界执行", async (t) => {
  const ctx = await setup(t);
  const dev = await ctx.addDevice("box-a");
  await ctx.grant(dev);
  const daemon = await ctx.newDaemon(dev);
  await ctx.runOk(daemon, dev);

  await t.test("同一根目录下的另一个工作区", async () => {
    await ctx.tryDispatch(dev, { workspace: "other" });
    await ctx.drainDenied(daemon);
    assert.equal(dev.calls.length, 1);
  });

  await t.test("任务未指定工作区时不得落到授权目录之外", async () => {
    await ctx.tryDispatch(dev, { workspace: "" });
    await ctx.drainDenied(daemon);
    for (const call of dev.calls.slice(1)) {
      assert.equal(call.cwd && fs.realpathSync(call.cwd), dev.project);
    }
  });

  await t.test("授权目录被换成指向别处的符号链接", async () => {
    const before = dev.calls.length;
    const task = await ctx.dispatch(dev);
    fs.rmSync(dev.project, { recursive: true });
    fs.symlinkSync(dev.other, dev.project);
    await ctx.drainDenied(daemon);
    assert.equal(dev.calls.length, before);
    assert.notEqual((await ctx.task(task.id)).state, "completed");
  });

  await t.test("授权目录被删除", async () => {
    const before = dev.calls.length;
    fs.rmSync(dev.project, { force: true, recursive: true });
    await ctx.tryDispatch(dev);
    await ctx.drainDenied(daemon);
    assert.equal(dev.calls.length, before);
  });
});

test("离线撤权：清除凭据、会话和授权，旧进程与新进程都不再执行", async (t) => {
  const { getDeviceGrants, revokeDeviceLocal } = await grantsApi();
  const ctx = await setup(t);
  const dev = await ctx.addDevice("box-a");
  await ctx.grant(dev);
  const daemon = await ctx.newDaemon(dev);
  await ctx.runOk(daemon, dev);
  assert.ok(sessionFiles(dev.dir).length > 0, "前置条件：撤权前应存在会话");
  const queued = await ctx.dispatch(dev);

  await ctx.stopHub();
  await revokeDeviceLocal(dev.dir);
  await revokeDeviceLocal(dev.dir); // 重复撤权应幂等

  const view = await getDeviceGrants(dev.dir);
  assert.equal(view.revoked, true);
  assert.deepEqual(Object.keys(view.grants), []);
  assert.deepEqual(sessionFiles(dev.dir), []);
  const leaked = walk(dev.dir).filter((p) => fs.readFileSync(p).includes(dev.token));
  assert.deepEqual(leaked.map((p) => path.relative(dev.dir, p)), [], "设备凭据仍残留在配置目录");

  await ctx.startHub();
  await ctx.drainDenied(daemon); // 内存里仍持有旧凭据的进程
  await daemon.stop();
  await ctx.drainDenied(await ctx.newDaemon(dev));
  assert.equal(dev.calls.length, 1);
  assert.notEqual((await ctx.task(queued.id)).state, "completed");
});

test("撤权不可直接恢复：启用、重新授权、写回旧凭据都不能恢复执行", async (t) => {
  const { getDeviceGrants, revokeDeviceLocal, enableDeviceLocal } = await grantsApi();
  const ctx = await setup(t);
  const dev = await ctx.addDevice("box-a");
  await ctx.grant(dev);
  await revokeDeviceLocal(dev.dir);

  // 拒绝方式可以是抛错或无效果，以最终状态为准。
  await Promise.resolve().then(() => enableDeviceLocal(dev.dir)).catch(() => {});
  assert.equal((await getDeviceGrants(dev.dir)).revoked, true);
  await ctx.grant(dev).catch(() => {});
  const view = await getDeviceGrants(dev.dir);
  assert.equal(view.revoked, true);
  assert.deepEqual(Object.keys(view.grants), []);

  fs.appendFileSync(path.join(dev.dir, "app.env"), `\nAH_API_TOKEN=${dev.token}\n`);
  const daemon = await ctx.newDaemon(dev);
  await ctx.tryDispatch(dev);
  await ctx.drainDenied(daemon);
  assert.equal(dev.calls.length, 0);
});

test("授权状态损坏：按拒绝处理，不能退回全权限", async (t) => {
  const ctx = await setup(t);
  const dev = await ctx.addDevice("box-a");
  const before = snapshot(dev.dir);
  await ctx.grant(dev);
  const daemon = await ctx.newDaemon(dev);
  await ctx.runOk(daemon, dev);
  await daemon.stop();

  // 不假设授权文件名：损坏授权操作新增或改写过的文件（会话记录除外）。
  const touched = [...snapshot(dev.dir)]
    .filter(([p, text]) => before.get(p) !== text && !p.includes(`${path.sep}sessions${path.sep}`))
    .map(([p]) => p)
    .filter((p) => p.endsWith(".json") || p.endsWith("app.env"));
  assert.ok(touched.length > 0, "授权应持久化到本机配置目录");
  const task = await ctx.dispatch(dev);
  for (const p of touched) fs.writeFileSync(p, "{ broken");

  await Promise.resolve()
    .then(async () => ctx.drainDenied(await ctx.newDaemon(dev)))
    .catch(() => {});
  assert.equal(dev.calls.length, 1);
  assert.notEqual((await ctx.task(task.id)).state, "completed");
});

test("旧配置兼容：未配对设备无需授权即可执行，配置逐字节不变", async (t) => {
  const ctx = await setup(t);
  const dev = await ctx.addDevice("legacy-box", { paired: false });
  const names = ["config.json", "workers.json", "app.env"];
  const read = () => names.map((n) => fs.readFileSync(path.join(dev.dir, n), "utf8"));
  const original = read();

  const daemon = await ctx.newDaemon(dev);
  await ctx.runOk(daemon, dev);
  assert.deepEqual(read(), original);
});

test("旧配置兼容：读取授权视图无副作用，默认未停用未撤权", async (t) => {
  const { getDeviceGrants } = await grantsApi();
  const ctx = await setup(t);
  const dev = await ctx.addDevice("legacy-box", { paired: false });
  const before = [...snapshot(dev.dir)];

  const view = await getDeviceGrants(dev.dir);
  assert.equal(Boolean(view.disabled), false);
  assert.equal(Boolean(view.revoked), false);
  assert.deepEqual(Object.keys(view.grants), []);
  assert.deepEqual([...snapshot(dev.dir)], before);
});
