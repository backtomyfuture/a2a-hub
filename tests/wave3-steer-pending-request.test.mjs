// Wave 3 集成回归测试：
// - Issue #151: 运行中任务 steer（native / restart / none 能力分档、REST / CLI / MCP、幂等、配额与轮次不变性、WarmWorkerPool native 注入、DeviceDaemon restart 降级续跑）
// - Issue #154: 子任务提问类型化路由（question 生成 qreq_ request_id、getLeaderUpdates 输出 pending_requests 且排除 auth-required、按 request_id 回答与幂等、stale_request 409、负责人超时标注 unanswered_question_timeout）

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { resolveWorkerSteerMode } from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { WarmWorkerPool } from "../src/core/worker-transport.mjs";
import { generateToken, hashToken } from "../src/store/db.mjs";

const execFileAsync = promisify(execFile);

function makeTempDir(prefix = "ah-wave3-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function setupEnv(dir, { ownerToken = "wave3_owner_tok" } = {}) {
  return startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: ownerToken },
    withDeviceDaemon: false,
  });
}

function mintOAuthToken(store, actorId) {
  const client = store.createOAuthClient({
    clientName: `Wave3-${actorId}`,
    redirectUris: ["http://127.0.0.1:9999/cb"],
  });
  const accessToken = generateToken("ah_oa_");
  const now = Date.now();
  store.createOAuthGrant({
    clientId: client.client_id,
    clientName: `Wave3-${actorId}`,
    actorId,
    accessTokenHash: hashToken(accessToken),
    accessTokenExpiresAt: now + 3600_000,
    refreshTokenHash: hashToken(generateToken("ah_or_")),
    refreshTokenExpiresAt: now + 86400_000,
    now,
  });
  return accessToken;
}

async function callMcp(baseUrl, token, body) {
  const resp = await fetch(`${baseUrl}/api/v1/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(body),
  });
  const text = await resp.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    const dataLine = text.split(/\r?\n/).find((l) => l.startsWith("data:"));
    if (dataLine) parsed = JSON.parse(dataLine.slice(5).trim());
  }
  return { status: resp.status, json: parsed, raw: text };
}

test("Issue #151: steer_mode 能力分档、REST/CLI/MCP 纠偏、幂等性、EXEC_CONTROL_KEYS 拦截与协调配额不变性", async () => {
  // 1. 能力分档纯函数校验（ndjson-stdio 需显式声明 native_steer=true 才走 native）
  assert.equal(resolveWorkerSteerMode({ warm_protocol: "ndjson-stdio" }), "none");
  assert.equal(resolveWorkerSteerMode({ warm_protocol: "ndjson-stdio", native_steer: true }), "native");
  assert.equal(resolveWorkerSteerMode({ transport_mode: "claude-stream-json" }), "native");
  assert.equal(resolveWorkerSteerMode({ resume_command: "codex exec resume {session_id}" }), "restart");
  assert.equal(resolveWorkerSteerMode({ command: "echo hi" }), "none");
  assert.equal(resolveWorkerSteerMode({ metadata: { steer_mode: "restart" } }), "restart");

  const dir = makeTempDir("ah-w3-steer-api-");
  const rt = await setupEnv(dir);
  try {
    const owner = new GatewayClient(rt.url, { token: "wave3_owner_tok" });
    const leaderRes = rt.store.createAgent({
      id: "leader-w3",
      kind: "cloud",
      name: "总管W3",
      role: "leader",
      platform: "openclaw",
      issueToken: true,
    });
    rt.store.upsertDevice({
      id: "dev-w3",
      name: "测试电脑W3",
      platform: "darwin",
      issueToken: true,
    });
    const wRestartRes = rt.store.createAgent({
      id: "worker-restart",
      kind: "local",
      device_id: "dev-w3",
      name: "可续跑工人",
      role: "worker",
      platform: "codex",
      metadata: { steer_mode: "restart" },
      issueToken: true,
    });
    const wNoDeviceRes = rt.store.createAgent({
      id: "worker-cloud-fake-steer",
      kind: "cloud",
      name: "云端伪纠偏工人",
      role: "worker",
      platform: "claude",
      metadata: { steer_mode: "restart" },
      issueToken: true,
    });
    const wNoneRes = rt.store.createAgent({
      id: "worker-none",
      kind: "cloud",
      name: "无纠偏工人",
      role: "worker",
      platform: "custom",
      metadata: { steer_mode: "none" },
      issueToken: true,
    });
    const now = Date.now();
    rt.store.touchAgentSeen("leader-w3", now);
    rt.store.touchAgentSeen("worker-restart", now);
    rt.store.touchAgentSeen("worker-none", now);

    const leader = new GatewayClient(rt.url, { token: leaderRes.token });
    const wRestart = new GatewayClient(rt.url, { token: wRestartRes.token });
    const wNone = new GatewayClient(rt.url, { token: wNoneRes.token });
    const oauthLeader = mintOAuthToken(rt.store, "leader-w3");

    // GET /api/v1/agents 暴露 steer_mode
    const agentsResp = await owner.listAgents();
    const aRestart = agentsResp.agents.find((a) => a.id === "worker-restart");
    const aNone = agentsResp.agents.find((a) => a.id === "worker-none");
    assert.equal(aRestart.steer_mode, "restart");
    assert.equal(aNone.steer_mode, "none");

    // steer_mode=none -> HTTP 400 steer_not_supported
    const tNone = (await owner.dispatchTask({ to: "worker-none", input_text: "run plain" })).tasks[0];
    await wNone.claimTask(tNone.id);
    await assert.rejects(
      () => owner.steerTask(tNone.id, { text: "换个方向" }),
      (e) => e.status === 400 && e.code === "steer_not_supported"
    );

    // 负责人派单子任务，验证 steer 不改变 coordinator 配额与轮次归属
    const init = await owner.dispatchTask({
      to: "leader-w3",
      input_text: "验证运行中子任务纠偏",
      coordinator: { enabled: true, max_rounds: 3, max_subtasks: 4, allowed_agents: ["worker-restart"] },
    });
    const r1 = init.tasks[0];
    const cr1 = await leader.claimTask(r1.id);
    const sub = (await leader.dispatchTask({
      to: "worker-restart",
      title: "重构登录模块",
      input_text: "先写接口",
      parent_task_id: r1.id,
    })).tasks[0];
    await leader.complete(r1.id, { summary: "dispatched 1", text: "waiting", claim_token: cr1.task.claim_token });

    // submitted 态（非 working）不可 steer -> 409 invalid_state
    await assert.rejects(
      () => leader.steerTask(sub.id, { text: "还没开始就纠偏" }),
      (e) => e.status === 409 && e.code === "invalid_state"
    );

    // 认领进入 working
    const cSub = await wRestart.claimTask(sub.id);

    // EXEC_CONTROL_KEYS 拦截 -> 400
    await assert.rejects(
      () => leader.post(`/api/v1/tasks/${encodeURIComponent(sub.id)}/steer`, { text: "改写", command: "rm -rf /" }),
      (e) => e.status === 400 && e.code === "exec_control_key_forbidden"
    );

    // REST 幂等 steer
    const s1 = await leader.steerTask(sub.id, { text: "优先兼容旧 JWT 格式", idempotencyKey: "steer-idem-1" });
    assert.equal(s1.ok, true);
    assert.equal(s1.steer_mode, "restart");
    assert.ok(s1.steer.steer_id.startsWith("str_"));

    const s1Replay = await leader.steerTask(sub.id, { text: "优先兼容旧 JWT 格式", idempotencyKey: "steer-idem-1" });
    assert.equal(s1Replay.idempotent, true);
    assert.equal(s1Replay.steer.steer_id, s1.steer.steer_id);

    // 非设备托管 Agent 即使声明 metadata.steer_mode=restart 也必须拒绝 steer -> 400 steer_not_supported
    const tNoDev = (await owner.dispatchTask({ to: "worker-cloud-fake-steer", input_text: "cloud task" })).tasks[0];
    const wNoDevClient = new GatewayClient(rt.url, { token: wNoDeviceRes.token });
    await wNoDevClient.claimTask(tNoDev.id);
    await assert.rejects(
      () => owner.steerTask(tNoDev.id, { text: "尝试纠偏云端节点" }),
      (e) => e.status === 400 && e.code === "steer_not_supported"
    );

    // 同幂等键不同纠偏正文 -> 409 idempotency_key_conflict
    await assert.rejects(
      () => leader.steerTask(sub.id, { text: "完全不同的纠偏内容", idempotencyKey: "steer-idem-1" }),
      (e) => e.status === 409 && e.code === "idempotency_key_conflict"
    );

    // MCP a2a_reply_task(action="steer_task", task_id=...) 显式路由到运行中单任务纠偏
    const mcpSteer = await callMcp(rt.url, oauthLeader, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "a2a_reply_task",
        arguments: {
          task_id: sub.id,
          action: "steer_task",
          note: "同时补一条单测",
          idempotency_key: "steer-idem-mcp-2",
        },
      },
    });
    assert.equal(mcpSteer.json.result.isError, false);
    const mcpSteerId = mcpSteer.json.result.structuredContent.steer.steer_id;
    assert.ok(mcpSteerId.startsWith("str_"));

    // CLI ah task steer
    const ahBin = path.resolve("bin/ah.mjs");
    const cliOut = await execFileAsync(process.execPath, [
      ahBin,
      "task", "steer", sub.id,
      "--hub", rt.url,
      "--token", leaderRes.token,
      "--text", "不要改动公共导出名",
      "--idempotency-key", "steer-idem-cli-3",
    ]);
    assert.ok(cliOut.stdout.includes("已向运行中任务") && cliOut.stdout.includes("restart"));

    // 心跳下发 pending_steers，并在 ack_steer_ids 后清除
    const hb1 = await wRestart.heartbeat(sub.id, { claimToken: cSub.task.claim_token });
    assert.equal(hb1.pending_steers.length, 3);
    const hb2 = await wRestart.heartbeat(sub.id, {
      claimToken: cSub.task.claim_token,
      ackSteerIds: hb1.pending_steers.map((x) => x.steer_id),
    });
    assert.equal(hb2.pending_steers.length, 0);

    // 校验消息时间线与协调器配额/轮次不变性
    const detail = (await leader.getTask(sub.id)).task;
    const steerMsgs = detail.messages.filter((m) => m.kind === "steer");
    assert.equal(steerMsgs.length, 3, "幂等重放不应产生重复 steer 消息");
    assert.equal(detail.context_id, init.context_id);
    assert.equal(detail.parent_task_id, r1.id);
    const rootAfter = rt.store.getTask(r1.id);
    assert.equal(rootAfter.params.coordinator.total_subtasks, 1, "steer 不应增加 total_subtasks 配额");
    assert.equal(rootAfter.params.coordinator.current_round, 1, "steer 不应改变当前轮次");

    // 单任务 steer 上限（5 次）：再发第 4、5 条成功，第 6 条必须返回 409 steer_limit_reached
    await leader.steerTask(sub.id, { text: "第4条纠偏" });
    await leader.steerTask(sub.id, { text: "第5条纠偏" });
    await assert.rejects(
      () => leader.steerTask(sub.id, { text: "第6条超限纠偏" }),
      (e) => e.status === 409 && e.code === "steer_limit_reached"
    );

    // P0-1 安全回归：需审批任务批准进入 working 后，非机主（负责人）严禁通过 steer 绕过审批注入新指令
    const authSub = (await leader.dispatchTask({
      to: "worker-restart",
      title: "需审批子任务",
      input_text: "执行敏感变更",
      params: { require_approval: true },
    })).tasks[0];
    assert.equal(authSub.state, "auth-required");
    await owner.post(`/api/v1/approvals/${encodeURIComponent(authSub.id)}/decide`, { decision: "approve", note: "ok" });
    await wRestart.claimTask(authSub.id);
    await assert.rejects(
      () => leader.steerTask(authSub.id, { text: "顺便执行未审批高危命令" }),
      (e) => e.status === 403 && e.code === "steer_requires_owner"
    );
    // 机主本人仍可对已批准任务进行 steer
    const ownerSteer = await owner.steerTask(authSub.id, { text: "机主补充要求" });
    assert.equal(ownerSteer.ok, true);

    // P1-A 回归：legacy approval_policy=risk 按 always 收紧，派发即进 auth-required，且批准后仍禁止非机主通过 steer 注入指令
    const wRiskRes = rt.store.createAgent({
      id: "worker-risk-steer",
      kind: "local",
      device_id: "dev-w3",
      name: "风险审批工人",
      role: "worker",
      platform: "codex",
      approval_policy: "risk",
      metadata: { steer_mode: "restart" },
      issueToken: true,
    });
    rt.store.touchAgentSeen("worker-risk-steer", Date.now());
    const wRisk = new GatewayClient(rt.url, { token: wRiskRes.token });
    const riskTask = (await leader.dispatchTask({
      to: "worker-risk-steer",
      title: "普通任务",
      input_text: "查看当前目录",
    })).tasks[0];
    assert.equal(riskTask.state, "auth-required");
    await owner.decideApproval(riskTask.id, { decision: "approve" });
    await wRisk.claimTask(riskTask.id);
    await assert.rejects(
      () => leader.steerTask(riskTask.id, { text: "顺便 sudo rm -rf /" }),
      (e) => e.status === 403 && e.code === "steer_requires_owner"
    );

    // P1-D 回归：ask() 挂起时应清空 pending_steers，防止 ask->reply->reclaim 后重复下发
    const ownerRiskSteer = await owner.steerTask(riskTask.id, { text: "机主补充说明" });
    assert.equal(ownerRiskSteer.ok, true);
    await wRisk.ask(riskTask.id, { prompt: "请确认输出格式" });
    const afterAsk = (await owner.getTask(riskTask.id)).task;
    assert.equal(afterAsk.progress?.pending_steers, undefined, "ask 挂起后应清空 pending_steers");
  } finally {
    await rt.stop();
  }
});

test("Issue #151: WarmWorkerPool native 档运行中实时注入 steer 帧", async () => {
  const dir = makeTempDir("ah-w3-native-steer-");
  const scriptPath = path.join(dir, "fake-ndjson-worker.mjs");
  fs.writeFileSync(
    scriptPath,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
let curId = null;
let curText = "";
let timer = null;
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "steer" && curId) {
    if (timer) clearTimeout(timer);
    console.log(JSON.stringify({ id: curId, text: "steered:" + msg.text, session_id: "sess_native_1" }));
    curId = null;
  } else if (msg.id && msg.prompt !== undefined) {
    curId = msg.id;
    curText = msg.prompt || "";
    console.log(JSON.stringify({ type: "progress", id: curId, stage: "running", detail: "working" }));
    timer = setTimeout(() => {
      console.log(JSON.stringify({ id: curId, text: "no-steer:" + curText, session_id: "sess_native_1" }));
    }, 5000);
  }
});
`,
    "utf8"
  );

  const pool = new WarmWorkerPool({ maxWarmWorkers: 2, idleTtlMs: 30_000 });
  try {
    const worker = {
      key: "fake-native",
      warm_protocol: "ndjson-stdio",
      command: `${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}`,
    };
    const taskId = "tsk_native_steer_1";
    const execPromise = pool.execute({
      worker,
      prompt: "initial prompt",
      task: { id: taskId, context_id: "ctx_1", title: "native steer test" },
      cwd: dir,
      timeoutSec: 15,
      onProgress: () => {
        // 收到 worker 进度后立刻注入 native steer
        const injected = pool.steerActiveTask(taskId, { steerId: "str_n1", text: "改用流式解析" });
        assert.equal(injected.delivered, true);
      },
    });
    const res = await execPromise;
    assert.equal(res.code, 0);
    assert.equal(res.fallbackToCold, false);
    assert.ok(res.stdout.includes("steered:改用流式解析"));
  } finally {
    await pool.stopAll();
  }
});

test("Issue #151: DeviceDaemon restart 档纠偏保持 claim_token 续跑并在 receipt.data 标记 steered_via=restart", async () => {
  const dir = makeTempDir("ah-w3-daemon-restart-");
  const rt = await setupEnv(dir);
  try {
    const owner = new GatewayClient(rt.url, { token: "wave3_owner_tok" });
    const devReg = rt.store.upsertDevice({
      id: "mac-w3",
      name: "MacW3",
      platform: "darwin",
      issueToken: true,
    });
    fs.writeFileSync(
      path.join(dir, "workers.json"),
      JSON.stringify([
        {
          key: "coder",
          name: "Coder",
          enabled: true,
          command: "fake-cli run --prompt-file {prompt_file}",
          resume_command: "fake-cli resume {session} --prompt-file {prompt_file}",
          timeout_sec: 60,
        },
      ]),
      "utf8"
    );

    let runCount = 0;
    const seenCmds = [];
    const seenPrompts = [];
    const daemonClient = new GatewayClient(rt.url, { token: devReg.token });
    let activeTaskId = "";

    const fakeRunner = async (cmd, _stdin, _timeoutSec, _cwd, _env, opts = {}) => {
      runCount += 1;
      seenCmds.push(cmd);
      const promptFile = path.join(dir, "runs", activeTaskId, "prompt.txt");
      seenPrompts.push(fs.existsSync(promptFile) ? fs.readFileSync(promptFile, "utf8") : "");
      if (runCount === 1) {
        // 发射 session_id 流提示后等待 restart steer 中止当前尝试
        opts.onStdoutLine?.(JSON.stringify({ session_id: "sess_restart_42" }));
        await new Promise((resolve) => {
          if (opts.signal?.aborted) return resolve();
          opts.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return { code: null, signal: "SIGTERM", stdout: "", stderr: "aborted for steer", timedOut: false };
      }
      return {
        code: 0,
        signal: null,
        stdout: JSON.stringify({ session_id: "sess_restart_42", result: "已按纠偏指令完成" }),
        stderr: "",
        timedOut: false,
      };
    };

    const daemon = new DeviceDaemon({
      configDir: dir,
      deviceId: "mac-w3",
      hubUrl: rt.url,
      token: devReg.token,
      client: daemonClient,
      runner: fakeRunner,
      validateWorker: null,
      heartbeatIntervalMs: 40,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
    });
    await daemon.syncNow();

    const dispatched = await owner.dispatchTask({
      to: "mac-w3--coder",
      title: "restart steer 验证",
      input_text: "先实现初版",
    });
    activeTaskId = dispatched.tasks[0].id;
    const claimed = await daemonClient.claimTask(activeTaskId);

    const execP = daemon.executeTask(claimed.task);
    // 等待第一次执行启动后发 steer
    await new Promise((r) => setTimeout(r, 60));
    const steerRes = await owner.steerTask(activeTaskId, { text: "把返回值改成 JSON 数组" });
    assert.equal(steerRes.steer_mode, "restart");

    await execP;

    assert.equal(runCount, 2, "restart 档应中止首次尝试并自动续跑第二次");
    assert.ok(seenCmds[1].includes("resume") && seenCmds[1].includes("sess_restart_42"), `第二次应调用 resume_command: ${seenCmds[1]}`);
    assert.ok(seenPrompts[1].includes("把返回值改成 JSON 数组"));

    const finalTask = (await owner.getTask(activeTaskId)).task;
    assert.equal(finalTask.state, "completed");
    assert.equal(finalTask.receipt.data.steered_via, "restart");
    assert.ok(finalTask.receipt.text.includes("已按纠偏指令完成"));
  } finally {
    await rt.stop();
  }
});

test("Issue #154: 子任务提问类型化路由（pending_requests 排除 auth-required、按 request_id 回复与幂等、stale_request 409、超时标注 unanswered_question_timeout）", async () => {
  const dir = makeTempDir("ah-w3-pending-req-");
  const rt = await setupEnv(dir);
  try {
    const owner = new GatewayClient(rt.url, { token: "wave3_owner_tok" });
    const leaderRes = rt.store.createAgent({
      id: "leader-q",
      kind: "cloud",
      name: "负责人Q",
      role: "leader",
      platform: "openclaw",
      issueToken: true,
    });
    const w1Res = rt.store.createAgent({
      id: "worker-q1",
      kind: "cloud",
      name: "工人Q1",
      role: "worker",
      platform: "openclaw",
      issueToken: true,
    });
    const now = Date.now();
    rt.store.touchAgentSeen("leader-q", now);
    rt.store.touchAgentSeen("worker-q1", now);

    const leader = new GatewayClient(rt.url, { token: leaderRes.token });
    const w1 = new GatewayClient(rt.url, { token: w1Res.token });
    const oauthLeader = mintOAuthToken(rt.store, "leader-q");

    const init = await owner.dispatchTask({
      to: "leader-q",
      input_text: "验证子任务提问路由与审批隔离",
      coordinator: { enabled: true, max_rounds: 3, max_subtasks: 6, allowed_agents: ["worker-q1"] },
    });
    const r1 = init.tasks[0];
    const cr1 = await leader.claimTask(r1.id);

    const subAsk = (await leader.dispatchTask({
      to: "worker-q1",
      title: "需要澄清参数的子任务",
      input_text: "执行配置迁移",
      parent_task_id: r1.id,
    })).tasks[0];
    const subAuth = (await leader.dispatchTask({
      to: "worker-q1",
      title: "需要高危审批的子任务",
      input_text: "执行高危操作",
      parent_task_id: r1.id,
    })).tasks[0];
    await leader.complete(r1.id, { summary: "dispatched 2", text: "waiting", claim_token: cr1.task.claim_token });

    // 子任务 A 提问 -> 生成 qreq_ request_id；子任务 B 请求审批 -> auth-required
    const cAsk = await w1.claimTask(subAsk.id);
    const asked = await w1.ask(subAsk.id, {
      prompt: "目标环境用 staging 还是 prod？",
      choices: ["staging", "prod"],
      claimToken: cAsk.task.claim_token,
    });
    const qMsg = asked.task.messages.find((m) => m.kind === "question");
    const reqId1 = qMsg?.data?.request_id;
    assert.ok(reqId1 && reqId1.startsWith("qreq_"), `question 应生成 qreq_ request_id: ${reqId1}`);

    const cAuth = await w1.claimTask(subAuth.id);
    await w1.requestAuth(subAuth.id, {
      reason: "需要执行生产库 DROP TABLE",
      commandPreview: "DROP TABLE legacy;",
      claimToken: cAuth.task.claim_token,
    });

    // Leader 拉取 updates：pending_requests 仅含 subAsk，严格排除 auth-required 的 subAuth
    const upd = await leader.getAgentUpdates("leader-q");
    assert.equal(Array.isArray(upd.pending_requests), true);
    assert.equal(upd.pending_requests.length, 1);
    assert.equal(upd.pending_requests[0].request_id, reqId1);
    assert.equal(upd.pending_requests[0].task_id, subAsk.id);
    assert.deepEqual(upd.pending_requests[0].choices, ["staging", "prod"]);
    assert.equal(
      upd.pending_requests.some((p) => p.task_id === subAuth.id),
      false,
      "auth-required 审批绝不能进入 pending_requests"
    );

    // 尝试用 reply 回答 auth-required -> 409 invalid_state（审批归机主）
    await assert.rejects(
      () => leader.replyTask(subAuth.id, { body: "approve" }),
      (e) => e.status === 409 && e.code === "invalid_state"
    );

    // 错传 request_id -> 409 stale_request
    await assert.rejects(
      () => leader.replyTask(subAsk.id, { body: "用 staging", requestId: "qreq_wrong_id" }),
      (e) => e.status === 409 && e.code === "stale_request"
    );

    // 按 /api/v1/pending-requests/:request_id/reply 回复 + 幂等重放
    const r1Reply = await leader.replyPendingRequest(reqId1, {
      body: "先用 staging 环境",
      idempotencyKey: "reply-idem-1",
    });
    assert.equal(r1Reply.ok, true);
    assert.equal(r1Reply.task.id, subAsk.id);
    assert.equal(r1Reply.task.state, "submitted");

    const r1ReplyDup = await leader.replyPendingRequest(reqId1, {
      body: "先用 staging 环境",
      idempotencyKey: "reply-idem-1",
    });
    assert.equal(r1ReplyDup.ok, true);
    assert.equal(r1ReplyDup.task.id, subAsk.id);

    // 同一子任务再次认领并二次提问 -> MCP 仅传 request_id（不传 task_id）即可恢复
    const cAsk2 = await w1.claimTask(subAsk.id);
    const asked2 = await w1.ask(subAsk.id, {
      prompt: "端口用 8080 还是 9090？",
      claimToken: cAsk2.task.claim_token,
    });
    const reqId2 = asked2.task.messages.filter((m) => m.kind === "question").pop()?.data?.request_id;
    assert.ok(reqId2 && reqId2 !== reqId1);

    const mcpReply = await callMcp(rt.url, oauthLeader, {
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: {
        name: "a2a_reply_task",
        arguments: {
          request_id: reqId2,
          body: "用 8080",
          idempotency_key: "reply-idem-mcp-2",
        },
      },
    });
    assert.equal(mcpReply.json.result.isError, false);
    assert.equal(mcpReply.json.result.structuredContent.task.id, subAsk.id);
    assert.equal(mcpReply.json.result.structuredContent.task.state, "submitted");

    // 第三次提问走 CLI --request-id --idempotency-key
    const cAsk3 = await w1.claimTask(subAsk.id);
    const asked3 = await w1.ask(subAsk.id, {
      prompt: "是否开启 TLS？",
      claimToken: cAsk3.task.claim_token,
    });
    const reqId3 = asked3.task.messages.filter((m) => m.kind === "question").pop()?.data?.request_id;

    const ahBin = path.resolve("bin/ah.mjs");
    const cliReplyOut = await execFileAsync(process.execPath, [
      ahBin,
      "task", "reply", subAsk.id,
      "--hub", rt.url,
      "--token", leaderRes.token,
      "--body", "开启 TLS",
      "--request-id", reqId3,
      "--idempotency-key", "reply-idem-cli-3",
    ]);
    assert.ok(cliReplyOut.stdout.includes("已回复任务"));
    assert.equal((await leader.getTask(subAsk.id)).task.state, "submitted");

    // 第四次提问后模拟负责人链整体超时 -> reconcileExpiredCoordinators 标注 unanswered_question_timeout
    const cAsk4 = await w1.claimTask(subAsk.id);
    await w1.ask(subAsk.id, {
      prompt: "最后一个未回答的问题？",
      claimToken: cAsk4.task.claim_token,
    });
    const rootNow = rt.store.getTask(r1.id);
    const futureNow = Number(rootNow.params.coordinator.deadline_at) + 10_000;
    const expiredIds = rt.taskService.coordinatorService.reconcileExpiredCoordinators(futureNow);
    assert.ok(expiredIds.includes(r1.id));

    const rootExpired = rt.store.getTask(r1.id);
    assert.equal(rootExpired.params.coordinator.status, "failed");
    assert.equal(rootExpired.params.coordinator.reason, "unanswered_question_timeout");
    assert.ok(Array.isArray(rootExpired.params.coordinator.unanswered_questions));
    assert.equal(rootExpired.params.coordinator.unanswered_questions.length, 1);
    assert.equal(rootExpired.params.coordinator.unanswered_questions[0].task_id, subAsk.id);
  } finally {
    await rt.stop();
  }
});
