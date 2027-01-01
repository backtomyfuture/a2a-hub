// Issue #75 A1 正向集成与 CLI 测试：
// 1. 通用单 Hub 电脑短码配对完整生命周期：start -> 202 pending -> GET /pair 核对页 -> lookup -> confirm -> exchange -> DeviceDaemon 零工具接入 -> 单机撤销
// 2. SQLite meta 持久化跨 Hub 重启恢复
// 3. 拒绝、10 分钟默认过期与清理、并发单次兑换、同名冲突、限流、机主独占与回退开关（保留旧 token 接入）
// 4. 真实 `ah join URL --pair --device ID` CLI 子进程配对、独立配置目录零工具落盘、不覆盖旧配置、断线重试不重复注册

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import {
  assertSafePairConfigDir,
  resolvePairConfigDir,
  runDevicePairJoin,
} from "../src/cli/pair.mjs";
import {
  loadConfigJson,
  loadWorkersJson,
  readEnvFile,
  saveConfigJson,
  saveWorkersJson,
  writeLockedAppEnvVars,
} from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import {
  DEFAULT_PAIR_TTL_MS,
  PAIR_META_PREFIX,
  createPairRateLimiter,
  sha256Hex,
} from "../src/core/pair.mjs";
import { mkTmp, rmTmp, sha256 } from "./fixtures/pr1-test-helpers.mjs";

const AH_BIN = fileURLToPath(new URL("../bin/ah.mjs", import.meta.url));
const SILENT_LOGGER = { log() {}, info() {}, warn() {}, error() {}, debug() {} };

function makePairSecret() {
  const secret = crypto.randomBytes(32).toString("hex");
  return { secret, secretHash: sha256Hex(secret) };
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

async function waitUntil(predicate, { timeoutMs = 10_000, intervalMs = 25, label = "condition" } = {}) {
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

async function ownerLoginCookie(hubUrl, ownerToken) {
  const resp = await fetch(`${hubUrl}/api/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ token: ownerToken }),
  });
  assert.equal(resp.status, 200);
  const setCookie = resp.headers.get("set-cookie") || "";
  const match = /ah_session=([^;]+)/.exec(setCookie);
  assert.ok(match, "登录应签发 ah_session Cookie");
  return `ah_session=${match[1]}`;
}

test("A1 集成：完整配对生命周期、/pair 机主双语核对页、零工具上线与独立撤销", async () => {
  const tmp = mkTmp("ah-a1-lifecycle-");
  const hubDir = path.join(tmp, "hub");
  const legacyTokenDevDir = path.join(tmp, "legacy-dev");
  const ownerToken = "ah_owner_a1_lifecycle_token";

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: ownerToken, AH_NOTIFY_ON: "off" },
    withDeviceDaemon: false,
    logger: SILENT_LOGGER,
  });

  try {
    // 保留旧版 token 接入设备，验证新配对与旧设备并存互不影响
    const oldDevResp = await fetch(`${rt.url}/api/v1/devices`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ id: "legacy-box", name: "Legacy Box" }),
    });
    assert.equal(oldDevResp.status, 201);
    const oldDev = await oldDevResp.json();
    assert.ok(oldDev.token.startsWith("ah_dev_"));

    // 1. 未登录访问 /pair：浏览器拿到登录页（不含敏感信息），JSON 客户端拿到 401
    const unauthHtmlResp = await fetch(`${rt.url}/pair`, { headers: { Accept: "text/html" } });
    assert.equal(unauthHtmlResp.status, 200);
    assert.equal(unauthHtmlResp.headers.get("cache-control"), "no-store");
    assert.equal(unauthHtmlResp.headers.get("x-frame-options"), "DENY");
    assert.equal(unauthHtmlResp.headers.get("referrer-policy"), "no-referrer");
    const unauthHtml = await unauthHtmlResp.text();
    assert.ok(unauthHtml.includes('data-pair-login="1"'));
    assert.equal(unauthHtml.includes(ownerToken), false);

    const unauthJsonResp = await fetch(`${rt.url}/pair`, { headers: { Accept: "application/json" } });
    assert.equal(unauthJsonResp.status, 401);

    // 2. 机主 Cookie 登录并访问中英文 /pair 核对页
    const cookie = await ownerLoginCookie(rt.url, ownerToken);
    const zhPageResp = await fetch(`${rt.url}/pair`, {
      headers: { Cookie: cookie, Accept: "text/html" },
    });
    assert.equal(zhPageResp.status, 200);
    const zhHtml = await zhPageResp.text();
    assert.ok(zhHtml.includes('data-pair-page="1"'));
    assert.ok(zhHtml.includes("核对电脑配对短码"));
    assert.equal(zhHtml.includes(ownerToken), false);
    const csrfMatch = /const CSRF = "(ah_csrf_[^"]+)"/.exec(zhHtml);
    assert.ok(csrfMatch, "/pair 页面应注入派生 CSRF 令牌");
    const csrfToken = csrfMatch[1];

    const enPageResp = await fetch(`${rt.url}/pair?lang=en`, {
      headers: { Cookie: cookie, Accept: "text/html" },
    });
    assert.equal(enPageResp.status, 200);
    const enHtml = await enPageResp.text();
    assert.ok(enHtml.includes("Verify Device Pairing Code"));
    const enHtmlWithoutLangSwitch = enHtml.replace(/>中文<\/a>/g, ">ZH</a>");
    assert.equal(/[\u4e00-\u9fff]/.test(enHtmlWithoutLangSwitch), false, "英文核对页正文不应包含中文字符");

    // 3. 电脑发起 POST /api/v1/pair/start
    const { secret, secretHash } = makePairSecret();
    const startResp = await fetch(`${rt.url}/api/v1/pair/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        device_id: "office-mac",
        name: "Office Mac",
        secret_hash: secretHash,
        platform: "darwin",
      }),
    });
    assert.equal(startResp.status, 201);
    const started = await startResp.json();
    assert.equal(started.ok, true);
    assert.match(started.pair_id, /^pair_/);
    assert.match(started.user_code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    assert.equal(started.verification_url, `${rt.url}/pair`);
    assert.equal(started.expires_in, Math.round(DEFAULT_PAIR_TTL_MS / 1000));
    assert.equal(started.secret, undefined);
    assert.equal(started.token, undefined);

    // 4. 机主确认前兑换返回 202 pending
    const pendingEx = await fetch(`${rt.url}/api/v1/pair/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pair_id: started.pair_id, secret }),
    });
    assert.equal(pendingEx.status, 202);
    const pendingBody = await pendingEx.json();
    assert.equal(pendingBody.status, "pending");
    assert.equal(pendingBody.token, undefined);

    // 5. 机主按短码核对（大小写与无短横线均归一化），不暴露 secret_hash
    const normalizedInput = started.user_code.replace("-", "").toLowerCase();
    const lookupResp = await fetch(`${rt.url}/api/v1/pair/lookup?code=${encodeURIComponent(normalizedInput)}`, {
      headers: { Cookie: cookie, Accept: "application/json" },
    });
    assert.equal(lookupResp.status, 200);
    const lookupData = await lookupResp.json();
    assert.equal(lookupData.pair.device_id, "office-mac");
    assert.equal(lookupData.pair.name, "Office Mac");
    assert.equal(lookupData.pair.secret_hash, undefined);

    // 6. 机主通过 Cookie + Origin + CSRF 确认（非机主设备令牌应被拒绝）
    const nonOwnerConfirm = await fetch(`${rt.url}/api/v1/pair/confirm`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${oldDev.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ user_code: started.user_code }),
    });
    assert.equal(nonOwnerConfirm.status, 403);

    const confirmResp = await fetch(`${rt.url}/api/v1/pair/confirm`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: rt.url,
        "X-AH-CSRF": csrfToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ user_code: started.user_code }),
    });
    assert.equal(confirmResp.status, 200);
    const confirmData = await confirmResp.json();
    assert.equal(confirmData.status, "confirmed");
    assert.equal(confirmData.token, undefined);

    // 7. 原机器单次兑换长期设备凭据，并核验凭据真实可用且零工具同步不重复注册
    const exResp = await fetch(`${rt.url}/api/v1/pair/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pair_id: started.pair_id, secret }),
    });
    assert.equal(exResp.status, 200);
    const exchanged = await exResp.json();
    assert.equal(exchanged.ok, true);
    assert.equal(exchanged.device_id, "office-mac");
    assert.ok(exchanged.token.startsWith("ah_dev_"));

    // 再次兑换必被 410 拒绝
    const replayResp = await fetch(`${rt.url}/api/v1/pair/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pair_id: started.pair_id, secret }),
    });
    assert.equal(replayResp.status, 410);
    assert.equal((await replayResp.json()).error, "pair_already_exchanged");

    // 使用签发凭据执行两次 sync（模拟断线重连）-> 设备总数不变，该设备工具数为 0
    const devClient = new GatewayClient(rt.url, { token: exchanged.token });
    await devClient.syncDevice("office-mac", [], { platform: "darwin" });
    await devClient.syncDevice("office-mac", [], { platform: "darwin" });
    assert.equal(rt.store.listDevices().length, 2);
    assert.equal(rt.store.listAgents({ device_id: "office-mac" }).length, 0);

    // 8. 单独撤销新配对设备后其 token 立即失效，旧设备仍保持可用
    const delResp = await fetch(`${rt.url}/api/v1/devices/office-mac`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(delResp.status, 200);
    await assert.rejects(() => devClient.syncDevice("office-mac", []), (err) => err?.status === 401);

    const legacyClient = new GatewayClient(rt.url, { token: oldDev.token });
    const legacySync = await legacyClient.syncDevice("legacy-box", [], { platform: "linux" });
    assert.equal(legacySync.ok, true);
    assert.equal(fs.existsSync(legacyTokenDevDir), false);
  } finally {
    await rt.stop();
    rmTmp(tmp);
  }
});

test("A1 持久化：配对会话落在 SQLite meta 表，Hub 重启后仍可确认并单次兑换", async () => {
  const tmp = mkTmp("ah-a1-restart-");
  const hubDir = path.join(tmp, "hub");
  const ownerToken = "ah_owner_a1_restart";
  const { secret, secretHash } = makePairSecret();

  let started;
  const rt1 = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: ownerToken, AH_NOTIFY_ON: "off" },
    withDeviceDaemon: false,
    logger: SILENT_LOGGER,
  });
  try {
    const startResp = await fetch(`${rt1.url}/api/v1/pair/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        device_id: "studio-pc",
        name: "Studio PC",
        secret_hash: secretHash,
      }),
    });
    assert.equal(startResp.status, 201);
    started = await startResp.json();
    const rawMeta = rt1.store.getMeta(`${PAIR_META_PREFIX}${started.pair_id}`);
    assert.ok(rawMeta, "配对记录应持久化在 meta 表");
    assert.equal(rawMeta.includes(secret), false, "meta 表不得保存明文 secret");
  } finally {
    await rt1.stop();
  }

  const rt2 = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: ownerToken, AH_NOTIFY_ON: "off" },
    withDeviceDaemon: false,
    logger: SILENT_LOGGER,
  });
  try {
    const confirmResp = await fetch(`${rt2.url}/api/v1/pair/confirm`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ user_code: started.user_code }),
    });
    assert.equal(confirmResp.status, 200);

    const exResp = await fetch(`${rt2.url}/api/v1/pair/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pair_id: started.pair_id, secret }),
    });
    assert.equal(exResp.status, 200);
    const exData = await exResp.json();
    assert.equal(exData.device_id, "studio-pc");
    assert.ok(exData.token.startsWith("ah_dev_"));
    assert.ok(rt2.store.getDevice("studio-pc"));
  } finally {
    await rt2.stop();
    rmTmp(tmp);
  }
});

test("A1 确定性保障：拒绝、到期清理、并发单次兑换、同名冲突、限流与回退关闭开关", async () => {
  const tmp = mkTmp("ah-a1-guarantees-");
  const hubDir = path.join(tmp, "hub");
  const ownerToken = "ah_owner_a1_guarantees";
  const nowRef = { value: 1_800_000_000_000 };
  const rateLimiter = createPairRateLimiter({
    startIpMax: 12,
    lookupMax: 20,
    confirmMax: 20,
    exchangeIpMax: 60,
    exchangePairMax: 30,
  });

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: ownerToken, AH_NOTIFY_ON: "off" },
    withDeviceDaemon: false,
    pairOptions: {
      now: () => nowRef.value,
      retentionMs: 60_000,
      rateLimiter,
    },
    logger: SILENT_LOGGER,
  });

  try {
    // 1. 拒绝流程：reject 后不可确认也不可兑换，不建设备
    const rejSec = makePairSecret();
    const rejStart = await (await fetch(`${rt.url}/api/v1/pair/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device_id: "reject-pc", name: "Reject PC", secret_hash: rejSec.secretHash }),
    })).json();
    const rejResp = await fetch(`${rt.url}/api/v1/pair/reject`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ user_code: rejStart.user_code }),
    });
    assert.equal(rejResp.status, 200);
    assert.equal((await rejResp.json()).status, "rejected");

    const rejEx = await fetch(`${rt.url}/api/v1/pair/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pair_id: rejStart.pair_id, secret: rejSec.secret }),
    });
    assert.equal(rejEx.status, 410);
    assert.equal((await rejEx.json()).error, "pair_rejected");
    assert.equal(rt.store.getDevice("reject-pc"), null);

    // 2. 并发单次兑换：8 路同时抢兑只成功 1 次，其余均为 410
    const concSec = makePairSecret();
    const concStart = await (await fetch(`${rt.url}/api/v1/pair/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device_id: "race-mac", name: "Race Mac", secret_hash: concSec.secretHash }),
    })).json();
    const concConfirm = await fetch(`${rt.url}/api/v1/pair/confirm`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ user_code: concStart.user_code }),
    });
    assert.equal(concConfirm.status, 200);

    const raceResults = await Promise.all(
      Array.from({ length: 8 }, async () => {
        const r = await fetch(`${rt.url}/api/v1/pair/exchange`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ pair_id: concStart.pair_id, secret: concSec.secret }),
        });
        return { status: r.status, body: await r.json() };
      })
    );
    const winners = raceResults.filter((x) => x.status === 200);
    const losers = raceResults.filter((x) => x.status === 410 && x.body.error === "pair_already_exchanged");
    assert.equal(winners.length, 1, "并发抢兑只允许 1 次成功");
    assert.equal(losers.length, 7, "其余 7 次抢兑应返回 410 pair_already_exchanged");
    const winnerToken = winners[0].body.token;
    assert.ok(winnerToken.startsWith("ah_dev_"));

    // 3. 同名冲突：已存在的 device_id 再次发起配对返回 409，且不破坏原设备凭据
    const dupSec = makePairSecret();
    const dupResp = await fetch(`${rt.url}/api/v1/pair/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device_id: "race-mac", name: "Hijack Mac", secret_hash: dupSec.secretHash }),
    });
    assert.equal(dupResp.status, 409);
    assert.equal((await dupResp.json()).error, "device_already_exists");
    const winnerClient = new GatewayClient(rt.url, { token: winnerToken });
    assert.equal((await winnerClient.syncDevice("race-mac", [])).ok, true);

    // 4. 同名竞争：两个未注册时的待确认配对使用同一 device_id，首个兑换后第二个确认/兑换均返回 409
    const c1 = makePairSecret();
    const c2 = makePairSecret();
    const p1 = await (await fetch(`${rt.url}/api/v1/pair/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device_id: "shared-id", name: "First", secret_hash: c1.secretHash }),
    })).json();
    const p2 = await (await fetch(`${rt.url}/api/v1/pair/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device_id: "shared-id", name: "Second", secret_hash: c2.secretHash }),
    })).json();
    assert.equal((await fetch(`${rt.url}/api/v1/pair/confirm`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ user_code: p1.user_code }),
    })).status, 200);
    assert.equal((await fetch(`${rt.url}/api/v1/pair/confirm`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ user_code: p2.user_code }),
    })).status, 200);
    const p1Ex = await fetch(`${rt.url}/api/v1/pair/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pair_id: p1.pair_id, secret: c1.secret }),
    });
    assert.equal(p1Ex.status, 200);
    const p2Ex = await fetch(`${rt.url}/api/v1/pair/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pair_id: p2.pair_id, secret: c2.secret }),
    });
    assert.equal(p2Ex.status, 409);

    // 5. 默认 10 分钟到期 + 清理
    const expSec = makePairSecret();
    const expStart = await (await fetch(`${rt.url}/api/v1/pair/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device_id: "expire-pc", name: "Expire PC", secret_hash: expSec.secretHash }),
    })).json();
    nowRef.value += DEFAULT_PAIR_TTL_MS + 1000;
    const expConfirm = await fetch(`${rt.url}/api/v1/pair/confirm`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ user_code: expStart.user_code }),
    });
    assert.equal(expConfirm.status, 410);
    assert.equal((await expConfirm.json()).error, "pair_expired");

    const expEx = await fetch(`${rt.url}/api/v1/pair/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pair_id: expStart.pair_id, secret: expSec.secret }),
    });
    assert.equal(expEx.status, 410);
    assert.equal((await expEx.json()).error, "pair_expired");

    // 超过保留期后清理应从 meta 表删除全部超期与终态记录（前 4 条已在 confirm 边界自动清理，此处清理最后一条）
    nowRef.value += 120_000;
    const pruned = rt.pairService.pruneExpired(nowRef.value);
    assert.ok(pruned.deletedCount >= 1, "应清理剩余的超期/终态配对记录");
    assert.equal(rt.store.listMetaByPrefix(PAIR_META_PREFIX).length, 0);

    // 6. 限流：超过 startIpMax 返回 429 与 Retry-After
    rateLimiter.clear();
    let got429 = false;
    for (let i = 0; i < 15; i++) {
      const s = makePairSecret();
      const resp = await fetch(`${rt.url}/api/v1/pair/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device_id: `rl-dev-${i}`, name: `RL ${i}`, secret_hash: s.secretHash }),
      });
      if (resp.status === 429) {
        assert.ok(Number(resp.headers.get("retry-after")) >= 1);
        got429 = true;
        break;
      }
    }
    assert.equal(got429, true, "高频 start 应触发 429 限流");
  } finally {
    await rt.stop();
    rmTmp(tmp);
  }
});

test("A1 回退开关：AH_DEVICE_PAIRING=0 关闭配对入口，旧 token 接入仍可用", async () => {
  const tmp = mkTmp("ah-a1-disabled-");
  const hubDir = path.join(tmp, "hub");
  const ownerToken = "ah_owner_a1_disabled";
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: ownerToken, AH_DEVICE_PAIRING: "0", AH_NOTIFY_ON: "off" },
    withDeviceDaemon: false,
    logger: SILENT_LOGGER,
  });
  try {
    const { secretHash } = makePairSecret();
    const startResp = await fetch(`${rt.url}/api/v1/pair/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device_id: "blocked-pc", name: "Blocked", secret_hash: secretHash }),
    });
    assert.equal(startResp.status, 403);
    assert.equal((await startResp.json()).error, "pairing_disabled");

    const pageResp = await fetch(`${rt.url}/pair`, { headers: { Accept: "text/html" } });
    assert.equal(pageResp.status, 403);

    // 旧版 POST /api/v1/devices 仍正常工作
    const legacyResp = await fetch(`${rt.url}/api/v1/devices`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ id: "old-token-pc", name: "Old Token PC" }),
    });
    assert.equal(legacyResp.status, 201);
  } finally {
    await rt.stop();
    rmTmp(tmp);
  }
});

test("A1 CLI：真实 `ah join URL --pair --device ID` 独立目录零工具、不覆盖旧配置、断线重试不重复注册", async () => {
  const tmp = mkTmp("ah-a1-cli-");
  const hubDir = path.join(tmp, "hub");
  const fakeHome = path.join(tmp, "home");
  const existingSelfDir = path.join(fakeHome, ".a2a-hub");
  const ownerToken = "ah_owner_a1_cli_token";

  // 预置既有自部署配置，验证配对全程绝不改动旧文件字节
  fs.mkdirSync(existingSelfDir, { recursive: true });
  saveConfigJson(existingSelfDir, {
    mode: "device",
    deviceId: "existing-self-pc",
    hubUrl: "http://127.0.0.1:9999",
  });
  saveWorkersJson(existingSelfDir, [
    { key: "legacy-cli", name: "Legacy CLI", command: "echo ok" },
  ]);
  writeLockedAppEnvVars(existingSelfDir, { AH_API_TOKEN: "ah_dev_existing_secret" });

  const oldHashes = {
    cfg: sha256(fs.readFileSync(path.join(existingSelfDir, "config.json"))),
    workers: sha256(fs.readFileSync(path.join(existingSelfDir, "workers.json"))),
    env: sha256(fs.readFileSync(path.join(existingSelfDir, "app.env"))),
  };

  // 校验目录隔离守卫：显式传入旧配置目录会被拒绝
  assert.throws(
    () => assertSafePairConfigDir(existingSelfDir, { baseUrl: "http://127.0.0.1:8787", deviceId: "new-pc" }),
    /拒绝覆盖|Refusing to overwrite/
  );

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: ownerToken, AH_NOTIFY_ON: "off" },
    withDeviceDaemon: false,
    logger: SILENT_LOGGER,
  });

  let daemon = null;
  try {
    // 1. 真实子进程运行 `ah join <url> --pair --device paired-mac --name "Paired Mac" --no-daemon --skip-skill`
    const child = spawn(
      process.execPath,
      [
        AH_BIN,
        "join",
        rt.url,
        "--pair",
        "--device",
        "paired-mac",
        "--name",
        "Paired Mac",
        "--no-daemon",
        "--skip-skill",
      ],
      {
        env: {
          ...process.env,
          HOME: fakeHome,
          USERPROFILE: fakeHome,
          AH_HOME: "",
          AH_PAIR_POLL_INTERVAL_MS: "40",
        },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });

    // 等待 CLI 打印配对短码后由机主确认
    await waitUntil(() => /[A-Z2-9]{4}-[A-Z2-9]{4}/.test(stdout), { label: "CLI 输出配对短码" });
    const codeMatch = /([A-Z2-9]{4}-[A-Z2-9]{4})/.exec(stdout);
    assert.ok(codeMatch);
    assert.ok(stdout.includes(`${rt.url}/pair`), "CLI 应输出核对地址");

    const confirmResp = await fetch(`${rt.url}/api/v1/pair/confirm`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ user_code: codeMatch[1] }),
    });
    assert.equal(confirmResp.status, 200);

    const exitCode = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => resolve(code));
    });
    assert.equal(exitCode, 0, `ah join --pair 应正常退出，stderr=${stderr}`);

    // CLI 日志不得打印长期设备令牌
    assert.equal(/ah_dev_/.test(stdout + stderr), false, "CLI 输出不得泄露长期设备令牌");

    // 验证独立隔离目录、零工具配置与 0600 凭据落盘
    const isolatedDir = resolvePairConfigDir({
      baseUrl: rt.url,
      deviceId: "paired-mac",
      homeDir: fakeHome,
    });
    assert.notEqual(path.resolve(isolatedDir), path.resolve(existingSelfDir));
    const pairedCfg = loadConfigJson(isolatedDir);
    assert.equal(pairedCfg.mode, "device");
    assert.equal(pairedCfg.paired, true);
    assert.equal(pairedCfg.autoEnableWorkers, false);
    assert.equal(pairedCfg.deviceId, "paired-mac");
    assert.equal(pairedCfg.deviceName, "Paired Mac");
    assert.equal(pairedCfg.token, undefined);

    const pairedWorkers = loadWorkersJson(isolatedDir);
    assert.deepEqual(pairedWorkers, [], "新配对电脑默认必须为零工具");

    const pairedEnvPath = path.join(isolatedDir, "app.env");
    const pairedEnv = readEnvFile(pairedEnvPath);
    assert.ok(pairedEnv.AH_API_TOKEN.startsWith("ah_dev_"));
    assert.equal(pairedEnv.AH_REMOTE_DEVICE_SETTINGS, "0");
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(pairedEnvPath).mode & 0o777, 0o600);
    }

    // 验证既有旧配置字节完全未动
    assert.equal(sha256(fs.readFileSync(path.join(existingSelfDir, "config.json"))), oldHashes.cfg);
    assert.equal(sha256(fs.readFileSync(path.join(existingSelfDir, "workers.json"))), oldHashes.workers);
    assert.equal(sha256(fs.readFileSync(path.join(existingSelfDir, "app.env"))), oldHashes.env);

    // 启动真实 DeviceDaemon：能在线同步且 Hub 中该设备始终 0 个工具
    daemon = new DeviceDaemon({
      configDir: isolatedDir,
      homeDir: fakeHome,
      deviceId: pairedCfg.deviceId,
      hubUrl: pairedCfg.hubUrl,
      token: pairedEnv.AH_API_TOKEN,
      logger: SILENT_LOGGER,
    });
    const loopPromise = daemon.start();
    await waitUntil(() => rt.broker.isDeviceConnected("paired-mac"), { label: "配对设备连上 Hub" });
    assert.equal(rt.store.listAgents({ device_id: "paired-mac" }).length, 0);
    await daemon.stop();
    await loopPromise.catch(() => {});
    daemon = null;

    // 2. 断线重试不重复注册：模拟 exchange 首次网络异常 + 第二次 503，随后恢复并成功兑换
    let startCalls = 0;
    let exchangeCalls = 0;
    const flakyFetch = async (url, init) => {
      if (String(url).endsWith("/api/v1/pair/start")) {
        startCalls += 1;
        return fetch(url, init);
      }
      if (String(url).endsWith("/api/v1/pair/exchange")) {
        exchangeCalls += 1;
        if (exchangeCalls === 1) {
          throw new TypeError("fetch failed: simulated transient disconnect");
        }
        if (exchangeCalls === 2) {
          return new Response(JSON.stringify({ ok: false, error: "upstream_unavailable" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        }
      }
      return fetch(url, init);
    };

    const ioCap = captureIo();
    const retryRes = await runDevicePairJoin({
      joinUrl: rt.url,
      deviceId: "flaky-net-pc",
      name: "Flaky Net PC",
      homeDir: fakeHome,
      skipSkill: true,
      pollIntervalMs: 20,
      fetchFn: flakyFetch,
      sleepFn: async () => {},
      io: ioCap.io,
      onPending: async ({ userCode }) => {
        const cResp = await fetch(`${rt.url}/api/v1/pair/confirm`, {
          method: "POST",
          headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ user_code: userCode }),
        });
        assert.equal(cResp.status, 200);
      },
    });
    assert.equal(startCalls, 1, "断线重试不得重复调用 /pair/start");
    assert.equal(exchangeCalls, 3, "应在同一 pair_id 上重试直到兑换成功");
    assert.equal(retryRes.deviceId, "flaky-net-pc");
    assert.deepEqual(loadWorkersJson(retryRes.configDir), []);
    assert.equal(rt.store.listDevices().filter((d) => d.id === "flaky-net-pc").length, 1);
    assert.equal(/ah_dev_/.test(ioCap.logs.join("\n")), false, "CLI 日志不得泄露设备令牌");

    // 3. 验证旧版 token 接入 CLI 仍保持可用
    const oldJoinDevResp = await fetch(`${rt.url}/api/v1/devices`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ id: "classic-token-pc", name: "Classic Token PC" }),
    });
    assert.equal(oldJoinDevResp.status, 201);
    const oldJoinDev = await oldJoinDevResp.json();
    const classicDir = path.join(tmp, "classic-dir");
    const parsedUrl = new URL(rt.url);
    const tokenJoinUrl = `${parsedUrl.protocol}//${encodeURIComponent(oldJoinDev.token)}@${parsedUrl.host}`;
    const classicExit = await new Promise((resolve, reject) => {
      const p = spawn(
        process.execPath,
        [AH_BIN, "join", tokenJoinUrl, "--device", "classic-token-pc", "--no-daemon", "--skip-skill", "--config", classicDir],
        { env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome }, stdio: "ignore" }
      );
      p.once("error", reject);
      p.once("exit", resolve);
    });
    assert.equal(classicExit, 0);
    const classicCfg = loadConfigJson(classicDir);
    assert.equal(classicCfg.mode, "device");
    assert.equal(classicCfg.deviceId, "classic-token-pc");
    assert.equal(classicCfg.paired, undefined);
    assert.equal(readEnvFile(path.join(classicDir, "app.env")).AH_API_TOKEN, oldJoinDev.token);
  } finally {
    if (daemon) await daemon.stop().catch(() => {});
    await rt.stop();
    rmTmp(tmp);
  }
});
