// PR04 托管公网出站硬安全回归测试（使用模拟 DNS 与模拟请求发送器，零真实外网请求）。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { HubStore } from "../src/store/db.mjs";
import {
  EgressConcurrencyLimiter,
  HOSTED_EGRESS_MAX_BODY_BYTES,
  HOSTED_EGRESS_MAX_TIMEOUT_MS,
  assertStaticSafeHttpsUrl,
  resolvePublicHttpsTarget,
  sendStrictPublicHttpsRequest,
} from "../src/core/safe-https.mjs";
import {
  HOSTED_WEBHOOK_MAX_ATTEMPTS,
  WebhookDispatcher,
  signWebhookPayload,
  validateWebhookUrl,
} from "../src/core/webhooks.mjs";
import { ExternalNotifier, HOSTED_COVERED_NOTIFY_CHANNELS, HOSTED_NOTIFIER_MAX_ATTEMPTS } from "../src/core/notifier.mjs";

const PUBLIC_IPV4_LOOKUP = async () => [{ address: "140.82.114.6", family: 4 }];
const METADATA_IP = [169, 254, 169, 254].join(".");

test("hosted safe-https: 仅允许公网 HTTPS 443，屏蔽私网/混合解析/代理/开发例外/重定向/超长响应体/超时", async () => {
  // 1) 静态校验拒绝 http、非常规端口、fragment、内嵌凭据、保留主机与私网/回环/fake-IP 字面量
  const badUrls = [
    "http://bot.example.com/hook",
    "https://bot.example.com:8443/hook",
    "https://bot.example.com:80/hook",
    "https://bot.example.com/hook#frag",
    "https://user:pass@bot.example.com/hook",
    "https://localhost/hook",
    "https://localhost./hook",
    "https://api.localhost/hook",
    "https://printer.local/hook",
    "https://service.internal/hook",
    `https://${METADATA_IP}/latest/meta-data`,
    "https://100.100.100.200/latest",
    "https://127.0.0.1/hook",
    "https://0177.0.0.1/hook",
    "https://2130706433/hook",
    "https://10.0.0.1/hook",
    "https://192.168.1.10/hook",
    "https://198.18.0.1/hook",
    "https://[::1]/hook",
    "https://[fc00::1]/hook",
    "https://[fe80::1]/hook",
    "https://[::ffff:127.0.0.1]/hook",
  ];
  for (const raw of badUrls) {
    assert.throws(
      () => assertStaticSafeHttpsUrl(raw, { hosted: true, allowLoopback: true, allowedPorts: [80, 443, 8443] }),
      (err) => err.statusCode === 400,
      `托管模式必须拒绝非法目标且不允许开发参数放宽: ${raw}`
    );
  }

  // 2) 托管模式忽略 AH_HTTP_CHECK_ALLOW_FAKE_IP / AH_MCP_EVENTS_ALLOW_FAKE_IP_PROXY / HTTPS_PROXY / allowLoopback
  let senderCalls = 0;
  await assert.rejects(
    () =>
      sendStrictPublicHttpsRequest({
        url: "https://fakeip.example.com/hook",
        hosted: true,
        allowLoopback: true,
        env: {
          HTTPS_PROXY: "http://127.0.0.1:7890",
          ALL_PROXY: "http://127.0.0.1:7890",
          AH_HTTP_CHECK_ALLOW_FAKE_IP: "1",
          AH_MCP_EVENTS_ALLOW_FAKE_IP_PROXY: "1",
        },
        lookupFn: async () => [{ address: "198.18.0.42", family: 4 }],
        requestFn: async () => {
          senderCalls += 1;
          return { status: 200, text: "ok", headers: {} };
        },
      }),
    (err) => err.code === "ssrf_fake_ip_blocked"
  );
  assert.equal(senderCalls, 0, "fake-IP 拦截不得触发任何出站连接");

  // 无效代理环境变量在托管模式下被忽略（不走代理），公网地址正常直连已校验 IP
  const pinnedRecords = [];
  const okRes = await sendStrictPublicHttpsRequest({
    url: "https://bot.example.com/hook",
    hosted: true,
    env: { HTTPS_PROXY: "socks5://127.0.0.1:1080" },
    lookupFn: PUBLIC_IPV4_LOOKUP,
    requestFn: async (opts) => {
      pinnedRecords.push(opts);
      return { status: 200, text: '{"ok":true}', headers: {} };
    },
  });
  assert.equal(okRes.status, 200);
  assert.equal(pinnedRecords.length, 1);
  assert.equal(pinnedRecords[0].address, "140.82.114.6");
  assert.equal(pinnedRecords[0].family, 4);
  assert.equal(pinnedRecords[0].port, 443);

  // 3) 混合 DNS 解析（公网 + 私网 / 回环 / fake-IP / 元数据）：必须整组拒收，零出站连接
  const mixedCases = [
    [
      { address: "140.82.114.6", family: 4 },
      { address: "10.0.0.9", family: 4 },
    ],
    [
      { address: "140.82.114.6", family: 4 },
      { address: "::1", family: 6 },
    ],
    [
      { address: "2606:4700:4700::1111", family: 6 },
      { address: METADATA_IP, family: 4 },
    ],
    [
      { address: "140.82.114.6", family: 4 },
      { address: "198.18.0.5", family: 4 },
    ],
  ];
  for (const records of mixedCases) {
    let called = 0;
    await assert.rejects(
      () =>
        sendStrictPublicHttpsRequest({
          url: "https://mixed.example.com/hook",
          hosted: true,
          lookupFn: async () => records,
          requestFn: async () => {
            called += 1;
            return { status: 200, text: "ok", headers: {} };
          },
        }),
      (err) => err.code === "ssrf_blocked" || err.code === "ssrf_fake_ip_blocked"
    );
    assert.equal(called, 0, "混合 DNS 解析中含任意非公网 IP 时必须零出站请求");
  }

  // 4) 双栈全公网解析：优先 IPv4，首 IP ENETUNREACH 时回退到第二个已验证公网 IP
  const attemptedIps = [];
  const fallbackRes = await sendStrictPublicHttpsRequest({
    url: "https://dual.example.com/hook",
    hosted: true,
    lookupFn: async () => [
      { address: "2606:4700:4700::1111", family: 6 },
      { address: "140.82.114.6", family: 4 },
    ],
    requestFn: async (opts) => {
      attemptedIps.push(`${opts.address}/${opts.family}`);
      if (opts.address === "140.82.114.6") {
        const err = new Error("unreachable");
        err.code = "ENETUNREACH";
        throw err;
      }
      return { status: 200, text: "ok-v6", headers: {} };
    },
  });
  assert.equal(fallbackRes.text, "ok-v6");
  assert.deepEqual(attemptedIps, ["140.82.114.6/4", "2606:4700:4700::1111/6"]);

  // 5) 禁止 3xx 重定向
  for (const code of [301, 302, 307, 308]) {
    await assert.rejects(
      () =>
        sendStrictPublicHttpsRequest({
          url: "https://redir.example.com/hook",
          hosted: true,
          lookupFn: PUBLIC_IPV4_LOOKUP,
          requestFn: async () => ({ status: code, text: "", headers: { location: "https://127.0.0.1/" } }),
        }),
      (err) => err.code === "redirect_blocked"
    );
  }

  // 6) 响应体上限与托管硬顶钳位
  let observedMaxBody = 0;
  await assert.rejects(
    () =>
      sendStrictPublicHttpsRequest({
        url: "https://huge.example.com/hook",
        hosted: true,
        maxBodyBytes: 1024 * 1024, // 企图放宽到 1 MiB，应被钳位到 HOSTED_EGRESS_MAX_BODY_BYTES (64 KiB)
        lookupFn: PUBLIC_IPV4_LOOKUP,
        requestFn: async (opts) => {
          observedMaxBody = opts.maxBodyBytes;
          return { status: 200, text: "x".repeat(HOSTED_EGRESS_MAX_BODY_BYTES + 1), headers: {} };
        },
      }),
    (err) => err.code === "response_body_too_large"
  );
  assert.equal(observedMaxBody, HOSTED_EGRESS_MAX_BODY_BYTES);

  // 7) 总超时控制（含慢响应中止）
  await assert.rejects(
    () =>
      sendStrictPublicHttpsRequest({
        url: "https://slow.example.com/hook",
        hosted: true,
        timeoutMs: 120,
        lookupFn: PUBLIC_IPV4_LOOKUP,
        requestFn: ({ signal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => {
                const err = new Error("aborted");
                err.name = "AbortError";
                reject(err);
              },
              { once: true }
            );
          }),
      }),
    (err) => err.name === "AbortError" && err.code === "ETIMEDOUT"
  );

  // 8) resolvePublicHttpsTarget 托管模式下不允许 fake-IP env 覆盖
  await assert.rejects(
    () =>
      resolvePublicHttpsTarget("https://fakeip.example.com/api", {
        hosted: true,
        env: { AH_HTTP_CHECK_ALLOW_FAKE_IP: "1" },
        lookupFn: async () => [{ address: "198.18.1.2", family: 4 }],
      }),
    (err) => err.code === "ssrf_blocked"
  );
});

test("hosted WebhookDispatcher: 严格 HTTPS 443、重试上限、不重试安全拦截、并发限流、独立停用与自托管保留", async () => {
  // validateWebhookUrl 双模式对照
  assert.equal(validateWebhookUrl("http://127.0.0.1:9000/hook").ok, true, "自托管保留 http 回环兼容");
  assert.equal(validateWebhookUrl("http://127.0.0.1:9000/hook", { hosted: true }).ok, false, "托管禁止 http/回环");
  assert.equal(validateWebhookUrl("https://bot.example.com:8443/hook", { hosted: true }).ok, false, "托管禁止非 443");
  assert.equal(validateWebhookUrl("https://bot.example.com/hook", { hosted: true }).ok, true);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-hosted-wh-"));
  try {
    const store = new HubStore(path.join(dir, "hub.db"));
    store.createAgent({
      id: "ok-bot",
      name: "OK Bot",
      transport: "webhook",
      webhook_url: "https://bot.example.com/doorbell",
      webhook_secret: "wh_sec_hosted",
      webhook_header: "X-Hub-Sig",
    });
    store.createAgent({
      id: "http-bot",
      name: "HTTP Bot",
      transport: "webhook",
      webhook_url: "http://bot.example.com/doorbell",
      webhook_secret: "wh_sec_http",
    });
    store.createAgent({
      id: "mixed-bot",
      name: "Mixed DNS Bot",
      transport: "webhook",
      webhook_url: "https://mixed.example.com/doorbell",
    });

    // 1) 自托管模式仍沿用 fetchFn 与 http://
    let selfFetchCalls = 0;
    const selfDisp = new WebhookDispatcher(store, {
      fetchFn: async () => {
        selfFetchCalls += 1;
        return { ok: true, status: 200 };
      },
    });
    const selfRes = await selfDisp.testAgentWebhook("http-bot");
    assert.equal(selfRes.ok, true);
    assert.equal(selfFetchCalls, 1);

    // 2) 托管模式：强制走严格 HTTPS，忽略 fetchFn，静态拒绝 http://
    let rogueFetchCalls = 0;
    const calls = [];
    const hostedDisp = new WebhookDispatcher(store, {
      hosted: true,
      fetchFn: async () => {
        rogueFetchCalls += 1;
        return { ok: true, status: 200 };
      },
      lookupFn: async (host) => {
        if (host === "mixed.example.com") {
          return [
            { address: "140.82.114.6", family: 4 },
            { address: "10.0.0.1", family: 4 },
          ];
        }
        return [{ address: "140.82.114.6", family: 4 }];
      },
      requestFn: async (opts) => {
        calls.push(opts);
        return { status: 200, text: '{"ok":true}', headers: {} };
      },
      maxAttempts: 10, // 企图放宽到 10，应被钳位到 HOSTED_WEBHOOK_MAX_ATTEMPTS (2)
      timeoutMs: 60_000, // 应被钳位到 HOSTED_EGRESS_MAX_TIMEOUT_MS
      retryDelaysMs: [5],
      hubUrlResolver: () => "https://tenant-a.hub.example.com",
    });
    assert.equal(hostedDisp.maxAttempts, HOSTED_WEBHOOK_MAX_ATTEMPTS);
    assert.equal(hostedDisp.timeoutMs, HOSTED_EGRESS_MAX_TIMEOUT_MS);

    const httpDenied = await hostedDisp.testAgentWebhook("http-bot");
    assert.equal(httpDenied.ok, false);
    assert.equal(httpDenied.code, "ssrf_blocked");
    assert.equal(calls.length, 0);

    const mixedDenied = await hostedDisp.testAgentWebhook("mixed-bot");
    assert.equal(mixedDenied.ok, false);
    assert.equal(mixedDenied.code, "ssrf_blocked");
    assert.equal(mixedDenied.attempts, 1, "SSRF 拦截不得重试");
    assert.equal(calls.length, 0);

    const okTest = await hostedDisp.testAgentWebhook("ok-bot");
    assert.equal(okTest.ok, true);
    assert.equal(okTest.attempts, 1);
    assert.equal(rogueFetchCalls, 0, "托管模式绝不得回退到 fetchFn");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].address, "140.82.114.6");
    assert.equal(calls[0].headers["X-Hub-Sig"], signWebhookPayload("wh_sec_hosted", calls[0].body));

    // 3) 瞬态 503 重试 1 次后成功；403/302/响应体过大绝不重试
    let transientSeq = 0;
    const retryDisp = new WebhookDispatcher(store, {
      hosted: true,
      lookupFn: PUBLIC_IPV4_LOOKUP,
      retryDelaysMs: [5],
      requestFn: async () => {
        transientSeq += 1;
        if (transientSeq === 1) return { status: 503, text: "busy", headers: {} };
        return { status: 200, text: "ok", headers: {} };
      },
    });
    const retried = await retryDisp.testAgentWebhook("ok-bot");
    assert.equal(retried.ok, true);
    assert.equal(retried.attempts, 2);

    let redirCalls = 0;
    const redirDisp = new WebhookDispatcher(store, {
      hosted: true,
      lookupFn: PUBLIC_IPV4_LOOKUP,
      retryDelaysMs: [5],
      requestFn: async () => {
        redirCalls += 1;
        return { status: 302, text: "", headers: { location: "https://evil.example.com" } };
      },
    });
    const redirRes = await redirDisp.testAgentWebhook("ok-bot");
    assert.equal(redirRes.ok, false);
    assert.equal(redirRes.code, "redirect_blocked");
    assert.equal(redirCalls, 1, "重定向拦截不得重试");

    let bigCalls = 0;
    const bigBodyDisp = new WebhookDispatcher(store, {
      hosted: true,
      lookupFn: PUBLIC_IPV4_LOOKUP,
      maxResponseBytes: 32,
      retryDelaysMs: [5],
      requestFn: async () => {
        bigCalls += 1;
        return { status: 200, text: "a".repeat(64), headers: {} };
      },
    });
    const bigRes = await bigBodyDisp.testAgentWebhook("ok-bot");
    assert.equal(bigRes.ok, false);
    assert.equal(bigRes.code, "response_body_too_large");
    assert.equal(bigCalls, 1, "响应体超限不得重试");

    // 4) 并发与排队上限：1 个并发 + 1 个排队，第 3 个立即被限流拒绝
    let releaseFirst;
    const gate = new Promise((r) => {
      releaseFirst = r;
    });
    let inFlight = 0;
    let peakInFlight = 0;
    const concDisp = new WebhookDispatcher(store, {
      hosted: true,
      lookupFn: PUBLIC_IPV4_LOOKUP,
      maxConcurrent: 1,
      maxQueued: 1,
      retryDelaysMs: [5],
      requestFn: async () => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await gate;
        inFlight -= 1;
        return { status: 200, text: "ok", headers: {} };
      },
    });
    const p1 = concDisp.testAgentWebhook("ok-bot");
    const p2 = concDisp.testAgentWebhook("ok-bot");
    const p3 = concDisp.testAgentWebhook("ok-bot");
    const r3 = await p3;
    assert.equal(r3.ok, false);
    assert.equal(r3.code, "egress_concurrency_limited");
    assert.equal(r3.attempts, 1);
    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(peakInFlight, 1);

    // 5) 单户独立停用不影响另一租户的 WebhookDispatcher
    hostedDisp.setEnabled(false);
    const disabledRes = await hostedDisp.testAgentWebhook("ok-bot");
    assert.equal(disabledRes.ok, false);
    assert.equal(disabledRes.disabled, true);
    assert.equal(disabledRes.code, "channel_disabled");

    const tenantBDisp = new WebhookDispatcher(store, {
      hosted: true,
      lookupFn: PUBLIC_IPV4_LOOKUP,
      requestFn: async () => ({ status: 200, text: "ok", headers: {} }),
    });
    const tenantBRes = await tenantBDisp.testAgentWebhook("ok-bot");
    assert.equal(tenantBRes.ok, true);

    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("hosted ExternalNotifier: 四渠道严格 HTTPS、业务码/脱敏/重试上限、未覆盖渠道默认关闭、单渠道停用互不影响", async () => {
  assert.deepEqual([...HOSTED_COVERED_NOTIFY_CHANNELS].sort(), ["bark", "feishu", "telegram", "webhook"]);

  const secretTg = "998877:AA-HostedSecretTgToken";
  const secretBarkKey = "SuperSecretBarkDeviceKey99";
  const captured = [];

  const notifierA = new ExternalNotifier(
    {
      AH_FEISHU_WEBHOOK: "https://open.feishu.cn/open-apis/bot/v2/hook/feishu-secret-key",
      AH_BARK_URL: `https://api.day.app/${secretBarkKey}`,
      AH_TELEGRAM_BOT_TOKEN: secretTg,
      AH_TELEGRAM_CHAT_ID: "10001",
      AH_NOTIFY_WEBHOOK: "https://notify.example.com/hook",
      AH_NOTIFY_ON: "action",
    },
    {
      hosted: true,
      fetchFn: async () => {
        throw new Error("托管模式禁止调用 fetchFn");
      },
      lookupFn: PUBLIC_IPV4_LOOKUP,
      requestFn: async (opts) => {
        captured.push({ url: opts.url, address: opts.address, host: opts.host });
        if (opts.host === "open.feishu.cn") return { status: 200, text: JSON.stringify({ code: 0, msg: "ok" }), headers: {} };
        if (opts.host === "api.day.app") return { status: 200, text: JSON.stringify({ code: 200, message: "success" }), headers: {} };
        if (opts.host === "api.telegram.org") return { status: 200, text: JSON.stringify({ ok: true }), headers: {} };
        return { status: 200, text: '{"ok":true}', headers: {} };
      },
      retryDelaysMs: [5, 5, 5, 5], // 托管上限最多 3 次尝试（含 2 次重试）
      maxAttempts: 10,
      allowedChannels: ["feishu", "bark", "telegram", "webhook", "imessage", "sms"], // 未覆盖渠道不得放行
    }
  );

  assert.equal(notifierA.maxAttempts, HOSTED_NOTIFIER_MAX_ATTEMPTS);
  assert.equal(notifierA.isChannelEnabled("imessage"), false, "未覆盖渠道在托管模式默认关闭");
  assert.equal(notifierA.isChannelEnabled("sms"), false, "未知渠道在托管模式默认关闭");

  const uncoveredDirect = await notifierA._postJson("https://example.com/sms", { msg: "hi" }, { channel: "sms" });
  assert.equal(uncoveredDirect.ok, false);
  assert.equal(uncoveredDirect.code, "channel_disabled");
  assert.equal(uncoveredDirect.attempts, 0);

  // 1) 四渠道全通（含测试投递路径 sendAlert）
  const resAll = await notifierA.sendAlert({ title: "测试", body: "内容" });
  assert.equal(resAll.ok, true);
  assert.equal(resAll.sent, 4);
  assert.equal(resAll.total, 4);
  assert.equal(captured.length, 4);
  assert.ok(captured.every((c) => c.address === "140.82.114.6"));

  // 2) 独立停用 Tenant A 的 bark 渠道：不影响 Tenant A 的其余渠道，也不影响 Tenant B 的 bark
  notifierA.setChannelEnabled("bark", false);
  assert.equal(notifierA.configuredChannels().bark, false);
  assert.equal(notifierA.configuredChannels().feishu, true);
  captured.length = 0;
  const resPartial = await notifierA.sendAlert({ title: "测试2", body: "内容2" });
  assert.equal(resPartial.ok, true);
  assert.equal(resPartial.sent, 3);
  assert.equal(resPartial.total, 4);
  const barkCh = resPartial.channels.find((c) => c.channel === "bark");
  assert.equal(barkCh.ok, false);
  assert.equal(barkCh.disabled, true);
  assert.equal(barkCh.attempts, 0);
  assert.equal(captured.some((c) => c.host === "api.day.app"), false, "停用渠道不得发起网络请求");

  const notifierB = new ExternalNotifier(
    { AH_BARK_URL: `https://api.day.app/${secretBarkKey}` },
    {
      hosted: true,
      lookupFn: PUBLIC_IPV4_LOOKUP,
      requestFn: async () => ({ status: 200, text: JSON.stringify({ code: 200, message: "ok" }), headers: {} }),
    }
  );
  const resB = await notifierB.sendAlert({ title: "Tenant B", body: "正常推送" });
  assert.equal(resB.ok, true);
  assert.equal(resB.sent, 1);

  // 3) 混合解析、http://、非 443、Telegram 路径注入与错误脱敏
  let badNetCalls = 0;
  const badNotifier = new ExternalNotifier(
    {
      AH_FEISHU_WEBHOOK: "http://open.feishu.cn/hook/abc",
      AH_BARK_URL: `https://mixed-bark.example.com/${secretBarkKey}`,
      AH_TELEGRAM_BOT_TOKEN: "123:bad/../../evil",
      AH_TELEGRAM_CHAT_ID: "10001",
      AH_NOTIFY_WEBHOOK: "https://notify.example.com:8443/hook",
    },
    {
      hosted: true,
      lookupFn: async () => [
        { address: "140.82.114.6", family: 4 },
        { address: "192.168.1.5", family: 4 },
      ],
      requestFn: async () => {
        badNetCalls += 1;
        return { status: 200, text: "ok", headers: {} };
      },
      retryDelaysMs: [5, 5],
    }
  );
  const badRes = await badNotifier.sendAlert({ title: "非法测试", body: "内容" });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.sent, 0);
  assert.equal(badNetCalls, 0);
  for (const ch of badRes.channels) {
    assert.equal(ch.ok, false);
    assert.ok(!String(ch.error || "").includes(secretBarkKey), "报错不得泄露 Bark key");
  }

  // 4) 瞬态 502 重试到上限（3 次），错误回显里的密钥被脱敏；302 重定向不重试
  let failAttempts = 0;
  const retryNotifier = new ExternalNotifier(
    {
      AH_BARK_URL: `https://api.day.app/${secretBarkKey}`,
      AH_NOTIFY_WEBHOOK: "https://redir.example.com/hook",
    },
    {
      hosted: true,
      lookupFn: PUBLIC_IPV4_LOOKUP,
      retryDelaysMs: [5, 5],
      requestFn: async (opts) => {
        if (opts.host === "redir.example.com") {
          return { status: 302, text: "", headers: { location: "https://127.0.0.1/" } };
        }
        failAttempts += 1;
        return { status: 502, text: `upstream failed for ${secretBarkKey}`, headers: {} };
      },
    }
  );
  const retryRes = await retryNotifier.sendAlert({ title: "重试测试", body: "内容" });
  assert.equal(retryRes.ok, false);
  const barkFail = retryRes.channels.find((c) => c.channel === "bark");
  const redirFail = retryRes.channels.find((c) => c.channel === "webhook");
  assert.equal(barkFail.attempts, 3);
  assert.equal(failAttempts, 3);
  assert.equal(barkFail.error.includes(secretBarkKey), false, "上游回显的密钥必须被脱敏");
  assert.equal(redirFail.attempts, 1, "302 重定向拦截不得重试");
  assert.equal(redirFail.code, "redirect_blocked");

  // 5) 共享并发限流器在多渠道并发下保护宿主机
  const sharedLimiter = new EgressConcurrencyLimiter({ maxConcurrent: 1, maxQueued: 0, hosted: true });
  let unlock;
  const blocker = new Promise((r) => {
    unlock = r;
  });
  const concNotifier = new ExternalNotifier(
    {
      AH_FEISHU_WEBHOOK: "https://open.feishu.cn/open-apis/bot/v2/hook/k1",
      AH_NOTIFY_WEBHOOK: "https://notify.example.com/hook",
    },
    {
      hosted: true,
      egress: { limiter: sharedLimiter },
      lookupFn: PUBLIC_IPV4_LOOKUP,
      retryDelaysMs: [5],
      requestFn: async () => {
        await blocker;
        return { status: 200, text: '{"code":0}', headers: {} };
      },
    }
  );
  const alertPromise = concNotifier.sendAlert({ title: "并发测试", body: "内容" });
  await new Promise((r) => setTimeout(r, 15));
  unlock();
  const concRes = await alertPromise;
  assert.equal(concRes.sent, 1, "maxConcurrent=1, maxQueued=0 时第二路应快速限流");
  assert.ok(concRes.channels.some((c) => c.code === "egress_concurrency_limited"));
});
