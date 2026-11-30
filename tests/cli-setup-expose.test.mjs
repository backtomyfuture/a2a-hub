import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  looksLikeCloudflareChallenge,
  normalizeExposeUrl,
  parseExposeArgs,
  parseTailscaleDnsName,
  probePublicEndpoint,
  runExpose,
} from "../src/cli/expose.mjs";
import {
  APP_ROOT,
  installLocalSkills,
  parseJoinHubUrl,
  resolveSkillsForHost,
  runAgentSetup,
  runDeviceJoin,
  runHubSetup,
} from "../src/cli/setup.mjs";
import { loadConfigJson, loadOwnerToken } from "../src/core/config.mjs";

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

test("setup.mjs: 纯函数、初始化幂等与干净控制台地址", async () => {
  assert.throws(() => parseJoinHubUrl(""), /不能为空/);
  assert.throws(() => parseJoinHubUrl("http://["), /不合法/);
  const noScheme = parseJoinHubUrl("127.0.0.1:8787/hub");
  assert.equal(noScheme.baseUrl, "http://127.0.0.1:8787/hub");
  assert.equal(noScheme.token, "");
  const withTok = parseJoinHubUrl("https://ah_owner_secret@example.test:9443/");
  assert.equal(withTok.baseUrl, "https://example.test:9443");
  assert.equal(withTok.token, "ah_owner_secret");

  assert.deepEqual(resolveSkillsForHost({ mode: "hub" }), ["ah"]);
  assert.deepEqual(resolveSkillsForHost({ role: "hub" }), ["ah"]);
  assert.deepEqual(resolveSkillsForHost({ mode: "", kind: "inbox", agentRole: "worker" }), ["ah-inbox"]);
  assert.deepEqual(resolveSkillsForHost({ mode: "agent", agentRole: "leader" }), ["ah-inbox", "ah"]);
  assert.deepEqual(resolveSkillsForHost({ mode: "device" }), ["ah"]);
  assert.deepEqual(installLocalSkills(["ah"], { skip: true }), []);

  const skillsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-skills-"));
  try {
    const installed = installLocalSkills(["ah", "missing-skill"], {
      appDir: APP_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
      skillsRoot,
    });
    assert.equal(installed.length, 1);
    assert.equal(fs.existsSync(path.join(skillsRoot, "ah", "SKILL.md")), true);
  } finally {
    fs.rmSync(skillsRoot, { recursive: true, force: true });
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-hub-setup-"));
  try {
    const first = captureIo();
    const res1 = await runHubSetup({
      configDir: dir,
      listen: "127.0.0.1:8787",
      deviceId: "hub-box",
      skipSkill: true,
      noDevice: true,
      io: first.io,
    });
    assert.equal(res1.config.mode, "hub");
    assert.equal(res1.config.listen, "127.0.0.1:8787");
    assert.equal(res1.config.noDevice, true);
    assert.ok(String(res1.token).startsWith("ah_owner_"));
    const log1 = first.logs.join("\n");
    assert.ok(log1.includes("控制台: http://127.0.0.1:8787/"), "初始化应打印干净的本机控制台地址");
    assert.equal(log1.includes("?token="), false, "初始化日志不得把长期机主 Token 拼进网址");
    assert.equal(log1.includes(`/?login=`), false, "初始化阶段只预告一次性登录，不在此处打印登录码");
    assert.ok(log1.includes("一次性本机登录链接"));
    assert.ok(log1.includes("已禁用") || log1.includes("本机设备执行池"));
    const tokenLine = first.logs.find((line) => line.includes("机主 Token"));
    assert.ok(tokenLine && tokenLine.includes(res1.token));
    assert.equal(/https?:\/\/\S*\?token=/.test(log1), false);
    assert.equal(loadOwnerToken(dir), res1.token);

    const second = captureIo();
    const res2 = await runHubSetup({
      configDir: dir,
      listen: "127.0.0.1:9999",
      deviceId: "hub-box-renamed",
      skipSkill: true,
      noDevice: true,
      autoToken: true,
      io: second.io,
    });
    assert.equal(res2.token, res1.token, "二次初始化应复用已有机主 Token");
    assert.equal(loadConfigJson(dir).listen, "127.0.0.1:9999", "二次初始化允许更新监听地址");
    assert.equal(loadOwnerToken(dir), res1.token);

    const joinDir = path.join(dir, "edge");
    const calls = [];
    const join = await runDeviceJoin({
      configDir: joinDir,
      joinUrl: "http://join_tok@10.0.0.8:8787/",
      deviceId: "office-mac",
      skipSkill: true,
      fetchFn: async (url, opts) => {
        calls.push({ url, opts });
        return { ok: true, json: async () => ({ approval_public_key: "pub-key" }) };
      },
      io: captureIo().io,
    });
    assert.equal(join.config.mode, "device");
    assert.equal(join.config.hubUrl, "http://10.0.0.8:8787");
    assert.equal(join.config.deviceId, "office-mac");
    assert.equal(join.config.hubPublicKey, "pub-key");
    assert.equal(join.token, "join_tok");
    assert.ok(calls.some((c) => String(c.url).endsWith("/.well-known/agent.json")));

    await assert.rejects(() => runAgentSetup({ configDir: path.join(dir, "ag-missing"), joinUrl: "http://127.0.0.1:8787", io: captureIo().io }), /必须指定/);

    const tokenFile = path.join(dir, "agent.token");
    fs.writeFileSync(tokenFile, "ah_ag_from_file\n", "utf8");
    const registerCalls = [];
    const agentRes = await runAgentSetup({
      configDir: path.join(dir, "ag"),
      joinUrl: "http://127.0.0.1:8787",
      agentId: "muse",
      agentRole: "leader",
      tokenFile,
      skipSkill: true,
      fetchFn: async (url, opts) => {
        registerCalls.push({ url, opts });
        return { ok: true, json: async () => ({ ok: true }) };
      },
      io: captureIo().io,
    });
    assert.equal(agentRes.config.mode, "agent");
    assert.equal(agentRes.config.agentId, "muse");
    assert.equal(agentRes.config.agentRole, "leader");
    assert.ok(registerCalls.some((c) => String(c.url).endsWith("/api/v1/agents/register")));
    const auth = registerCalls[0]?.opts?.headers?.Authorization || "";
    assert.equal(auth, "Bearer ah_ag_from_file");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("expose.mjs: 参数校验、URL 解析、Tailscale 状态与离线探针分支", async () => {
  assert.deepEqual(parseExposeArgs([]).action, "tailscale");
  assert.equal(parseExposeArgs(["cloudflare", "https://hub.example.test"]).action, "cf");
  assert.equal(parseExposeArgs(["cf", "https://hub.example.test"]).targetUrl, "https://hub.example.test");
  const withPort = parseExposeArgs(["--port", "9443", "--auto-token"]);
  assert.equal(withPort.port, "9443");
  assert.equal(withPort.autoToken, true);
  assert.equal(parseExposeArgs(["-h"]).help, true);
  assert.equal(parseExposeArgs(["status"]).action, "status");

  assert.equal(normalizeExposeUrl("https://hub.example.test/"), "https://hub.example.test");
  assert.equal(normalizeExposeUrl("http://127.0.0.1:8787"), "http://127.0.0.1:8787");
  assert.throws(() => normalizeExposeUrl(""), /不合法/);
  assert.throws(() => normalizeExposeUrl("ftp://hub.example.test"), /协议必须是/);

  assert.equal(parseTailscaleDnsName(JSON.stringify({ BackendState: "Running", Self: { DNSName: "box.tail.ts.net." } })), "box.tail.ts.net");
  assert.throws(() => parseTailscaleDnsName("{"), /无法解析/);
  assert.throws(() => parseTailscaleDnsName(JSON.stringify({ BackendState: "NeedsLogin" })), /未登录或未启动/);
  assert.throws(() => parseTailscaleDnsName(JSON.stringify({ BackendState: "Running", Self: {} })), /MagicDNS/);

  assert.equal(looksLikeCloudflareChallenge({
    status: 200,
    contentType: "application/json",
    headers: { "cf-mitigated": "challenge" },
    bodyText: "{}",
  }), true);
  assert.equal(looksLikeCloudflareChallenge({
    status: 403,
    contentType: "text/html",
    headers: { server: "cloudflare" },
    bodyText: "<html>Attention Required! | Cloudflare</html>",
  }), true);
  assert.equal(looksLikeCloudflareChallenge({
    status: 200,
    contentType: "application/json",
    headers: { "content-type": "application/json" },
    bodyText: '{"ok":true}',
  }), false);

  const empty = await probePublicEndpoint("");
  assert.equal(empty.ok, false);
  assert.match(empty.error, /未配置 publicUrl/);
  const badUrl = await probePublicEndpoint("http://%");
  assert.equal(badUrl.ok, false);
  const okProbe = await probePublicEndpoint("https://hub.example.test", {
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: new Map([["content-type", "application/json"]]),
      text: async () => JSON.stringify({ ok: true, node: "hub-1", authRequired: true }),
    }),
  });
  assert.equal(okProbe.ok, true);
  assert.equal(okProbe.hubNode, "hub-1");
  assert.equal(okProbe.authRequired, true);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-expose-"));
  const missing = captureIo();
  assert.equal(await runExpose(path.join(dir, "missing"), ["status"], { log: missing.io.log, errLog: missing.io.error }), 1);
  assert.ok(missing.errors.some((line) => line.includes("请先运行")));

  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ mode: "hub", listen: "127.0.0.1:8787" }, null, 2));
  const help = captureIo();
  assert.equal(await runExpose(dir, ["--help"], { log: help.io.log, errLog: help.io.error }), 0);
  assert.ok(help.logs.join("\n").includes("ah expose"));

  const unknown = captureIo();
  assert.equal(await runExpose(dir, ["nope"], { log: unknown.io.log, errLog: unknown.io.error }), 2);
  assert.ok(unknown.errors.some((line) => line.includes("未知子命令")));

  const cfMissing = captureIo();
  assert.equal(await runExpose(dir, ["cf"], { log: cfMissing.io.log, errLog: cfMissing.io.error }), 2);

  const cfBad = captureIo();
  assert.equal(await runExpose(dir, ["cf", "ftp://x.example"], { log: cfBad.io.log, errLog: cfBad.io.error }), 2);
  assert.ok(cfBad.errors.some((line) => line.includes("协议必须是")));

  const noAuth = captureIo();
  assert.equal(await runExpose(dir, ["cf", "https://hub.example.test"], { log: noAuth.io.log, errLog: noAuth.io.error, env: {} }), 1);
  assert.ok(noAuth.errors.some((line) => line.includes("拒绝无口令公网暴露")));

  const statusIo = captureIo();
  assert.equal(await runExpose(dir, ["status"], {
    log: statusIo.io.log,
    errLog: statusIo.io.error,
    env: { AH_API_TOKEN: "owner_tok" },
    execFileSync: () => { throw new Error("no tailscale"); },
  }), 0);
  assert.ok(statusIo.logs.some((line) => line.includes("publicUrl: (未配置)")));
  assert.ok(statusIo.logs.some((line) => line.includes("已配置（不显示明文）")));

  const offIo = captureIo();
  assert.equal(await runExpose(dir, ["off"], {
    log: offIo.io.log,
    errLog: offIo.io.error,
    execFileSync: () => { throw new Error("missing"); },
  }), 0);

  const cfIo = captureIo();
  const code = await runExpose(dir, ["cf", "https://hub.example.test/", "--auto-token"], {
    log: cfIo.io.log,
    errLog: cfIo.io.error,
    env: {},
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: new Map([["content-type", "application/json"]]),
      text: async () => JSON.stringify({ ok: true, node: "hub-1", authRequired: true }),
    }),
  });
  assert.equal(code, 0);
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"));
  assert.equal(cfg.publicUrl, "https://hub.example.test");
  assert.ok(cfIo.logs.some((line) => line.includes("公网自检通过")));

  const tsFail = captureIo();
  fs.writeFileSync(path.join(dir, "app.env"), "AH_API_TOKEN=owner_tok\n", { mode: 0o600 });
  assert.equal(await runExpose(dir, ["tailscale"], {
    log: tsFail.io.log,
    errLog: tsFail.io.error,
    env: { AH_API_TOKEN: "owner_tok" },
    execFileSync: () => { throw new Error("tailscale missing"); },
  }), 1);
  assert.ok(tsFail.errors.some((line) => line.includes("调用 tailscale 失败")));
  fs.rmSync(dir, { recursive: true, force: true });
});
