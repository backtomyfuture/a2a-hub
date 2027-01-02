// Issue #310 Phase 2 对抗测试：鉴权、竞态、注入、CLI 数据安全与控制台弹窗。
// 标题带 [BUG] 的用例在当前实现下会失败。

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runDeviceCodeJoin } from "../src/cli/join.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { loadAppEnv, loadConfigJson, saveConfigJson, saveWorkersJson } from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { JOIN_CODE_META_PREFIX } from "../src/core/join-codes.mjs";
import { api } from "../src/web/api.js";
import { cleanupAddModal, renderAddModal, resetAddModalState } from "../src/web/components/add-modal.js";
import { setState } from "../src/web/state.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AH_BIN = path.join(REPO_ROOT, "bin", "ah.mjs");
const OWNER = "adv_owner_secret_tok";
const silent = { log() {}, info() {}, warn() {}, error() {}, debug() {} };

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

function mkTmp(t, tag = "adv") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ah-${tag}-`));
  defer(t, () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

async function startHub(t, { appEnv = {}, joinCodeOptions = null, listen = "127.0.0.1:0" } = {}) {
  const dir = mkTmp(t, "hub");
  const rt = await startHubRuntime({
    configDir: dir,
    listen,
    env: { AH_API_TOKEN: OWNER, AH_NOTIFY_ON: "off", ...appEnv },
    joinCodeOptions,
    withDeviceDaemon: false,
    logger: silent,
  });
  defer(t, () => rt.stop());
  return rt;
}

// 隔离 HOME 与 PATH，避免发现/探测宿主机真实 CLI 或写入真实主目录。
function isolatedEnv(t) {
  const home = mkTmp(t, "home");
  return {
    ...(process.platform === "win32"
      ? {
          SystemRoot: process.env.SystemRoot || "C:\\Windows",
          ComSpec: process.env.ComSpec || "C:\\Windows\\System32\\cmd.exe",
          PATHEXT: process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD",
        }
      : {}),
    HOME: home,
    USERPROFILE: home,
    PATH: process.platform === "win32" ? path.dirname(process.execPath) : "/usr/bin:/bin",
    AH_LOCALE: "zh-CN",
  };
}

function request(url, { method = "GET", token = "", body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const h = { ...headers };
    if (token) h.Authorization = `Bearer ${token}`;
    const payload = body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body);
    if (payload !== null) {
      h["Content-Type"] = "application/json";
      h["Content-Length"] = Buffer.byteLength(payload);
    }
    const req = http.request(
      { host: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: h },
      (res) => {
        let text = "";
        res.on("data", (c) => { text += c; });
        res.on("end", () => {
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, text, json });
        });
      }
    );
    req.once("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

const issue = async (rt, body = {}, headers = {}) =>
  request(`${rt.url}/api/v1/devices/join-codes`, { method: "POST", token: OWNER, body, headers });
const exchange = (rt, body) => request(`${rt.url}/api/v1/join/exchange`, { method: "POST", body });
const nonce = (tag) => `nonce_${tag}_0123456789abcdef`;

// ───────────────────────── 服务端：鉴权 / 竞态 / 明文 ─────────────────────────

test("并发用不同 nonce 抢兑同一接入码：恰好一个成功，只创建一台电脑", async (t) => {
  const rt = await startHub(t);
  const { json: code } = await issue(rt);
  const results = await Promise.all(
    Array.from({ length: 8 }, (_, i) => exchange(rt, { code: code.code, client_nonce: nonce(`race${i}`), device_id: "racer" }))
  );
  assert.equal(results.filter((r) => r.status === 200).length, 1);
  assert.equal(results.filter((r) => r.status === 409).length, 7);
  assert.equal(rt.store.listDevices().filter((d) => d.id.startsWith("racer")).length, 1);
});

test("Agent / 控制端 / 设备 / 匿名身份都不能签发或查询接入码", async (t) => {
  const rt = await startHub(t);
  const { json: code } = await issue(rt);
  const tokens = [];
  for (const [id, role] of [["adv-worker", "worker"], ["adv-leader", "leader"]]) {
    const created = rt.store.createAgent({ id, name: id, role });
    tokens.push(created.token);
  }
  const dev = await exchange(rt, { code: (await issue(rt)).json.code, client_nonce: nonce("dev"), device_id: "d1" });
  tokens.push(dev.json.token);
  assert.ok(tokens.every(Boolean), "夹具必须拿到每种身份的令牌");
  for (const token of ["", "ah_dev_bogus", ...tokens]) {
    const post = await request(`${rt.url}/api/v1/devices/join-codes`, { method: "POST", token, body: {} });
    const get = await request(`${rt.url}/api/v1/devices/join-codes/${code.code_id}`, { token });
    assert.ok([401, 403].includes(post.status), `POST ${post.status}`);
    assert.ok([401, 403].includes(get.status), `GET ${get.status}`);
  }
});

test("SQLite 文件（含 WAL）里没有明文接入码与设备令牌", async (t) => {
  const rt = await startHub(t);
  const { json: code } = await issue(rt);
  const ex = await exchange(rt, { code: code.code, client_nonce: nonce("plain"), device_id: "p1" });
  for (const name of fs.readdirSync(rt.configDir).filter((n) => n.startsWith("hub.db"))) {
    const buf = fs.readFileSync(path.join(rt.configDir, name));
    assert.equal(buf.includes(code.code), false, `${name} 含明文接入码`);
    assert.equal(buf.includes(ex.json.token), false, `${name} 含明文设备令牌`);
  }
});

test("过期码一直 410；重放窗后同 nonce 返回 409 且密文被抹除", async (t) => {
  let now = 1_700_000_000_000;
  const rt = await startHub(t, { joinCodeOptions: { now: () => now } });
  const a = (await issue(rt)).json;
  now += 600_001;
  for (let i = 0; i < 2; i += 1) {
    assert.equal((await exchange(rt, { code: a.code, client_nonce: nonce("exp") })).status, 410);
  }
  const b = (await issue(rt)).json;
  assert.equal((await exchange(rt, { code: b.code, client_nonce: nonce("win") })).status, 200);
  now += 120_001;
  assert.equal((await exchange(rt, { code: b.code, client_nonce: nonce("win") })).status, 409);
  rt.joinCodeService.pruneExpired(now);
  assert.equal(JSON.parse(rt.store.getMeta(`${JOIN_CODE_META_PREFIX}${b.code_id}`)).encrypted_token, undefined);
});

test("同一电脑的多个已兑换码，在首次同步时全部抹除密文", async (t) => {
  const rt = await startHub(t);
  const first = (await issue(rt)).json;
  await exchange(rt, { code: first.code, client_nonce: nonce("m1"), device_id: "multi" });
  const second = (await issue(rt, { device_id: "multi" })).json;
  const ex = await exchange(rt, { code: second.code, client_nonce: nonce("m2") });
  await new GatewayClient(rt.url, { token: ex.json.token }).syncDevice("multi", []);
  for (const id of [first.code_id, second.code_id]) {
    const rec = JSON.parse(rt.store.getMeta(`${JOIN_CODE_META_PREFIX}${id}`));
    assert.equal(rec.status, "synced");
    assert.equal(rec.encrypted_token, undefined);
  }
});

test("缺失/过短/超长 client_nonce 与嵌套执行控制键被拒", async (t) => {
  const rt = await startHub(t);
  const { json: code } = await issue(rt);
  for (const client_nonce of [undefined, "", "short", "x".repeat(4096), 12345678901234567890]) {
    assert.equal((await exchange(rt, { code: code.code, client_nonce })).status, 400);
  }
  for (const raw of [
    `{"code":"${code.code}","client_nonce":"${nonce("p")}","a":{"constructor":{"prototype":{"x":1}}}}`,
    `{"code":"${code.code}","client_nonce":"${nonce("p")}","a":[{"__proto__":{"x":1}}]}`,
    `{"code":"${code.code}","client_nonce":"${nonce("p")}","a":{"cwd":"/tmp"}}`,
  ]) {
    assert.equal((await exchange(rt, raw)).status, 400);
  }
  assert.equal({}.x, undefined);
  assert.equal(rt.store.listDevices().length, 0);
});

test("保留字与超长 device_id 得到合法且不冲突的 ID", async (t) => {
  const rt = await startHub(t);
  const ids = [];
  for (const [i, device_id] of ["owner", "__hub__", "../../etc", "a".repeat(200), "a".repeat(200)].entries()) {
    const { json } = await issue(rt);
    const ex = await exchange(rt, { code: json.code, client_nonce: nonce(`id${i}`), device_id });
    assert.equal(ex.status, 200);
    assert.match(ex.json.device_id, /^[A-Za-z0-9._-]{1,64}$/);
    assert.notEqual(ex.json.device_id, "owner");
    assert.notEqual(ex.json.device_id, "__hub__");
    ids.push(ex.json.device_id);
  }
  assert.equal(new Set(ids).size, ids.length);
});

test("重连码在目标电脑删除后兑换返回 404，不复活电脑", async (t) => {
  const rt = await startHub(t);
  await exchange(rt, { code: (await issue(rt)).json.code, client_nonce: nonce("g1"), device_id: "gone" });
  const recon = (await issue(rt, { device_id: "gone" })).json;
  rt.store.deleteDevice("gone");
  assert.equal((await exchange(rt, { code: recon.code, client_nonce: nonce("g2") })).status, 404);
  assert.equal(rt.store.getDevice("gone"), null);
});

test("删除电脑后同名新电脑接入，旧重连码不得接管新电脑", async (t) => {
  const rt = await startHub(t);
  await exchange(rt, { code: (await issue(rt)).json.code, client_nonce: nonce("s1"), device_id: "laptop" });
  const staleRecon = (await issue(rt, { device_id: "laptop" })).json;
  rt.store.deleteDevice("laptop");
  const fresh = await exchange(rt, { code: (await issue(rt)).json.code, client_nonce: nonce("s2"), device_id: "laptop" });
  assert.equal(fresh.json.device_id, "laptop");

  const stale = await exchange(rt, { code: staleRecon.code, client_nonce: nonce("s3") });
  assert.notEqual(stale.status, 200, "删除电脑应同时作废它的待兑换重连码");
  assert.ok(rt.store.authenticateToken(fresh.json.token), "新电脑令牌不应被旧码轮换掉");
});

// ───────────────────────── 命令生成 / 静态脚本 ─────────────────────────

test("恶意 Host 与 AH_PUBLIC_URL 无法向生成命令注入 shell 元字符", async (t) => {
  const rt = await startHub(t);
  for (const host of ["a.example$(id)", 'a.example"; id; "', "a.example`id`", "a.example';id", "user@evil.example", "a.example/x?y#z"]) {
    const res = await issue(rt, {}, { Host: host });
    if (res.status !== 201) continue;
    for (const cmd of [res.json.command_sh, res.json.command_ps1]) {
      assert.doesNotMatch(cmd, /\$\(|`|';|"; id/, host);
    }
  }
  const evil = await startHub(t, { appEnv: { AH_PUBLIC_URL: "https://h.example/t/$(id)" } });
  const res = await issue(evil);
  assert.equal(res.status, 400);
  assert.equal(res.json.error, "invalid_hub_url");
});

test("安装脚本白名单只放行精确的 GET 路径", async (t) => {
  const rt = await startHub(t);
  for (const p of ["/install.sh/", "/INSTALL.SH", "/install.sh/../package.json", "/%2e%2e/package.json", "/bin/ah.mjs", "/package.json"]) {
    const res = await request(`${rt.url}${p}`);
    assert.doesNotMatch(res.text, /"dependencies"|#!\/usr\/bin\/env/, p);
  }
  const post = await request(`${rt.url}/install.sh`, { method: "POST", body: {} });
  assert.notEqual(post.status, 200);
  assert.equal((await request(`${rt.url}/install.sh?foo=1`)).status, 200);
});

// ───────────────────────── CLI ─────────────────────────

test("缺少 --code 时给出明确错误且不发请求", async (t) => {
  let calls = 0;
  await assert.rejects(
    runDeviceCodeJoin({ configDir: mkTmp(t), joinUrl: "https://h.example", env: isolatedEnv(t), fetchFn: async () => { calls += 1; } }),
    /--code/
  );
  assert.equal(calls, 0);
});

async function assertRefusesBeforeExchange(t, configDir, env) {
  let calls = 0;
  await assert.rejects(
    runDeviceCodeJoin({
      configDir,
      joinUrl: "https://other.example",
      code: "ah_join_fixture_code_value",
      env,
      skipSkill: true,
      retryDelayMs: 1,
      fetchFn: async () => {
        calls += 1;
        return new Response(JSON.stringify({ ok: true, device_id: "x", token: "ah_dev_replacement_token" }), { status: 200 });
      },
      io: silent,
    })
  );
  assert.equal(calls, 0, "必须在兑换（烧码）之前拒绝");
}

test("含 hub.db 但 config.json 缺 mode 的中台目录不得被改写成电脑节点", async (t) => {
  const dir = mkTmp(t);
  fs.writeFileSync(path.join(dir, "hub.db"), "existing hub data");
  fs.writeFileSync(path.join(dir, "app.env"), "AH_API_TOKEN=hub_owner_token_keep\n", { mode: 0o600 });
  await assertRefusesBeforeExchange(t, dir, isolatedEnv(t));
});

test("独立 Agent 配置目录不得被电脑接入静默覆盖（丢失 Agent 令牌）", async (t) => {
  const dir = mkTmp(t);
  saveConfigJson(dir, { mode: "agent", agentId: "bot", hubUrl: "https://hub.example" });
  fs.writeFileSync(path.join(dir, "app.env"), "AH_API_TOKEN=ah_ag_agent_token_keep\n", { mode: 0o600 });
  await assertRefusesBeforeExchange(t, dir, isolatedEnv(t));
});

test("workers.json 无法解析时不得静默覆盖用户的自定义 Worker", async (t) => {
  const rt = await startHub(t);
  const dir = mkTmp(t);
  const broken = '[{"key":"my-script","kind":"script","command":"echo hi"},]';
  fs.writeFileSync(path.join(dir, "workers.json"), broken);
  const { json } = await issue(rt);
  await runDeviceCodeJoin({
    configDir: dir,
    joinUrl: rt.url,
    code: json.code,
    env: isolatedEnv(t),
    skipSkill: true,
    io: silent,
  }).catch(() => {});
  assert.match(fs.readFileSync(path.join(dir, "workers.json"), "utf8"), /my-script/);
});

test("本地配置写不进去时不得先烧掉接入码", async (t) => {
  const rt = await startHub(t);
  const dir = mkTmp(t);
  const dotfiles = mkTmp(t, "dotfiles");
  fs.writeFileSync(path.join(dotfiles, "config.json"), "{}");
  try {
    fs.symlinkSync(path.join(dotfiles, "config.json"), path.join(dir, "config.json"));
  } catch (err) {
    if (process.platform === "win32" && (err?.code === "EPERM" || err?.code === "EACCES")) {
      fs.mkdirSync(path.join(dir, "config.json"));
    } else {
      throw err;
    }
  }
  const { json } = await issue(rt);
  await assert.rejects(
    runDeviceCodeJoin({ configDir: dir, joinUrl: rt.url, code: json.code, env: isolatedEnv(t), skipSkill: true, io: silent })
  );
  const st = await request(`${rt.url}/api/v1/devices/join-codes/${json.code_id}`, { token: OWNER });
  assert.equal(st.json.status, "pending", "写盘预检应在兑换之前");
});

test("在中台本机用局域网地址执行接入命令应识别为同一中台", async (t) => {
  const lan = Object.values(os.networkInterfaces()).flat().find((n) => n && n.family === "IPv4" && !n.internal)?.address;
  if (!lan) return t.skip("no LAN IPv4");
  const dir = mkTmp(t);
  saveConfigJson(dir, { mode: "hub", deviceId: "h", listen: "0.0.0.0:8787" });
  const res = await runDeviceCodeJoin({
    configDir: dir,
    joinUrl: `http://${lan}:8787`,
    code: "ah_join_fixture_code_value",
    env: isolatedEnv(t),
    fetchFn: async () => assert.fail("must not exchange"),
    io: silent,
  });
  assert.equal(res.alreadyLocalHub, true);
});

function run(args, env, timeoutMs = 30_000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [AH_BIN, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.once("close", (status) => {
      clearTimeout(timer);
      resolve({ status, out });
    });
  });
}

test("守护进程运行中执行重连命令后，电脑应能用新凭据上线", async (t) => {
  const rt = await startHub(t);
  const env = isolatedEnv(t);
  const dir = mkTmp(t, "node");
  const first = (await issue(rt)).json;
  const joined = await run(["join", rt.url, "--code", first.code, "--device", "busy", "--no-daemon", "--skip-skill", "--config", dir], env);
  assert.equal(joined.status, 0, joined.out);

  const daemon = spawn(process.execPath, [AH_BIN, "daemon", "--config", dir], { env, stdio: "ignore" });
  defer(t, async () => {
    if (daemon.exitCode === null && daemon.signalCode === null) {
      const closed = new Promise((r) => daemon.once("close", r));
      try { daemon.kill("SIGKILL"); } catch {}
      await Promise.race([closed, new Promise((r) => setTimeout(r, 3000))]);
    }
  });
  const deadline = Date.now() + 20_000;
  while (!fs.existsSync(path.join(dir, "daemon.lock")) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(fs.existsSync(path.join(dir, "daemon.lock")), "守护进程应已启动");

  const recon = (await issue(rt, { device_id: "busy" })).json;
  const again = await run(["join", rt.url, "--code", recon.code, "--no-daemon", "--skip-skill", "--config", dir], env);
  assert.equal(again.status, 0, again.out);
  assert.ok(loadAppEnv(dir).AH_API_TOKEN);
  assert.equal(loadConfigJson(dir).deviceId, "busy");

  // 旧进程若未重载令牌或重启，接入码会一直停在 exchanged。
  let status = "";
  const until = Date.now() + 12_000;
  while (status !== "synced" && Date.now() < until) {
    status = (await request(`${rt.url}/api/v1/devices/join-codes/${recon.code_id}`, { token: OWNER })).json.status;
    await new Promise((r) => setTimeout(r, 300));
  }
  assert.equal(status, "synced", `重连后从未同步（CLI 输出: ${again.out.trim()}）`);
});

test("默认 ah --help 不得再宣传短码配对，且应说明 --code", () => {
  const res = spawnSync(process.execPath, [AH_BIN, "--help", "--lang", "zh"], { encoding: "utf8" });
  assert.equal(res.status, 0);
  assert.doesNotMatch(res.stdout, /短码配对/);
  assert.match(res.stdout, /--code/);
});

test("文档与 Skill 不得保留在 URL 里内嵌令牌的旧 join 写法", () => {
  const stale = [];
  for (const rel of ["skills/ah/SKILL.md", "docs/configuration.md"]) {
    fs.readFileSync(path.join(REPO_ROOT, rel), "utf8").split("\n").forEach((line, i) => {
      if (/(ah join|--join)\s+"?https?:\/\/<[^>]*token>@/.test(line)) stale.push(`${rel}:${i + 1}`);
    });
  }
  assert.deepEqual(stale, []);
});

// ───────────────────────── 控制台弹窗 ─────────────────────────

function fakeRoot() {
  const els = new Map();
  let html = "";
  const make = () => {
    const listeners = new Map();
    return {
      textContent: "",
      addEventListener: (ev, fn) => listeners.set(ev, fn),
      getAttribute: () => null,
      click: () => listeners.get("click")?.({ preventDefault() {}, stopPropagation() {} }),
      querySelector: () => null,
      querySelectorAll: () => [],
    };
  };
  return {
    get innerHTML() { return html; },
    set innerHTML(v) { html = String(v); els.clear(); },
    querySelector(sel) {
      if (!sel.startsWith("#") || !html.includes(`id="${sel.slice(1)}"`)) return null;
      if (!els.has(sel)) els.set(sel, make());
      return els.get(sel);
    },
    querySelectorAll: () => [],
  };
}

const flush = async () => {
  for (let i = 0; i < 8; i += 1) await new Promise((r) => setImmediate(r));
};

function stubApi(t, createImpl, statusImpl = async () => ({ status: "pending" })) {
  const original = { create: api.createJoinCode, status: api.getJoinCodeStatus };
  api.createJoinCode = createImpl;
  api.getJoinCodeStatus = statusImpl;
  t.after(() => {
    cleanupAddModal();
    setState({ showAddModal: null });
    api.createJoinCode = original.create;
    api.getJoinCodeStatus = original.status;
  });
}

async function openDeviceModal(root) {
  resetAddModalState("device");
  setState({ showAddModal: "device" });
  renderAddModal(root, async () => {});
  await flush();
}

const codeResponse = (n, extra = {}) => ({
  code_id: `jc_code_${n}`,
  code: `ah_join_${n}`,
  expires_at: Date.now() + 600_000,
  command_sh: `cmd-${n}`,
  ...extra,
});

test("重新生成后，旧码的迟到轮询结果不会覆盖新码界面；关闭后定时器清零", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let n = 0;
  let releaseOld;
  let polls = 0;
  stubApi(
    t,
    async () => codeResponse(++n),
    () => {
      polls += 1;
      return polls === 1 ? new Promise((r) => { releaseOld = r; }) : Promise.resolve({ status: "pending" });
    }
  );
  const root = fakeRoot();
  await openDeviceModal(root);
  t.mock.timers.tick(2500);
  root.querySelector("#btn-regenerate-join-code").click();
  await flush();
  releaseOld({ status: "synced", device_name: "STALE", worker_count: 1, tool_names: ["x"] });
  await flush();
  assert.match(root.innerHTML, /cmd-2/);
  assert.doesNotMatch(root.innerHTML, /STALE/);
  cleanupAddModal();
  const before = polls;
  t.mock.timers.tick(60_000);
  assert.equal(polls, before, "关闭后不应继续轮询");
});

test("电脑名、工具名与错误信息在弹窗中被转义", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const evil = '<img src=x onerror=alert(1)>';
  stubApi(t, async () => codeResponse(1, { command_sh: evil }), async () => ({
    status: "synced",
    device_name: evil,
    worker_count: 1,
    tool_names: [evil],
    agent_ids: ["a"],
  }));
  const root = fakeRoot();
  await openDeviceModal(root);
  t.mock.timers.tick(2500);
  await flush();
  assert.match(root.innerHTML, /data-join-status="synced"/);
  assert.doesNotMatch(root.innerHTML, /<img src=x/);
});

test("浏览器时钟偏快时，服务端仍有效的命令不应立即显示过期并停止轮询", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let polls = 0;
  // 浏览器比中台快 11 分钟：刚签发的 expires_at 在本地看来已经过去。
  stubApi(t, async () => codeResponse(1, { expires_at: Date.now() - 60_000 }), async () => {
    polls += 1;
    return { status: "pending" };
  });
  const root = fakeRoot();
  await openDeviceModal(root);
  for (let i = 0; i < 6; i += 1) {
    t.mock.timers.tick(1000);
    await flush();
  }
  assert.doesNotMatch(root.innerHTML, /data-join-status="expired"/);
  assert.ok(polls > 0, "应以服务端状态为准继续轮询");
});

test("命令指向回环地址时，弹窗应提示其他电脑无法访问", async (t) => {
  const rt = await startHub(t);
  const { json } = await issue(rt);
  assert.match(json.command_sh, /http:\/\/127\.0\.0\.1:/);
  t.mock.timers.enable({ apis: ["setInterval"] });
  stubApi(t, async () => json);
  const root = fakeRoot();
  await openDeviceModal(root);
  assert.match(root.innerHTML, /回环|本机地址|其他电脑无法|loopback/i);
});
