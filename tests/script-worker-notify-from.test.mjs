import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { saveWorkersJson } from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { handleMcpRpcMessage } from "../src/core/mcp-server.mjs";
import { MCP_TOOL_REGISTRY } from "../src/core/mcp/tools.mjs";
import { ExternalNotifier } from "../src/core/notifier.mjs";
import {
  evaluateNotifyRule,
  extractNotifyBarkGroup,
  normalizeGateRule,
  normalizeNotifyRule,
} from "../src/core/playbooks.mjs";
import {
  parseScriptInputFromRef,
  validateScriptInputs,
} from "../src/core/script-worker.mjs";
import { setState } from "../src/web/state.js";
import {
  bindHubFormEvents,
  buildHubSchedulePayload,
  createHubFormDraft,
  renderHubNotifyRuleSection,
  renderHubStepsEditor,
  renderHubSummarizeSection,
} from "../src/web/components/schedule-form.js";

function makeTempDir(prefix = "ah-sw-p0p1-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runPython(scriptPath, args = [], { env = {} } = {}) {
  return new Promise((resolve) => {
    execFile(
      "python3",
      [scriptPath, ...args],
      { encoding: "utf8", env: { ...process.env, ...env }, timeout: 15_000 },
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

function makeMockDomElement(attrs = {}) {
  const listeners = new Map();
  const classes = new Set(String(attrs.className || "").split(/\s+/).filter(Boolean));
  return {
    tagName: attrs.tagName || "INPUT",
    type: attrs.type || "text",
    value: attrs.value ?? "",
    checked: Boolean(attrs.checked),
    disabled: Boolean(attrs.disabled),
    required: Boolean(attrs.required),
    innerHTML: "",
    textContent: attrs.textContent || "",
    classList: {
      add: (...c) => c.forEach((x) => classes.add(x)),
      remove: (...c) => c.forEach((x) => classes.delete(x)),
      toggle: (c, force) => {
        if (force === true) classes.add(c);
        else if (force === false) classes.delete(c);
        else if (classes.has(c)) classes.delete(c);
        else classes.add(c);
      },
      contains: (c) => classes.has(c),
    },
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
    },
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    async dispatch(ev, eventObj = {}) {
      for (const fn of [...(listeners.get(ev) || [])]) {
        await fn({ target: this, ...eventObj });
      }
    },
    querySelector: () => null,
    querySelectorAll: () => [],
  };
}

test("P0-1: multi-branch notify_rule, title_field fallback, op=always, bark group/volume, and paused_error group inheritance", async () => {
  // 1) 单对象向下兼容
  const singleNorm = normalizeNotifyRule({
    source: "data",
    field: "checked",
    op: "eq",
    value: false,
    title: "未打卡",
    bark: { level: "critical", sound: "alarm", call: true, group: " 打卡 ", volume: 0 },
  });
  assert.equal(Array.isArray(singleNorm), false);
  assert.deepEqual(singleNorm.bark, {
    level: "critical",
    sound: "alarm",
    call: true,
    group: "打卡",
    volume: 0,
  });

  // 2) 多分支数组（3 条：missing / checked / always 兜底），首条命中即短路
  const multiRules = normalizeNotifyRule([
    {
      source: "data",
      field: "status",
      op: "eq",
      value: "missing",
      title_field: "notify_title",
      title: "⚠️ 静态未打卡标题",
      message_field: "notify_body",
      bark: { level: "critical", sound: "alarm", call: true, group: "打卡", volume: 8 },
    },
    {
      source: "data",
      field: "status",
      op: "eq",
      value: "checked",
      title_field: "notify_title",
      title: "✅ 静态已打卡标题",
      message_field: "notify_body",
      bark: { level: "active", group: "打卡", volume: 0 },
    },
    {
      op: "always",
      title_field: "notify_title",
      title: "ℹ️ 默认兜底",
      message_field: "summary",
      bark: { level: "passive", group: "打卡" },
    },
  ]);
  assert.equal(Array.isArray(multiRules), true);
  assert.equal(multiRules.length, 3);
  assert.equal(multiRules[2].source, "data");
  assert.equal(multiRules[2].field, "");
  assert.equal(multiRules[2].op, "always");

  const evalMissing = evaluateNotifyRule(multiRules, [
    {
      receipt: {
        data: {
          status: "missing",
          notify_title: "⚠️ 忘记打上班卡了！",
          notify_body: "2026-12-16 尚未检测到上班打卡记录",
        },
      },
    },
  ]);
  assert.equal(evalMissing.passed, true);
  assert.equal(evalMissing.matched_rule_index, 0);
  assert.equal(evalMissing.title, "⚠️ 忘记打上班卡了！");
  assert.equal(evalMissing.message, "2026-12-16 尚未检测到上班打卡记录");
  assert.deepEqual(evalMissing.bark, { level: "critical", sound: "alarm", call: true, group: "打卡", volume: 8 });

  // title_field 缺失/空白/非标量（对象/数组/null）时自动回退静态 title；volume=0 保留
  const evalCheckedFallbackTitle = evaluateNotifyRule(multiRules, [
    {
      receipt: {
        data: {
          status: "checked",
          notify_title: { nested: "bad" },
          notify_body: "已打上班卡（08:15:50）",
        },
      },
    },
  ]);
  assert.equal(evalCheckedFallbackTitle.passed, true);
  assert.equal(evalCheckedFallbackTitle.matched_rule_index, 1);
  assert.equal(evalCheckedFallbackTitle.title, "✅ 静态已打卡标题");
  assert.strictEqual(evalCheckedFallbackTitle.bark.volume, 0);

  // 第 3 条 always 兜底命中；0 tasks 时不命中
  const evalAlways = evaluateNotifyRule(multiRules, [
    { receipt: { data: { status: "other", notify_title: "   ", summary: "其他状态" } } },
  ]);
  assert.equal(evalAlways.passed, true);
  assert.equal(evalAlways.matched_rule_index, 2);
  assert.equal(evalAlways.title, "ℹ️ 默认兜底");
  assert.equal(evalAlways.message, "其他状态");
  assert.equal(evaluateNotifyRule(multiRules, []).passed, false);
  assert.equal(evaluateNotifyRule(multiRules, []).matched_rule_index, null);

  // 未命中返回 passed: false 且 matched_rule_index: null
  const noFallback = multiRules.slice(0, 2);
  const evalNonWorkday = evaluateNotifyRule(noFallback, [{ receipt: { data: { status: "non_workday" } } }]);
  assert.equal(evalNonWorkday.passed, false);
  assert.equal(evalNonWorkday.matched_rule_index, null);

  // gate_rule 严禁接受 op: "always"
  assert.throws(
    () => normalizeGateRule({ source: "data", op: "always" }),
    (err) => err.code === "invalid_gate_rule"
  );

  // 边界与非法校验（含分支下标报错）
  assert.throws(() => normalizeNotifyRule([]), (err) => err.code === "invalid_notify_rule");
  assert.throws(
    () => normalizeNotifyRule(Array.from({ length: 7 }, () => ({ op: "always" }))),
    (err) => err.code === "invalid_notify_rule"
  );
  assert.throws(
    () => normalizeNotifyRule([{ op: "always" }, { op: "always", bark: { group: "bad\nline" } }]),
    (err) => err.code === "invalid_notify_rule" && /notify_rule\[1\]/.test(err.message)
  );
  assert.throws(
    () => normalizeNotifyRule({ op: "always", bark: { group: "a".repeat(49) } }),
    (err) => err.code === "invalid_notify_rule"
  );
  for (const badVol of [-1, 11, 1.5, "5", true, NaN]) {
    assert.throws(
      () => normalizeNotifyRule({ op: "always", bark: { volume: badVol } }),
      (err) => err.code === "invalid_notify_rule"
    );
  }
  assert.throws(
    () => normalizeNotifyRule({ op: "always", title_field: "__proto__.x" }),
    (err) => err.code === "invalid_notify_rule"
  );
  assert.throws(
    () => normalizeNotifyRule({ op: "always", title_field: "a.b.c.d.e.f.g.h.i" }),
    (err) => err.code === "invalid_notify_rule"
  );
  assert.throws(
    () => normalizeNotifyRule({ op: "always", value: { bad: 1 } }),
    (err) => err.code === "invalid_notify_rule"
  );

  // extractNotifyBarkGroup 容错不抛异常
  assert.equal(extractNotifyBarkGroup(multiRules), "打卡");
  assert.equal(extractNotifyBarkGroup({ bark: { group: "坏\n组" } }), "");
  assert.equal(extractNotifyBarkGroup(null), "");

  // ExternalNotifier Bark 载荷与 paused_error 分组继承断言（绝不透传 critical/call/sound/volume）
  const barkPosts = [];
  const notifier = new ExternalNotifier(
    { AH_BARK_URL: "https://api.day.app/testkey", AH_NOTIFY_ON: "action" },
    {
      fetchFn: async (_url, init) => {
        barkPosts.push(JSON.parse(init.body));
        return { ok: true };
      },
    }
  );
  notifier.handleEvent({
    type: "workflow.completed",
    seq: 1,
    runId: "wf_1",
    title: "早班打卡",
    notify_matched: true,
    notify_title: evalMissing.title,
    notify_message: evalMissing.message,
    notify_bark: evalMissing.bark,
  });
  notifier.handleEvent({
    type: "workflow.completed",
    seq: 2,
    runId: "wf_2",
    title: "早班打卡",
    notify_matched: true,
    notify_title: evalCheckedFallbackTitle.title,
    notify_message: evalCheckedFallbackTitle.message,
    notify_bark: evalCheckedFallbackTitle.bark,
  });
  notifier.handleEvent({
    type: "workflow.paused_error",
    seq: 3,
    runId: "wf_3",
    stepIndex: 0,
    stepName: "查卡",
    title: "早班打卡",
    error: "token expired",
    notify_bark: { group: "打卡", level: "critical", call: true, sound: "alarm", volume: 10 },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(barkPosts.length, 3);
  assert.equal(barkPosts[0].group, "打卡");
  assert.equal(barkPosts[0].level, "critical");
  assert.equal(barkPosts[0].sound, "alarm");
  assert.equal(barkPosts[0].call, "1");
  assert.equal(barkPosts[0].volume, 8);
  assert.equal(barkPosts[1].group, "打卡");
  assert.equal(barkPosts[1].level, "active");
  assert.equal(barkPosts[1].call, undefined);
  assert.strictEqual(barkPosts[1].volume, 0);
  assert.equal(barkPosts[2].group, "打卡");
  assert.equal(barkPosts[2].level, undefined);
  assert.equal(barkPosts[2].call, undefined);
  assert.equal(barkPosts[2].sound, undefined);
  assert.equal(barkPosts[2].volume, undefined);
});

test("P0-2: examples/scripts/wecom-checkin.py normalizes morning/evening/all/non_workday and fails closed on errors", async () => {
  const dir = makeTempDir("ah-wecom-wrap-");
  const wrapperPath = path.resolve("examples/scripts/wecom-checkin.py");
  const mockUpstream = path.join(dir, "mock_check_attendance.py");
  const mockJsonPath = path.join(dir, "mock_out.json");

  fs.writeFileSync(
    mockUpstream,
    `import os, sys, json
mode = os.environ.get("MOCK_MODE", "ok")
if mode == "exit1":
    sys.stderr.write("network error\\n")
    sys.exit(1)
if mode == "bad_json":
    print("Warning: garbage\\n{not json")
    sys.exit(0)
if mode == "array_root":
    print("[1, 2, 3]")
    sys.exit(0)
if mode == "err_field":
    print(json.dumps({"error": "获取access_token失败: invalid"}, ensure_ascii=False))
    sys.exit(0)
with open(os.environ["MOCK_JSON_PATH"], "r", encoding="utf-8") as f:
    print(f.read())
`,
    "utf8"
  );

  try {
    const baseEnv = {
      WECOM_CHECKIN_SCRIPT: mockUpstream,
      WECOM_CHECKIN_RUNNER: "python3",
      MOCK_JSON_PATH: mockJsonPath,
    };

    // 1) 上班已打卡 + 过滤无效占位记录（未打卡 / 1970-01-01）+ 多条取最早/最晚
    fs.writeFileSync(
      mockJsonPath,
      JSON.stringify({
        query_start: "2026-12-16",
        query_end: "2026-12-16",
        total_records: 5,
        records: [
          { checkin_type: "上班打卡", exception_type: "未打卡", checkin_time: "09:00:00", checkin_date: "2026-12-16" },
          { checkin_type: "上班打卡", exception_type: "正常", checkin_time: "08:00:00", checkin_date: "1970-01-01" },
          { checkin_type: "上班打卡", exception_type: "正常", checkin_time: "08:25:10", checkin_date: "2026-12-16" },
          { checkin_type: "上班打卡", exception_type: "正常", checkin_time: "08:15:50", checkin_date: "2026-12-16" },
          { checkin_type: "下班打卡", exception_type: "未打卡", checkin_time: "18:00:00", checkin_date: "2026-12-16" },
        ],
        workday: { date: "2026-12-16", is_workday: true },
        summary: ["2026-12-16 已打上班卡（08:15:50），未打下班卡。"],
      }),
      "utf8"
    );

    const morningOk = await runPython(wrapperPath, ["--shift", "morning", "--date", "2026-12-16", "--workday-only"], { env: baseEnv });
    assert.equal(morningOk.status, 0, morningOk.stderr || morningOk.stdout);
    const mData = JSON.parse(morningOk.stdout);
    assert.equal(mData.status, "checked");
    assert.equal(mData.checked, true);
    assert.equal(mData.shift, "morning");
    assert.equal(mData.checkin_time, "08:15:50");
    assert.equal(mData.morning_checked, true);
    assert.equal(mData.evening_checked, false);
    assert.equal(mData.query_start, "2026-12-16");
    assert.equal(mData.records.length, 5);
    assert.equal(mData.workday.is_workday, true);
    assert.match(mData.notify_title, /上班卡已打/);

    const eveningMiss = await runPython(wrapperPath, ["--shift", "evening", "--date", "2026-12-16"], { env: baseEnv });
    assert.equal(eveningMiss.status, 0);
    const eData = JSON.parse(eveningMiss.stdout);
    assert.equal(eData.status, "missing");
    assert.equal(eData.checked, false);
    assert.equal(eData.checkin_time, null);
    assert.match(eData.notify_title, /忘记打下班卡/);

    const allPartial = await runPython(wrapperPath, ["--shift", "all", "--date", "2026-12-16"], { env: baseEnv });
    assert.equal(allPartial.status, 0);
    const allData = JSON.parse(allPartial.stdout);
    assert.equal(allData.status, "missing");
    assert.equal(allData.checked, false);
    assert.equal(allData.morning_checkin_time, "08:15:50");
    assert.equal(allData.evening_checkin_time, null);
    assert.equal(allData.checkin_time, "08:15:50");

    // 2) 多条下班打卡取最晚 + shift=all 双卡均打
    fs.writeFileSync(
      mockJsonPath,
      JSON.stringify({
        query_start: "2026-12-16",
        query_end: "2026-12-16",
        total_records: 3,
        records: [
          { checkin_type: "上班打卡", exception_type: "正常", checkin_time: "08:15:50", checkin_date: "2026-12-16" },
          { checkin_type: "下班打卡", exception_type: "正常", checkin_time: "18:01:00", checkin_date: "2026-12-16" },
          { checkin_type: "下班打卡", exception_type: "正常", checkin_time: "19:18:22", checkin_date: "2026-12-16" },
        ],
        workday: { date: "2026-12-16", is_workday: true },
      }),
      "utf8"
    );
    const allOk = await runPython(wrapperPath, ["--shift", "all", "--date", "2026-12-16"], { env: baseEnv });
    assert.equal(allOk.status, 0);
    const allOkData = JSON.parse(allOk.stdout);
    assert.equal(allOkData.status, "checked");
    assert.equal(allOkData.checked, true);
    assert.equal(allOkData.evening_checkin_time, "19:18:22");
    assert.equal(allOkData.checkin_time, "19:18:22");

    // 3) 非工作日
    fs.writeFileSync(
      mockJsonPath,
      JSON.stringify({
        query_start: "2026-12-19",
        query_end: "2026-12-19",
        total_records: 0,
        records: [],
        workday: { date: "2026-12-19", is_workday: false, reason: "2026-12-19 是非工作日（周六）" },
        skipped: true,
        summary: ["2026-12-19 不是工作日（周六），无需检查打卡。"],
      }),
      "utf8"
    );
    const nonWorkday = await runPython(wrapperPath, ["--shift", "morning", "--date", "2026-12-19", "--workday-only"], { env: baseEnv });
    assert.equal(nonWorkday.status, 0);
    const nwData = JSON.parse(nonWorkday.stdout);
    assert.equal(nwData.status, "non_workday");
    assert.equal(nwData.checked, false);
    assert.equal(nwData.skipped, true);

    // 4) 失败硬退出 + 输出 JSON {"error": "..."}
    for (const mode of ["exit1", "bad_json", "array_root", "err_field"]) {
      const failRes = await runPython(wrapperPath, ["--shift", "morning"], { env: { ...baseEnv, MOCK_MODE: mode } });
      assert.notEqual(failRes.status, 0, `MOCK_MODE=${mode} 应非 0 退出`);
      const errObj = JSON.parse(failRes.stdout);
      assert.ok(typeof errObj.error === "string" && errObj.error.length > 0);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-3: Web schedule-form preserves steps[].inputs & $from, renders script controls, multi-branch notify_rule & Bark UI", async () => {
  const scriptAg = {
    id: "mba--wecom-checkin",
    name: "企微打卡",
    kind: "device-worker",
    worker_kind: "script",
    device_id: "mba",
    enabled: true,
    online: true,
    args_schema: {
      shift: { type: "string", enum: ["morning", "evening", "all"], required: true, description: "班次" },
      date: { type: "string", description: "日期" },
      workday_only: { type: "boolean", default: true, description: "仅工作日" },
    },
  };
  const aiAg = { id: "muse", name: "Muse", kind: "agent", role: "leader", enabled: true, online: true };

  setState({ state: { hub_timezone: "Asia/Shanghai", agents: [scriptAg, aiAg], devices: [], schedules: [], playbooks: [] } });

  try {
    // 1) 编辑既有模板：steps[].inputs（含静态与 $from）与多分支 notify_rule 无损往返
    const existing = {
      id: "checkin-unified",
      name: "统一打卡提醒",
      driver: "hub",
      timezone: "Asia/Shanghai",
      task_template: {
        trigger: { type: "event", debounce_sec: 120, debounce_mode: "fixed", dedup_window_sec: 1800, max_wait_sec: 600 },
        input_text: "检查企业微信打卡",
        steps: [
          {
            name: "查打卡",
            agents: ["mba--wecom-checkin"],
            inputs: { shift: { $from: "trigger.payload.shift" }, workday_only: true },
          },
          {
            name: "离线保留步",
            agents: ["offline--script"],
            inputs: { target: "prod", retry: 2 },
          },
        ],
        notify_rule: [
          {
            source: "data",
            field: "status",
            op: "eq",
            value: "missing",
            title_field: "notify_title",
            title: "⚠️ 未打卡",
            message_field: "notify_body",
            bark: { level: "critical", sound: "alarm", call: true, group: "打卡", volume: 9 },
          },
          {
            op: "always",
            title_field: "notify_title",
            message_field: "notify_body",
            bark: { level: "active", group: "打卡", volume: 0 },
          },
        ],
      },
    };

    const draft = createHubFormDraft({ existing });
    assert.deepEqual(draft.steps[0].inputs, { shift: { $from: "trigger.payload.shift" }, workday_only: true });
    assert.deepEqual(draft.steps[1].inputs, { target: "prod", retry: 2 });
    assert.equal(draft.notifyRules.length, 2);
    assert.equal(draft.notifyRule.enabled, true);
    assert.equal(draft.notifyRules[1].op, "always");
    assert.equal(draft.notifyRules[1].bark.volume, "0");

    const stepsHtml = renderHubStepsEditor(draft, [scriptAg, aiAg], [], []);
    assert.ok(stepsHtml.includes("trigger.payload.shift"), "应渲染 $from 动态绑定输入");
    assert.ok(stepsHtml.includes('data-sch-step-inputs-box="0"'), "单选 Script Worker 应渲染动态参数控件");
    assert.ok(stepsHtml.includes('class="hidden"\n                  data-sch-step-instr="0"') || /class="hidden"[^>]*data-sch-step-instr="0"/.test(stepsHtml), "Script 步骤应隐藏 Prompt 输入框");
    assert.equal(stepsHtml.includes('id="sch-step-0-model-select"'), false, "Script 步骤不应渲染模型选择器");
    assert.ok(stepsHtml.includes("已保留 2 个快捷命令参数"), "离线/未在列表的 Script 步骤应保留 inputs 提示");

    const notifyHtml = renderHubNotifyRuleSection(draft);
    assert.ok(notifyHtml.includes("通知分支 #1") && notifyHtml.includes("通知分支 #2"));
    assert.ok(notifyHtml.includes('data-sch-notify-bark="group"'));
    assert.ok(notifyHtml.includes('data-sch-notify-bark="volume"'));
    assert.ok(notifyHtml.includes('data-sch-notify-field="titleField"'));

    const payload = buildHubSchedulePayload(draft, { isCreate: false });
    assert.deepEqual(payload.task_template.steps[0].inputs, { shift: { $from: "trigger.payload.shift" }, workday_only: true });
    assert.deepEqual(payload.task_template.steps[1].inputs, { target: "prod", retry: 2 });
    assert.equal(Array.isArray(payload.task_template.notify_rule), true);
    assert.equal(payload.task_template.notify_rule.length, 2);
    assert.deepEqual(payload.task_template.notify_rule[0].bark, {
      level: "critical",
      sound: "alarm",
      call: true,
      group: "打卡",
      volume: 9,
    });
    assert.equal(payload.task_template.notify_rule[1].op, "always");
    assert.strictEqual(payload.task_template.notify_rule[1].bark.volume, 0);

    // 2) 旧版单步 tpl.inputs 回填 + 全 Script 步骤可留空 input_text + 汇总默认标签
    const legacyDraft = createHubFormDraft({
      existing: {
        id: "legacy-script",
        name: "早班查卡",
        driver: "hub",
        cron_expr: "30 8 * * 1-5",
        timezone: "Asia/Shanghai",
        task_template: {
          to: ["mba--wecom-checkin"],
          inputs: { shift: "morning", workday_only: true },
        },
      },
    });
    assert.deepEqual(legacyDraft.steps[0].inputs, { shift: "morning", workday_only: true });
    const sumHtml = renderHubSummarizeSection(legacyDraft, [scriptAg, aiAg]);
    assert.ok(sumHtml.includes("无需收尾（由下方通知规则自动提醒）"));

    legacyDraft.inputText = "";
    const scriptOnlyPayload = buildHubSchedulePayload(legacyDraft, { isCreate: false });
    assert.equal(scriptOnlyPayload.task_template.input_text, "早班查卡");
    assert.deepEqual(scriptOnlyPayload.task_template.steps[0].inputs, { shift: "morning", workday_only: true });

    // 3) 多分支交互：添加分支、删除分支后退回单对象序列化
    let addBtn = makeMockDomElement({ tagName: "BUTTON" });
    let removeBtn = makeMockDomElement({ tagName: "BUTTON", "data-sch-notify-remove": "1" });
    const notifySlot = {};
    Object.defineProperty(notifySlot, "innerHTML", {
      get: () => "",
      set: () => {
        // 模拟真实 DOM innerHTML 重绘，生成新元素实例避免旧元素重复挂载事件
        addBtn = makeMockDomElement({ tagName: "BUTTON" });
        removeBtn = makeMockDomElement({ tagName: "BUTTON", "data-sch-notify-remove": "1" });
      },
    });
    const mockRoot = {
      querySelector: (sel) => {
        if (sel === "[data-sch-notify-slot]") return notifySlot;
        if (sel === "[data-sch-notify-add]") return addBtn;
        return null;
      },
      querySelectorAll: (sel) => (sel === "[data-sch-notify-remove]" ? [removeBtn] : []),
    };
    bindHubFormEvents(mockRoot, draft, { agents: [scriptAg, aiAg], devices: [], playbooks: [] });
    await addBtn.dispatch("click");
    assert.equal(draft.notifyRules.length, 3);
    await removeBtn.dispatch("click");
    assert.equal(draft.notifyRules.length, 2);
    draft.notifyRules.splice(1, 1);
    const singleAgainPayload = buildHubSchedulePayload(draft, { isCreate: false });
    assert.equal(Array.isArray(singleAgainPayload.task_template.notify_rule), false);
    assert.equal(singleAgainPayload.task_template.notify_rule.op, "eq");
  } finally {
    setState({ state: null });
  }
});

test("P0-3 & P1 E2E: timeout_sec mixed workflow preservation, script->script scalar $from (0 LLM), event->script, fail-closed Step 0/1, approval preview", async () => {
  const dir = makeTempDir("ah-p1-e2e-");
  const ownerToken = "ah_p1_e2e_owner";
  const barkAlerts = [];

  const producerScript = path.join(dir, "producer.mjs");
  fs.writeFileSync(
    producerScript,
    `const args = process.argv.slice(2);
const shiftIdx = args.indexOf("--shift");
const shift = shiftIdx >= 0 ? args[shiftIdx + 1] : "morning";
const modeIdx = args.indexOf("--mode");
const mode = modeIdx >= 0 ? args[modeIdx + 1] : "ok";
if (mode === "bad_array") {
  console.log(JSON.stringify({ date: ["2026-12-16"], shift, records: [{ a: 1 }], summary: "array output" }));
} else if (mode === "missing_date") {
  console.log(JSON.stringify({ shift, summary: "missing date" }));
} else {
  console.log(JSON.stringify({ date: "2026-12-16", shift, status: "checked", notify_title: "✅ 已完成", notify_body: "日期 2026-12-16 班次 " + shift, summary: "ok " + shift }));
}\n`,
    "utf8"
  );

  const consumerScript = path.join(dir, "consumer.mjs");
  fs.writeFileSync(
    consumerScript,
    `const args = process.argv.slice(2);
const dateIdx = args.indexOf("--date");
const shiftIdx = args.indexOf("--shift");
const date = dateIdx >= 0 ? args[dateIdx + 1] : "";
const shift = shiftIdx >= 0 ? args[shiftIdx + 1] : "";
console.log(JSON.stringify({
  status: "missing",
  date,
  shift,
  notify_title: "⚠️ 接力提醒：" + shift,
  notify_body: "已消费日期 " + date + " 班次 " + shift,
  summary: "consumed " + date + " " + shift,
}));\n`,
    "utf8"
  );

  const textScript = path.join(dir, "text.mjs");
  fs.writeFileSync(textScript, `console.log("plain text only");\n`, "utf8");

  const aiDummyScript = path.join(dir, "ai_dummy.mjs");
  fs.writeFileSync(aiDummyScript, `console.log(JSON.stringify({ summary: "ai done" }));\n`, "utf8");

  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: {
      AH_API_TOKEN: ownerToken,
      AH_NOTIFY_ON: "action",
      AH_BARK_URL: "https://bark.example.test/push",
    },
  });
  rt.notifier.fetchFn = async (_url, init) => {
    barkAlerts.push(JSON.parse(init.body));
    return { ok: true, status: 200 };
  };

  const apiCall = async (method, urlPath, body, token = ownerToken) => {
    const res = await fetch(`${rt.url}${urlPath}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };

  try {
    // MCP 工具总数严格保持 19 不变
    assert.equal(MCP_TOOL_REGISTRY.length, 19);

    const devRes = await apiCall("POST", "/api/v1/devices", { id: "mba", name: "MacBook Air" });
    assert.equal(devRes.status, 201);
    const devToken = devRes.json.token;
    const devClient = new GatewayClient(rt.url, { token: devToken });

    saveWorkersJson(dir, [
      {
        key: "sc-producer",
        name: "采集脚本",
        kind: "script",
        platform: "script",
        command: `${process.execPath} ${producerScript}`,
        output_mode: "json",
        args_schema: {
          shift: { type: "string", flag: "--shift", enum: ["morning", "evening"], required: true },
          mode: { type: "string", flag: "--mode" },
        },
        timeout_sec: 180,
        approval_policy: "never",
        enabled: true,
      },
      {
        key: "sc-consumer",
        name: "下游动作脚本",
        kind: "script",
        platform: "script",
        command: `${process.execPath} ${consumerScript}`,
        output_mode: "json",
        args_schema: {
          date: { type: "string", flag: "--date", required: true },
          shift: { type: "string", flag: "--shift", enum: ["morning", "evening"], required: true },
        },
        timeout_sec: 120,
        approval_policy: "never",
        enabled: true,
      },
      {
        key: "sc-consumer-approval",
        name: "需审批脚本",
        kind: "script",
        platform: "script",
        command: `${process.execPath} ${consumerScript}`,
        output_mode: "json",
        args_schema: {
          date: { type: "string", flag: "--date", required: true },
          shift: { type: "string", flag: "--shift", enum: ["morning", "evening"], required: true },
        },
        timeout_sec: 120,
        approval_policy: "always",
        enabled: true,
      },
      {
        key: "sc-text",
        name: "纯文本脚本",
        kind: "script",
        platform: "script",
        command: `${process.execPath} ${textScript}`,
        output_mode: "text",
        timeout_sec: 60,
        approval_policy: "never",
        enabled: true,
      },
      {
        key: "ai-worker",
        name: "本地 AI",
        platform: "cli",
        command: `${process.execPath} ${aiDummyScript}`,
        timeout_sec: 300,
        approval_policy: "never",
        enabled: true,
      },
    ]);

    const authRequests = [];
    const origRequestAuth = devClient.requestAuth.bind(devClient);
    devClient.requestAuth = async (taskId, payload) => {
      authRequests.push({ taskId, payload });
      return origRequestAuth(taskId, payload);
    };
    const daemon = new DeviceDaemon({ configDir: dir, deviceId: "mba", client: devClient });
    await daemon.refreshCapabilities({ reason: "test", forceSync: true });

    // 1) timeout_sec 混合工作流修复验证：模板顶层 timeout_sec=900 不覆盖纯 Script 步骤本地 timeout_sec=180
    const mixedStart = rt.workflowService.startRun({
      fromNode: "owner",
      title: "混合超时测试",
      goalText: "测试脚本与 AI 超时隔离",
      timeoutSec: 900,
      steps: [
        { name: "脚本步", agents: ["mba--sc-producer"], inputs: { shift: "morning" } },
        { name: "AI汇总", agents: ["mba--ai-worker"], instruction: "汇总" },
      ],
    });
    const scriptTask = mixedStart.tasks[0];
    assert.equal(scriptTask.params._timeout_explicit, undefined, "混合工作流不得把顶层 timeoutSec 注入 _timeout_explicit 到 Script 步骤");
    assert.equal(scriptTask.timeout_sec, 600, "TaskRecord.timeout_sec 维持默认未覆盖状态");
    // 清理未完成流程，避免后续测试冲突
    rt.workflowService.cancelRun(mixedStart.workflow_run.id, { fromNode: "owner", reason: "test cleanup" });

    // 单步纯 Script 显式设置 timeout_sec=45 应保留显式覆盖
    const explicitScriptStart = rt.workflowService.startRun({
      fromNode: "owner",
      title: "显式脚本超时测试",
      goalText: "显式超时",
      timeoutSec: 45,
      steps: [{ name: "脚本步", agents: ["mba--sc-producer"], inputs: { shift: "morning" } }],
    });
    assert.equal(explicitScriptStart.tasks[0].params._timeout_explicit, true);
    assert.equal(explicitScriptStart.tasks[0].timeout_sec, 45);
    rt.workflowService.cancelRun(explicitScriptStart.workflow_run.id, { fromNode: "owner", reason: "test cleanup" });

    // 2) 保存期静态预检对抗（全部必须 400 拒绝）
    // 2a) 语法错误（额外键 default / 空路径 / __proto__ / 不支持根）
    for (const badExpr of [
      { $from: "trigger.payload.shift", default: "morning" },
      { $from: "trigger.payload." },
      { $from: "steps.0.data.__proto__.x" },
      { $from: "env.SECRET" },
      { $from: "steps.-1.data.x" },
    ]) {
      assert.throws(
        () => parseScriptInputFromRef(badExpr, { paramName: "shift" }),
        (err) => err.code === "invalid_script_input"
      );
    }

    // 2b) Cron（非 event）禁 trigger.payload.*
    const cronBad = await apiCall("POST", "/api/v1/schedules", {
      id: "cron-bad-trigger-ref",
      name: "Cron非法引用",
      cron_expr: "0 9 * * *",
      task_template: {
        to: "mba--sc-producer",
        inputs: { shift: { $from: "trigger.payload.shift" } },
      },
    });
    assert.equal(cronBad.status, 400);
    assert.equal(cronBad.json.error, "invalid_script_input_ref");

    // 2c) 自引用、前向引用、text 上游、device-worker 无 schema 上游、schema 缺字段
    const selfRef = await apiCall("POST", "/api/v1/schedules", {
      id: "bad-self-ref",
      name: "自引用",
      cron_expr: "0 9 * * *",
      task_template: {
        steps: [{ name: "s1", agents: ["mba--sc-producer"], inputs: { shift: { $from: "steps.0.data.shift" } } }],
      },
    });
    assert.equal(selfRef.status, 400);

    const forwardRef = await apiCall("POST", "/api/v1/schedules", {
      id: "bad-fwd-ref",
      name: "前向引用",
      cron_expr: "0 9 * * *",
      task_template: {
        steps: [
          { name: "s1", agents: ["mba--sc-consumer"], inputs: { date: { $from: "steps.1.data.date" }, shift: "morning" } },
          { name: "s2", agents: ["mba--sc-producer"], inputs: { shift: "morning" } },
        ],
      },
    });
    assert.equal(forwardRef.status, 400);

    const textUpRef = await apiCall("POST", "/api/v1/schedules", {
      id: "bad-text-up",
      name: "text上游",
      cron_expr: "0 9 * * *",
      task_template: {
        steps: [
          { name: "s1", agents: ["mba--sc-text"] },
          { name: "s2", agents: ["mba--sc-consumer"], inputs: { date: { $from: "steps.0.data.date" }, shift: "morning" } },
        ],
      },
    });
    assert.equal(textUpRef.status, 400);
    assert.equal(textUpRef.json.error, "script_text_incompatible_with_data_rule");

    const devNoSchemaRef = await apiCall("POST", "/api/v1/schedules", {
      id: "bad-dev-noschema",
      name: "device无schema",
      cron_expr: "0 9 * * *",
      task_template: {
        steps: [
          { name: "s1", agents: ["mba--ai-worker"], instruction: "输出" },
          { name: "s2", agents: ["mba--sc-consumer"], inputs: { date: { $from: "steps.0.data.date" }, shift: "morning" } },
        ],
      },
    });
    assert.equal(devNoSchemaRef.status, 400);
    assert.equal(devNoSchemaRef.json.error, "device_worker_requires_receipt_schema");

    const devMissingReqRef = await apiCall("POST", "/api/v1/schedules", {
      id: "bad-dev-missreq",
      name: "schema缺required",
      cron_expr: "0 9 * * *",
      task_template: {
        steps: [
          {
            name: "s1",
            agents: ["mba--ai-worker"],
            instruction: "输出",
            receipt_schema: { type: "object", required: ["other"], properties: { other: { type: "string" } } },
          },
          { name: "s2", agents: ["mba--sc-consumer"], inputs: { date: { $from: "steps.0.data.date" }, shift: "morning" } },
        ],
      },
    });
    assert.equal(devMissingReqRef.status, 400);
    assert.equal(devMissingReqRef.json.error, "rule_field_not_required_in_schema");

    // 并行无依赖分支禁止跨分支引用（DAG startRun）
    assert.throws(
      () =>
        rt.workflowService.startRun({
          fromNode: "owner",
          title: "DAG并行分支互引拦截",
          goalText: "测试",
          steps: [
            { key: "b1", name: "分支1", agents: ["mba--sc-producer"], depends_on: [], inputs: { shift: "morning" } },
            {
              key: "b2",
              name: "分支2",
              agents: ["mba--sc-consumer"],
              depends_on: [],
              inputs: { date: { $from: "steps.b1.data.date" }, shift: "morning" },
            },
          ],
        }),
      (err) => err.code === "invalid_script_input_ref"
    );

    // 3) 正向端到端：event hook -> script (Step 0) -> script (Step 1) + 多分支 notify_rule
    const relaySch = await apiCall("POST", "/api/v1/schedules", {
      id: "e2e-relay-hook",
      name: "事件触发跨脚本标量接力",
      task_template: {
        trigger: { type: "event", debounce_sec: 0 },
        steps: [
          {
            name: "采集班次",
            agents: ["mba--sc-producer"],
            inputs: { shift: { $from: "trigger.payload.shift" } },
          },
          {
            name: "接力动作",
            agents: ["mba--sc-consumer"],
            inputs: {
              date: { $from: "steps.0.data.date" },
              shift: { $from: "steps.step-1.receipt.data.shift" },
            },
          },
        ],
        notify_rule: [
          {
            source: "data",
            field: "status",
            op: "eq",
            value: "missing",
            title_field: "notify_title",
            message_field: "notify_body",
            bark: { level: "critical", sound: "alarm", call: true, group: "打卡", volume: 10 },
          },
          {
            op: "always",
            title: "兜底",
            bark: { level: "active", group: "打卡" },
          },
        ],
      },
    });
    assert.equal(relaySch.status, 201, JSON.stringify(relaySch.json));
    const hookToken = relaySch.json.hook.token;

    // 3a) Step 0 fail-closed：缺失 payload.shift -> HTTP 422, ok: false, status: "paused_error", tasks: [], 触发告警且继承 group="打卡"
    const barkBeforeErr = barkAlerts.length;
    const hookMissShift = await apiCall("POST", "/api/v1/hooks/e2e-relay-hook", { action: "fire", payload: {} }, hookToken);
    assert.equal(hookMissShift.status, 422);
    assert.equal(hookMissShift.json.ok, false);
    assert.equal(hookMissShift.json.status, "paused_error");
    assert.deepEqual(hookMissShift.json.task_ids, []);
    assert.equal(hookMissShift.json.workflow_run.status, "paused_error");
    assert.match(hookMissShift.json.workflow_run.error_message, /shift.*trigger\.payload\.shift/);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(barkAlerts.length, barkBeforeErr + 1);
    assert.equal(barkAlerts[barkAlerts.length - 1].group, "打卡");
    assert.equal(barkAlerts[barkAlerts.length - 1].call, undefined);

    // 3b) Step 0 fail-closed：非标量 object 或不在 enum ("midnight")
    const hookBadEnum = await apiCall(
      "POST",
      "/api/v1/hooks/e2e-relay-hook",
      { action: "fire", payload: { shift: "midnight" } },
      hookToken
    );
    assert.equal(hookBadEnum.status, 422);
    assert.equal(hookBadEnum.json.ok, false);
    assert.equal(hookBadEnum.json.status, "paused_error");
    assert.equal(hookBadEnum.json.workflow_run.status, "paused_error");
    assert.match(hookBadEnum.json.workflow_run.error_message, /白名单.*来源 \$from: trigger\.payload\.shift/);

    const hookObjVal = await apiCall(
      "POST",
      "/api/v1/hooks/e2e-relay-hook",
      { action: "fire", payload: { shift: ["morning"] } },
      hookToken
    );
    assert.equal(hookObjVal.status, 422);
    assert.equal(hookObjVal.json.ok, false);
    assert.equal(hookObjVal.json.status, "paused_error");
    assert.equal(hookObjVal.json.workflow_run.status, "paused_error");
    assert.match(hookObjVal.json.workflow_run.error_message, /array.*仅支持标量/);

    // 3c) Step 0 -> Step 1 正常端到端执行（0 LLM 任务，usage: null）
    const barkBeforeOk = barkAlerts.length;
    const hookOk = await apiCall(
      "POST",
      "/api/v1/hooks/e2e-relay-hook",
      { action: "fire", payload: { shift: "evening" } },
      hookToken
    );
    assert.equal(hookOk.status, 202);
    assert.equal(hookOk.json.task_ids.length, 1);
    const step0TaskId = hookOk.json.task_ids[0];
    const runId = hookOk.json.run_id;

    const claimed0 = await devClient.claimTask(step0TaskId);
    assert.deepEqual(claimed0.task.params.inputs, { shift: "evening" });
    await daemon.executeTask(claimed0.task);

    // Step 0 完成后，WorkflowService 自动解析 $from 并派发 Step 1
    const wfAfter0 = (await apiCall("GET", `/api/v1/workflows/runs/${runId}`)).json;
    assert.equal(wfAfter0.tasks.length, 2);
    const step1Task = wfAfter0.tasks.find((t) => Number(t.step_index) === 1);
    assert.ok(step1Task);
    assert.deepEqual(step1Task.params.inputs, { date: "2026-12-16", shift: "evening" });
    assert.deepEqual(wfAfter0.run.step_states[1].resolved_input_refs, {
      date: { from: "steps.0.data.date", value: "2026-12-16", source_task_id: step0TaskId },
      shift: { from: "steps.step-1.receipt.data.shift", value: "evening", source_task_id: step0TaskId },
    });

    const claimed1 = await devClient.claimTask(step1Task.id);
    await daemon.executeTask(claimed1.task);

    const wfFinal = (await apiCall("GET", `/api/v1/workflows/runs/${runId}`)).json;
    assert.equal(wfFinal.run.status, "completed");
    assert.equal(
      wfFinal.tasks.every((t) => (t.receipt?.usage ?? null) === null && rt.store.getTask(t.id)?.receipt?.usage === null),
      true,
      "全程 0 LLM 任务，receipt.usage 必须为 null"
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(barkAlerts.length, barkBeforeOk + 1);
    const lastBark = barkAlerts[barkAlerts.length - 1];
    assert.equal(lastBark.title, "⚠️ 接力提醒：evening");
    assert.match(lastBark.body, /已消费日期 2026-12-16 班次 evening/);
    assert.equal(lastBark.level, "critical");
    assert.equal(lastBark.call, "1");
    assert.equal(lastBark.group, "打卡");
    assert.equal(lastBark.volume, 10);

    // 4) Step 1 运行期 fail-closed：上游返回数组字段 -> 禁止序列化进 argv，转 paused_error
    const arrayRun = rt.workflowService.startRun({
      fromNode: "owner",
      title: "Step1数组拦截",
      goalText: "测试 Step 1 非标量 fail-closed",
      steps: [
        { name: "生产数组", agents: ["mba--sc-producer"], inputs: { shift: "morning", mode: "bad_array" } },
        {
          name: "消费",
          agents: ["mba--sc-consumer"],
          inputs: { date: { $from: "steps.0.data.records" }, shift: "morning" },
        },
      ],
    });
    const arrClaim0 = await devClient.claimTask(arrayRun.tasks[0].id);
    await daemon.executeTask(arrClaim0.task);
    const arrWf = (await apiCall("GET", `/api/v1/workflows/runs/${arrayRun.workflow_run.id}`)).json;
    assert.equal(arrWf.run.status, "paused_error");
    assert.equal(arrWf.tasks.length, 1, "Step 1 解析失败绝不能派发下游任务");
    assert.match(arrWf.run.error_message, /array.*仅支持标量/);

    // 5) approval_policy="always" 下游脚本审批预览展示解析后的真实标量值（不泄露 $from 与脚本路径），审批放行后可正常完成
    const approvalRun = rt.workflowService.startRun({
      fromNode: "owner",
      title: "审批预览透明度",
      goalText: "测试审批展示解析值",
      steps: [
        { key: "fetch", name: "采数", agents: ["mba--sc-producer"], inputs: { shift: "morning" } },
        {
          key: "act",
          name: "需审批执行",
          agents: ["mba--sc-consumer-approval"],
          inputs: {
            date: { $from: "steps.fetch.data.date" },
            shift: { $from: "steps.fetch.data.shift" },
          },
        },
      ],
    });
    const appClaim0 = await devClient.claimTask(approvalRun.tasks[0].id);
    await daemon.executeTask(appClaim0.task);
    const appWf1 = (await apiCall("GET", `/api/v1/workflows/runs/${approvalRun.workflow_run.id}`)).json;
    const appStep1Task = appWf1.tasks.find((t) => Number(t.step_index) === 1);
    assert.equal(appStep1Task.state, "auth-required", "approval_policy=always 下游脚本应进入 auth-required 审批拦截");
    const appTaskDetail = (await apiCall("GET", `/api/v1/tasks/${appStep1Task.id}`)).json;
    const msgs = appTaskDetail.task?.messages || appTaskDetail.messages || [];
    const authMsg = msgs.find((m) => m.kind === "auth_request");
    assert.ok(authMsg, "应生成 auth_request 审批记录");
    assert.match(authMsg.data.command_preview, /2026-12-16/);
    assert.match(authMsg.data.command_preview, /morning/);
    assert.match(authMsg.data.action_summary, /2026-12-16/);
    const previewText = JSON.stringify(authMsg);
    assert.equal(previewText.includes("$from"), false);
    assert.equal(previewText.includes(consumerScript), false);
    assert.deepEqual(authMsg.data.inputs, { date: "2026-12-16", shift: "morning" });
    assert.deepEqual(appStep1Task.params.inputs, { date: "2026-12-16", shift: "morning" });

    // 机主批准后 DeviceDaemon 正常认领并执行完成
    const approveRes = await apiCall("POST", `/api/v1/approvals/${appStep1Task.id}/decide`, {
      decision: "approved",
      note: "同意执行",
    });
    assert.equal(approveRes.status, 200);
    const appClaim1 = await devClient.claimTask(appStep1Task.id);
    await daemon.executeTask(appClaim1.task);
    const appWfDone = (await apiCall("GET", `/api/v1/workflows/runs/${approvalRun.workflow_run.id}`)).json;
    assert.equal(appWfDone.run.status, "completed");

    // 6) MCP a2a_create_schedule 支持多分支 notify_rule 数组与 $from 绑定
    const leaderReg = await apiCall("POST", "/api/v1/agents", {
      id: "qa-leader",
      name: "Leader",
      role: "leader",
      platform: "muse",
    });
    assert.equal(leaderReg.status, 201);
    const leaderAgent = rt.store.getAgent("qa-leader");
    const mcpCtx = {
      actorKind: "agent",
      agentId: "qa-leader",
      role: "leader",
      agent: leaderAgent,
      rawActor: { kind: "agent", id: "qa-leader", role: "leader", authenticated: true, agent: leaderAgent },
      telemetry: rt.telemetry ?? null,
      store: rt.store,
      broker: rt.broker,
      taskService: rt.taskService,
      workflowService: rt.workflowService,
      schedules: rt.schedules,
      fileStore: rt.fileStore,
      hubUrlResolver: () => rt.url,
    };
    const mcpRes = await handleMcpRpcMessage(
      {
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: {
          name: "a2a_create_schedule",
          arguments: {
            schedule_id: "mcp-event-from",
            name: "MCP事件联动",
            trigger: { type: "event", debounce_sec: 0 },
            to: "mba--sc-producer",
            inputs: { shift: { $from: "trigger.payload.shift" } },
            notify_rule: [
              {
                source: "data",
                field: "status",
                op: "eq",
                value: "checked",
                title_field: "notify_title",
                message_field: "notify_body",
                bark: { level: "active", group: "打卡", volume: 0 },
              },
              { op: "always", title: "兜底", bark: { group: "打卡" } },
            ],
          },
        },
      },
      mcpCtx
    );
    assert.equal(Boolean(mcpRes.result?.isError), false, JSON.stringify(mcpRes));
    const mcpSch = mcpRes.result.structuredContent.schedule;
    assert.deepEqual(mcpSch.task_template.steps[0].inputs, { shift: { $from: "trigger.payload.shift" } });
    assert.equal(mcpSch.task_template.notify_rule.length, 2);

    // 7) P1-2 & P1-3 & P2-2 & P2-10: dedup_window_sec > 0 下 Step 0 $from 失败不写去重窗、记录 recent_ticks、返回 422、取消后同 key 修正载荷立即成功派发
    const dedupRelaySch = await apiCall("POST", "/api/v1/schedules", {
      id: "e2e-dedup-step0-fail",
      name: "带去重窗口的事件接力",
      task_template: {
        trigger: { type: "event", debounce_sec: 0, dedup_window_sec: 1800 },
        steps: [
          {
            name: "采集班次",
            agents: ["mba--sc-producer"],
            inputs: { shift: { $from: "trigger.payload.shift" } },
          },
        ],
      },
    });
    assert.equal(dedupRelaySch.status, 201, JSON.stringify(dedupRelaySch.json));
    const dedupHookToken = dedupRelaySch.json.hook.token;

    const badTypeFail = await apiCall(
      "POST",
      "/api/v1/hooks/e2e-dedup-step0-fail",
      { action: "fire", key: "k-fix", payload: { shift: 123 } },
      dedupHookToken
    );
    assert.equal(badTypeFail.status, 422);
    assert.equal(badTypeFail.json.ok, false);
    assert.equal(badTypeFail.json.status, "paused_error");
    assert.deepEqual(badTypeFail.json.task_ids, []);
    assert.match(badTypeFail.json.error, /类型错误.*来源 \$from: trigger\.payload\.shift/);

    const rawSchAfterFail = rt.store.getSchedule("__hub__", "e2e-dedup-step0-fail");
    const ticksAfterFail = Array.isArray(rawSchAfterFail?.recent_ticks) ? rawSchAfterFail.recent_ticks : [];
    assert.ok(
      ticksAfterFail.some((t) => t.outcome === "failed" && /trigger\.payload\.shift/.test(String(t.summary || ""))),
      `recent_ticks 应记录 Step 0 失败尝试: ${JSON.stringify(ticksAfterFail)}`
    );
    const schListAfterFail = (await apiCall("GET", "/api/v1/schedules?agent_id=__hub__")).json.schedules || [];
    const schAfterFail = schListAfterFail.find((s) => s.id === "e2e-dedup-step0-fail");
    assert.ok(schAfterFail, "应能查询到 e2e-dedup-step0-fail 定时任务");
    assert.ok(
      (schAfterFail.recent_runs || []).some((r) => r.state === "failed" && /trigger\.payload\.shift/.test(String(r.error_message || ""))),
      `控制台 recent_runs 应展示该次失败尝试: ${JSON.stringify(schAfterFail.recent_runs)}`
    );

    const cancelBadRun = await apiCall("POST", `/api/v1/workflows/runs/${badTypeFail.json.run_id}/cancel`, {
      reason: "retry with fixed payload",
    });
    assert.equal(cancelBadRun.status, 200);

    // 使用同一 key="k-fix" 重发正确载荷：绝不能被 dedup_window_sec=1800 静默吞掉
    const fixedRetry = await apiCall(
      "POST",
      "/api/v1/hooks/e2e-dedup-step0-fail",
      { action: "fire", key: "k-fix", payload: { shift: "morning" } },
      dedupHookToken
    );
    assert.equal(fixedRetry.status, 202, JSON.stringify(fixedRetry.json));
    assert.equal(fixedRetry.json.ok, true);
    assert.equal(fixedRetry.json.status, "fired");
    assert.equal(fixedRetry.json.task_ids.length, 1);

    // 第二次同 key="k-fix" 正确载荷才应进入去重窗口被跳过
    const secondSameKey = await apiCall(
      "POST",
      "/api/v1/hooks/e2e-dedup-step0-fail",
      { action: "fire", key: "k-fix", payload: { shift: "morning" } },
      dedupHookToken
    );
    assert.equal(secondSameKey.status, 200);
    assert.equal(secondSameKey.json.status, "deduped");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Regression P1-1 & P2-1: wecom-checkin.py check-workday-only, missing/invalid records, cross-day filter, bad is_workday, broken runner, long stderr", async () => {
  const dir = makeTempDir("ah-wecom-reg-");
  const wrapperPath = path.resolve("examples/scripts/wecom-checkin.py");
  const mockUpstream = path.join(dir, "mock_check_attendance.py");
  const mockJsonPath = path.join(dir, "mock_out.json");

  fs.writeFileSync(
    mockUpstream,
    `import os, sys
mode = os.environ.get("MOCK_MODE", "file")
if mode == "long_stderr":
    sys.stderr.write("E" * 900 + "\\n")
    sys.exit(1)
with open(os.environ["MOCK_JSON_PATH"], "r", encoding="utf-8") as f:
    print(f.read())
`,
    "utf8"
  );

  const baseEnv = {
    WECOM_CHECKIN_SCRIPT: mockUpstream,
    WECOM_CHECKIN_RUNNER: "python3",
    MOCK_JSON_PATH: mockJsonPath,
  };

  try {
    // 1) --check-workday-only 工作日输出 status="workday", checked=null, checkin_time=null (绝不输出 missing)
    fs.writeFileSync(
      mockJsonPath,
      JSON.stringify({
        query_start: "2026-12-16",
        query_end: "2026-12-16",
        workdays: [{ date: "2026-12-16", is_workday: true, reason: 20261216 }],
        workday: { date: "2026-12-16", is_workday: true, reason: 20261216 },
      }),
      "utf8"
    );
    const wdOnlyTrue = await runPython(wrapperPath, ["--shift", "morning", "--date", "2026-12-16", "--check-workday-only"], { env: baseEnv });
    assert.equal(wdOnlyTrue.status, 0, wdOnlyTrue.stderr || wdOnlyTrue.stdout);
    const wdTrueObj = JSON.parse(wdOnlyTrue.stdout);
    assert.equal(wdTrueObj.status, "workday");
    assert.strictEqual(wdTrueObj.checked, null);
    assert.strictEqual(wdTrueObj.checkin_time, null);
    assert.equal(typeof wdTrueObj.notify_body, "string");
    assert.equal(wdTrueObj.notify_body, "20261216");
    assert.doesNotMatch(wdTrueObj.notify_title, /忘记|未打卡/);

    // --check-workday-only 非工作日输出 status="non_workday", checked=null, checkin_time=null
    fs.writeFileSync(
      mockJsonPath,
      JSON.stringify({
        query_start: "2026-12-19",
        query_end: "2026-12-19",
        workday: { date: "2026-12-19", is_workday: false, reason: ["周六"] },
      }),
      "utf8"
    );
    const wdOnlyFalse = await runPython(wrapperPath, ["--shift", "morning", "--date", "2026-12-19", "--check-workday-only"], { env: baseEnv });
    assert.equal(wdOnlyFalse.status, 0, wdOnlyFalse.stderr || wdOnlyFalse.stdout);
    const wdFalseObj = JSON.parse(wdOnlyFalse.stdout);
    assert.equal(wdFalseObj.status, "non_workday");
    assert.strictEqual(wdFalseObj.checked, null);
    assert.strictEqual(wdFalseObj.checkin_time, null);
    assert.equal(typeof wdFalseObj.notify_body, "string");

    // 2) 非 skipped / 非 --check-workday-only 缺 records 或 records 非 list 必须硬失败
    for (const badRecPayload of [
      { query_start: "2026-12-16", query_end: "2026-12-16", workday: { is_workday: true } },
      { query_start: "2026-12-16", query_end: "2026-12-16", records: "not-a-list", workday: { is_workday: true } },
    ]) {
      fs.writeFileSync(mockJsonPath, JSON.stringify(badRecPayload), "utf8");
      const missRecRes = await runPython(wrapperPath, ["--shift", "morning", "--date", "2026-12-16"], { env: baseEnv });
      assert.notEqual(missRecRes.status, 0);
      const errJson = JSON.parse(missRecRes.stdout);
      assert.match(errJson.error, /records/);
    }

    // 3) 单日查询跨日记录与非 dict 元素过滤（不误判昨天打卡为今天已打卡）
    fs.writeFileSync(
      mockJsonPath,
      JSON.stringify({
        query_start: "2026-12-16",
        query_end: "2026-12-16",
        records: [
          "bad-string-item",
          123,
          { checkin_type: "上班打卡", exception_type: "正常", checkin_time: "08:30:00", checkin_date: "2026-12-15" },
        ],
        workday: { date: "2026-12-16", is_workday: true },
      }),
      "utf8"
    );
    const crossDayRes = await runPython(wrapperPath, ["--shift", "morning"], { env: baseEnv });
    assert.equal(crossDayRes.status, 0);
    const crossDayObj = JSON.parse(crossDayRes.stdout);
    assert.equal(crossDayObj.status, "missing");
    assert.equal(crossDayObj.checked, false);

    // 4) workday.is_workday 非布尔值（如 "false"）必须硬失败
    fs.writeFileSync(
      mockJsonPath,
      JSON.stringify({
        query_start: "2026-12-16",
        query_end: "2026-12-16",
        records: [],
        workday: { date: "2026-12-16", is_workday: "false" },
      }),
      "utf8"
    );
    const badBoolRes = await runPython(wrapperPath, ["--shift", "morning", "--date", "2026-12-16"], { env: baseEnv });
    assert.notEqual(badBoolRes.status, 0);
    assert.match(JSON.parse(badBoolRes.stdout).error, /is_workday/);

    // 5) WECOM_CHECKIN_RUNNER 空白串或未闭合引号 -> JSON error + 非 0 退出 + 无裸 traceback
    for (const badRunner of ["   ", 'python3 "unclosed']) {
      const badRunRes = await runPython(wrapperPath, ["--shift", "morning"], {
        env: { ...baseEnv, WECOM_CHECKIN_RUNNER: badRunner },
      });
      assert.notEqual(badRunRes.status, 0);
      assert.equal(badRunRes.stderr.includes("Traceback"), false);
      const errObj = JSON.parse(badRunRes.stdout);
      assert.match(errObj.error, /WECOM_CHECKIN_RUNNER/);
    }

    // 6) 超长上游 stderr 截断至 <= 500 字符
    const longErrRes = await runPython(wrapperPath, ["--shift", "morning"], {
      env: { ...baseEnv, MOCK_MODE: "long_stderr" },
    });
    assert.notEqual(longErrRes.status, 0);
    const longErrObj = JSON.parse(longErrRes.stdout);
    assert.ok(longErrObj.error.length <= 500, `error 长度应 <= 500，实际 ${longErrObj.error.length}`);
    assert.ok(longErrObj.error.endsWith("..."));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Regression P2-6 & P2-7: bark.group rejects Unicode control/bidi chars and notifier keeps 120-char customTitle", async () => {
  for (const badGroup of ["bad\u202egroup", "bad\u200bgroup", "bad\u0085group", "bad\u2028group", "bad\ufeffgroup"]) {
    assert.throws(
      () => normalizeNotifyRule({ op: "always", bark: { group: badGroup } }),
      (err) => err.code === "invalid_notify_rule",
      `应拦截控制/零宽/方向字符: ${JSON.stringify(badGroup)}`
    );
    assert.equal(extractNotifyBarkGroup({ bark: { group: badGroup } }), "");
  }

  const longTitle = "标".repeat(110);
  const evalRes = evaluateNotifyRule(
    { op: "always", title_field: "notify_title", message_field: "notify_body", bark: { group: "安全组" } },
    [{ receipt: { data: { notify_title: longTitle, notify_body: "内容" } } }]
  );
  assert.equal(evalRes.title.length, 110);

  const posts = [];
  const notifier = new ExternalNotifier(
    { AH_BARK_URL: "https://api.day.app/testkey", AH_NOTIFY_ON: "action" },
    {
      fetchFn: async (_url, init) => {
        posts.push(JSON.parse(init.body));
        return { ok: true };
      },
    }
  );
  notifier.handleEvent({
    type: "workflow.completed",
    seq: 1,
    runId: "wf_110",
    title: "长标题测试",
    notify_matched: true,
    notify_title: longTitle,
    notify_message: "正文",
    notify_bark: { group: "bad\u202egroup" },
  });
  notifier.handleEvent({
    type: "coordinator.completed",
    seq: 2,
    rootTaskId: "coord_110",
    title: "负责人长标题测试",
    notify_matched: true,
    notify_title: longTitle,
    notify_message: "正文2",
    notify_bark: { group: "安全组" },
  });
  notifier.handleEvent({
    type: "workflow.paused_error",
    seq: 3,
    runId: "wf_err_bidi",
    stepIndex: 0,
    stepName: "步",
    title: "异常",
    error: "boom",
    notify_bark: { group: "bad\u200bgroup" },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(posts.length, 3);
  assert.equal(posts[0].title.length, 110);
  assert.equal(posts[0].group, undefined, "notifier 应过滤掉含方向覆盖字符的 bark.group");
  assert.equal(posts[1].title.length, 110);
  assert.equal(posts[1].group, "安全组");
  assert.equal(posts[2].group, undefined, "paused_error 也应过滤掉零宽字符 bark.group");
});

test("Regression P2-3 & P2-5: schedule-form preserves explicit empty-string inputs and protects inputs on multi-select misclick", async () => {
  const s1 = {
    id: "mba--script-1",
    name: "脚本1",
    kind: "device-worker",
    worker_kind: "script",
    enabled: true,
    online: true,
    args_schema: {
      date: { type: "string", description: "日期" },
      shift: { type: "string", enum: ["morning", "evening"], description: "班次" },
      note: { type: "string", description: "备注" },
    },
  };
  const ai1 = { id: "muse", name: "Muse", kind: "agent", role: "leader", enabled: true, online: true };
  setState({ state: { hub_timezone: "Asia/Shanghai", agents: [s1, ai1], devices: [], schedules: [], playbooks: [] } });

  try {
    // P2-3: existing.inputs 显式为 "" 时往返编辑（含 DOM 同步）保留 ""，而未配置的 note 不被塞入 ""
    const existing = {
      id: "empty-str-sch",
      name: "显式空串保留",
      driver: "hub",
      cron_expr: "0 9 * * *",
      timezone: "Asia/Shanghai",
      task_template: {
        input_text: "测试",
        steps: [
          {
            name: "步1",
            agents: ["mba--script-1"],
            inputs: { date: "", shift: "morning" },
          },
        ],
      },
    };
    const draft = createHubFormDraft({ existing });
    assert.deepEqual(draft.steps[0].inputs, { date: "", shift: "morning" });

    const domDateInput = makeMockDomElement({
      tagName: "INPUT",
      type: "text",
      value: "",
      "data-sch-step-input": "0",
      "data-sch-input-name": "date",
      "data-sch-input-type": "string",
    });
    const domShiftSelect = makeMockDomElement({
      tagName: "SELECT",
      value: "morning",
      "data-sch-step-input": "0",
      "data-sch-input-name": "shift",
      "data-sch-input-type": "string",
    });
    const domNoteInput = makeMockDomElement({
      tagName: "INPUT",
      type: "text",
      value: "",
      "data-sch-step-input": "0",
      "data-sch-input-name": "note",
      "data-sch-input-type": "string",
    });

    // P2-5: 勾选 [s1, ai1] 再取消回到 [s1] 保留原 inputs；若切换为不同单 Agent [ai1] 则清理；若以多目标保存则丢弃 inputs
    const chkS1 = makeMockDomElement({
      tagName: "INPUT",
      type: "checkbox",
      value: "mba--script-1",
      checked: true,
      "data-sch-step-agent": "0",
    });
    const chkAi1 = makeMockDomElement({
      tagName: "INPUT",
      type: "checkbox",
      value: "muse",
      checked: false,
      "data-sch-step-agent": "0",
    });
    const inputsSlot = { innerHTML: "" };
    const modelSlot = { innerHTML: "" };
    const mockRoot = {
      querySelector: (sel) => {
        if (sel === '[data-sch-step-inputs-slot="0"]') return inputsSlot;
        if (sel === '[data-sch-step-model-slot="0"]') return modelSlot;
        return null;
      },
      querySelectorAll: (sel) => {
        if (sel === '[data-sch-step-input="0"]') return [domDateInput, domShiftSelect, domNoteInput];
        if (sel === "[data-sch-step-agent]") return [chkS1, chkAi1];
        if (sel === '[data-sch-step-agent="0"]:checked') return [chkS1, chkAi1].filter((el) => el.checked);
        return [];
      },
    };
    bindHubFormEvents(mockRoot, draft, { agents: [s1, ai1], devices: [], playbooks: [] });

    // 先触发一次 DOM 同步（如用户未改 date 直接改 shift），验证显式 "" 保留且 note 未被写入
    await domShiftSelect.dispatch("change");
    assert.deepEqual(draft.steps[0].inputs, { date: "", shift: "morning" });

    // 误触勾选 ai1 -> [s1, ai1]
    chkAi1.checked = true;
    await chkAi1.dispatch("change");
    assert.deepEqual(draft.steps[0].agents, ["mba--script-1", "muse"]);
    // 此时直接保存为多目标，payload 中应丢弃 inputs
    const multiPayload = buildHubSchedulePayload(draft, { isCreate: false });
    assert.equal(multiPayload.task_template.steps[0].inputs, undefined);

    // 取消勾选 ai1 -> 回到 [s1]，原 inputs（含显式 ""）必须恢复保留
    chkAi1.checked = false;
    await chkAi1.dispatch("change");
    assert.deepEqual(draft.steps[0].agents, ["mba--script-1"]);
    assert.deepEqual(draft.steps[0].inputs, { date: "", shift: "morning" });

    const roundtripPayload = buildHubSchedulePayload(draft, { isCreate: false });
    assert.deepEqual(roundtripPayload.task_template.steps[0].inputs, { date: "", shift: "morning" });

    // 真正切换为不同的单 Agent [muse] 时才清理旧 inputs
    chkAi1.checked = true;
    await chkAi1.dispatch("change");
    chkS1.checked = false;
    await chkS1.dispatch("change");
    assert.deepEqual(draft.steps[0].agents, ["muse"]);
    assert.equal(draft.steps[0].inputs, null);
  } finally {
    setState({ state: null });
  }
});
