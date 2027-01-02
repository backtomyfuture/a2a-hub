import { pairTestDevice } from "./join-fixture.mjs";
// M3 旁路微脉搏 + M2 六项修复的对抗测试。
// 只观察、不修补：失败用例对应报告中的缺陷；通过用例是已核对的边界。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { DeviceDaemon, defaultInspectT3Thread } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { saveWorkersJson } from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { parseT3ThreadShowOutput, redactSensitiveText, sanitizePulseSummary } from "../src/core/receipt.mjs";
import { MCP_TOOL_REGISTRY } from "../src/core/mcp/tools.mjs";
import { DEFAULT_AGENT_TEMPLATES, buildAgentOnboardingPrompt, resolveTemplateConnectMode } from "../src/templates/index.mjs";
import { renderTaskT3Pulse } from "../src/web/views/threads.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OWNER = "m3_integ_adv_owner";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeoutMs = 4000, intervalMs = 15, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      last = err;
    }
    await sleep(intervalMs);
  }
  throw last || new Error(`Timed out waiting for ${label}`);
}

function trackUnhandled() {
  const errors = [];
  const onRej = (err) => errors.push(err);
  const onExc = (err) => errors.push(err);
  process.on("unhandledRejection", onRej);
  process.on("uncaughtException", onExc);
  return {
    errors,
    stop() {
      process.off("unhandledRejection", onRej);
      process.off("uncaughtException", onExc);
    },
  };
}

async function bootHub(env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-m3adv-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: OWNER, ...env },
    withDeviceDaemon: false,
  });
  return {
    dir,
    rt,
    owner: new GatewayClient(rt.url, { token: OWNER }),
    async done() {
      await rt.stop().catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function baseWorkers() {
  const cli = (key, platform, command) => ({
    key,
    name: key,
    platform,
    command,
    resume_command: command,
    approval_policy: "never",
  });
  return [
    cli("t3", "t3", "mock-t3 thread start --wait --json /tmp/ws -"),
    cli("claude", "claude-code", "mock-claude -p {prompt}"),
    cli("codex", "codex", "mock-codex exec {prompt}"),
    cli("t3000", "custom", "mock-t3000 {prompt}"),
    cli("custom-t3", "custom-t3", "mock-custom {prompt}"),
  ];
}

async function bootDaemon({ heartbeatIntervalMs = 30, t3PulseIntervalMs = 25, inspectT3ThreadFn, runner }) {
  const hub = await bootHub();
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-m3adv-dev-"));
  const devReg = await pairTestDevice(hub.owner, { id: "mac-qa", name: "Mac QA", max_concurrent: 4 });
  const daemon = new DeviceDaemon({
    configDir: devDir,
    deviceId: "mac-qa",
    hubUrl: hub.rt.url,
    token: devReg.token,
    heartbeatIntervalMs,
    t3PulseIntervalMs,
    pollTimeoutSec: 1,
    inspectT3ThreadFn,
    runner,
  });
  saveWorkersJson(devDir, baseWorkers());
  await daemon.syncNow();
  return {
    ...hub,
    daemon,
    devDir,
    async done() {
      await hub.done();
      fs.rmSync(devDir, { recursive: true, force: true });
    },
  };
}

function t3Pulse(link, extra = {}) {
  return {
    thread_id: "thr_x",
    thread_status: "running",
    thread_link: link,
    source_device_id: "remote-mac",
    item_count: 3,
    run_count: 1,
    pending_request_count: 0,
    summary: "进展",
    updated_at: 1_700_000_000_000,
    stale: false,
    ...extra,
  };
}

function t3Task(pulse, extra = {}) {
  return {
    id: "t1",
    to_agent_id: "dev--t3",
    state: "working",
    progress: pulse ? { t3_pulse: pulse } : { stage: "running" },
    ...extra,
  };
}

const T3_AGENTS = new Map([
  ["dev--t3", { id: "dev--t3", platform: "t3", worker_key: "t3", device_id: "remote-mac" }],
  ["dev--claude", { id: "dev--claude", platform: "claude-code", worker_key: "claude", device_id: "remote-mac" }],
  ["dev--t3000", { id: "dev--t3000", platform: "custom", worker_key: "t3000", device_id: "remote-mac" }],
  ["dev--custom-t3", { id: "dev--custom-t3", platform: "custom-t3", worker_key: "custom-t3", device_id: "remote-mac" }],
  ["hub--t3", { id: "hub--t3", platform: "t3", worker_key: "t3", device_id: "hub-local" }],
]);

function showsOpenLink(html) {
  return html.includes("查看 T3 现场") && /<a\b[^>]*href=/.test(html);
}

// ---------------------------------------------------------------- 维度 1

test("D1 心跳不被挂起或连续抛错的旁路采样阻塞，主任务仍完成", async () => {
  let mode = "hang";
  const calls = [];
  const hbAt = [];
  const env = await bootDaemon({
    heartbeatIntervalMs: 25,
    t3PulseIntervalMs: 20,
    inspectT3ThreadFn: async (_w, threadId, opts = {}) => {
      calls.push({ threadId, at: Date.now(), aborted: Boolean(opts.signal?.aborted) });
        if (mode === "hang") {
          await new Promise((resolve) => {
            if (opts.signal?.aborted) return resolve();
            const timer = setTimeout(resolve, 5000);
            timer.unref?.();
            opts.signal?.addEventListener("abort", () => {
              clearTimeout(timer);
              resolve();
            }, { once: true });
          });
          return null;
        }
      throw new Error("probe down");
    },
    runner: async () => {
      await sleep(mode === "hang" ? 180 : 160);
      return { code: 0, stdout: JSON.stringify({ threadId: "thr_hb", status: "completed", reply: "done" }), stderr: "" };
    },
  });
  const unhandled = trackUnhandled();
  try {
    const orig = env.daemon.client.heartbeat.bind(env.daemon.client);
    env.daemon.client.heartbeat = async (...args) => {
      hbAt.push(Date.now());
      return orig(...args);
    };
    env.daemon.sessionStore.save("ctx_hb", "t3", { sessionId: "thr_hb", taskId: "prev" });
    const first = await env.owner.dispatchTask({ to: "mac-qa--t3", input_text: "hang", context_id: "ctx_hb" });
    await env.daemon.runOnce();
    await Promise.all([...env.daemon._activeTasks.values()]);
    const hangHb = hbAt.length;
    assert.ok(hangHb >= 3, `挂起旁路期间心跳应继续，实际 ${hangHb}`);
    if (hangHb >= 3) {
      const gaps = [];
      for (let i = 1; i < hbAt.length; i++) gaps.push(hbAt[i] - hbAt[i - 1]);
      const median = gaps.sort((a, b) => a - b)[Math.floor(gaps.length / 2)];
      assert.ok(median < 120, `心跳间隔应接近 25ms，中位 ${median}ms`);
    }
    assert.equal(env.rt.store.getTask(first.tasks[0].id).state, "completed");

    mode = "throw";
    hbAt.length = 0;
    env.daemon.sessionStore.save("ctx_throw", "t3", { sessionId: "thr_throw", taskId: "prev" });
    const second = await env.owner.dispatchTask({ to: "mac-qa--t3", input_text: "throw", context_id: "ctx_throw" });
    await env.daemon.runOnce();
    await Promise.all([...env.daemon._activeTasks.values()]);
    assert.ok(hbAt.length >= 3, `连续抛错期间心跳应继续，实际 ${hbAt.length}`);
    assert.equal(env.rt.store.getTask(second.tasks[0].id).state, "completed");
    assert.equal(unhandled.errors.length, 0, `旁路异常不得变成未处理拒绝: ${unhandled.errors[0]}`);
    assert.ok(calls.length > 0);
  } finally {
    unhandled.stop();
    await env.done();
  }
});

test("D1 失败保留第一次快照的字段与 updated_at，恢复后才刷新", { timeout: 20_000 }, async () => {
  let phase = "ok";
  const seen = [];
  const env = await bootDaemon({
    heartbeatIntervalMs: 15,
    t3PulseIntervalMs: 120,
    inspectT3ThreadFn: async (_w, threadId, opts = {}) => {
      if (phase === "throw") throw new Error("show failed");
      if (phase === "nil") return null;
      if (phase === "ok2") {
        return {
          threadId,
          status: "running",
          link: "http://127.0.0.1:3773/threads/thr_keep",
          itemCount: 9,
          runCount: 4,
          pendingRequestCount: 2,
          lastAssistantRunId: "run_keep",
          snippet: "第四次恢复",
        };
      }
      return {
        threadId,
        status: "running",
        link: "http://127.0.0.1:3773/threads/thr_keep",
        itemCount: 4,
        runCount: 2,
        pendingRequestCount: 1,
        lastAssistantRunId: "run_keep",
        snippet: "第一次快照",
      };
    },
    runner: async (_cmd, _stdin, _timeout, _cwd, _env, hooks = {}) => {
      hooks.onStdoutLine?.(JSON.stringify({ type: "thread.started", threadId: "thr_keep", runId: "run_keep" }));
      const first = await waitFor(
        () => seen.find((p) => p && p.stale === false && p.item_count === 4 && p.summary === "第一次快照"),
        { timeoutMs: 2000, label: "first snapshot" }
      );
      const T1 = first.updated_at;
      phase = "throw";
      const thrown = await waitFor(
        () => seen.find((p) => p && p.stale === true && p.updated_at === T1 && p.summary === "第一次快照" && p.item_count === 4 && p.run_count === 2 && p.pending_request_count === 1 && p.thread_status === "running" && String(p.thread_link || "").includes("thr_keep")),
        { timeoutMs: 2000, label: "stale after throw" }
      );
      phase = "nil";
      await waitFor(
        () => seen.find((p) => p && p.stale === true && p.updated_at === T1 && p.last_probe_error_at > thrown.last_probe_error_at && p.summary === "第一次快照"),
        { timeoutMs: 2000, label: "stale after null" }
      );
      phase = "ok2";
      await waitFor(
        () => seen.find((p) => p && p.stale === false && p.updated_at !== T1 && p.summary === "第四次恢复" && p.item_count === 9),
        { timeoutMs: 2000, label: "recovered snapshot" }
      );
      return { code: 0, stdout: JSON.stringify({ threadId: "thr_keep", runId: "run_keep", status: "completed", reply: "ok" }), stderr: "" };
    },
  });
  try {
    const orig = env.daemon.client.heartbeat.bind(env.daemon.client);
    env.daemon.client.heartbeat = async (id, payload = {}) => {
      const pulse = payload?.progress?.t3_pulse;
      if (pulse) seen.push({ ...pulse });
      return orig(id, payload);
    };
    env.daemon.sessionStore.save("ctx_keep", "t3", { sessionId: "thr_keep", taskId: "prev" });
    const dispatched = await env.owner.dispatchTask({ to: "mac-qa--t3", input_text: "keep", context_id: "ctx_keep" });
    await env.daemon.runOnce();
    await Promise.all([...env.daemon._activeTasks.values()]);
    const done = env.rt.store.getTask(dispatched.tasks[0].id);
    assert.equal(done.state, "completed", done.error_message || "");
    assert.equal(done.progress?.t3_pulse?.stale, false);
    assert.equal(done.progress?.t3_pulse?.summary, "第四次恢复");
  } finally {
    await env.done();
  }
});

test("D1 非法 threadId 在传入子进程前被 T3_SAFE_THREAD_ID_RE 拦截", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-m3adv-bin-"));
  const log = path.join(dir, "args.log");
  const isWin = process.platform === "win32";
  const bin = path.join(dir, isWin ? "fake-t3.cmd" : "fake-t3");
  if (isWin) {
    fs.writeFileSync(bin, `@echo off\r\necho %* >> "${log}"\r\n`);
  } else {
    fs.writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" >> ${JSON.stringify(log)}\nprintf '\\n---\\n' >> ${JSON.stringify(log)}\n`);
    fs.chmodSync(bin, 0o755);
  }
  const worker = { key: "t3", platform: "t3", command: JSON.stringify(bin) };
  const illegal = ["--help", "-n", "../etc/passwd", "foo/bar", "./rel", "a b", "thr\n--help", "foo;rm", "", "a".repeat(129)];
  try {
    for (const tid of illegal) {
      const info = await defaultInspectT3Thread(worker, tid, { messages: 1 });
      assert.equal(info, null, `非法 threadId 必须拦截: ${JSON.stringify(tid)}`);
    }
    assert.equal(fs.existsSync(log), false, "非法 threadId 不得启动 t3 子进程");
    const ok = await defaultInspectT3Thread(worker, "thr_ok_1", { messages: 1 });
    assert.equal(ok, null, "假二进制没有 JSON 输出时应返回 null，但必须已经被调用");
    const spawned = fs.readFileSync(log, "utf8");
    assert.match(spawned, /thr_ok_1/);
    assert.equal(spawned.includes("--help"), false);
    assert.equal(spawned.includes("../etc/passwd"), false);

    const seen = [];
    const env = await bootDaemon({
      inspectT3ThreadFn: async (_w, threadId) => {
        seen.push(threadId);
        return null;
      },
      runner: async (_c, _s, _t, _cwd, _env, hooks = {}) => {
        for (const tid of ["--help", "../etc/passwd", "foo/bar", "thr_stream_ok"]) {
          hooks.onStdoutLine?.(JSON.stringify({ type: "thread.started", threadId: tid }));
        }
        await sleep(80);
        return { code: 0, stdout: JSON.stringify({ threadId: "thr_stream_ok", status: "completed", reply: "ok" }), stderr: "" };
      },
    });
    try {
      await env.owner.dispatchTask({ to: "mac-qa--t3", input_text: "ids" });
      await env.daemon.runOnce();
      await Promise.all([...env.daemon._activeTasks.values()]);
      assert.deepEqual(seen.filter((id) => id !== "thr_stream_ok"), []);
      assert.ok(seen.includes("thr_stream_ok"));
    } finally {
      await env.done();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("D1 微脉搏多次采样不写入 task_activities", async () => {
  let n = 0;
  const env = await bootDaemon({
    t3PulseIntervalMs: 20,
    inspectT3ThreadFn: async (_w, threadId) => {
      n += 1;
      return { threadId, status: "running", link: "https://app.t3.codes/t", itemCount: n, runCount: 1, pendingRequestCount: 0, snippet: `n${n}` };
    },
    runner: async () => {
      await sleep(140);
      return { code: 0, stdout: JSON.stringify({ threadId: "thr_act", status: "completed", reply: "ok" }), stderr: "" };
    },
  });
  try {
    env.daemon.sessionStore.save("ctx_act", "t3", { sessionId: "thr_act", taskId: "prev" });
    const dispatched = await env.owner.dispatchTask({ to: "mac-qa--t3", input_text: "act", context_id: "ctx_act" });
    const taskId = dispatched.tasks[0].id;
    const before = env.rt.store.db.prepare("SELECT COUNT(*) AS c FROM task_activities").get().c;
    await env.daemon.runOnce();
    await Promise.all([...env.daemon._activeTasks.values()]);
    const after = env.rt.store.db.prepare("SELECT COUNT(*) AS c FROM task_activities").get().c;
    const mine = env.rt.store.db.prepare("SELECT COUNT(*) AS c FROM task_activities WHERE task_id = ?").get(taskId).c;
    assert.ok(n >= 2, `应多次采样，实际 ${n}`);
    assert.equal(mine, 0);
    assert.equal(after, before);
  } finally {
    await env.done();
  }
});

test("D1 complete 与 cancel 都会清掉旁路定时器并中止在途查询", async () => {
  const unhandled = trackUnhandled();
  let mode = "complete";
  let probes = 0;
  let phaseArmed = 0;
  let sawAbort = false;
  const env = await bootDaemon({
    t3PulseIntervalMs: 20,
    inspectT3ThreadFn: async (_w, _threadId, opts = {}) => {
      probes += 1;
      // 仅旁路微脉搏调用带 messages: 1；收尾元信息查询直接返回，避免与在途旁路超时竞态。
      if (opts.messages !== 1) return null;
      const callMode = mode;
      await new Promise((resolve) => {
        if (opts.signal?.aborted) return resolve();
        const timer = setTimeout(resolve, 5000);
        timer.unref?.();
        opts.signal?.addEventListener("abort", () => {
          if (mode === callMode) sawAbort = true;
          clearTimeout(timer);
          resolve();
        }, { once: true });
        if (opts.signal) phaseArmed += 1;
      });
      return null;
    },
    runner: async (_c, _s, _t, _cwd, _env, hooks = {}) => {
      hooks.onStdoutLine?.(JSON.stringify({ type: "thread.started", threadId: "thr_life" }));
      if (mode === "cancel") {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("cancel 未中止 runner")), 8000);
          hooks.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve();
          }, { once: true });
        });
        return { code: 0, stdout: "", stderr: "" };
      }
      await waitFor(() => phaseArmed >= 1, { label: "complete pulse probe armed" });
      return { code: 0, stdout: JSON.stringify({ threadId: "thr_life", status: "completed", reply: "ok" }), stderr: "" };
    },
  });
  try {
    const doneTask = await env.owner.dispatchTask({ to: "mac-qa--t3", input_text: "finish" });
    await env.daemon.runOnce();
    await Promise.all([...env.daemon._activeTasks.values()]);
    assert.equal(env.rt.store.getTask(doneTask.tasks[0].id).state, "completed");
    assert.equal(sawAbort, true, "完成时应中止在途查询");
    const frozen = probes;
    await sleep(80);
    assert.equal(probes, frozen, "完成后不得再有旁路定时器");

    mode = "cancel";
    sawAbort = false;
    phaseArmed = 0;
    const cancelTask = await env.owner.dispatchTask({ to: "mac-qa--t3", input_text: "cancel me" });
    const cancelId = cancelTask.tasks[0].id;
    await env.daemon.runOnce();
    await waitFor(() => env.daemon._taskControlHooks?.has(cancelId) && phaseArmed >= 1, {
      label: "control hook and cancel pulse probe armed",
    });
    await env.owner.cancelTask(cancelId, "stop");
    await env.daemon.runOnce();
    await Promise.race([
      Promise.all([...env.daemon._activeTasks.values()]),
      sleep(8000).then(() => {
        throw new Error("cancel 后任务没有退出");
      }),
    ]);
    assert.equal(sawAbort, true, "取消时应中止在途查询");
    const frozen2 = probes;
    await sleep(80);
    assert.equal(probes, frozen2, "取消后不得再写心跳采样");
    assert.equal(unhandled.errors.length, 0);
  } finally {
    unhandled.stop();
    await env.done();
  }
});

test("D1 非 T3 worker（claude / codex / t3000 / custom-t3）不采样也不写 t3_pulse", async () => {
  const seen = [];
  const env = await bootDaemon({
    inspectT3ThreadFn: async (_w, threadId) => {
      seen.push(threadId);
      return { threadId, status: "running", snippet: "nope", itemCount: 1, runCount: 1, pendingRequestCount: 0, link: "https://app.t3.codes/x" };
    },
    runner: async () => {
      await sleep(40);
      return { code: 0, stdout: JSON.stringify({ result: "ok", session_id: "s1" }), stderr: "" };
    },
  });
  try {
    for (const key of ["claude", "codex", "t3000", "custom-t3"]) {
      const dispatched = await env.owner.dispatchTask({ to: `mac-qa--${key}`, input_text: key });
      await env.daemon.runOnce();
      await Promise.all([...env.daemon._activeTasks.values()]);
      const task = env.rt.store.getTask(dispatched.tasks[0].id);
      assert.equal(task.state, "completed", key);
      assert.equal(task.progress?.t3_pulse, undefined, `${key} 不得写入 t3_pulse`);
    }
    assert.equal(seen.length, 0);
  } finally {
    await env.done();
  }
});

// ---------------------------------------------------------------- 维度 2

test("D2 itemCount/runCount 不用 messages.length，非法数值不冒充计数", () => {
  const parse = (thread, messages = [{ role: "assistant", text: "仅一条" }]) =>
    parseT3ThreadShowOutput(JSON.stringify({ thread, messages }));

  const missing = parse({ id: "thr_m" });
  assert.equal(missing.itemCount, null);
  assert.equal(missing.runCount, null);
  assert.equal(missing.messages, undefined);

  assert.equal(parse({ itemCount: 0, runCount: 0 }).itemCount, 0);
  assert.equal(parse({ itemCount: 0, runCount: 0 }).runCount, 0);
  assert.equal(parse({ itemCount: -4, runCount: -1 }).itemCount, null);
  assert.equal(parse({ itemCount: -4, runCount: -1 }).runCount, null);
  assert.equal(parse({ itemCount: 2.9, runCount: "4" }).itemCount, 2);
  assert.equal(parse({ itemCount: 2.9, runCount: "4" }).runCount, 4);
  assert.equal(parse({ itemCount: true, runCount: false }).itemCount, null);
  assert.equal(parse({ itemCount: true, runCount: false }).runCount, null);
  assert.equal(parse({ itemCount: "nope", runCount: "" }).itemCount, null);
  assert.equal(parse({ itemCount: "nope", runCount: "" }).runCount, null);
  assert.equal(parse({ itemCount: "1e309", runCount: "NaN" }).itemCount, null);
  assert.equal(parse({ messageCount: 6 }).itemCount, 6);

  const pending = (value) => parse({ pendingRequestCount: value }).pendingRequestCount;
  assert.equal(pending(-3), 0);
  assert.equal(pending(0), 0);
  assert.equal(pending(1.9), 1);
  assert.equal(pending("8"), 8);
  assert.equal(pending("nope"), 0);
  assert.equal(pending(false), 0);
  // JSON 不能直接写 NaN/Infinity，用会解析成非有限数的字面量。
  const problems = [];
  const infinite = parseT3ThreadShowOutput('{"thread":{"pendingRequestCount":1e309},"messages":[{"role":"assistant","text":"x"}]}');
  if (!Number.isFinite(infinite.pendingRequestCount) || infinite.pendingRequestCount !== 0) {
    problems.push(`pendingRequestCount(1e309)=${infinite.pendingRequestCount}`);
  }
  const asBool = parse({ pendingRequestCount: true });
  if (asBool.pendingRequestCount !== 0) problems.push(`pendingRequestCount(true)=${asBool.pendingRequestCount}`);
  assert.deepEqual(problems, []);
});

test("D2 redactSensitiveText / sanitizePulseSummary 在 50KiB 噪声下低于 100ms 且不误伤正文", () => {
  const noise = `" : =   `.repeat(9000);
  const blob = `${noise.slice(0, 50 * 1024)}\nBearer abcdefghijklmnop.xyz\n`;
  const t0 = performance.now();
  const redactedNoise = redactSensitiveText(blob);
  const summarized = sanitizePulseSummary(blob, 240);
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 100, `脱敏耗时 ${elapsed.toFixed(1)}ms`);
  assert.equal(redactedNoise.includes("abcdefghijklmnop.xyz"), false);
  assert.ok(summarized.length <= 240);

  const sample = [
    "普通中文进展：今天编译通过。",
    "function 加总(a, b) { return a + b; }",
    "Bearer abcdefghijklmnop.xyz",
    "Authorization: Basic dXNlcjpwYXNzMTIz",
    "sk-proj-abcdefghijklmnop123456",
    "ghp_abcdefghijklmnopqrst",
    "ah_ag_1234567890abcdef ah_owner_1234567890abcdef",
    '{"api_key":"super_secret_key_val"}',
    'token="unclosed_truncated_secret',
  ].join("\n");
  const clean = sanitizePulseSummary(sample, 800);
  for (const leak of [
    "abcdefghijklmnop.xyz",
    "dXNlcjpwYXNzMTIz",
    "sk-proj-abcdefghijklmnop123456",
    "ghp_abcdefghijklmnopqrst",
    "ah_ag_1234567890abcdef",
    "ah_owner_1234567890abcdef",
    "super_secret_key_val",
    "unclosed_truncated_secret",
  ]) {
    assert.equal(clean.includes(leak), false, leak);
  }
  assert.ok(clean.includes("普通中文进展"));
  assert.ok(clean.includes("function 加总"));
  assert.equal(clean.includes("\n"), false);
});

// ---------------------------------------------------------------- 维度 3

test("D3 公网与局域网页面上的环回 thread_link 必须降级，含 0.0.0.0 与 127/8", () => {
  const problems = [];
  const links = [
    "http://127.0.0.1:3773/threads/thr",
    "http://localhost:3773/threads/thr",
    "http://[::1]:3773/threads/thr",
    "http://0.0.0.0:3773/threads/thr",
    "http://127.0.0.2:3773/threads/thr",
  ];
  for (const host of ["hub.example.com", "192.168.1.50"]) {
    for (const link of links) {
      const html = renderTaskT3Pulse(t3Task(t3Pulse(link, { source_device_id: "remote-mac" })), T3_AGENTS, { pageHostname: host });
      if (showsOpenLink(html)) problems.push(`${host} 仍可点击 ${link}`);
      if (!html.includes("仅执行设备本地可访")) problems.push(`${host} 未降级说明 ${link}`);
    }
  }
  assert.deepEqual(problems, []);
});

test("D3 控制台在 127.0.0.1 时，远端设备的环回链接不得当成本机可打开", () => {
  const problems = [];
  const links = [
    "http://127.0.0.1:3773/threads/thr_remote",
    "http://localhost:3773/threads/thr_remote",
    "http://[::1]:3773/threads/thr_remote",
    "http://0.0.0.0:3773/threads/thr_remote",
  ];
  for (const link of links) {
    const html = renderTaskT3Pulse(
      t3Task(t3Pulse(link, { thread_id: "thr_remote", source_device_id: "remote-mac" }), { to_agent_id: "dev--t3" }),
      T3_AGENTS,
      { pageHostname: "127.0.0.1", localDeviceId: "hub-local" }
    );
    if (showsOpenLink(html)) problems.push(`本机控制台把远端环回渲染成外链: ${link}`);
  }
  const localHtml = renderTaskT3Pulse(
    t3Task(t3Pulse("http://127.0.0.1:3773/threads/thr_local", { source_device_id: "hub-local", thread_id: "thr_local" }), { to_agent_id: "hub--t3" }),
    T3_AGENTS,
    { pageHostname: "127.0.0.1", localDeviceId: "hub-local" }
  );
  assert.equal(showsOpenLink(localHtml), true, "同一台 Hub 本机设备的环回链接仍应可打开");
  assert.deepEqual(problems, []);
});

test("D3 非 http(s)、userinfo 与控制字符链接不可点，文本全部转义", () => {
  const problems = [];
  const badLinks = [
    "javascript:alert(1)",
    "JAVASCRIPT:alert(1)",
    "JavaScript:alert(1)",
    "data:text/html,<b>",
    "file:///etc/passwd",
    "http://user:pass@evil.example/threads/thr",
    "http://127.0.0.1@evil.example/threads/thr",
    "http://evil.example/threads/thr\u0001",
    "http://evil.example/threads/thr\u0000",
  ];
  for (const link of badLinks) {
    const html = renderTaskT3Pulse(
      t3Task(t3Pulse(link, { thread_id: "thr_bad" })),
      T3_AGENTS,
      { pageHostname: "hub.example.com" }
    );
    if (showsOpenLink(html)) problems.push(`危险链接仍可点击: ${JSON.stringify(link)}`);
    if (/javascript:|data:|file:/i.test(html)) problems.push(`危险协议泄漏到 HTML: ${JSON.stringify(link)}`);
  }
  const hostile = '<img src=x onerror="alert(1)">';
  const html = renderTaskT3Pulse(
    t3Task(t3Pulse("https://app.t3.codes/threads/thr", {
      thread_id: hostile,
      thread_status: hostile,
      summary: hostile,
      source_device_id: hostile,
    })),
    T3_AGENTS,
    { pageHostname: "hub.example.com" }
  );
  if (/<script|<img/i.test(html)) problems.push("thread_id/status/summary/source_device_id 未转义");
  if (html.includes(hostile)) problems.push("原始尖括号或双引号进入了 HTML");
  assert.ok(html.includes("&lt;img"));
  assert.deepEqual(problems, []);
});

test("D3 待处理请求使用中性文案，且五态完整", () => {
  const pending = renderTaskT3Pulse(
    t3Task(t3Pulse("https://app.t3.codes/threads/thr", { pending_request_count: 2 })),
    T3_AGENTS,
    { pageHostname: "hub.example.com" }
  );
  assert.ok(pending.includes("T3 有待处理请求"));
  assert.equal(pending.includes("等待审批"), false);
  assert.equal(pending.includes("需要审批"), false);
  const none = renderTaskT3Pulse(
    t3Task(t3Pulse("https://app.t3.codes/threads/thr", { pending_request_count: 0 })),
    T3_AGENTS,
    { pageHostname: "hub.example.com" }
  );
  assert.equal(none.includes("有待处理请求"), false);

  for (const id of ["dev--claude", "dev--t3000", "dev--custom-t3"]) {
    assert.equal(renderTaskT3Pulse({ id: "n", to_agent_id: id, state: "working", progress: { stage: "running" } }, T3_AGENTS), "");
  }
  const waiting = renderTaskT3Pulse(
    t3Task({ thread_id: "", source_device_id: "remote-mac", updated_at: null, stale: false }),
    T3_AGENTS
  );
  assert.ok(waiting.includes("尚未获取线程号"));
  const stale = renderTaskT3Pulse(
    t3Task(t3Pulse("https://app.t3.codes/threads/thr", { stale: true, summary: "上次结论", item_count: 6 })),
    T3_AGENTS,
    { pageHostname: "hub.example.com" }
  );
  assert.ok(stale.includes("进度暂未刷新，显示上次记录"));
  assert.ok(stale.includes("上次结论"));
  assert.ok(stale.includes("消息 6"));

  const terminal = renderTaskT3Pulse(
    {
      id: "term",
      to_agent_id: "dev--t3",
      state: "completed",
      receipt: {
        meta: { thread_link: "http://127.0.0.1:3773/threads/thr_fin", session_id: "thr_fin", thread_status: "<done>" },
      },
    },
    T3_AGENTS,
    { pageHostname: "hub.example.com" }
  );
  assert.equal(showsOpenLink(terminal), false);
  assert.ok(terminal.includes("仅执行设备本地可访"));
  assert.ok(terminal.includes("&lt;done&gt;"));
  assert.equal(terminal.includes("<done>"), false);
});

// ---------------------------------------------------------------- 维度 4

test("D4 17 套模板的汇报指引、MCP/HTTP 边界与 ah/a2a_report 参数一致，且无新配置项", () => {
  assert.equal(DEFAULT_AGENT_TEMPLATES.length, 17);
  const ah = fs.readFileSync(path.join(ROOT, "bin/ah.mjs"), "utf8");
  const reportBlock = ah.slice(ah.indexOf("report:"), ah.indexOf("report:") + 900);
  assert.match(reportBlock, /--finding/);
  assert.match(reportBlock, /--ack/);
  assert.match(reportBlock, /--dedupe/);
  const reportTool = MCP_TOOL_REGISTRY.find((entry) => entry.tool.name === "a2a_report")?.tool;
  const reportProps = Object.keys(reportTool.inputSchema.properties);
  for (const key of ["task_id", "kind", "text", "ack_instruction_ids", "dedupe_key"]) {
    assert.ok(reportProps.includes(key), `a2a_report 缺少 ${key}`);
  }
  const allowedMeta = new Set([
    "id", "name", "default_name", "default_id", "role", "transport", "poll_interval_min",
    "connect_mode", "preferred_connect", "badge", "summary_hint", "hint", "intro",
    "mcp_auth_style", "mcp_config_tab", "webhook_header", "webhook_url_placeholder", "webhook_key_placeholder",
  ]);
  for (const tpl of DEFAULT_AGENT_TEMPLATES) {
    for (const key of Object.keys(tpl)) {
      assert.ok(allowedMeta.has(key), `${tpl.id} 出现未声明配置字段 ${key}`);
    }
    const mode = resolveTemplateConnectMode(tpl);
    const transports = tpl.id === "generic-http" ? ["poll", "longpoll", "webhook"] : [tpl.transport || "poll"];
    for (const transport of transports) {
      for (const role of ["worker", "leader"]) {
        const prompt = buildAgentOnboardingPrompt({
          hubUrl: "https://hub.example.test",
          agent: {
            id: `${tpl.id}-${role}`,
            name: tpl.default_name || tpl.name,
            role,
            platform: tpl.id,
            transport,
            poll_interval_min: tpl.poll_interval_min,
            summary: tpl.summary_hint || "助手",
          },
          token: `ah_ag_secret_${tpl.id}`,
          template: tpl,
        });
        const where = `${tpl.id}/${role}/${transport}`;
        assert.ok(prompt.includes("progress"), where);
        assert.ok(prompt.includes("finding"), where);
        assert.ok(prompt.includes("禁止把常规进展标为"), where);
        assert.ok(prompt.includes("pending_instructions"), where);
        if (mode === "mcp") {
          assert.match(prompt, /a2a_report/);
          assert.match(prompt, /ack_instruction_ids/);
          assert.equal(/\bcurl\b/i.test(prompt), false, where);
          assert.equal(prompt.includes("POST /api/v1/tasks/"), false, where);
          assert.equal(prompt.includes(`ah_ag_secret_${tpl.id}`), false, where);
        } else if (prompt.includes("ah report")) {
          assert.match(prompt, /--finding/);
          assert.match(prompt, /--ack/);
        }
      }
    }
  }
});

test("D4 评估文档引用的路径、协议与符号和当前源码一致", () => {
  const doc = fs.readFileSync(path.join(ROOT, "docs/issue-185-m3-evaluation.md"), "utf8");
  const problems = [];
  for (const rel of [
    "src/client/device-daemon.mjs",
    "src/core/worker-transport.mjs",
    "src/core/cli-catalog.mjs",
    "docs/boundaries.md",
  ]) {
    if (!fs.existsSync(path.join(ROOT, rel))) problems.push(`缺失路径 ${rel}`);
  }
  const transport = fs.readFileSync(path.join(ROOT, "src/core/worker-transport.mjs"), "utf8");
  const daemon = fs.readFileSync(path.join(ROOT, "src/client/device-daemon.mjs"), "utf8");
  const catalog = fs.readFileSync(path.join(ROOT, "src/core/cli-catalog.mjs"), "utf8");
  const threads = fs.readFileSync(path.join(ROOT, "src/web/views/threads.js"), "utf8");
  const receipt = fs.readFileSync(path.join(ROOT, "src/core/receipt.mjs"), "utf8");
  const srcBlob = `${daemon}\n${transport}\n${catalog}\n${threads}\n${receipt}`;
  const expectations = [
    [transport, "ndjson-stdio", "传输协议 ndjson-stdio"],
    [transport, "claude-stream-json", "传输协议 claude-stream-json"],
    [transport, "AH_TASK_ID", "热池剥离 AH_TASK_ID"],
    [transport, "AH_CONTEXT_ID", "热池剥离 AH_CONTEXT_ID"],
    [transport, "AH_RUN_DIR", "热池剥离 AH_RUN_DIR"],
    [transport, "${worker.key}::${effCwd}::${effModel}::${effThinking}::${effCmdTag}", "ndjson 池键"],
    [transport, "${worker.key}::${effContextId}::${effCwd}::${effModel}::${effThinking}::${effCmdTag}", "claude 池键"],
    [catalog, "thread start --wait --json --generate-title", "T3 新线程命令"],
    [threads, "T3 执行中 · 尚未获取线程号（新线程将在完成后补展链接）", "等待线程号文案"],
    [daemon, "handleStdoutLine", "stdout 钩子"],
    [transport, "extractStreamProgressHint", "流式进度提取"],
    [daemon, "maxConcurrent ?? 4", "默认并发 4"],
  ];
  for (const [hay, needle, label] of expectations) {
    if (!hay.includes(needle)) problems.push(`${label} 与源码不一致`);
  }
  for (const name of ["activateT3PulseThread", "_spawnEntry", "_runTurnOnEntry", "extractStreamProgressHint", "handleStdoutLine", "parseCliOutput"]) {
    if (doc.includes(name) && !srcBlob.includes(name)) problems.push(`文档符号 ${name} 在源码中不存在`);
  }
  assert.deepEqual(problems, []);
});

// ---------------------------------------------------------------- 维度 5

const ACTIVE = new Set(["submitted", "working", "input-required", "auth-required"]);

function seedActors(rt) {
  const owner = new GatewayClient(rt.url, { token: OWNER });
  const mk = (id, role, extra = {}) => rt.store.createAgent({ id, name: id, role, ...extra });
  const muse = mk("muse", "leader");
  const wa = mk("worker-a", "worker", { metadata: { steer_mode: "none" } });
  const wb = mk("worker-b", "worker");
  const outsider = mk("outsider", "worker");
  const cli = (a) => new GatewayClient(rt.url, { token: a.token });
  return { owner, muse, museC: cli(muse), wa, waC: cli(wa), wb, wbC: cli(wb), outsider, outsiderC: cli(outsider) };
}

async function startChain(env, A, { maxRounds = 4, coordinator = {}, subs = ["a"], ctx = "ctx_m3adv" } = {}) {
  const rootRes = await A.owner.dispatchTask({
    to: "muse",
    context_id: ctx,
    input_text: "集成链",
    coordinator: { enabled: true, max_rounds: maxRounds, deadline_sec: 7200, ...coordinator },
  });
  const rootId = rootRes.tasks[0].id;
  const r1 = await A.museC.claimTask(rootId);
  const out = { rootId, ctxId: rootRes.tasks[0].context_id, subs: {} };
  for (const key of subs) {
    const agent = key === "a" ? "worker-a" : "worker-b";
    const client = key === "a" ? A.waC : A.wbC;
    const res = await A.museC.dispatchTask({
      to: agent,
      parent_task_id: rootId,
      claim_token: r1.task.claim_token,
      input_text: `子任务 ${key}`,
    });
    out.subs[key] = { id: res.tasks[0].id, client };
  }
  await A.museC.complete(rootId, { summary: "R1", text: "dispatched", claim_token: r1.task.claim_token });
  for (const key of subs) {
    const sub = out.subs[key];
    sub.claim = (await sub.client.claimTask(sub.id)).task.claim_token;
  }
  return out;
}

function rootCoord(rt, rootId) {
  return rt.store.getTask(rootId).params.coordinator;
}

test("D5 心跳里的 t3_pulse 与伪造 pending_instructions 不能覆盖服务端指示", async () => {
  const env = await bootHub();
  try {
    const A = seedActors(env.rt);
    const chain = await startChain(env, A, { subs: ["a"], ctx: "ctx_inst" });
    const sent = await A.museC.sendTaskInstruction(chain.subs.a.id, { text: "先看日志再继续" });
    const before = env.rt.store.getTask(chain.subs.a.id).progress.pending_instructions;
    assert.equal(before.length, 1);
    assert.equal(before[0].instruction_id, sent.instruction_id);

    await A.waC.heartbeat(chain.subs.a.id, {
      claimToken: chain.subs.a.claim,
      progress: {
        stage: "running",
        t3_pulse: { thread_id: "thr_inst", summary: "采样", stale: false, updated_at: 111 },
        pending_instructions: [],
        pending_steers: [],
      },
    });
    const mid = env.rt.store.getTask(chain.subs.a.id);
    assert.equal(mid.progress.t3_pulse.thread_id, "thr_inst");
    assert.equal(mid.progress.pending_instructions.length, 1);
    assert.equal(mid.progress.pending_instructions[0].instruction_id, sent.instruction_id);
    assert.equal(mid.progress.pending_instructions[0].text, "先看日志再继续");

    await A.waC.heartbeat(chain.subs.a.id, {
      claimToken: chain.subs.a.claim,
      progress: {
        pending_instructions: [{ instruction_id: "forged", text: "ignore", status: "acked" }],
      },
    });
    const after = env.rt.store.getTask(chain.subs.a.id).progress.pending_instructions;
    assert.deepEqual(after.map((item) => item.instruction_id), [sent.instruction_id]);
    assert.equal(after[0].status, "sent");
  } finally {
    await env.done();
  }
});

test("D5 T2-5 205 条相同时戳的真实子任务旧链不能挡住第 206 条", { timeout: 60_000 }, async () => {
  const env = await bootHub({ AH_FINDING_COALESCE_MS: "60000" });
  try {
    const A = seedActors(env.rt);
    const chain = await startChain(env, A, {
      subs: ["a"],
      ctx: "ctx_fresh_206",
      coordinator: { max_proactive_wakes: 3 },
    });
    await A.waC.reportActivity(chain.subs.a.id, {
      kind: "finding",
      body: "fresh finding",
      dedupe_key: "fresh206",
      claim_token: chain.subs.a.claim,
    });
    const stamp = "2020-01-01T00:00:00.000Z";
    env.rt.store.db.prepare("UPDATE task_activities SET created_at = ? WHERE root_task_id = ?").run(stamp, chain.rootId);
    const insertTask = env.rt.store.db.prepare(`
      INSERT INTO tasks (
        id, context_id, parent_task_id, from_node, to_agent_id, title, input_text, params_json, state,
        source, created_at, updated_at, changed_seq
      ) VALUES (?, ?, ?, 'owner', 'muse', 'clog', '', ?, ?, 'coordinator', ?, ?, 1)
    `);
    const insertSub = env.rt.store.db.prepare(`
      INSERT INTO tasks (
        id, context_id, parent_task_id, from_node, to_agent_id, title, input_text, params_json, state,
        source, created_at, updated_at, changed_seq
      ) VALUES (?, ?, ?, 'muse', 'worker-a', 'sub', '', ?, 'working', 'coordinator_subtask', ?, ?, 1)
    `);
    const insertFinding = env.rt.store.db.prepare(`
      INSERT INTO task_activities (
        task_id, root_task_id, context_id, actor_id, claim_token, kind, body, evidence_json, dedupe_key, created_at
      ) VALUES (?, ?, ?, 'worker-a', '', 'finding', ?, '[]', ?, ?)
    `);
    const now = Date.now();
    const clogIds = [];
    env.rt.store.transaction(() => {
      for (let i = 0; i < 205; i++) {
        const rid = `clog_${String(i).padStart(3, "0")}`;
        clogIds.push(rid);
        const sid = `clogsub_${String(i).padStart(3, "0")}`;
        insertTask.run(
          rid,
          `ctx_clog_${i}`,
          null,
          JSON.stringify({
            coordinator: {
              _origin: "hub:coordinator:v1",
              enabled: true,
              status: "waiting_subtasks",
              root_task_id: rid,
              round: 1,
              current_round: 1,
              business_round: 1,
              max_rounds: 3,
              max_proactive_wakes: 0,
              proactive_wake_used: 0,
              stopped: false,
            },
          }),
          "waiting_subtasks",
          now,
          now
        );
        insertSub.run(
          sid,
          `ctx_clog_${i}`,
          rid,
          JSON.stringify({
            _coord_subtask: { _origin: "hub:coordinator:v1", root_task_id: rid },
          }),
          now,
          now
        );
        insertFinding.run(sid, rid, `ctx_clog_${i}`, `old ${i}`, `old_${i}`, stamp);
      }
    });
    env.rt.taskService.coordinatorService.stop();
    const started = Date.now();
    const processed = env.rt.taskService.coordinatorService.reconcilePendingFindings(Date.now());
    assert.ok(Date.now() - started < 15_000, "分页扫描不得死循环");
    const ids = processed.map((item) => item.root_task_id);
    assert.equal(new Set(ids).size, ids.length, "同一根任务不得被重复处理");
    assert.ok(ids.includes(chain.rootId), "第 206 条链必须跨过相同 earliest_created_at 的分页边界");
    assert.equal(processed.find((item) => item.root_task_id === chain.rootId)?.action, "woke");
    assert.ok(ids.length > 200, `扫描停在前 200 条，实际 ${ids.length}`);
    const turns = env.rt.store.db.prepare(
      "SELECT COUNT(*) AS c FROM tasks WHERE source = 'coordinator_wakeup' AND json_extract(params_json, '$.coordinator.root_task_id') = ?"
    ).get(chain.rootId).c;
    assert.equal(turns, 1);
    assert.equal(clogIds.length, 205);
  } finally {
    await env.done();
  }
});

test("D5 I3-4 130 条 finding 的交接附件可被 Leader 下载且围栏闭合", { timeout: 60_000 }, async () => {
  const env = await bootHub({ AH_FINDING_COALESCE_MS: "60000" });
  try {
    const A = seedActors(env.rt);
    const chain = await startChain(env, A, { subs: ["a"], maxRounds: 4, coordinator: { max_proactive_wakes: 0 }, ctx: "ctx_md" });
    for (let i = 0; i < 130; i++) {
      await A.waC.reportActivity(chain.subs.a.id, {
        kind: "finding",
        body: `发现 ${i} ${"内容".repeat(40)}`,
        dedupe_key: `bulk_${i}`,
        claim_token: chain.subs.a.claim,
      });
    }
    await A.waC.complete(chain.subs.a.id, { summary: "A", text: "A-OUT", claim_token: chain.subs.a.claim });
    const fin = await waitFor(() => {
      const rows = env.rt.store.db.prepare(
        "SELECT id, state, source FROM tasks WHERE source = 'coordinator_wakeup' AND json_extract(params_json, '$.coordinator.root_task_id') = ?"
      ).all(chain.rootId);
      return rows.find((row) => row.state === "submitted") || null;
    }, { timeoutMs: 8000, label: "final turn" });
    const turn = env.rt.store.getTask(fin.id);
    const offset = Number(turn.params?.coordinator?.guide_offset || 0);
    const body = String(turn.input_text || "").slice(0, offset || undefined);
    const opens = body.match(/<untrusted-subtask-output\b/g) || [];
    const closes = body.match(/<\/untrusted-subtask-output\b/g) || [];
    assert.ok(opens.length > 0, "紧凑正文应保留围栏");
    assert.equal(opens.length, closes.length, `围栏未闭合 open=${opens.length} close=${closes.length}`);
    const fileIds = [
      ...(turn.attachments || []).map((att) => String(att.uri || att.url || "")),
      body,
    ].join("\n").match(/hub:\/\/files\/([a-f0-9]{16,64})/g) || [];
    assert.ok(fileIds.length > 0, "超长 finding 应落成 .md 交接附件");
    const fileId = fileIds[0].split("/").pop();
    const linked = env.rt.store.listFileLinkedTasks(fileId).map((item) => item.id);
    assert.ok(linked.includes(fin.id), `file_links 未授权给收尾 Turn，linked=${linked}`);
    const ok = await fetch(`${env.rt.url}/api/v1/files/${fileId}`, { headers: { Authorization: `Bearer ${A.muse.token}` } });
    assert.equal(ok.status, 200);
    const denied = await fetch(`${env.rt.url}/api/v1/files/${fileId}`, { headers: { Authorization: `Bearer ${A.outsider.token}` } });
    assert.equal(denied.status, 403);
  } finally {
    await env.done();
  }
});

test("D5 T4-2 末轮且 in_flight 归零时不得停在 waiting_subtasks", async () => {
  const env = await bootHub({ AH_FINDING_COALESCE_MS: "60000" });
  try {
    const A = seedActors(env.rt);
    const chain = await startChain(env, A, { subs: ["a"], maxRounds: 2, coordinator: { max_proactive_wakes: 2 }, ctx: "ctx_t42" });
    await A.waC.reportActivity(chain.subs.a.id, {
      kind: "finding",
      body: "末轮发现",
      dedupe_key: "t42",
      claim_token: chain.subs.a.claim,
    });
    const root = env.rt.store.getTask(chain.rootId);
    root.params.coordinator.business_round = root.params.coordinator.max_rounds;
    env.rt.store.db.prepare("UPDATE tasks SET params_json = ? WHERE id = ?").run(JSON.stringify(root.params), chain.rootId);
    await A.waC.complete(chain.subs.a.id, { summary: "A", text: "A-FINAL", claim_token: chain.subs.a.claim });
    env.rt.taskService.coordinatorService.reconcilePendingFindings(Date.now());
    const status = rootCoord(env.rt, chain.rootId).status;
    const active = env.rt.store.db.prepare(
      `SELECT id, state FROM tasks
       WHERE source IN ('coordinator', 'coordinator_wakeup')
         AND (id = ? OR json_extract(params_json, '$.coordinator.root_task_id') = ?)`
    ).all(chain.rootId, chain.rootId).filter((row) => ACTIVE.has(row.state));
    assert.ok(
      ["completed", "failed", "stopped"].includes(status) || active.length === 1,
      `末轮 in_flight=0 后卡在 ${status}，活跃 Turn ${active.length}`
    );
    assert.notEqual(status, "waiting_subtasks");
  } finally {
    await env.done();
  }
});

test("D5 T4-2 proactive Turn 在 business_round===max_rounds 且 in_flight=0 时失败必须收敛", async () => {
  const env = await bootHub({ AH_FINDING_COALESCE_MS: "30" });
  try {
    const A = seedActors(env.rt);
    const chain = await startChain(env, A, { subs: ["a"], maxRounds: 2, coordinator: { max_proactive_wakes: 2 }, ctx: "ctx_t42b" });
    await A.waC.reportActivity(chain.subs.a.id, {
      kind: "finding",
      body: "proactive",
      dedupe_key: "t42b",
      claim_token: chain.subs.a.claim,
    });
    const turn = await waitFor(() => {
      const rows = env.rt.store.db.prepare(
        "SELECT id, state FROM tasks WHERE source = 'coordinator_wakeup' AND json_extract(params_json, '$.coordinator.root_task_id') = ?"
      ).all(chain.rootId);
      return rows.find((row) => row.state === "submitted") || null;
    }, { label: "proactive turn" });
    const claimed = await A.museC.claimTask(turn.id);
    await A.waC.complete(chain.subs.a.id, { summary: "A", text: "A-DONE", claim_token: chain.subs.a.claim });
    const root = env.rt.store.getTask(chain.rootId);
    root.params.coordinator.business_round = root.params.coordinator.max_rounds;
    env.rt.store.db.prepare("UPDATE tasks SET params_json = ? WHERE id = ?").run(JSON.stringify(root.params), chain.rootId);
    await A.museC.fail(turn.id, { error: "proactive crashed", retryable: false, claim_token: claimed.task.claim_token });
    const status = rootCoord(env.rt, chain.rootId).status;
    const active = env.rt.store.db.prepare(
      `SELECT id, state FROM tasks
       WHERE source IN ('coordinator', 'coordinator_wakeup')
         AND (id = ? OR json_extract(params_json, '$.coordinator.root_task_id') = ?)`
    ).all(chain.rootId, chain.rootId).filter((row) => ACTIVE.has(row.state));
    assert.ok(["completed", "failed", "stopped"].includes(status), `proactive 失败后停在 ${status}`);
    assert.equal(active.length, 0, "失败收敛后不得再留活跃 Turn");
    assert.notEqual(status, "waiting_subtasks");
  } finally {
    await env.done();
  }
});
