import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { saveWorkersJson } from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { parseT3ThreadShowOutput, redactSensitiveText, sanitizePulseSummary } from "../src/core/receipt.mjs";
import { DEFAULT_AGENT_TEMPLATES, buildAgentOnboardingPrompt, resolveTemplateConnectMode } from "../src/templates/index.mjs";
import { setState } from "../src/web/state.js";
import { renderTaskT3Pulse, renderThreadsView } from "../src/web/views/threads.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("M3 T3 Parser & Redaction: parseT3ThreadShowOutput 与 sanitizePulseSummary 全边界", () => {
  assert.equal(parseT3ThreadShowOutput(""), null);
  assert.equal(parseT3ThreadShowOutput("not json"), null);
  assert.equal(parseT3ThreadShowOutput("[]"), null);
  assert.equal(sanitizePulseSummary(null), "");
  assert.equal(sanitizePulseSummary("  ", 240), "");

  // 1) --messages 1 仅有 1 条消息且缺少全量计数时，itemCount 与 runCount 必须返回 null，绝不用 messages.length 冒充
  const noCounts = parseT3ThreadShowOutput(JSON.stringify({
    thread: {
      id: "thr_no_cnt",
      title: "Demo",
      link: "https://app.t3.codes/threads/env1/thr_no_cnt",
      status: "running",
      providerInstanceId: "claudeAgent",
      model: "claude-opus-4-6",
      pendingRequestCount: 2,
    },
    messages: [{ role: "assistant", text: "正在运行单元测试" }],
  }));
  assert.equal(noCounts.threadId, "thr_no_cnt");
  assert.equal(noCounts.actualModel, "claudeAgent/claude-opus-4-6");
  assert.equal(noCounts.pendingRequestCount, 2);
  assert.equal(noCounts.itemCount, null);
  assert.equal(noCounts.runCount, null);
  assert.equal(noCounts.snippet, "正在运行单元测试");

  // 2) 零计数与回退键（messageCount / turnCount / 顶层计数）正确解析，且 0 不被当作缺失
  const zeroCounts = parseT3ThreadShowOutput(JSON.stringify({
    thread: { threadId: "thr_zero", status: "idle", itemCount: 0, runCount: 0 },
    messages: [],
  }));
  assert.equal(zeroCounts.itemCount, 0);
  assert.equal(zeroCounts.runCount, 0);

  const fallbackCounts = parseT3ThreadShowOutput(JSON.stringify({
    thread: { id: "thr_fb", messageCount: 14 },
    turnCount: 4,
    messages: [{ role: "assistant", content: [{ type: "text", text: "第一行\n\n第二行\t结论" }] }],
  }));
  assert.equal(fallbackCounts.itemCount, 14);
  assert.equal(fallbackCounts.runCount, 4);
  assert.equal(fallbackCounts.snippet, "第一行 第二行 结论");

  // 3) 端侧凭据脱敏：前缀、Bearer/Authorization、闭合与未闭合引号 KV、多行规范化及 <= 240 截断
  const secretText = [
    "步骤1: Bearer abcdefghijklmnop1234.xyz",
    "步骤2: Authorization: Basic dXNlcjpwYXNzMTIz",
    "步骤3: sk-proj-abcdefghijklmnop123456",
    "步骤4: ghp_abcdefghijklmnopqrst123456",
    "步骤5: ah_ag_1234567890abcdef ah_dev_1234567890abcdef ah_owner_1234567890abcdef",
    '步骤6: {"api_key": "super_secret_key_val"}',
    '步骤7: token="unclosed_truncated_secret_value',
  ].join("\n");
  const redacted = sanitizePulseSummary(secretText, 500);
  for (const leak of [
    "abcdefghijklmnop1234.xyz",
    "dXNlcjpwYXNzMTIz",
    "sk-proj-abcdefghijklmnop123456",
    "ghp_abcdefghijklmnopqrst123456",
    "ah_ag_1234567890abcdef",
    "ah_dev_1234567890abcdef",
    "ah_owner_1234567890abcdef",
    "super_secret_key_val",
    "unclosed_truncated_secret_value",
  ]) {
    assert.equal(redacted.includes(leak), false, `摘要不应泄露敏感信息: ${leak}`);
  }
  assert.ok(redacted.includes("[REDACTED]"));
  assert.equal(redacted.includes("\n"), false);

  const longOut = sanitizePulseSummary("x".repeat(300), 240);
  assert.equal(longOut.length, 240);
  assert.ok(longOut.endsWith("…"));
});

test("M3 DeviceDaemon T3 旁路微脉搏: 续接采样、stdout 捕获、零写 task_activities、不阻塞心跳、故障保旧快照、非 T3 零触发与无泄漏", async () => {
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-m3-hub-"));
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-m3-dev-"));
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "m3_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "m3_owner_tok" });
    const devReg = await owner.post("/api/v1/devices", { id: "mac-m3", name: "Mac M3", max_concurrent: 2 });

    const t3Worker = {
      key: "t3",
      name: "T3 Code",
      platform: "t3",
      command: "mock-t3 thread start --wait --json /tmp/ws -",
      resume_command: "mock-t3 thread send --wait --json {session} -",
      approval_policy: "never",
    };
    const claudeWorker = {
      key: "claude",
      name: "Claude Code",
      platform: "claude-code",
      command: "mock-claude -p {prompt}",
      resume_command: "mock-claude --resume {session} -p {prompt}",
      approval_policy: "never",
    };

    const inspectCalls = [];
    let probeBehavior = "ok"; // ok | fail | null | slow
    let probeSeq = 0;
    let sawAbortedSignal = false;
    let runnerMode = "normal";

    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: "mac-m3",
      hubUrl: rt.url,
      token: devReg.token,
      heartbeatIntervalMs: 30,
      t3PulseIntervalMs: 25,
      pollTimeoutSec: 1,
      inspectT3ThreadFn: async (_worker, threadId, opts = {}) => {
        inspectCalls.push({ threadId, messages: opts.messages, at: Date.now() });
        if (probeBehavior === "slow") {
          await new Promise((resolve) => {
            const t = setTimeout(resolve, 400);
            t.unref?.();
            opts.signal?.addEventListener("abort", () => {
              sawAbortedSignal = true;
              clearTimeout(t);
              resolve();
            }, { once: true });
          });
          return null;
        }
        if (probeBehavior === "fail") {
          throw new Error("t3 show connection refused");
        }
        if (probeBehavior === "null") {
          return null;
        }
        probeSeq += 1;
        return {
          threadId,
          status: "running",
          link: `http://127.0.0.1:3773/threads/env1/${threadId}`,
          itemCount: 10 + probeSeq,
          runCount: 2,
          pendingRequestCount: 1,
          snippet: `第 ${probeSeq} 次旁路采样进展`,
        };
      },
      runner: async (_cmd, _stdin, _timeout, _cwd, _env, hooks = {}) => {
        if (runnerMode === "stream_new") {
          await sleep(30);
          // 先注入非法 threadId 应被忽略，再注入合法 threadId 立即开启旁路
          hooks.onStdoutLine?.(JSON.stringify({ type: "thread.started", threadId: "--evil-flag" }));
          hooks.onStdoutLine?.(JSON.stringify({ type: "thread.started", threadId: "thr_stream_ok" }));
          await sleep(110);
          return {
            code: 0,
            stdout: JSON.stringify({ threadId: "thr_stream_ok", status: "completed", reply: "流式完成" }),
            stderr: "",
          };
        }
        if (runnerMode === "opaque_new") {
          await sleep(90);
          return {
            code: 0,
            stdout: JSON.stringify({
              threadId: "thr_opaque_final",
              status: "completed",
              reply: "新线程完成后补展",
            }),
            stderr: "",
          };
        }
        if (runnerMode === "resume_degrade") {
          await sleep(60);
          probeBehavior = "fail";
          await sleep(80);
          return {
            code: 0,
            stdout: JSON.stringify({ threadId: "thr_resumed_1", status: "completed", reply: "续接完成" }),
            stderr: "",
          };
        }
        if (runnerMode === "slow_probe") {
          await sleep(140);
          return {
            code: 0,
            stdout: JSON.stringify({ threadId: "thr_resumed_1", status: "completed", reply: "慢查询未阻塞完成" }),
            stderr: "",
          };
        }
        if (runnerMode === "non_t3") {
          await sleep(80);
          return { code: 0, stdout: JSON.stringify({ result: "non-t3 ok", session_id: "cl_1" }), stderr: "" };
        }
        return { code: 0, stdout: "ok", stderr: "" };
      },
    });
    saveWorkersJson(devDir, [t3Worker, claudeWorker]);
    await daemon.syncNow();

    // A) 续接任务：先写入 sessionStore，运行期间产生成功采样，随后故障保旧快照 + stale: true，且零写 task_activities
    daemon.sessionStore.save("ctx_m3_resume", "t3", { sessionId: "thr_resumed_1", taskId: "tsk_prev" });
    runnerMode = "resume_degrade";
    probeBehavior = "ok";
    const dResume = await owner.dispatchTask({
      to: "mac-m3--t3",
      title: "续接微脉搏测试",
      input_text: "resume test",
      context_id: "ctx_m3_resume",
    });
    const tResumeId = dResume.tasks[0].id;
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);

    const tResumeDone = rt.store.getTask(tResumeId);
    assert.equal(tResumeDone.state, "completed");
    const pulseResume = tResumeDone.progress?.t3_pulse;
    assert.ok(pulseResume, "T3 续接任务应写入 progress.t3_pulse");
    assert.equal(pulseResume.thread_id, "thr_resumed_1");
    assert.equal(pulseResume.stale, true, "后续采样失败应标 stale=true");
    assert.ok(pulseResume.last_probe_error_at > 0);
    assert.ok(pulseResume.updated_at > 0, "故障降级应保留上次成功 updated_at");
    assert.ok(pulseResume.summary.includes("旁路采样进展"), "故障降级应保留上次成功 summary");
    assert.equal(pulseResume.pending_request_count, 1);
    assert.ok(inspectCalls.filter((c) => c.threadId === "thr_resumed_1" && c.messages === 1).length >= 2, "旁路采样必须以 messages=1 多次运行");
    assert.equal(rt.store.listTaskActivities(tResumeId, { scope: "task" }).length, 0, "绝不能把微脉搏写入 task_activities");

    // B) 运行期通过 stdout 捕获到合法 threadId 的新 T3 任务（非法 --evil-flag 被拦截）
    inspectCalls.length = 0;
    probeBehavior = "ok";
    runnerMode = "stream_new";
    const dStream = await owner.dispatchTask({
      to: "mac-m3--t3",
      title: "流式捕获线程号",
      input_text: "stream capture",
    });
    const tStreamId = dStream.tasks[0].id;
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    const tStreamDone = rt.store.getTask(tStreamId);
    assert.equal(tStreamDone.state, "completed");
    assert.ok(inspectCalls.some((c) => c.threadId === "thr_stream_ok" && c.messages === 1));
    assert.equal(inspectCalls.some((c) => c.threadId === "--evil-flag"), false);
    assert.equal(tStreamDone.progress?.t3_pulse?.thread_id, "thr_stream_ok");

    // C) 无法在运行期获得 threadId 的全新 T3 线程：零无效查询 + 心跳标轻量等待态 + 终态补展
    inspectCalls.length = 0;
    runnerMode = "opaque_new";
    const dOpaque = await owner.dispatchTask({
      to: "mac-m3--t3",
      title: "盲盒新线程",
      input_text: "opaque new thread",
    });
    const tOpaqueId = dOpaque.tasks[0].id;
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    const tOpaqueDone = rt.store.getTask(tOpaqueId);
    assert.equal(tOpaqueDone.state, "completed");
    // 运行期未获 threadId 不发无效旁路查询；终态补展仅在缺 link/actualModel/status 时调用 1 次（messages 默认 undefined/3）
    assert.equal(inspectCalls.filter((c) => c.messages === 1).length, 0, "未获 threadId 不得发无效旁路查询");
    assert.equal(tOpaqueDone.progress?.t3_pulse?.thread_id, "");
    assert.equal(tOpaqueDone.progress?.t3_pulse?.updated_at, null);
    assert.equal(tOpaqueDone.progress?.t3_pulse?.stale, false);
    assert.ok(tOpaqueDone.receipt?.data?.thread_link.includes("thr_opaque_final"), "终态应正常补展链接");

    // D) 慢旁路查询绝不阻塞心跳续租，且任务结束时中止在途查询并清理定时器
    inspectCalls.length = 0;
    sawAbortedSignal = false;
    probeBehavior = "slow";
    runnerMode = "slow_probe";
    let hbCountDuringSlow = 0;
    const origHb = daemon.client.heartbeat.bind(daemon.client);
    daemon.client.heartbeat = async (...args) => {
      hbCountDuringSlow += 1;
      return await origHb(...args);
    };
    const dSlow = await owner.dispatchTask({
      to: "mac-m3--t3",
      title: "慢旁路不阻塞心跳",
      input_text: "slow probe",
      context_id: "ctx_m3_resume",
    });
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    daemon.client.heartbeat = origHb;
    assert.ok(hbCountDuringSlow >= 2, `心跳应继续按 30ms 周期运行不受 400ms 慢查询阻塞，实际=${hbCountDuringSlow}`);
    assert.equal(sawAbortedSignal, true, "任务退出时应立即中止在途旁路查询");
    const callsAtFinish = inspectCalls.length;
    await sleep(70);
    assert.equal(inspectCalls.length, callsAtFinish, "任务结束后不得继续残留定时器触发采样");

    // E) 非 T3 任务：绝不触发旁路采样，progress 无 t3_pulse
    inspectCalls.length = 0;
    probeBehavior = "ok";
    runnerMode = "non_t3";
    const dClaude = await owner.dispatchTask({
      to: "mac-m3--claude",
      title: "非 T3 节点",
      input_text: "non t3 task",
    });
    await daemon.runOnce();
    await Promise.all([...daemon._activeTasks.values()]);
    const tClaudeDone = rt.store.getTask(dClaude.tasks[0].id);
    assert.equal(tClaudeDone.state, "completed");
    assert.equal(inspectCalls.length, 0);
    assert.equal(tClaudeDone.progress?.t3_pulse, undefined);
  } finally {
    await rt.stop().catch(() => {});
    fs.rmSync(hubDir, { recursive: true, force: true });
    fs.rmSync(devDir, { recursive: true, force: true });
  }
});

test("M3 Web Console renderTaskT3Pulse: 5 种状态、安全协议校验、跨设备可达性与 XSS 防护", () => {
  const agentMap = new Map([
    ["dev--t3", { id: "dev--t3", name: "T3 Code", platform: "t3", worker_key: "t3" }],
    ["dev--claude", { id: "dev--claude", name: "Claude Code", platform: "claude-code", worker_key: "claude" }],
  ]);

  // 1) 非 T3 节点返回空字符串
  assert.equal(
    renderTaskT3Pulse(
      { id: "t_c", to_agent_id: "dev--claude", state: "working", progress: { stage: "running" } },
      agentMap
    ),
    ""
  );

  // 2) 远程可达链接（https://app.t3.codes）与同机 loopback 链接（pageHostname=127.0.0.1）
  const remoteHtml = renderTaskT3Pulse(
    {
      id: "t_r",
      to_agent_id: "dev--t3",
      state: "working",
      progress: {
        t3_pulse: {
          thread_id: "thr_remote_1",
          thread_status: "running",
          thread_link: "https://app.t3.codes/threads/env1/thr_remote_1",
          item_count: 8,
          run_count: 2,
          pending_request_count: 3,
          summary: "正在分析代码",
          updated_at: Date.now() - 2000,
          stale: false,
        },
      },
    },
    agentMap,
    { pageHostname: "hub.example.com" }
  );
  assert.ok(remoteHtml.includes("查看 T3 现场"));
  assert.ok(remoteHtml.includes('href="https://app.t3.codes/threads/env1/thr_remote_1"'));
  assert.ok(remoteHtml.includes('target="_blank" rel="noopener noreferrer"'));
  assert.ok(remoteHtml.includes("状态：执行中"));
  assert.ok(remoteHtml.includes("消息 8"));
  assert.ok(remoteHtml.includes("轮次 2"));
  assert.ok(remoteHtml.includes("T3 有待处理请求（3 项）"));
  assert.equal(remoteHtml.includes("等待审批"), false, "pending_request_count 严禁武断断言为等待审批");

  const sameHostLoopbackHtml = renderTaskT3Pulse(
    {
      id: "t_lb_local",
      to_agent_id: "dev--t3",
      state: "completed",
      receipt: {
        data: {
          session_id: "thr_lb_1",
          thread_link: "http://127.0.0.1:3773/threads/thr_lb_1",
          thread_status: "idle",
        },
      },
    },
    agentMap,
    { pageHostname: "127.0.0.1" }
  );
  assert.ok(sameHostLoopbackHtml.includes("查看 T3 现场"));
  assert.ok(sameHostLoopbackHtml.includes('href="http://127.0.0.1:3773/threads/thr_lb_1"'));

  // 2b) 危险协议拦截（javascript: / data:）
  const evilProtoHtml = renderTaskT3Pulse(
    {
      id: "t_evil_url",
      to_agent_id: "dev--t3",
      state: "working",
      progress: {
        t3_pulse: {
          thread_id: "thr_evil_1",
          thread_link: "javascript:alert(1)",
          updated_at: Date.now(),
        },
      },
    },
    agentMap,
    { pageHostname: "127.0.0.1" }
  );
  assert.equal(evilProtoHtml.includes("javascript:"), false);
  assert.equal(evilProtoHtml.includes("查看 T3 现场"), false);
  assert.ok(evilProtoHtml.includes("仅执行设备本地可访"));

  // 3) 跨设备 loopback 降级为本机打开指引，以及仅有 thread_id 无链接
  const crossDeviceHtml = renderTaskT3Pulse(
    {
      id: "t_cross",
      to_agent_id: "dev--t3",
      state: "working",
      progress: {
        t3_pulse: {
          thread_id: "thr_cross_1",
          thread_link: "http://localhost:3773/threads/thr_cross_1",
          updated_at: Date.now(),
        },
      },
    },
    agentMap,
    { pageHostname: "hub.example.com" }
  );
  assert.equal(crossDeviceHtml.includes("查看 T3 现场"), false);
  assert.ok(crossDeviceHtml.includes("仅执行设备本地可访"));
  assert.ok(crossDeviceHtml.includes("thr_cross_1"));
  assert.ok(crossDeviceHtml.includes("t3 thread show thr_cross_1"));

  // 4) 尚未获得 Thread ID
  const waitingIdHtml = renderTaskT3Pulse(
    {
      id: "t_wait",
      to_agent_id: "dev--t3",
      state: "working",
      progress: {
        t3_pulse: {
          thread_id: "",
          source_device_id: "dev",
          updated_at: null,
          stale: false,
        },
      },
    },
    agentMap
  );
  assert.ok(waitingIdHtml.includes("T3 执行中 · 尚未获取线程号（新线程将在完成后补展链接）"));

  // 5) 旁路查询失败（stale === true）保留上次快照内容 + 温和提示 + XSS 转义
  const staleHtml = renderTaskT3Pulse(
    {
      id: "t_stale",
      to_agent_id: "dev--t3",
      state: "working",
      progress: {
        t3_pulse: {
          thread_id: "thr_stale_1",
          thread_status: 'run<img src=x onerror="alert(1)">',
          item_count: 5,
          summary: '<script>alert(1)</script>已完成一半',
          updated_at: Date.now() - 10_000,
          stale: true,
        },
      },
    },
    agentMap
  );
  assert.ok(staleHtml.includes("进度暂未刷新，显示上次记录"));
  assert.ok(staleHtml.includes("消息 5"));
  assert.ok(staleHtml.includes("已完成一半"));
  assert.equal(/<script|<img/i.test(staleHtml), false, "不可信文本必须纯文本 HTML 转义");

  // 验证集成到 renderThreadsView
  setState({
    state: {
      hub_url: "https://hub.example.com",
      agents: [
        { id: "dev--t3", name: "T3 Code", platform: "t3", worker_key: "t3", enabled: true, online: true, role: "worker" },
      ],
      devices: [],
      threads: [
        {
          context_id: "ctx_t3_ui",
          title: "T3 微脉搏集成视图",
          state: "working",
          task_count: 1,
          updated_at: Date.now(),
        },
      ],
    },
    selectedThreadId: "ctx_t3_ui",
    selectedThreadDetail: {
      context_id: "ctx_t3_ui",
      title: "T3 微脉搏集成视图",
      from_node: "owner",
      agents: ["dev--t3"],
      tasks: [
        {
          id: "tsk_ui_1",
          context_id: "ctx_t3_ui",
          from_node: "owner",
          to_agent_id: "dev--t3",
          title: "执行集成测试",
          state: "working",
          progress: {
            stage: "running",
            t3_pulse: {
              thread_id: "thr_ui_1",
              thread_status: "running",
              summary: "测试渲染接入",
              updated_at: Date.now(),
              stale: false,
            },
          },
          messages: [],
        },
      ],
    },
  });
  const listEl = { innerHTML: "", querySelectorAll: () => [], scrollIntoView: () => {} };
  const pagerEl = { innerHTML: "", querySelectorAll: () => [] };
  const container = {
    innerHTML: "",
    querySelector(sel) {
      if (sel === "#thread-list") return listEl;
      if (sel === "#thread-pager") return pagerEl;
      return null;
    },
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  renderThreadsView(container, () => {});
  assert.ok(container.innerHTML.includes("t3-pulse-row"));
  assert.ok(container.innerHTML.includes("测试渲染接入"));
});

test("M3 Cloud Templates: 全部 14 套模板含两档汇报指引与防滥报判据，且严守全部既有契约", () => {
  assert.equal(DEFAULT_AGENT_TEMPLATES.length, 14);

  for (const tpl of DEFAULT_AGENT_TEMPLATES) {
    const mode = resolveTemplateConnectMode(tpl);
    const transports = tpl.id === "generic-http" ? ["poll", "longpoll", "webhook"] : [tpl.transport || "poll"];
    for (const transport of transports) {
      for (const role of ["worker", "leader"]) {
        const token = `ah_ag_m3_secret_${tpl.id}_${role}`;
        const prompt = buildAgentOnboardingPrompt({
          hubUrl: "https://hub.example.test",
          agent: {
            id: `${tpl.id}-${role}`,
            name: tpl.default_name || tpl.name,
            role,
            platform: tpl.id,
            transport,
            poll_interval_min: tpl.poll_interval_min,
            summary: tpl.summary_hint || "测试助手",
          },
          token,
          template: tpl,
        });

        assert.ok(prompt.includes("progress"), `${tpl.id} (${role}/${transport}) 应包含 progress 档位说明`);
        assert.ok(prompt.includes("finding"), `${tpl.id} (${role}/${transport}) 应包含 finding 档位说明`);
        assert.ok(prompt.includes("禁止把常规进展标为"), `${tpl.id} (${role}/${transport}) 应包含防滥报严格判据`);
        assert.ok(prompt.includes("input-required"), `${tpl.id} (${role}/${transport}) 应明确阻塞走 input-required`);
        assert.ok(prompt.includes("auth-required"), `${tpl.id} (${role}/${transport}) 应明确高危走 auth-required`);
        assert.ok(prompt.includes("pending_instructions"), `${tpl.id} (${role}/${transport}) 应说明 pending_instructions 确认机制`);

        if (mode === "mcp") {
          assert.ok(prompt.includes("a2a_report"), `${tpl.id} MCP 模板应引导使用 a2a_report`);
          assert.ok(prompt.includes("ack_instruction_ids"), `${tpl.id} MCP 模板应包含 ack_instruction_ids`);
          assert.equal(/\bcurl\b/i.test(prompt), false, `${tpl.id} MCP 模板严禁出现 curl`);
          assert.equal(prompt.includes(token), false, `${tpl.id} MCP 模板严禁泄露明文 token`);
          for (const leakedClient of ["Claude Desktop", "Cherry Studio", "OpenClaw"]) {
            assert.equal(prompt.includes(leakedClient), false, `${tpl.id} 不得夹带无关客户端名 ${leakedClient}`);
          }
          if (tpl.id === "autoclaw" && role === "worker") {
            assert.equal(prompt.includes("常驻总管"), false);
          }
          if (role === "leader") {
            assert.ok(prompt.includes('action": "instruct"') || prompt.includes('action="instruct"'));
          }
        } else if (tpl.id === "muse" || (tpl.id === "xiaodou" && transport !== "webhook")) {
          assert.ok(prompt.includes("ah report"), `${tpl.id} ah CLI 模板应包含 ah report`);
          assert.ok(prompt.includes("--finding"), `${tpl.id} ah CLI 模板应包含 --finding`);
          assert.ok(prompt.includes("--ack"), `${tpl.id} ah CLI 模板应包含 --ack`);
        } else {
          assert.ok(prompt.includes("/api/v1/tasks/<task_id>/activities"), `${tpl.id} HTTP 模板应包含 /activities`);
          assert.ok(prompt.includes("claim_token"), `${tpl.id} HTTP 模板应包含 claim_token`);
          assert.ok(prompt.includes("ack_instruction_ids"), `${tpl.id} HTTP 模板应包含 ack_instruction_ids`);
          assert.ok(prompt.includes("平滑降级为系统生命周期展示"), `${tpl.id} HTTP 模板应包含弱工具降级说明`);
        }
      }
    }
  }
});

test("M3 评审回归 P1-4 & P2-2: 下划线环境变量与 URL 凭据脱敏、ReDoS 免疫及 Web 控制台中文文案", async () => {
  // 1) P1-4: 带下划线环境变量与 URL Basic Auth 脱敏
  const envLeak = [
    "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI1234567890",
    "export DB_PASSWORD=mysecretpass",
    'STRIPE_API_KEY="rk_live_12345678"',
    "MY_APP_SECRET='hunter2'",
    "GITHUB_TOKEN=1234567890abcdef",
    "SERVICE_PRIVATE_KEY=abc123456789",
    'DB_PASSWORD="truncated_secret_at_eol',
    '{"AWS_SECRET_ACCESS_KEY":"wJalrXUtnFEMI"}',
    "https://user:mysecretpass@internal.host/repo",
    "postgres://admin:p%40ss:123@db.local:5432/app",
    "hook=ah_hk_1234567890abcdef",
  ].join("\n");
  const redacted = redactSensitiveText(envLeak);
  for (const forbidden of [
    "wJalrXUtnFEMI",
    "mysecretpass",
    "rk_live_12345678",
    "hunter2",
    "1234567890abcdef",
    "abc123456789",
    "truncated_secret_at_eol",
    "p%40ss:123",
    "ah_hk_1234567890abcdef",
  ]) {
    assert.equal(redacted.includes(forbidden), false, `敏感值 ${forbidden} 不得残留: ${redacted}`);
  }
  assert.ok(redacted.includes("https://user:[REDACTED]@internal.host/repo"));
  assert.ok(redacted.includes("postgres://admin:[REDACTED]@db.local:5432/app"));

  // 非敏感字段与普通带 @ 路径 URL 不得误伤
  const safeText = 'token_count: "1234", password_policy: "strict", api_key_id: "12345678", ref=https://example.com:8080/page@v1';
  assert.equal(redactSensitiveText(safeText), safeText);

  // 50 KiB 对抗噪声不得触发 ReDoS
  const hostilePayloads = [
    'DB_PASSWORD="' + "x".repeat(50_000),
    "a_".repeat(25_000) + "secret=12345678",
    "https://" + "a:".repeat(25_000),
  ];
  const t0 = performance.now();
  for (const p of hostilePayloads) redactSensitiveText(p);
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 200, `50 KiB 对抗样本脱敏应 < 200ms，实际 ${elapsed.toFixed(1)}ms`);

  // 2) P2-2: T3 线程状态中文映射与未知状态安全转义
  const agentMap = new Map([["dev--t3", { id: "dev--t3", name: "T3 Code", platform: "t3", worker_key: "t3", device_id: "dev" }]]);
  for (const [raw, expected] of [
    ["running", "状态：执行中"],
    ["idle", "状态：空闲"],
    ["waiting", "状态：等待输入"],
    ["failed", "状态：执行失败"],
  ]) {
    const html = renderTaskT3Pulse(
      {
        id: `t_${raw}`,
        to_agent_id: "dev--t3",
        state: "working",
        progress: { t3_pulse: { thread_id: "thr_zh", thread_status: raw, updated_at: Date.now() } },
      },
      agentMap
    );
    assert.ok(html.includes(expected), `thread_status=${raw} 应映射为 ${expected}，实际 ${html}`);
  }

  // 3) P2-2: 工作动态区优先展示任务标题、弱化裸 task_id 噪音
  const vm = await import("node:vm");
  const threadsSrc = fs.readFileSync(path.resolve("src/web/views/threads.js"), "utf8");
  const startIdx = threadsSrc.indexOf("function isSafeHttpUrl(");
  const endIdx = threadsSrc.indexOf("function renderActivitiesSection(");
  const ctx = vm.createContext({
    URL,
    escapeHtml: (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
    agentDisplayName: (ag, id) => ag?.name || id,
    formatRelativeTime: () => "刚刚",
    formatDateTime: () => "2026-12-17",
  });
  vm.runInContext(`${threadsSrc.slice(startIdx, endIdx)}\nthis.__exports = { renderActivityItem };`, ctx);
  const actHtml = ctx.__exports.renderActivityItem(
    { id: 1, task_id: "tsk_raw_noise_99", actor_id: "dev--t3", kind: "finding", body: "找到瓶颈", created_at: "2026-12-17T00:00:00Z" },
    agentMap,
    new Map([["tsk_raw_noise_99", "排查登录慢问题"]])
  );
  assert.ok(actHtml.includes("排查登录慢问题"), "有任务标题时应展示友好任务标题");
  assert.equal(actHtml.includes(">tsk_raw_noise_99<"), false, "不应将裸 task_id 直接作为可见文本塞给非技术用户");
});
