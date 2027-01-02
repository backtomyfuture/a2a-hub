import { grantDeviceWorker } from "../src/core/device-grants.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { GatewayClient } from "../src/client/gateway-client.mjs";
import { LongPollBroker } from "../src/core/broker.mjs";
import {
  invalidateConfigCache,
  loadConfigJsonCached,
  loadWorkersJsonCached,
  readEnvFileCached,
  resolveClientTokenCached,
  saveConfigJson,
  saveWorkersJson,
  writeLockedAppEnvVars,
} from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { WebhookDispatcher } from "../src/core/webhooks.mjs";
import { HubStore } from "../src/store/db.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("Static Asset Cache & ETag/304: /app.js 返回 ETag 且 If-None-Match 命中返回 304", async () => {
  const dir = makeTempDir("ah-p1-static-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p1_static_tok" },
    withDeviceDaemon: false,
  });

  try {
    const r1 = await fetch(`${rt.url}/app.js`);
    assert.equal(r1.status, 200);
    const etag = r1.headers.get("etag");
    assert.ok(etag, "/app.js 应返回 ETag 响应头");
    assert.equal(r1.headers.get("cache-control"), "no-cache");
    const body1 = await r1.text();
    assert.ok(body1.includes("connectEvents"), "/app.js 应包含 SSE 客户端逻辑");

    const r2 = await fetch(`${rt.url}/app.js`, {
      headers: { "If-None-Match": etag },
    });
    assert.equal(r2.status, 304, "匹配 If-None-Match 应返回 304 Not Modified");
    assert.equal(r2.headers.get("etag"), etag);
    const body2 = await r2.text();
    assert.equal(body2, "", "304 响应体应为空");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SSE /api/v1/events & /api/v1/state ETag/304: 鉴权、ready/delta 合并推送与断连清理", async () => {
  const dir = makeTempDir("ah-p1-sse-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p1_sse_tok" },
    withDeviceDaemon: false,
  });

  try {
    // 1) 未鉴权禁止订阅 SSE
    const unauth = await fetch(`${rt.url}/api/v1/events`);
    assert.equal(unauth.status, 401);

    // 2) /api/v1/state 返回弱 ETag，If-None-Match 匹配时返回 304
    const stResp1 = await fetch(`${rt.url}/api/v1/state`, {
      headers: { Authorization: "Bearer p1_sse_tok" },
    });
    assert.equal(stResp1.status, 200);
    const stateEtag = stResp1.headers.get("etag");
    assert.match(stateEtag || "", /^W\/"state-\d+-[a-f0-9]+"$/);
    const stJson = await stResp1.json();
    assert.equal(stJson.ok, true);

    const stResp2 = await fetch(`${rt.url}/api/v1/state`, {
      headers: { Authorization: "Bearer p1_sse_tok", "If-None-Match": stateEtag },
    });
    assert.equal(stResp2.status, 304);

    // 3) 订阅 SSE，连续派单并完成任务，验证 ready + 50ms 合并 delta 推送与断连注销
    const owner = new GatewayClient(rt.url, { token: "p1_sse_tok" });
    const ag = await owner.post("/api/v1/agents", {
      id: "sse-bot",
      name: "SSE Bot",
      platform: "generic-http",
      summary: "SSE 测试",
    });
    const bot = new GatewayClient(rt.url, { token: ag.token });

    const sseAc = new AbortController();
    const sseResp = await fetch(`${rt.url}/api/v1/events`, {
      headers: { Authorization: "Bearer p1_sse_tok" },
      signal: sseAc.signal,
    });
    assert.equal(sseResp.status, 200);
    assert.match(sseResp.headers.get("content-type") || "", /text\/event-stream/);

    const reader = sseResp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const parsedEvents = [];

    const readUntil = async (predicate, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate(parsedEvents)) {
        const remain = deadline - Date.now();
        if (remain <= 0) throw new Error(`等待 SSE 事件超时，已收到: ${JSON.stringify(parsedEvents)}`);
        const res = await Promise.race([
          reader.read(),
          new Promise((_, rej) => setTimeout(() => rej(new Error("read timeout")), remain)),
        ]);
        if (res.done) break;
        buffer += decoder.decode(res.value, { stream: true });
        let sepIdx;
        while ((sepIdx = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, sepIdx);
          buffer = buffer.slice(sepIdx + 2);
          if (!block.trim() || block.startsWith(":")) continue;
          let evName = "message";
          let evData = "";
          for (const line of block.split("\n")) {
            if (line.startsWith("event:")) evName = line.slice(6).trim();
            else if (line.startsWith("data:")) evData += line.slice(5).trim();
          }
          parsedEvents.push({ event: evName, data: evData ? JSON.parse(evData) : null });
        }
      }
    };

    await readUntil((evs) => evs.some((e) => e.event === "ready"));
    assert.equal(rt.broker._subscribers.size, 1);

    const d = await owner.dispatchTask({
      to: "sse-bot",
      title: "SSE 合并测试",
      input_text: "hello",
    });
    const tid = d.tasks[0].id;
    await bot.claimTask(tid);
    await bot.complete(tid, { summary: "done", text: "ok" });

    await readUntil((evs) =>
      evs.some(
        (e) =>
          e.event === "delta" &&
          Array.isArray(e.data?.events) &&
          e.data.events.some((item) => item.taskId === tid && item.type === "task.completed")
      )
    );

    const deltaFrames = parsedEvents.filter((e) => e.event === "delta");
    assert.ok(deltaFrames.length >= 1, "应收到至少一帧 delta");
    assert.ok(
      deltaFrames.some((f) => f.data.events.some((ev) => ev.contextId === d.context_id)),
      "delta 事件应携带 contextId 以便前端精准刷新线程"
    );

    // 主动断开 SSE 后，broker 订阅者应清理归零
    sseAc.abort();
    try { await reader.cancel(); } catch {}
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(rt.broker._subscribers.size, 0, "SSE 断连后应注销 broker 订阅");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("LongPollBroker: scope 隔离、设备自噪过滤与立即唤醒精确性", async () => {
  const dir = makeTempDir("ah-p1-broker-");
  const store = new HubStore(path.join(dir, "hub.db"));
  try {
    const broker = new LongPollBroker(store);
    const s0 = store.nextSeq();
    assert.equal(broker.currentSeq(), s0);

    // 1) 无关 Agent 或自身 working/completed/failed 不得唤醒 scope="device"
    const deviceWaitPromise = broker.waitForChange({
      scope: "device",
      sinceSeq: s0,
      timeoutSec: 2,
      deviceId: "dev-1",
      agentIds: ["dev-1--claude"],
    });

    const s1 = store.nextSeq();
    broker.publish({ type: "task.created", seq: s1, taskId: "t_other", agentId: "other-agent", state: "submitted" });
    const s2 = store.nextSeq();
    broker.publish({ type: "task.working", seq: s2, taskId: "t_self", agentId: "dev-1--claude", state: "working" });
    const s3 = store.nextSeq();
    broker.publish({ type: "task.completed", seq: s3, taskId: "t_self", agentId: "dev-1--claude", state: "completed" });
    const s4 = store.nextSeq();
    broker.publish({ type: "task.failed", seq: s4, taskId: "t_self", agentId: "dev-1--claude", state: "failed" });
    const s5 = store.nextSeq();
    broker.publish({ type: "task.input_required", seq: s5, taskId: "t_self", agentId: "dev-1--claude", state: "input-required" });
    const s6 = store.nextSeq();
    broker.publish({ type: "task.auth_required", seq: s6, taskId: "t_self", agentId: "dev-1--claude", state: "auth-required" });

    // 2) 检查即刻调用 waitForChange(sinceSeq: s0) 也不会因为全局 seq 已到 s6 而假唤醒
    const immCheck = await broker.waitForChange({
      scope: "device",
      sinceSeq: s0,
      timeoutSec: 0.05,
      deviceId: "dev-1",
      agentIds: ["dev-1--claude"],
    });
    assert.equal(immCheck.immediate, undefined, "仅发生无关或自噪事件时不应 immediate 假唤醒");

    // 3) 真正的 task.created 到来时必须立即唤醒正在挂起的 deviceWaitPromise
    const s7 = store.nextSeq();
    broker.publish({
      type: "task.created",
      seq: s7,
      taskId: "t_real",
      agentId: "dev-1--claude",
      state: "submitted",
    });

    const woke = await deviceWaitPromise;
    assert.equal(woke.woke, true);
    assert.equal(woke.seq, s7);
    assert.equal(woke.event?.taskId, "t_real");

    // 4) 刚唤醒后 sinceSeq=s6 再查 waitForChange 应命中 scopeSeq (s7 > s6) 立即返回
    const immReal = await broker.waitForChange({
      scope: "device",
      sinceSeq: s6,
      timeoutSec: 2,
      deviceId: "dev-1",
      agentIds: ["dev-1--claude"],
    });
    assert.equal(immReal.woke, true);
    assert.equal(immReal.immediate, true);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Streaming File Upload/Download & ETag/304: 二进制流上传、流式下载与 304 缓存", async () => {
  const dir = makeTempDir("ah-p1-files-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p1_files_tok" },
    withDeviceDaemon: false,
  });

  try {
    const payload = Buffer.from("streamed-binary-payload-0123456789".repeat(100), "utf8");
    const upResp = await fetch(`${rt.url}/api/v1/files`, {
      method: "POST",
      headers: {
        Authorization: "Bearer p1_files_tok",
        "Content-Type": "application/octet-stream",
        "X-File-Name": encodeURIComponent("stream-test.bin"),
        "X-File-Mime": "text/plain",
      },
      body: payload,
    });
    assert.equal(upResp.status, 201);
    const upJson = await upResp.json();
    assert.equal(upJson.ok, true);
    assert.equal(upJson.file.size, payload.byteLength);

    const dl1 = await fetch(`${rt.url}/api/v1/files/${upJson.file.id}`, {
      headers: { Authorization: "Bearer p1_files_tok" },
    });
    assert.equal(dl1.status, 200);
    const etag = dl1.headers.get("etag");
    assert.equal(etag, `"file-${upJson.file.id}"`);
    assert.match(dl1.headers.get("cache-control") || "", /immutable/);
    const dlBuf = Buffer.from(await dl1.arrayBuffer());
    assert.equal(dlBuf.equals(payload), true);

    const dl304 = await fetch(`${rt.url}/api/v1/files/${upJson.file.id}`, {
      headers: { Authorization: "Bearer p1_files_tok", "If-None-Match": etag },
    });
    assert.equal(dl304.status, 304);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("InProcessDeviceClient: 同进程本机 DeviceDaemon 零拷贝闭环执行", async (t) => {
  const dir = makeTempDir("ah-p1-inproc-");
  saveConfigJson(dir, { mode: "hub", deviceId: "inproc-box", listen: "127.0.0.1:0" });
  saveWorkersJson(dir, [
    {
      key: "echoer",
      name: "Echo Worker",
      platform: "cli",
      command: `${JSON.stringify(process.execPath)} -e "console.log(JSON.stringify({summary:'inproc-ok',text:'done'}))"` ,
      cwd: dir,
      enabled: true,
    },
  ]);

  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p1_inproc_tok" },
    withDeviceDaemon: true,
  });

  try {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "ah-granted-"));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    grantDeviceWorker(dir, { workerKey: "echoer", mode: "trusted", accessLevel: "workspace-write", workspaceName: "repo", path: fs.realpathSync(workspace) });
    await rt.deviceDaemon.syncNow();
    assert.ok(rt.deviceDaemon, "应启用本机 DeviceDaemon");
    assert.equal(
      rt.deviceDaemon.client instanceof GatewayClient,
      false,
      "默认应使用同进程 InProcessDeviceClient 而非 HTTP GatewayClient"
    );

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !rt.store.getAgent("inproc-box--echoer")) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(rt.store.getAgent("inproc-box--echoer"), "本机 Worker 应已同步上线");

    const owner = new GatewayClient(rt.url, { token: "p1_inproc_tok" });
    const t0 = Date.now();
    const disp = await owner.dispatchTask({
      to: "inproc-box--echoer",
      title: "同进程执行测试",
      input_text: "ping",
    });
    const tid = disp.tasks[0].id;

    let doneTask = null;
    const execDeadline = Date.now() + 8000;
    while (Date.now() < execDeadline) {
      const cur = rt.store.getTask(tid);
      if (cur?.state === "completed" || cur?.state === "failed") {
        doneTask = cur;
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(doneTask?.state, "completed");
    assert.equal(doneTask.receipt?.text, "done");
    assert.ok(doneTask.claimed_at - t0 < 1500, "同进程派发到认领延迟应极低");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ConfigCache & WebhookDispatcher: 磁盘热变更即时感知与无 Webhook 零配置读取", () => {
  const dir = makeTempDir("ah-p1-cfg-");
  try {
    invalidateConfigCache();
    writeLockedAppEnvVars(dir, { AH_API_TOKEN: "tok_v1", AH_PUBLIC_URL: "https://a.example.com" });
    saveConfigJson(dir, { deviceId: "dev-a", apiToken: "cfg_v1" });
    saveWorkersJson(dir, [{ key: "w1", command: "echo 1" }]);

    assert.equal(resolveClientTokenCached(dir, { env: {}, prefer: "owner" }), "tok_v1");
    assert.equal(resolveClientTokenCached(dir, { env: { AH_API_TOKEN: "env_override" }, prefer: "owner" }), "env_override");
    assert.equal(readEnvFileCached(path.join(dir, "app.env")).AH_PUBLIC_URL, "https://a.example.com");
    assert.equal(loadConfigJsonCached(dir).deviceId, "dev-a");
    assert.equal(loadWorkersJsonCached(dir).length, 1);

    // 进程内写入立即刷新缓存
    writeLockedAppEnvVars(dir, { AH_API_TOKEN: "tok_v2_longer" });
    saveConfigJson(dir, { deviceId: "dev-b", apiToken: "cfg_v2" });
    saveWorkersJson(dir, [{ key: "w1", command: "echo 1" }, { key: "w2", command: "echo 2" }]);
    assert.equal(resolveClientTokenCached(dir, { env: {}, prefer: "owner" }), "tok_v2_longer");
    assert.equal(loadConfigJsonCached(dir).deviceId, "dev-b");
    assert.equal(loadWorkersJsonCached(dir).length, 2);

    // 外部直接 fs.writeFileSync 改写（如测试或手工改文件）也能无延迟感知
    fs.writeFileSync(path.join(dir, "app.env"), "AH_API_TOKEN=tok_v3_external\n", "utf8");
    assert.equal(resolveClientTokenCached(dir, { env: {}, prefer: "owner" }), "tok_v3_external");

    // WebhookDispatcher：目标 Agent 未配置 webhook_url 时不得调用 hubUrlResolver
    const store = new HubStore(path.join(dir, "hub.db"));
    try {
      store.createAgent({ id: "plain-agent", name: "Plain", transport: "poll" });
      let resolverCalls = 0;
      const wd = new WebhookDispatcher(store, {
        hubUrlResolver: () => {
          resolverCalls += 1;
          return "https://hub.example.com";
        },
      });
      wd.handleEvent({
        type: "task.created",
        seq: 1,
        taskId: "t1",
        contextId: "c1",
        fromNode: "owner",
        agentId: "plain-agent",
        state: "submitted",
        title: "test",
      });
      assert.equal(resolverCalls, 0, "无 Webhook 配置时不应触发 hubUrlResolver");
    } finally {
      store.close();
    }
  } finally {
    invalidateConfigCache(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("GET /api/v1/state: 定时健康与 listWithStatus 一致（含 missed），且 presence 变离线/上线时不返回过期 304", async () => {
  const dir = makeTempDir("ah-p1-state-fresh-");
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "p1_state_fresh_tok" },
    withDeviceDaemon: false,
  });
  try {
    const ag = rt.store.createAgent({ id: "edge-bot", name: "EdgeBot", role: "worker", transport: "poll", poll_interval_min: 5 });
    const oldMs = Date.now() - 4 * 3600_000;
    rt.store.upsertSchedule({
      id: "edge-missed-1",
      agent_id: "edge-bot",
      name: "Edge Missed",
      driver: "edge",
      interval_min: 30,
      enabled: true,
      last_run_at: oldMs,
      next_run_at: oldMs + 30 * 60_000,
    });

    const r1 = await fetch(`${rt.url}/api/v1/state`, {
      headers: { Authorization: "Bearer p1_state_fresh_tok" },
    });
    assert.equal(r1.status, 200);
    const etag1 = r1.headers.get("etag");
    assert.ok(etag1, "state 响应应返回弱 ETag");
    const s1 = await r1.json();
    const stateSch = s1.schedules.find((s) => s.id === "edge-missed-1");
    const directSch = rt.schedules.listWithStatus(null).find((s) => s.id === "edge-missed-1");
    assert.equal(stateSch?.health, "missed", "/api/v1/state 必须与 listWithStatus 一致识别出 missed 定时");
    assert.equal(stateSch?.health, directSch?.health);
    assert.equal(s1.agents.find((a) => a.id === "edge-bot")?.online, false);

    // 同一时刻无变化，带 If-None-Match 应返回 304
    const r304 = await fetch(`${rt.url}/api/v1/state`, {
      headers: { Authorization: "Bearer p1_state_fresh_tok", "If-None-Match": etag1 },
    });
    assert.equal(r304.status, 304);

    // Agent 仅通过 check/poll 刷新 presence（不递增全局 seq），带旧 ETag 必须返回 200 且 online: true
    await fetch(`${rt.url}/api/v1/agents/edge-bot/check`, {
      headers: { Authorization: `Bearer ${ag.token}` },
    });
    const r2 = await fetch(`${rt.url}/api/v1/state`, {
      headers: { Authorization: "Bearer p1_state_fresh_tok", "If-None-Match": etag1 },
    });
    assert.equal(r2.status, 200, "presence 上线变化即使未递增 seq 也不得返回过期 304");
    const s2 = await r2.json();
    assert.equal(s2.agents.find((a) => a.id === "edge-bot")?.online, true);
    assert.notEqual(r2.headers.get("etag"), etag1);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
