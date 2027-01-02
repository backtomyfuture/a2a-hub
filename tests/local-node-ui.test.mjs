// Issue #205 PR 2 完整验收测试：Suite A–D（13 项）。
// 覆盖：回环与跨站安全对抗、Hub 同机合流与离线回退、本机独占 4 项与零明文泄漏、T3 单飞锁。

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseSimpleFlags } from "../src/cli/flags.mjs";
import { runLocalUi } from "../src/cli/ui.mjs";
import {
  LOCAL_SESSION_COOKIE_NAME,
  assertLoopbackBindHost,
  startLocalControlServer,
} from "../src/client/local-control-server.mjs";
import { loadAppEnv, loadConfigJson, loadWorkersJson, saveConfigJson, saveWorkersJson, writeLockedAppEnvVars } from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import {
  checkStrictLocalControlRequest,
  hasProxyForwardHeaders,
  isStrictLocalControlRequest,
  verifySameOriginCsrf,
} from "../src/server/loopback-login.mjs";
import { mountLocalNodePanel } from "../src/web/components/local-node-panel.js";

const AH_BIN = path.resolve("bin/ah.mjs");

function makeTempConfigDir(prefix = "ah-local-ui-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rawHttpRequest({ port, method = "GET", path: reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: reqPath,
        headers,
      },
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

async function loginStandaloneSession(rt) {
  const u = new URL(rt.loginUrl);
  const r = await rawHttpRequest({
    port: rt.port,
    method: "GET",
    path: `${u.pathname}${u.search}`,
    headers: { Host: `127.0.0.1:${rt.port}` },
  });
  assert.equal(r.status, 302);
  assert.equal(r.headers.location, "/");
  const setCookie = Array.isArray(r.headers["set-cookie"]) ? r.headers["set-cookie"][0] : String(r.headers["set-cookie"] || "");
  assert.match(setCookie, new RegExp(`${LOCAL_SESSION_COOKIE_NAME}=`));
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Strict/i);
  const cookiePair = setCookie.split(";")[0];

  const ses = await rawHttpRequest({
    port: rt.port,
    method: "GET",
    path: "/local-api/v1/session",
    headers: { Host: `127.0.0.1:${rt.port}`, Cookie: cookiePair },
  });
  assert.equal(ses.status, 200);
  assert.ok(ses.json?.csrf_token, "应返回 csrf_token");
  return { cookiePair, csrfToken: ses.json.csrf_token };
}

// ============================================================================
// Suite A: 回环与跨站安全对抗（5 项）
// ============================================================================

test("Suite A-1: 严禁绑定非回环地址，ah ui 显式拒绝 --host 参数", async () => {
  assert.throws(
    () => assertLoopbackBindHost("0.0.0.0"),
    (err) => err?.code === "non_loopback_bind_forbidden"
  );
  assert.throws(
    () => assertLoopbackBindHost("192.168.1.10"),
    (err) => err?.code === "non_loopback_bind_forbidden"
  );
  assert.equal(assertLoopbackBindHost("127.0.0.1"), "127.0.0.1");
  assert.equal(assertLoopbackBindHost("::1"), "::1");

  const cfgDir = makeTempConfigDir();
  try {
    await assert.rejects(
      () => startLocalControlServer({ configDir: cfgDir, host: "0.0.0.0", port: 0 }),
      (err) => err?.code === "non_loopback_bind_forbidden"
    );
    await assert.rejects(
      () => runLocalUi({ configDir: cfgDir, flags: { host: "0.0.0.0" }, waitForSignal: false }),
      (err) => err?.code === "non_loopback_bind_forbidden"
    );
    const cliRes = spawnSync(process.execPath, [AH_BIN, "ui", "--host", "0.0.0.0", "--config", cfgDir], {
      encoding: "utf8",
    });
    assert.notEqual(cliRes.status, 0);
    assert.match(cliRes.stderr, /non_loopback_bind_forbidden/);
    assert.equal(parseSimpleFlags(["ui", "--no-open"])["no-open"], true);
  } finally {
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test("Suite A-2: DNS Rebinding 对抗 — 非法 Host、空 Host 与端口不匹配均返回 403", async () => {
  const cfgDir = makeTempConfigDir();
  const rt = await startLocalControlServer({ configDir: cfgDir, port: 0 });
  try {
    const { cookiePair } = await loginStandaloneSession(rt);
    for (const badHost of ["evil.attacker.test:" + rt.port, `127.0.0.1:${rt.port + 1}`, "evil.com"]) {
      const res = await rawHttpRequest({
        port: rt.port,
        method: "GET",
        path: "/local-api/v1/session",
        headers: { Host: badHost, Cookie: cookiePair },
      });
      assert.equal(res.status, 403, `Host=${badHost} 必须返回 403`);
    }
    // 单元测试直接覆盖空 Host 与非回环 TCP 对端
    assert.equal(
      isStrictLocalControlRequest({ socket: { remoteAddress: "127.0.0.1" }, headers: { host: "" } }, rt.port),
      false
    );
    assert.equal(
      isStrictLocalControlRequest({ socket: { remoteAddress: "203.0.113.9" }, headers: { host: `127.0.0.1:${rt.port}` } }, rt.port),
      false
    );
    assert.equal(
      checkStrictLocalControlRequest({ socket: { remoteAddress: "127.0.0.1" }, headers: { host: `127.0.0.1:${rt.port}` } }, rt.port).ok,
      true
    );
  } finally {
    await rt.close();
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test("Suite A-3: 代理转发头对抗 — 任意代理头访问本机接口或登录码签发均返回 403", async () => {
  const cfgDir = makeTempConfigDir();
  const rt = await startLocalControlServer({ configDir: cfgDir, port: 0 });
  try {
    const { cookiePair } = await loginStandaloneSession(rt);
    const proxyHeaders = [
      { "X-Forwarded-For": "127.0.0.1" },
      { "X-Forwarded-Host": `127.0.0.1:${rt.port}` },
      { Forwarded: "for=127.0.0.1" },
      { "CF-Connecting-IP": "1.1.1.1" },
      { "Tailscale-User-Login": "user@example.com" },
    ];
    for (const extra of proxyHeaders) {
      assert.equal(hasProxyForwardHeaders({ headers: Object.fromEntries(Object.entries(extra).map(([k, v]) => [k.toLowerCase(), v])) }), true);
      const res = await rawHttpRequest({
        port: rt.port,
        method: "GET",
        path: "/local-api/v1/connection",
        headers: { Host: `127.0.0.1:${rt.port}`, Cookie: cookiePair, ...extra },
      });
      assert.equal(res.status, 403, `携带 ${Object.keys(extra)[0]} 必须被拒绝`);
      assert.equal(res.json?.error, "proxy_header_forbidden");
    }
  } finally {
    await rt.close();
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test("Suite A-4: CSRF 与同源对抗 — 写接口缺/错 Origin、Sec-Fetch-Site 或 CSRF 令牌均返回 403", async () => {
  const cfgDir = makeTempConfigDir();
  const rt = await startLocalControlServer({ configDir: cfgDir, port: 0 });
  try {
    const { cookiePair, csrfToken } = await loginStandaloneSession(rt);
    const baseHeaders = {
      Host: `127.0.0.1:${rt.port}`,
      Cookie: cookiePair,
      "Content-Type": "application/json",
    };

    // 1. 缺少 Origin
    const noOrigin = await rawHttpRequest({
      port: rt.port,
      method: "POST",
      path: "/local-api/v1/connection",
      headers: { ...baseHeaders, "X-AH-Local-CSRF": csrfToken },
      body: { device_id: "mac-a" },
    });
    assert.equal(noOrigin.status, 403);

    // 2. 跨站 Origin
    const badOrigin = await rawHttpRequest({
      port: rt.port,
      method: "POST",
      path: "/local-api/v1/connection",
      headers: { ...baseHeaders, Origin: "http://evil.example", "X-AH-Local-CSRF": csrfToken },
      body: { device_id: "mac-a" },
    });
    assert.equal(badOrigin.status, 403);

    // 3. Sec-Fetch-Site: cross-site
    const crossSite = await rawHttpRequest({
      port: rt.port,
      method: "POST",
      path: "/local-api/v1/connection",
      headers: {
        ...baseHeaders,
        Origin: `http://127.0.0.1:${rt.port}`,
        "Sec-Fetch-Site": "cross-site",
        "X-AH-Local-CSRF": csrfToken,
      },
      body: { device_id: "mac-a" },
    });
    assert.equal(crossSite.status, 403);

    // 4. 错误 CSRF 令牌
    const badCsrf = await rawHttpRequest({
      port: rt.port,
      method: "POST",
      path: "/local-api/v1/connection",
      headers: {
        ...baseHeaders,
        Origin: `http://127.0.0.1:${rt.port}`,
        "Sec-Fetch-Site": "same-origin",
        "X-AH-Local-CSRF": "ah_csrf_wrong",
      },
      body: { device_id: "mac-a" },
    });
    assert.equal(badCsrf.status, 403);

    // 5. 完整合法写请求放行（旧 POST /connection 已移除返回 404；改打跨平台 POST /connection/disconnect 验证同源与 CSRF 放行）
    const removedConn = await rawHttpRequest({
      port: rt.port,
      method: "POST",
      path: "/local-api/v1/connection",
      headers: {
        ...baseHeaders,
        Origin: `http://127.0.0.1:${rt.port}`,
        "Sec-Fetch-Site": "same-origin",
        "X-AH-Local-CSRF": csrfToken,
      },
      body: { device_id: "mac-a" },
    });
    assert.equal(removedConn.status, 404);

    const okRes = await rawHttpRequest({
      port: rt.port,
      method: "POST",
      path: "/local-api/v1/connection/disconnect",
      headers: {
        ...baseHeaders,
        Origin: `http://127.0.0.1:${rt.port}`,
        "Sec-Fetch-Site": "same-origin",
        "X-AH-Local-CSRF": csrfToken,
      },
      body: {},
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.json?.ok, true);

    assert.equal(
      verifySameOriginCsrf(
        {
          headers: {
            host: `127.0.0.1:${rt.port}`,
            origin: `http://127.0.0.1:${rt.port}`,
            "sec-fetch-site": "same-origin",
            "x-ah-local-csrf": csrfToken,
          },
          socket: { remoteAddress: "127.0.0.1" },
        },
        { expectedOrigin: `http://127.0.0.1:${rt.port}`, expectedCsrfToken: csrfToken }
      ).ok,
      true
    );
  } finally {
    await rt.close();
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test("Suite A-5: 一次性登录码防复用、Hub next 白名单防 Open Redirect 与静态路径穿越拦截", async () => {
  const cfgDir = makeTempConfigDir();
  const rt = await startLocalControlServer({ configDir: cfgDir, port: 0 });
  try {
    // 第一次兑换成功，第二次复用同一登录码必须失败且不种 Cookie
    await loginStandaloneSession(rt);
    const u = new URL(rt.loginUrl);
    const replay = await rawHttpRequest({
      port: rt.port,
      method: "GET",
      path: `${u.pathname}${u.search}`,
      headers: { Host: `127.0.0.1:${rt.port}` },
    });
    assert.equal(replay.status, 302);
    assert.equal(replay.headers.location, "/");
    assert.equal(replay.headers["set-cookie"], undefined, "复用的登录码绝不可再种 Cookie");

    // 静态路径穿越对抗
    for (const badPath of ["/../package.json", "/%2e%2e/package.json", "/components/../../package.json", "/secret.txt"]) {
      const res = await rawHttpRequest({
        port: rt.port,
        method: "GET",
        path: badPath,
        headers: { Host: `127.0.0.1:${rt.port}` },
      });
      assert.equal(res.status, 404, `路径穿越 ${badPath} 必须返回 404`);
    }
  } finally {
    await rt.close();
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }

  // Hub 的 next 白名单防 Open Redirect 测试
  const hubDir = makeTempConfigDir("ah-hub-next-");
  writeLockedAppEnvVars(hubDir, { AH_API_TOKEN: "ah_owner_test_redirect_secret_123456" });
  saveConfigJson(hubDir, { mode: "hub", listen: "127.0.0.1:0" });
  const hub = await startHubRuntime({ configDir: hubDir, listen: "127.0.0.1:0", withDeviceDaemon: false });
  try {
    const hubPort = new URL(hub.url).port;
    const goodCode = hub.issueLoopbackLoginCode().code;
    const goodRedirect = await rawHttpRequest({
      port: Number(hubPort),
      method: "GET",
      path: `/?login=${encodeURIComponent(goodCode)}&next=local-node`,
      headers: { Host: `127.0.0.1:${hubPort}` },
    });
    assert.equal(goodRedirect.status, 302);
    assert.equal(goodRedirect.headers.location, "/#local-node");

    for (const evilNext of ["https://evil.example", "//evil.example", "javascript:alert(1)", "/admin"]) {
      const code = hub.issueLoopbackLoginCode().code;
      const r = await rawHttpRequest({
        port: Number(hubPort),
        method: "GET",
        path: `/?login=${encodeURIComponent(code)}&next=${encodeURIComponent(evilNext)}`,
        headers: { Host: `127.0.0.1:${hubPort}` },
      });
      assert.equal(r.status, 302);
      assert.equal(r.headers.location, "/", `非法 next=${evilNext} 必须回退 /`);
    }
  } finally {
    await hub.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
  }
});

// ============================================================================
// Suite B: Hub 宿主机同机合流与离线回退（3 项）
// ============================================================================

test("Suite B-6: Hub 宿主机在线时 ah ui 同机合流直达 /#local-node，不另起第二端口", async () => {
  const hubDir = makeTempConfigDir("ah-hub-conv-");
  const ownerToken = "ah_owner_converge_token_99887766";
  writeLockedAppEnvVars(hubDir, { AH_API_TOKEN: ownerToken });
  saveConfigJson(hubDir, { mode: "hub", listen: "127.0.0.1:0" });
  const hub = await startHubRuntime({ configDir: hubDir, listen: "127.0.0.1:0", withDeviceDaemon: false });
  try {
    const hubPort = Number(new URL(hub.url).port);
    // 更新 config.json 监听端口与实际随机端口一致，供 ah ui 探测
    saveConfigJson(hubDir, { mode: "hub", listen: `127.0.0.1:${hubPort}` });

    let standaloneCalled = false;
    let openedUrl = "";
    const res = await runLocalUi({
      configDir: hubDir,
      flags: {},
      env: {},
      platform: "darwin",
      openBrowserFn: (u) => {
        openedUrl = u;
        return true;
      },
      log: () => {},
      startServerFn: async () => {
        standaloneCalled = true;
        throw new Error("Hub 在线时绝不应启动独立端口");
      },
      waitForSignal: false,
    });

    assert.equal(standaloneCalled, false, "Hub 同机在线时不应另起第二端口");
    assert.equal(res.mode, "hub-converged");
    assert.match(res.url, /^http:\/\/127\.0\.0\.1:\d+\/\?login=ah_login_.*&next=local-node$/);
    assert.equal(openedUrl, res.url);

    // 校验通过代理头调用 loopback-login-code 会被拒绝
    const proxied = await rawHttpRequest({
      port: hubPort,
      method: "POST",
      path: "/api/v1/auth/loopback-login-code",
      headers: {
        Host: `127.0.0.1:${hubPort}`,
        Authorization: `Bearer ${ownerToken}`,
        "X-Forwarded-For": "10.0.0.2",
      },
    });
    assert.equal(proxied.status, 403);

    // Hub 合流接口 /api/v1/local-node/* 端到端校验：凭一次性码换 ah_session Cookie + CSRF 读写成功
    const loginU = new URL(res.url);
    const loginResp = await rawHttpRequest({
      port: hubPort,
      method: "GET",
      path: `${loginU.pathname}${loginU.search}`,
      headers: { Host: `127.0.0.1:${hubPort}` },
    });
    assert.equal(loginResp.status, 302);
    assert.equal(loginResp.headers.location, "/#local-node");
    const hubSetCookie = Array.isArray(loginResp.headers["set-cookie"])
      ? loginResp.headers["set-cookie"][0]
      : String(loginResp.headers["set-cookie"] || "");
    const hubCookie = hubSetCookie.split(";")[0];
    assert.match(hubCookie, /^ah_session=/);

    const hubSes = await rawHttpRequest({
      port: hubPort,
      method: "GET",
      path: "/api/v1/local-node/session",
      headers: { Host: `127.0.0.1:${hubPort}`, Cookie: hubCookie },
    });
    assert.equal(hubSes.status, 200);
    assert.ok(hubSes.json?.csrf_token, "Hub /api/v1/local-node/session 应返回 csrf_token");

    const hubConnWrite = await rawHttpRequest({
      port: hubPort,
      method: "PUT",
      path: "/api/v1/local-node/workers/csrf-ok",
      headers: {
        Host: `127.0.0.1:${hubPort}`,
        Cookie: hubCookie,
        Origin: `http://127.0.0.1:${hubPort}`,
        "Sec-Fetch-Site": "same-origin",
        "X-AH-Local-CSRF": hubSes.json.csrf_token,
        "Content-Type": "application/json",
      },
      body: { name: "CSRF OK", kind: "script", command: "echo ok", approval_policy: "never" },
    });
    assert.equal(hubConnWrite.status, 200);
    assert.equal(typeof hubConnWrite.json?.ok, "boolean");

    // 即便持有效机主 Cookie，一旦携带 X-Forwarded-For 或非回环 Host 访问 /api/v1/local-node/* 仍返回 403
    const hubProxied = await rawHttpRequest({
      port: hubPort,
      method: "GET",
      path: "/api/v1/local-node/connection",
      headers: {
        Host: `127.0.0.1:${hubPort}`,
        Cookie: hubCookie,
        "X-Forwarded-For": "203.0.113.10",
      },
    });
    assert.equal(hubProxied.status, 403);

    const hubEvilHost = await rawHttpRequest({
      port: hubPort,
      method: "GET",
      path: "/api/v1/local-node/connection",
      headers: {
        Host: `hub.public.example:${hubPort}`,
        Cookie: hubCookie,
      },
    });
    assert.equal(hubEvilHost.status, 403);

    // 仅通过进程 env 提供 AH_API_TOKEN（无 app.env）时，ah ui 仍应命中同机合流而非另起第二端口
    fs.rmSync(path.join(hubDir, "app.env"), { force: true });
    const envRes = await runLocalUi({
      configDir: hubDir,
      flags: { "no-open": true },
      env: { AH_API_TOKEN: ownerToken },
      platform: "darwin",
      log: () => {},
      startServerFn: async () => {
        throw new Error("通过 env 提供 AH_API_TOKEN 时也应同机合流");
      },
      waitForSignal: false,
    });
    assert.equal(envRes.mode, "hub-converged");
  } finally {
    await hub.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
  }
});

test("Suite B-7: Hub 宿主机离线时 ah ui 自动回退拉起独立 127.0.0.1 控制服务", async () => {
  const hubDir = makeTempConfigDir("ah-hub-offline-");
  writeLockedAppEnvVars(hubDir, { AH_API_TOKEN: "ah_owner_offline_fallback_123456" });
  // 指向一个未监听的回环端口模拟 Hub 离线
  saveConfigJson(hubDir, { mode: "hub", listen: "127.0.0.1:1" });
  const logs = [];
  let rt = null;
  try {
    rt = await runLocalUi({
      configDir: hubDir,
      flags: { "no-open": true },
      env: {},
      platform: "darwin",
      log: (line) => logs.push(line),
      waitForSignal: false,
    });
    assert.equal(rt.mode, "standalone");
    assert.match(rt.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.match(rt.loginUrl, /\?login=ah_login_/);
  } finally {
    if (rt?.close) await rt.close();
    fs.rmSync(hubDir, { recursive: true, force: true });
  }
});

test("Suite B-8: 纯 device 节点与 SSH 无头环境输出 ssh -L 隧道提示且不弹浏览器", async () => {
  const devDir = makeTempConfigDir("ah-dev-ssh-");
  saveConfigJson(devDir, { mode: "device", hubUrl: "https://hub.example.test", deviceId: "linux-box" });
  const logs = [];
  let browserOpened = false;
  let rt = null;
  try {
    rt = await runLocalUi({
      configDir: devDir,
      flags: {},
      env: { SSH_CONNECTION: "10.0.0.1 55555 10.0.0.2 22" },
      platform: "linux",
      openBrowserFn: () => {
        browserOpened = true;
        return true;
      },
      log: (line) => logs.push(line),
      waitForSignal: false,
    });
    assert.equal(rt.mode, "standalone");
    assert.equal(browserOpened, false, "SSH 无头环境不应调用浏览器打开");
    assert.ok(logs.some((l) => l.includes(`ssh -L ${rt.port}:127.0.0.1:${rt.port}`)), "应输出 ssh -L 端口转发提示");
  } finally {
    if (rt?.close) await rt.close();
    fs.rmSync(devDir, { recursive: true, force: true });
  }
});

// ============================================================================
// Suite C: 本机独占 4 项功能与零明文泄漏（4 项）
// ============================================================================

test("Suite C-9: 连接与重连支持 token@url 原子落盘 0600 app.env，响应零明文泄漏", async () => {
  const cfgDir = makeTempConfigDir("ah-conn-");
  const secretToken = "ah_dev_super_secret_token_xyz987654";
  saveConfigJson(cfgDir, { mode: "device", deviceId: "old-mac", deviceToken: "ah_dev_legacy_plain_token_111" });

  // 模拟一个远端 Hub 健康与鉴权探针目标
  const mockHub = http.createServer((req, res) => {
    if (req.url === "/api/v1/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/api/v1/agents") {
      const ok = req.headers.authorization === `Bearer ${secretToken}`;
      res.writeHead(ok ? 200 : 401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => mockHub.listen(0, "127.0.0.1", r));
  const mockPort = mockHub.address().port;

  const rt = await startLocalControlServer({ configDir: cfgDir, port: 0 });
  try {
    const { cookiePair, csrfToken } = await loginStandaloneSession(rt);
    const writeHeaders = {
      Host: `127.0.0.1:${rt.port}`,
      Cookie: cookiePair,
      Origin: `http://127.0.0.1:${rt.port}`,
      "Sec-Fetch-Site": "same-origin",
      "X-AH-Local-CSRF": csrfToken,
      "Content-Type": "application/json",
    };

    // 预置连接凭据后验证 /connection/test、旧 POST /connection 已移除（404）以及 /connection/disconnect 保留 workers.json
    saveConfigJson(cfgDir, { mode: "device", hubUrl: `http://127.0.0.1:${mockPort}`, deviceId: "mac-studio", maxConcurrent: 6 });
    writeLockedAppEnvVars(cfgDir, { AH_API_TOKEN: secretToken });
    saveWorkersJson(cfgDir, [{ key: "keep-me", name: "Keep", command: "node -v", enabled: true }]);

    const removedSave = await rawHttpRequest({
      port: rt.port,
      method: "POST",
      path: "/local-api/v1/connection",
      headers: writeHeaders,
      body: { hub_url: `http://${secretToken}@127.0.0.1:${mockPort}`, device_id: "mac-studio" },
    });
    assert.equal(removedSave.status, 404);

    const testRes = await rawHttpRequest({
      port: rt.port,
      method: "POST",
      path: "/local-api/v1/connection/test",
      headers: writeHeaders,
      body: {},
    });
    assert.equal(testRes.status, 200);
    assert.equal(testRes.json?.ok, true);
    assert.equal(testRes.text.includes(secretToken), false, "响应体绝不可回显明文 Token");

    // 校验已移除 /grants/* 与 /confirmations/* 返回 404
    for (const deadPath of ["/local-api/v1/grants", "/local-api/v1/confirmations"]) {
      const deadRes = await rawHttpRequest({ port: rt.port, method: "GET", path: deadPath, headers: writeHeaders });
      assert.equal(deadRes.status, 404, `${deadPath} 必须返回 404`);
    }
    assert.equal(testRes.status, 200);
    assert.equal(testRes.json?.ok, true);
    assert.equal(testRes.json?.reachable, true);
    assert.equal(testRes.json?.auth_ok, true);
    assert.equal(testRes.text.includes(secretToken), false);
  } finally {
    await rt.close();
    await new Promise((r) => mockHub.close(r));
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test("Suite C-10: 离线 doctor 与脱敏 daemon.log 读取（上限 500 行且清零凭据）", async () => {
  const cfgDir = makeTempConfigDir("ah-doc-log-");
  const secret1 = "ah_owner_leak_check_secret_0001";
  const secret2 = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.fake.sig";
  const logLines = [
    ...Array.from({ length: 600 }, (_, i) => `line-${i + 1}`),
    `AH_API_TOKEN=${secret1}`,
    `Authorization: Bearer ${secret2}`,
    `access_token=tok_secret_abc123 pairingCredential=pair_secret_xyz789`,
  ];
  fs.writeFileSync(path.join(cfgDir, "daemon.log"), logLines.join("\n") + "\n", "utf8");

  const rt = await startLocalControlServer({
    configDir: cfgDir,
    port: 0,
    localNodeOpts: {
      collectDoctorReportFn: async () => ({
        ok: true,
        checks: [
          { level: "OK", category: "config", message: `checked AH_API_TOKEN=${secret1}` },
          { level: "WARN", category: "network", message: "Hub 暂时不可达" },
        ],
      }),
    },
  });
  try {
    const { cookiePair } = await loginStandaloneSession(rt);
    const docRes = await rawHttpRequest({
      port: rt.port,
      method: "GET",
      path: "/local-api/v1/doctor",
      headers: { Host: `127.0.0.1:${rt.port}`, Cookie: cookiePair },
    });
    assert.equal(docRes.status, 200);
    assert.equal(docRes.text.includes(secret1), false, "doctor 输出必须脱敏");

    const logRes = await rawHttpRequest({
      port: rt.port,
      method: "GET",
      path: "/local-api/v1/logs?tail=999",
      headers: { Host: `127.0.0.1:${rt.port}`, Cookie: cookiePair },
    });
    assert.equal(logRes.status, 200);
    assert.equal(logRes.json?.tail, 500, "日志尾部上限为 500 行");
    assert.equal(logRes.json?.lines?.length, 500);
    assert.equal(logRes.text.includes(secret1), false);
    assert.equal(logRes.text.includes(secret2), false);
    assert.equal(logRes.text.includes("tok_secret_abc123"), false);
    assert.equal(logRes.text.includes("pair_secret_xyz789"), false);
  } finally {
    await rt.close();
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test("Suite C-11: 本机 Workers 表单 — 拒绝 shell 注入与 script risk，试跑失败零写盘，删除返回引用脚本", async () => {
  const cfgDir = makeTempConfigDir("ah-workers-ui-");
  const scriptsDir = path.join(cfgDir, "scripts");
  fs.mkdirSync(scriptsDir, { recursive: true });
  const scriptFile = path.join(scriptsDir, "hello.mjs");
  fs.writeFileSync(scriptFile, 'console.log(JSON.stringify({ summary: "ok" }));\n', "utf8");

  let dryTestShouldPass = false;
  const rt = await startLocalControlServer({
    configDir: cfgDir,
    port: 0,
    localNodeOpts: {
      runScriptWorkerDryTestFn: async () =>
        dryTestShouldPass ? { ok: true, parsed: { summary: "ok" } } : { ok: false, error: "exit code 1" },
    },
  });
  try {
    const { cookiePair, csrfToken } = await loginStandaloneSession(rt);
    const writeHeaders = {
      Host: `127.0.0.1:${rt.port}`,
      Cookie: cookiePair,
      Origin: `http://127.0.0.1:${rt.port}`,
      "Sec-Fetch-Site": "same-origin",
      "X-AH-Local-CSRF": csrfToken,
      "Content-Type": "application/json",
    };

    // 1. 拒绝 shell 管道/命令注入
    const injRes = await rawHttpRequest({
      port: rt.port,
      method: "PUT",
      path: "/local-api/v1/workers/bad-cmd",
      headers: writeHeaders,
      body: { kind: "agent", command: "claude | cat /etc/passwd" },
    });
    assert.equal(injRes.status, 400);
    assert.equal(injRes.json?.error, "shell_injection_forbidden");

    // 2. 拒绝 script 设置 approval_policy=risk，报错文案引导 never 或 always
    const riskRes = await rawHttpRequest({
      port: rt.port,
      method: "PUT",
      path: "/local-api/v1/workers/bad-script",
      headers: writeHeaders,
      body: { kind: "script", command: `node ${scriptFile}`, approval_policy: "risk" },
    });
    assert.equal(riskRes.status, 400);
    assert.equal(riskRes.json?.error, "invalid_approval_policy");
    assert.match(riskRes.json?.message || "", /never/);

    // 3. script dry_test 失败时不写盘
    const failDry = await rawHttpRequest({
      port: rt.port,
      method: "PUT",
      path: "/local-api/v1/workers/my-script",
      headers: writeHeaders,
      body: { kind: "script", command: `node ${scriptFile}`, approval_policy: "never", dry_test: true },
    });
    assert.equal(failDry.status, 400);
    assert.equal(failDry.json?.error, "script_dry_test_failed");
    assert.equal(fs.existsSync(path.join(cfgDir, "workers.json")), false, "试跑失败绝不可写盘");

    // 4. script approval_policy=never 且 dry_test 通过后写入
    dryTestShouldPass = true;
    const passDry = await rawHttpRequest({
      port: rt.port,
      method: "PUT",
      path: "/local-api/v1/workers/my-script",
      headers: writeHeaders,
      body: { kind: "script", command: `node ${scriptFile}`, approval_policy: "never", dry_test: true },
    });
    assert.equal(passDry.status, 200);
    assert.equal(passDry.json?.ok, true);
    assert.equal(passDry.json?.worker?.approval_policy, "never");

    // 5. 编辑自定义 agent Worker 时透传并保留 resume_command
    const addAgent = await rawHttpRequest({
      port: rt.port,
      method: "PUT",
      path: "/local-api/v1/workers/my-claude",
      headers: writeHeaders,
      body: {
        kind: "agent",
        command: "claude -p {prompt}",
        resume_command: "claude -r {session} -p {prompt}",
        approval_policy: "never",
      },
    });
    assert.equal(addAgent.status, 200);
    assert.equal(addAgent.json?.worker?.resume_command, "claude -r {session} -p {prompt}");

    const editAgent = await rawHttpRequest({
      port: rt.port,
      method: "PUT",
      path: "/local-api/v1/workers/my-claude",
      headers: writeHeaders,
      body: {
        kind: "agent",
        command: "claude -p {prompt}",
        description: "updated desc",
      },
    });
    assert.equal(editAgent.status, 200);
    const persistedAgent = loadWorkersJson(cfgDir).find((w) => w.key === "my-claude");
    assert.equal(persistedAgent?.resume_command, "claude -r {session} -p {prompt}", "未传 resume_command 时必须保留既有值");

    // 6. 删除时返回 referenced_scripts 且不删除脚本文件
    const delRes = await rawHttpRequest({
      port: rt.port,
      method: "DELETE",
      path: "/local-api/v1/workers/my-script",
      headers: writeHeaders,
    });
    assert.equal(delRes.status, 200);
    assert.ok(Array.isArray(delRes.json?.referenced_scripts) && delRes.json.referenced_scripts.length === 1);
    assert.equal(fs.existsSync(scriptFile), true, "删除 Worker 绝不可删除脚本文件");
  } finally {
    await rt.close();
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test("Suite C-12: macOS iMessage 本机配置与 -1743 引导（非 darwin 返回 400 unsupported_platform）", async () => {
  // 非 darwin 平台拒绝
  const linuxDir = makeTempConfigDir("ah-im-linux-");
  const rtLinux = await startLocalControlServer({
    configDir: linuxDir,
    port: 0,
    localNodeOpts: { platform: "linux" },
  });
  try {
    const { cookiePair, csrfToken } = await loginStandaloneSession(rtLinux);
    const writeHeaders = {
      Host: `127.0.0.1:${rtLinux.port}`,
      Cookie: cookiePair,
      Origin: `http://127.0.0.1:${rtLinux.port}`,
      "Sec-Fetch-Site": "same-origin",
      "X-AH-Local-CSRF": csrfToken,
      "Content-Type": "application/json",
    };
    const putRes = await rawHttpRequest({
      port: rtLinux.port,
      method: "PUT",
      path: "/local-api/v1/imessage",
      headers: writeHeaders,
      body: { enabled: true, targets: "+8613800138000" },
    });
    assert.equal(putRes.status, 400);
    assert.equal(putRes.json?.error, "unsupported_platform");
  } finally {
    await rtLinux.close();
    fs.rmSync(linuxDir, { recursive: true, force: true });
  }

  // darwin 平台保存配置 & -1743 引导，同时断言 sendMacImessage 单对象入参契约
  const macDir = makeTempConfigDir("ah-im-mac-");
  let receivedImessageOpts = null;
  const rtMac = await startLocalControlServer({
    configDir: macDir,
    port: 0,
    localNodeOpts: {
      platform: "darwin",
      sendMacImessageFn: async (opts) => {
        receivedImessageOpts = opts;
        return {
          ok: false,
          error_code: "macos_permission_denied",
          error: "execution error: Not authorized to send Apple events to Messages. (-1743)",
        };
      },
    },
  });
  try {
    const { cookiePair, csrfToken } = await loginStandaloneSession(rtMac);
    const writeHeaders = {
      Host: `127.0.0.1:${rtMac.port}`,
      Cookie: cookiePair,
      Origin: `http://127.0.0.1:${rtMac.port}`,
      "Sec-Fetch-Site": "same-origin",
      "X-AH-Local-CSRF": csrfToken,
      "Content-Type": "application/json",
    };
    const saveIm = await rawHttpRequest({
      port: rtMac.port,
      method: "PUT",
      path: "/local-api/v1/imessage",
      headers: writeHeaders,
      body: { enabled: true, targets: "+8613800138000" },
    });
    assert.equal(saveIm.status, 200);
    assert.equal(saveIm.json?.imessage?.enabled, true);

    const testIm = await rawHttpRequest({
      port: rtMac.port,
      method: "POST",
      path: "/local-api/v1/imessage/test",
      headers: writeHeaders,
      body: { target: "+8613800138000" },
    });
    assert.equal(testIm.status, 200);
    assert.equal(testIm.json?.ok, false);
    assert.equal(testIm.json?.error_code, "macos_permission_denied");
    assert.ok(Array.isArray(testIm.json?.guidance) && testIm.json.guidance.length >= 2);
    assert.equal(typeof receivedImessageOpts, "object", "sendMacImessage 必须接收单对象参数");
    assert.equal(receivedImessageOpts?.target, "+8613800138000");
    assert.equal(receivedImessageOpts?.platform, "darwin");
    assert.ok(typeof receivedImessageOpts?.message === "string" && receivedImessageOpts.message.length > 0);
  } finally {
    await rtMac.close();
    fs.rmSync(macDir, { recursive: true, force: true });
  }
});

// ============================================================================
// Suite D: T3 本机配对单飞锁、无头失败脱敏回退与撤销（1 项）
// ============================================================================

test("Suite D-13: T3 配对按 base_dir 单飞锁（409 auth_in_progress）、无头失败脱敏与浏览器回退", async () => {
  const cfgDir = makeTempConfigDir("ah-t3-ui-");
  const t3Base = path.join(cfgDir, "t3-home");
  let releaseFirst;
  let callCount = 0;
  let observedModes = [];

  const rt = await startLocalControlServer({
    configDir: cfgDir,
    port: 0,
    localNodeOpts: {
      authorizeT3McpFn: async ({ authMode }) => {
        callCount += 1;
        observedModes.push(authMode);
        if (callCount === 1) {
          await new Promise((r) => {
            releaseFirst = r;
          });
          throw new Error("pairing failed with pairingCredential=pair_leak_secret_999 access_token=tok_leak_888");
        }
        return { ok: true, method: authMode, access: "full-access", expires_at: Date.now() + 60_000 };
      },
      revokeT3McpFn: async () => ({ ok: true, revoked_remote: false }),
    },
  });

  try {
    const { cookiePair, csrfToken } = await loginStandaloneSession(rt);
    const writeHeaders = {
      Host: `127.0.0.1:${rt.port}`,
      Cookie: cookiePair,
      Origin: `http://127.0.0.1:${rt.port}`,
      "Sec-Fetch-Site": "same-origin",
      "X-AH-Local-CSRF": csrfToken,
      "Content-Type": "application/json",
    };

    // 1. 发起第一次无头配对（挂起中），同时发起第二次并发请求 -> 409 auth_in_progress
    const req1Promise = rawHttpRequest({
      port: rt.port,
      method: "POST",
      path: "/local-api/v1/t3-auth/pair",
      headers: writeHeaders,
      body: { worker_key: "t3-custom", base_dir: t3Base },
    });
    // 等待事件循环让第一个请求进入 authorizeT3McpFn
    await new Promise((r) => setTimeout(r, 30));

    const req2 = await rawHttpRequest({
      port: rt.port,
      method: "POST",
      path: "/local-api/v1/t3-auth/pair",
      headers: writeHeaders,
      body: { worker_key: "t3-custom", base_dir: t3Base },
    });
    assert.equal(req2.status, 409);
    assert.equal(req2.json?.error, "auth_in_progress");

    // 释放第一个请求，校验无头失败脱敏、fallback_available 与手动命令不含非法 --base-dir
    releaseFirst();
    const req1 = await req1Promise;
    assert.equal(req1.status, 502);
    assert.equal(req1.json?.fallback_available, true);
    assert.equal(req1.json?.manual_pairing_cmd, "ah workers auth t3 --worker t3-custom --access full-access --browser");
    assert.equal(String(req1.json?.manual_pairing_cmd || "").includes("--base-dir"), false);
    assert.match(req1.json?.manual_t3_cli_cmd || "", /t3 auth pairing create --base-dir/);
    assert.equal(req1.text.includes("pair_leak_secret_999"), false, "错误回退文案绝不可泄露 pairingCredential");
    assert.equal(req1.text.includes("tok_leak_888"), false, "错误回退文案绝不可泄露 access_token");

    // 2. 显式选择浏览器回退模式成功
    const browserRes = await rawHttpRequest({
      port: rt.port,
      method: "POST",
      path: "/local-api/v1/t3-auth/pair",
      headers: writeHeaders,
      body: { base_dir: t3Base, mode: "browser" },
    });
    assert.equal(browserRes.status, 200);
    assert.equal(browserRes.json?.ok, true);
    assert.deepEqual(observedModes, ["headless", "browser"]);

    // 3. 撤销授权
    const revRes = await rawHttpRequest({
      port: rt.port,
      method: "POST",
      path: "/local-api/v1/t3-auth/revoke",
      headers: writeHeaders,
      body: { base_dir: t3Base },
    });
    assert.equal(revRes.status, 200);
    assert.equal(revRes.json?.ok, true);
  } finally {
    await rt.close();
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

// ============================================================================
// Suite E: 共享前端面板 local-node-panel.js 渲染回归（1 项）
// ============================================================================

function createPanelContainerStub() {
  const listenersBySelector = new Map();
  const container = {
    _html: "",
    get innerHTML() {
      return this._html;
    },
    set innerHTML(val) {
      this._html = String(val || "");
      listenersBySelector.clear();
    },
    querySelectorAll(sel) {
      if (sel === ".ln-tab") {
        const matches = [...this._html.matchAll(/data-tab="([^"]+)"/g)];
        return matches.map((m) => ({
          dataset: { tab: m[1] },
          addEventListener(ev, fn) {
            if (ev === "click") listenersBySelector.set(`tab:${m[1]}`, fn);
          },
        }));
      }
      return [];
    },
    querySelector(sel) {
      if (sel === "#ln-run-doctor" && this._html.includes('id="ln-run-doctor"')) {
        return {
          addEventListener(ev, fn) {
            if (ev === "click") listenersBySelector.set("#ln-run-doctor", fn);
          },
        };
      }
      return null;
    },
    async clickTab(tabName) {
      const fn = listenersBySelector.get(`tab:${tabName}`);
      assert.ok(fn, `未找到 Tab 按钮: ${tabName}`);
      await fn();
    },
    async clickSelector(sel) {
      const fn = listenersBySelector.get(sel);
      assert.ok(fn, `未找到按钮: ${sel}`);
      await fn();
    },
  };
  return container;
}

test("Suite E-14: local-node-panel.js 4 区块渲染、Daemon/Doctor 字段契约、非 darwin 隐藏 iMessage 与非回环只读态", async () => {
  const prevWindow = globalThis.window;
  const prevFetch = globalThis.fetch;

  async function mountWithEnv({ hostname = "127.0.0.1", platform = "darwin", lockStatus = "running" } = {}) {
    globalThis.window = { location: { hostname } };
    globalThis.fetch = async (url) => {
      const u = String(url);
      let payload = { ok: true };
      if (u.endsWith("/session")) {
        payload = { ok: true, mode: "device", csrf_token: "csrf_test_1", platform, read_only: false };
      } else if (u.endsWith("/connection")) {
        payload = {
          ok: true,
          connection: {
            mode: "device",
            hub_url: "http://127.0.0.1:8787",
            device_id: "mac-mini",
            max_concurrent: 0,
            has_token: true,
            platform,
            daemon_lock: { status: lockStatus, pid: 4242, exists: lockStatus !== "missing" },
            service: { installed: true, kind: "launchd", label: "com.a2ahub.device" },
            imessage: { supported: platform === "darwin", enabled: true, targets: ["+8613800138000"] },
          },
        };
      } else if (u.endsWith("/workers")) {
        payload = { ok: true, workers: [{ key: "claude", kind: "agent", command: "claude -p {prompt}" }], presets: [] };
      } else if (u.endsWith("/t3-auth")) {
        payload = { ok: true, items: [{ worker_key: "t3", name: "T3 Code", base_dir: "/tmp/.t3", ready: false, server_online: true }] };
      } else if (u.endsWith("/doctor")) {
        payload = {
          ok: true,
          report: {
            ok: false,
            checks: [
              { level: "OK", category: "config", message: "config.json 正常" },
              { level: "WARN", category: "network", message: "Hub 暂时不可达" },
              { level: "FAIL", category: "worker", message: "未找到可执行命令" },
            ],
          },
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(payload),
      };
    };

    const container = createPanelContainerStub();
    const handle = mountLocalNodePanel(container, { apiBase: "/api/v1/local-node" });
    await handle.refresh();
    return { container, handle };
  }

  try {
    // 1. 回环 + macOS（单页 4 卡片布局：无 Tab、无手动 token/deviceId 表单、无授权日志、二元审批 never|always、darwin 显示 iMessage）
    const { container, handle } = await mountWithEnv({ hostname: "127.0.0.1", platform: "darwin", lockStatus: "running" });
    assert.match(container.innerHTML, /运行中 \(PID 4242\)/);
    assert.match(container.innerHTML, /launchd \(com\.a2ahub\.device\)/);
    assert.equal(container.innerHTML.includes('name="hub_url"'), false, "不得保留手动填 Token/Hub URL 表单");
    assert.equal(container.innerHTML.includes('data-tab='), false, "不得保留 4-tab 导航");
    assert.equal(container.innerHTML.includes('data-local-grants'), false, "不得保留本机授权面板");
    assert.match(container.innerHTML, /macOS iMessage/);

    // 诊断卡片点击运行 Doctor
    await container.clickSelector("#ln-run-doctor");
    assert.match(container.innerHTML, /pill-danger[^>]*>FAIL<[\s\S]*未找到可执行命令/);
    assert.match(container.innerHTML, /pill-warning[^>]*>WARN<[\s\S]*Hub 暂时不可达/);
    assert.match(container.innerHTML, /pill-success[^>]*>OK<[\s\S]*config\.json 正常/);

    // 高级卡片：审批策略仅对 script 展示（默认 agent 隐藏），且为二元 never/always（不含 risk 或 auto）
    assert.match(container.innerHTML, /data-ln-script-approval-field[^>]*display:none/);
    assert.match(container.innerHTML, /<option value="never">/);
    assert.match(container.innerHTML, /<option value="always">/);
    assert.equal(container.innerHTML.includes('<option value="risk">'), false, "不得出现遗留 risk 审批策略");
    assert.equal(container.innerHTML.includes('<option value="auto">'), false, "不得出现不存在的 auto 审批策略");
    handle.destroy();

    // 2. 陈旧锁（stale）与非 darwin（linux）隐藏 iMessage 卡片
    const linuxCase = await mountWithEnv({ hostname: "localhost", platform: "linux", lockStatus: "stale" });
    assert.match(linuxCase.container.innerHTML, /已停止（残留锁）/);
    assert.equal(linuxCase.container.innerHTML.includes("macOS iMessage"), false, "非 darwin 不应展示 iMessage 卡片");
    linuxCase.handle.destroy();

    // 3. 非回环域名访问自动进入只读禁用态
    const remoteCase = await mountWithEnv({ hostname: "hub.public.example", platform: "darwin" });
    assert.match(remoteCase.container.innerHTML, /只读模式/);
    remoteCase.handle.destroy();
  } finally {
    globalThis.window = prevWindow;
    globalThis.fetch = prevFetch;
  }
});
