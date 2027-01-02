// #75 A1 配对：黑盒功能回归。只依赖 HTTP 接口约定，全部走临时目录、本地回环 Hub 和合成数据。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";

const OWNER_TOKEN = "a1_owner_tok";
const TTL_MS = 10 * 60_000;
const silent = { log() {}, info() {}, warn() {}, error() {} };

const newSecret = () => {
  const secret = crypto.randomBytes(32).toString("hex");
  return { secret, hash: crypto.createHash("sha256").update(secret).digest("hex") };
};

async function setup(t) {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-a1-hub-"));
  const env = { AH_API_TOKEN: OWNER_TOKEN };
  const startHub = (listen) =>
    startHubRuntime({ configDir: hubDir, listen, env, withDeviceDaemon: false, logger: silent });
  const ctx = { hubDir };
  ctx.rt = await startHub("127.0.0.1:0");
  const listen = new URL(ctx.rt.url).host;

  ctx.restartHub = async (enabled = true) => {
    env.AH_DEVICE_PAIRING = enabled ? "1" : "0";
    await ctx.rt.stop();
    ctx.rt = null;
    ctx.rt = await startHub(listen);
  };

  ctx.post = async (route, body, token) => {
    const res = await fetch(`${ctx.rt.url}${route}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        connection: "close",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let data = {};
    try {
      data = JSON.parse(text);
    } catch {}
    return { status: res.status, data, text };
  };

  ctx.start = async (deviceId, { name = deviceId } = {}) => {
    const { secret, hash } = newSecret();
    const res = await ctx.post("/api/v1/pair/start", { device_id: deviceId, name, secret_hash: hash });
    return { ...res, secret, hash };
  };
  ctx.startOk = async (deviceId, opts) => {
    const p = await ctx.start(deviceId, opts);
    assert.ok(p.status === 200 || p.status === 201, `pair/start 应成功，实际 ${p.status} ${p.text}`);
    for (const field of ["pair_id", "user_code", "verification_url"]) {
      assert.ok(p.data[field], `pair/start 缺少 ${field}`);
    }
    return { ...p.data, secret: p.secret, hash: p.hash };
  };
  ctx.confirm = (p, token = OWNER_TOKEN) =>
    ctx.post("/api/v1/pair/confirm", { user_code: p.user_code }, token);
  ctx.reject = (p, token = OWNER_TOKEN) =>
    ctx.post("/api/v1/pair/reject", { user_code: p.user_code }, token);
  ctx.exchange = (p, secret = p.secret) =>
    ctx.post("/api/v1/pair/exchange", { pair_id: p.pair_id, secret });

  ctx.devices = () => ctx.rt.store.listDevices();
  ctx.addLegacyDevice = async (id, name = id) => {
    return ctx.rt.store.upsertDevice({ id, name }).token;
  };
  ctx.assertTokenWorks = async (deviceId, token) => {
    const client = new GatewayClient(ctx.rt.url, { token });
    const res = await client.syncDevice(deviceId, { workers: [] });
    assert.equal(res.ok, true);
  };

  t.after(async () => {
    if (ctx.rt) await ctx.rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
  });
  return ctx;
}

const assertExchanged = (res, deviceId) => {
  assert.equal(res.status, 200, res.text);
  assert.equal(res.data.device_id, deviceId);
  assert.ok(res.data.token, "兑换应返回设备凭据");
};

// 404 单独排除：接口不存在时不能让“应当失败”的断言假通过。
const assertRefused = (res, what) => {
  assert.ok(res.status >= 400 && res.status < 500, `${what} 应返回 4xx，实际 ${res.status} ${res.text}`);
  assert.notEqual(res.data.error, "route_not_found", `${what}：接口未实现`);
  assert.ok(!res.data.token, `${what} 不应返回凭据`);
};

test("正常配对：机主确认后才能兑换，凭据可用，默认零工具", async (t) => {
  const ctx = await setup(t);
  const p = await ctx.startOk("pair-box", { name: "配对电脑" });

  assert.ok(!p.verification_url.includes(p.secret), "验证链接不应带 secret");
  assert.ok(!p.verification_url.includes(p.hash), "验证链接不应带 secret_hash");
  const page = await fetch(p.verification_url, { headers: { connection: "close" } });
  assert.ok(page.status < 400, `验证链接应可打开，实际 ${page.status}`);
  await page.text();

  const early = await ctx.exchange(p);
  assert.ok(!early.data.token, "确认前不应发放凭据");
  assert.equal(ctx.devices().length, 0, "确认前不应注册设备");

  const confirmed = await ctx.confirm(p);
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.ok(!confirmed.data.token, "机主侧响应不应带长期凭据");

  const done = await ctx.exchange(p);
  assertExchanged(done, "pair-box");
  assert.ok(!JSON.stringify(ctx.devices()).includes(done.data.token), "设备列表不应带明文凭据");
  assert.equal(ctx.devices().length, 1);
  assert.equal(ctx.devices()[0].name, "配对电脑");
  assert.equal(ctx.rt.store.listAgents({ device_id: "pair-box" }).length, 0);
  await ctx.assertTokenWorks("pair-box", done.data.token);
});

test("错误的 secret 不消耗配对，正确的仍可兑换一次", async (t) => {
  const ctx = await setup(t);
  const p = await ctx.startOk("secret-box");
  assert.equal((await ctx.confirm(p)).status, 200);

  assertRefused(await ctx.exchange(p, newSecret().secret), "错误 secret");
  assertRefused(await ctx.exchange(p, p.hash), "拿 secret_hash 当 secret");
  assertExchanged(await ctx.exchange(p), "secret-box");
  assertRefused(await ctx.exchange(p), "重复兑换");
  assert.equal(ctx.devices().length, 1);
});

test("确认和拒绝仅限机主", async (t) => {
  const ctx = await setup(t);
  const legacyToken = await ctx.addLegacyDevice("old-box");
  const p = await ctx.startOk("owner-box");

  for (const token of [undefined, legacyToken]) {
    for (const res of [await ctx.confirm(p, token ?? ""), await ctx.reject(p, token ?? "")]) {
      assert.ok([401, 403].includes(res.status), `非机主应为 401/403，实际 ${res.status} ${res.text}`);
    }
  }
  assert.equal((await ctx.confirm(p)).status, 200, "非机主操作不应改变配对状态");
  assertExchanged(await ctx.exchange(p), "owner-box");
});

test("拒绝：不能再确认或兑换，不注册设备，重启后仍然有效", async (t) => {
  const ctx = await setup(t);
  const p = await ctx.startOk("rejected-box");
  const rejected = await ctx.reject(p);
  assert.equal(rejected.status, 200, rejected.text);

  assertRefused(await ctx.confirm(p), "拒绝后确认");
  assertRefused(await ctx.exchange(p), "拒绝后兑换");
  await ctx.restartHub();
  assertRefused(await ctx.confirm(p), "重启后确认已拒绝配对");
  assertRefused(await ctx.exchange(p), "重启后兑换已拒绝配对");
  assert.equal(ctx.devices().length, 0);

  // 拒绝不应占住设备代号
  const again = await ctx.startOk("rejected-box");
  assert.equal((await ctx.confirm(again)).status, 200);
  assertExchanged(await ctx.exchange(again), "rejected-box");
});

test("过期：十分钟后，未确认的不能确认，已确认未兑换的不能兑换", async (t) => {
  const ctx = await setup(t);
  const base = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: base });

  const pending = await ctx.startOk("pending-box");
  const confirmed = await ctx.startOk("confirmed-box");
  assert.equal((await ctx.confirm(confirmed)).status, 200);
  const alive = await ctx.startOk("alive-box");

  t.mock.timers.setTime(base + TTL_MS - 5_000);
  assert.equal((await ctx.confirm(alive)).status, 200, "到期前应仍可确认");
  assertExchanged(await ctx.exchange(alive), "alive-box");

  t.mock.timers.setTime(base + TTL_MS + 5_000);
  assertRefused(await ctx.confirm(pending), "过期后确认");
  assertRefused(await ctx.exchange(pending), "过期后兑换未确认配对");
  assertRefused(await ctx.exchange(confirmed), "过期后兑换已确认配对");
  assert.deepEqual(ctx.devices().map((d) => d.id), ["alive-box"]);

  const again = await ctx.startOk("pending-box");
  assert.equal((await ctx.confirm(again)).status, 200);
  assertExchanged(await ctx.exchange(again), "pending-box");
});

test("正常并发兑换：只成功一次，只注册一台，拿到的凭据有效", async (t) => {
  const ctx = await setup(t);
  const p = await ctx.startOk("race-box");
  assert.equal((await ctx.confirm(p)).status, 200);

  const results = await Promise.all(Array.from({ length: 10 }, () => ctx.exchange(p)));
  const winners = results.filter((r) => r.status === 200 && r.data.token);
  assert.equal(winners.length, 1, `应只有一次成功：${results.map((r) => r.status)}`);
  for (const r of results) if (r !== winners[0]) assertRefused(r, "并发落败请求");
  assert.equal(ctx.devices().length, 1);
  await ctx.assertTokenWorks("race-box", winners[0].data.token);
});

test("重启：待确认、已确认、已兑换三种状态都保持", async (t) => {
  const ctx = await setup(t);
  const pending = await ctx.startOk("r-pending");
  const confirmed = await ctx.startOk("r-confirmed");
  const used = await ctx.startOk("r-used");
  assert.equal((await ctx.confirm(confirmed)).status, 200);
  assert.equal((await ctx.confirm(used)).status, 200);
  const usedResult = await ctx.exchange(used);
  assertExchanged(usedResult, "r-used");

  await ctx.restartHub();

  assertRefused(await ctx.exchange(used), "重启后重复兑换");
  await ctx.assertTokenWorks("r-used", usedResult.data.token);
  assertExchanged(await ctx.exchange(confirmed), "r-confirmed");
  assert.equal((await ctx.confirm(pending)).status, 200);
  assertExchanged(await ctx.exchange(pending), "r-pending");
  assert.equal(ctx.devices().length, 3);
});

test("同名冲突：配对已有设备代号不覆盖、不吊销原设备", async (t) => {
  const ctx = await setup(t);
  const legacyToken = await ctx.addLegacyDevice("home", "家里电脑");

  // 对照组：接口可用时下面的 4xx 才能说明是同名冲突被拒。
  await ctx.startOk("control-box");

  const p = await ctx.start("home", { name: "冒名电脑" });
  if (p.status < 400) {
    const pair = { ...p.data, secret: p.secret };
    const confirmed = await ctx.confirm(pair);
    if (confirmed.status < 400) assertRefused(await ctx.exchange(pair), "兑换已占用代号");
    else assertRefused(confirmed, "确认已占用代号");
  } else {
    assertRefused(p, "占用代号发起配对");
  }

  assert.equal(ctx.devices().length, 1);
  assert.equal(ctx.devices()[0].name, "家里电脑");
  await ctx.assertTokenWorks("home", legacyToken);
});

test("同名冲突：确认后代号被旧方式占用，兑换不得覆盖", async (t) => {
  const ctx = await setup(t);
  const p = await ctx.startOk("office", { name: "配对方" });
  assert.equal((await ctx.confirm(p)).status, 200);
  const token = await ctx.addLegacyDevice("office", "旧方式");
  assertRefused(await ctx.exchange(p), "代号已被占用后兑换");
  await ctx.assertTokenWorks("office", token);
  assert.equal(ctx.devices()[0].name, "旧方式");
});

test("同名冲突：两个待处理配对用同一代号，最多一个拿到凭据", async (t) => {
  const ctx = await setup(t);
  const attempts = [await ctx.start("twin"), await ctx.start("twin")];
  const pairs = attempts.filter((p) => p.status < 400).map((p) => ({ ...p.data, secret: p.secret }));
  assert.ok(pairs.length >= 1, `至少一个应能发起：${attempts.map((p) => p.status)}`);

  for (const pair of pairs) await ctx.confirm(pair);
  const results = [];
  for (const pair of pairs) results.push(await ctx.exchange(pair));
  const winners = results.filter((r) => r.status === 200 && r.data.token);
  assert.equal(winners.length, 1, `应只有一个成功：${results.map((r) => r.status)}`);
  assert.equal(ctx.devices().length, 1);
  await ctx.assertTokenWorks("twin", winners[0].data.token);
});

test("旧设备不受影响：拒绝、过期、成功配对前后，原 token 照常接单执行", async (t) => {
  const ctx = await setup(t);
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-a1-dev-"));
  const workersText = JSON.stringify([
    { key: "claude", name: "Claude", command: "mock-claude {prompt}", approval_policy: "never" },
  ]);
  fs.writeFileSync(path.join(devDir, "workers.json"), workersText, { mode: 0o600 });
  const token = await ctx.addLegacyDevice("legacy");
  const calls = [];
  const daemon = new DeviceDaemon({
    configDir: devDir,
    deviceId: "legacy",
    hubUrl: ctx.rt.url,
    token,
    runner: async (command) => {
      calls.push(command);
      return { code: 0, stdout: JSON.stringify({ result: "OK" }), stderr: "" };
    },
    pollTimeoutSec: 1,
    configWatchIntervalMs: 0,
    modelProbeIntervalMs: 0,
    manageLocalRetention: false,
    logger: silent,
  });
  t.after(async () => {
    await daemon.stop({ graceMs: 0 });
    fs.rmSync(devDir, { recursive: true, force: true });
  });
  await daemon.syncNow();

  const owner = new GatewayClient(ctx.rt.url, { token: OWNER_TOKEN });
  const runOne = async () => {
    const task = (await owner.dispatchTask({ to: "legacy--claude", title: "a1", input_text: "hi" })).tasks[0];
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    assert.equal((await owner.getTask(task.id)).task.state, "completed");
  };
  await runOne();

  const rejected = await ctx.startOk("n-rejected");
  assert.equal((await ctx.reject(rejected)).status, 200);
  const ok = await ctx.startOk("n-ok");
  assert.equal((await ctx.confirm(ok)).status, 200);
  assertExchanged(await ctx.exchange(ok), "n-ok");
  const stale = await ctx.startOk("n-stale");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + TTL_MS + 5_000 });
  assertRefused(await ctx.confirm(stale), "过期后确认");
  t.mock.timers.reset();

  await runOne();
  assert.equal(calls.length, 2);
  assert.equal(fs.readFileSync(path.join(devDir, "workers.json"), "utf8"), workersText);
  assert.deepEqual(ctx.devices().map((d) => d.id).sort(), ["legacy", "n-ok"]);
});

test("关闭配对并重启后，重新启用也不会恢复旧短码或已确认授权", async (t) => {
  const ctx = await setup(t);
  const pending = await ctx.startOk("pending-restart");
  const approved = await ctx.startOk("approved-restart");
  assert.equal((await ctx.confirm(approved)).status, 200);
  await ctx.restartHub(false);
  assert.equal((await ctx.start("disabled-box")).status, 403);
  await ctx.restartHub(true);
  assertRefused(await ctx.confirm(pending), "旧短码");
  assertRefused(await ctx.exchange(approved), "旧授权");
  assert.equal(ctx.devices().length, 0);
  await ctx.startOk("enabled-box");
});

test("重绑须机主核对并显式确认，轮换凭据且拒绝核对后的并发变化", async (t) => {
  const ctx = await setup(t);
  const oldToken = await ctx.addLegacyDevice("rebind-pc");
  const p = await ctx.startOk("rebind-pc");
  const lookup = async () => {
    const res = await fetch(`${ctx.rt.url}/api/v1/pair/lookup?code=${p.user_code}`, {
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    assert.equal(res.status, 200);
    return res.json();
  };
  assert.equal((await lookup()).pair.existing_device, true);
  assert.equal((await ctx.confirm(p)).data.error, "replace_confirmation_required");
  const payload = { pair_id: p.pair_id, user_code: p.user_code, expected_device_id: "rebind-pc", replace_existing: true };
  ctx.rt.store.rotateDeviceToken("rebind-pc");
  assert.equal((await ctx.post("/api/v1/pair/confirm", payload, OWNER_TOKEN)).data.error, "device_changed");
  await lookup();
  assert.equal((await ctx.post("/api/v1/pair/confirm", payload, OWNER_TOKEN)).status, 200);
  const result = await ctx.exchange(p);
  assertExchanged(result, "rebind-pc");
  assert.notEqual(result.data.token, oldToken);
  assert.equal(ctx.rt.store.getMeta("device_paired:rebind-pc"), crypto.createHash("sha256").update(result.data.token).digest("hex"));
  assert.equal(ctx.rt.store.authenticateToken(oldToken), null);
  assert.equal(ctx.devices().filter((d) => d.id === "rebind-pc").length, 1);

  // 兑换成功后丢失响应，再次配对同一 ID 仍须重新核对并确认。
  const recovery = await ctx.startOk("rebind-pc");
  assert.equal((await ctx.confirm(recovery)).data.error, "replace_confirmation_required");
  const res = await fetch(`${ctx.rt.url}/api/v1/pair/lookup?code=${recovery.user_code}`, { headers: { authorization: `Bearer ${OWNER_TOKEN}` } });
  assert.equal((await res.json()).pair.existing_device, true);
  assert.equal((await ctx.post("/api/v1/pair/confirm", { pair_id: recovery.pair_id, replace_existing: true }, OWNER_TOKEN)).status, 200);
  assertExchanged(await ctx.exchange(recovery), "rebind-pc");
});
