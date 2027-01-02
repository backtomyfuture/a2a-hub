// #75 A4 统一接入体验：正向全链路、双语、零工具授权、多机同名工具与真实重连测试。
// 全程使用真实 Hub、真实登录会话 Cookie 与真实 DeviceDaemon，不手填假 session；
// 不修改 tests/core-first-a4-edge.test.mjs。

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { resolvePairConfigDir } from "../src/cli/pair.mjs";
import { saveConfigJson, saveWorkersJson, writeLockedAppEnvVars } from "../src/core/config.mjs";
import { sanitizeDeviceCapabilities } from "../src/core/device-settings.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { DEFAULT_AGENT_TEMPLATES } from "../src/templates/index.mjs";
import { api } from "../src/web/api.js";
import { renderAddModal, resetAddModalState } from "../src/web/components/add-modal.js";
import { clearDeviceDrawerCache, renderDeviceDrawer } from "../src/web/components/device-drawer.js";
import {
  buildDevicePairCommands,
  buildDeviceUiCommand,
  resolvePairedDeviceConfigDir,
} from "../src/web/device-pair.js";
import { buildHomeViewModel } from "../src/web/home-view-model.js";
import { setLocale } from "../src/web/i18n.js";
import { refreshLiveState } from "../src/web/live-sync.js";
import { getDevicePairingCapability, setState, store } from "../src/web/state.js";
import { renderAgentsView } from "../src/web/views/agents.js";
import { clearHomeTransientState, renderHomeView } from "../src/web/views/home.js";

const OWNER_TOKEN = "ah_owner_a4_positive_tok";
const SILENT_LOGGER = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
const HAN_RE = /[\u4e00-\u9fff]/;

function assertNoHan(html, label) {
  const clean = String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "");
  const m = HAN_RE.exec(clean);
  assert.equal(m, null, `${label} 英文界面不应出现中文字符（命中: ${m?.[0] || ""}，片段: ${clean.slice(Math.max(0, (m?.index || 0) - 24), (m?.index || 0) + 40)}）`);
}

function makeFakeElement(initial = {}) {
  const listeners = new Map();
  const attrs = new Map(Object.entries(initial.attrs || {}));
  const classes = new Set(initial.classes || []);
  let html = initial.innerHTML || "";
  let text = initial.textContent || "";
  return {
    value: initial.value ?? "",
    disabled: Boolean(initial.disabled),
    get innerHTML() { return html; },
    set innerHTML(v) { html = String(v ?? ""); },
    get textContent() { return text; },
    set textContent(v) { text = String(v ?? ""); },
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
      toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c))),
    },
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    setAttribute: (k, v) => attrs.set(k, String(v)),
    removeAttribute: (k) => attrs.delete(k),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    async dispatch(type, ev = {}) {
      const fns = listeners.get(type) || [];
      for (const fn of fns) {
        await fn({
          preventDefault() {},
          stopPropagation() {},
          target: this,
          currentTarget: this,
          ...ev,
        });
      }
    },
    closest() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
}

function createInteractiveModalRoot() {
  const els = new Map();
  let html = "";
  const ensureEl = (sel, init = {}) => {
    if (!els.has(sel)) els.set(sel, makeFakeElement(init));
    return els.get(sel);
  };
  const root = {
    get innerHTML() { return html; },
    set innerHTML(v) {
      html = String(v ?? "");
      els.clear();
    },
    el(sel) { return els.get(sel) || null; },
    querySelector(sel) {
      if (sel === "#form-create-device" && html.includes('id="form-create-device"')) {
        return ensureEl(sel);
      }
      if (sel === "#pair-device-id" && html.includes('id="pair-device-id"')) {
        return ensureEl(sel);
      }
      if (sel === "#pair-device-name" && html.includes('id="pair-device-name"')) {
        return ensureEl(sel);
      }
      if (sel === "#pair-device-cmd-box" && html.includes('id="pair-device-cmd-box"')) {
        return ensureEl(sel);
      }
      if (sel === "#pair-device-ui-cmd" && html.includes('id="pair-device-ui-cmd"')) {
        return ensureEl(sel);
      }
      if (sel === "#pair-version-check-cmd" && html.includes('id="pair-version-check-cmd"')) {
        return ensureEl(sel);
      }
      if (sel === "#btn-copy-pair-cmd" && html.includes('id="btn-copy-pair-cmd"')) {
        return ensureEl(sel);
      }
      if (sel === '[data-pair-code-input="add-device-pair"]' && html.includes('data-pair-code-input="add-device-pair"')) {
        return ensureEl(sel);
      }
      if (sel === '[data-pair-lookup-btn="add-device-pair"]' && html.includes('data-pair-lookup-btn="add-device-pair"')) {
        return ensureEl(sel);
      }
      if (sel === '[data-pair-preview="add-device-pair"]' && html.includes('data-pair-preview="add-device-pair"')) {
        const isNew = !els.has(sel);
        const previewEl = ensureEl(sel, { classes: ["hidden"] });
        if (isNew) {
          const previewChildren = new Map();
          const origDesc = Object.getOwnPropertyDescriptor(previewEl, "innerHTML");
          Object.defineProperty(previewEl, "innerHTML", {
            get() { return origDesc.get.call(this); },
            set(v) {
              previewChildren.clear();
              origDesc.set.call(this, v);
            },
          });
          previewEl.querySelector = (childSel) => {
            if (childSel === '[data-pair-approve="add-device-pair"]' && previewEl.innerHTML.includes('data-pair-approve="add-device-pair"')) {
              if (!previewChildren.has(childSel)) previewChildren.set(childSel, makeFakeElement());
              return previewChildren.get(childSel);
            }
            if (childSel === '[data-pair-reject="add-device-pair"]' && previewEl.innerHTML.includes('data-pair-reject="add-device-pair"')) {
              if (!previewChildren.has(childSel)) previewChildren.set(childSel, makeFakeElement());
              return previewChildren.get(childSel);
            }
            if (childSel === '[data-pair-copy-ui-cmd="add-device-pair"]' && previewEl.innerHTML.includes('data-pair-copy-ui-cmd="add-device-pair"')) {
              if (!previewChildren.has(childSel)) previewChildren.set(childSel, makeFakeElement());
              return previewChildren.get(childSel);
            }
            return null;
          };
          previewEl.child = (childSel) => previewChildren.get(childSel) || null;
        }
        return previewEl;
      }
      if (sel === '[data-inline-pair-box="add-device-pair"]' && html.includes('data-inline-pair-box="add-device-pair"')) {
        const m = /data-pair-hub-url="([^"]*)"/.exec(html);
        return ensureEl(sel, { attrs: { "data-pair-hub-url": m ? m[1] : "" } });
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel === "[data-pair-plat]") {
        const matches = [...html.matchAll(/data-pair-plat="([^"]+)"/g)].map((m) => m[1]);
        return matches.map((plat) => ensureEl(`[data-pair-plat="${plat}"]`, { attrs: { "data-pair-plat": plat } }));
      }
      if (sel === "[data-add-tab]") {
        const matches = [...html.matchAll(/data-add-tab="([^"]+)"/g)].map((m) => m[1]);
        return matches.map((tab) => ensureEl(`[data-add-tab="${tab}"]`, { attrs: { "data-add-tab": tab } }));
      }
      return [];
    },
  };
  return root;
}

async function setupBrowserHub(t, { pairing = undefined } = {}) {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-a4-pos-"));
  const env = { AH_API_TOKEN: OWNER_TOKEN, AH_NOTIFY_ON: "off" };
  if (pairing !== undefined) env.AH_DEVICE_PAIRING = pairing;

  const startHub = (listen) =>
    startHubRuntime({
      configDir: hubDir,
      listen,
      env,
      withDeviceDaemon: false,
      logger: SILENT_LOGGER,
    });

  const ctx = {
    hubDir,
    cookie: "",
    offline: false,
    failSessionOnce: false,
    legacyServer: false,
    requests: [],
    copied: [],
  };
  ctx.rt = await startHub("127.0.0.1:0");
  const listen = new URL(ctx.rt.url).host;
  ctx.host = listen;

  ctx.restartHub = async (nextPairing) => {
    if (nextPairing === undefined) delete env.AH_DEVICE_PAIRING;
    else env.AH_DEVICE_PAIRING = nextPairing;
    await ctx.rt.stop();
    ctx.rt = null;
    ctx.rt = await startHub(listen);
  };

  const realFetch = globalThis.fetch;
  const saved = {
    window: globalThis.window,
    location: globalThis.location,
    document: globalThis.document,
    navigator: globalThis.navigator,
  };
  globalThis.location = new URL(ctx.rt.url);
  globalThis.window = { location: globalThis.location };
  globalThis.document = {
    documentElement: { lang: "zh-CN", dataset: {} },
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    activeElement: null,
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      clipboard: {
        writeText: async (txt) => {
          ctx.copied.push(String(txt));
        },
      },
    },
  });

  globalThis.fetch = async (input, opts = {}) => {
    if (typeof input !== "string" || !input.startsWith("/")) return realFetch(input, opts);
    ctx.requests.push({ path: input, method: opts.method || "GET" });
    if (ctx.offline) throw new TypeError("fetch failed");
    if (ctx.failSessionOnce && input === "/api/v1/auth/session") {
      ctx.failSessionOnce = false;
      throw new TypeError("transient session fetch failure");
    }
    const headers = new Headers(opts.headers || {});
    if (ctx.cookie) headers.set("cookie", ctx.cookie);
    headers.set("connection", "close");
    headers.set("origin", ctx.rt.url);
    const res = await realFetch(`${ctx.rt.url}${input}`, { ...opts, headers });
    for (const line of res.headers.getSetCookie()) ctx.cookie = line.split(";")[0];
    if (ctx.legacyServer && input === "/api/v1/auth/session") {
      const { capabilities: _drop, ...body } = await res.json();
      return new Response(JSON.stringify(body), {
        status: res.status,
        headers: { "content-type": "application/json" },
      });
    }
    return res;
  };

  t.after(async () => {
    setLocale("zh-CN", { persist: false, notify: false });
    clearHomeTransientState();
    clearDeviceDrawerCache();
    globalThis.fetch = realFetch;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) {
        if (k === "navigator") {
          Object.defineProperty(globalThis, "navigator", { configurable: true, value: undefined });
        } else {
          delete globalThis[k];
        }
      } else if (k === "navigator") {
        Object.defineProperty(globalThis, "navigator", { configurable: true, value: v });
      } else {
        globalThis[k] = v;
      }
    }
    setState({
      showAddModal: null,
      selectedDeviceId: null,
      session: { authenticated: false, auth_required: false },
      state: null,
      templates: [],
      pollConnected: true,
    });
    if (ctx.rt) await ctx.rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
  });

  ctx.login = async () => {
    await api.login(OWNER_TOKEN);
    const [session, state, tplRes] = await Promise.all([
      api.session(),
      api.state(),
      api.templates(),
    ]);
    setState({
      session,
      state,
      templates: tplRes.templates || [],
      pollConnected: true,
      hasSyncedOnce: true,
    });
    return { session, state, templates: tplRes.templates || [] };
  };

  ctx.pairStart = async (deviceId, name = deviceId, platform = process.platform) => {
    const secret = crypto.randomBytes(32).toString("hex");
    const secretHash = crypto.createHash("sha256").update(secret).digest("hex");
    const resp = await realFetch(`${ctx.rt.url}/api/v1/pair/start`, {
      method: "POST",
      headers: { "content-type": "application/json", connection: "close" },
      body: JSON.stringify({
        device_id: deviceId,
        name,
        platform,
        os_info: platform === "win32" ? "Windows_NT 10.0 (x64)" : "Darwin 24.0 (arm64)",
        secret_hash: secretHash,
      }),
    });
    return { status: resp.status, data: await resp.json(), secret };
  };

  ctx.pairExchange = async (pairId, secret) => {
    const resp = await realFetch(`${ctx.rt.url}/api/v1/pair/exchange`, {
      method: "POST",
      headers: { "content-type": "application/json", connection: "close" },
      body: JSON.stringify({ pair_id: pairId, secret }),
    });
    return { status: resp.status, data: await resp.json() };
  };

  return ctx;
}

test("A4 正向 1：GET /api/v1/auth/session 权限边界、真实 PairService 开关与中英双语原因", async (t) => {
  const ctx = await setupBrowserHub(t, { pairing: "1" });

  // 未登录不返回 capabilities
  const anonRes = await fetch("/api/v1/auth/session");
  const anon = await anonRes.json();
  assert.equal(anon.authenticated, false);
  assert.equal(anon.capabilities, undefined);
  assert.equal(anon.hosted, undefined, "不得引入 hosted 部署字段");

  // 非机主（独立 Agent token）也不返回机主 capabilities
  const ag = ctx.rt.store.createAgent({ id: "non-owner-bot", name: "Bot", role: "worker" });
  const agSessRes = await fetch(`${ctx.rt.url}/api/v1/auth/session`, {
    headers: { Authorization: `Bearer ${ag.token}`, connection: "close" },
  });
  const agSess = await agSessRes.json();
  assert.equal(agSess.authenticated, false);
  assert.equal(agSess.capabilities, undefined);

  // 机主登录：开启态
  const { session } = await ctx.login();
  assert.equal(session.authenticated, true);
  assert.equal(session.capabilities?.device_pairing, true);
  assert.equal(session.capabilities?.device_pairing_reason, "");
  assert.equal(session.hosted, undefined);
  assert.deepEqual(getDevicePairingCapability(session), {
    status: "enabled",
    enabled: true,
    reason: "",
  });

  // 关闭态：中英文原因均为非空字符串且无中文泄漏
  await ctx.restartHub("0");
  setLocale("zh-CN", { persist: false, notify: false });
  const zhDisabled = await api.session();
  assert.equal(zhDisabled.capabilities?.device_pairing, false);
  assert.ok(zhDisabled.capabilities?.device_pairing_reason.trim().length > 0);

  setLocale("en", { persist: false, notify: false });
  const enDisabled = await api.session();
  assert.equal(enDisabled.capabilities?.device_pairing, false);
  assert.ok(enDisabled.capabilities?.device_pairing_reason.trim().length > 0);
  assertNoHan(enDisabled.capabilities.device_pairing_reason, "session EN device_pairing_reason");
});

test("A4 正向 2：真实登录驱动弹窗（短码配对、版本检查、内联核对/确认/拒绝、旧 token 兜底、保留 Pickle 全模板、中英双语）", async (t) => {
  const ctx = await setupBrowserHub(t, { pairing: "1" });
  const { templates } = await ctx.login();

  // 1. 保留 Pickle 和全部 17 套内置模板
  assert.equal(templates.length, DEFAULT_AGENT_TEMPLATES.length);
  assert.ok(templates.some((tpl) => tpl.id === "pickle"), "必须保留 Pickle 模板");
  assert.ok(templates.some((tpl) => tpl.id === "muse"), "必须保留 Muse 模板");

  const root = createInteractiveModalRoot();
  resetAddModalState("agent");
  setState({ showAddModal: "agent" });
  renderAddModal(root, async () => {});
  assert.ok(root.innerHTML.includes('value="pickle"'), "Agent 表单应展示 Pickle 模板");
  assert.ok(root.innerHTML.includes('value="generic-http"'), "Agent 表单应保留所有原模板");

  // 2. 切到电脑页签：短码配对 + 版本检查 + 正确 ah ui --config 目录 + 旧 token 折叠入口
  resetAddModalState("device");
  setState({ showAddModal: "device" });
  let refreshCount = 0;
  renderAddModal(root, async () => { refreshCount += 1; });

  assert.ok(root.innerHTML.includes('data-device-pair-panel="1"'));
  assert.ok(root.innerHTML.includes('data-pair-version-check="1"'));
  assert.ok(root.innerHTML.includes("ah --version") && root.innerHTML.includes("--pair"));
  assert.ok(!root.innerHTML.includes('data-legacy-device-fallback="1"'));
  assert.ok(!root.innerHTML.includes('id="form-create-device"'));
  assert.ok(root.innerHTML.includes("ah ui --config ~/.a2a-hub-paired/"));
  assert.ok(!root.innerHTML.includes(OWNER_TOKEN), "弹窗严禁泄露机主口令");
  assert.equal(
    /raw\.githubusercontent\.com\/backtomyfuture\/a2a-hub\/main\/install\.(sh|ps1)|npm\s+install/i.test(root.innerHTML),
    false,
    "配对安装提示不得指向未发布的 main 或 npm 版本"
  );

  // 动态修改设备 ID 与显示名称：命令与 ah ui --config 同步更新
  const idInput = root.el("#pair-device-id");
  const nameInput = root.el("#pair-device-name");
  idInput.value = "office-mac";
  await idInput.dispatch("input");
  nameInput.value = "Office Mac";
  await nameInput.dispatch("input");
  const updatedCmd = root.el("#pair-device-cmd-box").textContent;
  assert.ok(updatedCmd.includes(`ah join "${ctx.rt.url}" --pair --device office-mac --name "Office Mac"`));
  const expectedDir = resolvePairedDeviceConfigDir({ hubUrl: ctx.rt.url, deviceId: "office-mac", platform: "unix" });
  assert.equal(root.el("#pair-device-ui-cmd").textContent, `ah ui --config ${expectedDir}`);

  // 3. 真实内联短码核对 + 确认 + 单次兑换全链路
  const started = await ctx.pairStart("office-mac", "Office Mac", "darwin");
  assert.equal(started.status, 201);
  const codeInput = root.el('[data-pair-code-input="add-device-pair"]');
  const lookupBtn = root.el('[data-pair-lookup-btn="add-device-pair"]');
  codeInput.value = started.data.user_code;
  await lookupBtn.dispatch("click");

  const previewEl = root.el('[data-pair-preview="add-device-pair"]');
  assert.equal(previewEl.classList.contains("hidden"), false);
  assert.ok(previewEl.innerHTML.includes("office-mac"));
  assert.ok(previewEl.innerHTML.includes(`ah ui --config ${expectedDir}`));

  const approveBtn = previewEl.child('[data-pair-approve="add-device-pair"]');
  assert.ok(approveBtn, "预览卡片应渲染确认按钮");
  await approveBtn.dispatch("click");
  assert.ok(previewEl.innerHTML.includes('data-pair-confirmed-banner="office-mac"'));
  assert.ok(previewEl.innerHTML.includes(`ah ui --config ${expectedDir}`));
  assert.equal(refreshCount, 1);

  const exchanged = await ctx.pairExchange(started.data.pair_id, started.secret);
  assert.equal(exchanged.status, 200);
  assert.equal(exchanged.data.device_id, "office-mac");
  assert.ok(String(exchanged.data.token || "").startsWith("ah_dev_"));

  // 4. 真实内联短码拒绝链路
  const rejectedStart = await ctx.pairStart("temp-laptop", "Temp Laptop", "darwin");
  assert.equal(rejectedStart.status, 201);
  codeInput.value = rejectedStart.data.user_code;
  await lookupBtn.dispatch("click");
  const rejectBtn = previewEl.child('[data-pair-reject="add-device-pair"]');
  assert.ok(rejectBtn);
  await rejectBtn.dispatch("click");
  assert.ok(previewEl.innerHTML.includes('data-pair-rejected-banner="1"'));
  const rejectedExchange = await ctx.pairExchange(rejectedStart.data.pair_id, rejectedStart.secret);
  assert.equal(rejectedExchange.status, 410);

  // 6. 切换英文：检查所有三个平台选项卡（unix / windows / assistant）与关闭态均零中文
  setLocale("en", { persist: false, notify: false });
  const enRoot = createInteractiveModalRoot();
  for (const plat of ["unix", "windows", "assistant"]) {
    resetAddModalState("device");
    renderAddModal(enRoot, async () => {});
    const platBtn = enRoot.querySelectorAll("[data-pair-plat]").find((b) => b.getAttribute("data-pair-plat") === plat);
    if (platBtn && plat !== "unix") await platBtn.dispatch("click");
    assertNoHan(enRoot.innerHTML, `add-modal device (${plat}) EN`);
    if (plat === "windows") {
      assert.ok(enRoot.innerHTML.includes("Select-String"));
      assert.ok(enRoot.innerHTML.includes("$env:USERPROFILE\\.a2a-hub-paired\\"));
    }
  }
  const pairCmdsEn = buildDevicePairCommands({ hubUrl: ctx.rt.url, deviceId: "win-box", deviceName: "Win Box" });
  assertNoHan(pairCmdsEn.assistant, "buildDevicePairCommands.assistant EN");
  assert.equal(/raw\.githubusercontent\.com|npm\s+install/i.test(pairCmdsEn.assistant), false);

  // 关闭态英文弹窗无中文且展示服务端不可用原因
  await ctx.restartHub("0");
  const disabledSessEn = await api.session();
  setState({ session: disabledSessEn });
  resetAddModalState("device");
  renderAddModal(enRoot, async () => {});
  assert.ok(enRoot.innerHTML.includes('data-pairing-disabled-notice="1"'));
  assertNoHan(enRoot.innerHTML, "add-modal device disabled EN");
});

test("A4 正向 3：真实配对 DeviceDaemon 能力上报、安全路径清洗与多机同名工具 / 零工具 / ah ui 指引", async (t) => {
  const ctx = await setupBrowserHub(t, { pairing: "1" });
  await ctx.login();

  // 安全边界校验：sanitizeDeviceCapabilities 仅允许受控白名单路径，拦截任意宿主机绝对路径
  const sanitized = sanitizeDeviceCapabilities({
    grant_controlled: true,
    remote_settings_source: "grant_locked",
    paired_config_dir: "~/.a2a-hub-paired/127.0.0.1-8787--device-home-box",
  });
  assert.equal(sanitized.grant_controlled, true);
  assert.equal(sanitized.remote_settings_source, "grant_locked");
  assert.equal(sanitized.paired_config_dir, "~/.a2a-hub-paired/127.0.0.1-8787--device-home-box");

  const rejectedPath = sanitizeDeviceCapabilities({
    grant_controlled: true,
    paired_config_dir: "/Users/alice/.a2a-hub-paired/../../etc/passwd",
  });
  assert.equal(rejectedPath.paired_config_dir, undefined, "不得透传任意绝对路径或穿越路径");

  // 真实配对第一台电脑并由真实 DeviceDaemon 在独立配置目录上线（默认零工具）
  const start1 = await ctx.pairStart("home-box", "家里的 Mac", process.platform);
  await api.confirmPair({
    pair_id: start1.data.pair_id,
    user_code: start1.data.user_code,
    expected_device_id: "home-box",
  });
  const ex1 = await ctx.pairExchange(start1.data.pair_id, start1.secret);
  assert.equal(ex1.status, 200);

  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ah-a4-home-"));
  t.after(() => fs.rmSync(fakeHome, { recursive: true, force: true }));
  const pairedDir = resolvePairConfigDir({ baseUrl: ctx.rt.url, deviceId: "home-box", homeDir: fakeHome });
  fs.mkdirSync(pairedDir, { recursive: true });
  saveConfigJson(pairedDir, {
    mode: "device",
    paired: true,
    hubUrl: ctx.rt.url,
    deviceId: "home-box",
    deviceName: "家里的 Mac",
  });
  saveWorkersJson(pairedDir, []);
  writeLockedAppEnvVars(pairedDir, { AH_DEVICE_TOKEN: ex1.data.token });

  const daemon = new DeviceDaemon({
    configDir: pairedDir,
    homeDir: fakeHome,
    client: new GatewayClient(ctx.rt.url, { token: ex1.data.token }),
    deviceId: "home-box",
    logger: SILENT_LOGGER,
  });
  await daemon.syncNow();

  const snapZero = await api.state();
  setState({ state: snapZero });
  const dev1 = snapZero.devices.find((d) => d.id === "home-box");
  assert.ok(dev1, "配对设备应出现在 /api/v1/state");
  assert.equal(dev1.capabilities?.grant_controlled, true);
  assert.equal(dev1.capabilities?.remote_settings_source, "grant_locked");
  const expectedPairedHint = resolvePairedDeviceConfigDir({
    hubUrl: ctx.rt.url,
    deviceId: "home-box",
    platform: process.platform,
  });
  assert.equal(dev1.capabilities?.paired_config_dir, expectedPairedHint);
  const expectedUiCmd = buildDeviceUiCommand(dev1, { hubUrl: ctx.rt.url });
  assert.ok(expectedUiCmd.includes("ah ui --config ") && expectedUiCmd.includes("home-box"));

  const expectedUiCmdHtml = expectedUiCmd.replaceAll("&", "&amp;").replaceAll('"', "&quot;");

  // 验证首页零工具授权引导（中英文）
  clearHomeTransientState();
  const vmZero = buildHomeViewModel(snapZero, { pollConnected: true, hasSyncedOnce: true });
  assert.equal(vmZero.onboarding.phase, "finish_connect");
  assert.equal(vmZero.onboarding.reason, "zero_tools");
  const localDevice = { ...dev1, is_local: true };
  assert.equal(buildDeviceUiCommand(localDevice), "ah ui");
  const ungranted = { id: "home-box--tool", device_id: dev1.id, kind: "device-worker", enabled: false, grant_unavailable: true };
  const localSnapshot = { ...snapZero, devices: [localDevice], agents: [ungranted] };
  assert.equal(buildHomeViewModel(localSnapshot, { pollConnected: true, hasSyncedOnce: true }).onboarding.reason, "zero_tools");
  ungranted.grant_unavailable = false;
  assert.equal(buildHomeViewModel(localSnapshot, { pollConnected: true, hasSyncedOnce: true }).onboarding.reason, "all_paused");

  const homeEl = makeFakeElement();
  renderHomeView(homeEl, async () => {});
  assert.ok(homeEl.innerHTML.includes('data-home-zero-tools-guide="1"'));
  assert.ok(homeEl.innerHTML.includes(expectedUiCmdHtml), "首页零工具引导应展示带正确配置目录的 ah ui 命令");
  assert.ok(homeEl.innerHTML.includes('id="home-onboarding-add-device"'));

  setLocale("en", { persist: false, notify: false });
  const homeEnEl = makeFakeElement();
  renderHomeView(homeEnEl, async () => {});
  assertNoHan(homeEnEl.innerHTML.replace(/家里的 Mac/g, "Home Mac"), "Home zero-tools EN");
  assert.ok(homeEnEl.innerHTML.includes(expectedUiCmdHtml));

  // 在所有测试平台验证 Windows PowerShell 命令的 HTML 转义与复制属性。
  const windowsDir = "%USERPROFILE%\\.a2a-hub-paired\\hub--device-home-box";
  const windowsSnap = {
    ...snapZero,
    devices: snapZero.devices.map((d) => d.id === "home-box"
      ? { ...d, platform: "win32", capabilities: { ...d.capabilities, paired_config_dir: windowsDir } }
      : d),
  };
  setState({ state: windowsSnap });
  const windowsHome = makeFakeElement();
  renderHomeView(windowsHome, async () => {});
  assert.ok(windowsHome.innerHTML.includes('ah ui --config &quot;$env:USERPROFILE\\.a2a-hub-paired\\hub--device-home-box&quot;'));
  assert.ok(windowsHome.innerHTML.includes('data-copy-ui-cmd="ah ui --config &quot;$env:USERPROFILE\\.a2a-hub-paired\\hub--device-home-box&quot;"'));
  setState({ state: snapZero });

  // 验证「助手与电脑」零工具授权引导、本机授权标记与「连接另一台电脑」入口（中英文）
  setLocale("zh-CN", { persist: false, notify: false });
  const agentsEl = makeFakeElement();
  renderAgentsView(agentsEl, async () => {});
  assert.ok(agentsEl.innerHTML.includes('data-device-grant-pill'));
  assert.ok(agentsEl.innerHTML.includes('data-device-grant-guide="1"'));
  assert.ok(agentsEl.innerHTML.includes(expectedUiCmdHtml));
  assert.ok(agentsEl.innerHTML.includes('id="btn-agents-add-device"'));
  assert.equal(agentsEl.innerHTML.includes('data-dev-scan-workers="home-box"'), false, "本机授权设备不应显示误导性的远端扫描按钮");

  setLocale("en", { persist: false, notify: false });
  const agentsEnEl = makeFakeElement();
  renderAgentsView(agentsEnEl, async () => {});
  assertNoHan(agentsEnEl.innerHTML.replace(/家里的 Mac/g, "Home Mac"), "Agents zero-tools EN");

  // 验证设备抽屉：展示本机授权卡片与正确 ah ui --config 命令，不误导去改 AH_REMOTE_DEVICE_SETTINGS=1
  setLocale("zh-CN", { persist: false, notify: false });
  setState({ selectedDeviceId: "home-box" });
  const drawerEl = makeFakeElement();
  renderDeviceDrawer(drawerEl, async () => {});
  assert.ok(drawerEl.innerHTML.includes('data-device-local-grants-card="1"'));
  assert.ok(drawerEl.innerHTML.includes(expectedUiCmdHtml));
  assert.equal(drawerEl.innerHTML.includes("AH_REMOTE_DEVICE_SETTINGS=1"), false);

  setLocale("en", { persist: false, notify: false });
  const drawerEnEl = makeFakeElement();
  renderDeviceDrawer(drawerEnEl, async () => {});
  assertNoHan(drawerEnEl.innerHTML.replace(/家里的 Mac/g, "Home Mac"), "DeviceDrawer grant-controlled EN");

  // 验证多台电脑同名工具（即使两台电脑连显示名称都相同）在首页下拉与助手页都可区分
  setLocale("zh-CN", { persist: false, notify: false });
  const start2 = await ctx.pairStart("office-box", "家里的 Mac", process.platform);
  await api.confirmPair({
    pair_id: start2.data.pair_id,
    user_code: start2.data.user_code,
    expected_device_id: "office-box",
  });
  const ex2 = await ctx.pairExchange(start2.data.pair_id, start2.secret);
  await new GatewayClient(ctx.rt.url, { token: ex1.data.token }).syncDevice("home-box", [{ key: "codex", name: "Codex" }]);
  await new GatewayClient(ctx.rt.url, { token: ex2.data.token }).syncDevice("office-box", [{ key: "codex", name: "Codex" }]);

  const snapTwo = await api.state();
  setState({ state: snapTwo, selectedDeviceId: null });
  const homeTwoEl = makeFakeElement();
  renderHomeView(homeTwoEl, async () => {});
  assert.ok(homeTwoEl.innerHTML.includes('value="home-box--codex"'));
  assert.ok(homeTwoEl.innerHTML.includes('value="office-box--codex"'));
  assert.ok(homeTwoEl.innerHTML.includes("(home-box)") && homeTwoEl.innerHTML.includes("(office-box)"), "同名电脑上的同名工具应在首页选择器中按 device_id 区分");

  const agentsTwoEl = makeFakeElement();
  renderAgentsView(agentsTwoEl, async () => {});
  assert.ok(agentsTwoEl.innerHTML.includes('data-device-card="home-box"'));
  assert.ok(agentsTwoEl.innerHTML.includes('data-device-card="office-box"'));
  assert.ok(agentsTwoEl.innerHTML.includes('data-open-agent="home-box--codex"'));
  assert.ok(agentsTwoEl.innerHTML.includes('data-open-agent="office-box--codex"'));
});

test("A4 正向 4：真实应用重连路径（普通轮询不多发 session、断线保原态、重连同步新能力并刷新弹窗）", async (t) => {
  const ctx = await setupBrowserHub(t, { pairing: "0" });
  await ctx.login();
  assert.equal(store.session.capabilities?.device_pairing, false);

  const countSessionRequests = () => ctx.requests.filter((r) => r.path === "/api/v1/auth/session").length;
  const baselineSessionReqs = countSessionRequests();

  // 1. 普通在线刷新：绝不额外请求 /api/v1/auth/session
  const normalRes = await refreshLiveState({
    fetchState: () => api.state(),
    fetchSession: () => api.session(),
    wasDisconnected: false,
    reconnected: false,
    currentSession: store.session,
  });
  assert.equal(normalRes.sessionRefreshed, false);
  assert.equal(countSessionRequests(), baselineSessionReqs, "普通轮询/状态刷新不得多发 /api/v1/auth/session");

  // 2. 断线期间状态拉取失败：保留上次有效 session
  ctx.offline = true;
  await assert.rejects(() =>
    refreshLiveState({
      fetchState: () => api.state(),
      fetchSession: () => api.session(),
      wasDisconnected: true,
      reconnected: true,
      currentSession: store.session,
    })
  );
  assert.equal(store.session.capabilities?.device_pairing, false);

  // 3. 服务端重启开启配对，但 session 瞬断失败：state 更新，保留上次有效 session 不清空
  await ctx.restartHub("1");
  ctx.offline = false;
  ctx.failSessionOnce = true;
  const transientRes = await refreshLiveState({
    fetchState: () => api.state(),
    fetchSession: () => api.session(),
    wasDisconnected: true,
    reconnected: true,
    currentSession: store.session,
  });
  assert.equal(transientRes.sessionRefreshed, false);
  assert.ok(transientRes.sessionError);
  assert.equal(transientRes.session.capabilities?.device_pairing, false, "session 瞬断时必须保留上次有效能力");

  // 4. 真实重连恢复：单次拉取 /api/v1/auth/session 拿到最新 capabilities.device_pairing=true，弹窗自动切换
  const beforeReconnectReqs = countSessionRequests();
  const reconnectedRes = await refreshLiveState({
    fetchState: () => api.state(),
    fetchSession: () => api.session(),
    wasDisconnected: true,
    reconnected: true,
    currentSession: store.session,
  });
  assert.equal(reconnectedRes.sessionRefreshed, true);
  assert.equal(reconnectedRes.unauthorized, false);
  assert.equal(reconnectedRes.session.capabilities?.device_pairing, true);
  assert.equal(countSessionRequests(), beforeReconnectReqs + 1, "重连恢复应只同步一次 /api/v1/auth/session");

  setState({ state: reconnectedRes.state, session: reconnectedRes.session, showAddModal: "device" });
  resetAddModalState("device");
  const modalRoot = createInteractiveModalRoot();
  renderAddModal(modalRoot, async () => {});
  assert.ok(modalRoot.innerHTML.includes('data-device-pair-panel="1"'));
  assert.match(modalRoot.innerHTML, /\bah\s+join\b[^<\n]*--pair\b/);

  // 5. 服务端再次重启关闭配对，重连后同步关闭状态与原因
  await ctx.restartHub("0");
  const reconnectedOff = await refreshLiveState({
    fetchState: () => api.state(),
    fetchSession: () => api.session(),
    wasDisconnected: false,
    reconnected: true,
    currentSession: store.session,
  });
  assert.equal(reconnectedOff.sessionRefreshed, true);
  assert.equal(reconnectedOff.session.capabilities?.device_pairing, false);
  assert.ok(reconnectedOff.session.capabilities?.device_pairing_reason.trim().length > 0);
  setState({ state: reconnectedOff.state, session: reconnectedOff.session, showAddModal: "device" });
  resetAddModalState("device");
  renderAddModal(modalRoot, async () => {});
  assert.ok(modalRoot.innerHTML.includes('data-pairing-disabled-notice="1"'));
  assert.doesNotMatch(modalRoot.innerHTML, /\bah\s+join\b[^<\n]*--pair\b/);

  // 6. 验证 app.js 真实接入了 refreshLiveState 与重连标记、弹窗能力 key
  const appSrc = fs.readFileSync(path.resolve("src/web/app.js"), "utf8");
  assert.ok(appSrc.includes("refreshLiveState("), "app.js refreshState 必须调用 refreshLiveState");
  assert.ok(appSrc.includes("await refreshState({ reconnected: wasDisconnected })"), "长轮询重连必须透传 reconnected");
  assert.ok(appSrc.includes("pairCap.status"), "弹窗渲染 key 应感知 capabilities 变化以便重连后自动更新");
});

test("A4 静态架构守卫：禁止引入部署判断与未发布安装脚本", () => {
  const checkedFiles = [
    "src/server/routes/public-auth.mjs",
    "src/web/state.js",
    "src/web/device-pair.js",
    "src/web/components/add-modal.js",
    "src/web/views/agents.js",
    "src/web/views/home.js",
    "src/web/components/device-drawer.js",
  ];
  for (const rel of checkedFiles) {
    const src = fs.readFileSync(path.resolve(rel), "utf8");
    assert.equal(
      /\bisHostedMode\b|\bisHostedDevicesEnabled\b|\bisHostedOutboundEnabled\b|\/_cloud\//.test(src),
      false,
      `${rel} 不得引入部署类型判断或云端专属路径`
    );
  }
  const pairSrc = fs.readFileSync(path.resolve("src/web/device-pair.js"), "utf8");
  assert.equal(
    /raw\.githubusercontent\.com\/backtomyfuture\/a2a-hub\/main\/install|npm\s+install/i.test(pairSrc),
    false,
    "src/web/device-pair.js 不得指向未发布的 main 安装脚本或 npm 版本"
  );
});
