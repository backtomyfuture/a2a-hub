import { pairTestDevice } from "./pair-fixture.mjs";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { CoordinatorService } from "../src/core/coordinator-service.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { acquireGitWorktree, releaseGitWorktree, validateGitBaseRef, validateWorkspaceIsolation } from "../src/core/workspace.mjs";

const execFileAsync = promisify(execFile);

function initTempGitRepo(prefix = "ah-wt-repo-") {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@a2a-hub.local"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "A2A Hub Test"], { cwd: repoDir, stdio: "pipe" });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# test repo\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: repoDir, stdio: "pipe" });
  const headCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
  return { repoDir, headCommit };
}

test("Issue #153: CLI ah task create --idempotency-key 与 REST normal/summarize_by 幂等去重", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-wave1-idem-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "idem_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "idem_owner_tok" });
    await owner.post("/api/v1/agents", { id: "worker-a", name: "Worker A", platform: "generic-http", summary: "执行" });
    await owner.post("/api/v1/agents", { id: "worker-c", name: "Worker C", platform: "generic-http", summary: "执行2" });
    await owner.post("/api/v1/agents", { id: "worker-b", name: "Worker B", platform: "generic-http", summary: "汇总" });

    const ahBin = path.resolve("bin", "ah.mjs");
    const runAh = (args) =>
      execFileAsync(process.execPath, [ahBin, ...args, "--hub", rt.url, "--token", "idem_owner_tok"], {
        encoding: "utf8",
      });

    // 1) 同一个 --idempotency-key 重复执行 ah task create -> 只建一条任务且二次命中 idempotent: true
    const first = JSON.parse(
      (await runAh(["task", "create", "--to", "worker-a", "--text", "hello", "--idempotency-key", "cli-key-1"])).stdout
    );
    const second = JSON.parse(
      (await runAh(["task", "create", "--to", "worker-a", "--text", "hello", "--idempotency-key", "cli-key-1"])).stdout
    );
    assert.equal(first.tasks.length, 1);
    assert.equal(second.idempotent, true);
    assert.equal(second.tasks[0].id, first.tasks[0].id);

    // 2) 不同 key -> 新建第二条任务
    const third = JSON.parse(
      (await runAh(["task", "create", "--to", "worker-a", "--text", "hello", "--idempotency-key", "cli-key-2"])).stdout
    );
    assert.notEqual(third.tasks[0].id, first.tasks[0].id);

    // 3) 不传 --idempotency-key -> 每次新建独立任务
    const noKey1 = JSON.parse((await runAh(["task", "create", "--to", "worker-a", "--text", "no-key"])).stdout);
    const noKey2 = JSON.parse((await runAh(["task", "create", "--to", "worker-a", "--text", "no-key"])).stdout);
    assert.notEqual(noKey1.tasks[0].id, noKey2.tasks[0].id);

    // 4) 仅传 --idempotency-key 缺值 -> 明确报错退出
    await assert.rejects(
      () => runAh(["task", "create", "--to", "worker-a", "--text", "bad", "--idempotency-key"]),
      (err) => err.code !== 0 && String(err.stderr || "").includes("--idempotency-key 需要指定幂等键")
    );

    // 5) REST summarize_by 路径带 Idempotency-Key 同样去重，不重复建子任务与汇总任务
    const sumReq = async () => {
      const res = await fetch(`${rt.url}/api/v1/tasks`, {
        method: "POST",
        headers: {
          Authorization: "Bearer idem_owner_tok",
          "Content-Type": "application/json",
          "Idempotency-Key": "sum-idem-key-1",
        },
        body: JSON.stringify({
          to: ["worker-a", "worker-c"],
          title: "汇总测试",
          input_text: "gather info",
          summarize_by: "worker-b",
        }),
      });
      return { status: res.status, body: await res.json() };
    };
    const sum1 = await sumReq();
    const sum2 = await sumReq();
    assert.equal(sum1.status, 201);
    assert.equal(sum2.status, 201);
    assert.equal(sum2.body.idempotent, true);
    assert.deepEqual(
      sum2.body.tasks.map((t) => t.id),
      sum1.body.tasks.map((t) => t.id)
    );
    assert.equal(sum2.body.context_id, sum1.body.context_id);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Issue #152: isolation/base_ref 校验、REST/MCP 派单持久化与 DeviceDaemon 并发 worktree 隔离", async () => {
  // 1) 参数校验单元测试
  assert.equal(validateWorkspaceIsolation(""), "shared");
  assert.equal(validateWorkspaceIsolation("shared"), "shared");
  assert.equal(validateWorkspaceIsolation("worktree"), "worktree");
  assert.throws(() => validateWorkspaceIsolation("docker"), /仅允许 shared 或 worktree/);

  assert.equal(validateGitBaseRef(""), "");
  assert.equal(validateGitBaseRef("HEAD"), "HEAD");
  assert.equal(validateGitBaseRef("feature/foo-1.0"), "feature/foo-1.0");
  assert.throws(() => validateGitBaseRef("--upload-pack=evil"), /非法的 git base_ref/);
  assert.throws(() => validateGitBaseRef("main..dev"), /非法的 git base_ref/);
  assert.throws(() => validateGitBaseRef("bad ref"), /非法的 git base_ref/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-wave1-wt-hub-"));
  const { repoDir, headCommit } = initTempGitRepo();
  const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-wave1-nongit-"));
  let dirtyWorktreeToCleanup = "";

  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "wt_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "wt_owner_tok" });
    const devCreated = await pairTestDevice(owner, { id: "dev1", name: "Dev1", max_concurrent: 4 });
    const devClient = new GatewayClient(rt.url, { token: devCreated.token });
    await devClient.syncDevice("dev1", [
      { key: "coder", name: "Coder", summary: "写代码", cwd: repoDir },
      { key: "nongit", name: "NonGit", summary: "非仓库", cwd: nonGitDir },
    ]);

    // 2) REST 校验非法 isolation/base_ref 返回 400
    await assert.rejects(
      () => owner.dispatchTask({ to: "dev1--coder", input_text: "hi", isolation: "invalid" }),
      (err) => err.status === 400
    );
    await assert.rejects(
      () => owner.dispatchTask({ to: "dev1--coder", input_text: "hi", isolation: "worktree", base_ref: "-bad" }),
      (err) => err.status === 400
    );

    // 3) REST 合法派单：worktree 写入 params_json，shared 不冗余写入
    const dWt1 = await owner.dispatchTask({
      to: "dev1--coder",
      title: "并行隔离任务1（干净退出）",
      input_text: "task 1",
      isolation: "worktree",
      base_ref: "HEAD",
    });
    const dWt2 = await owner.dispatchTask({
      to: "dev1--coder",
      title: "并行隔离任务2（留脏文件）",
      input_text: "task 2",
      isolation: "worktree",
    });
    const dShared = await owner.dispatchTask({
      to: "dev1--coder",
      title: "共享工作区任务",
      input_text: "task shared",
      isolation: "shared",
    });
    const dNonGit = await owner.dispatchTask({
      to: "dev1--nongit",
      title: "非 Git 目录隔离失败",
      input_text: "task nongit",
      isolation: "worktree",
    });

    assert.equal(dWt1.tasks[0].params.isolation, "worktree");
    assert.equal(dWt1.tasks[0].params.base_ref, "HEAD");
    assert.equal("isolation" in dShared.tasks[0].params, false);

    // 4) DeviceDaemon 并发执行两个 worktree 任务，验证真正并发、独立路径与自动清理/保留策略
    const daemonDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-wave1-daemon-"));
    fs.writeFileSync(
      path.join(daemonDir, "workers.json"),
      JSON.stringify([
        { key: "coder", name: "Coder", command: "mock {prompt}", resume_command: "mock --resume {session_id}", cwd: repoDir, enabled: true },
        { key: "nongit", name: "NonGit", command: "mock {prompt}", cwd: nonGitDir, enabled: true },
      ]),
      "utf8"
    );

    let inFlight = 0;
    let maxInFlight = 0;
    let releaseBarrier;
    const bothEntered = new Promise((resolve) => {
      let entered = 0;
      releaseBarrier = () => {
        entered += 1;
        if (entered >= 2) resolve();
      };
    });
    const observedCwds = new Map();

    const daemon = new DeviceDaemon({
      configDir: daemonDir,
      deviceId: "dev1",
      hubUrl: rt.url,
      token: devCreated.token,
      client: devClient,
      maxConcurrent: 4,
      runner: async (_cmd, _stdin, _timeout, execCwd, env) => {
        const tid = env.AH_TASK_ID;
        observedCwds.set(tid, { execCwd, wtEnv: env.AH_WORKTREE_PATH || "" });
        if (tid === dWt1.tasks[0].id || tid === dWt2.tasks[0].id) {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          releaseBarrier();
          await Promise.race([bothEntered, new Promise((r) => setTimeout(r, 3000))]);
          if (tid === dWt2.tasks[0].id) {
            // 模拟任务 2 产生了代码修改（脏 worktree 应被保留）
            fs.writeFileSync(path.join(execCwd, "feature-from-task2.txt"), "hello from task 2\n", "utf8");
          }
          inFlight -= 1;
        }
        return {
          code: 0,
          stdout: JSON.stringify({ result: `done:${tid}`, session_id: `sess-${tid}` }),
          stderr: "",
          signal: null,
          timedOut: false,
        };
      },
    });
    daemon._loadWorkersIfChanged();

    const claimed1 = (await devClient.claimTask(dWt1.tasks[0].id)).task;
    const claimed2 = (await devClient.claimTask(dWt2.tasks[0].id)).task;
    await Promise.all([daemon.executeTask(claimed1), daemon.executeTask(claimed2)]);

    assert.equal(maxInFlight, 2, "同仓库两个 worktree 任务应真正并发执行，不被共享锁串行化");

    const info1 = observedCwds.get(dWt1.tasks[0].id);
    const info2 = observedCwds.get(dWt2.tasks[0].id);
    assert.notEqual(info1.execCwd, info2.execCwd, "两个 worktree 任务应分配不同目录");
    assert.notEqual(info1.execCwd, repoDir);
    assert.equal(info1.wtEnv, info1.execCwd);
    assert.equal(info2.wtEnv, info2.execCwd);

    const t1After = (await owner.getTask(dWt1.tasks[0].id)).task;
    const t2After = (await owner.getTask(dWt2.tasks[0].id)).task;
    assert.equal(t1After.state, "completed");
    assert.equal(t1After.receipt.data.isolation, "worktree");
    assert.equal(t1After.receipt.data.workspace_path, info1.execCwd);
    assert.equal(t1After.receipt.data.worktree_base_commit, headCommit);
    assert.equal(t1After.receipt.data.worktree_removed, true, "无改动的 worktree 应自动清理");
    assert.equal(fs.existsSync(info1.execCwd), false);

    assert.equal(t2After.state, "completed");
    assert.equal(t2After.receipt.data.worktree_removed, false, "有未提交改动的 worktree 应保留");
    assert.ok(t2After.receipt.data.worktree_summary);
    assert.equal(fs.existsSync(path.join(info2.execCwd, "feature-from-task2.txt")), true);
    dirtyWorktreeToCleanup = info2.execCwd;

    // worktree 任务不得污染 sessionStore
    assert.equal(daemon.sessionStore.get(dWt1.context_id, "coder"), null);

    // 5) 非 Git 目录指定 worktree 必须显式失败，绝不静默降级到 shared
    const claimedNonGit = (await devClient.claimTask(dNonGit.tasks[0].id)).task;
    await daemon.executeTask(claimedNonGit);
    const nonGitAfter = (await owner.getTask(dNonGit.tasks[0].id)).task;
    assert.equal(nonGitAfter.state, "failed");
    assert.ok(String(nonGitAfter.error_message || "").includes("不是有效的 git 仓库"));
    const failMsg = [...(nonGitAfter.messages || [])].reverse().find((m) => m.data?.error_code);
    assert.equal(failMsg?.data?.error_code, "not_git_repo");
    assert.equal(observedCwds.has(dNonGit.tasks[0].id), false, "非 Git 目录失败时绝不能继续执行 worker");

    // 6) shared 模式保持原样，在原 repoDir 执行
    const claimedShared = (await devClient.claimTask(dShared.tasks[0].id)).task;
    await daemon.executeTask(claimedShared);
    const sharedAfter = (await owner.getTask(dShared.tasks[0].id)).task;
    assert.equal(sharedAfter.state, "completed");
    assert.equal(observedCwds.get(dShared.tasks[0].id).execCwd, repoDir);
    assert.equal(sharedAfter.receipt.data.isolation, undefined);

    fs.rmSync(daemonDir, { recursive: true, force: true });
  } finally {
    if (dirtyWorktreeToCleanup && fs.existsSync(dirtyWorktreeToCleanup)) {
      try {
        execFileSync("git", ["worktree", "remove", "--force", dirtyWorktreeToCleanup], { cwd: repoDir, stdio: "pipe" });
      } catch {
        fs.rmSync(dirtyWorktreeToCleanup, { recursive: true, force: true });
      }
    }
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(nonGitDir, { recursive: true, force: true });
  }
});

test("Coordinator 加固: 防轮询硬规则与根任务审批单调递增继承", async () => {
  const rule = "严禁在工作轮次内 sleep、轮询或等待子任务状态";
  const skillText = fs.readFileSync(path.resolve("skills/a2a-leader/SKILL.md"), "utf8");
  assert.ok(skillText.includes(rule), "a2a-leader SKILL.md 应包含防轮询硬规则");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-wave1-approval-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "appr_owner_tok" },
    withDeviceDaemon: false,
  });

  try {
    const owner = new GatewayClient(rt.url, { token: "appr_owner_tok" });
    const leaderRes = await owner.post("/api/v1/agents", {
      id: "leader-a",
      name: "Leader A",
      role: "leader",
      platform: "generic-http",
      summary: "负责人",
    });
    await owner.post("/api/v1/agents", {
      id: "leader-mcp",
      name: "Leader MCP",
      role: "leader",
      platform: "generic-http",
      metadata: { connect_mode: "mcp" },
      summary: "MCP 负责人",
    });
    await owner.post("/api/v1/agents", {
      id: "worker-a",
      name: "Worker A",
      role: "worker",
      platform: "generic-http",
      summary: "执行者",
    });

    // 1) 防轮询规则覆盖 Round 1、Round 2（MCP + CLI/REST）
    const coordSvc = new CoordinatorService(rt.store, rt.taskService);
    const g1 = coordSvc.buildRoundGuidance({
      taskId: "t_root",
      contextId: "ctx_1",
      coordinatorAgentId: "leader-a",
      round: 1,
      maxRounds: 5,
      totalSubtasks: 0,
      maxSubtasks: 10,
    });
    const g2Mcp = coordSvc.buildRoundGuidance({
      taskId: "t_r2",
      contextId: "ctx_1",
      coordinatorAgentId: "leader-mcp",
      round: 2,
      maxRounds: 5,
      totalSubtasks: 2,
      maxSubtasks: 10,
    });
    const g2Cli = coordSvc.buildRoundGuidance({
      taskId: "t_r2",
      contextId: "ctx_1",
      coordinatorAgentId: "leader-a",
      round: 2,
      maxRounds: 5,
      totalSubtasks: 2,
      maxSubtasks: 10,
    });
    assert.ok(g1.includes(rule), "Round 1 引导应包含防轮询硬规则");
    assert.ok(g2Mcp.includes(rule), "Round 2 MCP 引导应包含防轮询硬规则");
    assert.ok(g2Cli.includes(rule), "Round 2 CLI/REST 引导应包含防轮询硬规则");

    // 2) 根任务启用 require_approval 时，负责人派出的子任务强制继承 require_approval=true 并进入 auth-required
    const leaderClient = new GatewayClient(rt.url, { token: leaderRes.token });

    const rootDisp = await owner.dispatchTask({
      to: "leader-a",
      title: "需要审批的协调链",
      input_text: "拆解并派发",
      coordinator: { enabled: true, max_rounds: 3, max_subtasks: 5 },
      params: { require_approval: true },
    });
    const rootTask = rootDisp.tasks[0];
    assert.equal(rootTask.state, "auth-required");

    // 机主批准根任务，负责人认领
    await owner.post(`/api/v1/approvals/${rootTask.id}/decide`, { decision: "approve", note: "approved" });
    await leaderClient.claimTask(rootTask.id);

    // 负责人尝试不带 require_approval（甚至传 false）派发子任务，必须被强制拉齐为 true
    const subDisp = await leaderClient.dispatchTask({
      to: "worker-a",
      title: "子任务",
      input_text: "execute",
      context_id: rootDisp.context_id,
      parent_task_id: rootTask.id,
      params: { require_approval: false },
    });
    const subTask = subDisp.tasks[0];
    assert.equal(subTask.params.require_approval, true, "子任务审批要求不可低于根任务");
    assert.equal(subTask.state, "auth-required", "继承 require_approval 后子任务必须进入 auth-required");
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Review 回归: summarize_by 与普通派单幂等作用域隔离、载荷冲突 409、透传 isolation/receipt_schema 及无 baseCommit worktree 保护", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-w1-review-reg-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: "wave1_owner_tok" },
    withDeviceDaemon: false,
  });
  try {
    const owner = new GatewayClient(rt.url, { token: "wave1_owner_tok" });
    rt.store.createAgent({ id: "w-sum-a", kind: "cloud", name: "汇总A", role: "worker", platform: "custom", issueToken: true });
    rt.store.createAgent({ id: "w-sum-b", kind: "cloud", name: "汇总B", role: "worker", platform: "custom", issueToken: true });
    rt.store.createAgent({ id: "w-sum-lead", kind: "cloud", name: "汇总者", role: "leader", platform: "custom", issueToken: true });
    const now = Date.now();
    rt.store.touchAgentSeen("w-sum-a", now);
    rt.store.touchAgentSeen("w-sum-b", now);
    rt.store.touchAgentSeen("w-sum-lead", now);

    // 1. 普通派单与 summarize_by 使用同一个 idempotency_key 互不碰撞
    const normalRes = await owner.dispatchTask({
      to: "w-sum-a",
      title: "普通任务",
      input_text: "normal body",
      idempotency_key: "shared-idem-key-1",
    });
    const sumRes = await owner.dispatchTask({
      to: ["w-sum-a", "w-sum-b"],
      summarize_by: "w-sum-lead",
      title: "并行汇总任务",
      input_text: "summarize body",
      isolation: "worktree",
      receipt_schema: {
        type: "object",
        required: ["verdict"],
        properties: { verdict: { type: "string" }, command: { type: "string" }, thinking: { type: "string" } },
      },
      idempotency_key: "shared-idem-key-1",
    });
    assert.ok(sumRes.workflow_run?.id, "summarize_by 应创建独立工作流，不被普通派单幂等缓存误命中");
    assert.equal(sumRes.tasks.length, 2);
    assert.equal(sumRes.tasks[0].params.isolation, "worktree", "summarize_by 应透传 isolation 到 step0");
    assert.deepEqual(sumRes.tasks[0].params.receipt_schema.required, ["verdict"], "summarize_by 应透传 receipt_schema 到 step0");

    // 2. 同幂等键不同载荷必须返回 409 idempotency_key_conflict
    await assert.rejects(
      () => owner.dispatchTask({
        to: "w-sum-a",
        title: "不同标题",
        input_text: "changed body",
        idempotency_key: "shared-idem-key-1",
      }),
      (e) => e.status === 409 && e.code === "idempotency_key_conflict"
    );
    await assert.rejects(
      () => owner.dispatchTask({
        to: ["w-sum-a", "w-sum-b"],
        summarize_by: "w-sum-lead",
        title: "不同汇总标题",
        input_text: "changed summarize body",
        idempotency_key: "shared-idem-key-1",
      }),
      (e) => e.status === 409 && e.code === "idempotency_key_conflict"
    );

    // 3. worktree 缺少 baseCommit 且无 ah_base_commit 标记时必须默认保留防丢工；有新提交时即使未传 baseCommit 也应保留
    const repoDir = path.join(dir, "repo-guard");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "T"], { cwd: repoDir, stdio: "ignore" });
    fs.writeFileSync(path.join(repoDir, "a.txt"), "v1\n");
    execFileSync("git", ["add", "a.txt"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

    const wt = await acquireGitWorktree(repoDir, { taskId: "tsk_wt_commit_guard" });
    fs.writeFileSync(path.join(wt.worktreePath, "b.txt"), "new commit work\n");
    execFileSync("git", ["add", "b.txt"], { cwd: wt.worktreePath, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "worker commit"], { cwd: wt.worktreePath, stdio: "ignore" });
    // 不传 baseCommit 也应通过持久化的 ah_base_commit 识别出新提交并保留
    const relCommit = await releaseGitWorktree(repoDir, wt.worktreePath);
    assert.equal(relCommit.removed, false);
    assert.equal(relCommit.hasCommits, true);
    assert.equal(fs.existsSync(wt.worktreePath), true);

    // 删除标记文件且不传 baseCommit -> missing_base_commit 保护保留
    const wtGitDir = execFileSync("git", ["rev-parse", "--git-dir"], { cwd: wt.worktreePath, encoding: "utf8" }).trim();
    const absGitDir = path.isAbsolute(wtGitDir) ? wtGitDir : path.resolve(wt.worktreePath, wtGitDir);
    fs.rmSync(path.join(absGitDir, "ah_base_commit"), { force: true });
    const relNoBase = await releaseGitWorktree(repoDir, wt.worktreePath);
    assert.equal(relNoBase.removed, false);
    assert.equal(relNoBase.reason, "missing_base_commit");
    await releaseGitWorktree(repoDir, wt.worktreePath, { force: true });
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
