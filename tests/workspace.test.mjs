import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { DeviceDaemon, defaultEnsureT3Project } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { controlKeysIn, enrichWorkerSyncEntry } from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { presentMcpToolResult } from "../src/core/mcp/output-guard.mjs";
import { handleMcpRpcMessage } from "../src/core/mcp/rpc.mjs";
import { renderWorkerCommand, shellQuote } from "../src/core/receipt.mjs";
import { SessionStore } from "../src/core/session-store.mjs";
import {
  isPathInsideRoot,
  listWorkspacesForWorker,
  resolveDefaultDocumentsDir,
  resolveWorkerWorkspaceRoot,
  resolveWorkspaceDir,
  validateWorkspaceName,
} from "../src/core/workspace.mjs";
import { formatAgentsPublicList } from "../src/server/state-views.mjs";
import { CURRENT_SCHEMA_VERSION, HubStore, hashToken } from "../src/store/db.mjs";
import { renderDispatchModal, resetDispatchModalState } from "../src/web/components/dispatch-modal.js";
import { setState } from "../src/web/state.js";

const execFileAsync = promisify(execFile);

function makeTempDir(prefix = "ah-ws-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeFs({ dirs = new Set(), files = new Map(), readdirEntries = new Map(), realpaths = new Map() } = {}) {
  return {
    statSync(p) {
      const key = String(p);
      if (dirs.has(key)) return { isDirectory: () => true };
      if (files.has(key)) return { isDirectory: () => false };
      const err = new Error(`ENOENT: ${key}`);
      err.code = "ENOENT";
      throw err;
    },
    readFileSync(p) {
      const key = String(p);
      if (files.has(key)) return files.get(key);
      const err = new Error(`ENOENT: ${key}`);
      err.code = "ENOENT";
      throw err;
    },
    readdirSync(p) {
      return readdirEntries.get(String(p)) || [];
    },
    realpathSync(p) {
      const key = String(p);
      return realpaths.get(key) || key;
    },
  };
}

test("workspace: 三平台默认根目录解析与进程内缓存（macOS / Windows OneDrive / Linux XDG）", () => {
  // 1) macOS 默认 ~/Documents
  assert.equal(
    resolveDefaultDocumentsDir({
      platform: "darwin",
      homeDir: "/Users/alice",
      execFileSyncFn: () => {
        throw new Error("should not spawn on darwin");
      },
    }),
    "/Users/alice/Documents"
  );

  // 2) Windows：注册表 Personal + %USERPROFILE% 展开（兼容 OneDrive 重定向）且结果缓存不重复拉起子进程
  let winRegCalls = 0;
  const winExecSpy = (cmd, args) => {
    winRegCalls += 1;
    assert.equal(cmd, "reg");
    assert.ok(args.includes("Personal"));
    return [
      "",
      "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders",
      "    Personal    REG_EXPAND_SZ    %USERPROFILE%\\OneDrive\\Documents",
      "",
    ].join("\r\n");
  };
  const winFirst = resolveDefaultDocumentsDir({
    platform: "win32",
    homeDir: "C:\\Users\\Bob",
    env: { USERPROFILE: "C:\\Users\\Bob" },
    execFileSyncFn: winExecSpy,
  });
  const winSecond = resolveDefaultDocumentsDir({
    platform: "win32",
    homeDir: "C:\\Users\\Bob",
    env: { USERPROFILE: "C:\\Users\\Bob" },
    execFileSyncFn: winExecSpy,
  });
  assert.equal(winFirst, "C:\\Users\\Bob\\OneDrive\\Documents");
  assert.equal(winSecond, "C:\\Users\\Bob\\OneDrive\\Documents");
  assert.equal(winRegCalls, 1, "第二次解析同一平台与环境变量应命中缓存，不再起子进程");

  // 3) Windows：reg 查询失败时回退 PowerShell GetFolderPath('MyDocuments')
  let psCalls = 0;
  const winFallbackExec = (cmd) => {
    psCalls += 1;
    if (cmd === "reg") throw new Error("reg unavailable");
    if (cmd === "powershell") return "D:\\OneDrive - Corp\\我的文档\r\n";
    throw new Error(`unexpected cmd: ${cmd}`);
  };
  assert.equal(
    resolveDefaultDocumentsDir({
      platform: "win32",
      homeDir: "C:\\Users\\Bob",
      env: { USERPROFILE: "C:\\Users\\Bob" },
      execFileSyncFn: winFallbackExec,
    }),
    "D:\\OneDrive - Corp\\我的文档"
  );
  assert.equal(psCalls, 2);

  // 4) Windows：reg 与 PowerShell 均失败时绝不硬拼 ~\\Documents，返回空串关闭功能
  assert.equal(
    resolveDefaultDocumentsDir({
      platform: "win32",
      homeDir: "C:\\Users\\Bob",
      env: { USERPROFILE: "C:\\Users\\Bob" },
      execFileSyncFn: () => {
        throw new Error("disabled");
      },
    }),
    ""
  );

  // 5) Linux：读取 ~/.config/user-dirs.dirs 中的本地化 XDG_DOCUMENTS_DIR（如 $HOME/文档）
  const linuxFsLocalized = makeFakeFs({
    files: new Map([
      ["/home/lin/.config/user-dirs.dirs", '# XDG\nXDG_DOCUMENTS_DIR="$HOME/文档"\n'],
    ]),
  });
  assert.equal(
    resolveDefaultDocumentsDir({
      platform: "linux",
      homeDir: "/home/lin",
      env: {},
      fsImpl: linuxFsLocalized,
      execFileSyncFn: () => {
        throw new Error("should not call xdg-user-dir when user-dirs.dirs matches");
      },
    }),
    "/home/lin/文档"
  );

  // 6) Linux：user-dirs.dirs 缺失时调用 xdg-user-dir DOCUMENTS（同样带缓存）
  let xdgCalls = 0;
  const xdgExec = (cmd, args) => {
    xdgCalls += 1;
    assert.equal(cmd, "xdg-user-dir");
    assert.deepEqual(args, ["DOCUMENTS"]);
    return "/mnt/share/Docs\n";
  };
  const emptyFs = makeFakeFs();
  assert.equal(
    resolveDefaultDocumentsDir({
      platform: "linux",
      homeDir: "/home/lin",
      env: {},
      fsImpl: emptyFs,
      execFileSyncFn: xdgExec,
    }),
    "/mnt/share/Docs"
  );
  assert.equal(
    resolveDefaultDocumentsDir({
      platform: "linux",
      homeDir: "/home/lin",
      env: {},
      fsImpl: emptyFs,
      execFileSyncFn: xdgExec,
    }),
    "/mnt/share/Docs"
  );
  assert.equal(xdgCalls, 1, "Linux xdg-user-dir 解析结果应缓存");

  // 7) Linux：user-dirs.dirs 为 $HOME/ 禁用标记且 xdg-user-dir 失败时，回退 ~/Documents
  const disabledXdgFs = makeFakeFs({
    files: new Map([
      ["/home/lin/.config/user-dirs.dirs", 'XDG_DOCUMENTS_DIR="$HOME/"\n'],
    ]),
  });
  assert.equal(
    resolveDefaultDocumentsDir({
      platform: "linux",
      homeDir: "/home/lin",
      env: {},
      fsImpl: disabledXdgFs,
      execFileSyncFn: () => {
        throw new Error("ENOENT");
      },
    }),
    "/home/lin/Documents"
  );
});

test("workspace: 功能关闭（显式空串/目录不存在）、名称合法性校验与符号链接逃逸拦截", () => {
  const tmpRoot = makeTempDir("ah-ws-fs-");
  try {
    const homeDir = path.join(tmpRoot, "home");
    const docsDir = path.join(homeDir, "Documents");
    const outsideDir = path.join(tmpRoot, "outside-secret");
    fs.mkdirSync(path.join(docsDir, "agent-skills"), { recursive: true });
    fs.mkdirSync(path.join(docsDir, "beta-proj"), { recursive: true });
    fs.mkdirSync(path.join(docsDir, ".hidden-dir"), { recursive: true });
    fs.writeFileSync(path.join(docsDir, "readme.txt"), "not a dir");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(docsDir, "escape-link"), "dir");
    fs.symlinkSync(path.join(docsDir, "agent-skills"), path.join(docsDir, "alias-skills"), "dir");

    // 显式 workspace_root: "" 关闭功能
    assert.equal(resolveWorkerWorkspaceRoot({ workspace_root: "" }, { platform: "darwin", homeDir }), "");
    assert.deepEqual(listWorkspacesForWorker({ workspace_root: "" }, { platform: "darwin", homeDir }), []);
    assert.throws(
      () => resolveWorkspaceDir({ workspace_root: "" }, "agent-skills", { platform: "darwin", homeDir }),
      (err) => err.statusCode === 400 && err.code === "workspace_unavailable"
    );

    // 默认目录不存在时关闭功能
    assert.deepEqual(
      listWorkspacesForWorker({}, { platform: "darwin", homeDir: path.join(tmpRoot, "missing-home") }),
      []
    );

    // 默认目录扫描：排除隐藏目录、普通文件、外部符号链接，仅返回排序后的一级目录名
    const listed = listWorkspacesForWorker({}, { platform: "darwin", homeDir });
    assert.deepEqual(listed, ["agent-skills", "alias-skills", "beta-proj"]);
    assert.equal(listed.some((n) => n.includes("/") || n.includes("\\")), false);

    // 符号链接逃逸在执行端被拒绝
    assert.throws(
      () => resolveWorkspaceDir({}, "escape-link", { platform: "darwin", homeDir }),
      (err) => err.statusCode === 400 && err.code === "workspace_escape_forbidden"
    );

    // 合法内部子目录解析成功
    const resolved = resolveWorkspaceDir({}, "agent-skills", { platform: "darwin", homeDir });
    assert.equal(resolved, fs.realpathSync(path.join(docsDir, "agent-skills")));

    // 名称合法性边界：拒绝绝对路径、..、/、\、空白异常、隐藏名、过长名、非字符串
    const badNames = [
      "/etc/passwd",
      "C:\\Windows",
      "D:foo",
      "..",
      ".",
      "../secret",
      "a..b",
      ".git",
      "a/b",
      "a\\b",
      "  leading",
      "trailing ",
      "   ",
      "line\nbreak",
      "tab\tchar",
      "nul\0byte",
      "x".repeat(129),
      123,
    ];
    for (const bad of badNames) {
      assert.throws(
        () => validateWorkspaceName(bad),
        (err) => err.statusCode === 400 && err.code === "invalid_workspace",
        `应拒绝非法 workspace: ${JSON.stringify(bad)}`
      );
    }
    assert.equal(validateWorkspaceName(""), "");
    assert.equal(validateWorkspaceName(undefined), "");
    assert.equal(validateWorkspaceName("my project"), "my project");

    // EXEC_CONTROL_KEYS 仍严格拦截 cwd / workdir
    assert.deepEqual(controlKeysIn({ cwd: "/tmp" }), ["cwd"]);
    assert.deepEqual(controlKeysIn({ nested: { workdir: "/tmp" } }), ["nested.workdir"]);
    assert.equal(isPathInsideRoot("/a/b", "/a/b/c", path.posix), true);
    assert.equal(isPathInsideRoot("/a/b", "/a/b", path.posix), false);
    assert.equal(isPathInsideRoot("C:\\Docs", "D:\\Other", path.win32), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("workspace: v4 -> v5 数据库迁移、Hub 派单/扇出/协作流/定时校验与 EXEC_CONTROL_KEYS 守卫", async () => {
  const dir = makeTempDir("ah-ws-hub-");
  try {
    // 1) v4 -> v5 平滑迁移
    const dbPath = path.join(dir, "legacy-v4.db");
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta (key, value) VALUES ('schema_version', '4');
      CREATE TABLE devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL DEFAULT '', os_info TEXT NOT NULL DEFAULT '', transport TEXT NOT NULL DEFAULT 'longpoll', poll_interval_min INTEGER NOT NULL DEFAULT 5, max_concurrent INTEGER NOT NULL DEFAULT 4, summary TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', token_hash TEXT, token_prefix TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, last_seen_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE agents (id TEXT PRIMARY KEY, kind TEXT NOT NULL, device_id TEXT, worker_key TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'worker', platform TEXT NOT NULL DEFAULT 'generic', summary TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', skills_json TEXT NOT NULL DEFAULT '[]', tools_json TEXT NOT NULL DEFAULT '[]', models_json TEXT NOT NULL DEFAULT '[]', capabilities_reported INTEGER NOT NULL DEFAULT 0, model_catalog_json TEXT NOT NULL DEFAULT '[]', runtime_modes_json TEXT NOT NULL DEFAULT '[]', constraints_json TEXT NOT NULL DEFAULT '[]', default_model TEXT NOT NULL DEFAULT '', detected_model TEXT NOT NULL DEFAULT '', default_thinking TEXT NOT NULL DEFAULT '', thinking_levels_json TEXT NOT NULL DEFAULT '[]', approval_policy TEXT NOT NULL DEFAULT 'never', transport TEXT NOT NULL DEFAULT 'poll', poll_interval_min INTEGER NOT NULL DEFAULT 5, webhook_url TEXT NOT NULL DEFAULT '', webhook_secret TEXT NOT NULL DEFAULT '', webhook_header TEXT NOT NULL DEFAULT 'X-A2A-Signature', token_hash TEXT, token_prefix TEXT NOT NULL DEFAULT '', metadata_json TEXT NOT NULL DEFAULT '{}', enabled INTEGER NOT NULL DEFAULT 1, last_seen_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, context_id TEXT NOT NULL, parent_task_id TEXT, run_id TEXT, step_index INTEGER, from_node TEXT NOT NULL, to_agent_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', input_text TEXT NOT NULL DEFAULT '', params_json TEXT NOT NULL DEFAULT '{}', attachments_json TEXT NOT NULL DEFAULT '[]', model TEXT NOT NULL DEFAULT '', thinking_level TEXT NOT NULL DEFAULT '', state TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 5, source TEXT NOT NULL DEFAULT 'direct', schedule_id TEXT, progress_json TEXT NOT NULL DEFAULT '{}', receipt_json TEXT, error_message TEXT, retry_count INTEGER NOT NULL DEFAULT 0, max_retries INTEGER NOT NULL DEFAULT 2, timeout_sec INTEGER NOT NULL DEFAULT 600, claimed_by TEXT, claimed_at INTEGER, lease_until INTEGER, claim_token TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER, resolved_at INTEGER, changed_seq INTEGER NOT NULL DEFAULT 0);
      INSERT INTO agents (id, kind, name, created_at, updated_at) VALUES ('v4-ag', 'cloud', 'V4 Agent', 1000, 1000);
      INSERT INTO tasks (id, context_id, from_node, to_agent_id, state, created_at, updated_at, changed_seq) VALUES ('tsk_v4', 'ctx_v4', 'owner', 'v4-ag', 'completed', 1000, 1000, 1);
    `);
    raw.close();

    const migrated = new HubStore(dbPath);
    assert.equal(migrated.getMeta("schema_version"), String(CURRENT_SCHEMA_VERSION));
    assert.equal(CURRENT_SCHEMA_VERSION, 5);
    assert.deepEqual(migrated.getAgent("v4-ag").workspaces, []);
    assert.equal(migrated.getTask("tsk_v4").workspace, "");
    migrated.close();

    // 2) Hub HTTP + MCP 校验测试
    const hubDir = path.join(dir, "hub");
    const rt = await startHubRuntime({
      configDir: hubDir,
      listen: "127.0.0.1:0",
      env: { AH_API_TOKEN: "ws_owner_tok" },
      withDeviceDaemon: false,
    });
    try {
      const owner = new GatewayClient(rt.url, { token: "ws_owner_tok" });
      await owner.post("/api/v1/devices", { id: "mac", name: "Mac" });
      await owner.post("/api/v1/devices/mac/sync", {
        workers: [
          {
            key: "t3",
            name: "T3 Code",
            platform: "t3",
            workspaces: ["agent-skills", "my-repo"],
            enabled: true,
          },
          {
            key: "claude",
            name: "Claude",
            platform: "claude",
            workspaces: ["agent-skills"],
            enabled: true,
          },
          {
            key: "legacy",
            name: "Legacy Worker",
            platform: "codex",
            enabled: true,
          },
        ],
      });
      await owner.post("/api/v1/agents", {
        id: "cloud-leader",
        name: "Leader",
        role: "leader",
        platform: "muse",
      });

      // 合法 workspace 派单落库成功
      const okRes = await owner.post("/api/v1/tasks", {
        to: "mac--t3",
        title: "ws-ok",
        input_text: "do work",
        workspace: "agent-skills",
      });
      assert.equal(okRes.tasks[0].workspace, "agent-skills");

      // 不在列表返回 400 且提示可选工作区
      await assert.rejects(
        () =>
          owner.post("/api/v1/tasks", {
            to: "mac--t3",
            title: "ws-missing",
            input_text: "do work",
            workspace: "nope",
          }),
        (err) =>
          err.status === 400 &&
          err.code === "invalid_workspace" &&
          err.message.includes("agent-skills") &&
          err.message.includes("my-repo")
      );

      // 未上报 workspaces 的节点传 workspace -> 400
      await assert.rejects(
        () =>
          owner.post("/api/v1/tasks", {
            to: "mac--legacy",
            title: "ws-unreported",
            input_text: "do work",
            workspace: "agent-skills",
          }),
        (err) => err.status === 400 && err.code === "invalid_workspace"
      );

      // 非法名（路径穿越/绝对路径）-> 400
      await assert.rejects(
        () =>
          owner.post("/api/v1/tasks", {
            to: "mac--t3",
            title: "ws-traversal",
            input_text: "do work",
            workspace: "../secret",
          }),
        (err) => err.status === 400 && err.code === "invalid_workspace"
      );

      // 多节点扇出校验每个目标：my-repo 只在 mac--t3，不在 mac--claude -> 整体 400 且无新任务落库
      const beforeCount = (await owner.get("/api/v1/tasks?limit=100")).tasks.length;
      await assert.rejects(
        () =>
          owner.post("/api/v1/tasks", {
            to: ["mac--t3", "mac--claude"],
            title: "fanout-partial-missing",
            input_text: "do work",
            workspace: "my-repo",
          }),
        (err) => err.status === 400 && err.code === "invalid_workspace"
      );
      const afterCount = (await owner.get("/api/v1/tasks?limit=100")).tasks.length;
      assert.equal(afterCount, beforeCount);

      // 扇出共有的 workspace + summarize_by（汇总者是云端 leader 无 workspaces，只对执行步生效）
      const fanoutSum = await owner.post("/api/v1/tasks", {
        to: ["mac--t3", "mac--claude"],
        summarize_by: "cloud-leader",
        title: "fanout-ok",
        input_text: "do shared ws work",
        workspace: "agent-skills",
      });
      assert.equal(fanoutSum.tasks.length, 2);
      assert.equal(fanoutSum.tasks[0].workspace, "agent-skills");
      assert.equal(fanoutSum.tasks[1].workspace, "agent-skills");

      // 不传 workspace 时，无 workspaces 的 legacy 节点完全正常工作
      const noWsRes = await owner.post("/api/v1/tasks", {
        to: "mac--legacy",
        title: "no-ws",
        input_text: "normal work",
      });
      assert.equal(noWsRes.tasks[0].workspace, "");

      // EXEC_CONTROL_KEYS 仍严格拦截 cwd / workdir
      await assert.rejects(
        () =>
          owner.post("/api/v1/tasks", {
            to: "mac--t3",
            title: "bad-cwd",
            input_text: "hi",
            params: { cwd: "/tmp" },
          }),
        (err) => err.status === 400 && err.code === "exec_control_key_forbidden"
      );
      await assert.rejects(
        () =>
          owner.post("/api/v1/tasks", {
            to: "mac--t3",
            title: "bad-workdir",
            input_text: "hi",
            params: { workdir: "/tmp" },
          }),
        (err) => err.status === 400 && err.code === "exec_control_key_forbidden"
      );

      // 定时任务步级 workspace 校验
      await assert.rejects(
        () =>
          owner.post("/api/v1/schedules", {
            name: "bad-ws-sch",
            every: "1h",
            to: ["mac--t3"],
            input_text: "check",
            workspace: "not-exist",
          }),
        (err) => err.status === 400 && err.code === "invalid_workspace"
      );
      const schOk = await owner.post("/api/v1/schedules", {
        name: "good-ws-sch",
        every: "1h",
        to: ["mac--t3"],
        input_text: "check",
        workspace: "agent-skills",
      });
      assert.equal(schOk.schedule.task_template.steps[0].workspace, "agent-skills");

      // MCP a2a_list_agents + a2a_dispatch_task + outputSchema 校验
      const leaderRow = rt.store.getAgent("cloud-leader");
      const mcpCtx = {
        role: "leader",
        actorKind: "agent",
        agentId: "cloud-leader",
        rawActor: { kind: "agent", id: "cloud-leader", role: "leader", agent: leaderRow },
        store: rt.store,
        taskService: rt.taskService,
        workflowService: rt.workflowService,
        schedules: rt.schedules,
        broker: rt.broker,
        formatAgentsPublicList: (a) => formatAgentsPublicList({ store: rt.store, broker: rt.broker, hubDeviceId: rt.deviceId }, a),
      };
      const listRpc = await handleMcpRpcMessage(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "a2a_list_agents", arguments: {} } },
        mcpCtx
      );
      assert.equal(listRpc.result.isError, false);
      const t3Agent = listRpc.result.structuredContent.agents.find((a) => a.id === "mac--t3");
      assert.deepEqual(t3Agent.workspaces, ["agent-skills", "my-repo"]);

      const dispRpc = await handleMcpRpcMessage(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "a2a_dispatch_task",
            arguments: {
              to: "mac--t3",
              title: "mcp-ws",
              input_text: "via mcp",
              workspace: "my-repo",
            },
          },
        },
        mcpCtx
      );
      assert.equal(dispRpc.result.isError, false);
      assert.equal(dispRpc.result.structuredContent.tasks[0].workspace, "my-repo");
      const guardRes = presentMcpToolResult("a2a_dispatch_task", dispRpc.result.structuredContent);
      assert.equal(guardRes.isError, false);
    } finally {
      await rt.stop();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("workspace: DeviceDaemon 同步、cwd/{cwd} 注入、T3 project add、会话隔离与执行端拒绝逃逸", async () => {
  const tmpDir = makeTempDir("ah-ws-daemon-");
  try {
    const hubDir = path.join(tmpDir, "hub");
    const homeDir = path.join(tmpDir, "home");
    const docsDir = path.join(homeDir, "Documents");
    const defaultCwdDir = path.join(tmpDir, "default-cwd");
    const outsideDir = path.join(tmpDir, "outside-evil");
    fs.mkdirSync(path.join(docsDir, "agent-skills"), { recursive: true });
    fs.mkdirSync(path.join(docsDir, "other-proj"), { recursive: true });
    fs.mkdirSync(path.join(docsDir, ".hidden"), { recursive: true });
    fs.mkdirSync(defaultCwdDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(docsDir, "evil-link"), "dir");

    // 1) 直接测试 defaultEnsureT3Project 的 spawn 参数与 --base-dir 提取（含未登记与已登记分支）
    const recordedExecCalls = [];
    const fakeExecListUnregistered = (bin, args, _opts, cb) => {
      recordedExecCalls.push({ bin, args });
      if (args.includes("thread") && args.includes("list")) {
        cb(
          Object.assign(new Error("exit 1"), { code: 1 }),
          "",
          `No T3 Code project matches '${path.join(docsDir, "agent-skills")}'. Pass a project id or a path inside a project.`
        );
        return;
      }
      if (args.includes("project") && args.includes("add")) {
        cb(null, "Added project", "");
        return;
      }
      cb(new Error("unexpected"), "", "");
    };
    const t3WorkerWithBase = {
      key: "t3",
      platform: "t3",
      command: "/usr/local/bin/t3 thread start --base-dir /tmp/t3data --wait --json {cwd} -",
      resume_command: "/usr/local/bin/t3 thread send --base-dir /tmp/t3data --wait --json {session} -",
    };
    const ensureAdded = await defaultEnsureT3Project(t3WorkerWithBase, "/tmp/ws/agent-skills", {
      execFileFn: fakeExecListUnregistered,
      platform: "darwin",
    });
    assert.equal(ensureAdded.added, true);
    assert.equal(recordedExecCalls.length, 2);
    assert.deepEqual(recordedExecCalls[0].args, [
      "thread",
      "list",
      "--base-dir",
      "/tmp/t3data",
      "--project",
      "/tmp/ws/agent-skills",
      "--json",
    ]);
    assert.deepEqual(recordedExecCalls[1].args, [
      "project",
      "add",
      "--base-dir",
      "/tmp/t3data",
      "/tmp/ws/agent-skills",
    ]);

    const recordedRegisteredCalls = [];
    const ensureExisting = await defaultEnsureT3Project(t3WorkerWithBase, "/tmp/ws/agent-skills", {
      execFileFn: (_bin, args, _opts, cb) => {
        recordedRegisteredCalls.push(args);
        cb(null, "[]", "");
      },
      platform: "darwin",
    });
    assert.equal(ensureExisting.added, false);
    assert.equal(recordedRegisteredCalls.length, 1, "已登记项目不再执行 t3 project add");

    // 2) DeviceDaemon 端到端：T3 + 非 T3 CLI worker + 会话隔离 + 执行端逃逸拦截
    const rt = await startHubRuntime({
      configDir: hubDir,
      listen: "127.0.0.1:0",
      env: { AH_API_TOKEN: "daemon_owner_tok" },
      withDeviceDaemon: false,
    });
    try {
      const owner = new GatewayClient(rt.url, { token: "daemon_owner_tok" });
      const devRes = await owner.post("/api/v1/devices", { id: "devbox", name: "DevBox" });
      const devCfgDir = path.join(tmpDir, "devcfg");
      fs.mkdirSync(devCfgDir, { recursive: true });
      fs.writeFileSync(
        path.join(devCfgDir, "workers.json"),
        JSON.stringify([
          {
            key: "t3",
            name: "T3 Code",
            platform: "t3",
            cwd: "~/.t3/scratch",
            command: "t3 thread start --wait --json {model_args} {thinking_args} {cwd} -",
            resume_command: "t3 thread send --wait --json {session} -",
          },
          {
            key: "claude",
            name: "Claude",
            platform: "claude",
            cwd: defaultCwdDir,
            command: "claude -p {prompt} --cwd {cwd}",
            resume_command: "claude -p {prompt} --resume {session}",
          },
        ])
      );

      // 测试 enrichWorkerSyncEntry 直接生成 workspaces
      const syncSample = enrichWorkerSyncEntry(
        { key: "claude", platform: "claude" },
        { homeDir, platform: "darwin" }
      );
      assert.deepEqual(syncSample.workspaces, ["agent-skills", "other-proj"]);

      const runs = [];
      const ensuredProjects = [];
      let sessCounter = 0;
      const daemon = new DeviceDaemon({
        configDir: devCfgDir,
        deviceId: "devbox",
        hubUrl: rt.url,
        token: devRes.token,
        homeDir,
        platform: "darwin",
        ensureT3ProjectFn: async (worker, projectPath) => {
          ensuredProjects.push({ key: worker.key, projectPath });
          return { ok: true, added: true };
        },
        runner: async (cmd, _stdin, _timeout, cwd) => {
          sessCounter += 1;
          runs.push({ cmd, cwd });
          return {
            code: 0,
            stdout: JSON.stringify({ session_id: `sess_${sessCounter}`, result: `ok:${cwd}` }),
            stderr: "",
          };
        },
      });
      await daemon.syncNow();

      const syncedAgents = rt.store.listAgents({ device_id: "devbox" });
      const t3Ag = syncedAgents.find((a) => a.worker_key === "t3");
      const claudeAg = syncedAgents.find((a) => a.worker_key === "claude");
      assert.deepEqual(t3Ag.workspaces, ["agent-skills", "other-proj"]);
      assert.deepEqual(claudeAg.workspaces, ["agent-skills", "other-proj"]);

      // A) T3 worker 指定 workspace="agent-skills"：自动 ensureT3ProjectFn + {cwd} 与 cwd 为 realpath(docs/agent-skills) + 回执回显
      const t1 = (
        await owner.post("/api/v1/tasks", {
          to: "devbox--t3",
          title: "t3-ws-1",
          input_text: "first t3 task",
          workspace: "agent-skills",
        })
      ).tasks[0];
      const claimed1 = rt.taskService.claimTaskById(t1.id, { claimant: "devbox--t3" });
      await daemon.executeTask(claimed1);

      const expectedSkillsReal = fs.realpathSync(path.join(docsDir, "agent-skills"));
      const expectedOtherReal = fs.realpathSync(path.join(docsDir, "other-proj"));
      assert.equal(ensuredProjects.length, 1);
      assert.equal(ensuredProjects[0].projectPath, expectedSkillsReal);
      assert.equal(runs[0].cwd, expectedSkillsReal);
      assert.ok(runs[0].cmd.includes(expectedSkillsReal), `T3 命令模板 {cwd} 应注入工作区路径: ${runs[0].cmd}`);
      const done1 = rt.store.getTask(t1.id);
      assert.equal(done1.state, "completed");
      assert.equal(done1.receipt.data.workspace, "agent-skills");

      // B) 同 context_id + 同 workspace="agent-skills"：复用旧会话 sess_1（不重新触发 ensureT3ProjectFn）
      const t2 = (
        await owner.post("/api/v1/tasks", {
          to: "devbox--t3",
          context_id: t1.context_id,
          title: "t3-ws-2-same",
          input_text: "follow up same ws",
          workspace: "agent-skills",
        })
      ).tasks[0];
      const claimed2 = rt.taskService.claimTaskById(t2.id, { claimant: "devbox--t3" });
      await daemon.executeTask(claimed2);
      assert.equal(ensuredProjects.length, 1, "复用已有线程不重跑 ensureT3ProjectFn");
      assert.ok(runs[1].cmd.includes("thread send"), "同工作区应走 resume_command");
      assert.ok(runs[1].cmd.includes("sess_1"));

      // C) 同 context_id 切换 workspace="other-proj"：SessionStore 隔离，不复用 sess_1，走新 thread start + ensureT3ProjectFn
      const t3 = (
        await owner.post("/api/v1/tasks", {
          to: "devbox--t3",
          context_id: t1.context_id,
          title: "t3-ws-3-switch",
          input_text: "switch ws",
          workspace: "other-proj",
        })
      ).tasks[0];
      const claimed3 = rt.taskService.claimTaskById(t3.id, { claimant: "devbox--t3" });
      await daemon.executeTask(claimed3);
      assert.equal(ensuredProjects.length, 2);
      assert.equal(ensuredProjects[1].projectPath, expectedOtherReal);
      assert.equal(runs[2].cwd, expectedOtherReal);
      assert.ok(runs[2].cmd.includes("thread start"), "切换 workspace 严禁复用旧 session");
      assert.ok(!runs[2].cmd.includes("sess_1"));
      const sessStore = new SessionStore(devCfgDir);
      assert.equal(sessStore.get(t1.context_id, "t3").workspace, "other-proj");

      // D) 同 context_id 从 workspace="other-proj" 切回不指定 workspace ("")：也不复用旧会话
      const t4 = (
        await owner.post("/api/v1/tasks", {
          to: "devbox--t3",
          context_id: t1.context_id,
          title: "t3-ws-4-default",
          input_text: "back to default",
        })
      ).tasks[0];
      const claimed4 = rt.taskService.claimTaskById(t4.id, { claimant: "devbox--t3" });
      await daemon.executeTask(claimed4);
      assert.equal(ensuredProjects.length, 2, "不指定 workspace 时不触发 ensureT3ProjectFn");
      assert.ok(runs[3].cmd.includes("thread start"), "切回空 workspace 也必须隔离旧会话");

      // E) 非 T3 CLI worker（claude）指定 workspace="agent-skills"：cwd 与 {cwd} 均生效且回显 data.workspace
      const c1 = (
        await owner.post("/api/v1/tasks", {
          to: "devbox--claude",
          title: "claude-ws",
          input_text: "fix bug",
          workspace: "agent-skills",
        })
      ).tasks[0];
      const claimedC1 = rt.taskService.claimTaskById(c1.id, { claimant: "devbox--claude" });
      await daemon.executeTask(claimedC1);
      assert.equal(runs[4].cwd, expectedSkillsReal);
      assert.ok(runs[4].cmd.includes(`--cwd ${shellQuote(expectedSkillsReal)}`));
      assert.equal(rt.store.getTask(c1.id).receipt.data.workspace, "agent-skills");

      // F) 非 T3 CLI worker 不指定 workspace 时沿用 worker.cwd（行为完全不变）
      const c2 = (
        await owner.post("/api/v1/tasks", {
          to: "devbox--claude",
          title: "claude-default",
          input_text: "default cwd",
        })
      ).tasks[0];
      const claimedC2 = rt.taskService.claimTaskById(c2.id, { claimant: "devbox--claude" });
      await daemon.executeTask(claimedC2);
      assert.equal(runs[5].cwd, defaultCwdDir);
      assert.ok(runs[5].cmd.includes(`--cwd ${shellQuote(defaultCwdDir)}`));
      assert.equal(rt.store.getTask(c2.id).receipt.data.workspace, undefined);

      // G) 执行端防御：若任务夹带了指向根目录外的符号链接名（如 evil-link），执行端直接 fail 且绝不调用 runner
      const runsBeforeEvil = runs.length;
      const evilTask = rt.taskService.dispatchTasks({
        fromNode: "owner",
        to: "devbox--claude",
        title: "evil-bypass",
        inputText: "try escape",
      }).tasks[0];
      rt.store.db.prepare("UPDATE tasks SET workspace = ? WHERE id = ?").run("evil-link", evilTask.id);
      const claimedEvil = rt.taskService.claimTaskById(evilTask.id, { claimant: "devbox--claude" });
      await daemon.executeTask(claimedEvil);
      assert.equal(runs.length, runsBeforeEvil, "逃逸路径绝不可调用 runner");
      const failedEvil = rt.store.getTask(evilTask.id);
      assert.equal(failedEvil.state, "failed");
      assert.match(failedEvil.error_message, /符号链接逃逸|根目录之外/);

      // H) renderWorkerCommand 单独验证不传 workspaceDir 保持原行为
      const plainCmd = renderWorkerCommand({
        worker: { key: "t3", platform: "t3", cwd: "~/.t3/scratch", command: "t3 thread start {cwd} -" },
        prompt: "hi",
        promptFile: "/tmp/p.txt",
        homeDir,
      });
      assert.ok(/\.t3[\\/]scratch/.test(plainCmd));
    } finally {
      await rt.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("workspace: CLI ah task create --workspace 与 Web dispatch-modal 下拉框联动", async () => {
  const tmpDir = makeTempDir("ah-ws-cli-web-");
  try {
    // 1) CLI ah task create --workspace
    const hubDir = path.join(tmpDir, "hub");
    const rt = await startHubRuntime({
      configDir: hubDir,
      listen: "127.0.0.1:0",
      env: { AH_API_TOKEN: "cli_ws_tok" },
      withDeviceDaemon: false,
    });
    try {
      const owner = new GatewayClient(rt.url, { token: "cli_ws_tok" });
      await owner.post("/api/v1/devices", { id: "box", name: "Box" });
      await owner.post("/api/v1/devices/box/sync", {
        workers: [{ key: "t3", name: "T3", platform: "t3", workspaces: ["agent-skills"], enabled: true }],
      });

      const cliCfg = path.join(tmpDir, "cli-cfg");
      fs.mkdirSync(cliCfg, { recursive: true });
      const ahBin = path.resolve("bin/ah.mjs");

      const okRun = await execFileAsync(
        process.execPath,
        [
          ahBin,
          "--config",
          cliCfg,
          "--hub",
          rt.url,
          "--token",
          "cli_ws_tok",
          "task",
          "create",
          "--to",
          "box--t3",
          "--workspace",
          "agent-skills",
          "--text",
          "cli test",
        ],
        { encoding: "utf8" }
      );
      const parsedOut = JSON.parse(okRun.stdout);
      assert.equal(parsedOut.tasks[0].workspace, "agent-skills");

      await assert.rejects(
        () =>
          execFileAsync(
            process.execPath,
            [
              ahBin,
              "--config",
              cliCfg,
              "--hub",
              rt.url,
              "--token",
              "cli_ws_tok",
              "task",
              "create",
              "--to",
              "box--t3",
              "--workspace",
              "../evil",
              "--text",
              "cli bad test",
            ],
            { encoding: "utf8" }
          ),
        (err) => err.code !== 0
      );
    } finally {
      await rt.stop();
    }

    // 2) Web dispatch-modal: 有 workspaces 时渲染下拉框，无 workspaces 时隐藏
    resetDispatchModalState();
    const agents = [
      {
        id: "box--t3",
        name: "T3 Code",
        kind: "device-worker",
        device_id: "box",
        worker_key: "t3",
        role: "worker",
        enabled: true,
        online: true,
        workspaces: ["agent-skills", "my-repo"],
      },
      {
        id: "cloud-ag",
        name: "Cloud Bot",
        kind: "cloud",
        role: "worker",
        enabled: true,
        online: true,
        workspaces: [],
      },
    ];
    const makeContainer = () => ({
      innerHTML: "",
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
    });

    setState({
      showDispatchModal: true,
      dispatchMode: "quick",
      dispatchPlaybookId: "",
      dispatchPreselect: ["box--t3"],
      state: { agents, devices: [], tasks: [], threads: [], pending_actions: [], pending_confirms: [], schedules: [], playbooks: [] },
    });
    const withWsRoot = makeContainer();
    renderDispatchModal(withWsRoot, async () => {});
    assert.ok(withWsRoot.innerHTML.includes('id="dispatch-workspace-select"'));
    assert.ok(withWsRoot.innerHTML.includes('value="agent-skills"'));
    assert.ok(withWsRoot.innerHTML.includes('value="my-repo"'));
    assert.equal(withWsRoot.innerHTML.includes('id="dispatch-workspace-box" class="field hidden"'), false);

    resetDispatchModalState();
    setState({
      showDispatchModal: true,
      dispatchMode: "quick",
      dispatchPlaybookId: "",
      dispatchPreselect: ["cloud-ag"],
      state: { agents, devices: [], tasks: [], threads: [], pending_actions: [], pending_confirms: [], schedules: [], playbooks: [] },
    });
    const withoutWsRoot = makeContainer();
    renderDispatchModal(withoutWsRoot, async () => {});
    assert.equal(withoutWsRoot.innerHTML.includes('id="dispatch-workspace-select"'), false);
    assert.ok(withoutWsRoot.innerHTML.includes('id="dispatch-workspace-box" class="field hidden"'));
  } finally {
    resetDispatchModalState();
    setState({ showDispatchModal: false, dispatchPreselect: [], state: null });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
