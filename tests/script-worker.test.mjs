import { pairTestDevice } from "./pair-fixture.mjs";
import { verifiedClaim } from "./claim-fixture.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import {
  findReferencedScriptsUnderConfigDir,
  formatAgentCliLines,
  formatWorkerListLine,
  prepareAddWorkerEntry,
  readJsonObjectFlag,
  runScriptWorkerDryTest,
} from "../src/cli/workers.mjs";
import { parseSimpleFlags } from "../src/cli/flags.mjs";
import { enrichWorkerSyncEntry, validateWorkerCommand } from "../src/core/cli-catalog.mjs";
import { controlKeysIn, loadWorkersJson, saveWorkersJson } from "../src/core/config.mjs";
import { buildApprovalCard } from "../src/core/feishu-approval.mjs";
import { buildDispatchWarnings } from "../src/core/hub-health.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { handleMcpRpcMessage } from "../src/core/mcp-server.mjs";
import { MCP_TOOL_REGISTRY } from "../src/core/mcp/tools.mjs";
import { ExternalNotifier } from "../src/core/notifier.mjs";
import { evaluateNotifyRule, normalizeNotifyRule } from "../src/core/notification-rules.mjs";
import { runDetachedArgv } from "../src/core/proc.mjs";
import {
  buildScriptArgvFromInputs,
  expandHomePath,
  expandHomeToken,
  formatScriptInputsPreview,
  isScriptWorker,
  normalizeArgsSchema,
  normalizeScriptApprovalPolicy,
  parseScriptOutput,
  resolveScriptCommandSpec,
  scriptRequiresApproval,
  summarizeArgsSchemaForSync,
  validateScriptInputs,
} from "../src/core/script-worker.mjs";
import { formatAgentsPublicList } from "../src/server/state-views.mjs";
import { renderAgentCard } from "../src/web/components/agent-card.js";
import { renderTaskAuthControls } from "../src/web/components/task-actions.js";

const BIN_AH = path.resolve("bin/ah.mjs");

function runAh(args, { env = {} } = {}) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.HTTP_PROXY;
  delete cleanEnv.http_proxy;
  delete cleanEnv.HTTPS_PROXY;
  delete cleanEnv.https_proxy;
  delete cleanEnv.ALL_PROXY;
  delete cleanEnv.all_proxy;
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [BIN_AH, ...args],
      { encoding: "utf8", env: { ...cleanEnv, ...env }, timeout: 15_000 },
      (err, stdout = "", stderr = "") => {
        resolve({
          status: err ? (typeof err.code === "number" ? err.code : 1) : 0,
          stdout: String(stdout),
          stderr: String(stderr),
        });
      }
    );
  });
}

function makeTempDir(prefix = "ah-script-worker-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("script-worker: slim args_schema, Hub/local parity, EXEC_CONTROL_KEYS & ReDoS surface removed", () => {
  const schema = normalizeArgsSchema({
    date: { type: "string", flag: "--date", description: "日期" },
    workday_only: { type: "boolean", flag: "--workday-only", default: false },
    shift: { type: "string", flag: "--shift", enum: ["morning", "evening"] },
    title: { type: "string", flag: "--title", required: true },
  });
  assert.equal(schema.date.flag, "--date");

  const pub = summarizeArgsSchemaForSync(schema);
  assert.equal("flag" in pub.date, false);
  assert.deepEqual(pub.shift.enum, ["morning", "evening"]);

  // P1-1 回归：经 summarizeArgsSchemaForSync 剥离 flag 后，带 '-' 开头的值仍与本机一致放行
  const hubCheck = validateScriptInputs({ title: "-urgent; rm -rf /" }, pub);
  assert.equal(hubCheck.normalizedInputs.title, "-urgent; rm -rf /");

  const built = buildScriptArgvFromInputs(
    { date: "2026-12-15", workday_only: true, shift: "morning", title: "-urgent; rm -rf /" },
    schema
  );
  assert.deepEqual(built.args, [
    "--date",
    "2026-12-15",
    "--workday-only",
    "--shift",
    "morning",
    "--title=-urgent; rm -rf /",
  ]);

  // P1-2 & 瘦身回归：拒绝 pattern / style / allow_leading_dash / 缺 flag / P2-1 与控制键冲突
  assert.throws(
    () => normalizeArgsSchema({ x: { type: "string", flag: "--x", pattern: "^(a+)+$" } }),
    (err) => err.code === "invalid_args_schema"
  );
  assert.throws(
    () => normalizeArgsSchema({ x: { type: "string", flag: "--x", style: "equals" } }),
    (err) => err.code === "invalid_args_schema"
  );
  assert.throws(
    () => normalizeArgsSchema({ x: { type: "string", flag: "--x", allow_leading_dash: true } }),
    (err) => err.code === "invalid_args_schema"
  );
  assert.throws(
    () => normalizeArgsSchema({ x: { type: "string" } }),
    (err) => err.code === "invalid_args_schema"
  );
  assert.throws(
    () => normalizeArgsSchema({ cwd: { type: "string", flag: "--cwd" } }),
    (err) => err.code === "invalid_args_schema"
  );
  assert.throws(
    () => normalizeArgsSchema({ command: { type: "string", flag: "--cmd" } }),
    (err) => err.code === "invalid_args_schema"
  );
  assert.throws(
    () => normalizeArgsSchema(JSON.parse('{"__proto__":{"type":"string","flag":"--p"}}')),
    (err) => err.code === "invalid_args_schema"
  );
  assert.throws(
    () => buildScriptArgvFromInputs({ title: "ok", extra: "bad" }, schema),
    (err) => err.code === "unknown_script_input"
  );
  assert.throws(
    () => buildScriptArgvFromInputs({ date: "2026-12-15" }, schema),
    (err) => err.code === "missing_script_input"
  );
  assert.throws(
    () => buildScriptArgvFromInputs({ title: "ok", shift: "night" }, schema),
    (err) => err.code === "invalid_script_input"
  );
  assert.throws(
    () => buildScriptArgvFromInputs({ any: "val" }, null),
    (err) => err.code === "unknown_script_input"
  );
  assert.throws(
    () => resolveScriptCommandSpec({ key: "s", kind: "script", command: "echo ok | cat" }, {}, { platform: "darwin" }),
    (err) => err.code === "script_shell_meta_forbidden"
  );
  assert.deepEqual(
    controlKeysIn({ worker_kind: "script", args_schema: {}, command_kind: "script" }),
    ["worker_kind", "args_schema", "command_kind"]
  );

  // P3-1 回归：~ 展开仅作用于未加引号的独立 token，不修改双引号内部文本
  assert.equal(
    expandHomeToken('python3 -c "print(\'a ~/b\')"', { homeDir: "/Users/me", platform: "darwin" }),
    'python3 -c "print(\'a ~/b\')"'
  );
  assert.equal(
    expandHomeToken("uv run ~/scripts/check.py", { homeDir: "/Users/me", platform: "darwin" }),
    "uv run '/Users/me'/scripts/check.py"
  );
});

test("script-worker: two-state json/text parsing rejects prefixed garbage and null root", () => {
  const checkinPayload = JSON.stringify({
    query_start: "2026-12-15",
    records: [{ checkin_type: "上班打卡", checkin_time: "08:15:43" }],
    summary: ["已打上班卡（08:15:43）"],
    checked: true,
    error: null,
  });

  const ok = parseScriptOutput(checkinPayload, "", 0, { outputMode: "json" });
  assert.equal(ok.isError, false);
  assert.equal(ok.hasJson, true);
  assert.deepEqual(ok.rawJson.records, [{ checkin_type: "上班打卡", checkin_time: "08:15:43" }]);
  assert.equal(ok.summary, "已打上班卡（08:15:43）");

  // P1-3 回归：带警告前缀的非 JSON 必须 fail，防止告警静默漏报
  const prefixed = parseScriptOutput('Warning: retry\n{"checked":false}', "", 0, { outputMode: "json" });
  assert.equal(prefixed.isError, true);

  // P2-4 回归：顶层 null / array / 标量在 json 模式下必须 fail
  assert.equal(parseScriptOutput("null", "", 0, { outputMode: "json" }).isError, true);
  assert.equal(parseScriptOutput("[1,2]", "", 0, { outputMode: "json" }).isError, true);
  assert.equal(parseScriptOutput("", "", 0, { outputMode: "json" }).isError, true);

  const errObj = parseScriptOutput(JSON.stringify({ error: "token expired" }), "", 0, { outputMode: "json" });
  assert.equal(errObj.isError, true);
  assert.match(errObj.errorMessage, /token expired/);

  const nonZero = parseScriptOutput("partial", "boom", 1, { outputMode: "json" });
  assert.equal(nonZero.isError, true);
  assert.match(nonZero.errorMessage, /boom/);

  const plainText = parseScriptOutput("plain ok", "", 0, { outputMode: "text" });
  assert.equal(plainText.isError, false);
  assert.equal(plainText.hasJson, false);
  assert.equal(plainText.text, "plain ok");
});

test("script-worker: runDetachedArgv executes safely with shell:false and preserves injection chars", async () => {
  const dir = makeTempDir();
  const scriptPath = path.join(dir, "echo-args.mjs");
  fs.writeFileSync(
    scriptPath,
    `process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), summary: ["ok"], error: null }));\n`,
    "utf8"
  );
  try {
    const injected = "hello; echo PWNED $(id)\nline2";
    const res = await runDetachedArgv(process.execPath, [scriptPath, "--title", injected], null, 10, dir);
    assert.equal(res.code, 0);
    const out = JSON.parse(res.stdout);
    assert.deepEqual(out.argv, ["--title", injected]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("DeviceDaemon: script skips probeModelsFn, runs never directly, and tightens legacy risk to always with inputs preview", async () => {
  const dir = makeTempDir();
  const scriptPath = path.join(dir, "checkin.mjs");
  fs.writeFileSync(
    scriptPath,
    `const args = process.argv.slice(2);
const shiftIdx = args.indexOf("--shift");
const shift = shiftIdx >= 0 ? args[shiftIdx + 1] : "all";
if (args.includes("--fail")) { console.error("api down"); process.exit(1); }
process.stdout.write(JSON.stringify({ checked: true, shift, checkin_time: "08:15:43", summary: ["已打上班卡"], records: [{ checkin_type: "上班打卡" }], error: null }));\n`,
    "utf8"
  );

  saveWorkersJson(dir, [
    {
      key: "wecom-checkin",
      name: "企微查卡",
      kind: "script",
      platform: "script",
      command: `${process.execPath} ${scriptPath}`,
      output_mode: "json",
      args_schema: {
        shift: { type: "string", flag: "--shift", enum: ["morning", "evening"] },
        note: { type: "string", flag: "--note" },
        fail: { type: "boolean", flag: "--fail" },
      },
      cwd: dir,
      timeout_sec: 30,
      approval_policy: "never",
      enabled: true,
    },
    {
      key: "legacy-risk-script",
      name: "历史写操作脚本",
      kind: "script",
      platform: "script",
      command: `${process.execPath} ${scriptPath}`,
      output_mode: "json",
      args_schema: {
        shift: { type: "string", flag: "--shift", enum: ["morning", "evening"] },
        note: { type: "string", flag: "--note" },
      },
      cwd: dir,
      timeout_sec: 30,
      approval_policy: "risk",
      enabled: true,
    },
  ]);

  let probeCalled = 0;
  const completed = [];
  const failed = [];
  const authReq = [];
  const mockClient = {
    heartbeat: async (id, opts) => opts?.verifyOnly ? verifiedClaim(id) : ({ ok: true }),
    complete: async (id, payload) => { completed.push({ id, payload }); return { ok: true }; },
    fail: async (id, payload) => { failed.push({ id, payload }); return { ok: true }; },
    requestAuth: async (id, payload) => { authReq.push({ id, payload }); return { ok: true }; },
    syncDevice: async () => ({ ok: true }),
  };

  const daemon = new DeviceDaemon({
    configDir: dir,
    deviceId: "mba",
    client: mockClient,
    probeModelsFn: async () => {
      probeCalled += 1;
      return { models: ["x"], authoritative: true };
    },
  });

  try {
    await daemon.refreshCapabilities({ reason: "manual", forceSync: true });
    assert.equal(probeCalled, 0);
    assert.equal(validateWorkerCommand({ kind: "script", command: "uv run x.py | cat" }, { platform: "darwin" }).code, "script_shell_meta_forbidden");

    // 1) approval_policy="never" 直接执行，不对白名单 inputs 值误触审批
    await daemon.executeTask({
      claim_token: "clm_fixture",
      id: "tsk_ok",
      context_id: "ctx_1",
      to_agent_id: "mba--wecom-checkin",
      params: { inputs: { shift: "morning", note: "-sudo rm -rf /tmp/x" } },
      messages: [],
    });
    assert.equal(authReq.length, 0);
    assert.equal(completed.length, 1);
    assert.equal(completed[0].payload.usage, null);
    assert.equal(completed[0].payload.data.checked, true);
    assert.equal(completed[0].payload.data.records.length, 1);
    assert.equal(completed[0].payload.meta.worker_kind, "script");

    // 2) 历史存量 approval_policy="risk" 统一收紧为 always（未批准绝不静默执行，并附带脱敏 inputs 预览）
    await daemon.executeTask({
      claim_token: "clm_fixture",
      id: "tsk_legacy_risk",
      context_id: "ctx_risk",
      to_agent_id: "mba--legacy-risk-script",
      params: { inputs: { shift: "evening", note: "部署到生产" } },
      messages: [],
    });
    assert.equal(authReq.length, 1);
    assert.equal(completed.length, 1, "未审批的存量 risk 脚本绝不能直接执行");
    assert.match(authReq[0].payload.actionSummary, /shift="evening"/);
    assert.match(authReq[0].payload.commandPreview, /部署到生产/);
    assert.equal(authReq[0].payload.commandPreview.includes(scriptPath), false, "审批预览绝不泄露本机脚本绝对路径");
    assert.deepEqual(authReq[0].payload.data.inputs, { shift: "evening", note: "部署到生产" });

    await daemon.executeTask({
      claim_token: "clm_fixture",
      id: "tsk_fail",
      context_id: "ctx_2",
      to_agent_id: "mba--wecom-checkin",
      params: { inputs: { shift: "morning", fail: true } },
      messages: [],
    });
    assert.equal(failed.length, 1);
    assert.equal(failed[0].payload.retryable, false);
    assert.match(failed[0].payload.error, /api down/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Hub integration: P0-1 metadata cleanup, remote guard, batch inputs guard, text-mode data rule guard", async () => {
  const dir = makeTempDir("ah-script-hub-");
  const scriptPath = path.join(dir, "check.mjs");
  fs.writeFileSync(scriptPath, `console.log(JSON.stringify({ checked: false, summary: ["未打卡"] }));\n`, "utf8");
  const ownerToken = "ah_script_worker_owner";
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: { AH_API_TOKEN: ownerToken },
  });

  try {
    const req = async (method, urlPath, body, token = ownerToken) => {
      const res = await fetch(`${rt.url}${urlPath}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, json: await res.json() };
    };

    const devRes = await pairTestDevice({ post: async (path, body) => (await req("POST", path, body)).json }, { id: "mba", name: "MacBook Air" });
    assert.ok(devRes.token);
    const devToken = devRes.token;

    // 远端设备添加快捷命令明确提示改本机 workers.json（避免跨平台误校验）
    const remoteScriptAdd = await req("POST", "/api/v1/devices/mba/workers", {
      key: "win-cmd",
      name: "Win 脚本",
      kind: "script",
      command: "C:\\Python\\python.exe script.py",
    });
    assert.equal(remoteScriptAdd.status, 400);
    assert.equal(remoteScriptAdd.json.error, "remote_script_edit_workers_json");

    const syncWorkers = async (list) =>
      req(
        "POST",
        "/api/v1/devices/mba/sync",
        { workers: list.map((w) => enrichWorkerSyncEntry(w, { homeDir: dir })) },
        devToken
      );

    // 1) 同步带 args_schema 的 script worker 与一个普通 AI agent
    await syncWorkers([
      {
        key: "wecom-checkin",
        name: "企微查卡",
        kind: "script",
        command: `${process.execPath} ${scriptPath}`,
        output_mode: "json",
        args_schema: {
          shift: { type: "string", flag: "--shift", enum: ["morning", "evening"] },
          note: { type: "string", flag: "--note" },
        },
      },
      {
        key: "text-cmd",
        name: "纯文本脚本",
        kind: "script",
        command: `${process.execPath} ${scriptPath}`,
        output_mode: "text",
      },
      {
        key: "helper",
        name: "AI 助手",
        platform: "cli",
        command: `${process.execPath} ${scriptPath}`,
      },
    ]);

    const ag1 = (await req("GET", "/api/v1/state")).json.agents.find((a) => a.id === "mba--wecom-checkin");
    assert.equal(ag1.worker_kind, "script");
    assert.equal(ag1.output_mode, "json");
    assert.equal("flag" in ag1.args_schema.shift, false);

    const cardHtml = renderAgentCard(ag1, [], { compactInDevice: true });
    assert.match(cardHtml, /快捷命令/);
    assert.match(cardHtml, /运行/);
    assert.doesNotMatch(cardHtml, /参数 2/);

    // 拒绝控制键覆写、拒绝 model、拒绝非法参数、拒绝多目标混用 inputs（P2-2）
    assert.equal(
      (await req("POST", "/api/v1/tasks", { to: "mba--wecom-checkin", params: { worker_kind: "agent" } })).json.error,
      "exec_control_key_forbidden"
    );
    assert.equal(
      (await req("POST", "/api/v1/tasks", { to: "mba--wecom-checkin", model: "grok-4.7" })).json.error,
      "script_does_not_accept_model"
    );
    assert.equal(
      (await req("POST", "/api/v1/tasks", { to: "mba--wecom-checkin", params: { inputs: { shift: "night" } } })).json.error,
      "invalid_script_input"
    );
    assert.equal(
      (await req("POST", "/api/v1/tasks", {
        to: ["mba--wecom-checkin", "mba--helper"],
        params: { inputs: { shift: "morning" } },
      })).json.error,
      "script_inputs_single_target_only"
    );

    // P1-1 端到端回归：经 Hub 传带 '-' 开头的 flag 值成功落单
    const dashTask = await req("POST", "/api/v1/tasks", {
      to: "mba--wecom-checkin",
      params: { inputs: { shift: "morning", note: "-lead-dash" } },
    });
    assert.equal(dashTask.status, 201, JSON.stringify(dashTask.json));
    assert.deepEqual(dashTask.json.tasks[0].params.inputs, { shift: "morning", note: "-lead-dash" });

    // P1-3 回归：text 模式快捷命令不得免 receipt_schema 挂载 receipt.data 规则；json 模式放行
    const badSch = await req("POST", "/api/v1/schedules", {
      id: "checkin-text-bad",
      name: "错误配置",
      task_template: {
        trigger: { type: "event", debounce_sec: 120 },
        to: "mba--text-cmd",
        notify_rule: { source: "data", field: "checked", op: "eq", value: false, mode: "any" },
      },
    });
    assert.equal(badSch.status, 400);
    assert.equal(badSch.json.error, "script_text_incompatible_with_data_rule");

    const okSch = await req("POST", "/api/v1/schedules", {
      id: "checkin-morning-script",
      name: "早班查卡",
      task_template: {
        trigger: { type: "event", debounce_sec: 120 },
        to: "mba--wecom-checkin",
        inputs: { shift: "morning" },
        notify_rule: {
          source: "data",
          field: "checked",
          op: "eq",
          value: false,
          mode: "any",
          bark: { sound: "alarm", level: "timeSensitive", call: true },
        },
      },
    });
    assert.equal(okSch.status, 201, JSON.stringify(okSch.json));
    assert.deepEqual(okSch.json.schedule.task_template.steps[0].inputs, { shift: "morning" });

    // P0-1 回归：删掉 args_schema 后元数据清除；切回普通 agent 后 worker_kind / output_mode 全部清除，且 model 可正常派发
    await syncWorkers([
      {
        key: "wecom-checkin",
        name: "企微查卡",
        kind: "script",
        command: `${process.execPath} ${scriptPath}`,
        output_mode: "json",
      },
    ]);
    const ag2 = (await req("GET", "/api/v1/state")).json.agents.find((a) => a.id === "mba--wecom-checkin");
    assert.equal(ag2.metadata.args_schema, undefined);
    assert.equal(ag2.args_schema, undefined);

    await syncWorkers([
      {
        key: "wecom-checkin",
        name: "企微助手",
        platform: "cli",
        command: `${process.execPath} ${scriptPath}`,
      },
    ]);
    const ag3 = (await req("GET", "/api/v1/state")).json.agents.find((a) => a.id === "mba--wecom-checkin");
    assert.equal(ag3.worker_kind, "agent");
    assert.equal(ag3.metadata.worker_kind, undefined);
    assert.equal(ag3.metadata.output_mode, undefined);
    const modelTaskAfterSwitch = await req("POST", "/api/v1/tasks", {
      to: "mba--wecom-checkin",
      model: "grok-4.7",
      input_text: "hello",
    });
    assert.equal(modelTaskAfterSwitch.status, 201, JSON.stringify(modelTaskAfterSwitch.json));
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("notify_rule.bark: retains sound/level/call and ExternalNotifier sends Bark call=1", async () => {
  const rule = normalizeNotifyRule({
    source: "data",
    field: "checked",
    op: "eq",
    value: false,
    title: "⚠️ 忘记打上班卡了！",
    bark: { sound: "alarm", level: "timeSensitive", call: true },
  });
  assert.deepEqual(rule.bark, { sound: "alarm", level: "timeSensitive", call: true });

  const ev = evaluateNotifyRule(rule, [{ receipt: { data: { checked: false } } }]);
  assert.equal(ev.passed, true);
  assert.deepEqual(ev.bark, { sound: "alarm", level: "timeSensitive", call: true });

  assert.throws(
    () => normalizeNotifyRule({ source: "data", field: "checked", op: "eq", value: false, bark: { level: "loud" } }),
    (err) => err.code === "invalid_notify_rule"
  );
  assert.throws(
    () => normalizeNotifyRule({ source: "data", field: "checked", op: "eq", value: false, bark: { call: "yes" } }),
    (err) => err.code === "invalid_notify_rule"
  );
  assert.throws(
    () => normalizeNotifyRule({ source: "data", field: "checked", op: "eq", value: false, bark: { sound: "a/b" } }),
    (err) => err.code === "invalid_notify_rule"
  );

  const sentBodies = [];
  const notifier = new ExternalNotifier(
    { AH_BARK_URL: "https://api.day.app/testkey", AH_NOTIFY_ON: "action" },
    {
      fetchFn: async (_url, init) => {
        sentBodies.push(JSON.parse(init.body));
        return { ok: true };
      },
    }
  );
  notifier.handleEvent({
    type: "workflow.completed",
    runId: "run_1",
    seq: 1,
    notify_matched: true,
    notify_title: ev.title,
    notify_message: "今天还没有上班打卡记录",
    notify_bark: ev.bark,
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sentBodies.length, 1);
  assert.equal(sentBodies[0].sound, "alarm");
  assert.equal(sentBodies[0].level, "timeSensitive");
  assert.equal(sentBodies[0].call, "1");
});

test("approval convergence: binary never|always, legacy risk tightening, inputs preview across all channels", async () => {
  // 1. 纯函数策略收敛与防路径泄露
  assert.equal(normalizeScriptApprovalPolicy(""), "never");
  assert.equal(normalizeScriptApprovalPolicy("never"), "never");
  assert.equal(normalizeScriptApprovalPolicy("always"), "always");
  assert.equal(normalizeScriptApprovalPolicy("risk"), "always");
  assert.equal(normalizeScriptApprovalPolicy("unknown"), "always");
  assert.throws(
    () => normalizeScriptApprovalPolicy("risk", { strict: true }),
    (err) => err.code === "invalid_approval_policy" && err.statusCode === 400
  );
  assert.throws(
    () => normalizeScriptApprovalPolicy("", { strict: true, allowEmpty: false }),
    (err) => err.code === "invalid_approval_policy" && err.statusCode === 400
  );
  assert.equal(scriptRequiresApproval({ kind: "script", approval_policy: "risk" }), true);
  assert.equal(scriptRequiresApproval({ kind: "script", approval_policy: "always" }), true);
  assert.equal(scriptRequiresApproval({ kind: "script", approval_policy: "never" }), false);

  const preview = formatScriptInputsPreview(
    { target: "prod-api", count: 3, long_note: "x".repeat(300) },
    { maxLen: 120 }
  );
  assert.match(preview, /target="prod-api"/);
  assert.ok(preview.length <= 120);
  assert.equal(formatScriptInputsPreview({}), "");

  const dir = makeTempDir("ah-script-approval-");
  const scriptPath = path.join(dir, "deploy.mjs");
  fs.writeFileSync(scriptPath, `console.log(JSON.stringify({ deployed: true }));\n`, "utf8");
  const hostDevId = "local-hub";
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ mode: "hub", deviceId: hostDevId }, null, 2), "utf8");
  saveWorkersJson(dir, []);
  const ownerToken = "ah_script_approval_owner";
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: true,
    env: { AH_API_TOKEN: ownerToken, AH_APPROVAL_LINKS: "1" },
  });

  try {
    const req = async (method, urlPath, body, token = ownerToken) => {
      const res = await fetch(`${rt.url}${urlPath}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, json: await res.json() };
    };

    // 2. 本机 Hub 设备 POST /workers kind=script 拒绝 risk
    const rejectRiskAdd = await req("POST", `/api/v1/devices/${hostDevId}/workers`, {
      key: "bad-risk-script",
      name: "危险快捷命令",
      kind: "script",
      command: `${process.execPath} ${scriptPath}`,
      approval_policy: "risk",
    });
    assert.equal(rejectRiskAdd.status, 400);
    assert.equal(rejectRiskAdd.json.error, "invalid_approval_policy");

    // 创建正常 script worker（never）
    const okAdd = await req("POST", `/api/v1/devices/${hostDevId}/workers`, {
      key: "safe-script",
      name: "部署脚本",
      kind: "script",
      command: `${process.execPath} ${scriptPath}`,
      approval_policy: "never",
    });
    assert.equal(okAdd.status, 201);
    assert.equal(okAdd.json.worker.approval_policy, "never");

    // 3. PATCH /api/v1/agents/:id 拒绝 risk，接受 always/never
    const rejectPatch = await req("PATCH", `/api/v1/agents/${hostDevId}--safe-script`, {
      approval_policy: "risk",
    });
    assert.equal(rejectPatch.status, 400);
    assert.equal(rejectPatch.json.error, "invalid_approval_policy");

    // 4. 远端同步存量 risk 在 Hub 落库与预检均收紧为 always，并附带真实 inputs 预览
    const remoteRes = await pairTestDevice({ post: async (path, body) => (await req("POST", path, body)).json }, { id: "edge-mac", name: "Edge Mac" });
    assert.ok(remoteRes.token);
    const syncRes = await req(
      "POST",
      "/api/v1/devices/edge-mac/sync",
      {
        workers: [
          enrichWorkerSyncEntry({
            key: "write-cmd",
            name: "写操作脚本",
            kind: "script",
            platform: "script",
            command: `${process.execPath} ${scriptPath}`,
            output_mode: "json",
            args_schema: {
              target: { type: "string", flag: "--target", enum: ["staging", "prod"], required: true },
              replicas: { type: "number", flag: "--replicas" },
            },
            approval_policy: "risk",
            enabled: true,
          }),
        ],
      },
      remoteRes.token
    );
    assert.equal(syncRes.status, 200);
    const syncedAgent = rt.store.getAgent("edge-mac--write-cmd");
    assert.equal(syncedAgent.approval_policy, "never");
    assert.equal(syncedAgent.metadata?.local_approval_policy, "always");

    const dispatched = await req("POST", "/api/v1/tasks", {
      to: "edge-mac--write-cmd",
      title: "发布脚本",
      inputs: { target: "prod", replicas: 3 },
    });
    assert.equal(dispatched.status, 201, JSON.stringify(dispatched.json));
    const taskId = dispatched.json.tasks[0].id;
    assert.equal(dispatched.json.tasks[0].state, "auth-required");

    const detail = await req("GET", `/api/v1/tasks/${taskId}`);
    assert.equal(detail.status, 200);
    const authMsg = (detail.json.task.messages || []).find((m) => m.kind === "auth_request");
    assert.ok(authMsg, "存量 risk 应在预检触发 auth_request");
    assert.match(authMsg.body, /target="prod"/);
    assert.match(authMsg.body, /replicas=3/);
    assert.match(authMsg.data.command_preview, /target="prod"/);
    assert.match(authMsg.data.action_summary, /replicas=3/);
    assert.equal(authMsg.data.command_preview.includes(scriptPath), false);
    assert.deepEqual(authMsg.data.inputs, { target: "prod", replicas: 3 });

    // 验证四路展示面均能渲染本次 inputs 预览：
    // a) Web 任务审批控件
    const webHtml = renderTaskAuthControls(detail.json.task);
    assert.match(webHtml, /target=&quot;prod&quot;/);
    // b) 审批短链页 /approve/<token>
    const issued = rt.approvalLinks.issue({
      taskId,
      requestId: authMsg.data.request_id,
      toAgentId: detail.json.task.to_agent_id,
    });
    const approvePage = await fetch(`${rt.url}/approve/${encodeURIComponent(issued.token)}`);
    const approveHtml = await approvePage.text();
    assert.equal(approvePage.status, 200);
    assert.match(approveHtml, /target=&quot;prod&quot;/);
    // c) 飞书审批卡片
    const card = buildApprovalCard({
      task: detail.json.task,
      authReq: authMsg,
      consoleLink: `${rt.url}/#tasks/${taskId}`,
    });
    const cardJson = JSON.stringify(card);
    assert.match(cardJson, /target=\\"prod\\"/);
    assert.match(cardJson, /replicas=3/);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Public views slimming, MCP/HTTP/CLI inputs plumbing & script_input_text_ignored warning", async () => {
  const dir = makeTempDir("ah-script-plumb-");
  const scriptPath = path.join(dir, "tool.mjs");
  fs.writeFileSync(scriptPath, `console.log(JSON.stringify({ ok: true }));\n`, "utf8");
  const ownerToken = "ah_script_plumb_owner";
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: { AH_API_TOKEN: ownerToken },
  });

  try {
    const req = async (method, urlPath, body, token = ownerToken) => {
      const res = await fetch(`${rt.url}${urlPath}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, json: await res.json() };
    };

    // MCP 工具总数保持 20
    assert.equal(MCP_TOOL_REGISTRY.length, 20);

    const devRes = await pairTestDevice({ post: async (path, body) => (await req("POST", path, body)).json }, { id: "mac-studio", name: "Mac Studio" });
    assert.ok(devRes.token);
    const syncStudioRes = await req(
      "POST",
      "/api/v1/devices/mac-studio/sync",
      {
        workers: [
          enrichWorkerSyncEntry({
            key: "quick-check",
            name: "快速巡检",
            kind: "script",
            platform: "script",
            summary: "按日期查考勤",
            command: `${process.execPath} ${scriptPath}`,
            output_mode: "json",
            args_schema: {
              date: { type: "string", flag: "--date", required: false },
              mode: { type: "string", flag: "--mode", enum: ["fast", "full"] },
            },
            approval_policy: "never",
            enabled: true,
          }),
          enrichWorkerSyncEntry(
            {
              key: "claude",
              name: "Claude AI",
              role: "worker",
              platform: "claude",
              summary: "通用编码与推理",
              command: "claude -p",
              models: ["claude-sonnet-4-6"],
              detected_model: "claude-sonnet-4-6",
              thinking_levels: ["low", "high"],
              supports_resume: true,
              enabled: true,
            },
            {
              capabilityCard: {
                detected_model: "claude-sonnet-4-6",
                models: ["claude-sonnet-4-6"],
              },
            }
          ),
        ],
      },
      devRes.token
    );
    assert.equal(syncStudioRes.status, 200);

    const leaderReg = await req("POST", "/api/v1/agents", {
      id: "leader-1",
      name: "Leader 1",
      role: "leader",
      platform: "webhook",
      summary: "调度官",
    });
    assert.equal(leaderReg.status, 201);
    const leaderToken = leaderReg.json.token;
    assert.ok(leaderToken);

    // 1. 公开节点视图瘦身：GET /api/v1/agents（Owner 与 Leader 两种身份）与 MCP a2a_list_agents
    const droppedAiFields = [
      "models",
      "model_catalog",
      "runtime_modes",
      "default_model",
      "default_model_invalid",
      "detected_model",
      "default_thinking",
      "detected_thinking",
      "thinking_levels",
      "thinking_supported",
      "supports_resume",
      "steer_mode",
      "capabilities_reported",
      "can_refresh_models",
    ];
    for (const tok of [ownerToken, leaderToken]) {
      const listRes = await req("GET", "/api/v1/agents", undefined, tok);
      assert.equal(listRes.status, 200);
      const sAg = listRes.json.agents.find((a) => a.id === "mac-studio--quick-check");
      const aiAg = listRes.json.agents.find((a) => a.id === "mac-studio--claude");
      assert.ok(sAg && aiAg);
      assert.equal(sAg.worker_kind, "script");
      assert.equal(sAg.output_mode, "json");
      assert.equal(sAg.approval_policy, "never");
      assert.deepEqual(Object.keys(sAg.args_schema), ["date", "mode"]);
      for (const f of droppedAiFields) {
        assert.equal(f in sAg, false, `script 公开视图不应返回无效 AI 字段 ${f}`);
      }
      assert.ok(Array.isArray(aiAg.models) && aiAg.models.includes("claude-sonnet-4-6"));
    }

    const rawLeaderActor = {
      kind: "agent",
      id: "leader-1",
      role: "leader",
      authenticated: true,
      agent: rt.store.getAgent("leader-1"),
    };
    const mcpCtx = {
      actorKind: "agent",
      agentId: "leader-1",
      role: "leader",
      agent: rawLeaderActor.agent,
      rawActor: rawLeaderActor,
      telemetry: rt.telemetry ?? null,
      store: rt.store,
      taskService: rt.taskService,
      workflowService: rt.workflowService,
      broker: rt.broker,
      fileStore: rt.fileStore,
      schedules: rt.schedules,
      hubUrlResolver: () => rt.url,
      formatAgentsPublicList: (a, opts) =>
        formatAgentsPublicList({ store: rt.store, broker: rt.broker, hubDeviceId: "", telemetry: rt.telemetry }, a, opts),
    };

    const mcpAgents = await handleMcpRpcMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "a2a_list_agents", arguments: {} } },
      mcpCtx
    );
    assert.equal(mcpAgents.error, undefined, JSON.stringify(mcpAgents.error));
    const mcpScript = mcpAgents.result.structuredContent.agents.find((a) => a.id === "mac-studio--quick-check");
    assert.ok(mcpScript);
    for (const f of droppedAiFields) {
      assert.equal(f in mcpScript, false, `MCP a2a_list_agents 不应包含 ${f}`);
    }

    // 2. HTTP POST /api/v1/tasks 错误 params 校验、控制键拦截与 script_input_text_ignored 告警
    const badParams = await req("POST", "/api/v1/tasks", {
      to: "mac-studio--quick-check",
      params: "not-an-object",
      inputs: { date: "2026-12-15" },
    });
    assert.equal(badParams.status, 400);
    assert.equal(badParams.json.error, "invalid_params");

    const ctrlInInputs = await req("POST", "/api/v1/tasks", {
      to: "mac-studio--quick-check",
      inputs: { date: "2026-12-15", command: "rm -rf /" },
    });
    assert.equal(ctrlInInputs.status, 400);

    // 仅传自然语言 input_text 且 inputs 为空 -> 触发 script_input_text_ignored warning
    const warnTask = await req("POST", "/api/v1/tasks", {
      to: "mac-studio--quick-check",
      input_text: "帮我查 2026-12-15 的考勤",
    });
    assert.equal(warnTask.status, 201);
    assert.ok(
      Array.isArray(warnTask.json.warnings) &&
        warnTask.json.warnings.some((w) => w.includes("script_input_text_ignored") && w.includes("date") && w.includes("mode")),
      `应触发 script_input_text_ignored 告警: ${JSON.stringify(warnTask.json.warnings)}`
    );

    // 传入有效 inputs（省略 input_text）-> 无告警
    const okInputsTask = await req("POST", "/api/v1/tasks", {
      to: "mac-studio--quick-check",
      inputs: { date: "2026-12-15", mode: "fast" },
    });
    assert.equal(okInputsTask.status, 201);
    assert.equal(okInputsTask.json.warnings, undefined);
    assert.deepEqual(okInputsTask.json.tasks[0].params.inputs, { date: "2026-12-15", mode: "fast" });

    // 3. MCP a2a_dispatch_task & a2a_create_schedule 支持 inputs（含单步、多步与局部更新）
    const mcpDispatch = await handleMcpRpcMessage(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "a2a_dispatch_task",
          arguments: {
            to: ["mac-studio--quick-check"],
            title: "MCP 结构化调用",
            inputs: { date: "2026-12-15", mode: "full" },
          },
        },
      },
      mcpCtx
    );
    assert.equal(mcpDispatch.error, undefined, JSON.stringify(mcpDispatch));
    assert.equal(mcpDispatch.result.isError, false);
    const createdByMcp = rt.store.getTask(mcpDispatch.result.structuredContent.tasks[0].id);
    assert.deepEqual(createdByMcp.params.inputs, { date: "2026-12-15", mode: "full" });

    // a2a_create_schedule 单步 to + inputs
    const mcpSchedCreate = await handleMcpRpcMessage(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "a2a_create_schedule",
          arguments: {
            schedule_id: "daily-quick-check",
            name: "每日快速巡检",
            every: "1d",
            to: "mac-studio--quick-check",
            inputs: { mode: "fast" },
          },
        },
      },
      mcpCtx
    );
    assert.equal(mcpSchedCreate.error, undefined, JSON.stringify(mcpSchedCreate));
    assert.deepEqual(
      mcpSchedCreate.result.structuredContent.schedule.task_template.steps[0].inputs,
      { mode: "fast" }
    );

    // 局部修改单步定时 inputs
    const mcpSchedUpdate = await handleMcpRpcMessage(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "a2a_create_schedule",
          arguments: {
            schedule_id: "daily-quick-check",
            inputs: { date: "2026-12-16", mode: "full" },
          },
        },
      },
      mcpCtx
    );
    assert.equal(mcpSchedUpdate.error, undefined, JSON.stringify(mcpSchedUpdate));
    assert.deepEqual(
      mcpSchedUpdate.result.structuredContent.schedule.task_template.steps[0].inputs,
      { date: "2026-12-16", mode: "full" }
    );

    // 多步 steps[].inputs
    const mcpMultiSched = await handleMcpRpcMessage(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "a2a_create_schedule",
          arguments: {
            schedule_id: "multi-quick-check",
            name: "多步脚本加汇总",
            every: "1d",
            steps: [
              { name: "执行脚本", agents: ["mac-studio--quick-check"], inputs: { mode: "fast" } },
            ],
            summarize_by: "leader-1",
          },
        },
      },
      mcpCtx
    );
    assert.equal(mcpMultiSched.error, undefined, JSON.stringify(mcpMultiSched));
    assert.deepEqual(
      mcpMultiSched.result.structuredContent.schedule.task_template.steps[0].inputs,
      { mode: "fast" }
    );
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: ah workers add --kind script --test, list, remove, ah task create --inputs, ah agents list", async () => {
  const dir = makeTempDir("ah-script-cli-");
  const scriptsDir = path.join(dir, "scripts");
  fs.mkdirSync(scriptsDir, { recursive: true });
  const okScript = path.join(scriptsDir, "echo-json.mjs");
  const failScript = path.join(scriptsDir, "fail-exit.mjs");
  const badJsonScript = path.join(scriptsDir, "bad-json.mjs");
  const errFieldScript = path.join(scriptsDir, "err-field.mjs");

  fs.writeFileSync(
    okScript,
    `const idx = process.argv.indexOf("--name");
const n = idx >= 0 ? process.argv[idx + 1] : "guest";
console.log(JSON.stringify({ greeting: "hi " + n, summary: "greet " + n, error: null }));\n`,
    "utf8"
  );
  fs.writeFileSync(failScript, `console.error("boom"); process.exit(2);\n`, "utf8");
  fs.writeFileSync(badJsonScript, `console.log("not json output");\n`, "utf8");
  fs.writeFileSync(errFieldScript, `console.log(JSON.stringify({ error: "auth expired" }));\n`, "utf8");

  // 1. 解析器校验：--test 必须是布尔标志，不吞后续位置参数/值
  const parsedFlags = parseSimpleFlags(["workers", "add", "--kind", "script", "--test", "--key", "k1"]);
  assert.equal(parsedFlags.test, true);
  assert.equal(parsedFlags.key, "k1");

  // 2. 拒绝 approval=risk（无论是否带 --test，均报错且绝不写入 workers.json）
  const riskAdd = await runAh([
    "--config", dir,
    "workers", "add",
    "--kind", "script",
    "--key", "bad-risk",
    "--name", "禁用Risk",
    "--command", `${process.execPath} ${okScript}`,
    "--approval", "risk",
  ]);
  assert.notEqual(riskAdd.status, 0);
  assert.match(riskAdd.stderr, /不支持 risk/);
  assert.equal(loadWorkersJson(dir).length, 0);

  // 3. --test 各种失败情形均返回非 0 且绝不写入 workers.json
  for (const badCmd of [failScript, badJsonScript, errFieldScript]) {
    const res = await runAh([
      "--config", dir,
      "workers", "add",
      "--kind", "script",
      "--key", "fail-probe",
      "--name", "失败探测",
      "--command", `${process.execPath} ${badCmd}`,
      "--output-mode", "json",
      "--test",
    ]);
    assert.notEqual(res.status, 0, `${badCmd} 试跑应失败退出非 0`);
    assert.match(res.stderr, /试跑校验失败（未写入 workers\.json）/);
    assert.equal(loadWorkersJson(dir).length, 0, `${badCmd} 试跑失败绝不能写 workers.json`);
  }

  // 缺必填 --test-inputs 也失败且不写盘
  const missingReq = await runAh([
    "--config", dir,
    "workers", "add",
    "--kind", "script",
    "--key", "need-input",
    "--name", "缺参测试",
    "--command", `${process.execPath} ${okScript}`,
    "--args-schema", JSON.stringify({ name: { type: "string", flag: "--name", required: true } }),
    "--test",
  ]);
  assert.notEqual(missingReq.status, 0);
  assert.equal(loadWorkersJson(dir).length, 0);

  // 4. --test 试跑成功 -> 写入 workers.json（干净，无 AI 字段）
  const okAdd = await runAh([
    "--config", dir,
    "workers", "add",
    "--kind", "script",
    "--key", "greeter",
    "--name", "问候快捷命令",
    "--summary", "按名字返回 JSON 问候",
    "--command", `${process.execPath} ${okScript}`,
    "--output-mode", "json",
    "--args-schema", JSON.stringify({ name: { type: "string", flag: "--name", required: true } }),
    "--approval", "always",
    "--timeout", "90",
    "--test",
    "--test-inputs", JSON.stringify({ name: "Alice" }),
  ]);
  assert.equal(okAdd.status, 0, okAdd.stderr);
  assert.match(okAdd.stdout, /试跑校验通过/);
  assert.match(okAdd.stdout, /已写入快捷命令 \(script\): greeter/);

  const savedWorkers = loadWorkersJson(dir);
  assert.equal(savedWorkers.length, 1);
  assert.equal(savedWorkers[0].kind, "script");
  assert.equal(savedWorkers[0].approval_policy, "always");
  assert.equal(savedWorkers[0].timeout_sec, 90);
  assert.equal("models" in savedWorkers[0], false);
  assert.equal("resume_command" in savedWorkers[0], false);

  // 5. ah workers list 展示 [script · json · 参数1个]
  const listRes = await runAh(["--config", dir, "workers", "list"]);
  assert.equal(listRes.status, 0, listRes.stderr);
  assert.match(listRes.stdout, /\[script · json · 参数1个\]/);

  // 6. ah workers remove 提示保留 <configDir>/scripts/ 下的脚本文件而不自动删除
  const rmRes = await runAh(["--config", dir, "workers", "remove", "greeter"]);
  assert.equal(rmRes.status, 0, rmRes.stderr);
  assert.match(rmRes.stdout, /未自动删除/);
  assert.ok(rmRes.stdout.includes("echo-json.mjs"));
  assert.equal(fs.existsSync(okScript), true, "ah workers remove 绝不能自动删除脚本文件");
  assert.equal(loadWorkersJson(dir).length, 0);

  // 7. ah task create --inputs（可省 --text，支持 @file，非法 JSON 报错）与 ah agents list 展示
  const ownerToken = "ah_script_cli_hub_owner";
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: { AH_API_TOKEN: ownerToken },
  });
  try {
    const devRes = rt.store.upsertDevice({ id: "cli-dev", name: "CLI Dev" });
    const syncResp = await fetch(`${rt.url}/api/v1/devices/cli-dev/sync`, {
      method: "POST",
      headers: { Authorization: `Bearer ${devRes.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        workers: [
          enrichWorkerSyncEntry({
            key: "greeter",
            name: "问候快捷命令",
            kind: "script",
            platform: "script",
            summary: "按名字返回 JSON 问候",
            command: `${process.execPath} ${okScript}`,
            output_mode: "json",
            args_schema: {
              name: { type: "string", flag: "--name", required: true },
              lang: { type: "string", flag: "--lang", enum: ["zh", "en"] },
            },
            approval_policy: "never",
            enabled: true,
          }),
          enrichWorkerSyncEntry(
            {
              key: "codex",
              name: "Codex",
              platform: "codex",
              summary: "AI 编程助手",
              command: "codex exec -",
              detected_model: "gpt-5.4",
              enabled: true,
            },
            {
              capabilityCard: {
                detected_model: "gpt-5.4",
                models: ["gpt-5.4"],
              },
            }
          ),
        ],
      }),
    });
    assert.equal(syncResp.status, 200);

    // ah agents list 对脚本展示 [快捷命令]/输出/审批/参数，不打印模型/思考行
    const agentsRes = await runAh(["--config", dir, "--hub", rt.url, "--token", ownerToken, "agents", "list"]);
    assert.equal(agentsRes.status, 0, agentsRes.stderr);
    const lines = agentsRes.stdout.split("\n");
    const scriptHeaderIdx = lines.findIndex((l) => l.includes("cli-dev--greeter"));
    assert.ok(scriptHeaderIdx >= 0, `未在 ah agents list 输出找到 cli-dev--greeter:\n${agentsRes.stdout}`);
    assert.match(lines[scriptHeaderIdx], /\[快捷命令\]/);
    const scriptDetail = lines[scriptHeaderIdx + 1] || "";
    assert.match(scriptDetail, /输出: json/);
    assert.match(scriptDetail, /审批: never/);
    assert.match(scriptDetail, /参数: name\(string, 必填\), lang\(string, 可选, 枚举=zh\|en\)/);
    assert.equal(scriptDetail.includes("模型:"), false);
    assert.equal(scriptDetail.includes("思考:"), false);

    // AI Worker 仍保留模型行
    const aiHeaderIdx = lines.findIndex((l) => l.includes("cli-dev--codex"));
    assert.ok(aiHeaderIdx >= 0);
    assert.match(lines[aiHeaderIdx + 1] || "", /模型:/);

    // ah task create --inputs 支持省略 --text 与 @file
    const inputsFile = path.join(dir, "inputs.json");
    fs.writeFileSync(inputsFile, JSON.stringify({ name: "Bob", lang: "en" }), "utf8");
    const createByFile = await runAh([
      "--config", dir,
      "--hub", rt.url,
      "--token", ownerToken,
      "task", "create",
      "--to", "cli-dev--greeter",
      "--inputs", `@${inputsFile}`,
    ]);
    assert.equal(createByFile.status, 0, createByFile.stderr);
    const createdJson = JSON.parse(createByFile.stdout);
    assert.deepEqual(createdJson.tasks[0].params.inputs, { name: "Bob", lang: "en" });

    // 非法 --inputs 数组被拒绝
    const badInputs = await runAh([
      "--config", dir,
      "--hub", rt.url,
      "--token", ownerToken,
      "task", "create",
      "--to", "cli-dev--greeter",
      "--inputs", "[1,2,3]",
    ]);
    assert.notEqual(badInputs.status, 0);
    assert.match(badInputs.stderr, /必须是 JSON 对象/);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Web UI script components: binary approval select without risk & AI guide copy button", async () => {
  const { setState } = await import("../src/web/state.js");
  const { renderAddWorkerModal, resetAddWorkerModalState } = await import("../src/web/components/add-worker-modal.js");
  const { renderAgentDrawer } = await import("../src/web/components/agent-drawer.js");

  const prevDoc = globalThis.document;
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  let copiedValue = "";

  const makeMockRoot = () => {
    const root = {
      innerHTML: "",
      style: {},
      className: "",
      listeners: {},
      querySelector(sel) {
        if (sel === "[data-worker-modal-backdrop]" || sel === "[data-drawer-backdrop]") return null;
        if (sel === "#btn-copy-script-ai-guide" || sel === "#drawer-copy-script-ai-guide") {
          return {
            addEventListener(ev, fn) {
              if (!root.listeners[sel]) root.listeners[sel] = [];
              root.listeners[sel].push(fn);
            },
          };
        }
        if (sel === ".toast-container") return { appendChild() {} };
        return null;
      },
      querySelectorAll() {
        return [];
      },
      addEventListener() {},
    };
    return root;
  };

  try {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (text) => {
            copiedValue = text;
          },
        },
      },
    });
    globalThis.document = {
      createElement() {
        return { className: "", textContent: "", style: {}, remove() {} };
      },
      getElementById() {
        return { appendChild() {}, className: "", textContent: "", innerHTML: "" };
      },
      querySelector() {
        return null;
      },
      body: { appendChild() {} },
    };

    resetAddWorkerModalState("script");
    setState({
      showAddWorkerDeviceId: "local-dev",
      state: { devices: [{ id: "local-dev", name: "本机", is_local: true }], agents: [] },
    });
    const modalRoot = makeMockRoot();
    renderAddWorkerModal(modalRoot);
    assert.ok(!modalRoot.innerHTML.includes('value="risk"'), "新增快捷命令表单不应包含 risk 选项");
    assert.match(modalRoot.innerHTML, /value="never"/);
    assert.match(modalRoot.innerHTML, /value="always"/);
    assert.match(modalRoot.innerHTML, /复制这句话让本机 AI 助手帮你建/);
    assert.ok(modalRoot.listeners["#btn-copy-script-ai-guide"]?.length === 1);
    await modalRoot.listeners["#btn-copy-script-ai-guide"][0]();
    assert.match(copiedValue, /ah workers add --kind script/);

    // 抽屉对存量 risk 脚本展示为 always（无 risk 选项）并带一键复制引导语
    setState({
      selectedAgentId: "local-dev--s1",
      state: {
        devices: [{ id: "local-dev", name: "本机", is_local: true }],
        agents: [
          {
            id: "local-dev--s1",
            name: "测试快捷命令",
            kind: "worker",
            worker_kind: "script",
            device_id: "local-dev",
            worker_key: "s1",
            role: "worker",
            platform: "script",
            summary: "读数据",
            output_mode: "json",
            args_schema: {},
            approval_policy: "risk",
            enabled: true,
            online: true,
            telemetry: null,
          },
        ],
        tasks: [],
        schedules: [],
        controllers: [],
        oauth_grants: [],
      },
    });
    const drawerRoot = makeMockRoot();
    renderAgentDrawer(drawerRoot);
    assert.ok(!drawerRoot.innerHTML.includes('value="risk"'), "脚本详情抽屉不应包含 risk 选项");
    assert.match(drawerRoot.innerHTML, /option value="always" selected/);
    assert.match(drawerRoot.innerHTML, /让本机 AI 助手帮你建\/改参数/);
    assert.ok(drawerRoot.listeners["#drawer-copy-script-ai-guide"]?.length === 1);
    copiedValue = "";
    await drawerRoot.listeners["#drawer-copy-script-ai-guide"][0]();
    assert.match(copiedValue, /ah workers add --kind script --key s1/);
    await new Promise((r) => setTimeout(r, 15));
  } finally {
    globalThis.document = prevDoc;
    if (prevNavDesc) Object.defineProperty(globalThis, "navigator", prevNavDesc);
    else delete globalThis.navigator;
    setState({ showAddWorkerDeviceId: null, selectedAgentId: null });
  }
});

test("script-worker QA regressions: @~/ paths, script->agent overwrite, SKILL.md example, strict types, schedule inputs & workspaces", async () => {
  const dir = makeTempDir("ah-sw-qa-reg-");
  const fakeHome = path.join(dir, "home");
  const cfgDir = path.join(fakeHome, ".a2a-hub");
  const scriptsDir = path.join(cfgDir, "scripts");
  const docsDir = path.join(fakeHome, "Documents");
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.mkdirSync(path.join(docsDir, "SecretPersonalFolder"), { recursive: true });

  try {
    // 1) expandHomePath / readJsonObjectFlag("@~/...") / findReferencedScriptsUnderConfigDir with ~/ and custom homeDir
    assert.equal(expandHomePath("~/a/b.json", { homeDir: fakeHome }), path.join(fakeHome, "a", "b.json"));
    assert.equal(expandHomePath("~/a/b.json", { homeDir: "/tmp/demo-home", platform: "darwin" }), "/tmp/demo-home/a/b.json");
    assert.equal(expandHomePath("~/a/b.json", { homeDir: "C:\\Users\\demo", platform: "win32" }), "C:\\Users\\demo\\a\\b.json");
    const tildeSchemaPath = path.join(fakeHome, "my-schema.json");
    fs.writeFileSync(tildeSchemaPath, JSON.stringify({ date: { type: "string", flag: "--date" } }), "utf8");
    const loadedFromTilde = readJsonObjectFlag("@~/my-schema.json", "--args-schema", { homeDir: fakeHome });
    assert.equal(loadedFromTilde.date.flag, "--date");

    const sampleScript = path.join(scriptsDir, "check-sample.mjs");
    fs.writeFileSync(
      sampleScript,
      `const idx = process.argv.indexOf("--date");\nconst d = idx >= 0 ? process.argv[idx + 1] : "today";\nprocess.stdout.write(JSON.stringify({ ok: true, date: d, summary: "date=" + d }));\n`,
      "utf8"
    );
    const spaceScript = path.join(scriptsDir, "my check.mjs");
    fs.writeFileSync(spaceScript, `process.stdout.write('{"ok":true}');\n`, "utf8");

    const refsTilde = findReferencedScriptsUnderConfigDir(
      { key: "s", kind: "script", command: "node ~/.a2a-hub/scripts/check-sample.mjs" },
      cfgDir,
      { homeDir: fakeHome }
    );
    assert.equal(refsTilde.length, 1);
    assert.equal(fs.realpathSync(refsTilde[0]), fs.realpathSync(sampleScript));

    const refsSpace = findReferencedScriptsUnderConfigDir(
      { key: "s2", kind: "script", command: `node "~/.a2a-hub/scripts/my check.mjs"` },
      cfgDir,
      { homeDir: fakeHome }
    );
    assert.equal(refsSpace.length, 1);
    assert.equal(fs.realpathSync(refsSpace[0]), fs.realpathSync(spaceScript));

    // 2) 非字符串 approval_policy 严格拒绝（防止 ["always"] 经 String() 蒙混过关）
    assert.throws(
      () => normalizeScriptApprovalPolicy(["always"], { strict: true }),
      (err) => err.code === "invalid_approval_policy"
    );
    assert.equal(normalizeScriptApprovalPolicy(["never"], { strict: false }), "always");

    // 3) 默认快捷命令不扫描 ~/Documents 暴露无关工作区；显式配置 workspace_root 时照常生效
    const defaultScriptSync = enrichWorkerSyncEntry(
      { key: "s-no-ws", kind: "script", name: "NoWS", command: `"${process.execPath}" "${sampleScript}"`, output_mode: "json" },
      { homeDir: fakeHome }
    );
    assert.deepEqual(defaultScriptSync.workspaces, []);
    const customWsRoot = path.join(dir, "proj-root");
    fs.mkdirSync(path.join(customWsRoot, "repo-a"), { recursive: true });
    const explicitScriptSync = enrichWorkerSyncEntry(
      {
        key: "s-with-ws",
        kind: "script",
        name: "WithWS",
        command: `"${process.execPath}" "${sampleScript}"`,
        output_mode: "json",
        workspace_root: customWsRoot,
      },
      { homeDir: fakeHome }
    );
    assert.deepEqual(explicitScriptSync.workspaces, ["repo-a"]);

    // 4) skills/ah/SKILL.md 第 7 节标准示例命令在真实 --test 下可直接跑通落盘
    const fakeHomeEnv = { HOME: fakeHome, USERPROFILE: fakeHome };
    const ahSkillMd = fs.readFileSync(path.resolve("skills/ah/SKILL.md"), "utf8");
    const cmdBlockMatch = ahSkillMd.match(/### 7\.[\s\S]*?```sh\r?\n([\s\S]*?)```/);
    assert.ok(cmdBlockMatch, "skills/ah/SKILL.md 第 7 节应包含可执行 sh 示例块");
    const joinedCmd = cmdBlockMatch[1].replace(/\\\r?\n/g, " ").trim();
    const skillArgv = joinedCmd
      .replace(/^ah\s+/, "")
      .match(/(?:'[^']*'|"[^"]*"|\S+)/g)
      .map((t) => ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) ? t.slice(1, -1) : t);
    const skillRun = await runAh(["--config", cfgDir, ...skillArgv], { env: fakeHomeEnv });
    assert.equal(skillRun.status, 0, `SKILL.md 示例应可直接运行成功，实际 stderr=${skillRun.stderr}, stdout=${skillRun.stdout}`);
    assert.match(skillRun.stdout, /试跑校验通过/);

    // 5) 反向覆盖 script -> agent 彻底清除 kind / output_mode / args_schema，且 remove ~/.a2a-hub/scripts/ 触发清理提示但不删文件
    const remDry = await runAh(["--config", cfgDir, "workers", "remove", "check-sample"], { env: fakeHomeEnv });
    assert.equal(remDry.status, 0, remDry.stderr);
    assert.match(remDry.stdout, /关联了脚本目录中的文件/);
    assert.ok(fs.existsSync(sampleScript), "workers remove 绝不得删除用户脚本文件");

    // 重建 script 再反向覆盖为普通 agent
    const addScriptAgain = await runAh(
      [
        "--config", cfgDir,
        "workers", "add",
        "--kind", "script",
        "--key", "flip-worker",
        "--name", "Flip",
        "--command", `"${process.execPath}" "${sampleScript}"`,
        "--args-schema", "@~/my-schema.json",
        "--test",
      ],
      { env: fakeHomeEnv }
    );
    assert.equal(addScriptAgain.status, 0, addScriptAgain.stderr);
    assert.equal(loadWorkersJson(cfgDir).find((w) => w.key === "flip-worker")?.kind, "script");

    const flipToAgent = await runAh(
      [
        "--config", cfgDir,
        "workers", "add",
        "--key", "flip-worker",
        "--name", "FlipAgent",
        "--command", "echo hi",
        "--approval", "risk",
      ],
      { env: fakeHomeEnv }
    );
    assert.equal(flipToAgent.status, 0, flipToAgent.stderr);
    const flipped = loadWorkersJson(cfgDir).find((w) => w.key === "flip-worker");
    assert.equal("kind" in flipped, false, "反向切回 agent 不得残留 kind");
    assert.equal("output_mode" in flipped, false, "反向切回 agent 不得残留 output_mode");
    assert.equal("args_schema" in flipped, false, "反向切回 agent 不得残留 args_schema");
    assert.equal(flipped.approval_policy, "always");

    // 6) Live Hub: HTTP inputs:null 拒绝、非 script 目标传 inputs 告警、数组 approval_policy 拒绝、MCP 多步顶层 inputs 拒绝、docs/boundaries.md 共识计数一致
    const hubDir = path.join(dir, "hub");
    fs.mkdirSync(hubDir, { recursive: true });
    const localDevId = "local-qa";
    fs.writeFileSync(path.join(hubDir, "config.json"), JSON.stringify({ mode: "hub", deviceId: localDevId }, null, 2), "utf8");
    const ownerToken = "ah_qa_reg_owner";
    const rt = await startHubRuntime({
      configDir: hubDir,
      listen: "127.0.0.1:0",
      withDeviceDaemon: true,
      env: { AH_API_TOKEN: ownerToken },
    });
    const baseUrl = rt.url;
    const apiReq = async (method, urlPath, body = null, token = ownerToken) => {
      const res = await fetch(`${baseUrl}${urlPath}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body !== null ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== null ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, json: await res.json().catch(() => ({})) };
    };
    try {
      const reg = await pairTestDevice({ post: async (path, body) => (await apiReq("POST", path, body)).json }, { id: "qa-dev", name: "QA Dev" });
    assert.ok(reg.token);
      const devToken = reg.token;

      // 数组 approval_policy 在 POST /devices/:localHubId/workers 上应返回 400 invalid_approval_policy
      const badArrApproval = await apiReq("POST", `/api/v1/devices/${encodeURIComponent(localDevId)}/workers`, {
        key: "bad-arr",
        kind: "script",
        name: "BadArr",
        command: `node ${sampleScript}`,
        approval_policy: ["always"],
      });
      assert.equal(badArrApproval.status, 400);
      assert.equal(badArrApproval.json.error, "invalid_approval_policy");

      const syncRes = await apiReq(
        "POST",
        "/api/v1/devices/qa-dev/sync",
        {
          workers: [
            enrichWorkerSyncEntry(
              {
                key: "sc1",
                kind: "script",
                name: "脚本1",
                command: `"${process.execPath}" "${sampleScript}"`,
                output_mode: "json",
                args_schema: { date: { type: "string", flag: "--date" } },
                approval_policy: "never",
                enabled: true,
              },
              { homeDir: fakeHome }
            ),
            enrichWorkerSyncEntry(
              {
                key: "ai1",
                name: "AI1",
                platform: "claude",
                command: "echo ai",
                enabled: true,
              },
              { homeDir: fakeHome }
            ),
          ],
        },
        devToken
      );
      assert.equal(syncRes.status, 200);

      // 公开视图脚本空 workspaces 不再暴露
      const pubAgents = await apiReq("GET", "/api/v1/agents");
      const pubSc = pubAgents.json.agents.find((a) => a.id === "qa-dev--sc1");
      assert.equal("workspaces" in pubSc, false);

      // HTTP inputs:null 与 params.inputs:null 均返回 400 invalid_script_input
      const nullTop = await apiReq("POST", "/api/v1/tasks", { to: "qa-dev--sc1", inputs: null });
      assert.equal(nullTop.status, 400);
      assert.equal(nullTop.json.error, "invalid_script_input");
      const nullParam = await apiReq("POST", "/api/v1/tasks", { to: "qa-dev--sc1", params: { inputs: null } });
      assert.equal(nullParam.status, 400);
      assert.equal(nullParam.json.error, "invalid_script_input");

      // 向普通 AI Agent 传 inputs 给出非阻断告警 [non_script_inputs_ignored]
      const aiWithInputs = await apiReq("POST", "/api/v1/tasks", {
        to: "qa-dev--ai1",
        input_text: "请帮我检查",
        inputs: { date: "2026-12-15" },
      });
      assert.equal(aiWithInputs.status, 201);
      assert.ok(
        (aiWithInputs.json.warnings || []).some((w) => w.includes("[non_script_inputs_ignored]")),
        `期望告警包含 [non_script_inputs_ignored]，实际: ${JSON.stringify(aiWithInputs.json.warnings)}`
      );

      // MCP a2a_create_schedule 多步定时同时传顶层 inputs 或仅传顶层 inputs 报错 ambiguous_inputs_target
      const leaderReg = await apiReq("POST", "/api/v1/agents", {
        id: "qa-leader",
        name: "QA Leader",
        role: "leader",
        platform: "custom",
      });
      assert.equal(leaderReg.status, 201);
      const rawLeaderActor = {
        kind: "agent",
        id: "qa-leader",
        role: "leader",
        authenticated: true,
        agent: rt.store.getAgent("qa-leader"),
      };
      const mcpCtx = {
        actorKind: "agent",
        agentId: "qa-leader",
        role: "leader",
        agent: rawLeaderActor.agent,
        rawActor: rawLeaderActor,
        telemetry: rt.telemetry ?? null,
        store: rt.store,
        broker: rt.broker,
        taskService: rt.taskService,
        workflowService: rt.workflowService,
        schedules: rt.schedules,
        fileStore: rt.fileStore,
        hubUrlResolver: () => baseUrl,
      };
      const callMcp = async (name, args) =>
        handleMcpRpcMessage(
          { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
          mcpCtx
        );

      const ambCreate = await callMcp("a2a_create_schedule", {
        schedule_id: "qa-multi-amb",
        every: "1d",
        steps: [
          { name: "s1", agents: ["qa-dev--sc1"], inputs: { date: "2026-12-15" } },
          { name: "s2", agents: ["qa-dev--ai1"], instruction: "总结" },
        ],
        inputs: { date: "2026-12-16" },
      });
      assert.equal(ambCreate.result?.isError, true);
      assert.match(ambCreate.result?.content?.[0]?.text || "", /ambiguous_inputs_target|steps\[\]\.inputs/);

      const multiCreate = await callMcp("a2a_create_schedule", {
        schedule_id: "qa-multi-ok",
        every: "1d",
        steps: [
          { name: "s1", agents: ["qa-dev--sc1"], inputs: { date: "2026-12-15" } },
          { name: "s2", agents: ["qa-dev--ai1"], instruction: "总结" },
        ],
      });
      assert.equal(Boolean(multiCreate.result?.isError), false);

      const multiPatchTopInputs = await callMcp("a2a_create_schedule", {
        schedule_id: "qa-multi-ok",
        inputs: { date: "2026-12-16" },
      });
      assert.equal(multiPatchTopInputs.result?.isError, true);
      assert.match(multiPatchTopInputs.result?.content?.[0]?.text || "", /ambiguous_inputs_target|多步定时任务/);
    } finally {
      await rt.stop();
    }

    // 7) docs/boundaries.md §8 六条架构共识编号一致性
    const boundariesMd = fs.readFileSync(path.resolve("docs/boundaries.md"), "utf8");
    const sec8 = boundariesMd.split("## 8. Script Worker")[1]?.split("### Script Worker 准入三问")[0] || "";
    const numberedItems = sec8.match(/^\d+\.\s+\*\*/gm) || [];
    assert.equal(numberedItems.length, 6, "docs/boundaries.md §8 应正好包含 6 条架构共识");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
