import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { GatewayClient } from "../src/client/gateway-client.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AH_BIN = path.join(REPO_ROOT, "bin", "ah.mjs");

function runAh(args, { env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [AH_BIN, ...args], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        AH_LOCALE: "zh-CN",
        NO_PROXY: "127.0.0.1,localhost",
        ...env,
      },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`ah timed out: ${args.join(" ")}`));
    }, 15_000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

async function startMockWorkflowServer(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks);
    const urlObj = new URL(req.url || "/", "http://127.0.0.1");
    let json = null;
    if ((req.headers["content-type"] || "").includes("application/json") && rawBody.length > 0) {
      try {
        json = JSON.parse(rawBody.toString("utf8"));
      } catch {
        json = null;
      }
    }
    const entry = {
      method: req.method,
      pathname: urlObj.pathname,
      search: urlObj.search,
      headers: req.headers,
      rawBody,
      json,
    };
    requests.push(entry);
    const result = await handler(entry);
    const status = result?.status ?? 200;
    const body = result?.body ?? { ok: true };
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}`;
  return {
    url,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("issue #243 CLI 帮助文案与已下线子命令迁移提示（零网络请求）", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-i243-help-"));
  const mock = await startMockWorkflowServer(() => ({ status: 500, body: { ok: false, error: "should_not_hit" } }));
  try {
    const helpZh = await runAh(["--help", "--all", "--lang", "zh"]);
    assert.equal(helpZh.status, 0);
    assert.match(helpZh.stdout, /ah workflow <start \| list \| show \| confirm \| revise \| retry \| skip \| cancel>/);
    assert.doesNotMatch(helpZh.stdout, /\bplaybooks\b|\btemplates\b|\bsend-back\b/);

    const helpEn = await runAh(["--help", "--all", "--lang", "en"]);
    assert.equal(helpEn.status, 0);
    assert.match(helpEn.stdout, /ah workflow <start \| list \| show \| confirm \| revise \| retry \| skip \| cancel>/);
    assert.doesNotMatch(helpEn.stdout, /\bplaybooks\b|\btemplates\b|\bsend-back\b/);

    const retiredCases = [
      { args: ["workflow", "playbooks", "--hub", mock.url, "--token", "tok", "--config", tmpDir], expect: /--steps/ },
      { args: ["workflow", "templates", "--hub", mock.url, "--token", "tok", "--config", tmpDir], expect: /--steps/ },
      { args: ["flow", "playbooks", "--hub", mock.url, "--token", "tok", "--config", tmpDir], expect: /--steps/ },
      { args: ["workflow", "playbooks", "--lang", "en", "--hub", mock.url, "--token", "tok", "--config", tmpDir], expect: /retired[\s\S]*--steps/i },
      { args: ["workflow", "send-back", "wfr_1", "--step", "0", "--feedback", "fix", "--hub", mock.url, "--token", "tok", "--config", tmpDir], expect: /ah workflow revise.*--review-ref/ },
      { args: ["workflow", "send-back", "wfr_1", "--lang", "en", "--hub", mock.url, "--token", "tok", "--config", tmpDir], expect: /retired[\s\S]*ah workflow revise/i },
    ];
    for (const c of retiredCases) {
      const r = await runAh(c.args);
      assert.notEqual(r.status, 0, `${c.args.join(" ")} 应非零退出`);
      assert.match(r.stderr, c.expect, `${c.args.join(" ")} stderr=${r.stderr}`);
    }
    assert.equal(mock.requests.length, 0, "所有已下线子命令不得发起任何 HTTP 请求");
  } finally {
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("issue #243 CLI workflow/flow start：先校验后上传，拒绝旧参数/位置参数/非法 steps，接受内联与 @文件", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-i243-start-"));
  const attachFile = path.join(tmpDir, "spec.md");
  fs.writeFileSync(attachFile, "# Spec\ncontent");
  const stepsFile = path.join(tmpDir, "steps.json");
  const sevenBranchSteps = [
    { key: "s1", name: "分支阶段", branches: [{ key: "b1", agent: "a1" }, { key: "b2", agent: "a2" }] },
    { key: "s2", name: "步2", agents: ["writer"], depends_on: ["s1"] },
    { key: "s3", name: "步3", agents: ["writer"] },
    { key: "s4", name: "步4", agents: ["writer"] },
    { key: "s5", name: "步5", agents: ["writer"] },
    { key: "s6", name: "步6", agents: ["writer"] },
    { key: "s7", name: "收尾", agents: ["editor"], confirm_after: true },
  ];
  fs.writeFileSync(stepsFile, JSON.stringify(sevenBranchSteps));
  const emptyDir = path.join(tmpDir, "subdir");
  fs.mkdirSync(emptyDir);

  const mock = await startMockWorkflowServer((req) => {
    if (req.method === "POST" && req.pathname === "/api/v1/files") {
      return {
        status: 201,
        body: {
          ok: true,
          file: {
            id: "fil_test_1",
            uri: "hub://files/fil_test_1",
            name: "spec.md",
            mime: "text/markdown",
            size: req.rawBody.length,
            sha256: "abc123",
          },
        },
      };
    }
    if (req.method === "POST" && req.pathname === "/api/v1/workflows/runs") {
      return {
        status: 201,
        body: {
          ok: true,
          context_id: "ctx_1",
          workflow_run: { id: "wfr_1", status: "running", steps: req.json?.steps || [] },
          tasks: [],
        },
      };
    }
    return { status: 404, body: { ok: false, error: "not_found" } };
  });

  try {
    const validInline = '[{"key":"draft","name":"起草","agents":["writer"],"instruction":"只生成草稿","confirm_after":true}]';
    const base = ["--hub", mock.url, "--token", "tok", "--config", tmpDir];

    const rejectedCases = [
      ["workflow", "start", "--playbook", "research-synth", "--goal", "g", "--steps", validInline, "--attach", attachFile, ...base],
      ["workflow", "start", "--playbook", "", "--goal", "g", "--steps", validInline, "--attach", attachFile, ...base],
      ["workflow", "start", "--playbook", "--goal", "g", "--steps", validInline, "--attach", attachFile, ...base],
      ["workflow", "start", "--step-agents", "{}", "--goal", "g", "--steps", validInline, "--attach", attachFile, ...base],
      ["workflow", "start", "--skip", "ui", "--goal", "g", "--steps", validInline, "--attach", attachFile, ...base],
      ["workflow", "start", "--skip", "", "--goal", "g", "--steps", validInline, "--attach", attachFile, ...base],
      ["workflow", "start", "--skip=false", "--goal", "g", "--steps", validInline, "--attach", attachFile, ...base],
      ["workflow", "start", "--instruction-overrides", "{}", "--goal", "g", "--steps", validInline, "--attach", attachFile, ...base],
      ["workflow", "start", "--confirm-overrides", "{}", "--goal", "g", "--steps", validInline, "--attach", attachFile, ...base],
      ["workflow", "start", "--skip-confirm", "false", "--goal", "g", "--steps", validInline, "--attach", attachFile, ...base],
      ["workflow", "start", "research-synth", "--goal", "g", "--steps", validInline, "--attach", attachFile, ...base],
      ["flow", "start", "research-synth", "--goal", "g", "--attach", attachFile, ...base],
      ["workflow", "start", "--steps", validInline, "--attach", attachFile, ...base],
      ["workflow", "start", "--goal", "g", "--attach", attachFile, ...base],
      ["workflow", "start", "--goal", "g", "--steps", "[]", "--attach", attachFile, ...base],
      ["workflow", "start", "--goal", "g", "--steps", "{}", "--attach", attachFile, ...base],
      ["workflow", "start", "--goal", "g", "--steps", "[bad", "--attach", attachFile, ...base],
      ["workflow", "start", "--goal", "g", "--steps", '["not-obj"]', "--attach", attachFile, ...base],
      ["workflow", "start", "--goal", "g", "--steps", `@${path.join(tmpDir, "missing.json")}`, "--attach", attachFile, ...base],
      ["workflow", "start", "--goal", "g", "--steps", `@${emptyDir}`, "--attach", attachFile, ...base],
    ];
    for (const args of rejectedCases) {
      const r = await runAh(args);
      assert.notEqual(r.status, 0, `${args.slice(0, 5).join(" ")} 应失败`);
    }
    assert.equal(mock.requests.length, 0, "所有拒绝用例都必须在上传附件前失败（0 请求）");

    // 内联 JSON + 通用派单选项 + 附件上传
    const inlineRes = await runAh([
      "workflow",
      "start",
      "--title",
      "草稿与排版",
      "--goal",
      "整理这份材料",
      "--context",
      "ctx_keep",
      "--thinking",
      "medium",
      "--workspace",
      "repo-a",
      "--timeout",
      "180",
      "--max-retries",
      "2",
      "--attach",
      attachFile,
      "--steps",
      validInline,
      ...base,
    ]);
    assert.equal(inlineRes.status, 0, inlineRes.stderr);
    assert.equal(mock.requests.length, 2);
    assert.equal(mock.requests[0].pathname, "/api/v1/files");
    const runReq1 = mock.requests[1];
    assert.equal(runReq1.pathname, "/api/v1/workflows/runs");
    assert.equal(runReq1.json.title, "草稿与排版");
    assert.equal(runReq1.json.goal_text, "整理这份材料");
    assert.equal(runReq1.json.context_id, "ctx_keep");
    assert.equal(runReq1.json.thinking_level, "medium");
    assert.equal(runReq1.json.workspace, "repo-a");
    assert.equal(runReq1.json.timeout_sec, 180);
    assert.equal(runReq1.json.max_retries, 2);
    assert.equal(runReq1.json.steps.length, 1);
    assert.equal(runReq1.json.attachments[0].uri, "hub://files/fil_test_1");
    assert.equal("playbook_id" in runReq1.json, false);
    assert.equal("step_agents" in runReq1.json, false);
    assert.equal("skip_steps" in runReq1.json, false);

    // 别名 ah flow start + @文件 + 分支无顶层 agents + >6 步不套用定时上限
    const fileRes = await runAh([
      "flow",
      "start",
      "--goal",
      "七步异构分支",
      "--steps",
      `@${stepsFile}`,
      ...base,
    ]);
    assert.equal(fileRes.status, 0, fileRes.stderr);
    const runReq2 = mock.requests[2];
    assert.equal(runReq2.pathname, "/api/v1/workflows/runs");
    assert.equal(runReq2.json.steps.length, 7);
    assert.equal(runReq2.json.steps[0].agents, undefined);
    assert.equal(runReq2.json.steps[0].branches.length, 2);
  } finally {
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("issue #243 CLI show/confirm/revise 与 GatewayClient 严格契约", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-i243-review-"));
  let showPayload = null;
  let confirmStatus = 200;
  let reviseStatus = 200;
  let skipStatus = "running";
  const mock = await startMockWorkflowServer((req) => {
    if (req.method === "GET" && req.pathname === "/api/v1/workflows/runs/wfr_9") {
      return { status: 200, body: { ok: true, run: showPayload, tasks: [] } };
    }
    if (req.method === "POST" && req.pathname === "/api/v1/workflows/runs/wfr_9/confirm") {
      if (confirmStatus !== 200) return { status: confirmStatus, body: { ok: false, error: "review_ref_mismatch", message: "版本已变化" } };
      return { status: 200, body: { ok: true, workflow_run: { id: "wfr_9", status: "running", step_states: [{ status: "completed", round: 1 }] } } };
    }
    if (req.method === "POST" && req.pathname === "/api/v1/workflows/runs/wfr_9/revise") {
      if (reviseStatus !== 200) return { status: reviseStatus, body: { ok: false, error: "review_ref_mismatch", message: "版本已变化" } };
      return { status: 200, body: { ok: true, workflow_run: { id: "wfr_9", status: "running", step_states: [{ status: "running", round: 2 }] } } };
    }
    if (req.method === "POST" && req.pathname === "/api/v1/workflows/runs/wfr_9/skip") {
      return { status: 200, body: { ok: true, workflow_run: { id: "wfr_9", status: skipStatus } } };
    }
    if (req.method === "POST" && req.pathname === "/api/v1/workflows/runs/wfr_9/bad") {
      return { status: 400, body: { ok: false, error: "unexpected_field" } };
    }
    return { status: 400, body: { ok: false, error: "unexpected_field" } };
  });

  try {
    const base = ["--hub", mock.url, "--token", "tok", "--config", tmpDir];

    // 1) show 输出可复制命令（区分 can_revise=true 与 false），并标注零基序号与后端不可修改原因
    showPayload = {
      id: "wfr_9",
      status: "waiting_confirm",
      title: "双分支审校",
      context_id: "ctx_9",
      from_node: "owner",
      steps: [
        { key: "draft", name: "起草", agents: ["writer"], confirm_after: true },
        { key: "multi", name: "会审", agents: ["a", "b"], confirm_after: true },
        { key: "legacy", name: "脚本", agents: ["sc1"], confirm_after: true },
      ],
      step_states: [
        { status: "waiting_confirm", round: 1, review_ref: "ref_draft_v1", can_revise: true },
        {
          status: "waiting_confirm",
          round: 1,
          review_ref: "ref_multi_v1",
          can_revise: false,
          revise_block_code: "revise_not_supported_multi_agent",
          revise_block_reason: "多执行者步骤不支持一键修改，请确认或终止后单独派单",
        },
        { status: "waiting_confirm", round: 1, review_ref: "ref_legacy_v1", can_revise: false },
      ],
    };
    const showRes = await runAh(["workflow", "show", "wfr_9", ...base]);
    assert.equal(showRes.status, 0, showRes.stderr);
    assert.match(showRes.stdout, /零基/);
    assert.match(showRes.stdout, /1\. \[step=0\] 起草/);
    assert.match(showRes.stdout, /ah workflow confirm wfr_9 --step 0 --review-ref ref_draft_v1/);
    assert.match(showRes.stdout, /ah workflow revise wfr_9 --step 0 --review-ref ref_draft_v1 --feedback/);
    assert.match(showRes.stdout, /2\. \[step=1\] 会审/);
    assert.match(showRes.stdout, /ah workflow confirm wfr_9 --step 1 --review-ref ref_multi_v1/);
    assert.doesNotMatch(showRes.stdout, /ah workflow revise wfr_9 --step 1/);
    assert.match(showRes.stdout, /不可用（多执行者步骤不支持一键修改，请确认或终止后单独派单）/);
    assert.match(showRes.stdout, /不可用（当前步不支持一键修改，可确认继续或终止协作）/);

    const showEnRes = await runAh(["workflow", "show", "wfr_9", "--lang", "en", ...base]);
    assert.equal(showEnRes.status, 0, showEnRes.stderr);
    assert.match(showEnRes.stdout, /unavailable \(多执行者步骤不支持一键修改，请确认或终止后单独派单\)/);
    assert.match(showEnRes.stdout, /unavailable \(this step cannot be revised in place; confirm or cancel instead\)/);

    // --json 保持纯净 JSON
    const showJson = await runAh(["workflow", "show", "wfr_9", "--json", ...base]);
    assert.equal(showJson.status, 0, showJson.stderr);
    const parsedShow = JSON.parse(showJson.stdout);
    assert.equal(parsedShow.run.step_states[0].review_ref, "ref_draft_v1");
    assert.equal(parsedShow.run.step_states[0].can_revise, true);

    // 旧 Hub 无 review_ref 时提示升级 Hub，不输出无版本确认命令
    showPayload = {
      id: "wfr_9",
      status: "waiting_confirm",
      title: "旧版运行",
      context_id: "ctx_9",
      from_node: "owner",
      steps: [{ key: "draft", name: "起草", agents: ["writer"], confirm_after: true }],
      step_states: [{ status: "waiting_confirm", round: 1 }],
    };
    const showOldHub = await runAh(["workflow", "show", "wfr_9", ...base]);
    assert.equal(showOldHub.status, 0, showOldHub.stderr);
    assert.match(showOldHub.stdout, /升级 Hub/);
    assert.doesNotMatch(showOldHub.stdout, /confirm: ah workflow confirm/);

    // 2) confirm / revise 严格参数校验（零网络请求，绝不偷查最新 review_ref）
    mock.requests.length = 0;
    const badCheckpoints = [
      ["workflow", "confirm", "wfr_9", "--review-ref", "r1", ...base],
      ["workflow", "confirm", "wfr_9", "--step", "-1", "--review-ref", "r1", ...base],
      ["workflow", "confirm", "wfr_9", "--step=-1", "--review-ref", "r1", ...base],
      ["workflow", "confirm", "wfr_9", "--step", "1.5", "--review-ref", "r1", ...base],
      ["workflow", "confirm", "wfr_9", "--step", "0e0", "--review-ref", "r1", ...base],
      ["workflow", "confirm", "wfr_9", "--step", "0x0", "--review-ref", "r1", ...base],
      ["workflow", "confirm", "wfr_9", "--step", "+0", "--review-ref", "r1", ...base],
      ["workflow", "confirm", "wfr_9", "--step", "99999999999999999999999", "--review-ref", "r1", ...base],
      ["workflow", "confirm", "wfr_9", "--step", "abc", "--review-ref", "r1", ...base],
      ["workflow", "confirm", "wfr_9", "--step", "", "--review-ref", "r1", ...base],
      ["workflow", "confirm", "wfr_9", "--step", "0", ...base],
      ["workflow", "confirm", "wfr_9", "--step", "0", "--review-ref", "", ...base],
      ["workflow", "confirm", "wfr_9", "--step", "0", "--review-ref", ...base],
      ["workflow", "confirm", "wfr_9", "--step", "0", "--review-ref", "r1", "--force", ...base],
      ["workflow", "confirm", "wfr_9", "--step", "0", "--review-ref", "r1", "--agents", "x", ...base],
      ["workflow", "confirm", "wfr_9", "--step", "0", "--review-ref", "r1", "--target-step-index", "0", ...base],
      ["workflow", "revise", "wfr_9", "--step", "0", "--review-ref", "r1", ...base],
      ["workflow", "revise", "wfr_9", "--step", "0", "--review-ref", "r1", "--feedback", "   ", ...base],
      ["workflow", "revise", "wfr_9", "--step", "0", "--feedback", "改开头", ...base],
      ["workflow", "revise", "wfr_9", "--step", "0", "--review-ref", "r1", "--feedback", "改开头", "--force", ...base],
    ];
    for (const args of badCheckpoints) {
      const r = await runAh(args);
      assert.notEqual(r.status, 0, `${args.slice(0, 6).join(" ")} 应失败`);
    }
    assert.equal(mock.requests.length, 0, "非法 confirm/revise 不得发起任何 GET/POST 请求");

    // 3) confirm / revise 正向请求与 409 不重提交
    const confRes = await runAh([
      "workflow",
      "confirm",
      "wfr_9",
      "--step",
      "0",
      "--review-ref",
      "ref_draft_v1",
      "--note",
      "第二版没问题",
      ...base,
    ]);
    assert.equal(confRes.status, 0, confRes.stderr);
    assert.deepEqual(mock.requests[0].json, {
      step_index: 0,
      review_ref: "ref_draft_v1",
      note: "第二版没问题",
    });

    const revRes = await runAh([
      "workflow",
      "revise",
      "wfr_9",
      "--step",
      "0",
      "--review-ref",
      "ref_draft_v1",
      "--feedback",
      "缩短开头，保留案例",
      ...base,
    ]);
    assert.equal(revRes.status, 0, revRes.stderr);
    assert.deepEqual(mock.requests[1].json, {
      step_index: 0,
      review_ref: "ref_draft_v1",
      feedback: "缩短开头，保留案例",
    });

    confirmStatus = 409;
    mock.requests.length = 0;
    const conflictRes = await runAh([
      "workflow",
      "confirm",
      "wfr_9",
      "--step",
      "0",
      "--review-ref",
      "stale_ref",
      ...base,
    ]);
    assert.notEqual(conflictRes.status, 0);
    assert.equal(mock.requests.length, 1, "409 冲突不得自动重试或拉取新版");
    confirmStatus = 200;

    // 3b) skip 反馈区分 waiting_confirm 与推进/完成
    skipStatus = "waiting_confirm";
    const skipConfirmRes = await runAh(["workflow", "skip", "wfr_9", ...base]);
    assert.equal(skipConfirmRes.status, 0, skipConfirmRes.stderr);
    assert.match(skipConfirmRes.stdout, /待确认交付后继续/);
    skipStatus = "running";
    const skipAdvanceRes = await runAh(["workflow", "skip", "wfr_9", ...base]);
    assert.equal(skipAdvanceRes.status, 0, skipAdvanceRes.stderr);
    assert.match(skipAdvanceRes.stdout, /已跳过失败并继续/);
    skipStatus = "completed";
    const skipDoneRes = await runAh(["workflow", "skip", "wfr_9", ...base]);
    assert.equal(skipDoneRes.status, 0, skipDoneRes.stderr);
    assert.match(skipDoneRes.stdout, /协作已完成/);

    // 4) GatewayClient 方法契约
    const client = new GatewayClient(mock.url, { token: "tok" });
    assert.equal(client.listPlaybooks, undefined);
    assert.equal(client.sendBackWorkflow, undefined);
    assert.throws(() => client.confirmWorkflow("wfr_9", "old note"));
    assert.throws(() => client.reviseWorkflow("wfr_9", "old feedback"));

    mock.requests.length = 0;
    await client.confirmWorkflow("wfr_9", { step_index: 0, review_ref: "ref_a", note: "ok" });
    assert.equal(mock.requests[0].pathname, "/api/v1/workflows/runs/wfr_9/confirm");
    assert.deepEqual(mock.requests[0].json, { step_index: 0, review_ref: "ref_a", note: "ok" });

    await client.reviseWorkflow("wfr_9", { step_index: 0, review_ref: "ref_a", feedback: "fix intro" });
    assert.equal(mock.requests[1].pathname, "/api/v1/workflows/runs/wfr_9/revise");
    assert.deepEqual(mock.requests[1].json, { step_index: 0, review_ref: "ref_a", feedback: "fix intro" });

    await client.confirmWorkflow("wfr_9", { step_index: 0, review_ref: "ref_a" });
    assert.deepEqual(mock.requests[2].json, { step_index: 0, review_ref: "ref_a", note: "" });
  } finally {
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
