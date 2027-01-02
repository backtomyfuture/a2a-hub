import { grantDeviceWorker } from "../src/core/device-grants.mjs";
import { pairTestDevice } from "./pair-fixture.mjs";
import { verifiedClaim } from "./claim-fixture.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import {
  CATALOG_MODES,
  assertCapabilityDispatch,
  capabilityCardFromFiles,
  isSavedCodexExtendedThinkingAllowed,
  reconcileOwnerDefaults,
  resolveAgentCatalogMode,
} from "../src/core/capability-card.mjs";
import { capabilityFieldsFromSync } from "../src/core/capabilities.mjs";
import {
  enrichWorkerSyncEntry,
  findCliSpec,
  getCliConfigPathsForWorker,
  readCodexCapabilityCard,
  resolveCodexConfigPath,
  resolveCodexHomeDir,
  resolveCodexModelsCachePath,
} from "../src/core/cli-catalog.mjs";
import { loadWorkersJson, saveWorkersJson } from "../src/core/config.mjs";
import { CoordinatorService } from "../src/core/coordinator-service.mjs";
import { resolveDeviceSyncWorkers } from "../src/core/device-sync.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { handleMcpRpcMessage } from "../src/core/mcp-server.mjs";
import { resolveEffectiveCliEnv } from "../src/core/node-config.mjs";
import { buildWorkerThinkingCommand, renderWorkerCommand, shellQuote } from "../src/core/receipt.mjs";
import { formatAgentsPublicList } from "../src/server/state-views.mjs";
import { HubStore } from "../src/store/db.mjs";

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSyntheticCodexCache() {
  // 13 条合成记录：9 条可见，4 条应被过滤（hidden:true、visibility:"hide"、visibility:"none"、非法 slug/重复）。
  return {
    fetched_at: "2026-12-27T00:00:00Z",
    models: [
      {
        slug: "synth-codex-ultra",
        display_name: "Synth Codex Ultra",
        visibility: "list",
        supported_reasoning_levels: [
          { effort: "low", description: "fast" },
          { effort: "ultra", description: "deepest" },
          { effort: "persistent", description: "long run" },
        ],
      },
      {
        slug: "synth-codex-mini",
        display_name: "Synth Codex Mini",
        visibility: "list",
        supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }],
      },
      {
        slug: "synth-codex-nothink",
        display_name: "Synth No Think",
        visibility: "list",
        supported_reasoning_levels: [],
      },
      {
        slug: "synth-codex-undeclared",
        display_name: "Synth Undeclared",
      },
      { slug: "synth-codex-5", visibility: "list" },
      { slug: "synth-codex-6", visibility: "list" },
      { slug: "synth-codex-7", visibility: "list" },
      { slug: "synth-codex-8", visibility: "list" },
      { slug: "synth-codex-9", visibility: "list" },
      { slug: "synth-hidden-bool", hidden: true, visibility: "list" },
      { slug: "synth-hidden-vis", visibility: "hide" },
      { slug: "synth-bad-flag", visibility: "none" },
      { slug: "synth-codex-ultra", display_name: "Duplicate Should Drop", visibility: "list" },
    ],
  };
}

test("PR2: resolveCodexHomeDir 统一解析配置/缓存/监听路径，并限量过滤 13→9 保留逐模型原词", () => {
  const homeDir = mkTmp("ah-pr2-codex-home-");
  const customCodex = path.join(homeDir, "custom-codex");
  const tildeEnv = { CODEX_HOME: "~/tilde-codex" };
  const absEnv = { CODEX_HOME: customCodex };

  try {
    assert.equal(resolveCodexHomeDir(homeDir, {}), path.join(homeDir, ".codex"));
    assert.equal(resolveCodexHomeDir(homeDir, tildeEnv), path.join(homeDir, "tilde-codex"));
    assert.equal(resolveCodexHomeDir(homeDir, absEnv), customCodex);
    assert.equal(resolveCodexConfigPath(homeDir, absEnv), path.join(customCodex, "config.toml"));
    assert.equal(resolveCodexModelsCachePath(homeDir, absEnv), path.join(customCodex, "models_cache.json"));

    assert.deepEqual(getCliConfigPathsForWorker({ key: "codex", platform: "codex" }, homeDir, absEnv), [
      path.join(customCodex, "config.toml"),
      path.join(customCodex, "models_cache.json"),
    ]);

    fs.mkdirSync(customCodex, { recursive: true });
    fs.writeFileSync(
      path.join(customCodex, "config.toml"),
      'model = "cfg-only-model"\nmodel_reasoning_effort = "xhigh"\n'
    );
    fs.writeFileSync(
      path.join(customCodex, "models_cache.json"),
      JSON.stringify(makeSyntheticCodexCache())
    );

    const card = readCodexCapabilityCard(homeDir, absEnv);
    assert.equal(card.catalog_mode, CATALOG_MODES.SUGGESTED);
    assert.equal(card.detected_model, "cfg-only-model");
    assert.equal(card.models.length, 9);
    assert.equal(
      card.models.some((m) => m.id === "cfg-only-model"),
      false,
      "默认值与目录分开：不得把缓存中不存在的 config.toml 模型并入目录"
    );
    assert.equal(card.models.some((m) => m.id === "synth-hidden-bool"), false);
    assert.equal(card.models.some((m) => m.id === "synth-hidden-vis"), false);
    assert.equal(card.models.some((m) => m.id === "synth-bad-flag"), false);

    const ultraEntry = card.models.find((m) => m.id === "synth-codex-ultra");
    assert.deepEqual(
      ultraEntry.thinking_values.map((v) => v.id),
      ["low", "ultra", "persistent"]
    );
    const miniEntry = card.models.find((m) => m.id === "synth-codex-mini");
    assert.deepEqual(
      miniEntry.thinking_values.map((v) => v.id),
      ["low", "medium"]
    );
    const noThinkEntry = card.models.find((m) => m.id === "synth-codex-nothink");
    assert.equal(noThinkEntry.thinking_values, undefined);
    assert.equal(noThinkEntry.options?.thinking, false);
    const undeclaredEntry = card.models.find((m) => m.id === "synth-codex-undeclared");
    assert.equal(undeclaredEntry.thinking_values, undefined);
    assert.equal(undeclaredEntry.options, undefined);

    // Claude 静态别名同样为 suggested
    const claudeCard = capabilityCardFromFiles(findCliSpec("claude"), homeDir, {});
    assert.equal(claudeCard.catalog_mode, CATALOG_MODES.SUGGESTED);
    assert.deepEqual(claudeCard.models.map((m) => m.id), ["sonnet", "opus", "haiku"]);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("PR2: models_cache 缺失/损坏/半写重试/超限/软链均安全处理并可恢复", () => {
  const homeDir = mkTmp("ah-pr2-codex-err-");
  const codexDir = path.join(homeDir, ".codex");
  fs.mkdirSync(codexDir, { recursive: true });
  const cachePath = path.join(codexDir, "models_cache.json");

  try {
    // 1) 缺失且无 config.toml model -> 显式空建议卡
    const emptyCard = readCodexCapabilityCard(homeDir, {});
    assert.deepEqual(emptyCard, {
      detected_model: "",
      models: [],
      catalog_mode: CATALOG_MODES.SUGGESTED,
    });

    // 2) 损坏 JSON -> null（保留上次快照）
    fs.writeFileSync(cachePath, "{not-valid-json");
    assert.equal(readCodexCapabilityCard(homeDir, {}, { maxRetries: 1, retryDelayMs: 0 }), null);

    // 3) 非法结构（缺 models 数组） -> null
    fs.writeFileSync(cachePath, JSON.stringify({ ok: true }));
    assert.equal(readCodexCapabilityCard(homeDir, {}, { maxRetries: 0 }), null);

    // 4) 超大文件（>2MiB） -> null
    fs.writeFileSync(cachePath, " ".repeat(2 * 1024 * 1024 + 16));
    assert.equal(readCodexCapabilityCard(homeDir, {}, { maxRetries: 0 }), null);

    // 5) 软链 -> 拒读返回 null
    const targetFile = path.join(homeDir, "real-cache.json");
    fs.writeFileSync(targetFile, JSON.stringify(makeSyntheticCodexCache()));
    fs.unlinkSync(cachePath);
    fs.symlinkSync(targetFile, cachePath);
    assert.equal(readCodexCapabilityCard(homeDir, {}, { maxRetries: 0 }), null);
    fs.unlinkSync(cachePath);

    // 6) 半写短暂重试后恢复
    let reads = 0;
    const mockFs = {
      existsSync: () => false,
      lstatSync: () => ({ isFile: () => true, isSymbolicLink: () => false, size: 120 }),
      readFileSync: () => {
        reads += 1;
        if (reads === 1) return '{"models":[{"slug":"half';
        return JSON.stringify({ models: [{ slug: "recovered-model", visibility: "list" }] });
      },
    };
    let pauses = 0;
    const recovered = readCodexCapabilityCard(homeDir, {}, {
      fsImpl: mockFs,
      maxRetries: 2,
      retryDelayMs: 5,
      sleepFn: () => { pauses += 1; },
    });
    assert.equal(reads, 2);
    assert.equal(pauses, 1);
    assert.equal(recovered.catalog_mode, CATALOG_MODES.SUGGESTED);
    assert.deepEqual(recovered.models.map((m) => m.id), ["recovered-model"]);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("PR2: HubStore 模式往返、空建议卡清过期严格卡、旧库默认跨重启保留、wake 不覆盖及双同步通道", () => {
  const dbDir = mkTmp("ah-pr2-store-");
  const hubDir = mkTmp("ah-pr2-localhub-");
  const homeDir = mkTmp("ah-pr2-localhome-");
  const codexHome = path.join(homeDir, "my-codex");
  fs.mkdirSync(codexHome, { recursive: true });
  const env = { CODEX_HOME: codexHome };

  try {
    let store = new HubStore(path.join(dbDir, "hub.db"));
    store.upsertDevice({ id: "dev-1", name: "Dev 1" });

    // 先写入旧版严格卡与机主手填默认值、wake 配置
    store.syncDeviceWorkers("dev-1", [
      {
        key: "codex",
        name: "Codex",
        platform: "codex",
        capability_card_included: true,
        detected_model: "legacy-a",
        model_catalog: [{ id: "legacy-a", thinking_values: [{ id: "low" }, { id: "high" }] }],
      },
    ]);
    store.updateAgent("dev-1--codex", {
      default_model: "legacy-a",
      default_thinking: "high",
      metadata: { wake: { enabled: true, type: "webhook" } },
    });

    // 1) 显式空建议卡 -> 清除过期严格目录，保留机主手填默认与 wake
    store.syncDeviceWorkers("dev-1", [
      {
        key: "codex",
        name: "Codex",
        platform: "codex",
        capability_card_included: true,
        detected_model: "",
        model_catalog: [],
        metadata: { catalog_mode: CATALOG_MODES.SUGGESTED },
      },
    ]);
    let ag = store.getAgent("dev-1--codex");
    assert.deepEqual(ag.model_catalog, []);
    assert.deepEqual(ag.models, []);
    assert.equal(ag.capabilities_reported, false);
    assert.equal(ag.metadata.catalog_mode, CATALOG_MODES.SUGGESTED);
    assert.equal(ag.default_model, "legacy-a");
    assert.equal(ag.default_thinking, "high");
    assert.deepEqual(ag.metadata.wake, { enabled: true, type: "webhook" });

    // 2) 同步新建议卡（不含 legacy-a） -> 仍保留机主手填默认；随后省略卡同步 -> 保留快照与 mode
    store.syncDeviceWorkers("dev-1", [
      {
        key: "codex",
        name: "Codex",
        platform: "codex",
        capability_card_included: true,
        detected_model: "synth-codex-mini",
        model_catalog: [{ id: "synth-codex-mini", thinking_values: [{ id: "low" }] }],
        metadata: { catalog_mode: CATALOG_MODES.SUGGESTED, wake: { enabled: false } },
      },
    ]);
    store.syncDeviceWorkers("dev-1", [
      { key: "codex", name: "Codex", platform: "codex" },
    ]);
    ag = store.getAgent("dev-1--codex");
    assert.equal(ag.metadata.catalog_mode, CATALOG_MODES.SUGGESTED);
    assert.deepEqual(ag.models, ["synth-codex-mini"]);
    assert.equal(ag.default_model, "legacy-a");
    assert.equal(ag.default_thinking, "high");
    assert.deepEqual(ag.metadata.wake, { enabled: true, type: "webhook" });

    // 3) 关闭重开 SQLite 模拟 Hub 重启：默认值与 mode 仍在
    store.close();
    store = new HubStore(path.join(dbDir, "hub.db"));
    ag = store.getAgent("dev-1--codex");
    assert.equal(ag.default_model, "legacy-a");
    assert.equal(ag.default_thinking, "high");
    assert.equal(ag.metadata.catalog_mode, CATALOG_MODES.SUGGESTED);

    // 4) 旧协议完整卡无 mode -> 清除 suggested 标记并恢复严格规则
    store.syncDeviceWorkers("dev-1", [
      {
        key: "codex",
        name: "Codex",
        platform: "codex",
        capability_card_included: true,
        detected_model: "legacy-a",
        model_catalog: [{ id: "legacy-a", thinking_values: [{ id: "low" }, { id: "high" }] }],
        metadata: {},
      },
    ]);
    ag = store.getAgent("dev-1--codex");
    assert.equal(ag.metadata.catalog_mode, undefined);
    assert.throws(
      () => assertCapabilityDispatch(ag, { model: "not-in-legacy" }),
      (err) => err.statusCode === 400 && err.code === "model_not_supported"
    );

    // 5) 本机 Hub 设备 resolveDeviceSyncWorkers 穿通 catalog_mode 与显式空建议卡
    saveWorkersJson(hubDir, [{ key: "codex", name: "Codex", platform: "codex", command: "codex exec -" }]);
    const emptyInc = enrichWorkerSyncEntry(
      { key: "codex", name: "Codex", platform: "codex", command: "codex exec -" },
      { homeDir, env }
    );
    assert.equal(emptyInc.capability_card_included, true);
    assert.equal(emptyInc.metadata.catalog_mode, CATALOG_MODES.SUGGESTED);
    assert.deepEqual(emptyInc.model_catalog, []);
    const resolvedLocal = resolveDeviceSyncWorkers({
      isLocalHubDevice: true,
      incomingWorkers: [emptyInc],
      configDir: hubDir,
      env,
    });
    assert.equal(resolvedLocal[0].capability_card_included, true);
    assert.equal(resolvedLocal[0].metadata.catalog_mode, CATALOG_MODES.SUGGESTED);
    assert.deepEqual(resolvedLocal[0].model_catalog, []);
    store.close();
  } finally {
    fs.rmSync(dbDir, { recursive: true, force: true });
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("PR2: 建议/权威校验、无并集推断、扩展档位准确透传、无参数跟随终端与非法输入拦截", () => {
  const codexAgent = {
    id: "mac--codex",
    name: "Codex",
    kind: "device-worker",
    platform: "codex",
    worker_key: "codex",
    metadata: { catalog_mode: CATALOG_MODES.SUGGESTED },
    model_catalog: [
      {
        id: "synth-codex-ultra",
        thinking_values: [{ id: "low" }, { id: "ultra" }, { id: "persistent" }],
      },
      {
        id: "synth-codex-mini",
        thinking_values: [{ id: "low" }, { id: "medium" }],
      },
      {
        id: "synth-codex-nothink",
        options: { thinking: false },
      },
    ],
  };

  // 已知模型按各自档位校验，禁止并集推断
  assert.doesNotThrow(() => assertCapabilityDispatch(codexAgent, { model: "synth-codex-ultra", thinkingLevel: "ultra" }));
  assert.doesNotThrow(() => assertCapabilityDispatch(codexAgent, { model: "synth-codex-ultra", thinkingLevel: "persistent" }));
  assert.throws(
    () => assertCapabilityDispatch(codexAgent, { model: "synth-codex-mini", thinkingLevel: "ultra" }),
    (err) => err.code === "thinking_not_supported" && err.available_thinking.join(",") === "low,medium"
  );
  assert.throws(
    () => assertCapabilityDispatch(codexAgent, { model: "synth-codex-nothink", thinkingLevel: "low" }),
    (err) => err.code === "thinking_not_supported"
  );

  // 未列出的合法模型允许手填并按本 CLI 明确支持的安全原词尝试（不得并入他模型的 ultra）
  assert.doesNotThrow(() => assertCapabilityDispatch(codexAgent, { model: "custom-codex-v9", thinkingLevel: "high" }));
  assert.doesNotThrow(() => assertCapabilityDispatch(codexAgent, { model: "custom-codex-v9", thinkingLevel: "" }));
  assert.throws(
    () => assertCapabilityDispatch(codexAgent, { model: "custom-codex-v9", thinkingLevel: "ultra" }),
    (err) => err.code === "thinking_not_supported"
  );

  // 非法输入继续拦截
  assert.throws(
    () => assertCapabilityDispatch(codexAgent, { model: "--evil-flag" }),
    (err) => err.code === "invalid_model"
  );
  assert.throws(
    () => assertCapabilityDispatch(codexAgent, { model: "custom-codex-v9", thinkingLevel: "bad\n--flag" }),
    (err) => err.code === "invalid_thinking_level"
  );

  // 无思考参数能力的 CLI 在建议模式下显式传思考等级给出具体错误
  const geminiAgent = {
    id: "mac--gemini",
    name: "Gemini",
    kind: "device-worker",
    platform: "gemini-cli",
    worker_key: "gemini",
    metadata: { catalog_mode: CATALOG_MODES.SUGGESTED },
    model_catalog: [{ id: "gemini-2.5-pro" }],
  };
  assert.throws(
    () => assertCapabilityDispatch(geminiAgent, { model: "gemini-2.5-pro", thinkingLevel: "high" }),
    (err) => err.code === "thinking_not_supported" && String(err.message).includes("当前终端不支持传递思考等级")
  );

  // Claude 自定义版本 + high 允许，ultra / xhigh 拒绝；已知 sonnet + xhigh 拒绝
  const claudeAgent = {
    id: "mac--claude",
    name: "Claude",
    kind: "device-worker",
    platform: "claude-code",
    worker_key: "claude",
    metadata: { catalog_mode: CATALOG_MODES.SUGGESTED },
    model_catalog: [{ id: "sonnet", thinking_values: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "max" }] }],
  };
  assert.doesNotThrow(() => assertCapabilityDispatch(claudeAgent, { model: "claude-sonnet-4-5-20250929", thinkingLevel: "high" }));
  assert.throws(
    () => assertCapabilityDispatch(claudeAgent, { model: "sonnet", thinkingLevel: "xhigh" }),
    (err) => err.code === "thinking_not_supported"
  );
  assert.throws(
    () => assertCapabilityDispatch(claudeAgent, { model: "claude-sonnet-4-5-20250929", thinkingLevel: "ultra" }),
    (err) => err.code === "thinking_not_supported"
  );

  // CLI 渲染：扩展档位准确透传，无参数跟随终端
  const codexWorker = {
    key: "codex",
    platform: "codex",
    model_flag: "-m",
    command: "codex exec {model_args} {thinking_args} -",
    model_catalog: codexAgent.model_catalog,
  };
  const ultraCmd = renderWorkerCommand({ worker: codexWorker, prompt: "hi", model: "synth-codex-ultra", thinkingLevel: "ultra" });
  assert.match(ultraCmd, /-m ['"]synth-codex-ultra['"]/);
  assert.match(ultraCmd, /-c model_reasoning_effort=['"]ultra['"]/);
  const persistCmd = renderWorkerCommand({ worker: codexWorker, prompt: "hi", model: "synth-codex-ultra", thinkingLevel: "persistent" });
  assert.match(persistCmd, /-c model_reasoning_effort=['"]persistent['"]/);
  const defaultCmd = renderWorkerCommand({ worker: codexWorker, prompt: "hi" });
  assert.doesNotMatch(defaultCmd, /-m /);
  assert.doesNotMatch(defaultCmd, /model_reasoning_effort/);

  // reconcileOwnerDefaults：suggested 保留未列出默认，authoritative 仍清理
  const kept = reconcileOwnerDefaults({
    defaultModel: "my-custom",
    defaultThinking: "high",
    models: codexAgent.model_catalog,
    catalogMode: CATALOG_MODES.SUGGESTED,
  });
  assert.equal(kept.default_model, "my-custom");
  assert.equal(kept.default_thinking, "high");
  assert.equal(kept.cleared.length, 0);
});

test("PR2: 端到端 DeviceDaemon 文件变化/损坏保护/恢复/零 CLI 探测、旧 Hub 升级提示与 REST/MCP 读面", async () => {
  const hubDir = mkTmp("ah-pr2-e2e-hub-");
  const devDir = mkTmp("ah-pr2-e2e-dev-");
  const homeDir = mkTmp("ah-pr2-e2e-home-");
  const codexHome = path.join(homeDir, "custom-codex");
  fs.mkdirSync(codexHome, { recursive: true });
  const cachePath = path.join(codexHome, "models_cache.json");
  fs.writeFileSync(cachePath, JSON.stringify(makeSyntheticCodexCache()));
  saveWorkersJson(devDir, [
    {
      key: "codex",
      name: "Codex",
      platform: "codex",
      model_flag: "-m",
      command: "codex exec --json {model_args} {thinking_args} -",
    },
  ]);

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "pr2_owner" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "pr2_owner" });
    const devReg = await pairTestDevice(owner, { id: "edge-pr2", name: "Edge PR2" });
    let cliProbes = 0;
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "edge-pr2",
      hubUrl: rt.url,
      token: devReg.token,
      homeDir,
      env: { CODEX_HOME: codexHome },
      validateWorker: null,
      runner: async () => ({ code: 0, stdout: "done", stderr: "" }),
      pollTimeoutSec: 1,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      probeModelsFn: async () => {
        cliProbes += 1;
        return { models: [], model_catalog: [], detected_model: "", authoritative: false };
      },
    });
    daemon._loadWorkersIfChanged();
    daemon._cliConfigSignature = daemon._computeCliConfigSignature();
    await daemon.syncNow();
    assert.equal(daemon._hubSupportsCatalogMode, true);
    assert.equal(cliProbes, 0);

    // 校验 REST /api/v1/agents、/api/v1/state 与 MCP a2a_list_agents 穿通 catalog_mode 与 cli_thinking_levels
    await owner.patch("/api/v1/agents/edge-pr2--codex", { default_model: "my-custom-model", default_thinking: "high" });
    const stateRes = await owner.get("/api/v1/state");
    const stCodex = stateRes.agents.find((a) => a.id === "edge-pr2--codex");
    assert.equal(stCodex.catalog_mode, CATALOG_MODES.SUGGESTED);
    assert.equal(stCodex.default_model_invalid, false);
    assert.equal(stCodex.thinking_supported, true);
    assert.equal(stCodex.model_catalog.length, 9);
    assert.deepEqual(stCodex.cli_thinking_levels, ["low", "medium", "high", "xhigh"]);

    const leader = rt.store.createAgent({ id: "leader-pr2", name: "Leader", role: "leader", platform: "generic" }).agent;
    const mcpRes = await handleMcpRpcMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "a2a_list_agents", arguments: {} } },
      {
        actorKind: "agent",
        role: "leader",
        agentId: leader.id,
        rawActor: { kind: "agent", id: leader.id, authenticated: true },
        store: rt.store,
        taskService: rt.taskService,
        broker: rt.broker,
        configDir: hubDir,
        formatAgentsPublicList: (actor) =>
          formatAgentsPublicList(
            { store: rt.store, broker: rt.broker, hubDeviceId: "", configDir: hubDir },
            actor
          ),
      }
    );
    assert.equal(mcpRes.result.isError, false);
    const mcpCodex = mcpRes.result.structuredContent.agents.find((a) => a.id === "edge-pr2--codex");
    assert.equal(mcpCodex.catalog_mode, CATALOG_MODES.SUGGESTED);
    assert.equal(mcpCodex.default_model_invalid, false);
    assert.deepEqual(mcpCodex.cli_thinking_levels, ["low", "medium", "high", "xhigh"]);

    // 损坏文件触发 watch tick -> 保留上一快照与默认值，不启动 CLI
    fs.writeFileSync(cachePath, "{corrupt-half-write");
    await daemon._flushLocalConfigChanges();
    await daemon.refreshCapabilities({ reason: "cli_config_changed", workerKey: "codex" });
    let dbCodex = rt.store.getAgent("edge-pr2--codex");
    assert.equal(dbCodex.model_catalog.length, 9);
    assert.equal(dbCodex.default_model, "my-custom-model");
    assert.equal(cliProbes, 0);

    // 恢复文件 -> 自动重读更新；删除文件 -> 显式空建议卡清除旧目录，保留默认值
    fs.writeFileSync(cachePath, JSON.stringify({ models: [{ slug: "back-online", visibility: "list" }] }));
    await daemon._flushLocalConfigChanges();
    await daemon.refreshCapabilities({ reason: "cli_config_changed", workerKey: "codex" });
    dbCodex = rt.store.getAgent("edge-pr2--codex");
    assert.deepEqual(dbCodex.models, ["back-online"]);
    assert.equal(dbCodex.default_model, "my-custom-model");

    fs.unlinkSync(cachePath);
    await daemon._flushLocalConfigChanges();
    await daemon.refreshCapabilities({ reason: "cli_config_changed", workerKey: "codex" });
    dbCodex = rt.store.getAgent("edge-pr2--codex");
    assert.deepEqual(dbCodex.model_catalog, []);
    assert.equal(dbCodex.metadata.catalog_mode, CATALOG_MODES.SUGGESTED);
    assert.equal(dbCodex.default_model, "my-custom-model");
    assert.equal(cliProbes, 0);

    // 模拟旧 Hub（sync 响应缺 hub_capabilities.catalog_mode）给出明确升级告警且仅告警一次
    const warns = [];
    const oldHubDaemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "edge-pr2",
      hubUrl: rt.url,
      token: devReg.token,
      homeDir,
      env: { CODEX_HOME: codexHome },
      validateWorker: null,
      client: { syncDevice: async () => ({ ok: true }) },
      logger: { warn: (msg) => warns.push(msg), info: () => {} },
    });
    await oldHubDaemon.syncNow();
    await oldHubDaemon.syncNow({ onlyIfChanged: false });
    assert.equal(warns.length, 1);
    assert.match(warns[0], /升级 Hub/);
  } finally {
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(devDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("PR2 Web: 共享选择器支持建议目录手填不误标下线、保留已保存扩展档位并支持中英双语", async () => {
  const utils = await import("../src/web/utils.js");
  const { isAgentModelInvalid } = await import("../src/web/agent-view-model.js");
  const { setLocale, localizeHubSystemText } = await import("../src/web/i18n.js");

  const suggestedCodex = {
    id: "mac--codex",
    kind: "device-worker",
    platform: "codex",
    worker_key: "codex",
    catalog_mode: "suggested",
    default_model: "my-custom-codex",
    default_thinking: "ultra",
    default_model_invalid: false,
    cli_thinking_levels: ["low", "medium", "high", "xhigh"],
    model_catalog: [
      { id: "synth-codex-ultra", thinking_values: [{ id: "low" }, { id: "ultra" }] },
      { id: "synth-codex-mini", thinking_values: [{ id: "low" }, { id: "medium" }] },
    ],
  };

  try {
    setLocale("zh-CN");
    assert.equal(isAgentModelInvalid(suggestedCodex), false);
    assert.deepEqual(utils.isModelInAgentCatalog(suggestedCodex, "my-custom-codex"), {
      valid: true,
      available: ["synth-codex-ultra", "synth-codex-mini"],
      suggested: true,
      inCatalog: false,
    });

    // 已知模型只给该模型自己的档位（不得取并集）
    const miniState = utils.resolveThinkingControlState(suggestedCodex, "synth-codex-mini");
    assert.deepEqual(miniState.levels.map((l) => l.id), ["low", "medium"]);
    assert.equal(Boolean(miniState.suggested), false);

    // 未列出模型给 CLI 明确支持的安全档位，并仅在精确匹配已保存 Codex 非空同模型 + ultra/persistent 时保留选项
    const customState = utils.resolveThinkingControlState(suggestedCodex, "my-custom-codex");
    assert.equal(customState.suggested, true);
    assert.deepEqual(customState.levels.map((l) => l.id), ["low", "medium", "high", "xhigh"]);
    const thinkHtml = utils.renderThinkingSelect({
      selectId: "t1",
      value: "ultra",
      state: customState,
      agent: suggestedCodex,
      model: "my-custom-codex",
    });
    assert.ok(thinkHtml.includes('value="ultra" selected'));
    assert.ok(thinkHtml.includes("已保存，由终端确认"));
    const mismatchThinkHtml = utils.renderThinkingSelect({
      selectId: "t2",
      value: "ultra",
      state: customState,
      agent: suggestedCodex,
      model: "other-custom-codex",
    });
    assert.equal(mismatchThinkHtml.includes('value="ultra" selected'), false);
    assert.equal(mismatchThinkHtml.includes('value="ultra"'), false);

    // 共享 renderModelPicker 在 suggested 模式下渲染 input+datalist，支持手填
    const pickerHtml = utils.renderModelPicker({
      selectId: "ms1",
      inputId: "mi1",
      inputName: "model",
      value: "my-custom-codex",
      options: suggestedCodex.model_catalog,
      allowCustom: true,
    });
    assert.ok(pickerHtml.includes('<input id="mi1" type="text" name="model" list="ms1-list"'));
    assert.ok(pickerHtml.includes('<datalist id="ms1-list">'));

    const pairHtml = utils.renderAgentModelThinkingPair({
      agent: suggestedCodex,
      modelValue: "my-custom-codex",
      thinkingValue: "high",
      selectId: "ps1",
      inputId: "pi1",
      inputName: "m",
      thinkingBoxId: "ptb1",
      thinkingSelectId: "pts1",
      thinkingName: "t",
      warnId: "pw1",
    });
    assert.ok(pairHtml.includes("自定义模型「my-custom-codex」，实际可用性由终端确认"));
    assert.ok(pairHtml.includes("建议档位，实际支持情况由终端确认"));

    // 英文文案校验
    setLocale("en");
    assert.equal(
      utils.formatModelCatalogHint(suggestedCodex, "my-custom-codex").text,
      'Custom model "my-custom-codex" (availability will be verified by the CLI)'
    );
    assert.equal(
      localizeHubSystemText("当前终端不支持传递思考等级「high」"),
      'This CLI does not support passing thinking level "high"'
    );
  } finally {
    setLocale("zh-CN");
  }
});

// 轻量 DOM 辅助，用于验证 Web 选择器与抽屉的真实交互状态机。
function makeMiniEl(init = {}) {
  const listeners = new Map();
  const classes = new Set(init.classes || []);
  return {
    value: init.value ?? "",
    disabled: Boolean(init.disabled),
    checked: Boolean(init.checked),
    innerHTML: "",
    textContent: "",
    style: {},
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c))),
      contains: (c) => classes.has(c),
    },
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    remove: () => {},
    async dispatch(ev, evtObj = {}) {
      for (const fn of [...(listeners.get(ev) || [])]) {
        await fn({ target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...evtObj });
      }
    },
  };
}

test("PR2 修复1: suggested 永不清空机主默认(含 thinking=false)、跨重启恢复、Codex 已保存扩展档位精确放行与 P0-1A", async () => {
  const dbDir = mkTmp("ah-pr2-fix1-db-");
  const hubDir = mkTmp("ah-pr2-fix1-hub-");
  let store = new HubStore(path.join(dbDir, "hub.db"));
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "fix1_owner" },
    withDeviceDaemon: false,
  });

  try {
    // 1) owner.mjs 路径：model-a high -> ['low'] -> 跨重启 -> ['low','high'] -> thinking=false 均不清空
    store.upsertDevice({ id: "owner-dev", name: "owner-dev" });
    const syncLevels = (models) =>
      store.syncDeviceWorkers("owner-dev", [
        {
          key: "codex",
          platform: "codex",
          name: "Codex",
          capability_card_included: true,
          metadata: { catalog_mode: CATALOG_MODES.SUGGESTED },
          model_catalog: models,
        },
      ]);
    syncLevels([{ id: "model-a", thinking_values: [{ id: "low" }, { id: "high" }] }]);
    store.updateAgent("owner-dev--codex", { default_model: "model-a", default_thinking: "high" });
    for (const [models, expectValid] of [
      [[{ id: "model-a", thinking_values: [{ id: "low" }] }], false],
      [[{ id: "model-a", options: { thinking: false } }], false],
      [[{ id: "model-a", thinking_values: [{ id: "low" }, { id: "high" }] }], true],
    ]) {
      syncLevels(models);
      store.close();
      store = new HubStore(path.join(dbDir, "hub.db"));
      const ag = store.getAgent("owner-dev--codex");
      assert.equal(ag.default_model, "model-a");
      assert.equal(ag.default_thinking, "high");
      if (expectValid) {
        assert.doesNotThrow(() => assertCapabilityDispatch(ag, { model: "model-a", thinkingLevel: "high" }));
      } else {
        assert.throws(
          () => assertCapabilityDispatch(ag, { model: "model-a", thinkingLevel: "high" }),
          (err) => err.code === "thinking_not_supported"
        );
      }
    }

    // 2) P0-1A 端到端：Codex 保存 synth-codex-ultra + ultra，缓存清空/缺档位时仅放行同一非空已保存组合
    const owner = new GatewayClient(rt.url, { token: "fix1_owner" });
    await pairTestDevice(owner, { id: "dev-p01a", name: "Dev P01A" });
    rt.store.syncDeviceWorkers("dev-p01a", [
      {
        key: "codex",
        name: "Codex",
        platform: "codex",
        capability_card_included: true,
        detected_model: "synth-codex-ultra",
        model_catalog: [
          { id: "synth-codex-ultra", thinking_values: [{ id: "low" }, { id: "ultra" }, { id: "persistent" }] },
        ],
        metadata: { catalog_mode: CATALOG_MODES.SUGGESTED },
      },
    ]);
    await owner.patch("/api/v1/agents/dev-p01a--codex", {
      default_model: "synth-codex-ultra",
      default_thinking: "ultra",
    });
    const sch = await owner.post("/api/v1/schedules", {
      name: "codex-ultra-daily",
      driver: "hub",
      cron_expr: "0 9 * * *",
      steps: [{ name: "run", agents: ["dev-p01a--codex"], instruction: "check" }],
    });

    // 缓存消失（空 suggested 卡）
    rt.store.syncDeviceWorkers("dev-p01a", [
      {
        key: "codex",
        name: "Codex",
        platform: "codex",
        capability_card_included: true,
        detected_model: "",
        model_catalog: [],
        metadata: { catalog_mode: CATALOG_MODES.SUGGESTED },
      },
    ]);
    const agAfter = rt.store.getAgent("dev-p01a--codex");
    assert.equal(agAfter.default_model, "synth-codex-ultra");
    assert.equal(agAfter.default_thinking, "ultra");
    assert.equal(isSavedCodexExtendedThinkingAllowed(agAfter, "synth-codex-ultra", "ultra"), true);
    assert.equal(isSavedCodexExtendedThinkingAllowed(agAfter, "other-model", "ultra"), false);
    assert.equal(isSavedCodexExtendedThinkingAllowed(agAfter, "synth-codex-ultra", "persistent"), false);
    assert.equal(isSavedCodexExtendedThinkingAllowed({ ...agAfter, default_model: "" }, "synth-codex-ultra", "ultra"), false);

    // 默认派单、仅改备注、不变默认值提交均成功；定时保持有效
    await owner.dispatchTask({ to: "dev-p01a--codex", title: "default run", input_text: "hello" });
    await owner.patch("/api/v1/agents/dev-p01a--codex", { note: "only note" });
    await owner.patch("/api/v1/agents/dev-p01a--codex", {
      note: "note with unchanged defaults",
      default_model: "synth-codex-ultra",
      default_thinking: "ultra",
    });
    const schAfter = (await owner.get("/api/v1/schedules")).schedules.find((s) => s.id === sch.schedule.id);
    assert.equal(schAfter.has_invalid_model, false);

    // 别的模型或不同扩展档位仍拒绝 400
    await assert.rejects(
      () => owner.dispatchTask({ to: "dev-p01a--codex", model: "other-model", thinking_level: "ultra", input_text: "x" }),
      (err) => err.status === 400 && err.code === "thinking_not_supported"
    );
    await assert.rejects(
      () => owner.dispatchTask({ to: "dev-p01a--codex", model: "synth-codex-ultra", thinking_level: "persistent", input_text: "x" }),
      (err) => err.status === 400 && err.code === "thinking_not_supported"
    );
    await assert.rejects(
      () => owner.patch("/api/v1/agents/dev-p01a--codex", { default_model: "other-model", default_thinking: "ultra" }),
      (err) => err.status === 400 && err.code === "thinking_not_supported"
    );

    // 缓存含同模型但缺档位证据时仍放行；明确不支持时拒绝但保留存储，且改备注/不变默认不阻塞
    rt.store.syncDeviceWorkers("dev-p01a", [
      {
        key: "codex",
        name: "Codex",
        platform: "codex",
        capability_card_included: true,
        detected_model: "",
        model_catalog: [{ id: "synth-codex-ultra" }],
        metadata: { catalog_mode: CATALOG_MODES.SUGGESTED },
      },
    ]);
    await owner.dispatchTask({ to: "dev-p01a--codex", title: "no-evidence run", input_text: "hi" });

    rt.store.syncDeviceWorkers("dev-p01a", [
      {
        key: "codex",
        name: "Codex",
        platform: "codex",
        capability_card_included: true,
        detected_model: "",
        model_catalog: [{ id: "synth-codex-ultra", thinking_values: [{ id: "low" }] }],
        metadata: { catalog_mode: CATALOG_MODES.SUGGESTED },
      },
    ]);
    await assert.rejects(
      () => owner.dispatchTask({ to: "dev-p01a--codex", title: "conflict run", input_text: "hi" }),
      (err) => err.status === 400 && err.code === "thinking_not_supported"
    );
    assert.equal(rt.store.getAgent("dev-p01a--codex").default_thinking, "ultra");
    await owner.patch("/api/v1/agents/dev-p01a--codex", {
      note: "edit note during conflict",
      default_model: "synth-codex-ultra",
      default_thinking: "ultra",
    });
    assert.equal((await owner.get("/api/v1/schedules")).schedules.find((s) => s.id === sch.schedule.id).has_invalid_model, true);

    // 目录恢复后再次放行
    rt.store.syncDeviceWorkers("dev-p01a", [
      {
        key: "codex",
        name: "Codex",
        platform: "codex",
        capability_card_included: true,
        detected_model: "",
        model_catalog: [{ id: "synth-codex-ultra", thinking_values: [{ id: "low" }, { id: "ultra" }] }],
        metadata: { catalog_mode: CATALOG_MODES.SUGGESTED },
      },
    ]);
    await owner.dispatchTask({ to: "dev-p01a--codex", title: "recovered run", input_text: "hi" });
    assert.equal((await owner.get("/api/v1/schedules")).schedules.find((s) => s.id === sch.schedule.id).has_invalid_model, false);

    // 非 Codex CLI 不享有扩展档位放行
    const claudeSavedUltra = {
      id: "dev--claude",
      kind: "device-worker",
      platform: "claude-code",
      worker_key: "claude",
      default_model: "custom-claude",
      default_thinking: "ultra",
      metadata: { catalog_mode: CATALOG_MODES.SUGGESTED },
      model_catalog: [],
    };
    assert.equal(isSavedCodexExtendedThinkingAllowed(claudeSavedUltra, "custom-claude", "ultra"), false);
    assert.throws(() => assertCapabilityDispatch(claudeSavedUltra, { model: "custom-claude", thinkingLevel: "ultra" }));
  } finally {
    store.close();
    await rt.stop();
    fs.rmSync(dbDir, { recursive: true, force: true });
    fs.rmSync(hubDir, { recursive: true, force: true });
  }
});

test("PR2 修复2(P0-1B): Web 共享选择器换模型不误带 ultra、抽屉不误清冲突且刷新后 thinkingUnsupported 不滞后", async () => {
  const utils = await import("../src/web/utils.js");
  const { renderAgentDrawer } = await import("../src/web/components/agent-drawer.js");
  const { setState, store } = await import("../src/web/state.js");
  const { api } = await import("../src/web/api.js");
  const { setLocale } = await import("../src/web/i18n.js");

  const codexAgent = {
    id: "dev--codex",
    name: "Codex",
    kind: "device-worker",
    platform: "codex",
    worker_key: "codex",
    enabled: true,
    catalog_mode: "suggested",
    metadata: { catalog_mode: "suggested" },
    default_model: "synth-codex-ultra",
    default_thinking: "ultra",
    thinking_supported: true,
    cli_thinking_levels: ["low", "medium", "high", "xhigh"],
    model_catalog: [
      { id: "synth-codex-ultra", thinking_values: [{ id: "low" }, { id: "ultra" }] },
    ],
  };

  // 1) 从 synth-codex-ultra(ultra) 切到 custom-v9：不得把 ultra 当合法选项带过去，且明确提示重新选档或跟随终端
  const modelInput = makeMiniEl({ value: "synth-codex-ultra" });
  const thinkSel = makeMiniEl({ value: "ultra" });
  const tBox = makeMiniEl();
  const warnEl = makeMiniEl();
  let lastModel = "synth-codex-ultra";
  let lastThinking = "ultra";
  const pairRoot = {
    querySelector(sel) {
      if (sel === "#p-in") return modelInput;
      if (sel === "#p-ts") return thinkSel;
      if (sel === "#p-tb") return tBox;
      if (sel === "#p-w") return warnEl;
      return null;
    },
  };
  utils.bindAgentModelThinkingPair({
    root: pairRoot,
    agent: codexAgent,
    selectId: "p-sel",
    inputId: "p-in",
    thinkingBoxId: "p-tb",
    thinkingSelectId: "p-ts",
    thinkingName: "t",
    warnId: "p-w",
    initialThinking: "ultra",
    onModelChange: (m) => { lastModel = m; },
    onThinkingChange: (lv) => { lastThinking = lv; },
  });
  modelInput.value = "custom-v9";
  await modelInput.dispatch("input");
  assert.equal(lastModel, "custom-v9");
  assert.equal(lastThinking, "");
  assert.equal(tBox.innerHTML.includes('value="ultra" selected'), false);
  assert.ok(tBox.innerHTML.includes("data-thinking-warning"));
  assert.ok(tBox.innerHTML.includes("重新选择档位或跟随终端默认"));

  // 英文警告验证
  try {
    setLocale("en");
    const enSel = utils.resolveThinkingSelectionState({ agent: codexAgent, model: "custom-v9", value: "ultra" });
    assert.equal(enSel.valid, false);
    assert.match(enSel.warning, /not confirmed for this model/i);
  } finally {
    setLocale("zh-CN");
  }

  // 2) 抽屉刷新：thinking_supported 从 false -> true 后 submit 读取实时值（不读旧闭包）
  const origUpdate = api.updateAgent;
  const origProbe = api.probeWorkerModels;
  const origFormData = globalThis.FormData;
  const origDoc = globalThis.document;
  const submittedPatches = [];
  globalThis.document = {
    querySelector: () => null,
    getElementById: () => null,
    createElement: () => makeMiniEl(),
    body: { appendChild: () => {} },
  };
  const refreshAgent = {
    id: "dev--refresh-cli",
    name: "Refresh CLI",
    kind: "device-worker",
    device_id: "dev",
    worker_key: "refresh-cli",
    platform: "codex",
    enabled: true,
    is_local_worker: false,
    catalog_mode: "suggested",
    default_model: "",
    default_thinking: "",
    thinking_levels: [],
    thinking_supported: false,
    cli_thinking_levels: [],
    model_catalog: [],
  };
  api.probeWorkerModels = async () => ({
    local: true,
    models: ["m1"],
    model_catalog: [{ id: "m1", thinking_values: [{ id: "high" }] }],
    catalog_mode: "suggested",
    thinking_levels: ["high"],
    thinking_supported: true,
    cli_thinking_levels: ["low", "medium", "high", "xhigh"],
  });
  api.updateAgent = async (_id, patch) => {
    submittedPatches.push(patch);
    return { ok: true, agent: refreshAgent };
  };
  globalThis.FormData = class FakeFormData {
    constructor(form) { this._data = form._values; }
    get(k) { return this._data[k] ?? null; }
  };
  try {
    setState({
      selectedAgentId: refreshAgent.id,
      state: { devices: [{ id: "dev", name: "Dev" }], agents: [refreshAgent], tasks: [] },
    });
    const probeBtn = makeMiniEl();
    const form = makeMiniEl();
    form._values = {
      name: "Refresh CLI",
      summary: "",
      note: "updated",
      approval_policy: "never",
      role: "worker",
      default_model: "m1",
      default_thinking: "high",
    };
    const modelBox = makeMiniEl();
    const tBoxDrawer = makeMiniEl();
    const drawerRoot = {
      innerHTML: "",
      querySelector(sel) {
        if (sel === "#drawer-probe-models") return probeBtn;
        if (sel === "#drawer-agent-form") return form;
        if (sel === "#drawer-default-model-box") return modelBox;
        if (sel === "#drawer-default-thinking-box") return tBoxDrawer;
        return null;
      },
      querySelectorAll: () => [],
    };
    renderAgentDrawer(drawerRoot, async () => {});
    await probeBtn.dispatch("click");
    assert.equal(refreshAgent.thinking_supported, true);
    await form.dispatch("submit");
    assert.equal(submittedPatches.at(-1)?.default_thinking, "high");

    // 3) 抽屉打开已保存冲突配置（model-a + high，目录只剩 low）仅改备注不覆盖 default_thinking
    submittedPatches.length = 0;
    const conflictAgent = {
      id: "dev--conflict",
      name: "Conflict",
      kind: "device-worker",
      device_id: "dev",
      worker_key: "conflict",
      platform: "codex",
      enabled: true,
      catalog_mode: "suggested",
      metadata: { catalog_mode: "suggested" },
      default_model: "model-a",
      default_thinking: "high",
      thinking_levels: ["low"],
      thinking_supported: true,
      cli_thinking_levels: ["low", "medium", "high", "xhigh"],
      model_catalog: [{ id: "model-a", thinking_values: [{ id: "low" }] }],
    };
    setState({
      selectedAgentId: conflictAgent.id,
      state: { devices: [{ id: "dev", name: "Dev" }], agents: [conflictAgent], tasks: [] },
    });
    const conflictForm = makeMiniEl();
    conflictForm._values = {
      name: "Conflict",
      summary: "",
      note: "only note change",
      approval_policy: "never",
      role: "worker",
      default_model: "model-a",
      default_thinking: utils.SAVED_THINKING_CONFLICT_VALUE,
    };
    const conflictRoot = {
      innerHTML: "",
      querySelector: (sel) => (sel === "#drawer-agent-form" ? conflictForm : null),
      querySelectorAll: () => [],
    };
    renderAgentDrawer(conflictRoot, async () => {});
    assert.ok(conflictRoot.innerHTML.includes(`value="${utils.SAVED_THINKING_CONFLICT_VALUE}" disabled selected`));
    assert.ok(conflictRoot.innerHTML.includes("仅改备注不会清除原设置"));
    await conflictForm.dispatch("submit");
    assert.equal(submittedPatches.at(-1)?.note, "only note change");
    assert.equal(Object.prototype.hasOwnProperty.call(submittedPatches.at(-1), "default_thinking"), false);
  } finally {
    api.updateAgent = origUpdate;
    api.probeWorkerModels = origProbe;
    globalThis.FormData = origFormData;
    globalThis.document = origDoc;
    setState({ selectedAgentId: null });
    if (store.state) store.state = null;
  }
});

test("PR2 修复3(P0-2/P1-3): probe-models 与内嵌 daemon 一致无回滚、app.env CODEX_HOME 热加载且不泄露机密", async () => {
  const hubDir = mkTmp("ah-pr2-fix3-hub-");
  const codexA = mkTmp("ah-pr2-fix3-ca-");
  const codexB = mkTmp("ah-pr2-fix3-cb-");
  const fakeHome = mkTmp("ah-pr2-fix3-home-");
  fs.writeFileSync(path.join(hubDir, "config.json"), JSON.stringify({ deviceId: "local-fix3" }));
  fs.writeFileSync(path.join(hubDir, "app.env"), `CODEX_HOME=${codexA}\nAH_API_TOKEN=fix3_secret_tok\n`);
  saveWorkersJson(hubDir, [
    {
      key: "codex",
      name: "Codex",
      platform: "codex",
      model_flag: "-m",
      command: "codex exec --json {model_args} {thinking_args} -",
    },
  ]);
  fs.writeFileSync(path.join(codexA, "config.toml"), 'model = "cfg-a"\n');
  fs.writeFileSync(
    path.join(codexA, "models_cache.json"),
    JSON.stringify({ models: [{ slug: "model-a", visibility: "list", supported_reasoning_levels: [] }] })
  );
  fs.writeFileSync(
    path.join(codexB, "models_cache.json"),
    JSON.stringify({ models: [{ slug: "model-b-hot", visibility: "list", supported_reasoning_levels: [{ effort: "high" }] }] })
  );

  // resolveEffectiveCliEnv 只透传白名单目录键，绝不带入 AH_API_TOKEN
  const effNoOverride = resolveEffectiveCliEnv(hubDir, {});
  assert.equal(effNoOverride.CODEX_HOME, codexA);
  assert.equal(effNoOverride.AH_API_TOKEN, undefined);
  const effWithOverride = resolveEffectiveCliEnv(hubDir, { CODEX_HOME: codexB });
  assert.equal(effWithOverride.CODEX_HOME, codexB);

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "fix3_owner", AH_DEVICE_ID: "" },
    withDeviceDaemon: true,
  });

  try {
    await new Promise((r) => setTimeout(r, 150));
    if (rt.deviceDaemon._refreshInFlight) await rt.deviceDaemon._refreshInFlight;
    const owner = new GatewayClient(rt.url, { token: "fix3_owner" });

    // 同机 daemon、worker-presets、probe-models 一致读到 app.env 的 CODEX_HOME
    assert.deepEqual(rt.store.getAgent("local-fix3--codex").models, ["model-a"]);
    const presetsRes = await owner.get("/api/v1/worker-presets?refresh=1");
    assert.deepEqual(presetsRes.presets.find((p) => p.key === "codex")?.models, ["cfg-a", "model-a"]);

    // 更新磁盘 cache -> probe-models 同步刷新 hub.db + daemon._capabilityCards -> 执行渲染成功且 syncNow 不回滚
    fs.writeFileSync(
      path.join(codexA, "models_cache.json"),
      JSON.stringify({
        models: [
          { slug: "model-a", visibility: "list", supported_reasoning_levels: [{ effort: "low" }, { effort: "ultra" }] },
          { slug: "model-b", visibility: "list", supported_reasoning_levels: [{ effort: "medium" }] },
        ],
      })
    );
    const probeRes = await owner.post("/api/v1/devices/local-fix3/workers/codex/probe-models", {});
    assert.deepEqual(probeRes.models, ["model-a", "model-b"]);
    assert.equal(probeRes.probed_count, 2);
    const cardNow = rt.deviceDaemon._capabilityCards.get("codex");
    assert.deepEqual(cardNow.models.map((m) => m.id), ["model-a", "model-b"]);
    assert.doesNotThrow(() =>
      buildWorkerThinkingCommand({
        worker: { key: "codex", platform: "codex", model_catalog: cardNow.models },
        model: "model-a",
        thinkingLevel: "low",
      })
    );
    await rt.deviceDaemon.syncNow({ onlyIfChanged: false });
    assert.deepEqual(rt.store.getAgent("local-fix3--codex").models, ["model-a", "model-b"]);

    // 损坏文件后 probe-models 保留旧快照且 probed_count 为 0
    fs.writeFileSync(path.join(codexA, "models_cache.json"), "{broken");
    const corruptProbe = await owner.post("/api/v1/devices/local-fix3/workers/codex/probe-models", {});
    assert.equal(corruptProbe.probed_count, 0);
    assert.deepEqual(corruptProbe.models, ["model-a", "model-b"]);

    // 热切换 app.env CODEX_HOME 到 codexB，刷新后全链路一致切到 model-b-hot
    fs.writeFileSync(path.join(hubDir, "app.env"), `CODEX_HOME=${codexB}\nAH_API_TOKEN=fix3_secret_tok\n`);
    const hotRefresh = await owner.post("/api/v1/devices/local-fix3/refresh-capabilities", { worker_key: "codex" });
    assert.equal(hotRefresh.local, true);
    assert.deepEqual(rt.store.getAgent("local-fix3--codex").models, ["model-b-hot"]);
    assert.deepEqual(rt.deviceDaemon._capabilityCards.get("codex").models.map((m) => m.id), ["model-b-hot"]);

    // 远端 daemon 同样读取自身 app.env 的 CODEX_HOME，且执行子进程 env 含 CODEX_HOME 但不含 AH_API_TOKEN
    let capturedTaskEnv = null;
    const remoteDir = path.join(fakeHome, "remote");
    saveWorkersJson(remoteDir, loadWorkersJson(hubDir));
    fs.copyFileSync(path.join(hubDir, "app.env"), path.join(remoteDir, "app.env"));
    const remoteDaemon = new DeviceDaemon({
      configDir: remoteDir,
      deviceId: "remote-fix3",
      hubUrl: "http://127.0.0.1:1",
      token: "tok",
      homeDir: fakeHome,
      env: {},
      validateWorker: null,
      client: {
        claimTask: async () => ({}),
        heartbeat: async (id, opts) => opts?.verifyOnly ? verifiedClaim(id) : ({ ok: true, pending_steers: [] }),
        complete: async () => ({ ok: true }),
        fail: async () => ({ ok: true }),
      },
      runner: async (_cmd, _stdin, _timeout, _cwd, extraEnv) => {
        capturedTaskEnv = extraEnv;
        return { code: 0, stdout: "ok", stderr: "" };
      },
    });
    remoteDaemon._loadWorkersIfChanged();
    const remotePayload = remoteDaemon._buildSyncPayload();
    assert.deepEqual(remotePayload.find((w) => w.key === "codex")?.models, ["model-b-hot"]);
    await remoteDaemon.executeTask({
      claim_token: "clm_fixture",
      id: "task-env-check",
      context_id: "ctx-env-check",
      to_agent_id: "remote-fix3--codex",
      title: "env check",
      input_text: "hi",
      params: {},
    });
    assert.equal(capturedTaskEnv?.CODEX_HOME, codexB);
    assert.equal(capturedTaskEnv?.AH_API_TOKEN, undefined);
    await remoteDaemon.stop();
  } finally {
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(codexA, { recursive: true, force: true });
    fs.rmSync(codexB, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("PR2 修复4(P1-4/P1-5): T3 全链路忽略 suggested、add-worker 半写缓存放行安全档位、过滤空白 visibility", async () => {
  const dbDir = mkTmp("ah-pr2-fix4-db-");
  const hubDir = mkTmp("ah-pr2-fix4-hub-");
  const codexHome = mkTmp("ah-pr2-fix4-codex-");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(hubDir, "config.json"), JSON.stringify({ deviceId: "local-fix4" }));
  saveWorkersJson(hubDir, []);

  // P1-5 空白 visibility 过滤
  fs.writeFileSync(
    path.join(codexHome, "models_cache.json"),
    JSON.stringify({
      models: [
        { slug: "vis-list", visibility: "list" },
        { slug: "vis-omitted" },
        { slug: "vis-empty", visibility: "" },
        { slug: "vis-spaces", visibility: "   " },
      ],
    })
  );
  const visCard = readCodexCapabilityCard(os.tmpdir(), { CODEX_HOME: codexHome });
  assert.deepEqual(visCard.models.map((m) => m.id), ["vis-list", "vis-omitted"]);

  // P1-4 T3 全链路忽略 suggested
  const store = new HubStore(path.join(dbDir, "hub.db"));
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "fix4_owner", AH_DEVICE_ID: "", CODEX_HOME: codexHome },
    withDeviceDaemon: true,
  });

  try {
    store.upsertDevice({ id: "dev-t3", name: "Dev T3" });
    store.syncDeviceWorkers("dev-t3", [
      {
        key: "t3",
        name: "T3",
        platform: "t3",
        capability_card_included: true,
        detected_model: "grok/grok-4.7",
        model_catalog: [{ id: "grok/grok-4.7", thinking_key: "reasoningEffort", thinking_values: [{ id: "high" }] }],
        metadata: { catalog_mode: CATALOG_MODES.AUTHORITATIVE },
      },
    ]);
    store.updateAgent("dev-t3--t3", { default_model: "grok/grok-4.7", default_thinking: "high" });
    store.syncDeviceWorkers("dev-t3", [
      {
        key: "t3",
        name: "T3",
        platform: "t3",
        capability_card_included: true,
        detected_model: "",
        model_catalog: [],
        metadata: { catalog_mode: CATALOG_MODES.SUGGESTED },
      },
    ]);
    let t3 = store.getAgent("dev-t3--t3");
    assert.deepEqual(t3.models, ["grok/grok-4.7"]);
    assert.equal(t3.default_model, "grok/grok-4.7");
    assert.equal(t3.default_thinking, "high");
    assert.equal(t3.metadata.catalog_mode, CATALOG_MODES.AUTHORITATIVE);

    // 即使携带非空 suggested 载荷也忽略 suggested，并按严格规则判定 invalid
    store.syncDeviceWorkers("dev-t3", [
      {
        key: "t3",
        name: "T3",
        platform: "t3",
        capability_card_included: true,
        detected_model: "grok/grok-4.7",
        model_catalog: [{ id: "grok/grok-4.7" }],
        metadata: { catalog_mode: CATALOG_MODES.SUGGESTED },
      },
    ]);
    store.updateAgent("dev-t3--t3", { default_model: "grok/removed-model" });
    t3 = store.getAgent("dev-t3--t3");
    assert.equal(t3.metadata.catalog_mode, undefined);
    assert.equal(resolveAgentCatalogMode({ ...t3, metadata: { catalog_mode: "suggested" } }), "");
    const utils = await import("../src/web/utils.js");
    assert.equal(utils.agentCatalogMode({ ...t3, metadata: { catalog_mode: "suggested" } }), "");
    assert.equal(utils.isAgentSuggestedCatalog({ ...t3, metadata: { catalog_mode: "suggested" } }), false);
    const fakeBroker = {
      isAgentOnline: () => true,
      isAgentReachable: () => true,
      isDeviceOnline: () => true,
      isDeviceConnected: () => true,
      isAgentConnected: () => true,
    };
    const pubT3 = formatAgentsPublicList(
      { store, broker: fakeBroker, hubDeviceId: "", configDir: dbDir },
      { kind: "owner", id: "owner" }
    ).find((a) => a.id === "dev-t3--t3");
    assert.equal(pubT3.default_model_invalid, true);
    assert.equal(pubT3.catalog_mode, undefined);
    const coord = new CoordinatorService(store, null, { broker: fakeBroker });
    const cand = coord._listAvailableSubAgents({ coordinatorAgentId: "__none__" }).find((c) => c.id === "dev-t3--t3");
    assert.ok(cand);
    assert.equal(cand.catalog_mode, undefined);

    const t3Enriched = enrichWorkerSyncEntry(
      { key: "t3", name: "T3", platform: "t3", command: "t3 thread start -" },
      { capabilityCard: { detected_model: "", models: [], catalog_mode: CATALOG_MODES.SUGGESTED } }
    );
    assert.equal(t3Enriched.capability_card_included, undefined);
    assert.equal(t3Enriched.metadata.catalog_mode, undefined);

    // P1-5: 半写缓存时首次本机 add-worker 放行 Codex 自定义模型 + high，拦截 ultra 与 gemini + high
    fs.writeFileSync(path.join(codexHome, "models_cache.json"), "{half-written");
    const owner = new GatewayClient(rt.url, { token: "fix4_owner" });
    await assert.rejects(
      () => owner.post("/api/v1/devices/local-fix4/workers", {
        key: "codex",
        name: "Codex",
        platform: "codex",
        command: "codex exec --json {model_args} {thinking_args} -",
        default_model: "custom-codex-v9",
        default_thinking: "ultra",
      }),
      (err) => err.status === 400 && err.code === "thinking_not_supported"
    );
    await assert.rejects(
      () => owner.post("/api/v1/devices/local-fix4/workers", {
        key: "gemini",
        name: "Gemini",
        platform: "gemini-cli",
        command: "gemini -p {prompt}",
        default_model: "gemini-2.5-pro",
        default_thinking: "high",
      }),
      (err) => err.status === 400 && err.code === "thinking_not_supported"
    );
    const added = await owner.post("/api/v1/devices/local-fix4/workers", {
      key: "codex",
      name: "Codex",
      platform: "codex",
      command: "codex exec --json {model_args} {thinking_args} -",
      default_model: "custom-codex-v9",
      default_thinking: "high",
    });
    assert.equal(added.ok, true);
    assert.equal(rt.store.getAgent("local-fix4--codex").default_model, "custom-codex-v9");
    assert.equal(rt.store.getAgent("local-fix4--codex").default_thinking, "high");

    // 已有快照时遇到半写缓存不得覆盖旧卡或默认
    fs.writeFileSync(
      path.join(codexHome, "models_cache.json"),
      JSON.stringify({ models: [{ slug: "existing-model", visibility: "list", supported_reasoning_levels: [{ effort: "low" }] }] })
    );
    await owner.post("/api/v1/devices/local-fix4/workers/codex/probe-models", {});
    fs.writeFileSync(path.join(codexHome, "models_cache.json"), "{half-written-again");
    await owner.post("/api/v1/devices/local-fix4/workers", {
      key: "codex",
      name: "Codex Updated",
      platform: "codex",
      command: "codex exec --json {model_args} {thinking_args} -",
      default_model: "custom-codex-v9",
      default_thinking: "high",
    });
    assert.deepEqual(rt.store.getAgent("local-fix4--codex").models, ["existing-model"]);
    assert.equal(rt.store.getAgent("local-fix4--codex").default_thinking, "high");
  } finally {
    store.close();
    await rt.stop();
    fs.rmSync(dbDir, { recursive: true, force: true });
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
});

test("PR2 二次修复: EDGE 1/2 冲突提示与显式清除恢复、EDGE 3 首次 Codex 不可读缓存持久化空建议卡", async (t) => {
  const utils = await import("../src/web/utils.js");
  const { renderAgentDrawer } = await import("../src/web/components/agent-drawer.js");
  const { setState, store: webStore } = await import("../src/web/state.js");
  const { api } = await import("../src/web/api.js");
  const { setLocale } = await import("../src/web/i18n.js");

  // 1) options.thinking=false 不再标 embedded，仅真实内嵌模型标 embedded
  const codexNoThink = {
    id: "dev--codex-nt",
    name: "Codex NT",
    kind: "device-worker",
    device_id: "dev",
    worker_key: "codex-nt",
    platform: "codex",
    enabled: true,
    catalog_mode: "suggested",
    metadata: { catalog_mode: "suggested" },
    default_model: "model-a",
    default_thinking: "high",
    thinking_levels: [],
    thinking_supported: true,
    cli_thinking_levels: ["low", "medium", "high", "xhigh"],
    model_catalog: [{ id: "model-a", options: { thinking: false } }],
  };
  const ntState = utils.resolveThinkingControlState(codexNoThink, "model-a");
  assert.equal(ntState.supported, false);
  assert.equal(Boolean(ntState.embedded), false);
  assert.equal(
    utils.resolveThinkingControlState(
      { kind: "device-worker", platform: "agy", worker_key: "agy", model_catalog: [{ id: "m-emb", options: { thinking: false, thinking_embedded: true } }] },
      "m-emb"
    ).embedded,
    true
  );

  // 2) EDGE 1 & EDGE 2 抽屉交互：未触碰保留旧值，主动切回「跟随默认」提交 default_thinking: ""
  const origUpdate = api.updateAgent;
  const origFormData = globalThis.FormData;
  const origDoc = globalThis.document;
  const patches = [];
  globalThis.document = {
    querySelector: () => null,
    getElementById: () => null,
    createElement: () => makeMiniEl(),
    body: { appendChild: () => {} },
  };
  api.updateAgent = async (_id, patch) => {
    patches.push(patch);
    return { ok: true, agent: {} };
  };
  globalThis.FormData = class FakeFormData {
    constructor(form) { this._data = form._values; }
    get(k) { return Object.prototype.hasOwnProperty.call(this._data, k) ? this._data[k] : null; }
  };
  try {
    setLocale("zh-CN");
    for (const [agent, model] of [
      [codexNoThink, "model-a"],
      [
        {
          id: "dev--gemini",
          name: "Gemini",
          kind: "device-worker",
          device_id: "dev",
          worker_key: "gemini",
          platform: "gemini-cli",
          enabled: true,
          catalog_mode: "suggested",
          metadata: { catalog_mode: "suggested" },
          default_model: "gemini-2.5-pro",
          default_thinking: "high",
          thinking_levels: [],
          thinking_supported: false,
          model_catalog: [{ id: "gemini-2.5-pro" }],
        },
        "gemini-2.5-pro",
      ],
    ]) {
      setState({
        selectedAgentId: agent.id,
        state: { devices: [{ id: "dev", name: "Dev" }], agents: [agent], tasks: [] },
      });
      const mountDrawer = (includeDefaultThinking = true) => {
        const thinkSel = makeMiniEl({ value: utils.SAVED_THINKING_CONFLICT_VALUE });
        const form = makeMiniEl();
        form._values = {
          name: agent.name,
          summary: "",
          note: "note untouched",
          approval_policy: "never",
          role: "worker",
          default_model: model,
          ...(includeDefaultThinking ? { default_thinking: utils.SAVED_THINKING_CONFLICT_VALUE } : {}),
        };
        const root = {
          innerHTML: "",
          querySelector: (sel) => (sel === "#drawer-default-thinking" ? thinkSel : sel === "#drawer-agent-form" ? form : null),
          querySelectorAll: () => [],
        };
        renderAgentDrawer(root, async () => {});
        return { root, thinkSel, form };
      };

      // 未触碰仅改备注（占位值及浏览器 disabled selected 导致的 FormData 缺项 null）：均不发 default_thinking
      const untouched1 = mountDrawer(true);
      assert.equal(untouched1.root.innerHTML.includes(utils.SAVED_THINKING_CONFLICT_VALUE), true);
      assert.equal(untouched1.root.innerHTML.includes("data-thinking-warning"), true);
      assert.equal(untouched1.root.innerHTML.includes('id="drawer-default-thinking" disabled'), false);
      await untouched1.form.dispatch("submit");
      assert.equal(Object.prototype.hasOwnProperty.call(patches.at(-1), "default_thinking"), false);
      assert.equal(Object.prototype.hasOwnProperty.call(patches.at(-1), "default_model"), false);

      const untouched2 = mountDrawer(false);
      await untouched2.form.dispatch("submit");
      assert.equal(Object.prototype.hasOwnProperty.call(patches.at(-1), "default_thinking"), false);
      assert.equal(Object.prototype.hasOwnProperty.call(patches.at(-1), "default_model"), false);

      // 主动选回「跟随默认」但 thinking_supported=false 且 FormData 缺项(null)时不误清
      if (agent.thinking_supported === false) {
        const missingEntry = mountDrawer(false);
        missingEntry.thinkSel.value = "";
        await missingEntry.thinkSel.dispatch("change");
        await missingEntry.form.dispatch("submit");
        assert.equal(Object.prototype.hasOwnProperty.call(patches.at(-1), "default_thinking"), false);
      }

      // 主动选回「跟随默认」且 FormData 显式提交 ""：清除旧冲突
      const cleared = mountDrawer(true);
      cleared.thinkSel.value = "";
      await cleared.thinkSel.dispatch("change");
      cleared.form._values.default_thinking = "";
      await cleared.form.dispatch("submit");
      assert.equal(patches.at(-1)?.default_thinking, "");
      assert.equal(patches.at(-1)?.default_model, model);
    }
  } finally {
    api.updateAgent = origUpdate;
    globalThis.FormData = origFormData;
    globalThis.document = origDoc;
    setState({ selectedAgentId: null });
    if (webStore.state) webStore.state = null;
    setLocale("zh-CN");
  }

  // 3) EDGE 3: 首次 Codex add-worker 遇到半写缓存时持久化明确空建议卡，假 codex 绝不被执行
  const hubDir = mkTmp("ah-pr2-recheck-hub-");
  const codexHome = mkTmp("ah-pr2-recheck-codex-");
  const fakeBinDir = mkTmp("ah-pr2-recheck-bin-");
  const markerPath = path.join(fakeBinDir, "codex-ran");
  const isWin = process.platform === "win32";
  const fakeCodex = path.join(fakeBinDir, isWin ? "codex.cmd" : "codex");
  if (isWin) {
    fs.writeFileSync(fakeCodex, `@echo off\r\necho ran>>"${markerPath}"\r\nexit /b 1\r\n`);
  } else {
    fs.writeFileSync(fakeCodex, `#!/bin/sh\necho ran >> "${markerPath}"\nexit 1\n`);
    fs.chmodSync(fakeCodex, 0o755);
  }
  const fakeCodexCmd = `${shellQuote(fakeCodex)} exec --json {model_args} {thinking_args} -`;
  fs.writeFileSync(path.join(hubDir, "config.json"), JSON.stringify({ deviceId: "local-e3" }));
  saveWorkersJson(hubDir, []);
  fs.writeFileSync(path.join(codexHome, "models_cache.json"), "{half-written");

  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: {
      AH_API_TOKEN: "recheck_owner",
      AH_DEVICE_ID: "",
      CODEX_HOME: codexHome,
      PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH || ""}`,
    },
    withDeviceDaemon: true,
  });
  rt.deviceDaemon.runner = async () => ({ code: 0, stdout: "ok", stderr: "" });

  try {
    const owner = new GatewayClient(rt.url, { token: "recheck_owner" });
    // 非法未知扩展档位在建档前拒绝且零副作用
    await assert.rejects(
      () => owner.post("/api/v1/devices/local-e3/workers", {
        key: "codex",
        name: "Codex",
        platform: "codex",
        command: fakeCodexCmd,
        default_model: "custom-codex-v9",
        default_thinking: "ultra",
      }),
      (err) => err.status === 400 && err.code === "thinking_not_supported"
    );
    assert.deepEqual(loadWorkersJson(hubDir), []);
    assert.equal(rt.store.getAgent("local-e3--codex"), null);

    // 首次添加成功持久化空建议卡，立即默认派单成功、未知扩展仍拒、再次 sync 仍保留
    const added = await owner.post("/api/v1/devices/local-e3/workers", {
      key: "codex",
      name: "Codex",
      platform: "codex",
      command: fakeCodexCmd,
      default_model: "custom-codex-v9",
      default_thinking: "high",
    });
    assert.equal(added.ok, true);
    let ag = rt.store.getAgent("local-e3--codex");
    assert.equal(ag.metadata?.catalog_mode, CATALOG_MODES.SUGGESTED);
    assert.deepEqual(ag.model_catalog, []);
    assert.equal(ag.capabilities_reported, false);
    assert.equal(ag.default_model, "custom-codex-v9");
    assert.equal(ag.default_thinking, "high");

    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "ah-granted-"));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    grantDeviceWorker(hubDir, { workerKey: "codex", mode: "trusted", accessLevel: "workspace-write", workspaceName: "repo", path: fs.realpathSync(workspace) });
    await rt.deviceDaemon.syncNow();
    await owner.dispatchTask({ to: "local-e3--codex", title: "default ok", input_text: "hi" });
    await assert.rejects(
      () => owner.dispatchTask({ to: "local-e3--codex", model: "custom-codex-v9", thinking_level: "ultra", input_text: "hi" }),
      (err) => err.status === 400 && err.code === "thinking_not_supported"
    );
    await rt.deviceDaemon.syncNow({ onlyIfChanged: false });
    ag = rt.store.getAgent("local-e3--codex");
    assert.equal(ag.metadata?.catalog_mode, CATALOG_MODES.SUGGESTED);
    assert.deepEqual(ag.model_catalog, []);
    assert.equal(ag.default_model, "custom-codex-v9");
    assert.equal(ag.default_thinking, "high");

    // 首次添加且未填默认模型/思考档位时也持久化明确空建议卡
    const addedEmpty = await owner.post("/api/v1/devices/local-e3/workers", {
      key: "codex-empty",
      name: "Codex Empty",
      platform: "codex",
      command: fakeCodexCmd,
    });
    assert.equal(addedEmpty.ok, true);
    const agEmpty = rt.store.getAgent("local-e3--codex-empty");
    assert.equal(agEmpty.metadata?.catalog_mode, CATALOG_MODES.SUGGESTED);
    assert.deepEqual(agEmpty.model_catalog, []);

    // 已有快照遇到暂时不可读缓存必须保留原目录而非覆盖成空建议卡
    fs.writeFileSync(
      path.join(codexHome, "models_cache.json"),
      JSON.stringify({ models: [{ slug: "existing-model", visibility: "list", supported_reasoning_levels: [{ effort: "low" }] }] })
    );
    await owner.post("/api/v1/devices/local-e3/workers/codex/probe-models", {});
    fs.writeFileSync(path.join(codexHome, "models_cache.json"), "{half-written-again");
    await owner.post("/api/v1/devices/local-e3/workers", {
      key: "codex",
      name: "Codex Keep",
      platform: "codex",
      command: fakeCodexCmd,
      default_model: "custom-codex-v9",
      default_thinking: "high",
    });
    ag = rt.store.getAgent("local-e3--codex");
    assert.deepEqual(ag.models, ["existing-model"]);
    assert.equal(ag.metadata?.catalog_mode, CATALOG_MODES.SUGGESTED);
    assert.equal(fs.existsSync(markerPath), false, "测试期间不得启动假 codex 可执行文件");
  } finally {
    await rt.stop();
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(codexHome, { recursive: true, force: true });
    fs.rmSync(fakeBinDir, { recursive: true, force: true });
  }
});
