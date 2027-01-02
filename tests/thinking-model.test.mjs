import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  EXEC_CONTROL_KEYS,
  KNOWN_CLIS,
  controlKeysIn,
  detectConfiguredModels,
  detectDefaultModel,
  discoverLocalWorkers,
  findCliSpec,
  mergeDiscoveredWorkers,
  probeCliModels,
} from "../src/core/config.mjs";
import { parseCliOutput, renderWorkerCommand, shellQuote } from "../src/core/receipt.mjs";
import {
  buildThinkingArgs,
  isValidModelInput,
  normalizeThinkingLevel,
  normalizeThinkingLevelsList,
} from "../src/core/thinking.mjs";
import { HubStore, serializeAgent, serializeTask, serializeTaskSummary } from "../src/store/db.mjs";
import { applyAgentMigrations, applyTaskMigrations } from "../src/store/schema.mjs";

test("thinking.mjs: 档位归一化、严格校验、模型防注入与参数构造", () => {
  // 仅 null / undefined / 空白串归一为 ""；auto / default 等非空原词原样保留，不吞词也不翻译。
  for (const empty of ["", "   ", null, undefined]) {
    assert.equal(normalizeThinkingLevel(empty), "");
    assert.equal(normalizeThinkingLevel(empty, { strict: true }), "");
  }
  assert.equal(normalizeThinkingLevel("auto"), "auto");
  assert.equal(normalizeThinkingLevel(" auto "), "auto");
  assert.equal(normalizeThinkingLevel("auto", { strict: true }), "auto");
  assert.equal(normalizeThinkingLevel("default"), "default");
  assert.equal(normalizeThinkingLevel("DEFAULT"), "DEFAULT");
  assert.equal(normalizeThinkingLevel("default", { strict: true }), "default");

  assert.equal(normalizeThinkingLevel("OFF"), "OFF");
  assert.equal(normalizeThinkingLevel(" Low "), "Low");
  assert.equal(normalizeThinkingLevel("MEDIUM"), "MEDIUM");
  assert.equal(normalizeThinkingLevel("high"), "high");
  assert.equal(normalizeThinkingLevel("MAX"), "MAX");
  assert.equal(normalizeThinkingLevel("minimal"), "minimal");
  assert.equal(normalizeThinkingLevel("  xhigh "), "xhigh");
  assert.equal(normalizeThinkingLevel("ultra"), "ultra");
  assert.equal(normalizeThinkingLevel("ultra", { strict: true }), "ultra");

  assert.equal(normalizeThinkingLevel("bad level", { strict: false }), "");
  assert.throws(
    () => normalizeThinkingLevel("bad level", { strict: true }),
    (err) => err instanceof Error && err.status === 400 && err.code === "invalid_thinking_level"
  );
  assert.throws(
    () => normalizeThinkingLevel("--skip", { strict: true }),
    (err) => err instanceof Error && err.status === 400 && err.code === "invalid_thinking_level"
  );

  // 只丢掉空词和不安全词，同词去重，保留 auto/default 原词，不再把 xhigh 收成 max。
  assert.deepEqual(
    normalizeThinkingLevelsList(["off", "LOW", "minimal", "xhigh", "auto", "default", "bad level", "low", "max", "low"]),
    ["off", "LOW", "minimal", "xhigh", "auto", "default", "low", "max"]
  );
  assert.deepEqual(normalizeThinkingLevelsList(null), []);

  // isValidModelInput 防御控制字符、超长与 "-" 开头 flag 注入
  assert.equal(isValidModelInput(""), true);
  assert.equal(isValidModelInput("   "), true);
  assert.equal(isValidModelInput(null), true);
  assert.equal(isValidModelInput("sonnet"), true);
  assert.equal(isValidModelInput("anthropic/claude-sonnet-4-5"), true);
  assert.equal(isValidModelInput("a".repeat(200)), true);
  assert.equal(isValidModelInput("a".repeat(201)), false);
  assert.equal(isValidModelInput("-m"), false);
  assert.equal(isValidModelInput(" --dangerously-skip"), false);
  assert.equal(isValidModelInput("sonnet\n--eval"), false);
  assert.equal(isValidModelInput("sonnet\x00"), false);
  assert.equal(isValidModelInput("sonnet\x7f"), false);
  assert.equal(isValidModelInput({ bad: true }), false);

  // buildThinkingArgs：不支持时优雅降级
  assert.deepEqual(buildThinkingArgs(null, "high"), { args: "", effectiveLevel: "", supported: false });
  assert.deepEqual(buildThinkingArgs({ mode: "none", levels: [] }, "high"), {
    args: "",
    effectiveLevel: "",
    supported: false,
  });

  // 支持但传空时不传参数；传 default 时原词透传
  const claudeSpec = findCliSpec("claude").thinking;
  assert.deepEqual(buildThinkingArgs(claudeSpec, ""), { args: "", effectiveLevel: "", supported: true });
  assert.deepEqual(buildThinkingArgs(claudeSpec, "default"), {
    args: `--effort ${shellQuote("default")}`,
    effectiveLevel: "default",
    supported: true,
  });

  // flag 模式原词透传，不再把 claude 的 off 翻译成 low
  assert.deepEqual(buildThinkingArgs(claudeSpec, "off"), {
    args: `--effort ${shellQuote("off")}`,
    effectiveLevel: "off",
    supported: true,
  });

  // template 模式原词透传，不再把 max 翻译成 xhigh
  const codexSpec = findCliSpec("codex").thinking;
  assert.deepEqual(buildThinkingArgs(codexSpec, "max"), {
    args: `-c model_reasoning_effort=${shellQuote("max")}`,
    effectiveLevel: "max",
    supported: true,
  });
  assert.deepEqual(buildThinkingArgs(codexSpec, "xhigh"), {
    args: `-c model_reasoning_effort=${shellQuote("xhigh")}`,
    effectiveLevel: "xhigh",
    supported: true,
  });

  // 旧 map 不再参与拼参，原词照传
  assert.deepEqual(
    buildThinkingArgs({ mode: "flag", flag: "--effort", map: { off: "", low: "low" } }, "off"),
    { args: `--effort ${shellQuote("off")}`, effectiveLevel: "off", supported: true }
  );
  // 未配置 map 时直接使用 norm
  assert.deepEqual(buildThinkingArgs({ mode: "flag", flag: "--thinking" }, "high"), {
    args: `--thinking ${shellQuote("high")}`,
    effectiveLevel: "high",
    supported: true,
  });
});

test("cli-catalog.mjs & config.mjs: thinking 声明、default_model 留空、新配置探测与 probeCliModels", async () => {
  assert.equal(KNOWN_CLIS.length, 28);

  const expectedThinkingKeys = ["claude", "codex", "opencode", "amp", "droid", "agy", "grok", "codebuddy", "copilot", "pi", "aider", "t3", "cli"];
  for (const spec of KNOWN_CLIS) {
    assert.equal(Object.prototype.hasOwnProperty.call(spec, "skills"), false, `${spec.key} 不应再包含 skills 字段`);
    assert.ok(Array.isArray(spec.tools) && spec.tools.length > 0, `${spec.key} 应保留非空 tools 数组`);
    assert.ok(spec.thinking && typeof spec.thinking === "object", `${spec.key} 缺少 thinking 声明`);
    if (expectedThinkingKeys.includes(spec.key)) {
      assert.notEqual(spec.thinking.mode, "none");
      assert.ok(spec.command.includes("{thinking_args}"), `${spec.key}.command 缺少 {thinking_args}`);
      // t3 thread send 暂不支持 --option 思考参数，仅 thread start 支持
      if (spec.resumeCommand && spec.key !== "t3") {
        assert.ok(spec.resumeCommand.includes("{thinking_args}"), `${spec.key}.resumeCommand 缺少 {thinking_args}`);
      }
    } else {
      assert.equal(spec.thinking.mode, "none");
      assert.deepEqual(spec.thinking.levels, []);
    }
  }

  assert.deepEqual(findCliSpec("claude").defaultModels, ["sonnet", "opus", "haiku"]);
  assert.equal(findCliSpec("claude-code").key, "claude");
  assert.equal(findCliSpec("antigravity").key, "agy");
  assert.equal(findCliSpec("nonexistent-cli"), null);

  // EXEC_CONTROL_KEYS 增补防护
  for (const k of ["model_flag", "thinking", "thinking_flag", "thinking_template", "thinking_config"]) {
    assert.ok(EXEC_CONTROL_KEYS.has(k), `EXEC_CONTROL_KEYS 缺少 ${k}`);
  }
  assert.deepEqual(
    controlKeysIn({ nested: { thinking_flag: "--evil", thinking_template: "{level}" } }).sort(),
    ["nested.thinking_flag", "nested.thinking_template"]
  );

  // detectDefaultModel 新增 copilot / pi / aider，以及 discoverLocalWorkers 留空 default_model
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-detect-"));
  try {
    fs.mkdirSync(path.join(homeDir, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(homeDir, ".claude", "settings.json"), JSON.stringify({ model: "claude-sonnet-4-6" }));

    fs.mkdirSync(path.join(homeDir, ".copilot"), { recursive: true });
    fs.writeFileSync(path.join(homeDir, ".copilot", "config.json"), JSON.stringify({ model: "gpt-5.2" }));

    fs.mkdirSync(path.join(homeDir, ".pi", "agent"), { recursive: true });
    fs.writeFileSync(path.join(homeDir, ".pi", "agent", "settings.json"), JSON.stringify({ defaultModel: "pi-pro" }));

    fs.writeFileSync(
      path.join(homeDir, ".aider.conf.yml"),
      "# comment\nmodel: 'anthropic/claude-sonnet-4-5' # inline\n"
    );

    fs.mkdirSync(path.join(homeDir, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, ".factory", "settings.json"),
      JSON.stringify({
        sessionDefaultSettings: { model: "gpt-6-luna", reasoningEffort: "max" },
        modelFavorites: ["claude-opus-5-5", "gpt-6-luna", "--evil-flag"],
        customModels: [{ id: "custom:openrouter-0", model: "stealth/ox-alpha" }],
      })
    );

    assert.equal(detectDefaultModel("claude", homeDir), "claude-sonnet-4-6");
    assert.equal(detectDefaultModel("copilot", homeDir), "gpt-5.2");
    assert.equal(detectDefaultModel("pi", homeDir), "pi-pro");
    assert.equal(detectDefaultModel("aider", homeDir), "anthropic/claude-sonnet-4-5");
    assert.equal(detectDefaultModel("droid", homeDir), "gpt-6-luna");
    assert.deepEqual(detectConfiguredModels("droid", homeDir), [
      "gpt-6-luna",
      "claude-opus-5-5",
      "custom:openrouter-0",
    ]);

    fs.writeFileSync(path.join(homeDir, ".pi", "agent", "settings.json"), JSON.stringify({ model: "pi-fallback" }));
    assert.equal(detectDefaultModel("pi", homeDir), "pi-fallback");

    const workers = discoverLocalWorkers({
      whichFn: (bin) => (["claude", "copilot", "pi", "aider", "gemini", "droid"].includes(bin) ? `/mock/${bin}` : null),
      homeDir,
      defaultCwd: "/work",
    });

    const droidW = workers.find((w) => w.key === "droid");
    assert.equal(Object.prototype.hasOwnProperty.call(droidW, "skills"), false, "discoverLocalWorkers 不得输出 skills 字段");
    assert.ok(Array.isArray(droidW.tools) && droidW.tools.length > 0, "discoverLocalWorkers 应保留 tools 数组");
    assert.equal(droidW.default_model, "", "SSOT: discoverLocalWorkers 不再把 detected_model 写入 default_model");
    assert.equal(droidW.detected_model, "gpt-6-luna");
    assert.equal(droidW.detected_thinking, "max");
    assert.deepEqual(droidW.models, ["gpt-6-luna", "claude-opus-5-5", "custom:openrouter-0"]);

    const claudeW = workers.find((w) => w.key === "claude");
    assert.equal(claudeW.default_model, "", "SSOT: discoverLocalWorkers 始终留空 default_model");
    assert.equal(claudeW.detected_model, "claude-sonnet-4-6");
    assert.equal(claudeW.default_thinking, "");
    assert.deepEqual(claudeW.thinking_levels, ["low", "medium", "high", "max"]);
    assert.equal(claudeW.thinking.flag, "--effort");
    assert.deepEqual(claudeW.models, ["claude-sonnet-4-6", "sonnet", "opus", "haiku"]);

    const geminiW = workers.find((w) => w.key === "gemini");
    assert.equal(geminiW.default_model, "");
    assert.equal(geminiW.detected_model, "");
    assert.deepEqual(geminiW.thinking_levels, []);
    assert.deepEqual(geminiW.thinking, { mode: "none", levels: [] });

    // probeCliModels 解析表格、纯文本与错误静默降级
    const piModels = await probeCliModels("pi", "/mock/pi", {
      execFileFn: (_bin, args, _opts, cb) => {
        assert.deepEqual(args, ["--list-models"]);
        cb(
          null,
          [
            "provider   model               context  thinking",
            "anthropic  claude-sonnet-4-5   200K     yes",
            "openai     gpt-5.3-codex       400K     yes",
          ].join("\n")
        );
      },
    });
    assert.deepEqual(piModels, ["claude-sonnet-4-5", "gpt-5.3-codex"]);

    const agyModels = await probeCliModels("agy", "/mock/agy", {
      execFileFn: (_bin, args, opts, cb) => {
        assert.deepEqual(args, ["models"]);
        assert.equal(opts.timeout, 15000);
        cb(null, "Available models:\n- gemini-2.5-pro (default)\n- claude-sonnet-4-5\nPlease run auth\n");
      },
    });
    assert.deepEqual(agyModels, ["gemini-2.5-pro", "claude-sonnet-4-5"]);

    await probeCliModels("agy", "/mock/agy", {
      timeoutMs: 999999,
      execFileFn: (_bin, _args, opts, cb) => {
        assert.equal(opts.timeout, 30000);
        cb(null, "");
      },
    });

    const failedProbe = await probeCliModels("agy", "/mock/agy", {
      execFileFn: (_bin, _args, _opts, cb) => cb(new Error("ETIMEDOUT"), ""),
    });
    assert.deepEqual(failedProbe, []);
    assert.deepEqual(await probeCliModels("claude", "/mock/claude"), []);

    // SSOT 回归：force 重扫以 fresh 为准刷新模板与能力定义，不再保留本地残留 default_model / default_thinking 与历史僵尸模型
    const existingWithPrefs = [
      {
        ...claudeW,
        command: "/old/claude -p {prompt}",
        default_model: "zombie-model",
        default_thinking: "high",
        models: ["zombie-model", "sonnet"],
      },
    ];
    const forceMerged = mergeDiscoveredWorkers(existingWithPrefs, workers, { force: true });
    const updatedClaude = forceMerged.workers.find((w) => w.key === "claude");
    assert.ok(updatedClaude.command.includes("{thinking_args}"));
    assert.equal(updatedClaude.default_model, "");
    assert.equal(updatedClaude.default_thinking, "");
    assert.equal(updatedClaude.models.includes("zombie-model"), false);
    assert.deepEqual(updatedClaude.models, ["claude-sonnet-4-6", "sonnet", "opus", "haiku"]);

    // P2 回归：detectDefaultModel 过滤非法/注入型模型名
    fs.writeFileSync(path.join(homeDir, ".claude", "settings.json"), JSON.stringify({ model: "--evil-flag" }));
    assert.equal(detectDefaultModel("claude", homeDir), "");
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("receipt.mjs: {thinking_args} 渲染、老模板无占位符兼容、模型防注入与 actualModel 提取", () => {
  // 1) 新模板含 {thinking_args}
  const codexWorker = discoverLocalWorkers({ whichFn: (b) => (b === "codex" ? "/mock/codex" : null) })[0];
  const codexCmd = renderWorkerCommand({
    worker: codexWorker,
    prompt: "fix bug",
    model: "gpt-5.3-codex",
    thinkingLevel: "max",
  });
  assert.ok(codexCmd.includes(`-m ${shellQuote("gpt-5.3-codex")}`));
  assert.ok(codexCmd.includes(`-c model_reasoning_effort=${shellQuote("max")}`));

  // agy 保持 -p {prompt} 在末尾
  const agyWorker = discoverLocalWorkers({ whichFn: (b) => (b === "agy" ? "/mock/agy" : null) })[0];
  const agyCmd = renderWorkerCommand({
    worker: agyWorker,
    prompt: "hello",
    thinkingLevel: "high",
  });
  assert.ok(agyCmd.includes(`--effort ${shellQuote("high")}`));
  assert.ok(agyCmd.endsWith(`-p ${shellQuote("hello")}`));

  // 2) 老版本 workers.json 模板不含 {thinking_args} 且不含 worker.thinking：通过 platform/key 兜底且紧跟 {model_args}；
  // 且 SSOT 下绝不回退读 worker.default_model / worker.default_thinking
  const legacyClaude = {
    key: "claude",
    platform: "claude-code",
    model_flag: "--model",
    default_model: "zombie-default",
    default_thinking: "medium",
    command: "/usr/local/bin/claude -p --output-format json {model_args} {prompt}",
  };
  const legacyWithModel = renderWorkerCommand({
    worker: legacyClaude,
    prompt: "hi",
    model: "sonnet",
    thinkingLevel: "medium",
  });
  assert.equal(
    legacyWithModel,
    `/usr/local/bin/claude -p --output-format json --model ${shellQuote("sonnet")} --effort ${shellQuote("medium")} ${shellQuote("hi")}`
  );
  const legacyNoFallback = renderWorkerCommand({
    worker: legacyClaude,
    prompt: "hi",
  });
  assert.equal(
    legacyNoFallback,
    `/usr/local/bin/claude -p --output-format json ${shellQuote("hi")}`
  );
  const legacyNoModel = renderWorkerCommand({
    worker: legacyClaude,
    prompt: "hi",
    thinkingLevel: "high",
  });
  assert.equal(
    legacyNoModel,
    `/usr/local/bin/claude -p --output-format json --effort ${shellQuote("high")} ${shellQuote("hi")}`
  );

  // prompt 中包含占位符字面量时不得被二次替换
  const literalCmd = renderWorkerCommand({
    worker: legacyClaude,
    prompt: "check {model_args} and {thinking_args}",
    thinkingLevel: "low",
  });
  assert.ok(literalCmd.includes(shellQuote("check {model_args} and {thinking_args}")));

  // P1-4 回归：老版本 Amp resume 既无 {thinking_args} 也无 {model_args}，将 --effort 插在 -x {prompt} 之前
  const legacyAmp = {
    key: "amp",
    platform: "amp",
    model_flag: "--model",
    command: "/usr/local/bin/amp --dangerously-allow-all --stream-json {model_args} -x {prompt}",
    resume_command: "/usr/local/bin/amp threads continue {session} --dangerously-allow-all --stream-json -x {prompt}",
  };
  const legacyAmpResume = renderWorkerCommand({
    worker: legacyAmp,
    prompt: "continue work",
    sessionId: "thr_123",
    thinkingLevel: "high",
  });
  assert.equal(
    legacyAmpResume,
    `/usr/local/bin/amp threads continue ${shellQuote("thr_123")} --dangerously-allow-all --stream-json --effort ${shellQuote("high")} -x ${shellQuote("continue work")}`
  );

  // 老模板无 {thinking_args} 无 {model_args} 且含 -p {prompt} 时插在 -p 之前；独立 {prompt} 时插在 {prompt} 之前
  const legacyPiFlag = renderWorkerCommand({
    worker: { key: "pi", platform: "pi", command: "/usr/local/bin/pi -p {prompt}" },
    prompt: "run",
    thinkingLevel: "low",
  });
  assert.equal(
    legacyPiFlag,
    `/usr/local/bin/pi --thinking ${shellQuote("low")} -p ${shellQuote("run")}`
  );
  const legacyStandaloneCmd = renderWorkerCommand({
    worker: { key: "codex", platform: "codex", command: "/usr/local/bin/codex exec {prompt}" },
    prompt: "run",
    thinkingLevel: "high",
  });
  assert.equal(
    legacyStandaloneCmd,
    `/usr/local/bin/codex exec -c model_reasoning_effort=${shellQuote("high")} ${shellQuote("run")}`
  );

  // 3) 非法模型输入阻断 CLI flag / 换行注入
  assert.throws(
    () => renderWorkerCommand({ worker: legacyClaude, prompt: "hi", model: "--dangerously-skip" }),
    (err) => err.code === "invalid_model" && err.status === 400
  );
  assert.throws(
    () => renderWorkerCommand({ worker: legacyClaude, prompt: "hi", model: "sonnet\nrm -rf /" }),
    (err) => err.code === "invalid_model"
  );
  // SSOT：renderWorkerCommand 忽略 worker.default_model，传空 model 时不会触发注入校验
  const ignoredDefaultCmd = renderWorkerCommand({ worker: { ...legacyClaude, default_model: "-evil" }, prompt: "hi" });
  assert.equal(ignoredDefaultCmd.includes("-evil"), false);

  // 4) parseCliOutput 提取 actualModel（单对象、事件流最后一次出现、数组事件与空值兜底）
  const singleJson = parseCliOutput(JSON.stringify({ result: "ok", session_id: "s1", model: "claude-sonnet-4-5" }));
  assert.equal(singleJson.actualModel, "claude-sonnet-4-5");
  assert.equal(singleJson.text, "ok");

  const streamJsonl = parseCliOutput(
    [
      JSON.stringify({ type: "system", session_id: "s2", model: "claude-haiku-4-5" }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", model: "claude-opus-4-5", content: "hi" } }),
      JSON.stringify({ type: "result", result: "done", session_id: "s2" }),
    ].join("\n")
  );
  assert.equal(streamJsonl.actualModel, "claude-opus-4-5");
  assert.equal(streamJsonl.text, "done");

  const arrayEvents = parseCliOutput(
    JSON.stringify([
      { type: "message", role: "assistant", model: "hunyuan-t1", content: "step" },
      { type: "result", result: "ok", session_id: "cb_1" },
    ])
  );
  assert.equal(arrayEvents.actualModel, "hunyuan-t1");

  assert.equal(parseCliOutput("").actualModel, "");
  assert.equal(parseCliOutput("plain text output").actualModel, "");
});

test("store schema & HubStore: 老库幂等迁移、Agent/Task 新字段读写与 syncDeviceWorkers", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-store-mig-"));
  const dbPath = path.join(dir, "hub.db");
  try {
    // 1) 创建不包含新列的老库并写入存量记录
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL DEFAULT '', os_info TEXT NOT NULL DEFAULT '', transport TEXT NOT NULL DEFAULT 'longpoll', poll_interval_min INTEGER NOT NULL DEFAULT 5, max_concurrent INTEGER NOT NULL DEFAULT 4, summary TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', token_hash TEXT, token_prefix TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, last_seen_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE agents (id TEXT PRIMARY KEY, kind TEXT NOT NULL, device_id TEXT, worker_key TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'worker', platform TEXT NOT NULL DEFAULT 'generic', summary TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', skills_json TEXT NOT NULL DEFAULT '[]', tools_json TEXT NOT NULL DEFAULT '[]', models_json TEXT NOT NULL DEFAULT '[]', default_model TEXT NOT NULL DEFAULT '', approval_policy TEXT NOT NULL DEFAULT 'never', transport TEXT NOT NULL DEFAULT 'poll', poll_interval_min INTEGER NOT NULL DEFAULT 5, webhook_url TEXT NOT NULL DEFAULT '', webhook_secret TEXT NOT NULL DEFAULT '', webhook_header TEXT NOT NULL DEFAULT 'X-A2A-Signature', token_hash TEXT, token_prefix TEXT NOT NULL DEFAULT '', scopes_json TEXT NOT NULL DEFAULT '[]', metadata_json TEXT NOT NULL DEFAULT '{}', enabled INTEGER NOT NULL DEFAULT 1, last_seen_at INTEGER, active_task_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, context_id TEXT NOT NULL, parent_task_id TEXT, run_id TEXT, step_index INTEGER, from_node TEXT NOT NULL, to_agent_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', input_text TEXT NOT NULL DEFAULT '', params_json TEXT NOT NULL DEFAULT '{}', attachments_json TEXT NOT NULL DEFAULT '[]', model TEXT NOT NULL DEFAULT '', state TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 5, source TEXT NOT NULL DEFAULT 'direct', schedule_id TEXT, progress_json TEXT NOT NULL DEFAULT '{}', receipt_json TEXT, error_message TEXT, retry_count INTEGER NOT NULL DEFAULT 0, max_retries INTEGER NOT NULL DEFAULT 2, timeout_sec INTEGER NOT NULL DEFAULT 600, claimed_by TEXT, claimed_at INTEGER, lease_until INTEGER, leader_notified INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER, resolved_at INTEGER, changed_seq INTEGER NOT NULL DEFAULT 0);
      INSERT INTO agents (id, kind, name, default_model, created_at, updated_at) VALUES ('legacy-ag', 'cloud', 'Legacy', 'sonnet', 1000, 1000);
      INSERT INTO tasks (id, context_id, from_node, to_agent_id, title, state, created_at, updated_at, changed_seq) VALUES ('tsk_legacy', 'ctx_1', 'owner', 'legacy-ag', 'Old', 'completed', 1000, 1000, 1);
    `);
    rawDb.close();

    const store = new HubStore(dbPath);
    // 再次执行迁移应完全幂等
    applyAgentMigrations(store.db);
    applyTaskMigrations(store.db);

    const legacyAg = store.getAgent("legacy-ag");
    assert.equal(legacyAg.default_model, "sonnet");
    assert.equal(legacyAg.detected_model, "");
    assert.equal(legacyAg.default_thinking, "");
    assert.deepEqual(legacyAg.thinking_levels, []);

    const legacyTask = store.getTask("tsk_legacy");
    assert.equal(legacyTask.thinking_level, "");

    // 2) createAgent / updateAgent 读写新字段，无变更不自增 seq
    const { agent: created } = store.createAgent({
      id: "cloud-claude",
      name: "Cloud Claude",
      default_model: "",
      detected_model: "claude-sonnet-4-6",
      default_thinking: "HIGH",
      thinking_levels: ["low", "medium", "high", "xhigh", "low"],
    });
    assert.equal(created.detected_model, "claude-sonnet-4-6");
    assert.equal(created.default_thinking, "HIGH");
    assert.deepEqual(created.thinking_levels, ["low", "medium", "high", "xhigh"]);

    const seqBeforeNoop = store.currentSeq();
    store.updateAgent("cloud-claude", {
      detected_model: "claude-sonnet-4-6",
      default_thinking: "HIGH",
      thinking_levels: ["low", "medium", "high", "xhigh"],
    });
    assert.equal(store.currentSeq(), seqBeforeNoop);

    const updated = store.updateAgent("cloud-claude", {
      default_thinking: "",
      detected_model: "opus",
    });
    assert.equal(updated.default_thinking, "");
    assert.equal(updated.detected_model, "opus");
    assert.ok(store.currentSeq() > seqBeforeNoop);
    const updatedAuto = store.updateAgent("cloud-claude", { default_thinking: "auto" });
    assert.equal(updatedAuto.default_thinking, "auto");
    store.updateAgent("cloud-claude", { default_thinking: "" });

    // 3) syncDeviceWorkers SSOT 边界：新建 device-worker 时 default_model / default_thinking 恒为 ""，更新时绝不覆盖中台偏好
    store.upsertDevice({ id: "mbp", name: "MBP" });
    const codexCard = [
      { id: "gpt-5.3-codex", thinking_values: ["low", "medium", "high", "xhigh"] },
      { id: "o3", thinking_values: ["low", "medium", "high", "xhigh"] },
    ];
    store.syncDeviceWorkers("mbp", [
      {
        key: "codex",
        name: "Codex",
        default_model: "should-be-ignored",
        detected_model: "gpt-5.3-codex",
        default_thinking: "medium",
        detected_thinking: "medium",
        thinking_levels: ["low", "medium", "high", "max"],
        capability_card_included: true,
        model_catalog: codexCard,
      },
    ]);
    const synced1 = store.getAgent("mbp--codex");
    assert.equal(synced1.default_model, "");
    assert.equal(synced1.detected_model, "gpt-5.3-codex");
    assert.equal(synced1.default_thinking, "");
    assert.equal(synced1.metadata?.detected_thinking, undefined);
    assert.deepEqual(synced1.models, ["gpt-5.3-codex", "o3"]);
    assert.deepEqual(synced1.thinking_levels, ["low", "medium", "high", "xhigh"]);

    // 后续同步不带能力卡时，保留上一张卡，且不自增 seq
    const seqBeforeIdem = store.currentSeq();
    store.syncDeviceWorkers("mbp", [
      { key: "codex", name: "Codex" },
    ]);
    const synced2 = store.getAgent("mbp--codex");
    assert.equal(synced2.detected_model, "gpt-5.3-codex");
    assert.equal(synced2.default_thinking, "");
    assert.equal(synced2.metadata?.detected_thinking, undefined);
    assert.deepEqual(synced2.thinking_levels, ["low", "medium", "high", "xhigh"]);
    assert.equal(store.currentSeq(), seqBeforeIdem);

    // 机主在中台选定了默认模型/思考等级后，远端设备重扫传回任意值均不得覆盖中台偏好
    store.updateAgent("mbp--codex", { default_model: "o3", default_thinking: "high" });
    store.syncDeviceWorkers("mbp", [
      {
        key: "codex",
        name: "Codex",
        default_model: "gpt-5.3-codex",
        detected_model: "gpt-5.3-codex",
        default_thinking: "low",
        capability_card_included: true,
        model_catalog: codexCard,
      },
    ]);
    const syncedPreserved = store.getAgent("mbp--codex");
    assert.equal(syncedPreserved.default_model, "o3");
    assert.equal(syncedPreserved.default_thinking, "high");

    // 机主特意在中台清空为 "" 后，设备再次上报也不得重新写回
    store.updateAgent("mbp--codex", { default_model: "", default_thinking: "" });
    store.syncDeviceWorkers("mbp", [
      {
        key: "codex",
        name: "Codex",
        default_model: "gpt-5.3-codex",
        detected_model: "gpt-5.3-codex",
        default_thinking: "max",
        capability_card_included: true,
        model_catalog: codexCard,
      },
    ]);
    const syncedCleared = store.getAgent("mbp--codex");
    assert.equal(syncedCleared.default_model, "");
    assert.equal(syncedCleared.default_thinking, "");

    // 4) tasks.thinking_level 序列化与 summaryOnly 查询
    store.db.prepare(`
      INSERT INTO tasks (
        id, context_id, from_node, to_agent_id, title, model, thinking_level,
        state, created_at, updated_at, changed_seq
      ) VALUES ('tsk_think', 'ctx_2', 'owner', 'mbp--codex', 'Think Task', 'gpt-5.3-codex', 'high', 'submitted', 2000, 2000, 2)
    `).run();
    const fullTask = store.getTask("tsk_think");
    assert.equal(fullTask.thinking_level, "high");
    const summaryList = store.listTasks({ context_id: "ctx_2", summaryOnly: true });
    assert.equal(summaryList.length, 1);
    assert.equal(summaryList[0].thinking_level, "high");

    assert.equal(serializeAgent(null), null);
    assert.equal(serializeTask(null), null);
    assert.equal(serializeTaskSummary(null), null);

    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
