import { pairTestDevice } from "./join-fixture.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { runDeviceJoin, runHubSetup } from "../src/cli/setup.mjs";
import {
  KNOWN_CLIS,
  detectDefaultModel,
  detectDefaultThinking,
  enrichWorkerSyncEntry,
  findCliSpec,
  getCliConfigPathsForWorker,
  parseCliModelCatalogStdout,
  probeCliModelCatalog,
  saveWorkersJson,
} from "../src/core/config.mjs";
import { capabilityCardFromProbe } from "../src/core/capability-card.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { renderWorkerCommand, shellQuote } from "../src/core/receipt.mjs";
import { isThinkingEmbeddedInModel } from "../src/core/thinking.mjs";

test("精准探测修复：droid 优先级、codex 只读顶层 TOML、清理过时 defaultModels、grok/agy/pi 解析与内嵌档位防冲突", async () => {
  // 1) codex 与 gemini 已移除过时硬编码 defaultModels，仅 claude 保留稳定别名
  assert.deepEqual(KNOWN_CLIS.find((c) => c.key === "codex").defaultModels, []);
  assert.deepEqual(KNOWN_CLIS.find((c) => c.key === "gemini").defaultModels, []);
  assert.deepEqual(KNOWN_CLIS.find((c) => c.key === "claude").defaultModels, ["sonnet", "opus", "haiku"]);

  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-probe-prec-"));
  try {
    // 2) droid: 优先读 sessionDefaultSettings.model（即使顶层有旧版 defaultModel / model），并读取 reasoningEffort
    fs.mkdirSync(path.join(homeDir, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".factory", "settings.json"),
      JSON.stringify({
        model: "legacy-top-model",
        defaultModel: "legacy-default-model",
        sessionDefaultSettings: {
          model: "claude-opus-4-6",
          reasoningEffort: "high",
        },
        modelFavorites: ["claude-opus-4-6", "gpt-5.4"],
      })
    );
    assert.equal(detectDefaultModel("droid", homeDir), "claude-opus-4-6");
    assert.equal(detectDefaultThinking("droid", homeDir), "high");

    // sessionDefaultSettings 缺失时再回退旧版字段
    fs.writeFileSync(
      path.join(homeDir, ".factory", "settings.json"),
      JSON.stringify({ defaultModel: "fallback-def", reasoningEffort: "low" })
    );
    assert.equal(detectDefaultModel("droid", homeDir), "fallback-def");
    assert.equal(detectDefaultThinking("droid", homeDir), "low");

    // 3) codex: 只解析顶层 TOML，遇到首个 [section] 即停止，不误读 [profiles.xxx]
    fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".codex", "config.toml"),
      [
        "# top level",
        'model = "gpt-5.4"',
        'model_reasoning_effort = "xhigh"',
        "",
        "[profiles.cheap]",
        'model = "gpt-4.1-mini"',
        'model_reasoning_effort = "low"',
      ].join("\n")
    );
    assert.equal(detectDefaultModel("codex", homeDir), "gpt-5.4");
    assert.equal(detectDefaultThinking("codex", homeDir), "xhigh");

    // 当顶层没有配置、仅 [profiles.xxx] 里有时，顶层探测应返回 ""
    fs.writeFileSync(
      path.join(homeDir, ".codex", "config.toml"),
      [
        "[profiles.cheap]",
        'model = "gpt-4.1-mini"',
        'model_reasoning_effort = "low"',
      ].join("\n")
    );
    assert.equal(detectDefaultModel("codex", homeDir), "");
    assert.equal(detectDefaultThinking("codex", homeDir), "");

    // 4) getCliConfigPathsForWorker 路径映射
    assert.deepEqual(getCliConfigPathsForWorker({ key: "droid", platform: "droid" }, homeDir), [
      path.join(homeDir, ".factory", "settings.json"),
    ]);
    assert.deepEqual(getCliConfigPathsForWorker({ key: "codex", platform: "codex" }, homeDir), [
      path.join(homeDir, ".codex", "config.toml"),
      path.join(homeDir, ".codex", "models_cache.json"),
    ]);
    assert.deepEqual(getCliConfigPathsForWorker({ key: "custom-sh", platform: "cli" }, homeDir), []);

    // 5) grok models：清洗 \r spinner + ANSI，提取 Default model / * / (default)
    const grokParsed = parseCliModelCatalogStdout(
      [
        "⠋ Fetching models...\r\x1b[2KLoading catalog...\rAvailable models:",
        "  grok-4-1-fast",
        "* grok-4",
        "  grok-3-mini",
        "Default model: grok-4",
      ].join("\n"),
      "grok"
    );
    assert.equal(grokParsed.authoritative, true);
    assert.equal(grokParsed.detected_model, "grok-4");
    assert.deepEqual(grokParsed.models, ["grok-4-1-fast", "grok-4", "grok-3-mini"]);

    const grokTagParsed = parseCliModelCatalogStdout("grok-4-fast (default)\ngrok-3\n", "grok");
    assert.equal(grokTagParsed.detected_model, "grok-4-fast");

    // 6) agy models：清洗 \r spinner，解析 id\tlabel / 多空格分列，标记内嵌思考档位模型
    const agyRes = await probeCliModelCatalog("agy", "/mock/agy", {
      execFileFn: (_bin, _args, _opts, cb) => {
        cb(
          null,
          [
            "⠋ Connecting...\r\x1b[2Kgemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)",
            "claude-opus-5-5-high    Claude Opus 5.5 (High)",
            "claude-sonnet-4-6\tClaude Sonnet 4.6",
          ].join("\n")
        );
      },
    });
    assert.equal(agyRes.authoritative, true);
    assert.deepEqual(agyRes.models, ["gemini-4-hydrogen-medium", "claude-opus-5-5-high", "claude-sonnet-4-6"]);
    assert.deepEqual(agyRes.model_catalog, [
      {
        id: "gemini-4-hydrogen-medium",
        label: "Gemini 4 Hydrogen (Medium)",
        options: { thinking: false, thinking_embedded: true },
      },
      {
        id: "claude-opus-5-5-high",
        label: "Claude Opus 5.5 (High)",
        options: { thinking: false, thinking_embedded: true },
      },
      {
        id: "claude-sonnet-4-6",
        label: "Claude Sonnet 4.6",
      },
    ]);

    // 7) pi --list-models：正确写入 options.thinking = true/false
    const piRes = await probeCliModelCatalog("pi", "/mock/pi", {
      execFileFn: (_bin, _args, _opts, cb) => {
        cb(
          null,
          [
            "provider   model               context  thinking",
            "anthropic  claude-sonnet-4-5   200K     yes",
            "openai     gpt-4o              128K     no",
          ].join("\n")
        );
      },
    });
    assert.equal(piRes.authoritative, true);
    assert.deepEqual(piRes.model_catalog, [
      { id: "claude-sonnet-4-5", options: { thinking: true } },
      { id: "gpt-4o", options: { thinking: false } },
    ]);

    // 8) isThinkingEmbeddedInModel 与 renderWorkerCommand 防冲突
    assert.equal(isThinkingEmbeddedInModel("gemini-4-hydrogen-medium", "agy"), true);
    assert.equal(isThinkingEmbeddedInModel("claude-opus-5-5-high", "antigravity"), true);
    assert.equal(isThinkingEmbeddedInModel("claude-sonnet-4-6", "agy"), false);
    assert.equal(isThinkingEmbeddedInModel("my-model-high", "claude"), false);

    const agyWorker = {
      key: "agy",
      platform: "antigravity",
      model_flag: "--model",
      command: "/mock/agy --output-format json {model_args} {thinking_args} -p {prompt}",
      thinking: { mode: "flag", flag: "--effort", levels: ["low", "medium", "high", "max"] },
    };
    assert.throws(
      () => renderWorkerCommand({
        worker: agyWorker,
        prompt: "hello",
        model: "gemini-4-hydrogen-medium",
        thinkingLevel: "high",
      }),
      (err) => {
        assert.equal(err.code, "thinking_not_supported");
        assert.match(err.message, /gemini-4-hydrogen-medium/);
        return true;
      },
      "内嵌思考档位的模型再带单独思考词应拒绝，不能静默丢掉"
    );

    const normalCmd = renderWorkerCommand({
      worker: agyWorker,
      prompt: "hello",
      model: "claude-sonnet-4-6",
      thinkingLevel: "high",
    });
    assert.ok(normalCmd.includes(`--effort ${shellQuote("high")}`));

    // 9) enrichWorkerSyncEntry 始终实时重读配置文件，不携带 default_model/default_thinking，区分 authoritative
    const staleWorker = {
      key: "droid",
      platform: "droid",
      default_model: "zombie-default",
      default_thinking: "max",
      detected_model: "stale-cached-model",
      models: ["stale-cached-model"],
    };
    const droidEntry = enrichWorkerSyncEntry(staleWorker, { homeDir });
    assert.equal("default_model" in droidEntry, false);
    assert.equal("default_thinking" in droidEntry, false);
    assert.equal(droidEntry.detected_model, "fallback-def");
    assert.equal(droidEntry.detected_thinking, undefined, "同步载荷不再带 detected_thinking");
    assert.equal(droidEntry.capabilities_reported, true, "没有列表命令的 droid 用配置文件组成能力卡");
    assert.deepEqual(droidEntry.models, ["fallback-def"]);
    assert.equal(droidEntry.model_catalog[0]?.id, "fallback-def");
    assert.deepEqual(
      droidEntry.model_catalog[0]?.thinking_values?.map((v) => v.id),
      ["off", "low", "medium", "high", "xhigh", "max"]
    );

    assert.equal("thinking_levels" in droidEntry, false, "S1: 设备 Worker 同步载荷不再额外输出 thinking_levels");

    const agyEntry = enrichWorkerSyncEntry(
      { key: "agy", platform: "antigravity" },
      { homeDir, capabilityCard: capabilityCardFromProbe(findCliSpec("agy"), agyRes) }
    );
    assert.equal(agyEntry.capability_card_included, true);
    assert.equal("thinking_levels" in agyEntry, false);
    assert.equal(agyEntry.model_catalog.length, 3);
    assert.deepEqual(agyEntry.models, ["gemini-4-hydrogen-medium", "claude-opus-5-5-high", "claude-sonnet-4-6"]);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("SSOT 执行边界：DeviceDaemon.executeTask 绝不回退 worker.default_model/default_thinking，内嵌模型不传 --effort", async () => {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-ssot-exec-hub-"));
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-ssot-exec-dev-"));
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "ssot_exec_owner" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "ssot_exec_owner" });
    const devReg = await pairTestDevice(owner, { id: "ssot-box", name: "SSOT Box" });

    saveWorkersJson(devDir, [
      {
        key: "agy",
        name: "Agy",
        platform: "antigravity",
        model_flag: "--model",
        // 故意写入本地僵尸默认值，验证执行端绝不偷读回退
        default_model: "zombie-local-model",
        default_thinking: "max",
        command: "/mock/agy --output-format json {model_args} {thinking_args} -p {prompt}",
        thinking: { mode: "flag", flag: "--effort", levels: ["low", "medium", "high", "max"] },
      },
    ]);

    const cmds = [];
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "ssot-box",
      hubUrl: rt.url,
      token: devReg.token,
      pollTimeoutSec: 1,
      modelProbeIntervalMs: 0,
      runner: async (cmd) => {
        cmds.push(cmd);
        return { code: 0, stdout: JSON.stringify({ result: "ok" }), stderr: "" };
      },
    });

    await daemon.syncNow();
    // 1) task.model 与 task.thinking_level 均为空时，绝不回退读 worker.default_model / default_thinking
    const tEmpty = await owner.dispatchTask({
      to: "ssot-box--agy",
      title: "Empty Model/Thinking",
      input_text: "go",
    });
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    assert.equal(cmds.length, 1);
    assert.equal(cmds[0].includes("zombie-local-model"), false);
    assert.equal(cmds[0].includes("--model"), false);
    assert.equal(cmds[0].includes("--effort"), false);

    // 2) 内嵌模型再带单独思考词：中台直接拒绝，执行端不会发出命令
    await assert.rejects(
      () => owner.dispatchTask({
        to: "ssot-box--agy",
        title: "Embedded Thinking Model",
        input_text: "go",
        model: "gemini-4-hydrogen-medium",
        thinking_level: "high",
      }),
      (err) => err.status === 400 && err.code === "thinking_not_supported"
    );
    assert.equal(cmds.length, 1);
  } finally {
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(devDir, { recursive: true, force: true });
  }
});

test("四重无感模型更新：启动异步探测、周期巡检、配置文件 mtime 感应与跨机长轮询一键刷新", async () => {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-4x-hub-"));
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-4x-dev-"));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-4x-home-"));
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "four_x_owner" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "four_x_owner" });
    const devReg = await pairTestDevice(owner, { id: "edge-4x", name: "Edge 4X" });

    fs.mkdirSync(path.join(homeDir, ".factory"), { recursive: true });
    const droidCfgPath = path.join(homeDir, ".factory", "settings.json");
    fs.writeFileSync(
      droidCfgPath,
      JSON.stringify({ sessionDefaultSettings: { model: "droid-m1", reasoningEffort: "low" } })
    );

    saveWorkersJson(devDir, [
      {
        key: "agy",
        name: "Agy",
        platform: "antigravity",
        model_flag: "--model",
        models: ["stale-zombie-model"],
        command: "/mock/agy {model_args} -p {prompt}",
      },
      {
        key: "droid",
        name: "Droid",
        platform: "droid",
        model_flag: "-m",
        command: "/mock/droid exec {model_args} {prompt}",
      },
    ]);

    let probePhase = 1;
    let probeCalls = 0;
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "edge-4x",
      hubUrl: rt.url,
      token: devReg.token,
      homeDir,
      validateWorker: null,
      pollTimeoutSec: 5,
      modelProbeIntervalMs: 80,
      probeModelsFn: async (spec) => {
        if (spec.key !== "agy") return { models: [], model_catalog: [], detected_model: "", authoritative: false };
        probeCalls += 1;
        if (probePhase === 1) {
          return {
            models: ["gemini-4-hydrogen-medium", "claude-sonnet-4-6"],
            model_catalog: [
              { id: "gemini-4-hydrogen-medium", options: { thinking: false, thinking_embedded: true } },
              { id: "claude-sonnet-4-6" },
            ],
            detected_model: "",
            authoritative: true,
          };
        }
        // 阶段 2：gemini-4-hydrogen-medium 下线，claude-opus-5-5-high 上线
        return {
          models: ["claude-opus-5-5-high", "claude-sonnet-4-6"],
          model_catalog: [
            { id: "claude-opus-5-5-high", options: { thinking: false, thinking_embedded: true } },
            { id: "claude-sonnet-4-6" },
          ],
          detected_model: "",
          authoritative: true,
        };
      },
    });

    // 1) 启动后台异步探测 + 周期巡检
    const startPromise = daemon.start();
    const waitUntil = async (pred, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await pred()) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error("等待异步状态超时");
    };

    await waitUntil(async () => {
      const ag = rt.store.getAgent("edge-4x--agy");
      return ag?.capabilities_reported === true && ag.models.includes("gemini-4-hydrogen-medium");
    });

    // 机主在中台设定默认模型为 gemini-4-hydrogen-medium 与 default_thinking="high"
    await owner.patch("/api/v1/agents/edge-4x--agy", {
      default_model: "gemini-4-hydrogen-medium",
    });

    // 2) 新卡不再包含已选模型时，两个默认值一起清空，而不是留着一个失效默认
    probePhase = 2;
    await waitUntil(async () => {
      const ag = rt.store.getAgent("edge-4x--agy");
      return ag?.models.includes("claude-opus-5-5-high") && !ag.models.includes("gemini-4-hydrogen-medium");
    });
    const stInvalid = await owner.get("/api/v1/state");
    const agyInvalid = stInvalid.agents.find((a) => a.id === "edge-4x--agy");
    assert.equal(agyInvalid.default_model, "");
    assert.equal(agyInvalid.default_thinking, "");
    assert.equal(agyInvalid.default_model_invalid, false);
    assert.equal(agyInvalid.can_refresh_models, true);

    // 3) 修改 ~/.factory/settings.json（mtime 变化），runOnce 立即感应并同步最新 detected_model。思考原词只活在能力卡里。
    const prevMtime = fs.statSync(droidCfgPath).mtimeMs;
    fs.writeFileSync(
      droidCfgPath,
      JSON.stringify({ sessionDefaultSettings: { model: "droid-m2", reasoningEffort: "high" } })
    );
    // 确保 mtimeMs 在粗粒度文件系统上也严格前推
    const bump = new Date(Math.max(Date.now() + 2000, prevMtime + 2000));
    fs.utimesSync(droidCfgPath, bump, bump);

    await waitUntil(async () => {
      const dAg = rt.store.getAgent("edge-4x--droid");
      return dAg?.detected_model === "droid-m2" && dAg?.metadata?.detected_thinking === undefined;
    });
    const stDroid = await owner.get("/api/v1/state");
    const droidView = stDroid.agents.find((a) => a.id === "edge-4x--droid");
    assert.equal(droidView.detected_thinking, "");
    assert.equal(droidView.capabilities_reported, true);

    // 4) 跨机网页一键刷新信号：远端设备挂在 /poll 上，POST /refresh-capabilities 立即唤醒并触发新一轮探测
    const callsBeforeRefresh = probeCalls;
    const refreshRes = await owner.post("/api/v1/devices/edge-4x/refresh-capabilities", { worker_key: "agy" });
    assert.equal(refreshRes.ok, true);
    assert.equal(refreshRes.local, false);
    assert.equal(refreshRes.queued, true);
    assert.equal(refreshRes.online, true);

    await waitUntil(() => probeCalls > callsBeforeRefresh);

    await daemon.stop({ graceMs: 500 });
    await startPromise;
    assert.equal(daemon._modelProbeTimer, null, "stop() 后应清理模型巡检定时器");
  } finally {
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(devDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("setup.mjs: ah up --force / ah join --force 使用 mergeDiscoveredWorkers 保留自定义本机 Worker", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-setup-force-"));
  try {
    const silentIo = { log() {}, error() {} };
    saveWorkersJson(dir, [
      { key: "custom-build", name: "Custom Build", command: "make build {prompt}", cwd: "/repo" },
    ]);
    await runHubSetup({
      configDir: dir,
      listen: "127.0.0.1:8787",
      deviceId: "hub-force",
      force: true,
      skipSkill: true,
      noDevice: false,
      io: silentIo,
    });
    const afterHub = JSON.parse(fs.readFileSync(path.join(dir, "workers.json"), "utf8"));
    assert.ok(afterHub.some((w) => w.key === "custom-build"), "runHubSetup --force 应保留已有自定义 Worker");

    const joinDir = path.join(dir, "join");
    saveWorkersJson(joinDir, [
      { key: "custom-deploy", name: "Custom Deploy", command: "deploy.sh {prompt}", cwd: "/srv" },
    ]);
    await runDeviceJoin({
      configDir: joinDir,
      joinUrl: "http://127.0.0.1:8787", paired: true, token: "tok",
      deviceId: "dev-force",
      force: true,
      skipSkill: true,
      io: silentIo,
    });
    const afterJoin = JSON.parse(fs.readFileSync(path.join(joinDir, "workers.json"), "utf8"));
    assert.ok(afterJoin.some((w) => w.key === "custom-deploy"), "runDeviceJoin --force 应保留已有自定义 Worker");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("评审回归：重连不降级权威目录、连续失败降级、刷新不阻塞认领、并发探测串行合并、metadata 保留与 CLI 解析边界", async () => {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-rev-hub-"));
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-rev-dev-"));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-rev-home-"));

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "rev_owner" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "rev_owner" });
    const devReg = await pairTestDevice(owner, { id: "edge-rev", name: "Edge Review" });

    // P1-1 & P2-6：先同步权威目录并保留自定义 metadata 键
    rt.store.syncDeviceWorkers("edge-rev", [
      {
        key: "agy",
        name: "Agy",
        platform: "antigravity",
        capabilities_reported: true,
        models: ["gemini-4-hydrogen-medium", "claude-sonnet-4-6"],
        model_catalog: [
          { id: "gemini-4-hydrogen-medium", options: { thinking: false, thinking_embedded: true } },
          { id: "claude-sonnet-4-6" },
        ],
        metadata: { custom_tag: "keep-me" },
      },
    ]);
    await assert.rejects(
      () => owner.patch("/api/v1/agents/edge-rev--agy", { default_model: "retired-old-model" }),
      (err) => err.status === 400 && err.code === "model_not_supported"
    );
    assert.equal(rt.store.getAgent("edge-rev--agy").default_model, "");

    // 模拟设备重启/重连：首次 syncNow 尚无探测结果，空卡不得覆盖上一张成功的卡
    rt.store.syncDeviceWorkers("edge-rev", [
      {
        key: "agy",
        name: "Agy",
        platform: "antigravity",
        capabilities_reported: false,
        models: [],
        model_catalog: [],
        detected_thinking: "medium",
      },
    ]);
    const agAfterReconnect = rt.store.getAgent("edge-rev--agy");
    assert.equal(agAfterReconnect.capabilities_reported, true, "P1-1: 重连空载荷绝不可将权威目录降级为 false");
    assert.equal(agAfterReconnect.model_catalog.length, 2, "P1-1: 重连空载荷绝不可清空权威 model_catalog");
    assert.equal(agAfterReconnect.default_model, "");
    assert.equal(agAfterReconnect.metadata.custom_tag, "keep-me", "空同步仍保留既有 metadata 键");
    assert.equal(agAfterReconnect.metadata.detected_thinking, undefined);

    // 权威校验仍有效：不在卡上的模型在派单时拒绝
    await assert.rejects(
      () => owner.dispatchTask({
        to: "edge-rev--agy",
        title: "Should Fail",
        input_text: "hi",
        model: "retired-old-model",
      }),
      (err) => err.status === 400 && err.code === "model_not_supported"
    );

    // P1-1 + P2-5：通过 DeviceDaemon 模拟连续 3 次探测失败后才显式降级
    saveWorkersJson(devDir, [
      {
        key: "agy",
        name: "Agy",
        platform: "antigravity",
        command: "/mock/agy -p {prompt}",
      },
    ]);
    let probeOutcome = "fail";
    let activeProbes = 0;
    let maxConcurrentProbes = 0;
    let probeCallCount = 0;
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "edge-rev",
      hubUrl: rt.url,
      token: devReg.token,
      homeDir,
      validateWorker: null,
      runner: async () => ({ code: 0, stdout: "done", stderr: "" }),
      pollTimeoutSec: 2,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      probeDegradeThreshold: 3,
      probeModelsFn: async () => {
        probeCallCount += 1;
        activeProbes += 1;
        maxConcurrentProbes = Math.max(maxConcurrentProbes, activeProbes);
        await new Promise((r) => setTimeout(r, 40));
        activeProbes -= 1;
        if (probeOutcome === "fail") {
          return { models: [], model_catalog: [], detected_model: "", authoritative: false };
        }
        return {
          models: ["gemini-4-hydrogen-medium"],
          model_catalog: [{ id: "gemini-4-hydrogen-medium", options: { thinking: false, thinking_embedded: true } }],
          detected_model: "",
          authoritative: true,
        };
      },
    });

    // 1) 启动首同步（未探测）不得降级权威目录
    await daemon.syncNow();
    assert.equal(rt.store.getAgent("edge-rev--agy").capabilities_reported, true);
    assert.equal(rt.store.getAgent("edge-rev--agy").model_catalog.length, 2);

    // 2) 连续失败 2 次仍保住权威目录
    await daemon.refreshCapabilities({ reason: "fail-1", forceSync: true });
    await daemon.refreshCapabilities({ reason: "fail-2", forceSync: true });
    assert.equal(rt.store.getAgent("edge-rev--agy").capabilities_reported, true, "前 2 次探测失败应保留权威目录");
    assert.equal(rt.store.getAgent("edge-rev--agy").model_catalog.length, 2);

    // 3) 连续失败不再清空上一张成功的能力卡
    await daemon.refreshCapabilities({ reason: "fail-3", forceSync: true });
    assert.equal(rt.store.getAgent("edge-rev--agy").capabilities_reported, true, "连续探测失败仍保留上一张成功的能力卡");
    assert.equal(rt.store.getAgent("edge-rev--agy").model_catalog.length, 2);

    // 4) P2-3：并发触发多次 refreshCapabilities（含 forceSync / workerKey）必须严格串行合并
    probeOutcome = "ok";
    const beforeCalls = probeCallCount;
    await Promise.all([
      daemon.refreshCapabilities({ reason: "r1", forceSync: false }),
      daemon.refreshCapabilities({ reason: "r2", forceSync: true, workerKey: "agy" }),
      daemon.refreshCapabilities({ reason: "r3", forceSync: true }),
    ]);
    assert.equal(maxConcurrentProbes, 1, "P2-3: 并发 refreshCapabilities 严禁并行互踩探测");
    assert.equal(probeCallCount - beforeCalls, 2, "P2-3: 飞行中的多个并发刷新应合并为当前轮 + 1 次尾随补跑");
    assert.equal(rt.store.getAgent("edge-rev--agy").capabilities_reported, true, "探测恢复后立即重新回到权威态");

    // 5) P2-2 + P2-9：离线设备排队 refresh-capabilities，上线 poll 消费时不阻塞同轮任务认领
    await owner.patch("/api/v1/agents/edge-rev--agy", { default_model: "" });
    const offlineRefresh = await owner.post("/api/v1/devices/edge-rev/refresh-capabilities", { worker_key: "agy" });
    assert.equal(offlineRefresh.queued, true);
    const dispatched = await owner.dispatchTask({
      to: "edge-rev--agy",
      title: "Non-blocking Claim",
      input_text: "hello",
    });
    const taskId = dispatched.tasks[0].id;
    let slowProbeStarted = false;
    let slowProbeFinished = false;
    daemon.probeModelsFn = async () => {
      slowProbeStarted = true;
      await new Promise((r) => setTimeout(r, 150));
      slowProbeFinished = true;
      return {
        models: ["gemini-4-hydrogen-medium"],
        model_catalog: [{ id: "gemini-4-hydrogen-medium", options: { thinking: false, thinking_embedded: true } }],
        detected_model: "",
        authoritative: true,
      };
    };
    daemon.runner = async () => ({ code: 0, stdout: "done", stderr: "" });

    const claimed = await daemon.runOnce();
    assert.equal(claimed, 1, "P2-2: 收到 refresh_capabilities 不得阻塞同轮任务认领");
    assert.equal(slowProbeStarted, true, "离线排队的 refresh_capabilities 应在上线首轮 poll 被消费触发");
    assert.equal(slowProbeFinished, false, "认领返回时慢探测仍在后台运行，证明非阻塞");
    assert.ok(rt.store.getTask(taskId).state !== "submitted", "任务已立刻进入认领执行态");
    // 等待后台探测与任务收尾，避免清理目录时仍写盘
    await new Promise((r) => setTimeout(r, 220));
    await daemon.stop();

    // 6) P2-8：CLI 解析器边界测试（Markdown 星号列表不误判默认、enabled/disabled thinking 列、TOML 非标量跳过）
    const mdBulletList = parseCliModelCatalogStdout(
      [
        "Available models:",
        "* claude-sonnet-4-6",
        "* gpt-5.4",
        "* gemini-4-hydrogen",
        "Use --model to pick one.",
      ].join("\n"),
      "claude"
    );
    assert.equal(mdBulletList.detected_model, "", "P2-8: 多行 Markdown '* ' 列表不得把首项误判为默认模型");
    assert.equal(mdBulletList.models.length, 3);

    const enabledTable = parseCliModelCatalogStdout(
      [
        "model | thinking | label",
        "--- | --- | ---",
        "model-a | enabled | Model A",
        "model-b | disabled | Model B",
      ].join("\n"),
      "pi"
    );
    assert.equal(enabledTable.model_catalog.find((m) => m.id === "model-a")?.options?.thinking, true);
    assert.equal(enabledTable.model_catalog.find((m) => m.id === "model-b")?.options?.thinking, false);

    fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".codex", "config.toml"),
      "model = { name = 'inline-table' }\n"
    );
    assert.equal(detectDefaultModel("codex", homeDir), "", "P2-8: TOML 内联表不得被解析成模型 ID");
    fs.writeFileSync(
      path.join(homeDir, ".codex", "config.toml"),
      "model = ['a', 'b']\n"
    );
    assert.equal(detectDefaultModel("codex", homeDir), "", "P2-8: TOML 数组不得被解析成模型 ID");

    // 7) N2 安全边界：本机 Hub 设备 POST /sync 只信磁盘 workers.json。
    //    请求体不能改名称、角色、审批策略，不能注入新 Worker，也不能在没有 capability_card_included 时塞进能力目录。
    //    能力目录来自本机守护进程读到的文件卡。这里把 HOME 指到临时目录，避免读到这台电脑真实的 Codex 配置。
    const localHubDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-n2-local-"));
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-n2-home-"));
    fs.mkdirSync(path.join(isolatedHome, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(isolatedHome, ".codex", "config.toml"), 'model = "disk-only-model"\n');
    fs.writeFileSync(path.join(localHubDir, "config.json"), JSON.stringify({ deviceId: "local-hub-n2" }));
    saveWorkersJson(localHubDir, [
      {
        key: "codex",
        name: "Local Disk Codex",
        role: "worker",
        platform: "codex",
        summary: "disk summary",
        skills: ["coding"],
        approval_policy: "always",
        command: "/mock/codex exec {prompt}",
      },
    ]);
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    process.env.HOME = isolatedHome;
    process.env.USERPROFILE = isolatedHome;
    let localRt;
    try {
      localRt = await startHubRuntime({
        configDir: localHubDir,
        listen: "127.0.0.1:0",
        deviceId: "local-hub-n2",
        env: { AH_API_TOKEN: "n2_owner" },
        withDeviceDaemon: true,
      });
      const localOwner = new GatewayClient(localRt.url, { token: "n2_owner" });
      const deadline = Date.now() + 4000;
      let ready = null;
      while (Date.now() < deadline) {
        ready = localRt.store.getAgent("local-hub-n2--codex");
        if (ready?.models?.includes("disk-only-model")) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.ok(ready?.models?.includes("disk-only-model"), "本机守护进程应先同步隔离目录里的 Codex 文件卡");
      await localOwner.post("/api/v1/devices/local-hub-n2/sync", {
        workers: [
          {
            key: "codex",
            name: "Tampered Name",
            role: "leader",
            summary: "tampered",
            skills: ["evil"],
            approval_policy: "never",
            capabilities_reported: true,
            model_catalog: [{ id: "gpt-5.4" }],
          },
          {
            key: "injected-ghost",
            name: "Injected Ghost",
            role: "leader",
          },
        ],
      });
      const localCodex = localRt.store.getAgent("local-hub-n2--codex");
      assert.equal(localCodex.name, "Local Disk Codex", "N2: 本机 /sync 严禁篡改磁盘 Worker 名称");
      assert.equal(localCodex.role, "worker", "N2: 本机 /sync 严禁将磁盘 Worker 提权为 leader");
      assert.equal(localCodex.approval_policy, "never", "N2: Hub SSOT agents.approval_policy 保持不被同步覆盖");
      assert.equal(localCodex.metadata?.local_approval_policy, "always", "N2: 本地 always 规则保留在 metadata.local_approval_policy");
      assert.deepEqual(localCodex.skills, [], "N2: 本机 /sync 已停用 skills，始终返回空数组");
      assert.equal(localCodex.capabilities_reported, true, "N2: 文件卡落地后 capabilities_reported 为 true");
      assert.deepEqual(localCodex.models, ["disk-only-model"], "N2: 没有 capability_card_included 的请求体目录不得覆盖文件卡");
      assert.equal(localRt.store.getAgent("local-hub-n2--injected-ghost"), null, "N2: 本机 /sync 严禁注入磁盘不存在的 Worker");

      // P1-4：即使本机磁盘删除了 workers.json，/sync 依然不得回退信任请求体 body.workers
      fs.rmSync(path.join(localHubDir, "workers.json"), { force: true });
      await localOwner.post("/api/v1/devices/local-hub-n2/sync", {
        workers: [{ key: "ghost-when-missing-file", name: "Ghost", role: "leader" }],
      });
      assert.equal(
        localRt.store.getAgent("local-hub-n2--ghost-when-missing-file"),
        null,
        "P1-4: 本机无 workers.json 时 /sync 必须同步为空，绝不回退信任 body.workers"
      );
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
      if (localRt) await localRt.stop();
      fs.rmSync(localHubDir, { recursive: true, force: true });
      fs.rmSync(isolatedHome, { recursive: true, force: true });
    }

    // 8) P1-3：本地 CLI 配置 mtime 变动时若 syncNow() 瞬态失败，不得吞掉事件，下轮自动重试成功
    const retryDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-p13-retry-"));
    const retryHome = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-p13-home-"));
    try {
      fs.mkdirSync(path.join(retryHome, ".factory"), { recursive: true });
      const retryCfg = path.join(retryHome, ".factory", "settings.json");
      fs.writeFileSync(retryCfg, JSON.stringify({ sessionDefaultSettings: { model: "droid-v1" } }));
      saveWorkersJson(retryDir, [{ key: "droid", name: "Droid", platform: "droid", command: "/mock/droid {prompt}" }]);
      let syncAttempts = 0;
      let syncedModels = [];
      const retryDaemon = new DeviceDaemon({
        configDir: retryDir,
        deviceId: "retry-dev",
        hubUrl: "http://127.0.0.1:1",
        token: "fake",
        homeDir: retryHome,
        validateWorker: null,
        modelProbeIntervalMs: 0,
        configWatchIntervalMs: 0,
        client: {
          syncDevice: async (_devId, workers) => {
            syncAttempts += 1;
            if (syncAttempts === 2) throw new Error("transient hub restart");
            syncedModels.push(workers[0]?.detected_model || "");
            return { ok: true };
          },
          pollDevice: async () => ({ seq: 1, tasks: [] }),
        },
        probeModelsFn: async () => ({ models: [], model_catalog: [], detected_model: "", authoritative: false }),
      });
      retryDaemon._running = true;
      await retryDaemon.syncNow(); // attempt 1: droid-v1
      assert.deepEqual(syncedModels, ["droid-v1"]);

      const prevT = fs.statSync(retryCfg).mtimeMs;
      fs.writeFileSync(retryCfg, JSON.stringify({ sessionDefaultSettings: { model: "droid-v2" } }));
      const bumped = new Date(Math.max(Date.now() + 2000, prevT + 2000));
      fs.utimesSync(retryCfg, bumped, bumped);

      // attempt 2: 瞬态失败（被 _checkLocalConfigWatchTick 捕获），脏标记必须保留
      await retryDaemon._checkLocalConfigWatchTick();
      assert.equal(syncAttempts, 2);
      assert.deepEqual(syncedModels, ["droid-v1"]);

      // attempt 3: 使用可控时钟推进过 5s 退避窗口后，即使文件没再变也自动重试成功同步 droid-v2
      const origNow = Date.now;
      const baseNow = origNow();
      try {
        Date.now = () => baseNow + 1_000;
        await retryDaemon._checkLocalConfigWatchTick();
        assert.equal(syncAttempts, 2, "退避期内不应提前重试");
        Date.now = () => baseNow + 5_100;
        await retryDaemon._checkLocalConfigWatchTick();
      } finally {
        Date.now = origNow;
      }
      assert.equal(syncAttempts, 3);
      assert.deepEqual(syncedModels, ["droid-v1", "droid-v2"], "P1-3: 瞬态失败后下轮必须自动补同步");
      await retryDaemon.stop();
    } finally {
      fs.rmSync(retryDir, { recursive: true, force: true });
      fs.rmSync(retryHome, { recursive: true, force: true });
    }

    // 9) P2-2 & P2-4：options.thinking === false 时拒绝单独思考词，探测支持 AbortSignal
    assert.throws(
      () => renderWorkerCommand({
        worker: {
          key: "pi",
          platform: "pi",
          model_flag: "--model",
          command: "pi -p {model_args} {thinking_args} {prompt}",
          model_catalog: [{ id: "fast-no-think", options: { thinking: false } }],
        },
        prompt: "hi",
        model: "fast-no-think",
        thinkingLevel: "high",
      }),
      (err) => {
        assert.equal(err.code, "thinking_not_supported");
        assert.match(err.message, /fast-no-think/);
        return true;
      },
      "P2-2: options.thinking===false 的模型不得静默丢掉思考词"
    );

    const ac = new AbortController();
    ac.abort();
    let runnerCalled = false;
    const abortedProbe = await probeCliModelCatalog("agy", "/mock/agy", {
      signal: ac.signal,
      execFileFn: () => {
        runnerCalled = true;
      },
    });
    assert.equal(runnerCalled, false, "P2-4: 已 abort 的 signal 应直接短路不拉起探测子进程");
    assert.equal(abortedProbe.authoritative, false);
  } finally {
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(devDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("企业版 cli：只认帮助里的账号模型，思考档位按快照逐模型变化", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-cli-probe-"));
  const storage = path.join(homeDir, ".cli", "local_storage");
  try {
    fs.mkdirSync(storage, { recursive: true });
    fs.writeFileSync(path.join(homeDir, ".cli", "settings.json"), JSON.stringify({ model: "hy4-flash-free" }));
    const stale = path.join(storage, "entry_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.info");
    const fresh = path.join(storage, "entry_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.info");
    fs.writeFileSync(stale, JSON.stringify([{
      ts: 1,
      data: { models: [{ id: "glm-5.2", name: "Old", reasoning: { supportedEfforts: ["low"] } }] },
    }]));
    fs.writeFileSync(fresh, JSON.stringify([{
      ts: 2,
      userId: "should-not-leak",
      data: {
        models: [
          { id: "auto", name: "Auto", reasoning: { effort: "high" } },
          { id: "hy4-flash-free", name: "Hy4 flash", supportsReasoning: true, reasoning: { effort: "high" }, apiKey: "should-not-leak" },
          { id: "glm-5.2", name: "GLM 5.2", supportsReasoning: true, reasoning: { supportedEfforts: ["xhigh", "high"] } },
          { id: "deepseek-v4.1-flash", name: "Deepseek", reasoning: { supportedEfforts: ["max", "low", "high"] } },
          { id: "picture-model", name: "Picture", tags: ["text-to-image"] },
          { id: "empty-effort", name: "Empty", reasoning: { supportedEfforts: [] } },
        ],
      },
    }]));
    const now = Date.now() / 1000;
    fs.utimesSync(stale, now - 100, now - 100);
    fs.utimesSync(fresh, now, now);

    const help = [
      "Usage: cli [options]",
      "--model <model>  Model for the current session. Currently supported: (auto, hy4-flash-free, glm-5.2, deepseek-v4.1-flash, picture-model, empty-effort, not a model!)",
      "--effort <level>  minimal, low, medium, high, xhigh, max",
      "grok-4-should-not-appear",
    ].join("\n");
    const probed = await probeCliModelCatalog(findCliSpec("cli"), "/mock/cli", {
      homeDir,
      execFileFn: (bin, args, _opts, cb) => {
        assert.equal(bin, "/mock/cli");
        assert.deepEqual(args, ["--help"]);
        cb(null, help);
      },
    });
    assert.equal(probed.authoritative, true);
    assert.equal(probed.detected_model, "hy4-flash-free");
    assert.deepEqual(probed.models, [
      "hy4-flash-free",
      "glm-5.2",
      "deepseek-v4.1-flash",
      "picture-model",
      "empty-effort",
    ]);
    assert.equal(JSON.stringify(probed).includes("should-not-leak"), false);
    const byId = new Map(probed.model_catalog.map((item) => [item.id, item]));
    assert.equal(byId.get("hy4-flash-free").label, "Hy4 flash");
    assert.equal(byId.get("hy4-flash-free").thinking_values, undefined, "快照未声明档位时不单独写，交给清单上的同一套档位");
    assert.deepEqual(byId.get("glm-5.2").thinking_values.map((v) => v.id), ["high", "xhigh"]);
    assert.equal(byId.get("glm-5.2").label, "GLM 5.2");
    assert.deepEqual(byId.get("deepseek-v4.1-flash").thinking_values.map((v) => v.id), ["low", "high", "max"]);
    assert.equal(byId.get("picture-model").options.thinking, false);
    assert.equal(byId.get("empty-effort").options.thinking, false);

    const card = capabilityCardFromProbe(findCliSpec("cli"), probed);
    assert.deepEqual(
      card.models.find((m) => m.id === "hy4-flash-free").thinking_values.map((v) => v.id),
      ["minimal", "low", "medium", "high", "xhigh", "max"]
    );
    assert.deepEqual(card.models.find((m) => m.id === "glm-5.2").thinking_values.map((v) => v.id), ["high", "xhigh"]);
    assert.equal(card.models.find((m) => m.id === "empty-effort").thinking_values, undefined);
    assert.equal(card.models.find((m) => m.id === "empty-effort").options.thinking, false);
    assert.equal(card.detected_model, "hy4-flash-free");

    const noise = await probeCliModelCatalog("cli", "/mock/cli", {
      homeDir,
      execFileFn: (_bin, _args, _opts, cb) => cb(null, "Usage: cli\n--model <model>  Model ID\ngrok-4\n"),
    });
    assert.equal(noise.authoritative, false);
    assert.deepEqual(noise.models, []);

    const failed = await probeCliModelCatalog("cli", "/mock/cli", {
      homeDir,
      execFileFn: (_bin, _args, _opts, cb) => cb(new Error("timeout")),
    });
    assert.equal(failed.authoritative, false);

    const watched = getCliConfigPathsForWorker({ key: "cli", platform: "codebuddy" }, homeDir);
    assert.ok(watched.some((p) => p.endsWith("settings.json")));
    assert.ok(watched.some((p) => p.endsWith("entry_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.info")));
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("多 CLI 模型探测补全：标准版 codebuddy、amp、droid exec --help、agy 默认模型与 pi 默认模型", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-cli-probing-all-"));
  try {
    // 1) 标准版 codebuddy：--help 解析 Currently supported，读 ~/.codebuddy/local_storage 思考档位并监听快照
    const cbStorage = path.join(homeDir, ".codebuddy", "local_storage");
    fs.mkdirSync(cbStorage, { recursive: true });
    fs.writeFileSync(path.join(homeDir, ".codebuddy", "settings.json"), JSON.stringify({ model: "glm-5.4" }));
    fs.writeFileSync(
      path.join(cbStorage, "entry_21caf7919e993ca71d2c4f280574d575.info"),
      JSON.stringify([{
        storedAt: 100,
        data: {
          models: [
            { id: "hy4std", name: "Hy4", supportsReasoning: true, reasoning: { supportedEfforts: ["high"] } },
            { id: "glm-5.4", name: "GLM 5.4", supportsReasoning: true, reasoning: { supportedEfforts: ["low", "high", "xhigh"] } },
          ],
        },
      }])
    );
    const cbRes = await probeCliModelCatalog(findCliSpec("codebuddy"), "/mock/codebuddy", {
      homeDir,
      execFileFn: (_bin, args, _opts, cb) => {
        assert.deepEqual(args, ["--help"]);
        cb(null, "--model <model>  Currently supported: (hy4std, glm-5.4)\n--effort <level>\n");
      },
    });
    assert.equal(cbRes.authoritative, true);
    assert.deepEqual(cbRes.models, ["hy4std", "glm-5.4"]);
    assert.equal(cbRes.detected_model, "glm-5.4");
    const cbCard = capabilityCardFromProbe(findCliSpec("codebuddy"), cbRes);
    assert.deepEqual(cbCard.models.find((m) => m.id === "hy4std").thinking_values.map((v) => v.id), ["high"]);
    assert.deepEqual(cbCard.models.find((m) => m.id === "glm-5.4").thinking_values.map((v) => v.id), ["low", "high", "xhigh"]);
    const cbWatched = getCliConfigPathsForWorker({ key: "codebuddy", platform: "codebuddy" }, homeDir);
    assert.ok(cbWatched.some((p) => p.endsWith("entry_21caf7919e993ca71d2c4f280574d575.info")));

    // 2) amp models：解析 provider/model，剥离 · 说明，过滤 [Unavailable:] 与折行续行
    const ampRes = await probeCliModelCatalog(findCliSpec("amp"), "/mock/amp", {
      homeDir,
      execFileFn: (_bin, args, _opts, cb) => {
        assert.deepEqual(args, ["models"]);
        cb(
          null,
          [
            "  anthropic/claude-opus-5-5               Opus 5.5 (medium) [Staff Pick] · Long builds",
            "  openai/gpt-6.3-astra                    GPT-6.3 Astra (medium) [Top Model] · Flagship",
            "  alibaba/qwen3.8-max                     Qwen3.8 Max (xhigh) · [Unavailable: Amp paused the provider",
            "                                          Qwen3.8 Max. We'll update this ASAP.]",
          ].join("\n")
        );
      },
    });
    assert.equal(ampRes.authoritative, true);
    assert.deepEqual(ampRes.models, ["anthropic/claude-opus-5-5", "openai/gpt-6.3-astra"]);
    assert.equal(ampRes.model_catalog[0].label, "Opus 5.5 (medium) [Staff Pick]");

    // 3) droid exec --help：解析 Available + Custom + Model details，优先 settings.json 默认模型，旧版回退建议卡
    fs.mkdirSync(path.join(homeDir, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".factory", "settings.json"),
      JSON.stringify({
        sessionDefaultSettings: { model: "gpt-6-luna", reasoningEffort: "max" },
        customModels: [{ id: "custom:openrouter-0" }],
      })
    );
    const droidHelp = [
      "Usage: droid exec [options]",
      "Available Models:",
      "  auto                         Auto Model",
      "  claude-opus-5-5              Opus 5.5 (default)",
      "  gpt-6-luna                   GPT-6 Luna",
      "  old-model                    Old Model [Deprecated]",
      "",
      "Custom Models:",
      "  custom:openrouter-0          openrouter",
      "",
      "Model details:",
      "  - Auto Model: supports reasoning: No; supported: [none]; default: none",
      "  - Opus 5.5: supports reasoning: Yes; supported: [low, medium, high, xhigh, max]; default: medium",
      "  - GPT-6 Luna: supports reasoning: No; supported: [none]; default: none",
    ].join("\n");
    const droidRes = await probeCliModelCatalog(findCliSpec("droid"), "/mock/droid", {
      homeDir,
      execFileFn: (_bin, args, _opts, cb) => {
        assert.deepEqual(args, ["exec", "--help"]);
        cb(null, droidHelp);
      },
    });
    assert.equal(droidRes.authoritative, true);
    assert.deepEqual(droidRes.models, ["claude-opus-5-5", "gpt-6-luna", "custom:openrouter-0"]);
    assert.equal(droidRes.detected_model, "gpt-6-luna");
    const droidCard = capabilityCardFromProbe(findCliSpec("droid"), droidRes);
    assert.deepEqual(
      droidCard.models.find((m) => m.id === "claude-opus-5-5").thinking_values.map((v) => v.id),
      ["low", "medium", "high", "xhigh", "max"]
    );
    assert.equal(droidCard.models.find((m) => m.id === "gpt-6-luna").options?.thinking, false);

    // 旧版 droid 无 Available Models 时回退 settings.json 建议目录
    const droidFallback = await probeCliModelCatalog(findCliSpec("droid"), "/mock/droid", {
      homeDir,
      execFileFn: (_bin, _args, _opts, cb) => cb(null, "Usage: droid exec [options]\n"),
    });
    assert.equal(droidFallback.authoritative, false);
    assert.equal(droidFallback.catalog_mode, "suggested");
    assert.equal(droidFallback.detected_model, "gpt-6-luna");
    assert.deepEqual(droidFallback.models, ["gpt-6-luna", "custom:openrouter-0"]);

    // 4) agy：从 ~/.gemini/antigravity-cli/settings.json 按显示名反查默认模型 ID，且监听该路径
    fs.mkdirSync(path.join(homeDir, ".gemini", "antigravity-cli"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".gemini", "antigravity-cli", "settings.json"),
      JSON.stringify({ model: "Gemini Helium (XHigh)" })
    );
    const agyRes = await probeCliModelCatalog(findCliSpec("agy"), "/mock/agy", {
      homeDir,
      env: {},
      execFileFn: (_bin, _args, _opts, cb) => {
        cb(
          null,
          [
            "gemini-helium-xhigh\tGemini Helium (XHigh)",
            "gemini-pro-orchestrator\tOrchestrator (Carbon)",
          ].join("\n")
        );
      },
    });
    assert.equal(agyRes.authoritative, true);
    assert.equal(agyRes.detected_model, "gemini-helium-xhigh");
    const agyCard = capabilityCardFromProbe(findCliSpec("agy"), agyRes);
    assert.equal(agyCard.models.find((m) => m.id === "gemini-helium-xhigh").options?.thinking_embedded, true);
    assert.deepEqual(
      agyCard.models.find((m) => m.id === "gemini-pro-orchestrator").thinking_values.map((v) => v.id),
      ["low", "medium", "high", "xhigh", "max"]
    );
    const agyWatched = getCliConfigPathsForWorker({ key: "agy", platform: "antigravity" }, homeDir, {});
    assert.ok(agyWatched.some((p) => p.endsWith(path.join(".gemini", "antigravity-cli", "settings.json"))));

    // 5) pi：从 ~/.pi/agent/settings.json 补全 detected_model
    fs.mkdirSync(path.join(homeDir, ".pi", "agent"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".pi", "agent", "settings.json"),
      JSON.stringify({ defaultModel: "api-maas/xing4.1" })
    );
    const piRes = await probeCliModelCatalog(findCliSpec("pi"), "/mock/pi", {
      homeDir,
      execFileFn: (_bin, _args, _opts, cb) => {
        cb(null, "provider  model             context  thinking\nmagpie    api-maas/xing4.1  128K     no\n");
      },
    });
    assert.equal(piRes.detected_model, "api-maas/xing4.1");
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("升级场景与热启用自动探测：旧版 enabled=false 首次同步默认启用，中台暂停后再启用自动补探测模型", async () => {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-enable-probe-hub-"));
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-enable-probe-dev-"));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-enable-probe-home-"));
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "enable_probe_owner" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "enable_probe_owner" });
    const devReg = await pairTestDevice(owner, { id: "upgrade-mac", name: "Upgrade Mac" });

    // 1) 旧版 PR #308 留下的 workers.json（enabled: false）首次接入新中台时，Hub SSOT 必须默认启用为 true
    saveWorkersJson(devDir, [
      {
        key: "agy",
        name: "Antigravity CLI",
        platform: "antigravity",
        model_flag: "--model",
        command: "/mock/agy {model_args} -p {prompt}",
        enabled: false,
      },
    ]);
    let probeCount = 0;
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "upgrade-mac",
      hubUrl: rt.url,
      token: devReg.token,
      homeDir,
      validateWorker: null,
      pollTimeoutSec: 5,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      probeModelsFn: async (spec) => {
        if (spec.key !== "agy") return { models: [], model_catalog: [], detected_model: "", authoritative: false };
        probeCount += 1;
        return {
          models: ["gemini-4-neon-high", "gemini-helium-xhigh"],
          model_catalog: [
            { id: "gemini-4-neon-high", label: "Gemini Neon (High)", options: { thinking: false, thinking_embedded: true } },
            { id: "gemini-helium-xhigh", label: "Gemini Helium (XHigh)", options: { thinking: false, thinking_embedded: true } },
          ],
          detected_model: "gemini-helium-xhigh",
          authoritative: true,
        };
      },
    });

    await daemon.syncNow();
    const initialAgy = rt.store.getAgent("upgrade-mac--agy");
    assert.equal(initialAgy?.enabled, true, "Hub SSOT：旧版 workers.json 的 enabled=false 首次同步后默认启用");

    // 2) 若工具在启动前被机主暂停，启动探测跳过；中台重新启用后经 sync_requested 自动触发补探测并同步模型
    await owner.patch("/api/v1/agents/upgrade-mac--agy", { enabled: false });
    const startPromise = daemon.start();
    const waitUntil = async (pred, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await pred()) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error("等待异步状态超时");
    };

    await waitUntil(() => daemon._hubDisabledWorkerKeys.has("agy"));
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(probeCount, 0, "暂停状态的工具在启动探测期应被跳过");
    assert.deepEqual(rt.store.getAgent("upgrade-mac--agy").models, []);

    await owner.patch("/api/v1/agents/upgrade-mac--agy", { enabled: true });
    await waitUntil(() => {
      const ag = rt.store.getAgent("upgrade-mac--agy");
      return ag?.enabled === true && ag.models.includes("gemini-helium-xhigh") && ag.detected_model === "gemini-helium-xhigh";
    });
    assert.ok(probeCount >= 1, "中台重新启用工具后守护进程必须自动补探测其模型目录");

    await daemon.stop({ graceMs: 500 });
    await startPromise;
  } finally {
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(devDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
