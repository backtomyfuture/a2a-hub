// #75 A4 统一接入体验：独立异常回归。
// 约定：机主 GET /api/v1/auth/session 返回 capabilities.device_pairing（布尔）与 device_pairing_reason（字符串）。
// 界面只认结构与 `ah join … --pair` 命令契约，不认提示文案；会话一律来自真实登录响应。
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { GatewayClient } from "../src/client/gateway-client.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { api } from "../src/web/api.js";
import { renderAddModal, resetAddModalState } from "../src/web/components/add-modal.js";
import { setState } from "../src/web/state.js";

const OWNER_TOKEN = "a4_owner_tok";
const silent = { log() {}, info() {}, warn() {}, error() {} };
const PAIR_COMMAND = /\bah(?:\.mjs)?\s+join\b[^<\n]*--pair\b/;

async function setup(t, { pairing } = {}) {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-a4-hub-"));
  const env = { AH_API_TOKEN: OWNER_TOKEN };
  if (pairing !== undefined) env.AH_DEVICE_PAIRING = pairing;
  const startHub = (listen) =>
    startHubRuntime({ configDir: hubDir, listen, env, withDeviceDaemon: false, logger: silent });
  const ctx = { cookie: "", legacyServer: false, offline: false };
  ctx.rt = await startHub("127.0.0.1:0");
  const listen = new URL(ctx.rt.url).host;
  ctx.host = listen;

  ctx.restartHub = async (nextPairing) => {
    env.AH_DEVICE_PAIRING = nextPairing;
    await ctx.rt.stop();
    ctx.rt = null;
    ctx.rt = await startHub(listen);
  };

  // 控制台代码用相对路径与浏览器 Cookie，这里补齐浏览器那一层
  const realFetch = globalThis.fetch;
  const saved = { window: globalThis.window, location: globalThis.location, document: globalThis.document };
  globalThis.location = new URL(ctx.rt.url);
  globalThis.window = { location: globalThis.location };
  globalThis.document = { getElementById: () => null, querySelector: () => null, activeElement: null };
  globalThis.fetch = async (input, opts = {}) => {
    if (typeof input !== "string" || !input.startsWith("/")) return realFetch(input, opts);
    if (ctx.offline) throw new TypeError("fetch failed");
    const headers = new Headers(opts.headers || {});
    if (ctx.cookie) headers.set("cookie", ctx.cookie);
    headers.set("connection", "close");
    headers.set("origin", ctx.rt.url);
    const res = await realFetch(`${ctx.rt.url}${input}`, { ...opts, headers });
    for (const line of res.headers.getSetCookie()) ctx.cookie = line.split(";")[0];
    if (ctx.legacyServer && input === "/api/v1/auth/session") {
      const { capabilities: _drop, ...body } = await res.json();
      return new Response(JSON.stringify(body), { status: res.status });
    }
    return res;
  };

  t.after(async () => {
    globalThis.fetch = realFetch;
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
    setState({ showAddModal: null, session: { authenticated: false }, state: null });
    if (ctx.rt) await ctx.rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
  });

  ctx.login = async () => {
    await api.login(OWNER_TOKEN);
    assert.ok(ctx.cookie, "登录应下发会话 Cookie");
    return ctx.refreshSession();
  };
  ctx.refreshSession = async () => {
    const session = await api.session();
    setState({ session });
    return session;
  };

  ctx.pairStart = (deviceId, secret = crypto.randomBytes(32).toString("hex")) =>
    realFetch(`${ctx.rt.url}/api/v1/pair/start`, {
      method: "POST",
      headers: { "content-type": "application/json", connection: "close" },
      body: JSON.stringify({
        device_id: deviceId,
        name: deviceId,
        secret_hash: crypto.createHash("sha256").update(secret).digest("hex"),
      }),
    }).then(async (res) => ({ status: res.status, data: await res.json(), secret }));

  ctx.pairDevice = async (deviceId) => {
    const start = await ctx.pairStart(deviceId);
    assert.ok(start.status < 300, `pair/start ${start.status}`);
    const post = async (route, body, auth) => {
      const res = await realFetch(`${ctx.rt.url}${route}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          connection: "close",
          ...(auth ? { authorization: `Bearer ${OWNER_TOKEN}` } : {}),
        },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 200, `${route} ${res.status}`);
      return res.json();
    };
    await post("/api/v1/pair/confirm", { user_code: start.data.user_code }, true);
    const done = await post("/api/v1/pair/exchange", { pair_id: start.data.pair_id, secret: start.secret });
    return done.token;
  };

  ctx.sync = async (deviceId, token, workers) => {
    const res = await new GatewayClient(ctx.rt.url, { token }).syncDevice(deviceId, workers);
    assert.equal(res.ok, true);
  };

  return ctx;
}

// 打开「连接电脑」页签，返回渲染结果与旧式 token 表单的提交入口
function openDeviceModal(refresh = async () => {}) {
  resetAddModalState("device");
  setState({ showAddModal: "device", templates: [] });
  const view = { submit: null };
  view.root = {
    innerHTML: "",
    querySelector: (sel) =>
      sel === "#form-create-device"
        ? { addEventListener: (type, fn) => { if (type === "submit") view.submit = fn; } }
        : null,
    querySelectorAll: () => [],
  };
  renderAddModal(view.root, refresh);
  return view;
}

const assertPairingGuide = (html, host) => {
  const command = html.match(PAIR_COMMAND)?.[0];
  assert.ok(command, "开启配对时电脑页签应给出 `ah join … --pair` 命令");
  assert.ok(command.includes(host), `配对命令应指向当前中台：${command}`);
  assert.match(html, /--device\b/, "CLI 要求 --pair 同时带 --device");
};

const assertLegacyOnly = (view) => {
  assert.doesNotMatch(view.root.innerHTML, PAIR_COMMAND, "不可配对时不应给出配对命令");
  assert.match(view.root.innerHTML, /id="form-create-device"/, "旧的 token 接入入口应保留");
  assert.equal(typeof view.submit, "function");
};

for (const [label, pairing, enabled] of [
  ["未设置", undefined, true],
  ["1", "1", true],
  ["0", "0", false],
  ["false", "false", false],
]) {
  test(`AH_DEVICE_PAIRING=${label}：会话能力、配对接口与弹窗三者一致`, async (t) => {
    const ctx = await setup(t, { pairing });
    const session = await ctx.login();

    assert.equal(session.capabilities?.device_pairing, enabled);
    assert.equal(typeof session.capabilities?.device_pairing_reason, "string");
    if (!enabled) assert.ok(session.capabilities.device_pairing_reason.trim(), "不可用时应说明原因");

    const start = await ctx.pairStart("probe-box");
    assert.equal(start.status < 300, enabled, `pair/start 实际 ${start.status}`);

    const view = openDeviceModal();
    if (enabled) {
      assertPairingGuide(view.root.innerHTML, ctx.host);
    } else {
      assertLegacyOnly(view);
      // 未开放时保留说明：不锁定措辞，只要求比「旧服务端没有该能力」多出内容
      ctx.legacyServer = true;
      await ctx.refreshSession();
      assert.notEqual(view.root.innerHTML, openDeviceModal().root.innerHTML, "关闭配对时应保留不可用说明");
    }
    assert.ok(!view.root.innerHTML.includes(OWNER_TOKEN), "弹窗不得带出机主密钥");
  });
}

test("旧服务端缺 capabilities：仍能用 token 接入电脑，凭据可同步", async (t) => {
  const ctx = await setup(t);
  ctx.legacyServer = true;
  const session = await ctx.login();
  assert.equal(session.capabilities, undefined);

  const view = openDeviceModal();
  assertLegacyOnly(view);

  const origFormData = globalThis.FormData;
  globalThis.FormData = class {
    get(key) {
      return { name: "Legacy Box", id: "legacy-box", summary: "" }[key] ?? "";
    }
  };
  try {
    await view.submit({ preventDefault() {}, target: {} });
  } finally {
    globalThis.FormData = origFormData;
  }

  const token = view.root.innerHTML.match(/ah_[A-Za-z0-9_-]{16,}/)?.[0];
  assert.ok(token, "结果页应给出一次性展示的设备 token");
  assert.doesNotMatch(view.root.innerHTML, PAIR_COMMAND);
  await ctx.sync("legacy-box", token, []);
});

test("两台电脑：空授权、同名 CLI、关闭配对后旧凭据与设备管理不受影响", async (t) => {
  const ctx = await setup(t, { pairing: "1" });
  await ctx.login();

  const home = await ctx.pairDevice("home-box");
  let snapshot = await api.state();
  assert.equal(snapshot.agents.filter((a) => a.device_id === "home-box").length, 0, "新配对默认零工具");

  setState({ state: snapshot });
  assertPairingGuide(openDeviceModal().root.innerHTML, ctx.host); // 第二台电脑仍有入口

  const office = await ctx.pairDevice("office-box");
  const worker = { key: "codex", name: "Codex" };
  await ctx.sync("home-box", home, [worker]);
  await ctx.sync("office-box", office, [worker]);
  snapshot = await api.state();
  const sameName = snapshot.agents.filter((a) => ["home-box", "office-box"].includes(a.device_id));
  assert.equal(sameName.length, 2);
  assert.equal(new Set(sameName.map((a) => a.id)).size, 2, "同名 CLI 必须按设备区分");

  await ctx.restartHub("0");
  const session = await ctx.refreshSession(); // 原 Cookie 在重启后继续有效
  assert.equal(session.authenticated, true);
  assert.equal(session.capabilities?.device_pairing, false);
  snapshot = await api.state();
  setState({ state: snapshot });
  assertLegacyOnly(openDeviceModal());
  assert.deepEqual(
    snapshot.devices.map((d) => d.id).filter((id) => /-box$/.test(id)).sort(),
    ["home-box", "office-box"]
  );
  await ctx.sync("home-box", home, [worker]);
  await ctx.sync("office-box", office, [worker]);
});

test("断线恢复：请求失败不改变会话，重连后按服务端新开关渲染", async (t) => {
  const ctx = await setup(t, { pairing: "0" });
  await ctx.login();
  assertLegacyOnly(openDeviceModal());

  ctx.offline = true;
  await assert.rejects(ctx.refreshSession());
  assertLegacyOnly(openDeviceModal());

  await ctx.restartHub("1");
  ctx.offline = false;
  const session = await ctx.refreshSession();
  assert.equal(session.capabilities?.device_pairing, true);
  assertPairingGuide(openDeviceModal().root.innerHTML, ctx.host);
});
