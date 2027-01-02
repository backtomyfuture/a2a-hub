import { pairTestDevice } from "./pair-fixture.mjs";
// Issue #75 A0 基线回归测试（仅测试，零业务代码修改）：
// 在完全隔离的临时目录中启动真实 Hub + 两个真实设备客户端（旧版 token 接入）+ 跨平台可执行替身 Worker：
// 1. 两台电脑同名 Worker 区分（Agent ID、在线态、工作区隔离与防错派）
// 2. 跨机多步交接（含 >6000 字自动 .md 交接附件）每步精确执行一次
// 3. 审批（auth-required 审批前 0 次 -> 放行后精确 1 次）、在途取消（canceled 不覆盖终态）、同上下文续接（同机 --resume / 跨机不串会话）与重启幂等保持
// 4. 旧版自部署配置兼容（config.json / workers.json / app.env 加载、同步、执行与重启前后磁盘字节内容完全不变）

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import {
  loadConfigJson,
  loadWorkersJson,
  mergeAppEnv,
  readEnvFile,
  saveConfigJson,
  saveWorkersJson,
} from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import {
  readNodeAppEnvState,
  resolveRemoteDeviceSettings,
  resolveRemoteDeviceSettingsWithSource,
} from "../src/core/node-config.mjs";
import { shellQuote } from "../src/core/receipt.mjs";
import {
  mkTmp,
  readJsonl,
  rmTmp,
  sha256,
  writeExecutableNodeWrapper,
} from "./fixtures/pr1-test-helpers.mjs";

const SILENT_LOGGER = { log() {}, info() {}, warn() {}, error() {}, debug() {} };

async function waitUntil(predicate, { timeoutMs = 15_000, intervalMs = 25, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await predicate();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  const suffix = lastErr ? ` (last error: ${lastErr.message})` : "";
  throw new Error(`等待超时 (${timeoutMs}ms): ${label}${suffix}`);
}

// 可记录真实子进程调用次数的跨平台替身 Worker：
// 每次执行均向独立 JSONL 写入设备、worker、task_id、cwd、resume 与交接附件读取情况。
function createRecordingStubWorker(binDir, logFile) {
  return writeExecutableNodeWrapper(
    binDir,
    "a0-stub-cli",
    `
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
function getFlag(name) {
  const idx = argv.indexOf(name);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : "";
}

const device = getFlag("--device");
const worker = getFlag("--worker");
const resume = getFlag("--resume");
const prompt = fs.readFileSync(getFlag("--prompt-file"), "utf8");
const logPath = ${JSON.stringify(logFile)};
const taskId = process.env.AH_TASK_ID || "";
const agentId = process.env.AH_AGENT_ID || "";
const deviceEnv = process.env.AH_DEVICE_ID || "";
const runDir = process.env.AH_RUN_DIR || "";
const cwd = fs.realpathSync(process.cwd());

function appendRecord(rec) {
  fs.appendFileSync(logPath, JSON.stringify({
    ...rec,
    device,
    worker,
    task_id: taskId,
    agent_id: agentId,
    device_env: deviceEnv,
    cwd,
    resume,
    pid: process.pid,
    ts: Date.now(),
  }) + "\\n", "utf8");
}

function inspectDownloadedFiles() {
  if (!runDir) return { count: 0, names: [], hasEndMarker: false };
  const inputPath = path.join(runDir, "input.json");
  if (!fs.existsSync(inputPath)) return { count: 0, names: [], hasEndMarker: false };
  try {
    const parsed = JSON.parse(fs.readFileSync(inputPath, "utf8"));
    const files = Array.isArray(parsed?.downloaded_files) ? parsed.downloaded_files : [];
    let hasEndMarker = false;
    const names = [];
    for (const f of files) {
      names.push(String(f?.name || ""));
      if (f?.local_path && fs.existsSync(f.local_path)) {
        const text = fs.readFileSync(f.local_path, "utf8");
        if (text.includes("HANDOFF_A0_END_MARKER")) hasEndMarker = true;
      }
    }
    return { count: files.length, names, hasEndMarker };
  } catch {
    return { count: 0, names: [], hasEndMarker: false };
  }
}

if (prompt.includes("[SLEEP_LONG]")) {
  appendRecord({ event: "started", mode: "sleep_long" });
  const onSignal = (sig) => {
    appendRecord({ event: "aborted", signal: sig });
    process.exit(143);
  };
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  process.on("SIGINT", () => onSignal("SIGINT"));
  setTimeout(() => {
    appendRecord({ event: "finished", mode: "sleep_long" });
    process.stdout.write(JSON.stringify({
      result: "SHOULD_NOT_FINISH_WHEN_CANCELED",
      session_id: device + "_" + worker + "_sess_sleep",
    }));
  }, 20_000);
} else if (prompt.includes("[LONG_REPORT]")) {
  const longBody = [
    "HANDOFF_A0_START_MARKER",
    "由 " + device + "/" + worker + " 在 " + cwd + " 生成的跨机长文报告。",
    "细节核查条目与上下文证据。".repeat(620),
    "HANDOFF_A0_END_MARKER",
  ].join("\\n");
  appendRecord({ event: "executed", mode: "long_report", result_len: longBody.length });
  process.stdout.write(JSON.stringify({
    result: longBody,
    session_id: device + "_" + worker + "_sess_wf",
  }));
} else if (prompt.includes("[REVIEW_HANDOFF]")) {
  const dl = inspectDownloadedFiles();
  appendRecord({
    event: "executed",
    mode: "review_handoff",
    downloaded_count: dl.count,
    downloaded_names: dl.names,
    handoff_end_seen: dl.hasEndMarker,
  });
  process.stdout.write(JSON.stringify({
    result: "REVIEW_OK:" + device + ":" + worker + ":files=" + dl.count + ":marker=" + dl.hasEndMarker,
    session_id: device + "_" + worker + "_sess_review",
  }));
} else {
  const mode = resume ? "resume" : "fresh";
  appendRecord({ event: "executed", mode, prompt_len: prompt.length });
  process.stdout.write(JSON.stringify({
    result: "OK:" + device + ":" + worker + ":" + mode + (resume ? ":" + resume : ""),
    session_id: device + "_" + worker + "_sess_1",
  }));
}
`
  );
}

function buildStubWorkerSpec({ stubBin, deviceId, workerKey, name, workspaceRoot, approvalPolicy = "never" }) {
  const baseCmd = `${shellQuote(stubBin)} --device ${shellQuote(deviceId)} --worker ${shellQuote(workerKey)}`;
  return {
    key: workerKey,
    name,
    summary: `${deviceId} 上的 ${workerKey} 替身`,
    command: `${baseCmd} --prompt-file {prompt_file}`,
    resume_command: `${baseCmd} --resume {session} --prompt-file {prompt_file}`,
    workspace_root: workspaceRoot,
    approval_policy: approvalPolicy,
    timeout_sec: 30,
  };
}

function createIsolatedDaemon({
  configDir,
  homeDir,
  deviceId,
  hubUrl,
  token,
  maxConcurrent,
  heartbeatIntervalMs = 80,
}) {
  return new DeviceDaemon({
    configDir,
    homeDir,
    deviceId,
    hubUrl,
    token,
    ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
    env: { PATH: process.env.PATH || "" },
    pollTimeoutSec: 1,
    heartbeatIntervalMs,
    modelProbeIntervalMs: 0,
    configWatchIntervalMs: 0,
    manageLocalRetention: false,
    probeModelsFn: async () => null,
    probeCliVersionFn: async () => null,
    probeLoginFn: async () => null,
    collectDoctorReportFn: async () => ({ status: "ok", checks: [] }),
    collectGitChangesFn: async () => ({ changes: [], status: "ok" }),
    logger: SILENT_LOGGER,
  });
}

function countByTask(records, taskId, event = null) {
  return records.filter((r) => r.task_id === taskId && (!event || r.event === event)).length;
}

test("A0-1: 双机同名 Worker 区分、跨机交接每步精确一次、审批/取消/续接与重启基线", async (t) => {
  const rootDir = mkTmp("ah-a0-baseline-");
  const hubDir = path.join(rootDir, "hub");
  const devHomeDir = path.join(rootDir, "dev-home");
  const devOfficeDir = path.join(rootDir, "dev-office");
  const fakeHomeA = path.join(rootDir, "home-a");
  const fakeHomeB = path.join(rootDir, "home-b");
  const wsHomeRoot = path.join(rootDir, "ws-home");
  const wsOfficeRoot = path.join(rootDir, "ws-office");
  const wsHomeProject = path.join(wsHomeRoot, "repo-home");
  const wsOfficeProject = path.join(wsOfficeRoot, "repo-office");
  const binDir = path.join(rootDir, "bin");
  const logFile = path.join(rootDir, "invocations.jsonl");

  for (const d of [hubDir, devHomeDir, devOfficeDir, fakeHomeA, fakeHomeB, wsHomeProject, wsOfficeProject, binDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const stubBin = createRecordingStubWorker(binDir, logFile);
  const ownerToken = "a0_baseline_owner_token";
  const hubEnv = { AH_API_TOKEN: ownerToken, PATH: process.env.PATH || "" };

  let rt = null;
  let daemonHome = null;
  let daemonOffice = null;

  const startBothDaemons = async (hubUrl, homeToken, officeToken) => {
    daemonHome = createIsolatedDaemon({
      configDir: devHomeDir,
      homeDir: fakeHomeA,
      deviceId: "home-mac",
      hubUrl,
      token: homeToken,
      maxConcurrent: 3,
    });
    daemonOffice = createIsolatedDaemon({
      configDir: devOfficeDir,
      homeDir: fakeHomeB,
      deviceId: "office-mac",
      hubUrl,
      token: officeToken,
      maxConcurrent: 3,
    });
    // 启动真实长轮询循环
    void daemonHome.start();
    void daemonOffice.start();
  };

  const stopBothDaemons = async () => {
    const stops = [];
    if (daemonHome) stops.push(daemonHome.stop({ graceMs: 1500 }));
    if (daemonOffice) stops.push(daemonOffice.stop({ graceMs: 1500 }));
    await Promise.all(stops);
    daemonHome = null;
    daemonOffice = null;
  };

  try {
    rt = await startHubRuntime({
      configDir: hubDir,
      listen: "127.0.0.1:0",
      env: hubEnv,
      withDeviceDaemon: false,
    });
    const owner = new GatewayClient(rt.url, { token: ownerToken });

    // 旧版接入方式：机主注册两台设备并签发 device token
    const regHome = await pairTestDevice(owner, { id: "home-mac", name: "家里 Mac", max_concurrent: 3 });
    const regOffice = await pairTestDevice(owner, { id: "office-mac", name: "办公室 Mac", max_concurrent: 3 });
    assert.ok(regHome.token && regOffice.token, "旧版设备接入应分别签发独立 token");

    saveConfigJson(devHomeDir, { deviceId: "home-mac", deviceName: "家里 Mac", hubUrl: rt.url, maxConcurrent: 3 });
    saveConfigJson(devOfficeDir, { deviceId: "office-mac", deviceName: "办公室 Mac", hubUrl: rt.url, maxConcurrent: 3 });

    // 两台电脑均挂同名 Worker: codex（普通执行）与 ops（always 审批）
    saveWorkersJson(devHomeDir, [
      buildStubWorkerSpec({
        stubBin,
        deviceId: "home-mac",
        workerKey: "codex",
        name: "Codex",
        workspaceRoot: wsHomeRoot,
      }),
      buildStubWorkerSpec({
        stubBin,
        deviceId: "home-mac",
        workerKey: "ops",
        name: "Ops",
        workspaceRoot: wsHomeRoot,
        approvalPolicy: "always",
      }),
    ]);
    saveWorkersJson(devOfficeDir, [
      buildStubWorkerSpec({
        stubBin,
        deviceId: "office-mac",
        workerKey: "codex",
        name: "Codex",
        workspaceRoot: wsOfficeRoot,
      }),
      buildStubWorkerSpec({
        stubBin,
        deviceId: "office-mac",
        workerKey: "ops",
        name: "Ops",
        workspaceRoot: wsOfficeRoot,
        approvalPolicy: "always",
      }),
    ]);

    await startBothDaemons(rt.url, regHome.token, regOffice.token);

    // 等待两台设备及其 4 个同名 Worker 全部上线
    const onlineAgents = await waitUntil(async () => {
      const res = await owner.listAgents({ online: true });
      const ids = new Set((res.agents || []).map((a) => a.id));
      const expected = ["home-mac--codex", "home-mac--ops", "office-mac--codex", "office-mac--ops"];
      return expected.every((id) => ids.has(id)) ? res.agents : null;
    }, { label: "双机同名 Worker 全部上线" });

    const devList = await owner.get("/api/v1/devices");
    assert.equal(devList.devices.length, 2, "Hub 应登记 2 台设备");

    // 1) 同名 Worker 区分与工作区隔离验证
    const homeCodexMeta = onlineAgents.find((a) => a.id === "home-mac--codex");
    const officeCodexMeta = onlineAgents.find((a) => a.id === "office-mac--codex");
    assert.equal(homeCodexMeta.device_id, "home-mac");
    assert.equal(officeCodexMeta.device_id, "office-mac");
    assert.deepEqual(homeCodexMeta.workspaces, ["repo-home"]);
    assert.deepEqual(officeCodexMeta.workspaces, ["repo-office"]);

    // 跨机错传 workspace 必须被派前拦截，不会落任务或误路由
    await assert.rejects(
      () =>
        owner.dispatchTask({
          to: "home-mac--codex",
          title: "错误工作区",
          input_text: "should reject",
          workspace: "repo-office",
        }),
      (err) => err.status === 400 && err.code === "invalid_workspace"
    );

    const dHomeOnly = await owner.dispatchTask({
      to: "home-mac--codex",
      title: "家里单独任务",
      input_text: "ping home",
      workspace: "repo-home",
    });
    const tHomeOnlyId = dHomeOnly.tasks[0].id;
    const tHomeOnly = await waitUntil(async () => {
      const t = (await owner.getTask(tHomeOnlyId)).task;
      return t.state === "completed" ? t : null;
    }, { label: "家里单独任务完成" });
    assert.equal(tHomeOnly.receipt.text, "OK:home-mac:codex:fresh");

    const dOfficeOnly = await owner.dispatchTask({
      to: "office-mac--codex",
      title: "办公室单独任务",
      input_text: "ping office",
      workspace: "repo-office",
    });
    const tOfficeOnlyId = dOfficeOnly.tasks[0].id;
    const tOfficeOnly = await waitUntil(async () => {
      const t = (await owner.getTask(tOfficeOnlyId)).task;
      return t.state === "completed" ? t : null;
    }, { label: "办公室单独任务完成" });
    assert.equal(tOfficeOnly.receipt.text, "OK:office-mac:codex:fresh");

    const afterSingle = readJsonl(logFile);
    assert.equal(countByTask(afterSingle, tHomeOnlyId, "executed"), 1);
    assert.equal(countByTask(afterSingle, tOfficeOnlyId, "executed"), 1);
    assert.equal(afterSingle.find((r) => r.task_id === tHomeOnlyId).cwd, fs.realpathSync(wsHomeProject));
    assert.equal(afterSingle.find((r) => r.task_id === tOfficeOnlyId).cwd, fs.realpathSync(wsOfficeProject));

    // 2) 跨机两步交接：home-mac--codex 生成 >6000 字长文 -> office-mac--codex 下载交接附件审阅，每步精确 1 次
    const wfStarted = await owner.startWorkflow({
      goal_text: "跨机协作：家里产出长文分析，办公室审阅交接附件",
      steps: [
        {
          key: "draft",
          name: "家里产出",
          agents: ["home-mac--codex"],
          workspace: "repo-home",
          instruction: "请执行 [LONG_REPORT] 并输出完整分析报告",
        },
        {
          key: "review",
          name: "办公室审阅",
          agents: ["office-mac--codex"],
          workspace: "repo-office",
          instruction: "请执行 [REVIEW_HANDOFF] 校验来自家里电脑的交接附件",
        },
      ],
    });
    assert.equal(wfStarted.ok, true);
    const runId = wfStarted.workflow_run.id;

    const wfFinal = await waitUntil(async () => {
      const res = await owner.getWorkflow(runId);
      return res.run?.status === "completed" ? res.run : null;
    }, { label: "跨机两步 Workflow 完成" });

    const wfStep0TaskId = wfFinal.step_states[0].task_ids[0];
    const wfStep1TaskId = wfFinal.step_states[1].task_ids[0];
    const wfStep0Task = (await owner.getTask(wfStep0TaskId)).task;
    const wfStep1Task = (await owner.getTask(wfStep1TaskId)).task;
    assert.equal(wfStep0Task.state, "completed");
    assert.equal(wfStep1Task.state, "completed");
    assert.ok(wfStep0Task.receipt.text.length > 6000, "Step 0 回执应超过 6000 字以触发 .md 交接附件");

    const afterWf = readJsonl(logFile);
    const step0Calls = afterWf.filter((r) => r.task_id === wfStep0TaskId && r.event === "executed");
    const step1Calls = afterWf.filter((r) => r.task_id === wfStep1TaskId && r.event === "executed");
    assert.equal(step0Calls.length, 1, "跨机交接 Step 0 必须精确执行 1 次");
    assert.equal(step1Calls.length, 1, "跨机交接 Step 1 必须精确执行 1 次");
    assert.equal(step0Calls[0].device, "home-mac");
    assert.equal(step1Calls[0].device, "office-mac");
    assert.equal(step0Calls[0].cwd, fs.realpathSync(wsHomeProject));
    assert.equal(step1Calls[0].cwd, fs.realpathSync(wsOfficeProject));
    assert.ok(step1Calls[0].downloaded_count >= 1, "办公室设备应收到跨机 .md 交接附件");
    assert.equal(step1Calls[0].handoff_end_seen, true, "办公室设备下载的交接附件应包含完整结尾标记");
    assert.ok(wfStep1Task.receipt.text.includes("marker=true"));

    // 3) 审批基线：approval_policy=always 审批前 0 次执行，机主放行后精确执行 1 次
    const dApproval = await owner.dispatchTask({
      to: "home-mac--ops",
      title: "需要审批的运维任务",
      input_text: "apply production config",
      workspace: "repo-home",
    });
    const tApprovalId = dApproval.tasks[0].id;
    assert.equal(dApproval.tasks[0].state, "auth-required");

    // 留出时间观察真实长轮询：未批准前替身绝对不得被拉起
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(countByTask(readJsonl(logFile), tApprovalId), 0, "未获机主审批前替身调用次数必须为 0");

    await owner.decideApproval(tApprovalId, { decision: "approve", note: "A0 baseline approved" });
    const tApprovalDone = await waitUntil(async () => {
      const t = (await owner.getTask(tApprovalId)).task;
      return t.state === "completed" ? t : null;
    }, { label: "审批放行任务完成" });
    assert.equal(tApprovalDone.receipt.text, "OK:home-mac:ops:fresh");
    const approvalCalls = readJsonl(logFile).filter((r) => r.task_id === tApprovalId && r.event === "executed");
    assert.equal(approvalCalls.length, 1, "审批放行后应精确执行 1 次");
    assert.equal(approvalCalls[0].device, "home-mac");

    // 4) 在途取消基线：子进程启动后机主取消 -> 心跳迅速中止，终态稳定保持 canceled
    const dCancel = await owner.dispatchTask({
      to: "office-mac--codex",
      title: "长耗时在途取消任务",
      input_text: "please run [SLEEP_LONG]",
      workspace: "repo-office",
    });
    const tCancelId = dCancel.tasks[0].id;
    await waitUntil(() => countByTask(readJsonl(logFile), tCancelId, "started") === 1, {
      label: "待取消长任务已真实拉起子进程",
    });
    const cancelStartedAt = Date.now();
    await owner.cancelTask(tCancelId, "A0 cancel mid-flight");

    await waitUntil(() => daemonOffice._activeTasks.size === 0, {
      timeoutMs: 6000,
      label: "办公室设备清理已取消的在途子进程",
    });
    const cancelElapsedMs = Date.now() - cancelStartedAt;
    assert.ok(cancelElapsedMs < 5000, `取消长任务应迅速收口，实测 ${cancelElapsedMs}ms`);
    const tCancelFinal = (await owner.getTask(tCancelId)).task;
    assert.equal(tCancelFinal.state, "canceled", "取消后终态必须保持 canceled，不得被回执覆盖");
    assert.equal(countByTask(readJsonl(logFile), tCancelId, "started"), 1);
    assert.equal(countByTask(readJsonl(logFile), tCancelId, "finished"), 0);

    // 5) 多轮续接基线：同机同 context_id 复用 session，跨机同名 Worker 同 context_id 不串会话
    const dCont1 = await owner.dispatchTask({
      to: "home-mac--codex",
      title: "续接第 1 轮",
      input_text: "turn 1 on home",
      workspace: "repo-home",
    });
    const ctxCont = dCont1.context_id;
    const tCont1Id = dCont1.tasks[0].id;
    await waitUntil(async () => (await owner.getTask(tCont1Id)).task.state === "completed", {
      label: "续接第 1 轮完成",
    });

    const dCont2 = await owner.dispatchTask({
      to: "home-mac--codex",
      title: "续接第 2 轮",
      input_text: "turn 2 on home",
      context_id: ctxCont,
      workspace: "repo-home",
    });
    const tCont2Id = dCont2.tasks[0].id;
    const tCont2 = await waitUntil(async () => {
      const t = (await owner.getTask(tCont2Id)).task;
      return t.state === "completed" ? t : null;
    }, { label: "续接第 2 轮完成" });

    // 另一台电脑的同名 codex 在同一 context_id 执行，不得误用 home-mac 的 session_id
    const dContOffice = await owner.dispatchTask({
      to: "office-mac--codex",
      title: "同上下文跨机同名 Worker",
      input_text: "turn 1 on office same ctx",
      context_id: ctxCont,
      workspace: "repo-office",
    });
    const tContOfficeId = dContOffice.tasks[0].id;
    const tContOffice = await waitUntil(async () => {
      const t = (await owner.getTask(tContOfficeId)).task;
      return t.state === "completed" ? t : null;
    }, { label: "同上下文跨机任务完成" });

    const preRestartLogs = readJsonl(logFile);
    const cont1Rec = preRestartLogs.find((r) => r.task_id === tCont1Id && r.event === "executed");
    const cont2Rec = preRestartLogs.find((r) => r.task_id === tCont2Id && r.event === "executed");
    const contOfficeRec = preRestartLogs.find((r) => r.task_id === tContOfficeId && r.event === "executed");
    assert.equal(cont1Rec.resume, "");
    assert.equal(cont2Rec.resume, "home-mac_codex_sess_1", "同机第 2 轮必须携带上一轮 session_id");
    assert.equal(tCont2.receipt.text, "OK:home-mac:codex:resume:home-mac_codex_sess_1");
    assert.equal(contOfficeRec.resume, "", "跨机同名 Worker 在同一 context_id 不得串用另一台设备的 session");
    assert.equal(tContOffice.receipt.text, "OK:office-mac:codex:fresh");

    // 6) 重启基线：停止双机与 Hub 后原地重启，验证零重复执行、状态完整与跨重启续接
    const preRestartTasks = (await owner.listTasks({ limit: 100 })).tasks;
    const preRestartExecutedCount = preRestartLogs.filter((r) => r.event === "executed").length;
    const preRestartStartedCount = preRestartLogs.filter((r) => r.event === "started").length;
    assert.equal(preRestartTasks.length, 9, "重启前应恰好记录 9 条任务");
    assert.equal(preRestartExecutedCount, 8, "重启前 8 条非取消任务应各执行 1 次");
    assert.equal(preRestartStartedCount, 1, "重启前 1 条取消任务应恰好启动 1 次");

    await stopBothDaemons();
    await rt.stop();
    rt = null;

    // 使用同一 hubDir 重启 Hub，原 device token 与 configDir 直接重连
    rt = await startHubRuntime({
      configDir: hubDir,
      listen: "127.0.0.1:0",
      env: hubEnv,
      withDeviceDaemon: false,
    });
    const ownerAfter = new GatewayClient(rt.url, { token: ownerToken });
    await startBothDaemons(rt.url, regHome.token, regOffice.token);

    await waitUntil(async () => {
      const res = await ownerAfter.listAgents({ online: true });
      const ids = new Set((res.agents || []).map((a) => a.id));
      return ["home-mac--codex", "home-mac--ops", "office-mac--codex", "office-mac--ops"].every((id) => ids.has(id));
    }, { label: "重启后双机同名 Worker 重新上线" });

    // 给长轮询留一个周期确认历史任务不会被重复认领或执行
    await new Promise((r) => setTimeout(r, 250));
    const afterRestartIdleLogs = readJsonl(logFile);
    assert.equal(
      afterRestartIdleLogs.filter((r) => r.event === "executed").length,
      preRestartExecutedCount,
      "Hub 与设备重启后不得重跑已完成的历史任务"
    );
    assert.equal((await ownerAfter.get("/api/v1/devices")).devices.length, 2);
    assert.equal((await ownerAfter.getTask(tCancelId)).task.state, "canceled");
    assert.equal((await ownerAfter.getTask(wfStep1TaskId)).task.state, "completed");
    assert.equal((await ownerAfter.getWorkflow(runId)).run.status, "completed");

    // 重启后再续接同一 context_id：验证磁盘 session 跨重启依然有效
    const dCont3 = await ownerAfter.dispatchTask({
      to: "home-mac--codex",
      title: "重启后续接第 3 轮",
      input_text: "turn 3 after restart",
      context_id: ctxCont,
      workspace: "repo-home",
    });
    const tCont3Id = dCont3.tasks[0].id;
    const tCont3 = await waitUntil(async () => {
      const t = (await ownerAfter.getTask(tCont3Id)).task;
      return t.state === "completed" ? t : null;
    }, { label: "重启后续接第 3 轮完成" });

    const finalLogs = readJsonl(logFile);
    const cont3Calls = finalLogs.filter((r) => r.task_id === tCont3Id && r.event === "executed");
    assert.equal(cont3Calls.length, 1);
    assert.equal(cont3Calls[0].resume, "home-mac_codex_sess_1");
    assert.equal(tCont3.receipt.text, "OK:home-mac:codex:resume:home-mac_codex_sess_1");

    const finalTasks = (await ownerAfter.listTasks({ limit: 100 })).tasks;
    const finalDevices = (await ownerAfter.get("/api/v1/devices")).devices;
    const perTaskCounts = {
      homeSingle: countByTask(finalLogs, tHomeOnlyId, "executed"),
      officeSingle: countByTask(finalLogs, tOfficeOnlyId, "executed"),
      wfStep0Home: countByTask(finalLogs, wfStep0TaskId, "executed"),
      wfStep1Office: countByTask(finalLogs, wfStep1TaskId, "executed"),
      approvalOps: countByTask(finalLogs, tApprovalId, "executed"),
      cancelStarted: countByTask(finalLogs, tCancelId, "started"),
      cancelFinished: countByTask(finalLogs, tCancelId, "finished"),
      contTurn1Home: countByTask(finalLogs, tCont1Id, "executed"),
      contTurn2Home: countByTask(finalLogs, tCont2Id, "executed"),
      contTurn1Office: countByTask(finalLogs, tContOfficeId, "executed"),
      contTurn3AfterRestart: countByTask(finalLogs, tCont3Id, "executed"),
    };
    assert.equal(finalDevices.length, 2);
    assert.equal(finalTasks.length, 10);
    assert.deepEqual(perTaskCounts, {
      homeSingle: 1,
      officeSingle: 1,
      wfStep0Home: 1,
      wfStep1Office: 1,
      approvalOps: 1,
      cancelStarted: 1,
      cancelFinished: 0,
      contTurn1Home: 1,
      contTurn2Home: 1,
      contTurn1Office: 1,
      contTurn3AfterRestart: 1,
    });

    t.diagnostic(
      `[A0-1 baseline] devices=${finalDevices.length} tasks=${finalTasks.length} per_round_calls=${JSON.stringify(perTaskCounts)}`
    );
  } finally {
    await stopBothDaemons();
    if (rt) await rt.stop();
    rmTmp(rootDir);
  }
});

test("A0-2: 旧版自部署配置兼容基线 — 加载、同步、执行与重启前后原配置文件字节内容零变化", async (t) => {
  const rootDir = mkTmp("ah-a0-legacy-cfg-");
  const hubDir = path.join(rootDir, "hub");
  const devDir = path.join(rootDir, "legacy-dev");
  const fakeHome = path.join(rootDir, "fake-home");
  const wsRoot = path.join(rootDir, "legacy-ws");
  const wsProject = path.join(wsRoot, "app-legacy");
  const binDir = path.join(rootDir, "bin");
  const logFile = path.join(rootDir, "legacy-invocations.jsonl");

  for (const d of [hubDir, devDir, fakeHome, wsProject, binDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const stubBin = createRecordingStubWorker(binDir, logFile);
  const ownerToken = "a0_legacy_owner_token";
  let rt = null;
  let daemon = null;

  try {
    rt = await startHubRuntime({
      configDir: hubDir,
      listen: "127.0.0.1:0",
      env: { AH_API_TOKEN: ownerToken, PATH: process.env.PATH || "" },
      withDeviceDaemon: false,
    });
    const owner = new GatewayClient(rt.url, { token: ownerToken });
    const reg = await pairTestDevice(owner, { id: "legacy-box", name: "Legacy Box", max_concurrent: 3 });

    // 手工构造典型旧版自部署配置文件（刻意保留注释、空行、旧别名与自定义排版，不用 save* 改写）
    const configPath = path.join(devDir, "config.json");
    const workersPath = path.join(devDir, "workers.json");
    const envPath = path.join(devDir, "app.env");

    const legacyConfigRaw =
      '{\n  "deviceId": "legacy-box",\n  "deviceName": "Legacy Box",\n  "hubUrl": ' +
      JSON.stringify(rt.url) +
      ',\n  "maxConcurrent": 3\n}\n';
    const legacyWorkersRaw =
      JSON.stringify(
        [
          {
            key: "codex",
            name: "Legacy Codex",
            summary: "旧版单机 CLI 配置",
            command: `${shellQuote(stubBin)} --device legacy-box --worker codex --prompt-file {prompt_file}`,
            resume_command: `${shellQuote(stubBin)} --device legacy-box --worker codex --resume {session} --prompt-file {prompt_file}`,
            workspace_root: wsRoot,
            approval_policy: "risk",
          },
        ],
        null,
        4
      ) + "\n";
    const legacyEnvRaw = [
      "# 旧版自部署手工维护的环境变量注释",
      "",
      "AH_REMOTE_WORKSPACE_EDIT=1",
      "# 保留旧顺序与空行",
      "AH_LOCALE=zh-CN",
      "",
    ].join("\n");

    fs.writeFileSync(configPath, legacyConfigRaw, { encoding: "utf8", mode: 0o600 });
    fs.writeFileSync(workersPath, legacyWorkersRaw, { encoding: "utf8", mode: 0o600 });
    fs.writeFileSync(envPath, legacyEnvRaw, { encoding: "utf8", mode: 0o600 });

    const beforeHashes = {
      config: sha256(fs.readFileSync(configPath)),
      workers: sha256(fs.readFileSync(workersPath)),
      env: sha256(fs.readFileSync(envPath)),
    };

    // 1) 验证读取边界兼容旧配置与历史环境变量别名
    const parsedCfg = loadConfigJson(devDir);
    const parsedWorkers = loadWorkersJson(devDir);
    const parsedEnv = readEnvFile(envPath);
    const mergedEnv = mergeAppEnv(devDir, {});
    const nodeEnvState = readNodeAppEnvState(devDir, { processEnv: {} });
    const remoteSettingsDetail = resolveRemoteDeviceSettingsWithSource(mergedEnv, false);

    assert.equal(parsedCfg.deviceId, "legacy-box");
    assert.equal(parsedCfg.maxConcurrent, 3);
    assert.equal(parsedWorkers.length, 1);
    assert.equal(parsedWorkers[0].approval_policy, "risk");
    assert.equal(parsedEnv.AH_REMOTE_WORKSPACE_EDIT, "1");
    assert.equal(nodeEnvState.diskEnv.AH_REMOTE_WORKSPACE_EDIT, "1");
    assert.equal(resolveRemoteDeviceSettings(mergedEnv, false), true, "旧键 AH_REMOTE_WORKSPACE_EDIT=1 必须保持兼容生效");
    assert.equal(remoteSettingsDetail.enabled, true);
    assert.equal(remoteSettingsDetail.source, "AH_REMOTE_WORKSPACE_EDIT");

    // 2) 不显式传 maxConcurrent，验证 DeviceDaemon 按旧 config.json 生效并完成普通任务 + risk 高危审批
    daemon = createIsolatedDaemon({
      configDir: devDir,
      homeDir: fakeHome,
      deviceId: "legacy-box",
      hubUrl: rt.url,
      token: reg.token,
    });
    assert.equal(daemon.maxConcurrent, 3, "未显式传 maxConcurrent 时应沿用旧 config.json 中的 3");

    void daemon.start();
    await waitUntil(async () => {
      const res = await owner.listAgents({ online: true });
      const w = (res.agents || []).find((a) => a.id === "legacy-box--codex");
      return w && Array.isArray(w.workspaces) && w.workspaces.includes("app-legacy") ? w : null;
    }, { label: "旧配置设备上线并同步旧 workspace_root" });

    // 普通任务直接执行 1 次
    const dSafe = await owner.dispatchTask({
      to: "legacy-box--codex",
      title: "旧配置普通任务",
      input_text: "inspect legacy project",
      workspace: "app-legacy",
    });
    const tSafeId = dSafe.tasks[0].id;
    const tSafe = await waitUntil(async () => {
      const task = (await owner.getTask(tSafeId)).task;
      return task.state === "completed" ? task : null;
    }, { label: "旧配置普通任务完成" });
    assert.equal(tSafe.receipt.text, "OK:legacy-box:codex:fresh");

    // 命中旧版 approval_policy=risk 的高危任务先进入 auth-required（0 次执行），批准后精确执行 1 次
    const dRisk = await owner.dispatchTask({
      to: "legacy-box--codex",
      title: "旧配置高危拦截",
      input_text: "please run rm -rf /tmp/legacy-demo",
      workspace: "app-legacy",
    });
    const tRiskId = dRisk.tasks[0].id;
    await waitUntil(async () => (await owner.getTask(tRiskId)).task.state === "auth-required", {
      label: "旧配置 risk 任务进入 auth-required",
    });
    assert.equal(countByTask(readJsonl(logFile), tRiskId, "executed"), 0, "旧配置高危任务批准前不得执行");

    await owner.decideApproval(tRiskId, { decision: "approve", note: "A0 legacy risk approve" });
    await waitUntil(async () => (await owner.getTask(tRiskId)).task.state === "completed", {
      label: "旧配置高危任务批准后完成",
    });

    // 停机后再次拉起并同步，确认重启流程也不改写旧配置文件
    await daemon.stop({ graceMs: 1500 });
    daemon = createIsolatedDaemon({
      configDir: devDir,
      homeDir: fakeHome,
      deviceId: "legacy-box",
      hubUrl: rt.url,
      token: reg.token,
    });
    await daemon.syncNow();
    await daemon.stop({ graceMs: 1500 });
    daemon = null;

    const afterRaw = {
      config: fs.readFileSync(configPath, "utf8"),
      workers: fs.readFileSync(workersPath, "utf8"),
      env: fs.readFileSync(envPath, "utf8"),
    };
    const afterHashes = {
      config: sha256(Buffer.from(afterRaw.config, "utf8")),
      workers: sha256(Buffer.from(afterRaw.workers, "utf8")),
      env: sha256(Buffer.from(afterRaw.env, "utf8")),
    };

    assert.equal(afterRaw.config, legacyConfigRaw, "旧 config.json 字节内容升级/运行前后必须完全相同");
    assert.equal(afterRaw.workers, legacyWorkersRaw, "旧 workers.json 字节内容升级/运行前后必须完全相同");
    assert.equal(afterRaw.env, legacyEnvRaw, "旧 app.env 字节内容升级/运行前后必须完全相同");
    assert.deepEqual(afterHashes, beforeHashes);

    const logs = readJsonl(logFile);
    assert.equal(countByTask(logs, tSafeId, "executed"), 1);
    assert.equal(countByTask(logs, tRiskId, "executed"), 1);

    t.diagnostic(
      `[A0-2 legacy-compat] devices=1 tasks=2 calls={safe:1,risk:1} hashes_unchanged=true config_sha=${afterHashes.config.slice(0, 12)}`
    );
  } finally {
    if (daemon) await daemon.stop({ graceMs: 1500 });
    if (rt) await rt.stop();
    rmTmp(rootDir);
  }
});
