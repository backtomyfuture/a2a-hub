import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runDoctor } from "../src/cli/doctor.mjs";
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
  parseMaxConcurrent,
  resolveSkillsForHost,
  runAgentSetup,
  runDeviceJoin,
  runHubSetup,
} from "../src/cli/setup.mjs";
import { loadConfigJson, loadOwnerToken, saveWorkersJson, whichBinary } from "../src/core/config.mjs";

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
    assert.equal(fs.existsSync(path.join(dir, "server.secret")), true);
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
      io: second.io,
    });
    assert.equal(res2.token, res1.token, "二次初始化应复用已有机主 Token");
    assert.equal(loadConfigJson(dir).listen, "127.0.0.1:9999", "二次初始化允许更新监听地址");
    assert.equal(loadOwnerToken(dir), res1.token);

    const joinDir = path.join(dir, "edge");
    const calls = [];
    const join = await runDeviceJoin({
      configDir: joinDir,
      joinUrl: "http://10.0.0.8:8787/", paired: true, token: "join_tok",
      deviceId: "office-mac",
      skipSkill: true,
      fetchFn: async (url, opts) => {
        calls.push({ url, opts });
        return { ok: true, json: async () => ({ ok: true }) };
      },
      io: captureIo().io,
    });
    assert.equal(join.config.mode, "device");
    assert.equal(join.config.hubUrl, "http://10.0.0.8:8787");
    assert.equal(join.config.deviceId, "office-mac");
    assert.equal(join.config.hubPublicKey, undefined);
    assert.equal(join.token, "join_tok");
    assert.equal(calls.length, 0);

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
  assert.equal(cfg.appEnv, undefined, "expose 不得再向 config.json 回写冗余 raw.appEnv 字段");
  assert.ok(loadOwnerToken(dir, {}).startsWith("ah_owner_"), "expose --auto-token 应使用 ah_owner_ 前缀");
  assert.ok(cfIo.logs.some((line) => line.includes("公网自检通过")));
  assert.equal(cfIo.logs.some((line) => line.includes("?token=")), false, "expose 不得在终端打印携带 ?token= 的网址");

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

test("setup / CLI --max-concurrent: 显式写入、未传保留原配置、边界校验与报错", async () => {
  assert.equal(parseMaxConcurrent(undefined), undefined);
  assert.equal(parseMaxConcurrent("1"), 1);
  assert.equal(parseMaxConcurrent("32"), 32);
  assert.equal(parseMaxConcurrent(8), 8);
  for (const bad of [true, false, null, "", "  ", "0", "-1", "-3", "33", "2.5", "4.0", "1e1", "0x10", "04", "abc"]) {
    assert.throws(() => parseMaxConcurrent(bad), /1 到 32 之间的正整数/, `非法值 ${String(bad)} 必须拒绝`);
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-maxconc-"));
  const ahBin = path.resolve(APP_ROOT, "bin/ah.mjs");
  try {
    // 1) ah up --max-concurrent=8 写入 config.json，重跑未传时保留原配置
    const hubDir = path.join(root, "hub");
    execFileSync(
      process.execPath,
      [ahBin, "up", "--init-only", "--no-device", "--skip-skill", "--config", hubDir, "--max-concurrent=8"],
      { encoding: "utf8" }
    );
    assert.equal(loadConfigJson(hubDir).maxConcurrent, 8);

    execFileSync(
      process.execPath,
      [ahBin, "up", "--init-only", "--no-device", "--skip-skill", "--config", hubDir],
      { encoding: "utf8" }
    );
    assert.equal(loadConfigJson(hubDir).maxConcurrent, 8, "重跑 ah up 未传 --max-concurrent 应保留原配置");

    // 2) ah join（设备模式）--max-concurrent 写入 config.json，重跑未传时保留原配置
    const joinDir = path.join(root, "edge");
    const rejected = spawnSync(process.execPath, [ahBin, "join", "http://tok@127.0.0.1:65530", "--config", joinDir], { encoding: "utf8" });
    assert.notEqual(rejected.status, 0);
    assert.equal(fs.existsSync(joinDir), false);
    const paired = { configDir: joinDir, joinUrl: "http://127.0.0.1:65530", token: "fixture", paired: true, skipSkill: true, io: captureIo().io };
    await runDeviceJoin({ ...paired, maxConcurrent: 6 });
    assert.equal(loadConfigJson(joinDir).maxConcurrent, 6);
    await runDeviceJoin(paired);
    assert.equal(loadConfigJson(joinDir).maxConcurrent, 6, "重新配对保留并发设置");

    // 3) ah setup 透传 --max-concurrent
    const setupDir = path.join(root, "setup-hub");
    execFileSync(
      process.execPath,
      [ahBin, "setup", "--mode", "hub", "--yes", "--no-device", "--skip-skill", "--config", setupDir, "--max-concurrent", "12"],
      { encoding: "utf8" }
    );
    assert.equal(loadConfigJson(setupDir).maxConcurrent, 12);

    // 4) Agent 模式明确拒绝 --max-concurrent（不得静默吞掉）
    for (const args of [
      [ahBin, "join", "http://127.0.0.1:65530", "--agent", "ag-1", "--token", "tok", "--no-daemon", "--skip-skill", "--config", path.join(root, "ag1"), "--max-concurrent", "8"],
      [ahBin, "join", "http://127.0.0.1:65530", "--agent", "ag-2", "--token", "tok", "--no-daemon", "--skip-skill", "--config", path.join(root, "ag2"), "--max-concurrent", "abc"],
      [ahBin, "setup", "--mode", "agent", "--yes", "--hub", "http://127.0.0.1:65530", "--node", "ag-3", "--token", "tok", "--skip-skill", "--config", path.join(root, "ag3"), "--max-concurrent", "8"],
    ]) {
      const res = spawnSync(process.execPath, args, { encoding: "utf8" });
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /独立 Agent 模式不支持/);
    }

    // 5) 非法 --max-concurrent（含科学计数法/十六进制/前导零/负数/紧跟其他 flag）给出友好中文报错
    for (const args of [
      [ahBin, "up", "--init-only", "--no-device", "--skip-skill", "--config", path.join(root, "bad1"), "--max-concurrent", "0"],
      [ahBin, "up", "--init-only", "--no-device", "--skip-skill", "--config", path.join(root, "bad2"), "--max-concurrent", "33"],
      [ahBin, "up", "--init-only", "--no-device", "--skip-skill", "--config", path.join(root, "bad3"), "--max-concurrent", "1e1"],
      [ahBin, "up", "--init-only", "--no-device", "--skip-skill", "--config", path.join(root, "bad4"), "--max-concurrent", "0x10"],
      [ahBin, "up", "--init-only", "--no-device", "--skip-skill", "--config", path.join(root, "bad5"), "--max-concurrent", "04"],
      [ahBin, "up", "--init-only", "--no-device", "--skip-skill", "--config", path.join(root, "bad6"), "--max-concurrent", "-1"],
      [ahBin, "up", "--init-only", "--no-device", "--skip-skill", "--config", path.join(root, "bad7"), "--max-concurrent", "--service"],
      [ahBin, "join", "http://127.0.0.1:65530", "--setup-only", "--skip-skill", "--config", path.join(root, "bad8"), "--max-concurrent", "abc"],
      [ahBin, "setup", "--mode", "hub", "--yes", "--no-device", "--skip-skill", "--config", path.join(root, "bad9"), "--max-concurrent"],
    ]) {
      const res = spawnSync(process.execPath, args, { encoding: "utf8" });
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /1 到 32 之间的正整数/);
    }

    // 6) runHubSetup / runDeviceJoin 直接调用未传 maxConcurrent 默认为 4，重跑保留既有配置
    const fnDir = path.join(root, "fn-hub");
    const r1 = await runHubSetup({ configDir: fnDir, noDevice: true, skipSkill: true, io: captureIo().io });
    assert.equal(r1.config.maxConcurrent, 4);
    const r2 = await runHubSetup({ configDir: fnDir, noDevice: true, skipSkill: true, maxConcurrent: 10, io: captureIo().io });
    assert.equal(r2.config.maxConcurrent, 10);
    const r3 = await runHubSetup({ configDir: fnDir, noDevice: true, skipSkill: true, io: captureIo().io });
    assert.equal(r3.config.maxConcurrent, 10);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("doctor.mjs: 真实检测启用 Worker 对应本地 CLI 可执行文件是否可用", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-doctor-cli-"));
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  try {
    const isWin = process.platform === "win32";
    const okExe = path.join(binDir, isWin ? "real-worker-cli.cmd" : "real-worker-cli");
    fs.writeFileSync(okExe, isWin ? "@echo off\r\necho ok\r\n" : "#!/bin/sh\necho ok\n", { mode: 0o755 });

    await runHubSetup({ configDir: dir, noDevice: false, skipSkill: true, io: captureIo().io });
    saveWorkersJson(dir, [
      { key: "ok-worker", name: "OK CLI", command: `"${okExe}" -p {prompt}`, enabled: true },
      { key: "missing-worker", name: "Missing CLI", command: "definitely-missing-cli-xyz -p {prompt}", enabled: true },
      { key: "disabled-worker", name: "Disabled CLI", command: "disabled-missing-xyz -p {prompt}", enabled: false },
    ]);

    const out = captureIo();
    const rc = await runDoctor({
      configDir: dir,
      whichFn: (bin) => whichBinary(bin, { env: { PATH: binDir }, homeDir: dir }),
      io: out.io,
    });
    assert.equal(rc, 0);
    const text = out.logs.join("\n");
    assert.ok(text.includes(`[OK] Worker ok-worker CLI 可用: ${okExe}`), `应报告可用 CLI，实际:\n${text}`);
    assert.ok(
      text.includes("[WARN] Worker missing-worker CLI 不可用或缺失: definitely-missing-cli-xyz"),
      `缺失 CLI 应报 WARN 并指明命令名，实际:\n${text}`
    );
    assert.equal(text.includes("disabled-worker"), false, "已禁用的 Worker 不应触发 CLI 检查");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
