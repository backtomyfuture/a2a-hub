import { pairTestDevice } from "./pair-fixture.mjs";
// PR 3 专项测试：
// - 设备侧 T3 过程留痕默认开启、显式 false 关闭、非法非布尔值 fail-closed false，Hub 侧严格 === true 不放宽；
// - local-node PUT /workers/:key 新增/编辑不传字段不物化 false、显式 false 保留、非法类型 400；
// - 远端设备开关 worker_transcript_excerpts（受 AH_REMOTE_DEVICE_SETTINGS 门控、即时同步 metadata、not_t3_worker、防注入与防 TypeError）；
// - device-drawer.js 5 态渲染与 local-node-panel.js 默认开启/隐私文案；
// - Leader a2a_inspect(view="task") 轻量返回 recent_activities（<=8 条、升序、<=200 字不腰斩 [REDACTED]、5 字段白名单）+ activity_count + 权限隔离 + outputSchema 校验 + 不推进水位。

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import {
  enrichWorkerSyncEntry,
  resolveT3TranscriptExcerptsEnabled,
} from "../src/core/cli-catalog.mjs";
import {
  sanitizeDeviceCapabilities,
  validateRemoteDeviceSettingsPatch,
} from "../src/core/device-settings.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { hashToken } from "../src/store/db.mjs";
import { handleLocalNodeRoutes } from "../src/server/routes/local-node.mjs";
import { renderDeviceDrawer, clearDeviceDrawerCache } from "../src/web/components/device-drawer.js";
import { store, setState } from "../src/web/state.js";

function makeTempDir(prefix = "ah-pr3-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function saveWorkersJson(dir, workers) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "workers.json"), JSON.stringify(workers, null, 2), { mode: 0o600 });
}

function readWorkersJson(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, "workers.json"), "utf8"));
}

function makeFakeRoot() {
  return {
    innerHTML: "",
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
  };
}

async function bootHub({ ownerToken = "ah_owner_pr3_test" } = {}) {
  const hubDir = makeTempDir("ah-pr3-hub-");
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: ownerToken },
    withDeviceDaemon: false,
  });
  const baseUrl = rt.url;
  const owner = new GatewayClient(baseUrl, { token: ownerToken });
  const deviceRec = await pairTestDevice(owner, { name: "mac-pr3", id: "mac-pr3" });
  const leaderARec = await owner.post("/api/v1/agents", { id: "leader-a", name: "Leader A", role: "leader", platform: "generic-http" });
  const leaderBRec = await owner.post("/api/v1/agents", { id: "leader-b", name: "Leader B", role: "leader", platform: "generic-http" });
  const workerRec = await owner.post("/api/v1/agents", { id: "worker-x", name: "Worker X", role: "worker", platform: "generic-http" });
  return {
    rt,
    hubDir,
    baseUrl,
    owner,
    device: { id: "mac-pr3", token: deviceRec.token },
    deviceClient: new GatewayClient(baseUrl, { token: deviceRec.token }),
    leaderA: { id: "leader-a", token: leaderARec.token },
    leaderB: { id: "leader-b", token: leaderBRec.token },
    workerX: { id: "worker-x", token: workerRec.token },
    async close() {
      await rt.stop().catch(() => {});
      fs.rmSync(hubDir, { recursive: true, force: true });
    },
  };
}

test("PR3-A1 单一真源 resolveT3TranscriptExcerptsEnabled 与 enrichWorkerSyncEntry 默认开启/显式关闭/fail-closed", () => {
  assert.equal(resolveT3TranscriptExcerptsEnabled({ key: "t3", preset: "t3" }), true);
  assert.equal(resolveT3TranscriptExcerptsEnabled({ key: "t3", platform: "t3", save_transcript_excerpts: undefined }), true);
  assert.equal(resolveT3TranscriptExcerptsEnabled({ key: "t3", platform: "t3", save_transcript_excerpts: true }), true);
  assert.equal(resolveT3TranscriptExcerptsEnabled({ key: "t3", platform: "t3", save_transcript_excerpts: false }), false);
  // 非法非布尔值必须 fail-closed 返回 false（防止 "false" / {} 被当 truthy 误开启）
  for (const bad of ["false", "true", "yes", 0, 1, null, {}, []]) {
    assert.equal(
      resolveT3TranscriptExcerptsEnabled({ key: "t3", platform: "t3", save_transcript_excerpts: bad }),
      false,
      `非法值 ${JSON.stringify(bad)} 必须 fail-closed 返回 false`
    );
    assert.equal(
      enrichWorkerSyncEntry({ key: "t3", preset: "t3", save_transcript_excerpts: bad }).metadata.save_transcript_excerpts,
      false
    );
  }
  // 非 T3/Claude/Codex、自定义非标准 key、script 一律 false 且不写入 metadata；
  // Claude/Codex 支持留痕但 resolveT3TranscriptExcerptsEnabled 仍仅对 T3 返回 true，且 enrichWorkerSyncEntry 默认上报 false。
  assert.equal(resolveT3TranscriptExcerptsEnabled({ key: "claude", preset: "claude" }), false);
  assert.equal(enrichWorkerSyncEntry({ key: "claude", preset: "claude" }).metadata.save_transcript_excerpts, false);
  assert.equal(enrichWorkerSyncEntry({ key: "codex", preset: "codex" }).metadata.save_transcript_excerpts, false);
  for (const nonSupported of [
    null,
    undefined,
    { key: "gemini", preset: "gemini" },
    { key: "my-custom", preset: "t3" },
    { key: "my-custom", preset: "claude" },
    { key: "t3", kind: "script", command: "node a.mjs" },
    { key: "t3", type: "script", command: "node a.mjs" },
    { key: "t3", kind: "script", save_transcript_excerpts: true, command: "node a.mjs" },
    { key: "claude", kind: "script", save_transcript_excerpts: true, command: "node a.mjs" },
  ]) {
    assert.equal(resolveT3TranscriptExcerptsEnabled(nonSupported), false);
    if (nonSupported) {
      const meta = enrichWorkerSyncEntry(nonSupported).metadata;
      assert.equal("save_transcript_excerpts" in meta, false);
    }
  }
  // 标准 T3 上报 true/false
  assert.equal(enrichWorkerSyncEntry({ key: "t3", preset: "t3" }).metadata.save_transcript_excerpts, true);
  assert.equal(enrichWorkerSyncEntry({ key: "t3", preset: "t3", save_transcript_excerpts: false }).metadata.save_transcript_excerpts, false);
});

test("PR3-A2 local-node PUT /workers/:key 新增/编辑不传字段不物化 false、显式 false 保留、非法类型 400", async () => {
  const cfgDir = makeTempDir("ah-pr3-local-");
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const handled = await handleLocalNodeRoutes(
      { req, res, url, method: req.method || "GET", pathname: url.pathname, configDir: cfgDir },
      { prefix: "/local-api/v1", homeDir: cfgDir }
    );
    if (!handled) {
      res.statusCode = 404;
      res.end("not found");
    }
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const call = async (method, p, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, {
      method,
      headers: {
        host: `127.0.0.1:${port}`,
        origin: `http://127.0.0.1:${port}`,
        "x-ah-local-csrf": "1",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: await res.json() };
  };

  try {
    // 1) 新增 T3 未传字段 -> 不物化 false，GET 返回 true
    const createDefault = await call("PUT", "/local-api/v1/workers/t3", {
      kind: "agent",
      preset: "t3",
      command: "t3",
    });
    assert.equal(createDefault.status, 200);
    const raw1 = readWorkersJson(cfgDir).find((w) => w.key === "t3");
    assert.equal("save_transcript_excerpts" in raw1, false, "新增未传字段不得物化 false");
    const list1 = await call("GET", "/local-api/v1/workers");
    assert.equal(list1.json.workers.find((w) => w.key === "t3").save_transcript_excerpts, true);

    // 2) 编辑未传字段 -> 仍保持省略/默认开启
    const editKeepDefault = await call("PUT", "/local-api/v1/workers/t3", {
      kind: "agent",
      preset: "t3",
      command: "t3",
      description: "updated",
    });
    assert.equal(editKeepDefault.status, 200);
    const raw2 = readWorkersJson(cfgDir).find((w) => w.key === "t3");
    assert.equal("save_transcript_excerpts" in raw2, false);

    // 3) 非法类型返回 400
    const bad = await call("PUT", "/local-api/v1/workers/t3", {
      kind: "agent",
      preset: "t3",
      command: "t3",
      save_transcript_excerpts: "false",
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error, "invalid_save_transcript_excerpts");

    // 4) 显式传 false -> 落盘 false，随后编辑不传仍保留 false
    const setOff = await call("PUT", "/local-api/v1/workers/t3", {
      kind: "agent",
      preset: "t3",
      command: "t3",
      save_transcript_excerpts: false,
    });
    assert.equal(setOff.status, 200);
    assert.equal(setOff.json.worker.save_transcript_excerpts, false);
    const editKeepOff = await call("PUT", "/local-api/v1/workers/t3", {
      kind: "agent",
      preset: "t3",
      command: "t3",
      description: "still off",
    });
    assert.equal(editKeepOff.status, 200);
    assert.equal(readWorkersJson(cfgDir).find((w) => w.key === "t3").save_transcript_excerpts, false);
    const list2 = await call("GET", "/local-api/v1/workers");
    assert.equal(list2.json.workers.find((w) => w.key === "t3").save_transcript_excerpts, false);

    // 5) 不支持的 Worker（如 gemini）不写入 save_transcript_excerpts；内置 Claude/Codex 默认省略且 GET 返回 false，显式开启则保留
    const geminiRes = await call("PUT", "/local-api/v1/workers/gemini", {
      kind: "agent",
      preset: "gemini",
      command: "gemini",
      save_transcript_excerpts: true,
    });
    assert.equal(geminiRes.status, 200);
    assert.equal("save_transcript_excerpts" in readWorkersJson(cfgDir).find((w) => w.key === "gemini"), false);
    const claudeDefaultRes = await call("PUT", "/local-api/v1/workers/claude", {
      kind: "agent",
      preset: "claude",
      command: "claude",
    });
    assert.equal(claudeDefaultRes.status, 200);
    assert.equal("save_transcript_excerpts" in readWorkersJson(cfgDir).find((w) => w.key === "claude"), false);
    const list3 = await call("GET", "/local-api/v1/workers");
    assert.equal(list3.json.workers.find((w) => w.key === "claude").save_transcript_excerpts, false);
    const claudeOnRes = await call("PUT", "/local-api/v1/workers/claude", {
      kind: "agent",
      preset: "claude",
      command: "claude",
      save_transcript_excerpts: true,
    });
    assert.equal(claudeOnRes.status, 200);
    assert.equal(readWorkersJson(cfgDir).find((w) => w.key === "claude").save_transcript_excerpts, true);
  } finally {
    await new Promise((r) => srv.close(r));
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});

test("PR3-A3 新旧混跑兼容：老设备不上报 metadata.save_transcript_excerpts 时 Hub 严格 === true 不签发 grant 且拒收", async () => {
  const hub = await bootHub();
  try {
    await hub.deviceClient.syncDevice("mac-pr3", [
      { key: "t3-old", name: "Old T3", platform: "t3", metadata: {} },
      { key: "claude", name: "Claude", platform: "claude-code", metadata: {} },
    ]);

    for (const target of ["mac-pr3--t3-old", "mac-pr3--claude"]) {
      const created = await hub.owner.post("/api/v1/tasks", { to: target, text: "hello" });
      const taskId = created.tasks[0].id;
      const claim = await hub.deviceClient.claimTask(taskId, "mac-pr3");
      assert.equal(claim.task.state, "working");

      // working 里程碑提交严格拒收 403
      await assert.rejects(
        () =>
          hub.deviceClient.submitTranscriptExcerpts(taskId, {
            phase: "working",
            claimToken: claim.task.claim_token,
            items: [{ type: "subagent", status: "started", title: "x", msg_key: "sub:1:started", seq: 0 }],
          }),
        (err) => err.status === 403 && err.code === "transcript_excerpts_disabled"
      );

      // 终态完成绝不签发 grant
      const done = await hub.deviceClient.complete(taskId, {
        claimToken: claim.task.claim_token,
        text: "done",
      });
      assert.equal(done.transcript_upload_grant, undefined);
      assert.equal(done.task.state, "completed");
    }
  } finally {
    await hub.close();
  }
});

test("PR3-B1 校验与防注入：validateRemoteDeviceSettingsPatch 拦截 EXEC_CONTROL_KEYS / 非字符串对象 / 未知键并支持能力位清洗", () => {
  assert.deepEqual(
    validateRemoteDeviceSettingsPatch({ worker_transcript_excerpts: { worker_key: "t3", enabled: false } }),
    { ok: true, patch: { worker_transcript_excerpts: { worker_key: "t3", enabled: false } } }
  );
  // EXEC_CONTROL_KEYS 拒收
  assert.equal(
    validateRemoteDeviceSettingsPatch({ worker_transcript_excerpts: { worker_key: "t3", enabled: true, command: "rm -rf /" } }).code,
    "forbidden_control_key"
  );
  assert.equal(
    validateRemoteDeviceSettingsPatch({ worker_transcript_excerpts: { worker_key: "t3", enabled: true, cwd: "/tmp" } }).code,
    "forbidden_control_key"
  );
  // 未知字段拒收
  assert.equal(
    validateRemoteDeviceSettingsPatch({ worker_transcript_excerpts: { worker_key: "t3", enabled: true, extra: 1 } }).code,
    "unknown_settings_key"
  );
  // 非字符串对象 { toString: 1 } 必须返回 400 invalid_worker_key，绝不抛 TypeError
  assert.doesNotThrow(() => {
    const r1 = validateRemoteDeviceSettingsPatch({ worker_transcript_excerpts: { worker_key: { toString: 1 }, enabled: true } });
    assert.equal(r1.ok, false);
    assert.equal(r1.code, "invalid_worker_key");
    const r2 = validateRemoteDeviceSettingsPatch({ worker_enabled: { worker_key: { toString: 1 }, enabled: true } });
    assert.equal(r2.ok, false);
    assert.equal(r2.code, "invalid_worker_key");
  });
  // 非布尔 enabled 拒收
  assert.equal(
    validateRemoteDeviceSettingsPatch({ worker_transcript_excerpts: { worker_key: "t3", enabled: "false" } }).ok,
    false
  );
  // 能力位清洗：仅显式携带时保留
  assert.equal("supports_worker_transcript_toggle" in sanitizeDeviceCapabilities({ remote_settings_enabled: true }), false);
  assert.equal(sanitizeDeviceCapabilities({ supports_worker_transcript_toggle: 1 }).supports_worker_transcript_toggle, true);
  assert.equal(sanitizeDeviceCapabilities({ supports_worker_transcript_toggle: false }).supports_worker_transcript_toggle, false);
});

test("PR3-B2 远端设备开关端到端：默认关闭拒绝、开启后改写 workers.json 并立即同步 metadata、非 T3 拒收 not_t3_worker", async () => {
  const hub = await bootHub();
  const devDir = makeTempDir("ah-pr3-dev-");
  let daemon = null;
  try {
    saveWorkersJson(devDir, [
      { key: "t3", kind: "agent", preset: "t3", platform: "t3", command: "t3" },
      { key: "claude", kind: "agent", preset: "claude", platform: "claude-code", command: "claude" },
      { key: "gemini", kind: "agent", preset: "gemini", platform: "gemini", command: "gemini" },
    ]);
    const env = {};
    daemon = new DeviceDaemon({
      configDir: devDir,
      hubUrl: hub.baseUrl,
      token: hub.device.token,
      deviceId: "mac-pr3",
      workers: readWorkersJson(devDir),
      env,
      t3PulseIntervalMs: 0,
    });
    await daemon.syncNow();
    assert.equal(hub.rt.store.getAgent("mac-pr3--t3")?.metadata?.save_transcript_excerpts, true);
    const caps1 = hub.rt.broker.getDeviceCapabilities("mac-pr3");
    assert.equal(caps1.supports_worker_transcript_toggle, true);
    assert.equal(caps1.remote_settings_enabled, false);

    // 1) 默认关闭：Hub 403，且绕过 Hub 强塞信令设备本机也拒绝且不写盘
    await assert.rejects(
      () => hub.owner.post("/api/v1/devices/mac-pr3/settings", { worker_transcript_excerpts: { worker_key: "t3", enabled: false } }),
      (err) => err.status === 403 && err.code === "remote_settings_disabled"
    );
    hub.rt.broker.requestDeviceSettingsApply("mac-pr3", {
      requestId: "req-bypass",
      patch: { worker_transcript_excerpts: { worker_key: "t3", enabled: false } },
      operator: "owner",
    });
    await daemon.runOnce();
    assert.equal(hub.rt.broker.getDeviceCapabilities("mac-pr3")?.settings_apply?.request_id, "req-bypass");
    assert.equal(hub.rt.broker.getDeviceCapabilities("mac-pr3").settings_apply.ok, false);
    assert.equal(hub.rt.broker.getDeviceCapabilities("mac-pr3").settings_apply.code, "remote_settings_disabled");
    assert.equal("save_transcript_excerpts" in readWorkersJson(devDir).find((w) => w.key === "t3"), false);

    // 2) 热开启 AH_REMOTE_DEVICE_SETTINGS=1（写 app.env）后远端关闭 t3 留痕，立刻同步到 Hub metadata（不额外调用 syncNow）
    fs.writeFileSync(path.join(devDir, "app.env"), "AH_REMOTE_DEVICE_SETTINGS=1\n", { mode: 0o600 });
    await daemon.syncNow();

    const offResp = await hub.owner.post("/api/v1/devices/mac-pr3/settings", {
      worker_transcript_excerpts: { worker_key: "t3", enabled: false },
    });
    assert.equal(offResp.ok, true);
    await daemon.runOnce();
    const applyOff = hub.rt.broker.getDeviceCapabilities("mac-pr3").settings_apply;
    assert.equal(applyOff.request_id, offResp.request_id);
    assert.equal(applyOff.ok, true);
    assert.deepEqual(applyOff.changed_keys, ["worker_transcript_excerpts:t3"]);
    assert.equal(readWorkersJson(devDir).find((w) => w.key === "t3").save_transcript_excerpts, false);
    assert.equal(hub.rt.store.getAgent("mac-pr3--t3").metadata.save_transcript_excerpts, false);

    // 3) 对不支持的 Worker（如 gemini）下发 -> 设备仍返回兼容错误码 not_t3_worker；Claude 支持远程切换且默认关闭
    const unsupportedResp = await hub.owner.post("/api/v1/devices/mac-pr3/settings", {
      worker_transcript_excerpts: { worker_key: "gemini", enabled: true },
    });
    await daemon.runOnce();
    const applyUnsupported = hub.rt.broker.getDeviceCapabilities("mac-pr3").settings_apply;
    assert.equal(applyUnsupported.request_id, unsupportedResp.request_id);
    assert.equal(applyUnsupported.ok, false);
    assert.equal(applyUnsupported.code, "not_t3_worker");
    assert.equal(hub.rt.store.getAgent("mac-pr3--claude")?.metadata?.save_transcript_excerpts, false);
    const claudeOnResp = await hub.owner.post("/api/v1/devices/mac-pr3/settings", {
      worker_transcript_excerpts: { worker_key: "claude", enabled: true },
    });
    await daemon.runOnce();
    const applyClaude = hub.rt.broker.getDeviceCapabilities("mac-pr3").settings_apply;
    assert.equal(applyClaude.request_id, claudeOnResp.request_id);
    assert.equal(applyClaude.ok, true);
    assert.equal(hub.rt.store.getAgent("mac-pr3--claude")?.metadata?.save_transcript_excerpts, true);

    // 4) Hub 路由层对未声明 supports_worker_transcript_toggle 的老设备返回 409 device_upgrade_required，且绝不排队下发
    const oldDevRec = await pairTestDevice(hub.owner, { name: "old-mac", id: "old-mac" });
    const oldDevClient = new GatewayClient(hub.baseUrl, { token: oldDevRec.token });
    await oldDevClient.syncDevice(
      "old-mac",
      [{ key: "t3-pro", name: "Old T3 Pro", platform: "t3", metadata: {} }],
      { platform: "darwin", capabilities: { remote_settings_enabled: true } }
    );
    await assert.rejects(
      () =>
        hub.owner.post("/api/v1/devices/old-mac/settings", {
          worker_transcript_excerpts: { worker_key: "t3-pro", enabled: false },
        }),
      (err) => err.status === 409 && err.code === "device_upgrade_required"
    );
    assert.deepEqual(hub.rt.broker.consumeDeviceSettingsApply("old-mac"), []);

    // 5) Hub 路由层对非法载荷返回 400（含 { toString: 1 } 与 EXEC_CONTROL_KEYS，绝不 500）
    for (const badBody of [
      { worker_transcript_excerpts: { worker_key: { toString: 1 }, enabled: true } },
      { worker_enabled: { worker_key: { toString: 1 }, enabled: true } },
      { worker_transcript_excerpts: { worker_key: "t3", enabled: true, command: "whoami" } },
    ]) {
      await assert.rejects(
        () => hub.owner.post("/api/v1/devices/mac-pr3/settings", badBody),
        (err) => err.status === 400
      );
    }
  } finally {
    await daemon?.stop().catch(() => {});
    await hub.close();
    fs.rmSync(devDir, { recursive: true, force: true });
  }
});

test("PR3-B3 device-drawer 5 态渲染与 local-node-panel 默认开启文案校验", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, report: null }),
  });
  try {
    const renderWith = ({ online, remoteEnabled, supportsToggle, transcriptVal, workerKey = "t3", workerKind = undefined, platform = undefined, preset = undefined }) => {
      clearDeviceDrawerCache();
      store.state = {
        devices: [
          {
            id: "dev-ui",
            name: "UI Mac",
            platform: "darwin",
            online,
            enabled: true,
            last_seen_at: Date.now(),
            capabilities: {
              remote_settings_enabled: remoteEnabled,
              ...(supportsToggle !== undefined ? { supports_worker_transcript_toggle: supportsToggle } : {}),
            },
          },
        ],
        agents: [
          {
            id: `dev-ui--${workerKey}`,
            kind: "device-worker",
            device_id: "dev-ui",
            worker_key: workerKey,
            name: workerKey,
            enabled: true,
            ...(platform !== undefined ? { platform } : {}),
            ...(preset !== undefined ? { preset } : {}),
            metadata: {
              ...(workerKind ? { worker_kind: workerKind } : {}),
              ...(transcriptVal !== undefined ? { save_transcript_excerpts: transcriptVal } : {}),
            },
          },
        ],
      };
      setState({ selectedDeviceId: "dev-ui" });
      const root = makeFakeRoot();
      renderDeviceDrawer(root, async () => {});
      return root.innerHTML;
    };

    // 1) 已开启 + 可远程切换
    const hOn = renderWith({ online: true, remoteEnabled: true, supportsToggle: true, transcriptVal: true });
    assert.ok(hOn.includes("已开启"));
    assert.ok(hOn.includes("关闭留痕"));
    assert.ok(hOn.includes("仅保存 T3 公开阶段进展与结构化里程碑"));
    assert.ok(!/data-device-transcript-toggle="t3"[^>]*disabled/.test(hOn));

    // 2) 已关闭 + 可远程切换
    const hOff = renderWith({ online: true, remoteEnabled: true, supportsToggle: true, transcriptVal: false });
    assert.ok(hOff.includes("已关闭"));
    assert.ok(hOff.includes("开启留痕"));
    assert.ok(!/data-device-transcript-toggle="t3"[^>]*disabled/.test(hOff));

    // 3) 仅本机管理（在线 + 支持能力位 + 未开 remoteEnabled）
    const hLocal = renderWith({ online: true, remoteEnabled: false, supportsToggle: true, transcriptVal: true });
    assert.ok(hLocal.includes("仅本机管理"));
    assert.ok(hLocal.includes("AH_REMOTE_DEVICE_SETTINGS=1"));
    assert.ok(/data-device-transcript-toggle="t3"[^>]*disabled/.test(hLocal));

    // 4) 设备离线
    const hOffline = renderWith({ online: false, remoteEnabled: true, supportsToggle: true, transcriptVal: true });
    assert.ok(hOffline.includes("设备离线"));
    assert.ok(hOffline.includes("设备离线，上线后可调整"));
    assert.ok(/data-device-transcript-toggle="t3"[^>]*disabled/.test(hOffline));

    // 5) 需升级（在线 + 不支持 supports_worker_transcript_toggle，且兼容未上报布尔值的老设备）
    const hUpgrade = renderWith({ online: true, remoteEnabled: true, supportsToggle: false, transcriptVal: undefined });
    assert.ok(hUpgrade.includes("需升级"));
    assert.ok(hUpgrade.includes("ah update"));
    assert.ok(/data-device-transcript-toggle="t3"[^>]*disabled/.test(hUpgrade));

    // script worker 与不支持的 gemini 不展示留痕控件；PR3 老设备上的 claude 提示需升级
    const hScript = renderWith({ online: true, remoteEnabled: true, supportsToggle: true, transcriptVal: true, workerKind: "script" });
    assert.equal(hScript.includes("data-device-transcript-row"), false);
    const hGemini = renderWith({ online: true, remoteEnabled: true, supportsToggle: true, transcriptVal: undefined, workerKey: "gemini", platform: "gemini" });
    assert.equal(hGemini.includes("data-device-transcript-row"), false);
    const hClaudeOld = renderWith({ online: true, remoteEnabled: true, supportsToggle: true, transcriptVal: undefined, workerKey: "claude", platform: "claude-code" });
    assert.ok(hClaudeOld.includes('data-device-transcript-row="claude"'));
    assert.ok(hClaudeOld.includes("需升级"));
    assert.ok(/data-device-transcript-toggle="claude"[^>]*disabled/.test(hClaudeOld));

    // P1-1 回归：
    // (a) 老设备（无 supports_worker_transcript_toggle）仅有 platform: "t3"（Hub 序列化无 preset）应展示「需升级」并禁用按钮
    const hOldPlatform = renderWith({ online: true, remoteEnabled: true, supportsToggle: undefined, transcriptVal: undefined, workerKey: "t3-pro", platform: "t3" });
    assert.ok(hOldPlatform.includes("data-device-transcript-row=\"t3-pro\""));
    assert.ok(hOldPlatform.includes("需升级"));
    assert.ok(/data-device-transcript-toggle="t3-pro"[^>]*disabled/.test(hOldPlatform));
    // (b) 已升级新设备（supports_worker_transcript_toggle: true）上的非标准 key（未上报布尔字段）不得渲染幽灵留痕行
    const hCustomNew = renderWith({ online: true, remoteEnabled: true, supportsToggle: true, transcriptVal: undefined, workerKey: "my-custom", platform: "t3", preset: "t3" });
    assert.equal(hCustomNew.includes("data-device-transcript-row"), false);

    // local-node-panel 文案
    const panelSrc = fs.readFileSync(path.join(process.cwd(), "src/web/components/local-node-panel.js"), "utf8");
    assert.ok(panelSrc.includes("（默认开启）"));
    assert.equal(panelSrc.includes("（默认关闭）"), false);
    assert.ok(panelSrc.includes("不含思考过程、工具原文或子任务正文"));
    assert.ok(panelSrc.includes("对有该任务读权限的角色（含 Leader）可见"));
  } finally {
    globalThis.fetch = origFetch;
    setState({ selectedDeviceId: null });
  }
});

test("PR3-C Leader a2a_inspect(view='task') 返回最新 8 条脱敏白名单活动 + 总数、单任务隔离、不腰斩 [REDACTED]、权限隔离、outputSchema 通过与不推进水位", async () => {
  const hub = await bootHub();
  try {
    await hub.deviceClient.syncDevice("mac-pr3", [
      { key: "t3", name: "T3", platform: "t3", metadata: { save_transcript_excerpts: true } },
    ]);
    const leaderAClient = new GatewayClient(hub.baseUrl, { token: hub.leaderA.token });
    const createdMain = await leaderAClient.post("/api/v1/tasks", { to: "mac-pr3--t3", text: "main task" });
    const mainTask = createdMain.tasks[0];
    const siblingTask = (
      await leaderAClient.post("/api/v1/tasks", { to: "mac-pr3--t3", text: "sibling task", context_id: mainTask.context_id })
    ).tasks[0];
    const childTask = (
      await leaderAClient.post("/api/v1/tasks", {
        to: "mac-pr3--t3",
        text: "child task",
        context_id: mainTask.context_id,
        parent_task_id: mainTask.id,
      })
    ).tasks[0];

    // 给主任务插入 105 条活动（含第 105 条超 200 字且边界附近带 sk- 密钥触发 [REDACTED]）
    for (let i = 1; i <= 104; i += 1) {
      hub.rt.store.appendTaskActivity({
        task_id: mainTask.id,
        root_task_id: mainTask.id,
        context_id: mainTask.context_id,
        actor_id: "mac-pr3--t3",
        claim_token: `secret_claim_${i}`,
        kind: i % 10 === 0 ? "finding" : "progress",
        body: `活动记录 #${i}`,
        evidence: [{ type: "note", label: `ev_${i}` }],
        dedupe_key: `d_${i}`,
      });
    }
    const longPrefix = "A".repeat(194);
    hub.rt.store.appendTaskActivity({
      task_id: mainTask.id,
      root_task_id: mainTask.id,
      context_id: mainTask.context_id,
      actor_id: "mac-pr3--t3",
      claim_token: "secret_claim_105",
      kind: "system",
      body: `${longPrefix} Bearer sk-1234567890abcdefghijklmnop 尾部内容`,
      evidence: [{ type: "note", label: "must_not_leak" }],
      dedupe_key: "sys:runtime_transcript:abcd1234:01:t:0123456789abcdef",
    });

    // 给同线程 sibling 与 child 各插入干扰活动，确认绝不混入 mainTask
    hub.rt.store.appendTaskActivity({
      task_id: siblingTask.id,
      root_task_id: mainTask.id,
      context_id: mainTask.context_id,
      actor_id: "mac-pr3--t3",
      kind: "finding",
      body: "SIBLING_LEAK_SENTINEL",
    });
    hub.rt.store.appendTaskActivity({
      task_id: childTask.id,
      root_task_id: mainTask.id,
      context_id: mainTask.context_id,
      actor_id: "mac-pr3--t3",
      kind: "finding",
      body: "CHILD_LEAK_SENTINEL",
    });

    const wmBefore = hub.rt.store.getWatermark("leader-a");
    const makeMcpClient = (actorId) => {
      const oaClient = hub.rt.store.createOAuthClient({
        clientName: `PR3 Test ${actorId}`,
        redirectUris: ["http://127.0.0.1:41999/callback"],
      });
      const oaTok = `ah_oa_${crypto.randomBytes(24).toString("base64url")}`;
      const oaRef = `ah_or_${crypto.randomBytes(24).toString("base64url")}`;
      const now = Date.now();
      hub.rt.store.createOAuthGrant({
        clientId: oaClient.client_id,
        clientName: `PR3 Test ${actorId}`,
        actorId,
        accessTokenHash: hashToken(oaTok),
        accessTokenExpiresAt: now + 3600_000,
        refreshTokenHash: hashToken(oaRef),
        refreshTokenExpiresAt: now + 30 * 86400_000,
        now,
      });
      return new GatewayClient(hub.baseUrl, { token: oaTok });
    };
    const mcpLeaderA = makeMcpClient("leader-a");
    const mcpLeaderB = makeMcpClient("leader-b");
    const mcpWorkerX = makeMcpClient("worker-x");

    // 1) 通过完整 HTTP /api/v1/mcp tools/call 路径验证 outputSchema 校验通过
    const rpcRes = await mcpLeaderA.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "a2a_inspect", arguments: { view: "task", task_id: mainTask.id } },
    });
    assert.equal(rpcRes.result.isError, false, `outputSchema 校验必须通过: ${JSON.stringify(rpcRes.result.structuredContent)}`);
    const payload = rpcRes.result.structuredContent;
    assert.equal(payload.activity_count, 105);
    assert.equal(payload.recent_activities.length, 8);
    // 时间/id 升序：98..105
    for (let i = 1; i < payload.recent_activities.length; i += 1) {
      assert.ok(payload.recent_activities[i].id > payload.recent_activities[i - 1].id);
    }
    assert.equal(payload.recent_activities[0].body, "活动记录 #98");
    const lastAct = payload.recent_activities[7];
    assert.equal(lastAct.source_type, "runtime_transcript");
    assert.ok(lastAct.body.length <= 200, `body 长度不得超 200，实际 ${lastAct.body.length}`);
    assert.ok(lastAct.body.endsWith("…"));
    assert.ok(!lastAct.body.includes("sk-1234567890"));
    assert.ok(!/\[REDACTED(?!\])/.test(lastAct.body), "不得腰斩 [REDACTED]");
    // 严格 5 字段白名单，不泄露 claim_token / dedupe_key / evidence / actor_id 等
    for (const item of payload.recent_activities) {
      assert.deepEqual(Object.keys(item).sort(), ["body", "created_at", "id", "kind", "source_type"]);
      assert.ok(!item.body.includes("SIBLING_LEAK_SENTINEL"));
      assert.ok(!item.body.includes("CHILD_LEAK_SENTINEL"));
    }
    // 不推进水位
    assert.equal(hub.rt.store.getWatermark("leader-a"), wmBefore);

    // 2) 多 Leader 只读语义对齐 AGENTS.md / actorCanReadTask：leader-b 只读可见（mine=false）且不推进水位；
    //    无关 Worker 严禁读取他人任务或活动（拒绝且零泄露）。
    const wmLeaderBBefore = hub.rt.store.getWatermark("leader-b");
    const leaderBRes = await mcpLeaderB.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "a2a_inspect", arguments: { view: "task", task_id: mainTask.id } },
    });
    assert.equal(leaderBRes.result.isError, false);
    assert.equal(leaderBRes.result.structuredContent.mine, false);
    assert.equal(leaderBRes.result.structuredContent.activity_count, 105);
    assert.equal(leaderBRes.result.structuredContent.recent_activities.length, 8);
    assert.equal(hub.rt.store.getWatermark("leader-b"), wmLeaderBBefore);

    const deniedRes = await mcpWorkerX.post("/api/v1/mcp", {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "a2a_inspect", arguments: { view: "task", task_id: mainTask.id } },
    });
    assert.equal(deniedRes.result?.isError, true);
    assert.equal(deniedRes.result?.structuredContent?.error, "leader_required");
    const deniedText = JSON.stringify(deniedRes);
    assert.ok(!deniedText.includes("活动记录 #"));
    assert.ok(!deniedText.includes("recent_activities"));
    const workerXClient = new GatewayClient(hub.baseUrl, { token: hub.workerX.token });
    await assert.rejects(
      () => workerXClient.get(`/api/v1/tasks/${mainTask.id}/activities?scope=task`),
      (err) => err.status === 403
    );
  } finally {
    await hub.close();
  }
});
