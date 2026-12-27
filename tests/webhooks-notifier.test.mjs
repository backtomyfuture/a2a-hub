import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ExternalNotifier, sanitizeAlertDetail } from "../src/core/notifier.mjs";
import {
  normalizeAuthorizationHeader,
  signWebhookPayload,
  validateWebhookUrl,
  WebhookDispatcher,
} from "../src/core/webhooks.mjs";
import { HubStore } from "../src/store/db.mjs";

test("Webhooks: URL SSRF 拦截、HMAC-SHA256 签名与禁止跟随重定向", async () => {
  assert.equal(validateWebhookUrl("http://169.254.169.254/latest").ok, false);
  assert.equal(validateWebhookUrl("ftp://example.com").ok, false);
  assert.equal(validateWebhookUrl("https://bot.example.com/hook").ok, true);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-test-wh-"));
  try {
    const store = new HubStore(path.join(dir, "hub.db"));
    store.createAgent({
      id: "wh-bot",
      name: "WH Bot",
      transport: "webhook",
      webhook_url: "https://bot.example.com/doorbell",
      webhook_secret: "wh_sec_123",
      webhook_header: "X-Hub-Sig",
    });

    const calls = [];
    const mockFetch = async (url, opts) => {
      calls.push({ url, opts });
      assert.equal(opts.redirect, "manual");
      return { ok: true, status: 200 };
    };

    const dispatcher = new WebhookDispatcher(store, {
      fetchFn: mockFetch,
      hubUrlResolver: () => "https://hub.example.com",
    });

    dispatcher.handleEvent({
      type: "task.created",
      seq: 1,
      taskId: "tsk_1",
      contextId: "ctx_1",
      fromNode: "owner",
      agentId: "wh-bot",
      state: "submitted",
      title: "新任务",
    });
    // 重复投递同一事件应去重
    dispatcher.handleEvent({
      type: "task.created",
      seq: 1,
      taskId: "tsk_1",
      contextId: "ctx_1",
      fromNode: "owner",
      agentId: "wh-bot",
      state: "submitted",
      title: "新任务",
    });

    await new Promise((r) => setTimeout(r, 30));
    assert.equal(calls.length, 1);
    const sig = calls[0].opts.headers["X-Hub-Sig"];
    assert.equal(sig, signWebhookPayload("wh_sec_123", calls[0].opts.body));

    // 重定向拦截验证
    const redirectDispatcher = new WebhookDispatcher(store, {
      fetchFn: async () => ({ ok: false, status: 302 }),
    });
    const redirRes = await redirectDispatcher.testAgentWebhook("wh-bot");
    assert.equal(redirRes.ok, false);
    assert.match(redirRes.error, /重定向/);

    // Grok Bot 模式：webhook_header=Authorization 时发送 Bearer <secret> 并保留 X-A2A-Signature
    store.createAgent({
      id: "grok-wh",
      name: "Grok WH",
      transport: "webhook",
      webhook_url: "https://grok.example.com/routine",
      webhook_secret: "grok_routine_key",
      webhook_header: "Authorization",
    });
    const grokCalls = [];
    const grokDispatcher = new WebhookDispatcher(store, {
      fetchFn: async (url, opts) => {
        grokCalls.push({ url, opts });
        return { ok: true, status: 200 };
      },
      hubUrlResolver: () => "https://hub.example.com",
    });
    const grokRes = await grokDispatcher.testAgentWebhook("grok-wh");
    assert.equal(grokRes.ok, true);
    assert.equal(grokCalls.length, 1);
    assert.equal(grokCalls[0].opts.headers.Authorization, "Bearer grok_routine_key");
    assert.equal(
      grokCalls[0].opts.headers["X-A2A-Signature"],
      signWebhookPayload("grok_routine_key", grokCalls[0].opts.body)
    );

    // Grok Build / Copy auth header 整行粘贴防呆归一化（含大小写、重复前缀、意外换行与空值保护）
    const authCases = [
      ["crsr_xxx", "Bearer crsr_xxx"],
      ["  crsr_xxx  ", "Bearer crsr_xxx"],
      ["Bearer crsr_xxx", "Bearer crsr_xxx"],
      ["Authorization: Bearer crsr_xxx", "Bearer crsr_xxx"],
      ["authorization:  Bearer crsr_xxx", "Bearer crsr_xxx"],
      ["Authorization: crsr_xxx", "Bearer crsr_xxx"],
      ["Authorization: Authorization: Bearer crsr_xxx", "Bearer crsr_xxx"],
      ["Bearer   Bearer crsr_xxx", "Bearer crsr_xxx"],
      ["\r\n  Authorization: Bearer crsr_xxx  \r\n", "Bearer crsr_xxx"],
      ["Authorization: Bearer crsr_\r\nxxx", "Bearer crsr_xxx"],
      ["Authorization: Bearer\ncrsr_xxx", "Bearer crsr_xxx"],
      ["Authorization:\nBearer crsr_xxx", "Bearer crsr_xxx"],
      ["Authorization: ", ""],
      ["Authorization: Bearer   \r\n", ""],
    ];
    for (const [raw, expected] of authCases) {
      assert.equal(normalizeAuthorizationHeader(raw), expected, `normalizeAuthorizationHeader(${JSON.stringify(raw)})`);
    }

    const injectedNorm = normalizeAuthorizationHeader("Authorization: Bearer crsr_xxx\r\nX-Injected: evil");
    assert.equal(/[\r\n]/.test(injectedNorm), false, "归一化结果绝不得含 CR/LF");
    assert.equal(injectedNorm.startsWith("Bearer "), true);

    for (const [idx, [secret, expectedHeader, headerName = "Authorization"]] of [
      ["crsr_xxx", "Bearer crsr_xxx"],
      ["Bearer crsr_xxx", "Bearer crsr_xxx"],
      ["Authorization: Bearer crsr_xxx", "Bearer crsr_xxx"],
      ["authorization:  Bearer crsr_xxx", "Bearer crsr_xxx"],
      ["Authorization: Bearer crsr_\r\nxxx\r\n", "Bearer crsr_xxx"],
      ["Authorization: Bearer crsr_xxx", "Bearer crsr_xxx", "authorization"],
      ["Authorization: Bearer   \r\n", undefined],
    ].entries()) {
      const aid = `gb-auth-${idx}`;
      store.createAgent({
        id: aid,
        name: `GB Auth ${idx}`,
        transport: "webhook",
        webhook_url: "https://cursor.example.com/automations/hook",
        webhook_secret: secret,
        webhook_header: headerName,
      });
      const captured = [];
      const disp = new WebhookDispatcher(store, {
        fetchFn: async (_url, opts) => {
          captured.push({ headers: opts.headers, body: opts.body });
          return { ok: true, status: 200 };
        },
        hubUrlResolver: () => "https://hub.example.com",
      });
      const res = await disp.testAgentWebhook(aid);
      if (expectedHeader === undefined) {
        assert.equal(res.ok, false);
        assert.equal(captured.length, 0, "仅粘贴前缀时不得发送未鉴权请求");
        continue;
      }
      assert.equal(res.ok, true);
      assert.equal(captured.length, 1);
      const authKeys = Object.keys(captured[0].headers).filter((k) => k.toLowerCase() === "authorization");
      assert.deepEqual(authKeys, [headerName], `应仅发出单一 Authorization 头 (${JSON.stringify(secret)})`);
      assert.equal(captured[0].headers[headerName], expectedHeader, `secret=${JSON.stringify(secret)}`);
      assert.equal(
        captured[0].headers["X-A2A-Signature"],
        signWebhookPayload(secret, captured[0].body),
        `应保留 X-A2A-Signature (${JSON.stringify(secret)})`
      );
    }

    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ExternalNotifier: 飞书/Bark/Telegram/Webhook 多渠道投递与 action 过滤", async () => {
  const sent = [];
  const notifier = new ExternalNotifier(
    {
      AH_FEISHU_WEBHOOK: "https://open.feishu.cn/hook/abc",
      AH_BARK_URL: "https://api.day.app/mykey",
      AH_NOTIFY_ON: "action",
    },
    {
      fetchFn: async (url, opts) => {
        sent.push({ url, body: JSON.parse(opts.body) });
        return { ok: true, status: 200 };
      },
      hubUrlResolver: () => "https://hub.example.com",
    }
  );

  // action 模式下 completed 不触发打扰
  notifier.handleEvent({ type: "task.completed", seq: 1, taskId: "tsk_ok", agentId: "a1", title: "完成" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sent.length, 0);

  // auth_required 立即推送到飞书 + Bark，并带控制台深链
  notifier.handleEvent({
    type: "task.auth_required",
    seq: 2,
    taskId: "tsk_auth",
    contextId: "ctx_9",
    agentId: "claude",
    title: "高危操作",
    reason: "需要审批",
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sent.length, 2);
  assert.ok(sent[0].body.content.text.includes("thread=ctx_9"));
  assert.ok(sent[1].body.url.includes("task=tsk_auth"));

  // 告警详情应同时完成敏感凭据脱敏与 Markdown 符号清理（含表格竖线与双下划线标识符保护）
  const clean = sanitizeAlertDetail(
    "### 告警\n**失败**：token=secret123 使用 `ah_owner_xyz` 检查 __init__ 查看 [日志](https://example.com)\n| 节点 | 状态 |\n| --- | --- |\n| mac | fail |"
  );
  assert.ok(!clean.includes("secret123") && !clean.includes("ah_owner_xyz"));
  assert.ok(!clean.includes("###") && !clean.includes("**") && !clean.includes("https://example.com") && !clean.includes("|"));
  assert.ok(clean.includes("告警 失败") && clean.includes("__init__") && clean.includes("日志") && clean.includes("mac fail"));
});

test("ExternalNotifier: 负责人异步协作屏蔽中间子任务完成/失败，保留阻塞审批/追问与整链级通知", async () => {
  const sentAction = [];
  const notifierAction = new ExternalNotifier(
    {
      AH_FEISHU_WEBHOOK: "https://open.feishu.cn/hook/abc",
      AH_NOTIFY_ON: "action",
    },
    {
      fetchFn: async (_url, opts) => {
        sentAction.push(JSON.parse(opts.body));
        return { ok: true, status: 200 };
      },
      hubUrlResolver: () => "https://hub.example.com",
    }
  );

  // 1) 中间子任务与轮次任务的 completed / failed 一律屏蔽（即使 AH_NOTIFY_ON=all 也不误推）
  const sentAll = [];
  const notifierAll = new ExternalNotifier(
    {
      AH_FEISHU_WEBHOOK: "https://open.feishu.cn/hook/abc",
      AH_NOTIFY_ON: "all",
    },
    {
      fetchFn: async (_url, opts) => {
        sentAll.push(JSON.parse(opts.body));
        return { ok: true, status: 200 };
      },
      hubUrlResolver: () => "https://hub.example.com",
    }
  );

  for (const src of ["coordinator", "coordinator_wakeup", "coordinator_subtask"]) {
    notifierAll.handleEvent({ type: "task.completed", seq: 10, taskId: `tsk_ok_${src}`, source: src, agentId: "w1", title: "x" });
    notifierAll.handleEvent({ type: "task.failed", seq: 11, taskId: `tsk_fail_${src}`, source: src, agentId: "w1", title: "x", error: "err" });
    notifierAction.handleEvent({ type: "task.failed", seq: 12, taskId: `tsk_fail_act_${src}`, source: src, agentId: "w1", title: "x", error: "err" });
  }
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sentAll.length, 0, "协作中间态 task.completed/failed 不得触发通知");
  assert.equal(sentAction.length, 0, "action 模式下协作中间态 task.failed 不得触发通知");

  // 2) 协作子任务阻塞态 auth_required / input_required 必须照常推送
  notifierAction.handleEvent({
    type: "task.auth_required",
    seq: 13,
    taskId: "tsk_sub_auth",
    contextId: "ctx_coord",
    source: "coordinator_subtask",
    agentId: "w1",
    title: "子任务审批",
    reason: "需要机主批准",
    coordinatorSubtask: true,
  });
  notifierAction.handleEvent({
    type: "task.input_required",
    seq: 14,
    taskId: "tsk_sub_ask",
    contextId: "ctx_coord",
    source: "coordinator_subtask",
    agentId: "w1",
    title: "子任务追问",
    prompt: "请确认环境变量",
    coordinatorSubtask: true,
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sentAction.length, 2);
  assert.ok(sentAction[0].content.text.includes("待审批确认"));
  assert.ok(sentAction[1].content.text.includes("Agent 向你追问"));

  // 3) coordinator.stopped 不打扰机主
  notifierAll.handleEvent({ type: "coordinator.stopped", seq: 15, rootTaskId: "tsk_root", contextId: "ctx_coord", title: "协作" });
  notifierAction.handleEvent({ type: "coordinator.stopped", seq: 16, rootTaskId: "tsk_root", contextId: "ctx_coord", title: "协作" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sentAll.length, 0);
  assert.equal(sentAction.length, 2);

  // 4) coordinator.completed 仅在 all 模式推送，action 模式不推
  const compEv = {
    type: "coordinator.completed",
    seq: 17,
    rootTaskId: "tsk_root",
    taskId: "tsk_r3",
    contextId: "ctx_coord",
    agentId: "leader-main",
    agentName: "总管",
    title: "代码审计协作",
    round: 3,
    summary: "全部问题已修复并验证",
  };
  notifierAction.handleEvent(compEv);
  notifierAll.handleEvent(compEv);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sentAction.length, 2, "action 模式不推送 coordinator.completed");
  assert.equal(sentAll.length, 1, "all 模式应推送 coordinator.completed");
  assert.ok(sentAll[0].content.text.includes("负责人协作已完成"));
  assert.ok(sentAll[0].content.text.includes("代码审计协作"));
  assert.ok(sentAll[0].content.text.includes("共 3 轮"));

  // 5) coordinator.failed / coordinator.wakeup_failed 始终推送
  notifierAction.handleEvent({
    type: "coordinator.failed",
    seq: 18,
    rootTaskId: "tsk_root_f",
    taskId: "tsk_r2_f",
    contextId: "ctx_f",
    agentId: "leader-main",
    agentName: "总管",
    title: "失败协作",
    round: 2,
    error: "总时限超时",
  });
  notifierAction.handleEvent({
    type: "coordinator.wakeup_failed",
    seq: 19,
    rootTaskId: "tsk_root_wf",
    taskId: "tsk_r2_wf",
    contextId: "ctx_wf",
    agentId: "leader-main",
    agentName: "总管",
    title: "唤醒异常",
    round: 2,
    error: "负责人已暂停",
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sentAction.length, 4);
  assert.ok(sentAction[2].content.text.includes("负责人协作异常中止"));
  assert.ok(sentAction[2].content.text.includes("总时限超时"));
  assert.ok(sentAction[3].content.text.includes("负责人协作异常中止"));
  assert.ok(sentAction[3].content.text.includes("负责人已暂停"));
});
