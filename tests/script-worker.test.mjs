import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { enrichWorkerSyncEntry, validateWorkerCommand } from "../src/core/cli-catalog.mjs";
import { controlKeysIn, saveWorkersJson } from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { ExternalNotifier } from "../src/core/notifier.mjs";
import { evaluateNotifyRule, normalizeNotifyRule } from "../src/core/playbooks.mjs";
import { runDetachedArgv } from "../src/core/proc.mjs";
import {
  buildScriptArgvFromInputs,
  expandHomeToken,
  isScriptWorker,
  normalizeArgsSchema,
  parseScriptOutput,
  resolveScriptCommandSpec,
  summarizeArgsSchemaForSync,
  validateScriptInputs,
} from "../src/core/script-worker.mjs";
import { renderAgentCard } from "../src/web/components/agent-card.js";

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

test("DeviceDaemon: script skips probeModelsFn, skips risk scan on inputs, and writes full JSON receipt.data", async () => {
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
      approval_policy: "risk",
      enabled: true,
    },
  ]);

  let probeCalled = 0;
  const completed = [];
  const failed = [];
  const authReq = [];
  const mockClient = {
    heartbeat: async () => ({ ok: true }),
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

    // P2-3 回归：approval_policy="risk" 不再对白名单 inputs 值误触审批
    await daemon.executeTask({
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

    await daemon.executeTask({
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

    const devRes = await req("POST", "/api/v1/devices", { id: "mba", name: "MacBook Air" });
    assert.equal(devRes.status, 201);
    const devToken = devRes.json.device_token;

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
    assert.match(cardHtml, /参数 2/);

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
