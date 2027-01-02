import { pairTestDevice } from "./pair-fixture.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { loadWorkersJson, saveWorkersJson } from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { renderWorkerCommand } from "../src/core/receipt.mjs";

function writeT3GrokCache(homeDir, slugs) {
  const dir = path.join(homeDir, ".t3", "caches");
  fs.mkdirSync(dir, { recursive: true });
  // 真实机器上有 grok 缓存就意味着实例曾登记过；按新判定补上启用实例登记，否则缓存模型不上报
  fs.mkdirSync(path.join(homeDir, ".t3", "userdata"), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, ".t3", "userdata", "settings.json"),
    JSON.stringify({ providerInstances: { grok: { enabled: true } } })
  );
  fs.writeFileSync(path.join(dir, "grok.json"), JSON.stringify({
    instanceId: "grok",
    enabled: true,
    status: "ready",
    models: slugs.map((slug) => ({
      slug,
      name: slug,
      capabilities: {
        optionDescriptors: [
          {
            id: "reasoningEffort",
            type: "select",
            options: [
              { id: "high", label: "High" },
              { id: "xhigh", label: "Extra High" },
            ],
          },
        ],
      },
    })),
  }));
}

test("能力卡：T3 与 Grok 只接受卡上的原词，失败探测不覆盖，失效默认被清空", async () => {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-card-hub-"));
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-card-dev-"));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-card-home-"));
  writeT3GrokCache(homeDir, ["grok-4.7"]);
  saveWorkersJson(devDir, [
    {
      key: "t3",
      name: "T3",
      platform: "t3",
      command: "t3 thread start --wait --json {model_args} {thinking_args} -",
      resume_command: "t3 thread send --wait --json {session} -",
    },
    {
      key: "grok",
      name: "Grok",
      platform: "grok",
      model_flag: "-m",
      command: "grok {model_args} {thinking_args} -p {prompt}",
    },
  ]);

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "card_owner" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "card_owner" });
    const devReg = await pairTestDevice(owner, { id: "edge-card", name: "Card" });
    let grokModels = ["grok-4.7"];
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "edge-card",
      hubUrl: rt.url,
      token: devReg.token,
      homeDir,
      env: {},
      validateWorker: null,
      runner: async () => ({ code: 0, stdout: "done", stderr: "" }),
      pollTimeoutSec: 1,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      probeModelsFn: async () => ({
        models: grokModels,
        model_catalog: grokModels.map((id) => ({ id })),
        detected_model: grokModels[0] || "",
        authoritative: grokModels.length > 0,
      }),
    });

    await daemon.refreshCapabilities({ reason: "boot", forceSync: true });
    const t3 = rt.store.getAgent("edge-card--t3");
    const grok = rt.store.getAgent("edge-card--grok");
    assert.ok(t3.model_catalog.some((m) => m.id === "grok/grok-4.7"));
    assert.equal(t3.model_catalog.find((m) => m.id === "grok/grok-4.7").thinking_key, "reasoningEffort");
    assert.deepEqual(
      t3.model_catalog.find((m) => m.id === "grok/grok-4.7").thinking_values.map((v) => v.id),
      ["high", "xhigh"]
    );
    assert.ok(grok.model_catalog.some((m) => m.id === "grok-4.7"));
    assert.deepEqual(
      grok.model_catalog.find((m) => m.id === "grok-4.7").thinking_values.map((v) => v.id),
      ["low", "medium", "high", "xhigh"]
    );

    await assert.rejects(
      () => owner.dispatchTask({ to: t3.id, title: "bad model", input_text: "hi", model: "grok/not-exist" }),
      (err) => err.status === 400 && err.code === "model_not_supported" && String(err.message).includes("grok/grok-4.7")
    );
    await assert.rejects(
      () => owner.dispatchTask({
        to: t3.id,
        title: "bad thinking",
        input_text: "hi",
        model: "grok/grok-4.7",
        thinking_level: "max",
      }),
      (err) => err.status === 400 && err.code === "thinking_not_supported" && String(err.message).includes("xhigh")
    );
    await assert.rejects(
      () => owner.dispatchTask({ to: t3.id, title: "need model", input_text: "hi", thinking_level: "high" }),
      (err) => err.status === 400 && err.code === "thinking_requires_model"
    );
    await assert.rejects(
      () => owner.dispatchTask({
        to: grok.id,
        title: "grok max",
        input_text: "hi",
        model: "grok-4.7",
        thinking_level: "max",
      }),
      (err) => err.status === 400 && err.code === "thinking_not_supported" && String(err.message).includes("xhigh")
    );

    const t3Cmd = renderWorkerCommand({
      worker: { ...daemon.workers.find((w) => w.key === "t3"), model_catalog: t3.model_catalog },
      prompt: "hi",
      promptFile: path.join(homeDir, "prompt.txt"),
      model: "grok/grok-4.7",
      thinkingLevel: "xhigh",
    });
    assert.match(t3Cmd, /--provider ['"]grok['"]/);
    assert.match(t3Cmd, /--model ['"]grok-4\.7['"]/);
    assert.match(t3Cmd, /--option ['"]reasoningEffort=xhigh['"]/);

    const t3Resume = renderWorkerCommand({
      worker: { ...daemon.workers.find((w) => w.key === "t3"), model_catalog: t3.model_catalog },
      prompt: "hi",
      promptFile: path.join(homeDir, "prompt.txt"),
      sessionId: "thread-1",
      model: "grok/grok-4.7",
      thinkingLevel: "xhigh",
    });
    assert.doesNotMatch(t3Resume, /--provider/);
    assert.doesNotMatch(t3Resume, /reasoningEffort/);

    const grokCmd = renderWorkerCommand({
      worker: { ...daemon.workers.find((w) => w.key === "grok"), model_catalog: grok.model_catalog },
      prompt: "hi",
      promptFile: path.join(homeDir, "prompt.txt"),
      model: "grok-4.7",
      thinkingLevel: "xhigh",
    });
    assert.match(grokCmd, /-m ['"]grok-4\.7['"]/);
    assert.match(grokCmd, /--reasoning-effort ['"]xhigh['"]/);
    assert.doesNotMatch(grokCmd, /max/);

    await owner.patch(`/api/v1/agents/${grok.id}`, { default_model: "grok-4.7", default_thinking: "xhigh" });
    grokModels = ["grok-4.6"];
    await daemon.refreshCapabilities({ reason: "model-gone", forceSync: true });
    const grokAfter = rt.store.getAgent(grok.id);
    assert.equal(grokAfter.default_model, "");
    assert.equal(grokAfter.default_thinking, "");
    assert.deepEqual(grokAfter.models, ["grok-4.6"]);

    grokModels = [];
    await daemon.refreshCapabilities({ reason: "probe-failed", forceSync: true });
    const grokKept = rt.store.getAgent(grok.id);
    assert.deepEqual(grokKept.models, ["grok-4.6"]);
  } finally {
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(devDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("M4 & S3: 本机 add-worker 校验失败零副作用、默认清理告警日志与空卡↔非空卡切换", async () => {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-m4-hub-"));
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-m4-dev-"));
  const t3Home = fs.mkdtempSync(path.join(os.tmpdir(), "ah-m4-t3-"));
  writeT3GrokCache(t3Home, ["grok-4.7"]);
  fs.writeFileSync(path.join(hubDir, "config.json"), JSON.stringify({ deviceId: "local-m4" }));
  saveWorkersJson(hubDir, []);

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "m4_owner", AH_DEVICE_ID: "", T3CODE_HOME: path.join(t3Home, ".t3") },
    withDeviceDaemon: true,
  });

  const warns = [];
  const origWarn = console.warn;
  console.warn = (...args) => {
    warns.push(args.map(String).join(" "));
  };

  try {
    const owner = new GatewayClient(rt.url, { token: "m4_owner" });

    // 1) M4: 权威能力卡（T3）传入不存在的 default_model 返回 400 model_not_supported 且不写 workers.json / hub.db
    await assert.rejects(
      () => owner.post("/api/v1/devices/local-m4/workers", {
        key: "t3",
        name: "T3 Bad Model",
        platform: "t3",
        command: "t3 thread start --wait --json {model_args} {thinking_args} -",
        default_model: "grok/nonexistent-model-xyz",
      }),
      (err) => err.status === 400 && err.code === "model_not_supported"
    );
    assert.deepEqual(loadWorkersJson(hubDir), [], "M4: 校验失败后 workers.json 必须保持未写入");
    assert.equal(rt.store.getAgent("local-m4--t3"), null, "M4: 校验失败后 hub.db 不得残留 agent");

    // 1b) M4: 建议能力卡（Claude）仍严格拦截非法语法模型参数（如 --flag）且零副作用
    await assert.rejects(
      () => owner.post("/api/v1/devices/local-m4/workers", {
        key: "claude",
        name: "Claude Illegal Model",
        platform: "claude-code",
        command: "claude -p {prompt}",
        default_model: "--bad-flag",
      }),
      (err) => err.status === 400 && err.code === "invalid_model"
    );
    assert.deepEqual(loadWorkersJson(hubDir), [], "M4: 非法模型参数后 workers.json 必须保持未写入");
    assert.equal(rt.store.getAgent("local-m4--claude"), null, "M4: 非法模型参数后 hub.db 不得残留 agent");

    // 2) M4: 本机 add-worker 传入非法 default_thinking（超出模型支持列表）同样返回 400 且零副作用
    await assert.rejects(
      () => owner.post("/api/v1/devices/local-m4/workers", {
        key: "claude",
        name: "Claude Bad Thinking",
        platform: "claude-code",
        command: "claude -p {prompt}",
        default_model: "sonnet",
        default_thinking: "xhigh",
      }),
      (err) => err.status === 400 && err.code === "thinking_not_supported"
    );
    assert.deepEqual(loadWorkersJson(hubDir), []);
    assert.equal(rt.store.getAgent("local-m4--claude"), null);

    // 3) 传入合法 default_model + default_thinking 成功保存并落库
    const okRes = await owner.post("/api/v1/devices/local-m4/workers", {
      key: "claude",
      name: "Claude Valid",
      platform: "claude-code",
      command: "claude -p {prompt}",
      default_model: "sonnet",
      default_thinking: "high",
    });
    assert.equal(okRes.local, true);
    assert.equal(loadWorkersJson(hubDir).length, 1);
    const created = rt.store.getAgent("local-m4--claude");
    assert.equal(created.default_model, "sonnet");
    assert.equal(created.default_thinking, "high");

    // 4) S3: 空卡 <-> 非空卡切换与缩小新卡触发 console.warn 清理日志
    await pairTestDevice(owner, { id: "edge-s3", name: "Edge S3" });
    rt.store.syncDeviceWorkers("edge-s3", [
      {
        key: "grok",
        name: "Grok",
        platform: "grok",
        capability_card_included: true,
        detected_model: "grok-4.7",
        model_catalog: [
          { id: "grok-4.7", thinking_values: [{ id: "high" }, { id: "xhigh" }] },
          { id: "grok-4.6", thinking_values: [{ id: "low" }, { id: "high" }] },
        ],
      },
    ]);
    await owner.patch("/api/v1/agents/edge-s3--grok", {
      default_model: "grok-4.7",
      default_thinking: "xhigh",
    });

    // 空卡同步：保住上一张非空卡与机主默认值，不触发清理日志
    warns.length = 0;
    rt.store.syncDeviceWorkers("edge-s3", [
      { key: "grok", name: "Grok", platform: "grok" },
    ]);
    const afterEmpty = rt.store.getAgent("edge-s3--grok");
    assert.equal(afterEmpty.model_catalog.length, 2);
    assert.equal(afterEmpty.default_model, "grok-4.7");
    assert.equal(afterEmpty.default_thinking, "xhigh");
    assert.equal(warns.length, 0);

    // 缩小新卡：移除 grok-4.7，新卡保留 grok-4.6；触发 default_model 与 default_thinking 清理并打告警日志
    rt.store.syncDeviceWorkers("edge-s3", [
      {
        key: "grok",
        name: "Grok",
        platform: "grok",
        capability_card_included: true,
        detected_model: "grok-4.6",
        model_catalog: [{ id: "grok-4.6", thinking_values: [{ id: "low" }, { id: "high" }] }],
      },
    ]);
    const afterShrink = rt.store.getAgent("edge-s3--grok");
    assert.equal(afterShrink.default_model, "");
    assert.equal(afterShrink.default_thinking, "");
    assert.ok(warns.some((w) => w.includes("edge-s3--grok") && w.includes("default_model") && w.includes("grok-4.7")));
    assert.ok(warns.some((w) => w.includes("edge-s3--grok") && w.includes("default_thinking") && w.includes("xhigh")));
  } finally {
    console.warn = origWarn;
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(devDir, { recursive: true, force: true });
    fs.rmSync(t3Home, { recursive: true, force: true });
  }
});
