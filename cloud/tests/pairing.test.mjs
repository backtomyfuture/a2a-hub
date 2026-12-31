import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createPairRateLimiter, handlePair, isCloudDevicesEnabled } from "../pair.mjs";
import {
  assertSafePairConfigDir,
  resolvePairConfigDir,
  runPairJoin,
  validatePairJoinUrl,
} from "../../src/cli/pair.mjs";
import { loadConfigJson } from "../../src/core/config.mjs";
import { startHubRuntime } from "../../src/core/hub-runtime.mjs";
import { buildAgentOnboardingPrompt, buildDeviceJoinCommands } from "../../src/templates/index.mjs";
import { buildMusePairPromptEn } from "../../src/templates/en.mjs";
import { buildHostedMuseJoinCommand, buildHostedMusePrompt, hostedMuseConfigDir } from "../../src/web/hosted-pair.js";
import { buildPairPrompt as buildMusePairPromptZh } from "../../src/templates/platforms/muse.mjs";

const AH_BIN = fileURLToPath(new URL("../../bin/ah.mjs", import.meta.url));

function createTempDir(prefix = "ah-cloud-pair-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function captureIo() {
  const logs = [];
  const errors = [];
  return {
    logs,
    errors,
    io: {
      log(...args) { logs.push(args.map(String).join(" ")); },
      error(...args) { errors.push(args.map(String).join(" ")); },
    },
  };
}

// 构造双租户模拟云网关：同一平台 platform.db + 两个隔离租户运行时 + 各自独立的机主 Cookie / CSRF 会话。
async function startDualTenantPairHarness({ env = {}, minPollIntervalMs = 0, ttlMs = 60_000, nowRef = { value: Date.now() } } = {}) {
  const rootDir = createTempDir("ah-dual-pair-");
  const platformDbPath = path.join(rootDir, "platform.db");
  const platformDb = new DatabaseSync(platformDbPath);

  const dirA = path.join(rootDir, "tenant-a");
  const dirB = path.join(rootDir, "tenant-b");
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });

  const rtA = await startHubRuntime({
    configDir: dirA,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_a_internal", AH_NOTIFY_ON: "off" },
    withDeviceDaemon: false,
  });
  const rtB = await startHubRuntime({
    configDir: dirB,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "owner_b_internal", AH_NOTIFY_ON: "off" },
    withDeviceDaemon: false,
  });

  const rateLimiter = createPairRateLimiter({ minPollGapMs: minPollIntervalMs });

  const makeTenantServer = (tenantId, slug, runtime, ownerCookie, csrfToken) => {
    const server = http.createServer(async (req, res) => {
      const origin = `http://127.0.0.1:${server.address().port}`;
      const tenant = { id: tenantId, slug, state: "active", origin };
      const resolveOwner = async (r) => {
        const cookie = String(r.headers.cookie || "");
        if (cookie.includes(`__Host-ah_sess=${ownerCookie}`)) {
          return {
            id: "owner",
            kind: "owner",
            authenticated: true,
            viaCookie: true,
            csrfToken,
          };
        }
        return null;
      };

      const handled = await handlePair({
        req,
        res,
        db: platformDb,
        tenant,
        runtime,
        resolveOwner,
        env,
        now: () => nowRef.value,
        ttlMs,
        pollIntervalSec: 1,
        minPollIntervalMs,
        rateLimiter,
      });
      if (handled) return;

      // 将业务 API 转发到对应租户的真实 Hub HTTP 网关，验证签发后的凭据可真实注册与调接口
      const targetUrl = `${runtime.url}${req.url}`;
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const bodyBuf = chunks.length ? Buffer.concat(chunks) : undefined;
      const fwdHeaders = { ...req.headers };
      delete fwdHeaders.host;
      const upstream = await fetch(targetUrl, {
        method: req.method,
        headers: fwdHeaders,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : bodyBuf,
      });
      const respBuf = Buffer.from(await upstream.arrayBuffer());
      const outHeaders = {};
      upstream.headers.forEach((v, k) => {
        if (k.toLowerCase() !== "transfer-encoding") outHeaders[k] = v;
      });
      res.writeHead(upstream.status, outHeaders);
      res.end(respBuf);
    });
    return server;
  };

  const csrfA = `csrf_a_${crypto.randomBytes(8).toString("hex")}`;
  const csrfB = `csrf_b_${crypto.randomBytes(8).toString("hex")}`;
  const cookieA = `sess_a_${crypto.randomBytes(8).toString("hex")}`;
  const cookieB = `sess_b_${crypto.randomBytes(8).toString("hex")}`;

  const srvA = makeTenantServer("ten_a", "alice", rtA, cookieA, csrfA);
  const srvB = makeTenantServer("ten_b", "bob", rtB, cookieB, csrfB);

  await Promise.all([
    new Promise((r) => srvA.listen(0, "127.0.0.1", r)),
    new Promise((r) => srvB.listen(0, "127.0.0.1", r)),
  ]);

  const urlA = `http://127.0.0.1:${srvA.address().port}`;
  const urlB = `http://127.0.0.1:${srvB.address().port}`;

  return {
    rootDir,
    platformDb,
    rateLimiter,
    nowRef,
    tenantA: { id: "ten_a", slug: "alice", url: urlA, runtime: rtA, cookie: `__Host-ah_sess=${cookieA}`, csrf: csrfA },
    tenantB: { id: "ten_b", slug: "bob", url: urlB, runtime: rtB, cookie: `__Host-ah_sess=${cookieB}`, csrf: csrfB },
    async close() {
      await Promise.all([
        new Promise((r) => srvA.close(() => r())),
        new Promise((r) => srvB.close(() => r())),
      ]);
      await rtA.stop();
      await rtB.stop();
      platformDb.close();
      fs.rmSync(rootDir, { recursive: true, force: true });
    },
  };
}

test("PR09 Pairing: Muse VM 完整配对、核对 UI、CSRF/Origin 守卫、跨户隔离与 0600 落盘", async () => {
  const harness = await startDualTenantPairHarness();
  const museHome = createTempDir("ah-muse-home-");
  try {
    const { tenantA, tenantB, platformDb } = harness;

    // 1. 未登录访问 /_cloud/pair -> 303 重定向至 /_cloud/login（不渲染核对页）
    const unauthPage = await fetch(`${tenantA.url}/_cloud/pair`, { redirect: "manual" });
    assert.equal(unauthPage.status, 303);
    assert.equal(unauthPage.headers.get("location"), "/_cloud/login?next=%2F_cloud%2Fpair");

    // 2. 已登录机主访问 /_cloud/pair -> 中英文核对页，带严格安全头
    const zhPage = await fetch(`${tenantA.url}/_cloud/pair`, {
      headers: { Cookie: tenantA.cookie, Accept: "text/html" },
    });
    assert.equal(zhPage.status, 200);
    assert.equal(zhPage.headers.get("cache-control"), "no-store");
    assert.equal(zhPage.headers.get("referrer-policy"), "no-referrer");
    assert.equal(zhPage.headers.get("x-frame-options"), "DENY");
    const zhHtml = await zhPage.text();
    assert.ok(zhHtml.includes("核对配对短码"));
    assert.ok(zhHtml.includes(tenantA.csrf));

    const enPage = await fetch(`${tenantA.url}/_cloud/pair?lang=en`, {
      headers: { Cookie: tenantA.cookie, Accept: "text/html" },
    });
    assert.equal(enPage.status, 200);
    const enHtml = await enPage.text();
    assert.ok(enHtml.includes("Verify Pairing Code"));
    assert.equal(/[\u4e00-\u9fff]/.test(enHtml), false, "英文核对页不应泄漏中文");

    // 3. Muse VM 发起 runPairJoin（PKCE 风格，本地私有随机值不离开本机直到兑换）
    const ioCap = captureIo();
    let pendingInfo = null;
    const pairResult = await runPairJoin({
      joinUrl: tenantA.url,
      kind: "agent",
      nodeId: "muse",
      agentRole: "leader",
      homeDir: museHome,
      skipSkill: true,
      io: ioCap.io,
      sleepFn: async () => {},
      onPending: async (info) => {
        pendingInfo = info;
        // 验证待确认时终端输出仅含短码与固定核对地址，绝不含任何长期令牌或 secret
        const printed = ioCap.logs.join("\n");
        assert.ok(printed.includes(info.userCode));
        assert.ok(printed.includes(`${tenantA.url}/_cloud/pair`));
        assert.equal(printed.includes("ah_ag_"), false);

        // 跨户查询：乙机主用甲的短码查询必须 404
        const crossLookup = await fetch(`${tenantB.url}/_cloud/pair/lookup?code=${encodeURIComponent(info.userCode)}`, {
          headers: { Cookie: tenantB.cookie },
        });
        assert.equal(crossLookup.status, 404);

        // 跨户确认：乙机主尝试确认甲的 pair_id 必须 404
        const crossConfirm = await fetch(`${tenantB.url}/_cloud/pair/confirm`, {
          method: "POST",
          headers: {
            Cookie: tenantB.cookie,
            Origin: tenantB.url,
            "X-AH-CSRF": tenantB.csrf,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ pair_id: info.pairId, user_code: info.userCode, action: "approve" }),
        });
        assert.equal(crossConfirm.status, 404);

        // 甲机主正常查询短码：返回角色与元数据，绝不返回 secret_hash 或 token
        const lookupRes = await fetch(`${tenantA.url}/_cloud/pair/lookup?code=${encodeURIComponent(info.userCode)}`, {
          headers: { Cookie: tenantA.cookie },
        });
        assert.equal(lookupRes.status, 200);
        const lookupJson = await lookupRes.json();
        assert.equal(lookupJson.ok, true);
        assert.equal(lookupJson.pair.node_id, "muse");
        assert.equal(lookupJson.pair.role, "leader");
        assert.equal(lookupJson.pair.secret_hash, undefined);
        assert.equal(lookupJson.pair.machine_secret, undefined);
        assert.equal(lookupJson.pair.token, undefined);

        // CSRF / Origin 守卫负例
        const noOrigin = await fetch(`${tenantA.url}/_cloud/pair/confirm`, {
          method: "POST",
          headers: { Cookie: tenantA.cookie, "X-AH-CSRF": tenantA.csrf, "Content-Type": "application/json" },
          body: JSON.stringify({ pair_id: info.pairId }),
        });
        assert.equal(noOrigin.status, 403);
        assert.equal((await noOrigin.json()).error, "invalid_origin");

        const badOrigin = await fetch(`${tenantA.url}/_cloud/pair/confirm`, {
          method: "POST",
          headers: {
            Cookie: tenantA.cookie,
            Origin: "https://evil.example",
            "X-AH-CSRF": tenantA.csrf,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ pair_id: info.pairId }),
        });
        assert.equal(badOrigin.status, 403);

        const badCsrf = await fetch(`${tenantA.url}/_cloud/pair/confirm`, {
          method: "POST",
          headers: {
            Cookie: tenantA.cookie,
            Origin: tenantA.url,
            "X-AH-CSRF": "wrong_csrf",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ pair_id: info.pairId }),
        });
        assert.equal(badCsrf.status, 403);
        assert.equal((await badCsrf.json()).error, "invalid_csrf");

        // 确认阶段禁止篡改角色
        const roleTamper = await fetch(`${tenantA.url}/_cloud/pair/confirm`, {
          method: "POST",
          headers: {
            Cookie: tenantA.cookie,
            Origin: tenantA.url,
            "X-AH-CSRF": tenantA.csrf,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ pair_id: info.pairId, role: "worker" }),
        });
        assert.equal(roleTamper.status, 409);
        assert.equal((await roleTamper.json()).error, "role_change_forbidden");

        // 甲机主合法确认：绝不向浏览器回传长期令牌
        const okConfirm = await fetch(`${tenantA.url}/_cloud/pair/confirm`, {
          method: "POST",
          headers: {
            Cookie: tenantA.cookie,
            Origin: tenantA.url,
            "X-AH-CSRF": tenantA.csrf,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            pair_id: info.pairId,
            user_code: info.userCode,
            action: "approve",
            expected_role: "leader",
            expected_node_id: "muse",
            expected_kind: "agent",
          }),
        });
        assert.equal(okConfirm.status, 200);
        const okJson = await okConfirm.json();
        assert.equal(okJson.ok, true);
        assert.equal(okJson.status, "confirmed");
        assert.equal(okJson.token, undefined, "确认接口绝不能向网页返回令牌");
      },
    });

    assert.ok(pendingInfo);
    assert.equal(pairResult.kind, "agent");
    assert.equal(pairResult.nodeId, "muse");
    assert.equal(pairResult.role, "leader");
    assert.ok(pairResult.configDir.startsWith(path.join(museHome, ".a2a-hub-hosted")));

    // 校验 runAgentSetup 落盘结果与 0600 凭据文件
    const savedCfg = loadConfigJson(pairResult.configDir);
    assert.equal(savedCfg.mode, "agent");
    assert.equal(savedCfg.agentId, "muse");
    assert.equal(savedCfg.agentRole, "leader");
    assert.equal(savedCfg.hosted, true);
    assert.ok(savedCfg.tokenFile && fs.existsSync(savedCfg.tokenFile));
    const modeBits = fs.statSync(savedCfg.tokenFile).mode & 0o777;
    assert.equal(modeBits, 0o600, "agent.token 必须严格 0600 权限");
    const savedTok = fs.readFileSync(savedCfg.tokenFile, "utf8").trim();
    assert.ok(savedTok.startsWith("ah_ag_"));
    assert.equal(ioCap.logs.join("\n").includes(savedTok), false, "CLI 输出日志不得泄漏换回的长期令牌");

    // 校验签发的令牌在租户 A 有效且已上线，在租户 B 无效
    const checkA = await fetch(`${tenantA.url}/api/v1/agents/muse/check`, {
      headers: { Authorization: `Bearer ${savedTok}` },
    });
    assert.equal(checkA.status, 200);
    const checkB = await fetch(`${tenantB.url}/api/v1/agents/muse/check`, {
      headers: { Authorization: `Bearer ${savedTok}` },
    });
    assert.equal(checkB.status, 401);

    // 校验平台库与租户幂等表均未落盘明文令牌
    const dbRow = platformDb.prepare("SELECT * FROM cloud_pair_sessions WHERE id = ?").get(pendingInfo.pairId);
    assert.equal(dbRow.status, "exchanged");
    assert.equal(JSON.stringify(dbRow).includes(savedTok), false);
    const idem = tenantA.runtime.store.getIdempotency("cloud_pair_exchange", pendingInfo.pairId);
    assert.ok(idem);
    assert.equal(JSON.stringify(idem).includes(savedTok), false, "租户幂等记录绝不能存明文令牌");

    // 已有 leader muse 拒绝通过配对改角色为 worker
    const roleDowngrade = await fetch(`${tenantA.url}/_cloud/pair/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "agent", platform: "muse", node_id: "muse", role: "worker" }),
    });
    assert.equal(roleDowngrade.status, 409);
    assert.equal((await roleDowngrade.json()).error, "role_change_forbidden");
  } finally {
    await harness.close();
    fs.rmSync(museHome, { recursive: true, force: true });
  }
});

test("PR09 Pairing Security: 并发抢兑仅 1 次成功、202 待确认、429 限频、410 过期/拒绝与错密钥锁死", async () => {
  const nowRef = { value: Date.now() };
  const harness = await startDualTenantPairHarness({ minPollIntervalMs: 0, ttlMs: 30_000, nowRef });
  try {
    const { tenantA } = harness;

    // 1. 并发抢兑：同一已确认 pair_id 同时发 8 个 exchange，仅允许 1 个 200，其余 7 个 410
    const s1 = await (
      await fetch(`${tenantA.url}/_cloud/pair/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "agent", platform: "muse", node_id: "muse-race", role: "leader" }),
      })
    ).json();
    assert.equal(s1.ok, true);
    assert.ok(s1.machine_secret);

    // 未确认前 exchange 返回 202
    const pendingEx = await fetch(`${tenantA.url}/_cloud/pair/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pair_id: s1.pair_id, machine_secret: s1.machine_secret }),
    });
    assert.equal(pendingEx.status, 202);

    // 确认
    const c1 = await fetch(`${tenantA.url}/_cloud/pair/confirm`, {
      method: "POST",
      headers: {
        Cookie: tenantA.cookie,
        Origin: tenantA.url,
        "X-AH-CSRF": tenantA.csrf,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ pair_id: s1.pair_id, action: "approve" }),
    });
    assert.equal(c1.status, 200);

    // 8 路并发抢兑
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        fetch(`${tenantA.url}/_cloud/pair/exchange`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ pair_id: s1.pair_id, machine_secret: s1.machine_secret }),
        }).then(async (r) => ({ status: r.status, body: await r.json() }))
      )
    );
    const winners = results.filter((r) => r.status === 200);
    const losers = results.filter((r) => r.status === 410);
    assert.equal(winners.length, 1, "并发抢兑只能有唯一胜出者");
    assert.equal(losers.length, 7, "其余并发抢兑必须返回 410");
    assert.ok(winners[0].body.token.startsWith("ah_ag_"));

    // 2. 机主拒绝后兑换返回 410
    const s2 = await (
      await fetch(`${tenantA.url}/_cloud/pair/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "agent", platform: "muse", node_id: "muse-deny", role: "worker" }),
      })
    ).json();
    const denyRes = await fetch(`${tenantA.url}/_cloud/pair/confirm`, {
      method: "POST",
      headers: {
        Cookie: tenantA.cookie,
        Origin: tenantA.url,
        "X-AH-CSRF": tenantA.csrf,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ pair_id: s2.pair_id, action: "cancel" }),
    });
    assert.equal(denyRes.status, 200);
    const denyEx = await fetch(`${tenantA.url}/_cloud/pair/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pair_id: s2.pair_id, machine_secret: s2.machine_secret }),
    });
    assert.equal(denyEx.status, 410);
    assert.equal((await denyEx.json()).error, "pair_canceled");

    // 3. 错误 machine_secret 连续 5 次自动锁定作废
    const s3 = await (
      await fetch(`${tenantA.url}/_cloud/pair/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "agent", platform: "muse", node_id: "muse-lock", role: "worker" }),
      })
    ).json();
    for (let i = 0; i < 5; i++) {
      const bad = await fetch(`${tenantA.url}/_cloud/pair/exchange`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pair_id: s3.pair_id, machine_secret: "wrong_secret" }),
      });
      assert.equal(bad.status, 401);
    }
    const locked = await fetch(`${tenantA.url}/_cloud/pair/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pair_id: s3.pair_id, machine_secret: s3.machine_secret }),
    });
    assert.equal(locked.status, 410);
    assert.equal((await locked.json()).error, "pair_canceled");

    // 4. 过期会话返回 410
    const s4 = await (
      await fetch(`${tenantA.url}/_cloud/pair/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "agent", platform: "muse", node_id: "muse-exp", role: "worker" }),
      })
    ).json();
    nowRef.value += 31_000;
    const expEx = await fetch(`${tenantA.url}/_cloud/pair/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pair_id: s4.pair_id, machine_secret: s4.machine_secret }),
    });
    assert.equal(expEx.status, 410);
    assert.equal((await expEx.json()).error, "pair_expired");

    // 5. 拒绝携带 EXEC_CONTROL_KEYS 与不支持的平台
    const execInject = await fetch(`${tenantA.url}/_cloud/pair/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "agent", platform: "muse", node_id: "muse-x", command: "rm -rf /" }),
    });
    assert.equal(execInject.status, 400);
    assert.equal((await execInject.json()).error, "exec_control_key_forbidden");

    const badPlat = await fetch(`${tenantA.url}/_cloud/pair/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "agent", platform: "gemini", node_id: "gem" }),
    });
    assert.equal(badPlat.status, 400);
    assert.equal((await badPlat.json()).error, "unsupported_pair_platform");
  } finally {
    await harness.close();
  }
});

test("PR09 Rate Limit: 高频轮询 exchange 返回 429 与 Retry-After", async () => {
  const harness = await startDualTenantPairHarness({ minPollIntervalMs: 5_000 });
  try {
    const { tenantA } = harness;
    const s = await (
      await fetch(`${tenantA.url}/_cloud/pair/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "agent", platform: "muse", node_id: "muse-rl", role: "leader" }),
      })
    ).json();
    const first = await fetch(`${tenantA.url}/_cloud/pair/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pair_id: s.pair_id, machine_secret: s.machine_secret }),
    });
    assert.equal(first.status, 202);
    const second = await fetch(`${tenantA.url}/_cloud/pair/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pair_id: s.pair_id, machine_secret: s.machine_secret }),
    });
    assert.equal(second.status, 429);
    assert.ok(Number(second.headers.get("retry-after")) >= 1);
    assert.equal((await second.json()).error, "rate_limited");
  } finally {
    await harness.close();
  }
});

test("PR13 Device Pairing Gate: 默认关闭电脑配对，仅 AH_CLOUD_ENABLE_DEVICES=1 放行并调用 runDeviceJoin", async () => {
  assert.equal(isCloudDevicesEnabled({}), false);
  assert.equal(isCloudDevicesEnabled({ AH_CLOUD_ENABLE_DEVICES: "0" }), false);
  assert.equal(isCloudDevicesEnabled({ AH_CLOUD_ENABLE_DEVICES: "1" }), true);

  // 1. 默认关闭
  const disabledHarness = await startDualTenantPairHarness({ env: {} });
  const tmpHome1 = createTempDir("ah-dev-home-off-");
  try {
    await assert.rejects(
      () =>
        runPairJoin({
          joinUrl: disabledHarness.tenantA.url,
          kind: "device",
          nodeId: "office-mac",
          homeDir: tmpHome1,
          skipSkill: true,
          io: captureIo().io,
        }),
      /AH_CLOUD_ENABLE_DEVICES=1/
    );
  } finally {
    await disabledHarness.close();
    fs.rmSync(tmpHome1, { recursive: true, force: true });
  }

  // 2. 显式开启 AH_CLOUD_ENABLE_DEVICES=1
  const enabledHarness = await startDualTenantPairHarness({ env: { AH_CLOUD_ENABLE_DEVICES: "1" } });
  const tmpHome2 = createTempDir("ah-dev-home-on-");
  try {
    const { tenantA } = enabledHarness;
    const res = await runPairJoin({
      joinUrl: tenantA.url,
      kind: "device",
      nodeId: "office-mac",
      homeDir: tmpHome2,
      skipSkill: true,
      sleepFn: async () => {},
      io: captureIo().io,
      onPending: async (info) => {
        assert.equal(info.kind, "device");
        const c = await fetch(`${tenantA.url}/_cloud/pair/confirm`, {
          method: "POST",
          headers: {
            Cookie: tenantA.cookie,
            Origin: tenantA.url,
            "X-AH-CSRF": tenantA.csrf,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            pair_id: info.pairId,
            user_code: info.userCode,
            action: "approve",
            expected_kind: "device",
            expected_node_id: "office-mac",
            expected_role: "device",
          }),
        });
        assert.equal(c.status, 200);
      },
    });

    assert.equal(res.kind, "device");
    assert.equal(res.nodeId, "office-mac");
    const cfg = loadConfigJson(res.configDir);
    assert.equal(cfg.mode, "device");
    assert.equal(cfg.deviceId, "office-mac");
    assert.equal(cfg.hosted, true);
    const devRow = tenantA.runtime.store.getDevice("office-mac");
    assert.ok(devRow && devRow.id === "office-mac");
  } finally {
    await enabledHarness.close();
    fs.rmSync(tmpHome2, { recursive: true, force: true });
  }
});

test("CLI Pairing Guard & Templates: 互斥参数、自托管目录保护与无长期口令模板（中英文）", async () => {
  assert.throws(() => validatePairJoinUrl("https://ah_tok_123@alice.hub.example"), /URL 内嵌令牌|embedded URL token/);
  assert.throws(() => validatePairJoinUrl("https://alice.hub.example/?token=abc"), /查询参数|query/);

  const tmp = createTempDir("ah-pair-guard-");
  try {
    // 禁止覆盖既有自托管 Hub 目录
    const hubDir = path.join(tmp, "self-hub");
    fs.mkdirSync(hubDir, { recursive: true });
    fs.writeFileSync(path.join(hubDir, "config.json"), JSON.stringify({ mode: "hub", listen: "127.0.0.1:8787" }));
    assert.throws(
      () => assertSafePairConfigDir(hubDir, { baseUrl: "https://alice.hub.example", kind: "agent", nodeId: "muse" }),
      /拒绝覆盖既有自托管 Hub/
    );

    // 禁止覆盖既有自托管 Device 目录
    const devDir = path.join(tmp, "self-dev");
    fs.mkdirSync(devDir, { recursive: true });
    fs.writeFileSync(path.join(devDir, "config.json"), JSON.stringify({ mode: "device", hubUrl: "http://127.0.0.1:8787", deviceId: "mac" }));
    assert.throws(
      () => assertSafePairConfigDir(devDir, { baseUrl: "https://alice.hub.example", kind: "agent", nodeId: "muse" }),
      /拒绝覆盖/
    );

    // 允许同一托管租户同节点重配，但拒绝跨租户覆写
    const hostedDir = resolvePairConfigDir({ baseUrl: "https://alice.hub.example", nodeId: "muse", kind: "agent", homeDir: tmp });
    fs.mkdirSync(hostedDir, { recursive: true });
    fs.writeFileSync(
      path.join(hostedDir, "config.json"),
      JSON.stringify({ mode: "agent", hosted: true, hubUrl: "https://alice.hub.example", agentId: "muse" })
    );
    assert.doesNotThrow(() =>
      assertSafePairConfigDir(hostedDir, { baseUrl: "https://alice.hub.example", kind: "agent", nodeId: "muse" })
    );
    assert.throws(
      () => assertSafePairConfigDir(hostedDir, { baseUrl: "https://bob.hub.example", kind: "agent", nodeId: "muse" }),
      /拒绝覆盖/
    );

    // bin/ah.mjs CLI 互斥校验：--pair 与 --token 一起使用必须直接拒绝
    // 子进程使用临时 HOME，且只指向回环关闭端口，守卫失效时也不会外联或触碰真实配置
    const runJoin = (...extra) =>
      spawnSync(
        process.execPath,
        [AH_BIN, "join", "http://127.0.0.1:1", "--pair", "--agent", "--node", "muse", ...extra],
        { encoding: "utf8", timeout: 30_000, env: { PATH: process.env.PATH, HOME: tmp, AH_HOME: path.join(tmp, "ah") } }
      );
    for (const extra of [["--token", "ah_ag_leak"], ["--token-file", path.join(tmp, "absent-token")]]) {
      const cliRes = runJoin(...extra);
      assert.notEqual(cliRes.status, 0);
      assert.match(cliRes.stderr, /互斥|cannot be combined/i);
    }
    const noToken = runJoin();
    assert.notEqual(noToken.status, 0);
    assert.doesNotMatch(noToken.stderr, /互斥|cannot be combined|MODULE_NOT_FOUND/i);

    // 无长期口令模板（中英文）：Muse 与受控电脑
    const museZh = buildMusePairPromptZh({ baseUrl: "https://alice.hub.example", agent: { id: "muse", role: "leader" } });
    assert.ok(museZh.includes('ah join "https://alice.hub.example" --pair --agent --node muse --agent-role leader'));
    assert.ok(museZh.includes("https://alice.hub.example/_cloud/pair"));
    assert.equal(museZh.includes("printf '%s'"), false);

    const museEn = buildMusePairPromptEn({ baseUrl: "https://alice.hub.example", agent: { id: "muse", role: "leader" } });
    assert.ok(museEn.includes('ah join "https://alice.hub.example" --pair --agent --node muse --agent-role leader'));
    assert.ok(museEn.includes("https://alice.hub.example/_cloud/pair"));
    const uiPath = hostedMuseConfigDir({ hubUrl: "https://alice.hub.example", nodeId: "muse" });
    assert.equal(path.join(tmp, uiPath), hostedDir);
    const webCmd = buildHostedMuseJoinCommand({ hubUrl: "https://alice.hub.example", nodeId: "muse" });
    const webPrompt = buildHostedMusePrompt({ hubUrl: "https://alice.hub.example", nodeId: "muse" });
    assert.ok(!webCmd.includes("--config"), "短命令使用 CLI 的隔离目录默认值");
    assert.ok(webPrompt.includes(`--config ~/${uiPath}`), "完整指令必须使用同一隔离目录");
    assert.ok(webPrompt.includes(`$HOME/${uiPath}/daemon.lock`));
    assert.ok(webPrompt.includes(`ah service --ensure --config "$HOME/${uiPath}"`));
    assert.equal(/[\u4e00-\u9fff]/.test(museEn), false);

    // buildAgentOnboardingPrompt 在 agent.hosted=true 时同样输出无长期口令指令，且不破坏自托管模式
    const hostedPromptZh = buildAgentOnboardingPrompt({
      hubUrl: "https://alice.hub.example",
      agent: { id: "muse", name: "Muse", role: "leader", platform: "muse", transport: "longpoll", hosted: true },
      token: "should_never_appear",
      locale: "zh-CN",
    });
    assert.equal(hostedPromptZh.includes("should_never_appear"), false);
    assert.ok(hostedPromptZh.includes("--pair --agent --node muse --agent-role leader"));

    const selfHostedPrompt = buildAgentOnboardingPrompt({
      hubUrl: "http://127.0.0.1:8787",
      agent: { id: "muse", name: "Muse", role: "leader", platform: "muse", transport: "longpoll" },
      token: "ah_ag_self_tok",
      locale: "zh-CN",
    });
    assert.ok(selfHostedPrompt.includes("ah_ag_self_tok"), "自托管模式必须保持原样");

    const devPairZh = buildDeviceJoinCommands({ hubUrl: "https://alice.hub.example", deviceId: "mac-mini", pair: true, locale: "zh-CN" });
    assert.ok(devPairZh.cli.includes('--pair --device mac-mini'));
    assert.equal(devPairZh.unix.includes("@"), false);
    assert.ok(devPairZh.assistant_prompt.includes("无长期口令"));

    const devPairEn = buildDeviceJoinCommands({ hubUrl: "https://alice.hub.example", deviceId: "mac-mini", pair: true, locale: "en" });
    assert.ok(devPairEn.cli.includes('--pair --device mac-mini'));
    assert.equal(/[\u4e00-\u9fff]/.test(devPairEn.assistant_prompt), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
