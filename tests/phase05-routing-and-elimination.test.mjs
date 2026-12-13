import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { isLoopbackHubUrl, shouldReexecWithProxy } from "../src/cli/flags.mjs";
import { saveConfigJson } from "../src/core/config.mjs";
import { CoordinatorService } from "../src/core/coordinator-service.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import {
  BUILTIN_PLAYBOOKS,
  evaluateGateRule,
  normalizeGateRule,
  suggestAgentsForPlaybook,
} from "../src/core/playbooks.mjs";
import {
  CapabilityTelemetry,
  classifyTaskCategory,
  computeGoalEfficiencyMetrics,
} from "../src/core/telemetry.mjs";
import { formatAgentsPublicList } from "../src/server/state-views.mjs";

const execFileAsync = promisify(execFile);
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AH_BIN = path.join(ROOT_DIR, "bin", "ah.mjs");

async function makeTempHub(prefix = "ah-p5-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: { AH_API_TOKEN: "tok_owner_p5" },
  });
  const owner = {
    async request(method, reqPath, body) {
      const resp = await fetch(`${rt.url}${reqPath}`, {
        method,
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer tok_owner_p5",
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        const err = new Error(json?.message || `HTTP ${resp.status}`);
        err.status = resp.status;
        err.code = json?.error;
        throw err;
      }
      return json;
    },
    get(p) { return this.request("GET", p); },
    post(p, b) { return this.request("POST", p, b); },
    patch(p, b) { return this.request("PATCH", p, b); },
  };
  return { dir, rt, owner };
}

test("5.1 CLI 加速与 ah agents list 能力/队列/遥测完整可见", async () => {
  // 1) 静态依赖断言：inbox.mjs 不得导入 task-service.mjs，必须从 task-present.mjs 导入 normalizeFlowAction
  const inboxSource = fs.readFileSync(path.join(ROOT_DIR, "src", "client", "inbox.mjs"), "utf8");
  assert.equal(/task-service\.mjs/.test(inboxSource), false, "inbox.mjs 不得再导入重型 task-service.mjs");
  assert.match(inboxSource, /import\s*\{\s*normalizeFlowAction\s*\}\s*from\s*["']\.\.\/core\/task-present\.mjs["']/);

  // 2) isLoopbackHubUrl 与 shouldReexecWithProxy 矩阵
  assert.equal(isLoopbackHubUrl("http://127.0.0.1:8787"), true);
  assert.equal(isLoopbackHubUrl("https://localhost:8787/api"), true);
  assert.equal(isLoopbackHubUrl("http://[::1]:8787"), true);
  assert.equal(isLoopbackHubUrl("::1"), true);
  assert.equal(isLoopbackHubUrl("[::1]"), true);
  assert.equal(isLoopbackHubUrl("https://hub.example.com"), false);
  assert.equal(isLoopbackHubUrl("http://10.0.0.2:8787"), false);
  assert.equal(isLoopbackHubUrl(""), false);

  const proxyEnv = { HTTPS_PROXY: "http://127.0.0.1:7890" };
  assert.equal(shouldReexecWithProxy({ cmd: "agents", hubUrl: "http://127.0.0.1:8787", env: proxyEnv }), false);
  assert.equal(shouldReexecWithProxy({ cmd: "task", hubUrl: "http://localhost:8787", env: proxyEnv }), false);
  assert.equal(shouldReexecWithProxy({ cmd: "workflow", hubUrl: "http://[::1]:8787", env: proxyEnv }), false);
  assert.equal(shouldReexecWithProxy({ cmd: "doctor", hubUrl: "http://127.0.0.1:8787", env: proxyEnv }), false);
  assert.equal(shouldReexecWithProxy({ cmd: "agents", hubUrl: "https://hub.example.com", env: proxyEnv }), true);
  assert.equal(shouldReexecWithProxy({ cmd: "daemon", hubUrl: "http://127.0.0.1:8787", env: proxyEnv }), true);
  assert.equal(shouldReexecWithProxy({ cmd: "up", hubUrl: "http://127.0.0.1:8787", env: proxyEnv }), true);
  assert.equal(shouldReexecWithProxy({ cmd: "expose", hubUrl: "http://127.0.0.1:8787", env: proxyEnv }), true);
  assert.equal(shouldReexecWithProxy({ cmd: "update", hubUrl: "http://127.0.0.1:8787", env: proxyEnv }), true);
  assert.equal(shouldReexecWithProxy({ cmd: "workers", hubUrl: "https://hub.example.com", env: proxyEnv }), false);
  assert.equal(
    shouldReexecWithProxy({ cmd: "up", hubUrl: "", env: { ...proxyEnv, NODE_USE_ENV_PROXY: "1" } }),
    false
  );

  // 3) 真实 ah agents list 端到端测试（故意注入死代理地址证明本地回环跳过代理重拉起可直连）
  const { dir, rt, owner } = await makeTempHub("ah-p5-cli-");
  const cliCfgDir = path.join(dir, "cli-cfg");
  fs.mkdirSync(cliCfgDir, { recursive: true });
  try {
    saveConfigJson(cliCfgDir, { mode: "device", hubUrl: rt.url });

    rt.store.upsertDevice({ id: "dev-cli", name: "MacMini", max_concurrent: 4, issueToken: false });
    rt.store.syncDeviceWorkers("dev-cli", [
      {
        key: "codex",
        name: "Codex CLI",
        platform: "codex-cli",
        default_model: "gpt-5",
        detected_model: "gpt-5",
        default_thinking: "high",
        thinking_levels: ["low", "medium", "high"],
        workspaces: ["ws-1", "ws-2", "ws-3", "ws-4", "ws-5", "ws-6", "ws-7"],
        enabled: true,
      },
      {
        key: "paused",
        name: "Paused Worker",
        platform: "generic",
        enabled: false,
      },
    ]);
    rt.store.touchDeviceSeen("dev-cli");
    rt.store.touchAgentSeen("dev-cli--codex");
    const tQueued = (await owner.post("/api/v1/tasks", {
      to: "dev-cli--codex",
      title: "queued item",
      input_text: "implement api",
      params: { task_category: "coding" },
    })).tasks[0];
    assert.ok(tQueued.id);

    // 写入 3 条 coding 终态任务触发类别遥测
    for (let i = 0; i < 3; i++) {
      const t = (await owner.post("/api/v1/tasks", {
        to: "dev-cli--codex",
        title: `coding-${i}`,
        input_text: "fix bug",
        max_retries: 0,
        params: { task_category: "coding" },
      })).tasks[0];
      const claimed = rt.taskService.claimTaskById(t.id, { claimant: "dev-cli--codex" });
      rt.taskService.fail(t.id, { actorId: "dev-cli--codex", claimToken: claimed.claim_token, error: "boom", retryable: false });
    }
    // 随后同步阻塞约束、能力卡思考档位与启动命令异常，并通过 owner 设置默认模型，验证 ah agents list 完整展示
    rt.store.syncDeviceWorkers("dev-cli", [
      {
        key: "codex",
        name: "Codex CLI",
        platform: "codex-cli",
        model_catalog: [{ id: "gpt-5", thinking_values: ["low", "medium", "high"] }],
        detected_model: "gpt-5",
        workspaces: ["ws-1", "ws-2", "ws-3", "ws-4", "ws-5", "ws-6", "ws-7"],
        constraints: [{ severity: "blocking", code: "no_docker", message: "Docker daemon offline" }],
        metadata: { command_error: "codex binary missing" },
        enabled: true,
      },
      {
        key: "claude",
        name: "Claude Online",
        platform: "claude-code",
        enabled: true,
      },
      {
        key: "paused",
        name: "Paused Worker",
        platform: "generic",
        enabled: false,
      },
    ]);
    await owner.patch("/api/v1/agents/dev-cli--codex", { default_model: "gpt-5", default_thinking: "high" });
    rt.store.touchDeviceSeen("dev-cli");
    rt.store.touchAgentSeen("dev-cli--codex");
    rt.store.touchAgentSeen("dev-cli--claude");

    const childEnv = {
      ...process.env,
      HTTPS_PROXY: "http://127.0.0.1:9",
      HTTP_PROXY: "http://127.0.0.1:9",
      NODE_USE_ENV_PROXY: "",
      __AH_PROXY_REEXEC: "",
      AH_API_TOKEN: "tok_owner_p5",
    };

    // --json + --enabled + --online
    const jsonRes = await execFileAsync(
      process.execPath,
      [AH_BIN, "agents", "list", "--config", cliCfgDir, "--enabled", "--online", "--json"],
      { env: childEnv }
    );
    const parsed = JSON.parse(jsonRes.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.count, 1);
    assert.equal(parsed.agents[0].id, "dev-cli--claude");

    // --json 全量列表校验类别遥测
    const allJsonRes = await execFileAsync(
      process.execPath,
      [AH_BIN, "agents", "list", "--config", cliCfgDir, "--json"],
      { env: childEnv }
    );
    const allParsed = JSON.parse(allJsonRes.stdout);
    assert.equal(allParsed.agents.find((a) => a.id === "dev-cli--codex").telemetry.by_category.coding.health_status, "degraded");

    // 文本模式 + --category coding
    const textRes = await execFileAsync(
      process.execPath,
      [AH_BIN, "agents", "list", "--config", cliCfgDir, "--category", "coding"],
      { env: childEnv }
    );
    const out = textRes.stdout;
    assert.match(out, /dev-cli--codex/);
    assert.match(out, /dev-cli--claude/);
    assert.match(out, /ONLINE/);
    assert.match(out, /ERROR/);
    assert.match(out, /PAUSED/);
    assert.match(out, /模型:\s*gpt-5/);
    assert.match(out, /思考:.*默认=high/);
    assert.match(out, /ws-1, ws-2, ws-3, ws-4, ws-5, ws-6 等共7个/);
    assert.match(out, /队列:\s*1\s*\(设备并发\s*0\/4\)/);
    assert.match(out, /实测\[coding\]:\s*成功率0%\/p50=.*\(n=3\)\s*⚠️ degraded/);
    assert.match(out, /阻断约束:\s*Docker daemon offline/);
    assert.match(out, /\[异常:\s*codex binary missing\]/);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("5.2 CapabilityTelemetry 三维分桶、actual_model 回补与选路接线", async () => {
  // 1) classifyTaskCategory 规则与优先级验证
  assert.equal(classifyTaskCategory({ params: { task_category: "browser" }, title: "fix code" }), "browser");
  assert.equal(classifyTaskCategory({ params_json: JSON.stringify({ category: "research" }) }), "research");
  assert.equal(classifyTaskCategory({ step_key: "code" }), "coding");
  assert.equal(classifyTaskCategory({ params: { step_key: "verify" } }), "review");
  assert.equal(classifyTaskCategory({ params: { step_key: "gather" } }), "research");
  assert.equal(classifyTaskCategory({ title: "打开浏览器网页截图" }), "browser");
  assert.equal(classifyTaskCategory({ title: "code review for auth" }), "review");
  assert.equal(classifyTaskCategory({ title: "hello", workspace: "my-repo" }), "coding");
  assert.equal(classifyTaskCategory({ title: "research", params: { isolation: "worktree" } }), "coding");
  assert.equal(classifyTaskCategory({ title: "竞品调研报告", input_text: "搜集行业资料" }), "research");
  assert.equal(classifyTaskCategory({ title: "检查状态", input_text: "ping health" }), "quick");
  assert.equal(classifyTaskCategory({ title: "随便聊聊", input_text: "今天天气怎么样" }), "general");

  // 2) 同一 Agent 在 quick 100% 成功而在 coding 连败 3 次退化，且支持 actual_model 回补与 warmup 持久化一致
  const { dir, rt, owner } = await makeTempHub("ah-p5-tel-");
  try {
    rt.store.createAgent({ id: "leader-p5", name: "Leader", role: "leader", kind: "independent" });
    rt.store.createAgent({ id: "w-split", name: "Split Worker", role: "worker", kind: "independent" });
    rt.store.createAgent({ id: "w-coder", name: "Coder Worker", role: "worker", kind: "independent", default_model: "m-pro" });
    rt.store.touchAgentSeen("leader-p5");
    rt.store.touchAgentSeen("w-split");
    rt.store.touchAgentSeen("w-coder");

    // w-split: 3 次 coding 失败（model 留空，靠 receipt.meta.actual_model 回补）
    for (let i = 0; i < 3; i++) {
      const t = (await owner.post("/api/v1/tasks", {
        to: "w-split",
        title: `coding-fail-${i}`,
        input_text: "implement module",
        max_retries: 0,
        params: { task_category: "coding" },
      })).tasks[0];
      const claimed = rt.taskService.claimTaskById(t.id, { claimant: "w-split" });
      rt.taskService.fail(t.id, {
        actorId: "w-split",
        claimToken: claimed.claim_token,
        error: "compile error",
        retryable: false,
      });
    }
    // w-split: 3 次 quick 成功（model 留空，回执里带 receipt.meta.actual_model = "gpt-mini"）
    for (let i = 0; i < 3; i++) {
      const t = (await owner.post("/api/v1/tasks", {
        to: "w-split",
        title: `check-${i}`,
        input_text: "检查状态",
        params: { task_category: "quick" },
      })).tasks[0];
      const claimed = rt.taskService.claimTaskById(t.id, { claimant: "w-split" });
      rt.taskService.complete(t.id, {
        actorId: "w-split",
        claimToken: claimed.claim_token,
        summary: "ok",
        text: "healthy",
        meta: { actual_model: "gpt-mini" },
      });
    }
    // w-split: 仅 1 条 research 样本（低样本 < 3 应回退全局）
    {
      const t = (await owner.post("/api/v1/tasks", {
        to: "w-split",
        title: "res-1",
        input_text: "调研资料",
        params: { task_category: "research" },
      })).tasks[0];
      const claimed = rt.taskService.claimTaskById(t.id, { claimant: "w-split" });
      rt.taskService.complete(t.id, {
        actorId: "w-split",
        claimToken: claimed.claim_token,
        summary: "done",
        text: "report",
      });
    }

    // w-coder: 3 次 coding 成功
    for (let i = 0; i < 3; i++) {
      const t = (await owner.post("/api/v1/tasks", {
        to: "w-coder",
        title: `code-ok-${i}`,
        input_text: "实现接口",
        params: { task_category: "coding" },
      })).tasks[0];
      const claimed = rt.taskService.claimTaskById(t.id, { claimant: "w-coder" });
      rt.taskService.complete(t.id, {
        actorId: "w-coder",
        claimToken: claimed.claim_token,
        summary: "ok",
        text: "implemented",
        meta: { actual_model: "claude-sonnet" },
      });
    }

    // 验证实时遥测与 warmup() 冷预热完全一致
    for (const tel of [rt.telemetry, (() => { const c = new CapabilityTelemetry(); c.warmup(rt.store); return c; })()]) {
      const codingTel = tel.resolveRoutingTelemetry("w-split", { category: "coding", minSamples: 3 });
      assert.equal(codingTel.scope, "category");
      assert.equal(codingTel.health_status, "degraded");
      assert.equal(codingTel.success_rate, 0);

      const quickTel = tel.resolveRoutingTelemetry("w-split", { category: "quick", minSamples: 3 });
      assert.equal(quickTel.scope, "category");
      assert.equal(quickTel.health_status, "healthy");
      assert.equal(quickTel.success_rate, 1);

      const quickModelTel = tel.resolveRoutingTelemetry("w-split", {
        category: "quick",
        model: "gpt-mini",
        minSamples: 3,
      });
      assert.equal(quickModelTel.scope, "category_model");
      assert.equal(quickModelTel.sample_count, 3);
      assert.equal(quickModelTel.success_rate, 1);

      const lowSampleFallback = tel.resolveRoutingTelemetry("w-split", { category: "research", minSamples: 3 });
      assert.equal(lowSampleFallback.scope, "agent", "低样本 < 3 应平滑回退全局 agent 维度");
    }

    // 给 w-coder 挂 1 条 queued 任务测试队列负载展示
    await owner.post("/api/v1/tasks", {
      to: "w-coder",
      title: "queued coding",
      input_text: "fix typo",
    });

    // 验证 formatAgentsPublicList 与 /api/v1/state 暴露 by_category
    const pubList = formatAgentsPublicList(
      { store: rt.store, broker: rt.broker, hubDeviceId: "", telemetry: rt.telemetry },
      { kind: "owner", id: "owner" }
    );
    const pubSplit = pubList.find((a) => a.id === "w-split");
    assert.equal(pubSplit.telemetry.by_category.coding.health_status, "degraded");
    assert.equal(pubSplit.telemetry.by_category.quick.health_status, "healthy");
    const stateRes = await owner.get("/api/v1/state");
    assert.equal(stateRes.agents.find((a) => a.id === "w-split").telemetry.by_category.coding.health_status, "degraded");

    // 验证 Coordinator 指引按 coding 类别展示实测与退化预警、以及队列负载
    const coordSvc = new CoordinatorService(rt.store, rt.taskService, { broker: rt.broker });
    const guide = coordSvc.buildRoundGuidance({
      taskId: "tsk_coord_coding",
      contextId: "ctx_coord_coding",
      coordinatorAgentId: "leader-p5",
      round: 1,
      maxRounds: 4,
      totalSubtasks: 0,
      maxSubtasks: 8,
      taskCategory: "coding",
    });
    assert.match(guide, /实测\[coding\]: 成功率0%\/p50=.*\/p95=.* \(n=3\) ⚠️ degraded/);
    assert.match(guide, /实测\[coding\]: 成功率100%\/p50=.*\/p95=.* \(n=3\)/);
    assert.match(guide, /队列:\s*1/);

    // 验证 suggestAgentsForPlaybook 避开类别退化的 w-split（尽管全局上 w-split 刚跑了 4 次成功看似 healthy！）
    const featureDev = BUILTIN_PLAYBOOKS.find((p) => p.id === "feature-dev");
    const suggested = suggestAgentsForPlaybook(featureDev, [
      { ...pubSplit, online: true, enabled: true, created_at: 100 },
      { ...pubList.find((a) => a.id === "w-coder"), online: true, enabled: true, created_at: 200, queue_depth: 0 },
    ]);
    assert.deepEqual(suggested.code, ["w-coder"], "Playbook coding 步应避开 coding 类别退化的 w-split");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("5.3 确定性 DAG + gate_rule 消灭非必要 LLM 唤醒与安全/分支回归", async () => {
  // 1) 原型链污染路径与非法门控规则拦截（400 invalid_gate_rule）
  const badRules = [
    null,
    "not-an-object",
    { field: "__proto__.polluted", op: "truthy" },
    { field: "a.constructor.prototype", op: "truthy" },
    { field: "a.b.c.d.e.f.g.h.i", op: "eq", value: 1 }, // >8 层
    { field: "a..b", op: "eq", value: 1 },
    { field: "bad$char", op: "eq", value: 1 },
    { field: "new_count", op: "eval", value: 1 },
    { field: "new_count", op: "gt", value: "not-a-number" },
    { source: "env", field: "PATH", op: "non_empty" },
    { field: "new_count", op: "gt", value: 0, mode: "xor" },
    { field: "new_count", op: "gt", value: 0, on_false: "ignore" },
    { field: "new_count", op: "gt", value: 0, command: "rm -rf /" },
  ];
  for (const bad of badRules) {
    assert.throws(
      () => normalizeGateRule(bad),
      (err) => err.statusCode === 400 && err.code === "invalid_gate_rule",
      `应拦截非法 gate_rule: ${JSON.stringify(bad)}`
    );
  }

  // 2) mode: "all" vs "any" 与 text / contains / not_contains 谓词验证
  const ruleAny = normalizeGateRule({ field: "items.length", op: "gt", value: 0, mode: "any" });
  const ruleAll = normalizeGateRule({ field: "items.length", op: "gt", value: 0, mode: "all" });
  const twoTasks = [
    { id: "t1", receipt: { data: { items: ["a"] } } },
    { id: "t2", receipt: { data: { items: [] } } },
  ];
  assert.equal(evaluateGateRule(ruleAny, twoTasks).passed, true);
  assert.equal(evaluateGateRule(ruleAll, twoTasks).passed, false);
  assert.equal(
    evaluateGateRule({ source: "text", op: "contains", value: "ALERT" }, [{ id: "t3", receipt: { text: "ok [ALERT]" } }]).passed,
    true
  );
  assert.equal(
    evaluateGateRule({ field: "errors", op: "not_contains", value: "fatal" }, [{ id: "t4", receipt: { data: { errors: ["warn"] } } }]).passed,
    true
  );

  // 3) 10 轮高频巡检定量评估：8 轮 new_count:0 早退 + 2 轮 new_count:3 触发汇总，总调用 20 -> 12（省 80% 下游唤醒）
  const { dir, rt, owner } = await makeTempHub("ah-p5-gate-");
  try {
    rt.store.createAgent({ id: "scout", name: "Scout", role: "worker", kind: "independent" });
    rt.store.createAgent({ id: "muse", name: "Muse", role: "leader", kind: "independent" });
    rt.store.createAgent({ id: "branch-b", name: "BranchB", role: "worker", kind: "independent" });
    rt.store.createAgent({ id: "branch-d", name: "BranchD", role: "worker", kind: "independent" });

    // 先测非法 gate_rule 在 WorkflowService 与 ScheduleService 均返回 400
    assert.throws(
      () =>
        rt.workflowService.startRun({
          goalText: "bad gate",
          steps: [
            { name: "s1", agents: ["scout"], gate_rule: { field: "__proto__.polluted", op: "truthy" } },
            { name: "s2", agents: ["muse"] },
          ],
          actor: { kind: "owner", id: "owner" },
        }),
      (err) => err.statusCode === 400 && err.code === "invalid_gate_rule"
    );
    assert.throws(
      () =>
        rt.schedules.upsertForAgent(
          "__hub__",
          "bad-gate-sch",
          {
            driver: "hub",
            name: "bad",
            every: "1h",
            task_template: {
              steps: [
                { name: "s1", agents: ["scout"], gate_rule: { field: "constructor.prototype", op: "truthy" } },
                { name: "s2", agents: ["muse"] },
              ],
            },
          },
          { actor: { kind: "owner", id: "owner" } }
        ),
      (err) => err.statusCode === 400 && err.code === "invalid_gate_rule"
    );

    // 创建一个带 gate_rule 的中台定时巡检，并在前 8 轮通过 ScheduleService / WorkflowService 混合执行
    const schRes = rt.schedules.upsertForAgent(
      "__hub__",
      "patrol-1",
      {
        driver: "hub",
        name: "巡检",
        every: "1h",
        task_template: {
          input_text: "检查新告警",
          steps: [
            {
              name: "拉取增量",
              agents: ["scout"],
              instruction: "拉取数据并汇报 new_count",
              gate_rule: { source: "data", field: "new_count", op: "gt", value: 0, on_false: "stop" },
            },
          ],
          summarize_by: "muse",
          summarize_prompt: "汇总新告警",
        },
      },
      { actor: { kind: "owner", id: "owner" } }
    );
    assert.equal(schRes.schedule.task_template.steps[0].gate_rule.op, "gt");

    const evalTasks = [];
    const evalRuns = [];
    for (let round = 0; round < 10; round++) {
      const hasNew = round === 2 || round === 7; // 仅 2 轮有新数据，8 轮为 0
      const startOut =
        round === 0
          ? rt.schedules.triggerHubSchedule("patrol-1", { actor: { kind: "owner", id: "owner" } })
          : rt.workflowService.startRun({
              goalText: `patrol round ${round}`,
              steps: [
                {
                  key: "fetch",
                  name: "拉取增量",
                  agents: ["scout"],
                  gate_rule: { source: "data", field: "new_count", op: "gt", value: 0, on_false: "stop" },
                },
                {
                  key: "summarize",
                  name: "汇总结论",
                  agents: ["muse"],
                },
              ],
              actor: { kind: "owner", id: "owner" },
            });
      const step0Task = startOut.tasks[0];
      const c0 = rt.taskService.claimTaskById(step0Task.id, { claimant: "scout" });
      const done0 = rt.taskService.complete(step0Task.id, {
        actorId: "scout",
        claimToken: c0.claim_token,
        summary: hasNew ? "found 3" : "nothing new",
        text: hasNew ? "found 3 items" : "no updates",
        data: { new_count: hasNew ? 3 : 0 },
      });
      evalTasks.push(done0);

      const wfId = startOut.workflow_run.id;
      const runAfter0 = rt.store.getWorkflowRun(wfId);
      if (hasNew) {
        assert.equal(runAfter0.status, "running");
        const step1TaskId = runAfter0.step_states[1].task_ids[0];
        const c1 = rt.taskService.claimTaskById(step1TaskId, { claimant: "muse" });
        const done1 = rt.taskService.complete(step1TaskId, {
          actorId: "muse",
          claimToken: c1.claim_token,
          summary: "summarized 3",
          text: "summary report",
        });
        evalTasks.push(done1);
        evalRuns.push(rt.store.getWorkflowRun(wfId));
      } else {
        assert.equal(runAfter0.status, "completed");
        assert.equal(runAfter0.step_states[1].status, "skipped");
        assert.equal(runAfter0.step_states[1].task_ids.length, 0, "0 次下游 muse 唤醒");
        assert.equal(runAfter0.step_states[0].gate_rule_result.passed, false);
        evalRuns.push(runAfter0);
      }
    }

    assert.equal(evalTasks.length, 12, "10 轮共只调用 12 次任务（10 次巡检 + 2 次 muse 汇总，省 8 次下游 LLM 唤醒）");
    const metrics = computeGoalEfficiencyMetrics({ tasks: evalTasks, workflowRuns: evalRuns });
    assert.equal(metrics.total_tasks, 12);
    assert.equal(metrics.completed_tasks, 12);
    assert.equal(metrics.wasted_tasks, 0);
    assert.equal(metrics.redundant_call_ratio, 0);
    assert.equal(metrics.skipped_steps_by_gate, 8);

    // 验证 ScheduleService 首轮早退后 schedule 状态也正确标记为 completed
    const patrolSch = rt.store.getSchedule("__hub__", "patrol-1");
    assert.equal(patrolSch.last_outcome, "completed");

    // 4) on_false: "pause" 验证
    const pauseStart = rt.workflowService.startRun({
      goalText: "pause gate test",
      steps: [
        {
          key: "check",
          name: "门控检查",
          agents: ["scout"],
          gate_rule: { source: "data", field: "ok", op: "eq", value: true, on_false: "pause" },
        },
        { key: "next", name: "后续", agents: ["muse"] },
      ],
      actor: { kind: "owner", id: "owner" },
    });
    const pt = pauseStart.tasks[0];
    const pc = rt.taskService.claimTaskById(pt.id, { claimant: "scout" });
    rt.taskService.complete(pt.id, {
      actorId: "scout",
      claimToken: pc.claim_token,
      summary: "blocked",
      text: "not ok",
      data: { ok: false },
    });
    const pausedRun = rt.store.getWorkflowRun(pauseStart.workflow_run.id);
    assert.equal(pausedRun.status, "paused_error");
    assert.equal(pausedRun.step_states[0].gate_blocked, true);
    assert.equal(pausedRun.step_states[0].gate_rule_result.passed, false);
    assert.equal(pausedRun.step_states[1].status, "pending");

    // 5) DAG 菱形/并行分支局部早退：A 的 gate_rule 触发早退仅跳过依赖 A 的 C，绝不误杀无关并行分支 B 与其下游 D
    const dagStart = rt.workflowService.startRun({
      goalText: "dag partial early stop",
      steps: [
        {
          key: "A",
          name: "分支A",
          agents: ["scout"],
          depends_on: [],
          gate_rule: { source: "data", field: "changed", op: "truthy", on_false: "stop" },
        },
        {
          key: "B",
          name: "并行分支B",
          agents: ["branch-b"],
          depends_on: [],
        },
        {
          key: "C",
          name: "汇合C",
          agents: ["muse"],
          depends_on: ["A", "B"],
        },
        {
          key: "D",
          name: "B独立下游D",
          agents: ["branch-d"],
          depends_on: ["B"],
        },
      ],
      actor: { kind: "owner", id: "owner" },
    });
    const taskA = dagStart.tasks.find((t) => t.to_agent_id === "scout");
    const taskB = dagStart.tasks.find((t) => t.to_agent_id === "branch-b");
    assert.ok(taskA && taskB);

    const claimA = rt.taskService.claimTaskById(taskA.id, { claimant: "scout" });
    rt.taskService.complete(taskA.id, {
      actorId: "scout",
      claimToken: claimA.claim_token,
      summary: "no change",
      text: "no change",
      data: { changed: false },
    });
    const afterA = rt.store.getWorkflowRun(dagStart.workflow_run.id);
    assert.equal(afterA.status, "running", "并行分支 B 仍在运行，整条 DAG 不可提前结束");
    assert.equal(afterA.step_states[2].status, "skipped", "依赖 A 的 C 应被跳过");
    assert.equal(afterA.step_states[1].status, "running", "无关分支 B 不受影响");
    assert.equal(afterA.step_states[3].status, "pending", "B 的下游 D 不受影响");

    const claimB = rt.taskService.claimTaskById(taskB.id, { claimant: "branch-b" });
    rt.taskService.complete(taskB.id, {
      actorId: "branch-b",
      claimToken: claimB.claim_token,
      summary: "b done",
      text: "b done",
    });
    const afterB = rt.store.getWorkflowRun(dagStart.workflow_run.id);
    assert.equal(afterB.step_states[3].status, "running", "D 应正常派发执行");
    const taskDId = afterB.step_states[3].task_ids[0];
    const claimD = rt.taskService.claimTaskById(taskDId, { claimant: "branch-d" });
    rt.taskService.complete(taskDId, {
      actorId: "branch-d",
      claimToken: claimD.claim_token,
      summary: "d done",
      text: "d done",
    });
    const finalDag = rt.store.getWorkflowRun(dagStart.workflow_run.id);
    assert.equal(finalDag.status, "completed");
    assert.equal(finalDag.step_states[2].status, "skipped");
    assert.equal(finalDag.step_states[2].task_ids.length, 0);
    assert.equal(finalDag.step_states[3].status, "completed");
    void owner;
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("5.4 对抗审查回归（远端代理必重拉起、data 回执与精准 gate 计数、负向门控 fail-closed、分类精度与 DAG 打回不复活门控分支）", async () => {
  // 1) P1-1: app.env AH_PUBLIC_URL 与 hub_runtime.json public_url 指向远端时，必须触发代理重拉起（命中 mock HTTP 代理）
  // 兼容 Node 24（undici 对 http:// 代理目标发 HTTP CONNECT 隧道）与 Node 26（直接 forward proxy）两种模式。
  const proxyHits = [];
  const activeSockets = new Set();
  const mockProxy = http.createServer((req, res) => {
    const targetUrl = String(req.url || "").startsWith("/")
      ? `http://${req.headers.host || ""}${req.url}`
      : String(req.url || "");
    proxyHits.push(targetUrl);
    res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
    res.end(JSON.stringify({ ok: true, agents: [] }));
  });
  mockProxy.on("connection", (socket) => {
    activeSockets.add(socket);
    socket.on("close", () => activeSockets.delete(socket));
  });
  mockProxy.on("connect", (req, socket, head) => {
    activeSockets.add(socket);
    socket.on("close", () => activeSockets.delete(socket));
    proxyHits.push(String(req.url || ""));
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head && head.length > 0) socket.unshift(head);
    mockProxy.emit("connection", socket);
  });
  await new Promise((resolve) => mockProxy.listen(0, "127.0.0.1", resolve));
  const proxyPort = mockProxy.address().port;
  const proxyUrl = `http://127.0.0.1:${proxyPort}`;
  const tmpProxyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ah-p5-proxy-"));
  try {
    // 1a) config.mode="hub" + app.env AH_PUBLIC_URL=远端 -> 必须走代理
    const cfgEnvDir = path.join(tmpProxyRoot, "case-app-env");
    fs.mkdirSync(cfgEnvDir, { recursive: true });
    saveConfigJson(cfgEnvDir, { mode: "hub", listen: "127.0.0.1:8787" });
    fs.writeFileSync(path.join(cfgEnvDir, "app.env"), "AH_PUBLIC_URL=http://remote-env.invalid:8787\n", "utf8");
    const envRun = await execFileAsync(process.execPath, [AH_BIN, "agents", "list", "--config", cfgEnvDir, "--json"], {
      env: {
        ...process.env,
        HTTP_PROXY: proxyUrl,
        HTTPS_PROXY: proxyUrl,
        NODE_USE_ENV_PROXY: "",
        __AH_PROXY_REEXEC: "",
        AH_API_TOKEN: "tok_test",
      },
    });
    assert.equal(JSON.parse(envRun.stdout).ok, true);
    assert.ok(proxyHits.some((u) => u.includes("remote-env.invalid:8787/api/v1/agents")), "app.env AH_PUBLIC_URL 指向远端时必须走代理重拉起");

    // 1b) config.hubUrl=127.0.0.1 + hub_runtime.json public_url=远端 -> 必须走代理
    const cfgRtDir = path.join(tmpProxyRoot, "case-runtime");
    fs.mkdirSync(cfgRtDir, { recursive: true });
    saveConfigJson(cfgRtDir, { mode: "device", hubUrl: "http://127.0.0.1:8787" });
    fs.writeFileSync(
      path.join(cfgRtDir, "hub_runtime.json"),
      JSON.stringify({ public_url: "http://remote-rt.invalid:8787", url: "http://127.0.0.1:8787" }),
      "utf8"
    );
    const rtRun = await execFileAsync(process.execPath, [AH_BIN, "agents", "list", "--config", cfgRtDir, "--json"], {
      env: {
        ...process.env,
        HTTP_PROXY: proxyUrl,
        HTTPS_PROXY: proxyUrl,
        NODE_USE_ENV_PROXY: "",
        __AH_PROXY_REEXEC: "",
        AH_API_TOKEN: "tok_test",
      },
    });
    assert.equal(JSON.parse(rtRun.stdout).ok, true);
    assert.ok(proxyHits.some((u) => u.includes("remote-rt.invalid:8787/api/v1/agents")), "hub_runtime.json public_url 指向远端时必须走代理重拉起");
  } finally {
    for (const s of activeSockets) {
      try { s.destroy(); } catch {}
    }
    await new Promise((resolve) => mockProxy.close(resolve));
    fs.rmSync(tmpProxyRoot, { recursive: true, force: true });
  }

  // 2) P2-1 & P2-2: data-only 回执不算 wasted；skipped_steps_by_gate 不误算 investigate 或普通手动跳过
  const m = computeGoalEfficiencyMetrics({
    tasks: [
      { id: "t1", state: "completed", receipt: { summary: "", text: "", data: { a: 1 } } },
      { id: "t2", state: "completed", receipt: { summary: "", text: "", transfer: { decisions: ["keep SQLite"], conclusions: ["ok"] } } },
    ],
    workflowRuns: [
      {
        step_states: [
          { status: "completed", flow_action: "stop" },
          { status: "skipped", skipped_by_gate: true, skip_reason: "确定性门控跳过" },
          { status: "skipped", skipped_by_gate: false, skip_reason: "need to investigate later" },
          { status: "skipped", skip_reason: "need to investigate later" },
        ],
      },
    ],
  });
  assert.equal(m.wasted_tasks, 0, "仅含 receipt.data 或 receipt.transfer 的合法结构化回执不得计入 wasted_tasks");
  assert.equal(m.redundant_call_ratio, 0);
  assert.equal(m.skipped_steps_by_gate, 1, "仅 skipped_by_gate===true 计入门控跳过，不误算 investigate 或普通跳过");

  // 3) P2-3: 负向算子在字段缺失时 fail-closed，显式上报假值时正常匹配
  const missingTask = [{ id: "tm", receipt: { data: {} } }];
  assert.equal(evaluateGateRule({ field: "has_critical", op: "falsy" }, missingTask).passed, false, "缺失字段 falsy 必须 fail-closed");
  assert.equal(evaluateGateRule({ field: "status", op: "ne", value: "fail" }, missingTask).passed, false, "缺失字段 ne 必须 fail-closed");
  assert.equal(evaluateGateRule({ field: "log", op: "not_contains", value: "ERR" }, missingTask).passed, false, "缺失字段 not_contains 必须 fail-closed");
  assert.equal(evaluateGateRule({ field: "has_critical", op: "falsy" }, [{ id: "t1", receipt: { data: { has_critical: false } } }]).passed, true);
  assert.equal(evaluateGateRule({ field: "status", op: "ne", value: "fail" }, [{ id: "t1", receipt: { data: { status: "ok" } } }]).passed, true);
  assert.equal(evaluateGateRule({ field: "log", op: "not_contains", value: "ERR" }, [{ id: "t1", receipt: { data: { log: "all green" } } }]).passed, true);

  // 4) P2-4: 任务分类器边界精度验证（前缀隔离、编程/审查/浏览器/工作区调研区分）
  assert.equal(classifyTaskCategory({ title: "Implement feature X", input_text: "Implement feature X, then verify with tests" }), "coding");
  assert.equal(classifyTaskCategory({ title: "Fix the Playwright test flake", input_text: "Fix timing bug in e2e" }), "coding");
  assert.equal(classifyTaskCategory({ title: "review browser extension code", input_text: "Audit manifest permissions" }), "review");
  assert.equal(classifyTaskCategory({ title: "调研竞品架构", input_text: "搜集行业报告并对比分析", workspace: "my-repo" }), "research");
  assert.equal(classifyTaskCategory({ title: "表单录入", input_text: "打开网页填表并页面截图" }), "browser");
  assert.equal(
    classifyTaskCategory({
      title: "修复登录逻辑",
      input_text: "修复登录 token 过期问题\n\n### 上游步骤产出\n上一步用 Playwright 打开网页截图发现了报错",
    }),
    "coding",
    "上游注入正文中的 Playwright 不得劫持当前步分类"
  );
  assert.equal(
    classifyTaskCategory({
      title: "每周行业动态汇总",
      input_text:
        "【协作总目标】\n整理本周 AI 行业周报\n\n【当前任务：第 2/2 步 · 汇总报告】\n根据调研素材撰写周报综述\n\n【上游步骤（采集）完整产出】\n调研发现某工具支持 Playwright 浏览器操作与 code review 审查",
    }),
    "research",
    "真实工作流格式【上游步骤（...）完整产出】中的 Playwright/review 不得劫持当前步分类"
  );

  // 5) P2-5 & P3-1 & P3-2: 菱形 DAG 打回 B 时不复活被 A 门控跳过的 C；retryStep 与 skipFailedAndContinue 清理过时 gate_rule_result；effective_steps 暴露 gate_rule
  const { dir, rt } = await makeTempHub("ah-p5-dag-reg-");
  try {
    rt.store.createAgent({ id: "scout-a", name: "A", role: "worker", platform: "generic" });
    rt.store.createAgent({ id: "worker-b", name: "B", role: "worker", platform: "generic" });
    rt.store.createAgent({ id: "merger-c", name: "C", role: "leader", platform: "generic" });

    // 5a) Schedule effective_steps 暴露 gate_rule
    rt.schedules.upsertForAgent(
      "__hub__",
      "eff-gate",
      {
        driver: "hub",
        name: "eff-gate",
        every: "1h",
        task_template: {
          input_text: "check",
          steps: [
            { name: "s1", agents: ["scout-a"], gate_rule: { field: "n", op: "gt", value: 0 } },
          ],
          summarize_by: "merger-c",
        },
      },
      { actor: { kind: "owner", id: "owner" } }
    );
    const listed = rt.schedules.listWithStatus();
    const sch = listed.find((s) => s.name === "eff-gate");
    assert.deepEqual(sch?.effective_steps?.[0]?.gate_rule?.op, "gt", "effective_steps 应透出 gate_rule");

    // 5b) 菱形 DAG: A gate 跳过 C，B waiting_confirm 后被 sendBackStep(B) 打回 -> C 保持 skipped 且永不派发
    const dStart = rt.workflowService.startRun({
      goalText: "diamond sendback gate guard",
      steps: [
        { key: "A", name: "A", agents: ["scout-a"], depends_on: [], gate_rule: { field: "go", op: "truthy", on_false: "stop" } },
        { key: "B", name: "B", agents: ["worker-b"], depends_on: [], confirm_after: true },
        { key: "C", name: "C", agents: ["merger-c"], depends_on: ["A", "B"] },
      ],
      actor: { kind: "owner", id: "owner" },
    });
    const tA = dStart.tasks.find((t) => t.to_agent_id === "scout-a");
    const tB = dStart.tasks.find((t) => t.to_agent_id === "worker-b");
    const cA = rt.taskService.claimTaskById(tA.id, { claimant: "scout-a" });
    rt.taskService.complete(tA.id, { actorId: "scout-a", claimToken: cA.claim_token, summary: "stop", text: "stop", data: { go: false } });
    const cB = rt.taskService.claimTaskById(tB.id, { claimant: "worker-b" });
    rt.taskService.complete(tB.id, { actorId: "worker-b", claimToken: cB.claim_token, summary: "b1", text: "b1" });

    const beforeSendBack = rt.store.getWorkflowRun(dStart.workflow_run.id);
    assert.equal(beforeSendBack.status, "waiting_confirm");
    assert.equal(beforeSendBack.step_states[2].status, "skipped");

    const sb = rt.workflowService.sendBackStep(dStart.workflow_run.id, { targetStepIndex: 1, feedback: "redo B" });
    assert.equal(sb.workflow_run.step_states[2].status, "skipped", "打回 B 不得复活已被 A 门控跳过的 C");
    const tB2 = sb.tasks[0];
    const cB2 = rt.taskService.claimTaskById(tB2.id, { claimant: "worker-b" });
    rt.taskService.complete(tB2.id, { actorId: "worker-b", claimToken: cB2.claim_token, summary: "b2", text: "b2" });
    const confirmed = rt.workflowService.confirmStep(dStart.workflow_run.id, { note: "ok" });
    assert.equal(confirmed.workflow_run.status, "completed");
    assert.equal(confirmed.workflow_run.step_states[2].status, "skipped");
    assert.equal(confirmed.workflow_run.step_states[2].task_ids.length, 0, "C 绝不能被错误派发");

    // 5c) retryStep 与 skipFailedAndContinue 清理过时 gate_rule_result
    const pRun = rt.workflowService.startRun({
      goalText: "stale gate_rule_result cleanup",
      steps: [
        { key: "g", name: "g", agents: ["scout-a"], gate_rule: { field: "ok", op: "eq", value: true, on_false: "pause" } },
        { key: "n", name: "n", agents: ["merger-c"] },
      ],
      actor: { kind: "owner", id: "owner" },
    });
    const tG1 = pRun.tasks[0];
    const cG1 = rt.taskService.claimTaskById(tG1.id, { claimant: "scout-a" });
    rt.taskService.complete(tG1.id, { actorId: "scout-a", claimToken: cG1.claim_token, summary: "no", text: "no", data: { ok: false } });
    assert.equal(rt.store.getWorkflowRun(pRun.workflow_run.id).step_states[0].gate_rule_result.passed, false);

    const retried = rt.workflowService.retryStep(pRun.workflow_run.id);
    assert.equal(retried.workflow_run.step_states[0].gate_rule_result, undefined, "retryStep 重新派发后必须清除旧 gate_rule_result");
    const tG2 = retried.tasks[0];
    const cG2 = rt.taskService.claimTaskById(tG2.id, { claimant: "scout-a" });
    rt.taskService.complete(tG2.id, { actorId: "scout-a", claimToken: cG2.claim_token, summary: "still no", text: "still no", data: { ok: false } });
    const skippedCont = rt.workflowService.skipFailedAndContinue(pRun.workflow_run.id, { note: "override" });
    assert.equal(skippedCont.workflow_run.step_states[0].gate_rule_result, undefined, "skipFailedAndContinue 放行后必须清除旧 gate_rule_result");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
