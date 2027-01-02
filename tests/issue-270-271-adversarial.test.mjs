import { pairTestDevice } from "./pair-fixture.mjs";
// Issue #270 & #271 对抗回归测试（真实 DeviceDaemon + 默认 runner + 隔离 HOME + 最小替身，兼容 POSIX/Win32）。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { findCliSpec, saveWorkersJson, validateWorkerCommand } from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { patchNodeAppEnv } from "../src/core/node-config.mjs";
import { shellQuote } from "../src/core/thinking.mjs";
import { enrichStateSnapshot } from "../src/server/state-views.mjs";

const IS_WIN = process.platform === "win32";
const SILENT = { info() {}, warn() {}, error() {}, debug() {} };
const SPECS = { codex: findCliSpec("codex"), claude: findCliSpec("claude") };
const mkTmp = (p = "ah-270-271-") => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const missPath = (dir, cli) => path.join(dir, "missing-homebrew", "bin", IS_WIN ? `${cli}.cmd` : cli);

function readLogs(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

// 屏蔽隔离根目录之外的所有 codex/claude 名称，杜绝依赖宿主机安装或误调真实 CLI。
function makeIsolatedFs(root) {
  const allowedRoot = path.resolve(root);
  const hide = (p) => {
    if (typeof p !== "string" || !p) return false;
    const resolved = path.resolve(p);
    if (resolved === allowedRoot || resolved.startsWith(`${allowedRoot}${path.sep}`)) return false;
    const base = path.basename(resolved).replace(/\.(?:exe|cmd|bat|com)$/i, "").toLowerCase();
    return base === "codex" || base === "claude";
  };
  const enoent = (p) => Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
  return new Proxy(fs, {
    get(target, prop, receiver) {
      if (prop === "existsSync") return (p) => (hide(p) ? false : target.existsSync(p));
      if (prop === "statSync" || prop === "lstatSync") {
        return (p, opts) => {
          if (hide(p)) {
            if (opts?.throwIfNoEntry === false) return undefined;
            throw enoent(p);
          }
          return target[prop](p, opts);
        };
      }
      if (prop === "accessSync") {
        return (p, mode) => {
          if (hide(p)) throw enoent(p);
          return target.accessSync(p, mode);
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
}

function buildFakeCodexScript({ log, ver, tag, binPath }) {
  return `import fs from "node:fs";
import readline from "node:readline";

const LOG = ${JSON.stringify(log)};
const VER = ${JSON.stringify(ver || "codex-cli 0.185.0")};
const TAG = ${JSON.stringify(tag)};
const BIN = ${JSON.stringify(binPath)};
const args = process.argv.slice(2);
const rec = (ev) => fs.appendFileSync(LOG, JSON.stringify({ tag: TAG, bin: BIN, ...ev }) + "\\n");
const out = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

if (args.includes("--version")) {
  rec({ kind: "version" });
  process.stdout.write(VER + "\\n");
  process.exit(0);
}

if (args[0] === "app-server") {
  rec({ kind: "native_spawn" });
  let tid = "thr_" + TAG;
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (!msg.method || msg.id === undefined) return;
    rec({ kind: "rpc", method: msg.method });
    if (msg.method === "initialize") {
      return out({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "fake" } });
    }
    if (msg.method === "thread/start") {
      out({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: tid } } });
      return out({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: tid } } });
    }
    if (msg.method === "thread/resume") {
      tid = msg.params?.threadId || tid;
      return out({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: tid } } });
    }
    if (msg.method === "turn/start") {
      const id = msg.params?.threadId || tid;
      out({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "t1", status: "inProgress" } } });
      out({ jsonrpc: "2.0", method: "turn/started", params: { threadId: id, turn: { id: "t1", status: "inProgress" } } });
      out({
        jsonrpc: "2.0",
        method: "item/completed",
        params: { threadId: id, turnId: "t1", item: { id: "m1", type: "agentMessage", phase: "final_answer", text: "NAT:" + TAG } },
      });
      return out({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { threadId: id, turn: { id: "t1", status: "completed", error: null } },
      });
    }
    out({ jsonrpc: "2.0", id: msg.id, result: { data: [] } });
  });
} else {
  let stdin = "";
  process.stdin.on("data", (chunk) => { stdin += chunk; });
  process.stdin.on("end", () => {
    const isResume = args[0] === "exec" && args[1] === "resume";
    const dashIdx = args.lastIndexOf("-");
    const sid = isResume && dashIdx > 2 ? args[dashIdx - 1] : ("c_" + TAG);
    rec({ kind: isResume ? "cold_resume" : "cold_exec", args, sid, stdinLen: stdin.length });
    out({ type: "thread.started", thread_id: sid });
    out({ type: "item.completed", item: { id: "i1", type: "agent_message", phase: "final_answer", text: "COLD:" + TAG + ":" + sid } });
    out({ type: "turn.completed", usage: { input_tokens: 2, output_tokens: 1 } });
    process.exit(0);
  });
}
`;
}

function buildFakeClaudeScript({ log, ver, tag, binPath }) {
  return `import fs from "node:fs";
import readline from "node:readline";

const LOG = ${JSON.stringify(log)};
const VER = ${JSON.stringify(ver || "2.1.360 (Claude Code)")};
const TAG = ${JSON.stringify(tag)};
const BIN = ${JSON.stringify(binPath)};
const args = process.argv.slice(2);
const rec = (ev) => fs.appendFileSync(LOG, JSON.stringify({ tag: TAG, bin: BIN, ...ev }) + "\\n");
const out = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

if (args.includes("--version")) {
  rec({ kind: "version" });
  process.stdout.write(VER + "\\n");
  process.exit(0);
}

const resumeIdx = args.indexOf("--resume");
const resumeSid = resumeIdx >= 0 ? (args[resumeIdx + 1] || "") : "";
const isBidi = args.includes("--input-format") && args[args.indexOf("--input-format") + 1] === "stream-json";

if (isBidi) {
  rec({ kind: "native_spawn", resumeSid });
  const sid = resumeSid || ("cb_" + TAG);
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.type !== "user") return;
    out({ type: "system", subtype: "init", session_id: sid, claude_code_version: "2.1.360" });
    out({ type: "result", subtype: "success", is_error: false, session_id: sid, result: "NAT:" + TAG + ":" + sid });
    rl.close();
    process.exit(0);
  });
} else {
  let stdin = "";
  process.stdin.on("data", (chunk) => { stdin += chunk; });
  process.stdin.on("end", () => {
    const sid = resumeSid || ("cc_" + TAG);
    rec({ kind: resumeSid ? "cold_resume" : "cold_exec", args, sid, stdinLen: stdin.length });
    out({ type: "system", subtype: "init", session_id: sid, claude_code_version: "2.1.360" });
    out({ type: "result", subtype: "success", is_error: false, session_id: sid, result: "COLD:" + TAG + ":" + sid });
    process.exit(0);
  });
}
`;
}

// 最小替身：binPath 常量直接写入 .mjs，兼容 Win32 模式 3 .cmd shim 解包跳过 SET 环境变量。
function writeFakeCli(binDir, cli, { log, ver, tag = cli, name = cli }) {
  fs.mkdirSync(binDir, { recursive: true });
  const js = path.join(binDir, `${name}.mjs`);
  const binPath = path.join(binDir, IS_WIN ? `${name}.cmd` : name);
  const source = cli === "codex"
    ? buildFakeCodexScript({ log, ver, tag, binPath })
    : buildFakeClaudeScript({ log, ver, tag, binPath });
  fs.writeFileSync(js, source, "utf8");
  if (IS_WIN) {
    fs.writeFileSync(
      binPath,
      `@echo off\r\nSET "node=${process.execPath}"\r\n"%node%" "%~dp0${name}.mjs" %*\r\nEXIT /B %ERRORLEVEL%\r\n`,
      "utf8"
    );
  } else {
    fs.writeFileSync(binPath, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(js)} "$@"\n`, { mode: 0o755 });
    fs.chmodSync(binPath, 0o755);
  }
  return binPath;
}

function makeWorker(cli, binExpr, extra = {}) {
  const sp = SPECS[cli];
  const tok = binExpr === "{bin}" || !/[\s'"]/.test(binExpr) ? binExpr : shellQuote(binExpr);
  return {
    key: cli,
    name: sp.name,
    platform: sp.platform,
    output_mode: "jsonl",
    approval_policy: "never",
    timeout_sec: 30,
    command: sp.command.replace(/^\{bin\}/, tok),
    resume_command: sp.resumeCommand.replace(/^\{bin\}/, tok),
    ...extra,
  };
}

async function startHarness({ tmp, workers, appEnv = {}, envExtra = {}, devId = "dev-adv", validateWorker = undefined }) {
  const [hubDir, devDir, homeDir] = ["hub", "dev", "home"].map((d) => path.join(tmp, d));
  for (const d of [hubDir, devDir, homeDir]) fs.mkdirSync(d, { recursive: true });
  const rt = await startHubRuntime({ configDir: hubDir, listen: "127.0.0.1:0", env: { AH_API_TOKEN: "ah_tok_adv" }, withDeviceDaemon: false });
  const owner = new GatewayClient(rt.url, { token: "ah_tok_adv" });
  const reg = await pairTestDevice(owner, { id: devId, name: "AdvDev", max_concurrent: 2 });
  saveWorkersJson(devDir, workers);
  if (Object.keys(appEnv).length) patchNodeAppEnv(devDir, appEnv, { source: "local", processEnv: {} });

  const fsImpl = makeIsolatedFs(tmp);
  const env = {
    HOME: homeDir,
    USERPROFILE: homeDir,
    CODEX_HOME: path.join(homeDir, ".codex"),
    PATH: IS_WIN
      ? `${path.dirname(process.execPath)};${process.env.SystemRoot || "C:\\Windows"}\\System32`
      : `${path.dirname(process.execPath)}:/usr/bin:/bin`,
    ...(IS_WIN && process.env.PATHEXT ? { PATHEXT: process.env.PATHEXT } : {}),
    ...(IS_WIN && process.env.ComSpec ? { ComSpec: process.env.ComSpec } : {}),
    ...envExtra,
  };
  const client = new GatewayClient(rt.url, { token: reg.token, heartbeatRetryDelaysMs: [5] });
  const daemon = new DeviceDaemon({
    configDir: devDir,
    deviceId: devId,
    hubUrl: rt.url,
    token: reg.token,
    client,
    homeDir,
    env,
    fsImpl,
    validateWorker: validateWorker !== undefined
      ? validateWorker
      : (w) => validateWorkerCommand(w, { env: daemon._effectiveCliEnv(), homeDir, platform: process.platform, fsImpl }),
    probeLoginFn: null,
    heartbeatIntervalMs: 40,
    configWatchIntervalMs: 0,
    modelProbeIntervalMs: 0,
    manageLocalRetention: false,
    replayGuardRetryDelaysMs: [10],
    logger: SILENT,
  });

  const runTask = async (agentId, contextId = "") => {
    const t = (await owner.dispatchTask({
      to: agentId,
      ...(contextId ? { context_id: contextId } : {}),
      title: "T",
      input_text: "ping",
    })).tasks[0];
    await daemon.executeTask((await client.claimTask(t.id, { leaseSec: 60 })).task);
    return rt.store.getTask(t.id);
  };
  const listAgents = async () => {
    const r = await owner.get("/api/v1/agents");
    return Array.isArray(r) ? r : (r?.agents || []);
  };
  return {
    rt, owner, client, daemon, devDir, devId, runTask, listAgents,
    cleanup: async () => {
      await daemon.stop({ graceMs: 200 });
      await rt.stop();
    },
  };
}

test("#270 三种注册形态（缺失绝对路径/裸命令/{bin}）：默认 runner 真冷执行、resume 与原生支持", async () => {
  const tmp = mkTmp("ah-270-forms-");
  let h = null;
  try {
    const localBin = path.join(tmp, "home", ".local", "bin");
    const logs = { codex: path.join(tmp, "cx.jsonl"), claude: path.join(tmp, "cl.jsonl") };
    const bins = {
      codex: writeFakeCli(localBin, "codex", { log: logs.codex }),
      claude: writeFakeCli(localBin, "claude", { log: logs.claude }),
    };
    const forms = [
      { id: "abs", expr: (c) => missPath(tmp, c) },
      { id: "bare", expr: (c) => c },
      { id: "tpl", expr: () => "{bin}" },
    ];
    const workers = forms.flatMap((f) => ["codex", "claude"].flatMap((c) => [
      makeWorker(c, f.expr(c), { key: `${c}-${f.id}-nat`, workspace_root: tmp }),
      makeWorker(c, f.expr(c), { key: `${c}-${f.id}-cold`, steer_mode: "restart", workspace_root: tmp }),
    ]));
    h = await startHarness({ tmp, workers, devId: "dev-270-f" });
    await h.daemon.syncNow();
    await h.daemon.refreshCapabilities({ reason: "startup", forceSync: true });

    for (const f of forms) {
      for (const c of ["codex", "claude"]) {
        const natId = `${h.devId}--${c}-${f.id}-nat`;
        const coldId = `${h.devId}--${c}-${f.id}-cold`;
        assert.equal(h.rt.store.getAgent(natId)?.metadata?.steer_mode, "native");
        const tN1 = await h.runTask(natId, `cn-${c}-${f.id}`);
        const tN2 = await h.runTask(natId, `cn-${c}-${f.id}`);
        assert.equal(tN1.state, "completed", tN1.receipt?.summary);
        assert.equal(tN2.state, "completed", tN2.receipt?.summary);
        assert.equal(tN1.progress?.execution_mode, c === "codex" ? "codex_app_server" : "claude_stream");

        const before = readLogs(logs[c]).length;
        const tC1 = await h.runTask(coldId, `cc-${c}-${f.id}`);
        const tC2 = await h.runTask(coldId, `cc-${c}-${f.id}`);
        assert.equal(tC1.state, "completed", tC1.receipt?.summary);
        assert.equal(tC2.state, "completed", tC2.receipt?.summary);
        assert.equal(tC1.progress?.execution_mode, "cold_cli");
        const slice = readLogs(logs[c]).slice(before);
        assert.equal(slice.find((e) => e.kind === "cold_exec")?.bin, bins[c]);
        assert.equal(slice.find((e) => e.kind === "cold_resume")?.bin, bins[c]);
      }
    }
  } finally {
    await h?.cleanup();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("#270 搜索失败明确 binary_path_stale（禁裸 ENOENT）与尊重有效路径/自定义包装器", async () => {
  const tmp1 = mkTmp("ah-270-nf-");
  const tmp2 = mkTmp("ah-270-res-");
  let h1 = null;
  let h2 = null;
  try {
    const nfWorkers = [
      makeWorker("codex", missPath(tmp1, "codex"), { key: "cx-abs", workspace_root: tmp1 }),
      makeWorker("codex", "codex", { key: "cx-bare", workspace_root: tmp1 }),
      makeWorker("codex", "{bin}", { key: "cx-tpl", workspace_root: tmp1 }),
      makeWorker("claude", missPath(tmp1, "claude"), { key: "cl-abs", workspace_root: tmp1 }),
    ];
    // validateWorker: null 避免 Windows 在 dispatch 阶段阻断，直验 DeviceDaemon 执行入口失败分类。
    h1 = await startHarness({ tmp: tmp1, workers: nfWorkers, devId: "dev-270-nf", validateWorker: null });
    await h1.daemon.syncNow();
    await h1.daemon.refreshCapabilities({ reason: "startup", forceSync: true });
    for (const w of nfWorkers) {
      const sup = w.platform === "codex"
        ? h1.daemon._evaluateCodexAppServerSupport(w)
        : h1.daemon._evaluateClaudeStreamSupport(w);
      assert.equal(sup.ready, false);
      assert.match(String(sup.reason || ""), /missing_bin|not_found|path/i);
      assert.notEqual(h1.rt.store.getAgent(`${h1.devId}--${w.key}`)?.metadata?.steer_mode, "native");
    }
    const failAbs = await h1.runTask(`${h1.devId}--cx-abs`);
    const failBare = await h1.runTask(`${h1.devId}--cx-bare`);
    assert.equal(failAbs.state, "failed");
    assert.match(String(failAbs.receipt?.summary || ""), /^binary_path_stale\b/);
    assert.doesNotMatch(String(failAbs.receipt?.summary || ""), /\bENOENT\b/);
    assert.equal(failBare.state, "failed");
    assert.match(String(failBare.receipt?.summary || ""), /^binary_not_found\b/);
    assert.doesNotMatch(String(failBare.receipt?.summary || ""), /\bENOENT\b/);

    const [fbLog, prefLog, wrapLog] = ["fb.jsonl", "pref.jsonl", "wrap.jsonl"].map((f) => path.join(tmp2, f));
    writeFakeCli(path.join(tmp2, "home", ".local", "bin"), "codex", { log: fbLog, tag: "fallback" });
    const prefBin = writeFakeCli(path.join(tmp2, "custom"), "codex", { log: prefLog, tag: "preferred" });
    const wrapBin = writeFakeCli(path.join(tmp2, "wraps"), "codex", { log: wrapLog, tag: "wrapper", name: "my-codex-wrap" });
    h2 = await startHarness({
      tmp: tmp2,
      devId: "dev-270-res",
      validateWorker: null,
      workers: [
        makeWorker("codex", prefBin, { key: "pref-cold", steer_mode: "restart", workspace_root: tmp2 }),
        makeWorker("codex", wrapBin, { key: "wrap-ok", workspace_root: tmp2 }),
        makeWorker("codex", path.join(tmp2, "wraps", IS_WIN ? "missing-wrap.cmd" : "missing-wrap"), { key: "wrap-miss", workspace_root: tmp2 }),
      ],
    });
    await h2.daemon.syncNow();
    await h2.daemon.refreshCapabilities({ reason: "startup", forceSync: true });
    assert.equal((await h2.runTask(`${h2.devId}--pref-cold`)).state, "completed");
    assert.equal(readLogs(prefLog).find((e) => e.kind === "cold_exec")?.bin, prefBin);
    assert.notEqual(h2.rt.store.getAgent(`${h2.devId}--wrap-ok`)?.metadata?.steer_mode, "native");
    assert.equal((await h2.runTask(`${h2.devId}--wrap-ok`)).state, "completed");
    assert.ok(readLogs(wrapLog).some((e) => e.tag === "wrapper"));
    assert.equal((await h2.runTask(`${h2.devId}--wrap-miss`)).state, "failed");
    assert.equal(readLogs(fbLog).length, 0);
  } finally {
    await h1?.cleanup();
    await h2?.cleanup();
    fs.rmSync(tmp1, { recursive: true, force: true });
    fs.rmSync(tmp2, { recursive: true, force: true });
  }
});

test("#271 Claude & Codex 门控矩阵（restart/native/未设/派生值/自定义保留）、AH_NATIVE_*=0 不谎报及显式 restart 刷新不启 app-server", async () => {
  const tmp1 = mkTmp("ah-271-m1-");
  const tmp2 = mkTmp("ah-271-m2-");
  const tmp3 = mkTmp("ah-271-m3-");
  let h1 = null;
  let h2 = null;
  let h3 = null;
  try {
    // 1) AH_NATIVE_*=0 + 显式 native：列表、本机 state 视图与 cold_cli actual_steer_mode 均不得谎报 native
    const b1 = path.join(tmp1, "home", ".local", "bin");
    const l1 = { codex: path.join(tmp1, "cx.jsonl"), claude: path.join(tmp1, "cl.jsonl") };
    const cx1 = writeFakeCli(b1, "codex", { log: l1.codex });
    const cl1 = writeFakeCli(b1, "claude", { log: l1.claude });
    h1 = await startHarness({
      tmp: tmp1,
      devId: "dev-271-off",
      appEnv: { AH_NATIVE_CODEX: "0", AH_NATIVE_CLAUDE: "0" },
      workers: [
        makeWorker("codex", cx1, { steer_mode: "native", workspace_root: tmp1 }),
        makeWorker("claude", cl1, { steer_mode: "native", workspace_root: tmp1 }),
      ],
    });
    await h1.daemon.syncNow();
    await h1.daemon.refreshCapabilities({ reason: "startup", forceSync: true });
    const offList = await h1.listAgents();
    const snap = enrichStateSnapshot({
      store: h1.rt.store,
      broker: h1.rt.broker,
      taskService: h1.rt.taskService,
      configDir: h1.devDir,
      hubDeviceId: h1.devId,
      getHubUrl: () => h1.rt.url,
      getOwnerToken: () => "ah_tok_adv",
    });
    for (const cli of ["codex", "claude"]) {
      const id = `${h1.devId}--${cli}`;
      assert.equal(offList.find((a) => a.id === id)?.steer_mode, "restart");
      assert.equal(snap.agents.find((a) => a.id === id)?.steer_mode, "restart");
      const t = await h1.runTask(id);
      assert.deepEqual([t.state, t.progress?.execution_mode, t.progress?.actual_steer_mode], ["completed", "cold_cli", "restart"]);
      assert.equal(readLogs(l1[cli]).filter((e) => e.kind === "native_spawn").length, 0);
    }

    // 2) 门控全就绪矩阵：restart / native / 旧版本 native / 未设（含派生 restart） / 显式 none / 自定义热池
    const b2 = path.join(tmp2, "home", ".local", "bin");
    const l2 = { codex: path.join(tmp2, "cx.jsonl"), claude: path.join(tmp2, "cl.jsonl") };
    const cx2 = writeFakeCli(b2, "codex", { log: l2.codex });
    const cl2 = writeFakeCli(b2, "claude", { log: l2.claude });
    const oldCx = writeFakeCli(path.join(tmp2, "old"), "codex", { log: l2.codex, ver: "codex-cli 0.100.0", tag: "old" });
    h2 = await startHarness({
      tmp: tmp2,
      devId: "dev-271-ok",
      workers: [
        makeWorker("codex", cx2, { key: "cx-restart", steer_mode: "restart", workspace_root: tmp2 }),
        makeWorker("claude", cl2, { key: "cl-restart", steer_mode: "restart", workspace_root: tmp2 }),
        makeWorker("codex", cx2, { key: "cx-native", steer_mode: "native", workspace_root: tmp2 }),
        makeWorker("claude", cl2, { key: "cl-native", steer_mode: "native", workspace_root: tmp2 }),
        makeWorker("codex", oldCx, { key: "cx-old-native", steer_mode: "native", workspace_root: tmp2 }),
        makeWorker("codex", cx2, { key: "cx-unset", metadata: { steer_mode: "restart" }, workspace_root: tmp2 }),
        makeWorker("claude", cl2, { key: "cl-unset", metadata: { steer_mode: "restart" }, workspace_root: tmp2 }),
        makeWorker("codex", cx2, { key: "cx-none", steer_mode: "none", workspace_root: tmp2 }),
        {
          key: "custom-warm",
          name: "Warm",
          platform: "cli",
          command: `${shellQuote(cx2)} {prompt}`,
          warm_protocol: "ndjson-stdio",
          native_steer: true,
          approval_policy: "never",
          workspace_root: tmp2,
        },
      ],
    });
    await h2.daemon.syncNow();
    let list = await h2.listAgents();
    assert.deepEqual(
      [list.find((a) => a.id === `${h2.devId}--cx-unset`)?.steer_mode, list.find((a) => a.id === `${h2.devId}--cl-unset`)?.steer_mode],
      ["restart", "restart"]
    );
    await h2.daemon.refreshCapabilities({ reason: "startup", forceSync: true });
    list = await h2.listAgents();
    const modeOf = (k) => list.find((a) => a.id === `${h2.devId}--${k}`)?.steer_mode;
    assert.deepEqual(
      [
        modeOf("cx-restart"), modeOf("cl-restart"),
        modeOf("cx-native"), modeOf("cl-native"), modeOf("cx-old-native"),
        modeOf("cx-unset"), modeOf("cl-unset"),
        modeOf("cx-none"), modeOf("custom-warm"),
      ],
      ["restart", "restart", "native", "native", "restart", "native", "native", "none", "native"]
    );
    const tR = await h2.runTask(`${h2.devId}--cx-restart`);
    const tU = await h2.runTask(`${h2.devId}--cl-unset`);
    assert.deepEqual([tR.progress?.execution_mode, tR.progress?.actual_steer_mode], ["cold_cli", "restart"]);
    assert.deepEqual([tU.progress?.execution_mode, tU.progress?.actual_steer_mode], ["claude_stream", "native"]);

    // 3) 显式 restart 触发 manual / remote 能力刷新不得启动 codex app-server
    const b3 = path.join(tmp3, "home", ".local", "bin");
    const cx3Log = path.join(tmp3, "cx-refresh.jsonl");
    const cl3Log = path.join(tmp3, "cl-refresh.jsonl");
    const cx3 = writeFakeCli(b3, "codex", { log: cx3Log, tag: "no-app-server" });
    const cl3 = writeFakeCli(b3, "claude", { log: cl3Log, tag: "no-claude-probe" });
    h3 = await startHarness({
      tmp: tmp3,
      devId: "dev-271-refresh",
      workers: [
        makeWorker("codex", cx3, { key: "cx-restart", steer_mode: "restart", workspace_root: tmp3 }),
        makeWorker("claude", cl3, { key: "cl-restart", steer_mode: "restart", workspace_root: tmp3 }),
      ],
    });
    await h3.daemon.syncNow();
    await h3.daemon.refreshCapabilities({ reason: "manual", forceSync: true });
    await h3.daemon.refreshCapabilities({ reason: "remote", forceSync: true });
    assert.equal(readLogs(cx3Log).filter((e) => e.kind === "native_spawn").length, 0, "显式 restart 刷新能力不得拉起 codex app-server");
    assert.equal(readLogs(cl3Log).filter((e) => e.kind === "native_spawn").length, 0, "显式 restart 刷新能力不得拉起 claude 原生流");
  } finally {
    await h1?.cleanup();
    await h2?.cleanup();
    await h3?.cleanup();
    fs.rmSync(tmp1, { recursive: true, force: true });
    fs.rmSync(tmp2, { recursive: true, force: true });
    fs.rmSync(tmp3, { recursive: true, force: true });
  }
});

test("#271 设备自检 _runAndReportDoctor：support deny reason、cx-stale 失效且找回提示与脱敏", async () => {
  const tmp = mkTmp("ah-271-doc-");
  let h = null;
  try {
    const b = path.join(tmp, "home", ".local", "bin");
    const log = path.join(tmp, "doc.jsonl");
    const cx = writeFakeCli(b, "codex", { log });
    const cl = writeFakeCli(b, "claude", { log });
    const secrets = ["ah_secret_999999", "sk-secret-888888", "bearer-secret-777777"];
    h = await startHarness({
      tmp,
      devId: "dev-271-doc",
      appEnv: { AH_API_TOKEN: secrets[0], AH_NATIVE_CLAUDE: "0" },
      envExtra: { OPENAI_API_KEY: secrets[1], AUTH_HDR: `Bearer ${secrets[2]}` },
      workers: [
        makeWorker("codex", cx, { key: "cx-restart", steer_mode: "restart", workspace_root: tmp }),
        makeWorker("claude", cl, { key: "cl-off", steer_mode: "native", workspace_root: tmp }),
        makeWorker("codex", missPath(tmp, "codex"), { key: "cx-stale", workspace_root: tmp }),
        {
          key: "ghost",
          name: "Ghost",
          platform: "cli",
          command: `${shellQuote(path.join(tmp, "none", IS_WIN ? "ghost.cmd" : "ghost"))} {prompt}`,
          approval_policy: "never",
          workspace_root: tmp,
        },
      ],
    });
    await h.daemon.syncNow();
    await h.daemon.refreshCapabilities({ reason: "startup", forceSync: true });
    const report = await h.daemon._runAndReportDoctor({ requestId: "doc-271" });
    const checks = report?.checks || [];
    const text = checks.map((c) => `[${c.level}] ${c.message || ""}`).join("\n");
    assert.match(text, /explicit_steer_override/);
    assert.match(text, /native_claude_disabled/);
    const staleSelf = checks.find((c) => {
      const msg = String(c.message || "");
      return /(cx-stale|Codex CLI \(#2\))/i.test(msg) && /失效|stale/i.test(msg) && /找回|回退|relocat|recovered/i.test(msg);
    });
    assert.ok(staleSelf, `doctor 应包含 cx-stale 自身失效且已找回提示，实际:\n${text}`);
    assert.ok(checks.some((c) => /ghost/.test(c.message || "") && /WARN|FAIL/.test(c.level)), text);
    const dumped = JSON.stringify(report);
    for (const sec of secrets) {
      assert.equal(dumped.includes(sec), false, `不得泄露 ${sec}`);
    }
  } finally {
    await h?.cleanup();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
