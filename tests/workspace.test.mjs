import { pairTestDevice } from "./pair-fixture.mjs";
import { verifiedClaim } from "./claim-fixture.mjs";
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
import { runDoctor } from "../src/cli/doctor.mjs";
import { controlKeysIn, enrichWorkerSyncEntry, saveConfigJson, saveWorkersJson } from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { presentMcpToolResult } from "../src/core/mcp/output-guard.mjs";
import { handleMcpRpcMessage } from "../src/core/mcp/rpc.mjs";
import { renderWorkerCommand, shellQuote } from "../src/core/receipt.mjs";
import { SessionStore } from "../src/core/session-store.mjs";
import {
  MAX_TRUSTED_FOLDERS_FILE_BYTES,
  T3_TRUSTED_FOLDERS_FILENAME,
  T3_TRUSTED_FOLDERS_VERSION,
  isPathInsideRoot,
  isT3TrustedFoldersPresent,
  isT3Worker,
  listWorkspacesForWorker,
  loadT3TrustedFolders,
  resolveDefaultDocumentsDir,
  resolveT3TrustedFoldersPath,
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

function makeFakeFs({
  dirs = new Set(),
  files = new Map(),
  symlinks = new Map(),
  readdirEntries = new Map(),
  realpaths = new Map(),
  lstatErrors = new Map(),
  statErrors = new Map(),
  readErrors = new Map(),
  fileSizes = new Map(),
  mtimes = new Map(),
  modes = new Map(),
} = {}) {
  const mkErr = (code, key) => Object.assign(new Error(`${code}: ${key}`), { code });
  const buildStat = (key, { followSymlink = true } = {}) => {
    const target = followSymlink && symlinks.has(key) ? symlinks.get(key) : key;
    if (!followSymlink && symlinks.has(key)) {
      return {
        isDirectory: () => false,
        isFile: () => false,
        isSymbolicLink: () => true,
        size: 0,
        mtimeMs: mtimes.get(key) ?? 1000,
        mode: modes.get(key) ?? 0o120777,
      };
    }
    if (dirs.has(target)) {
      return {
        isDirectory: () => true,
        isFile: () => false,
        isSymbolicLink: () => false,
        size: 0,
        mtimeMs: mtimes.get(target) ?? 1000,
        mode: modes.get(target) ?? 0o755,
      };
    }
    if (files.has(target)) {
      const content = files.get(target);
      const size = fileSizes.has(target) ? fileSizes.get(target) : Buffer.byteLength(String(content ?? ""), "utf8");
      return {
        isDirectory: () => false,
        isFile: () => true,
        isSymbolicLink: () => false,
        size,
        mtimeMs: mtimes.get(target) ?? 1000,
        mode: modes.get(target) ?? 0o644,
      };
    }
    throw mkErr("ENOENT", target);
  };

  return {
    lstatSync(p) {
      const key = String(p);
      if (lstatErrors.has(key)) throw mkErr(lstatErrors.get(key), key);
      return buildStat(key, { followSymlink: false });
    },
    statSync(p) {
      const key = String(p);
      if (statErrors.has(key)) throw mkErr(statErrors.get(key), key);
      return buildStat(key, { followSymlink: true });
    },
    readFileSync(p) {
      const key = String(p);
      if (readErrors.has(key)) throw mkErr(readErrors.get(key), key);
      const target = symlinks.has(key) ? symlinks.get(key) : key;
      if (files.has(target)) return files.get(target);
      throw mkErr("ENOENT", key);
    },
    readdirSync(p) {
      return readdirEntries.get(String(p)) || [];
    },
    realpathSync(p) {
      const key = String(p);
      if (realpaths.has(key)) return realpaths.get(key);
      if (symlinks.has(key)) return realpaths.get(symlinks.get(key)) || symlinks.get(key);
      return key;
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
    assert.equal(CURRENT_SCHEMA_VERSION, 8);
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
      await pairTestDevice(owner, { id: "mac", name: "Mac" });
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
      const devRes = await pairTestDevice(owner, { id: "devbox", name: "DevBox" });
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
      await pairTestDevice(owner, { id: "box", name: "Box" });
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
    resetDispatchModalState();
    const pair = ["home", "office"].map((id) => ({
      ...agents[0], id, name: id, workspace_required: true, workspaces: [id + "-files"],
    }));
    setState({ dispatchPreselect: pair.map((a) => a.id), state: { agents: pair, devices: [], tasks: [], threads: [] } });
    const fanout = makeContainer();
    renderDispatchModal(fanout, async () => {});
    assert.match(fanout.innerHTML, /每台电脑将使用各自唯一的授权目录|Each computer will use its own authorized folder/);
  } finally {
    resetDispatchModalState();
    setState({ showDispatchModal: false, dispatchPreselect: [], state: null });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


// =============================================================================
// Issue #139: T3 Worker 可信文件夹白名单（trusted-folders.json）专项测试 T01–T18
// =============================================================================

test("T01: trusted-folders.json 路径解析（默认 ~/.t3、T3CODE_HOME 跟随、空白回落、win32 与存在性判别）", () => {
  assert.equal(T3_TRUSTED_FOLDERS_VERSION, 1);
  assert.equal(T3_TRUSTED_FOLDERS_FILENAME, "trusted-folders.json");
  assert.equal(MAX_TRUSTED_FOLDERS_FILE_BYTES, 1024 * 1024);

  assert.equal(isT3Worker({ key: "t3", platform: "t3" }), true);
  assert.equal(isT3Worker({ key: "t3-work", platform: "T3" }), true);
  assert.equal(isT3Worker({ key: "T3", platform: "cli" }), true);
  assert.equal(isT3Worker({ key: "claude", platform: "claude-code" }), false);
  assert.equal(isT3Worker(null), false);

  // D1 默认路径 & T3CODE_HOME
  assert.equal(
    resolveT3TrustedFoldersPath({ homeDir: "/Users/alice", env: {}, platform: "darwin" }),
    "/Users/alice/.t3/trusted-folders.json"
  );
  assert.equal(
    resolveT3TrustedFoldersPath({
      homeDir: "/Users/alice",
      env: { T3CODE_HOME: "/custom/t3" },
      platform: "darwin",
    }),
    "/custom/t3/trusted-folders.json"
  );
  assert.equal(
    resolveT3TrustedFoldersPath({
      homeDir: "/Users/alice",
      env: { T3CODE_HOME: "   " },
      platform: "darwin",
    }),
    "/Users/alice/.t3/trusted-folders.json"
  );
  assert.equal(
    resolveT3TrustedFoldersPath({ homeDir: "C:\\Users\\Bob", env: {}, platform: "win32" }),
    "C:\\Users\\Bob\\.t3\\trusted-folders.json"
  );
  assert.equal(
    resolveT3TrustedFoldersPath({
      homeDir: "C:\\Users\\Bob",
      env: { T3CODE_HOME: "D:\\T3Data" },
      platform: "win32",
    }),
    "D:\\T3Data\\trusted-folders.json"
  );

  // 存在性判别：仅 ENOENT/ENOTDIR 视为 absent，权限错误仍判为存在（守住 D4 fail-closed）
  const absentFs = makeFakeFs();
  assert.equal(isT3TrustedFoldersPresent({ homeDir: "/Users/alice", env: {}, platform: "darwin", fsImpl: absentFs }), false);

  const eaccesFs = makeFakeFs({
    lstatErrors: new Map([["/Users/alice/.t3/trusted-folders.json", "EACCES"]]),
  });
  assert.equal(isT3TrustedFoldersPresent({ homeDir: "/Users/alice", env: {}, platform: "darwin", fsImpl: eaccesFs }), true);

  const enotdirFs = makeFakeFs({
    lstatErrors: new Map([["/Users/alice/.t3/trusted-folders.json", "ENOTDIR"]]),
  });
  assert.equal(isT3TrustedFoldersPresent({ homeDir: "/Users/alice", env: {}, platform: "darwin", fsImpl: enotdirFs }), false);
});

test("T02: 跨父目录 + 自定义别名加载、忽略未知扩展字段、~/Documents 未授权隔离与派单全链路", async () => {
  const tmpDir = makeTempDir("ah-t3-tf-t02-");
  try {
    const hubDir = path.join(tmpDir, "hub");
    const devCfgDir = path.join(tmpDir, "dev");
    const homeDir = path.join(tmpDir, "home");
    const t3Home = path.join(tmpDir, "t3home");
    const docsSecret = path.join(homeDir, "Documents", "secret-doc");
    const repoA = path.join(tmpDir, "parent-a", "repo-alpha");
    const repoB = path.join(homeDir, "work", "notes-beta");
    fs.mkdirSync(docsSecret, { recursive: true });
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
    fs.mkdirSync(t3Home, { recursive: true });
    fs.mkdirSync(devCfgDir, { recursive: true });

    fs.writeFileSync(
      path.join(t3Home, "trusted-folders.json"),
      JSON.stringify({
        version: 1,
        updatedAt: 1700000000,
        folders: [
          { id: "f1", name: "core-alpha", path: repoA, addedAt: "2026-01-01" },
          { id: "f2", name: "my-notes", path: "~/work/notes-beta", icon: "book" },
        ],
      }),
      "utf8"
    );

    const rt = await startHubRuntime({
      configDir: hubDir,
      listen: "127.0.0.1:0",
      env: { AH_API_TOKEN: "t02_tok" },
      withDeviceDaemon: false,
    });
    try {
      const owner = new GatewayClient(rt.url, { token: "t02_tok" });
      const devRes = await pairTestDevice(owner, { id: "t02box", name: "T02Box" });
      saveWorkersJson(devCfgDir, [
        {
          key: "t3",
          name: "T3 Code",
          platform: "t3",
          command: "t3 thread start --wait --json {model_args} {thinking_args} {cwd} -",
          resume_command: "t3 thread send --wait --json {session} -",
          enabled: true,
        },
      ]);

      const runs = [];
      const ensured = [];
      const daemon = new DeviceDaemon({
        configDir: devCfgDir,
        deviceId: "t02box",
        hubUrl: rt.url,
        token: devRes.token,
        homeDir,
        env: { T3CODE_HOME: t3Home },
        platform: "darwin",
        ensureT3ProjectFn: async (_w, projectPath) => {
          ensured.push(projectPath);
          return { ok: true, added: true };
        },
        runner: async (cmd, _stdin, _timeout, cwd) => {
          runs.push({ cmd, cwd });
          return { code: 0, stdout: JSON.stringify({ session_id: `thr_${runs.length}`, result: "ok" }), stderr: "" };
        },
      });
      await daemon.syncNow();

      const t3Agent = rt.store.getAgent("t02box--t3");
      assert.deepEqual(t3Agent.workspaces, ["core-alpha", "my-notes"]);
      assert.equal(t3Agent.workspaces.includes("secret-doc"), false);
      assert.equal(t3Agent.workspaces.some((w) => w.includes("/") || w.includes("\\")), false);

      const t1 = (
        await owner.post("/api/v1/tasks", {
          to: "t02box--t3",
          title: "run-alpha",
          input_text: "hello alpha",
          workspace: "core-alpha",
        })
      ).tasks[0];
      await daemon.executeTask(rt.taskService.claimTaskById(t1.id, { claimant: "t02box--t3" }));

      const t2 = (
        await owner.post("/api/v1/tasks", {
          to: "t02box--t3",
          title: "run-notes",
          input_text: "hello notes",
          workspace: "my-notes",
        })
      ).tasks[0];
      await daemon.executeTask(rt.taskService.claimTaskById(t2.id, { claimant: "t02box--t3" }));

      const expectedA = fs.realpathSync(repoA);
      const expectedB = fs.realpathSync(repoB);
      assert.deepEqual(ensured, [expectedA, expectedB]);
      assert.equal(runs[0].cwd, expectedA);
      assert.ok(runs[0].cmd.includes(expectedA));
      assert.equal(runs[1].cwd, expectedB);
      assert.ok(runs[1].cmd.includes(expectedB));
      assert.equal(rt.store.getTask(t1.id).receipt.data.workspace, "core-alpha");
      assert.equal(rt.store.getTask(t2.id).receipt.data.workspace, "my-notes");
    } finally {
      await rt.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("T03 & T04: 显式空清单关闭暴露不回退 vs 文件不存在平滑回退 workspace_root", async () => {
  const tmpDir = makeTempDir("ah-t3-tf-t03-t04-");
  try {
    const homeDir = path.join(tmpDir, "home");
    const docsProj = path.join(homeDir, "Documents", "doc-proj");
    const customRoot = path.join(tmpDir, "custom-root");
    const customProj = path.join(customRoot, "custom-proj");
    const t3Home = path.join(tmpDir, "t3home");
    const docCfgDir = path.join(tmpDir, "doc-cfg");
    fs.mkdirSync(docsProj, { recursive: true });
    fs.mkdirSync(customProj, { recursive: true });
    fs.mkdirSync(t3Home, { recursive: true });
    fs.mkdirSync(docCfgDir, { recursive: true });
    saveConfigJson(docCfgDir, { mode: "device", deviceId: "d-t03" });
    saveWorkersJson(docCfgDir, [
      { key: "t3", name: "T3", platform: "t3", command: "node -e 1", enabled: true },
    ]);

    const t3Worker = { key: "t3", platform: "t3" };
    const envWithFile = { T3CODE_HOME: t3Home };

    // T04: 文件不存在（absent）-> 平滑回退 ~/Documents / custom workspace_root / "" 关闭
    const absentRes = loadT3TrustedFolders({ homeDir, env: envWithFile, platform: "darwin" });
    assert.equal(absentRes.status, "absent");
    assert.equal(absentRes.active, false);
    assert.deepEqual(listWorkspacesForWorker(t3Worker, { homeDir, env: envWithFile, platform: "darwin" }), ["doc-proj"]);
    assert.deepEqual(
      listWorkspacesForWorker({ ...t3Worker, workspace_root: customRoot }, { homeDir, env: envWithFile, platform: "darwin" }),
      ["custom-proj"]
    );
    assert.deepEqual(
      listWorkspacesForWorker({ ...t3Worker, workspace_root: "" }, { homeDir, env: envWithFile, platform: "darwin" }),
      []
    );
    const absentDocLogs = [];
    const absentCode = await runDoctor({
      configDir: docCfgDir,
      homeDir,
      env: envWithFile,
      platform: "darwin",
      whichFn: () => "/mock/t3",
      probeT3Fn: null,
      io: { log: (m) => absentDocLogs.push(m) },
    });
    assert.equal(absentCode, 0);
    assert.ok(absentDocLogs.some((l) => l.includes("[INFO]") && l.includes("回退 workspace_root")));

    // T03: 显式空清单 {"version":1,"folders":[]} -> 不回退 ~/Documents，Hub 400 invalid_workspace，doctor 输出 [INFO]
    fs.writeFileSync(path.join(t3Home, "trusted-folders.json"), JSON.stringify({ version: 1, folders: [] }), "utf8");
    const emptyRes = loadT3TrustedFolders({ homeDir, env: envWithFile, platform: "darwin" });
    assert.equal(emptyRes.status, "empty_explicit");
    assert.equal(emptyRes.active, true);
    assert.equal(emptyRes.failClosed, false);
    assert.deepEqual(listWorkspacesForWorker(t3Worker, { homeDir, env: envWithFile, platform: "darwin" }), []);
    assert.throws(
      () => resolveWorkspaceDir(t3Worker, "doc-proj", { homeDir, env: envWithFile, platform: "darwin" }),
      (err) => err.statusCode === 400 && err.code === "workspace_unavailable"
    );

    const emptyDocLogs = [];
    const emptyCode = await runDoctor({
      configDir: docCfgDir,
      homeDir,
      env: envWithFile,
      platform: "darwin",
      whichFn: () => "/mock/t3",
      probeT3Fn: null,
      io: { log: (m) => emptyDocLogs.push(m) },
    });
    assert.equal(emptyCode, 0);
    assert.ok(emptyDocLogs.some((l) => l.includes("[INFO]") && l.includes("显式配置为空")));
    assert.equal(emptyDocLogs.some((l) => l.includes("[WARN]") && l.includes("可信文件夹")), false);

    // Hub 派单端返回 400 invalid_workspace (available_workspaces: [])
    const hubDir = path.join(tmpDir, "hub");
    const rt = await startHubRuntime({
      configDir: hubDir,
      listen: "127.0.0.1:0",
      env: { AH_API_TOKEN: "t03_tok" },
      withDeviceDaemon: false,
    });
    try {
      const owner = new GatewayClient(rt.url, { token: "t03_tok" });
      await pairTestDevice(owner, { id: "d3", name: "D3" });
      await owner.post("/api/v1/devices/d3/sync", {
        workers: [{ key: "t3", name: "T3", platform: "t3", workspaces: [], enabled: true }],
      });
      await assert.rejects(
        () => owner.post("/api/v1/tasks", { to: "d3--t3", title: "x", input_text: "hi", workspace: "doc-proj" }),
        (err) => err.status === 400 && err.code === "invalid_workspace" && err.message.includes("T3 可信文件夹清单")
      );
    } finally {
      await rt.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("T05: D6 优先级覆盖 workspace_root（含空串与本机 Hub POST /sync diskWsDisabled 绕过）", async () => {
  const tmpDir = makeTempDir("ah-t3-tf-t05-");
  try {
    const hubDir = path.join(tmpDir, "hub");
    const t3Home = path.join(tmpDir, "t3home");
    const repoDir = path.join(tmpDir, "repos", "alpha");
    const otherRoot = path.join(tmpDir, "other-root");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(path.join(otherRoot, "other-proj"), { recursive: true });
    fs.mkdirSync(t3Home, { recursive: true });
    fs.mkdirSync(hubDir, { recursive: true });

    fs.writeFileSync(
      path.join(t3Home, "trusted-folders.json"),
      JSON.stringify({ version: 1, folders: [{ name: "alpha-trusted", path: repoDir }] }),
      "utf8"
    );

    const env = { AH_API_TOKEN: "t05_tok", T3CODE_HOME: t3Home };
    // 1) 单函数级别忽略 workspace_root: "" 和 workspace_root: "/other/dir"
    assert.deepEqual(
      listWorkspacesForWorker({ key: "t3", platform: "t3", workspace_root: "" }, { env, platform: "darwin" }),
      ["alpha-trusted"]
    );
    assert.deepEqual(
      listWorkspacesForWorker({ key: "t3", platform: "t3", workspace_root: otherRoot }, { env, platform: "darwin" }),
      ["alpha-trusted"]
    );
    assert.equal(
      resolveWorkspaceDir({ key: "t3", platform: "t3", workspace_root: "" }, "alpha-trusted", { env, platform: "darwin" }),
      fs.realpathSync(repoDir)
    );

    // 2) 本机 Hub 运行时：workers.json 中 t3 配了 workspace_root: ""，POST /api/v1/devices/:hubId/sync 不得被 diskWsDisabled 清空，也不得采信请求体伪造workspaces
    saveConfigJson(hubDir, { mode: "hub", deviceId: "local-hub-t05", listen: "127.0.0.1:0" });
    saveWorkersJson(hubDir, [
      {
        key: "t3",
        name: "T3 Code",
        platform: "t3",
        command: "t3 thread start {cwd} -",
        workspace_root: "",
        enabled: true,
      },
    ]);

    const rt = await startHubRuntime({
      configDir: hubDir,
      listen: "127.0.0.1:0",
      env,
      withDeviceDaemon: true,
    });
    try {
      const owner = new GatewayClient(rt.url, { token: "t05_tok" });
      // 即使同步请求体故意传入空或伪造列表，本机 Hub 路由应绕过 diskWsDisabled 并直读磁盘可信清单
      const syncRes = await owner.post("/api/v1/devices/local-hub-t05/sync", {
        workers: [{ key: "t3", workspaces: ["forged-ws"] }],
      });
      const t3Agent = syncRes.agents.find((a) => a.worker_key === "t3");
      assert.deepEqual(t3Agent.workspaces, [], "T3 可信清单不能替代本机授权");
      assert.equal(t3Agent.enabled, false);
    } finally {
      await rt.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("T06 & T07 & T08: 文件损坏/schema非法/不可读/坏软链/全量过滤为空 -> fail-closed (D4) 与双出口强告警", async () => {
  const tmpDir = makeTempDir("ah-t3-tf-t06-t08-");
  try {
    const homeDir = path.join(tmpDir, "home");
    const docsProj = path.join(homeDir, "Documents", "must-not-fallback");
    const docCfgDir = path.join(tmpDir, "doc-cfg");
    fs.mkdirSync(docsProj, { recursive: true });
    fs.mkdirSync(docCfgDir, { recursive: true });
    saveConfigJson(docCfgDir, { mode: "device", deviceId: "d-t06" });
    saveWorkersJson(docCfgDir, [{ key: "t3", name: "T3", platform: "t3", command: "node -e 1", enabled: true }]);

    const t3Worker = { key: "t3", platform: "t3" };

    // T06: 8 种坏文件（前 7 种用真实磁盘文件；第 8 种含目录及 > 1 MiB）
    const badPayloads = [
      { label: "broken-json", raw: "{bad" },
      { label: "empty-0byte", raw: "" },
      { label: "utf8-bom", raw: "\uFEFF" + JSON.stringify({ version: 1, folders: [] }) },
      { label: "top-array", raw: "[]" },
      { label: "missing-version", raw: JSON.stringify({ folders: [] }) },
      { label: "bad-version-num", raw: JSON.stringify({ version: 2, folders: [] }) },
      { label: "bad-version-str", raw: JSON.stringify({ version: "1", folders: [] }) },
      { label: "missing-folders", raw: JSON.stringify({ version: 1 }) },
      { label: "folders-not-array", raw: JSON.stringify({ version: 1, folders: {} }) },
    ];

    for (const [idx, item] of badPayloads.entries()) {
      const t3Home = path.join(tmpDir, `bad-${idx}-${item.label}`);
      fs.mkdirSync(t3Home, { recursive: true });
      fs.writeFileSync(path.join(t3Home, "trusted-folders.json"), item.raw, "utf8");
      const env = { T3CODE_HOME: t3Home };

      const res = loadT3TrustedFolders({ homeDir, env, platform: "darwin" });
      assert.equal(res.status, "error", `${item.label} 应进入 error`);
      assert.equal(res.failClosed, true);
      assert.deepEqual(listWorkspacesForWorker(t3Worker, { homeDir, env, platform: "darwin" }), []);
      assert.throws(
        () => resolveWorkspaceDir(t3Worker, "must-not-fallback", { homeDir, env, platform: "darwin" }),
        (err) => err.statusCode === 400 && err.code === "workspace_unavailable"
      );

      const docLogs = [];
      const rc = await runDoctor({
        configDir: docCfgDir,
        homeDir,
        env,
        platform: "darwin",
        whichFn: () => "/mock/t3",
        probeT3Fn: null,
        io: { log: (m) => docLogs.push(m) },
      });
      assert.equal(rc, 0);
      assert.ok(docLogs.some((l) => l.includes("[WARN]") && l.includes("fail-closed")), `${item.label} doctor 应强告警`);
    }

    // 第 8 种（1）：trusted-folders.json 本身是目录
    const dirT3Home = path.join(tmpDir, "bad-is-dir");
    fs.mkdirSync(path.join(dirT3Home, "trusted-folders.json"), { recursive: true });
    assert.equal(loadT3TrustedFolders({ homeDir, env: { T3CODE_HOME: dirT3Home }, platform: "darwin" }).status, "error");

    // 第 8 种（2）：文件超过 1 MiB（通过 fsImpl 模拟）
    const oversizedFs = makeFakeFs({
      files: new Map([["/t3/trusted-folders.json", "{}"]]),
      fileSizes: new Map([["/t3/trusted-folders.json", MAX_TRUSTED_FOLDERS_FILE_BYTES + 1]]),
    });
    const oversizedRes = loadT3TrustedFolders({
      homeDir,
      env: { T3CODE_HOME: "/t3" },
      platform: "darwin",
      fsImpl: oversizedFs,
    });
    assert.equal(oversizedRes.status, "error");
    assert.equal(oversizedRes.failClosed, true);

    // T07（1）：不可读 EACCES（虚拟 fsImpl 覆盖跨平台 CI + 非 root 真盘 chmod 000）
    const eaccesFs = makeFakeFs({
      files: new Map([["/t3-eacces/trusted-folders.json", JSON.stringify({ version: 1, folders: [] })]]),
      readErrors: new Map([["/t3-eacces/trusted-folders.json", "EACCES"]]),
    });
    const eaccesRes = loadT3TrustedFolders({
      homeDir,
      env: { T3CODE_HOME: "/t3-eacces" },
      platform: "darwin",
      fsImpl: eaccesFs,
    });
    assert.equal(eaccesRes.status, "error");
    assert.equal(eaccesRes.failClosed, true);
    assert.deepEqual(listWorkspacesForWorker(t3Worker, { homeDir, env: { T3CODE_HOME: "/t3-eacces" }, platform: "darwin", fsImpl: eaccesFs }), []);

    if (process.platform !== "win32" && (typeof process.getuid !== "function" || process.getuid() !== 0)) {
      const chmodHome = path.join(tmpDir, "chmod-000");
      const chmodFile = path.join(chmodHome, "trusted-folders.json");
      fs.mkdirSync(chmodHome, { recursive: true });
      fs.writeFileSync(chmodFile, JSON.stringify({ version: 1, folders: [] }), "utf8");
      fs.chmodSync(chmodFile, 0o000);
      try {
        const realEacces = loadT3TrustedFolders({ homeDir, env: { T3CODE_HOME: chmodHome }, platform: "darwin" });
        assert.equal(realEacces.status, "error");
        assert.equal(realEacces.failClosed, true);
      } finally {
        fs.chmodSync(chmodFile, 0o600);
      }
    }

    // T07（2）：trusted-folders.json 本身是悬空坏符号链接
    const badLinkHome = path.join(tmpDir, "bad-link-file");
    fs.mkdirSync(badLinkHome, { recursive: true });
    fs.symlinkSync(path.join(tmpDir, "never-existed.json"), path.join(badLinkHome, "trusted-folders.json"));
    const badLinkRes = loadT3TrustedFolders({ homeDir, env: { T3CODE_HOME: badLinkHome }, platform: "darwin" });
    assert.equal(badLinkRes.status, "error");
    assert.equal(badLinkRes.failClosed, true);
    assert.deepEqual(listWorkspacesForWorker(t3Worker, { homeDir, env: { T3CODE_HOME: badLinkHome }, platform: "darwin" }), []);

    // T08：非空清单全量过滤为空 -> status="all_filtered_empty", failClosed=true, 不回退
    const allFilteredHome = path.join(tmpDir, "all-filtered");
    fs.mkdirSync(allFilteredHome, { recursive: true });
    fs.writeFileSync(
      path.join(allFilteredHome, "trusted-folders.json"),
      JSON.stringify({
        version: 1,
        folders: [
          { name: "missing-dir", path: path.join(tmpDir, "nope") },
          { name: "rel-dir", path: "./relative" },
        ],
      }),
      "utf8"
    );
    const afRes = loadT3TrustedFolders({ homeDir, env: { T3CODE_HOME: allFilteredHome }, platform: "darwin" });
    assert.equal(afRes.status, "all_filtered_empty");
    assert.equal(afRes.failClosed, true);
    assert.equal(afRes.rawCount, 2);
    assert.equal(afRes.warnings.length, 2);
    assert.deepEqual(listWorkspacesForWorker(t3Worker, { homeDir, env: { T3CODE_HOME: allFilteredHome }, platform: "darwin" }), []);

    const afDocLogs = [];
    await runDoctor({
      configDir: docCfgDir,
      homeDir,
      env: { T3CODE_HOME: allFilteredHome },
      platform: "darwin",
      whichFn: () => "/mock/t3",
      probeT3Fn: null,
      io: { log: (m) => afDocLogs.push(m) },
    });
    assert.ok(afDocLogs.some((l) => l.includes("[WARN]") && l.includes("全部被过滤")));
    assert.ok(afDocLogs.some((l) => l.includes("[WARN]") && l.includes("path_not_found")));
    assert.ok(afDocLogs.some((l) => l.includes("[WARN]") && l.includes("relative_path_forbidden")));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("T09 & T10 & T11 & T12: 别名必填/非法名、大小写重名全跳过、path 禁用相对/环境变量、末端软链（含尾斜杠陷阱）与祖先软链兼容", () => {
  const tmpDir = makeTempDir("ah-t3-tf-rules-");
  try {
    const homeDir = path.join(tmpDir, "home");
    const validDir1 = path.join(tmpDir, "dirs", "d1");
    const validDir2 = path.join(tmpDir, "dirs", "d2");
    const validDir3 = path.join(tmpDir, "dirs", "d3");
    const homeSubDir = path.join(homeDir, "sub", "proj");
    const outsideDir = path.join(tmpDir, "outside");
    const regularFile = path.join(tmpDir, "plain.txt");
    const parentTarget = path.join(tmpDir, "real-parent");
    const childInParent = path.join(parentTarget, "real-child");
    const parentLink = path.join(tmpDir, "parent-link");

    fs.mkdirSync(validDir1, { recursive: true });
    fs.mkdirSync(validDir2, { recursive: true });
    fs.mkdirSync(validDir3, { recursive: true });
    fs.mkdirSync(homeSubDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(childInParent, { recursive: true });
    fs.writeFileSync(regularFile, "file", "utf8");
    fs.symlinkSync(outsideDir, path.join(tmpDir, "link-valid"), "dir");
    fs.symlinkSync(path.join(tmpDir, "no-such-target"), path.join(tmpDir, "link-dangling"), "dir");
    fs.symlinkSync(parentTarget, parentLink, "dir");

    // T09: name 必填与 validateWorkspaceName 复用
    const t09Home = path.join(tmpDir, "t09");
    fs.mkdirSync(t09Home, { recursive: true });
    fs.writeFileSync(
      path.join(t09Home, "trusted-folders.json"),
      JSON.stringify({
        version: 1,
        folders: [
          "not-an-object",
          { path: validDir1 },
          { name: "", path: validDir1 },
          { name: 123, path: validDir1 },
          { name: " lead", path: validDir1 },
          { name: "trail ", path: validDir1 },
          { name: ".hidden", path: validDir1 },
          { name: "a..b", path: validDir1 },
          { name: "a/b", path: validDir1 },
          { name: "a\\b", path: validDir1 },
          { name: "C:foo", path: validDir1 },
          { name: "x".repeat(129), path: validDir1 },
          { name: "line\nbreak", path: validDir1 },
          { name: "zw\u200bspace", path: validDir1 },
          { name: "good-one", path: validDir1 },
        ],
      }),
      "utf8"
    );
    const t09 = loadT3TrustedFolders({ homeDir, env: { T3CODE_HOME: t09Home }, platform: "darwin" });
    assert.equal(t09.status, "ok");
    assert.deepEqual(t09.workspaces, ["good-one"]);
    assert.equal(t09.warnings.length, 14);
    assert.ok(t09.warnings.some((w) => w.code === "invalid_entry"));
    assert.ok(t09.warnings.some((w) => w.code === "missing_name"));
    assert.ok(t09.warnings.some((w) => w.code === "invalid_name"));

    // T10: 大小写不敏感重名 + 同名项全部跳过（包含有效+缺失混合对）
    const t10Home = path.join(tmpDir, "t10");
    fs.mkdirSync(t10Home, { recursive: true });
    fs.writeFileSync(
      path.join(t10Home, "trusted-folders.json"),
      JSON.stringify({
        version: 1,
        folders: [
          { name: "MyApp", path: validDir1 },
          { name: "myapp", path: validDir2 },
          { name: "Dup", path: validDir1 },
          { name: "dup", path: path.join(tmpDir, "does-not-exist") },
          { name: "ok", path: validDir3 },
        ],
      }),
      "utf8"
    );
    const t10Env = { T3CODE_HOME: t10Home };
    const t10 = loadT3TrustedFolders({ homeDir, env: t10Env, platform: "darwin" });
    assert.equal(t10.status, "ok");
    assert.deepEqual(t10.workspaces, ["ok"]);
    const dupWarnings = t10.warnings.filter((w) => w.code === "duplicate_name");
    assert.equal(dupWarnings.length, 4);
    assert.throws(
      () => resolveWorkspaceDir({ key: "t3", platform: "t3" }, "MyApp", { homeDir, env: t10Env, platform: "darwin" }),
      (err) => err.statusCode === 400 && err.code === "workspace_unavailable"
    );

    // T11: path 相对路径与环境变量禁止（POSIX + Windows 虚拟校验）
    const t11Home = path.join(tmpDir, "t11");
    fs.mkdirSync(t11Home, { recursive: true });
    fs.writeFileSync(
      path.join(t11Home, "trusted-folders.json"),
      JSON.stringify({
        version: 1,
        folders: [
          { name: "rel1", path: "./rel" },
          { name: "rel2", path: "../rel" },
          { name: "rel3", path: "rel/dir" },
          { name: "rel4", path: "~/../escape" },
          { name: "rel5", path: "/abs/../escape" },
          { name: "tilde1", path: "~" },
          { name: "tilde2", path: "~nobody/dir" },
          { name: "env1", path: "$HOME/proj" },
          { name: "env2", path: "${HOME}/proj" },
          { name: "env3", path: "/Users/$USER/proj" },
          { name: "env4", path: "%USERPROFILE%\\proj" },
          { name: "tilde-ok", path: "~/sub/proj" },
        ],
      }),
      "utf8"
    );
    const t11 = loadT3TrustedFolders({ homeDir, env: { T3CODE_HOME: t11Home }, platform: "darwin" });
    assert.equal(t11.status, "ok");
    assert.deepEqual(t11.workspaces, ["tilde-ok"]);
    assert.equal(t11.entries.get("tilde-ok").realPath, fs.realpathSync(homeSubDir));
    assert.equal(t11.warnings.filter((w) => w.code === "relative_path_forbidden").length, 7);
    assert.equal(t11.warnings.filter((w) => w.code === "env_var_forbidden").length, 4);

    // Windows 规则：拒绝 C:rel、\rootrel、/posix；接受 C:/proj 与 ~\sub
    const winFs = makeFakeFs({
      dirs: new Set(["C:\\proj", "C:\\Users\\Bob\\sub"]),
      files: new Map([
        [
          "C:\\Users\\Bob\\.t3\\trusted-folders.json",
          JSON.stringify({
            version: 1,
            folders: [
              { name: "bad-drive-rel", path: "C:rel" },
              { name: "bad-root-rel", path: "\\rootrel" },
              { name: "bad-posix", path: "/posix" },
              { name: "bad-env", path: "%USERPROFILE%\\sub" },
              { name: "win-abs", path: "C:/proj/" },
              { name: "win-tilde", path: "~\\sub" },
            ],
          }),
        ],
      ]),
    });
    const winRes = loadT3TrustedFolders({
      homeDir: "C:\\Users\\Bob",
      env: {},
      platform: "win32",
      fsImpl: winFs,
    });
    assert.equal(winRes.status, "ok");
    assert.deepEqual(winRes.workspaces, ["win-abs", "win-tilde"]);
    assert.equal(winRes.warnings.filter((w) => w.code === "relative_path_forbidden").length, 3);
    assert.equal(winRes.warnings.filter((w) => w.code === "env_var_forbidden").length, 1);

    // 真实 fs 下即使注入跨平台 platform 参数，路径校验与解析仍跟随宿主机（仅虚拟 fsImpl 跟随注入 platform）
    const oppositePlatform = process.platform === "win32" ? "darwin" : "win32";
    const hostFollowRes = loadT3TrustedFolders({
      homeDir,
      env: { T3CODE_HOME: t11Home },
      platform: oppositePlatform,
    });
    assert.equal(hostFollowRes.status, "ok");
    assert.deepEqual(hostFollowRes.workspaces, ["tilde-ok"]);
    assert.equal(hostFollowRes.entries.get("tilde-ok").realPath, fs.realpathSync(homeSubDir));
    assert.equal(isT3TrustedFoldersPresent({ homeDir, env: { T3CODE_HOME: t11Home }, platform: oppositePlatform }), true);

    // T12: 末端软链拦截（含尾斜杠 /link-valid/ 绕过陷阱）、坏链、普通文件 vs 祖先软链兼容
    const t12Home = path.join(tmpDir, "t12");
    fs.mkdirSync(t12Home, { recursive: true });
    fs.writeFileSync(
      path.join(t12Home, "trusted-folders.json"),
      JSON.stringify({
        version: 1,
        folders: [
          { name: "sym-bare", path: path.join(tmpDir, "link-valid") },
          { name: "sym-slash", path: path.join(tmpDir, "link-valid") + "/" },
          { name: "sym-dangling", path: path.join(tmpDir, "link-dangling") },
          { name: "not-a-dir", path: regularFile },
          { name: "missing-target", path: path.join(tmpDir, "absent-dir") },
          { name: "ancestor-sym-ok", path: path.join(parentLink, "real-child") + "/" },
        ],
      }),
      "utf8"
    );
    const t12Env = { T3CODE_HOME: t12Home };
    const t12 = loadT3TrustedFolders({ homeDir, env: t12Env, platform: "darwin" });
    assert.equal(t12.status, "ok");
    assert.deepEqual(t12.workspaces, ["ancestor-sym-ok"]);
    assert.equal(t12.entries.get("ancestor-sym-ok").realPath, fs.realpathSync(childInParent));
    assert.equal(t12.warnings.filter((w) => w.code === "trailing_symlink_forbidden").length, 3);
    assert.equal(t12.warnings.filter((w) => w.code === "path_not_directory").length, 1);
    assert.equal(t12.warnings.filter((w) => w.code === "path_not_found").length, 1);
    assert.throws(
      () => resolveWorkspaceDir({ key: "t3", platform: "t3" }, "sym-slash", { homeDir, env: t12Env, platform: "darwin" }),
      (err) => err.statusCode === 400 && err.code === "workspace_escape_forbidden"
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("T13: 执行期 TOCTOU 对抗（目录调包为软链/删除/清单损坏，不跑 runner 且远端脱敏、本地有告警）", async () => {
  const tmpDir = makeTempDir("ah-t3-tf-t13-");
  try {
    const devCfgDir = path.join(tmpDir, "dev");
    const homeDir = path.join(tmpDir, "home");
    const t3Home = path.join(tmpDir, "t3home");
    const projDir = path.join(tmpDir, "proj");
    const evilDir = path.join(tmpDir, "evil-outside");
    fs.mkdirSync(devCfgDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(t3Home, { recursive: true });
    fs.mkdirSync(projDir, { recursive: true });
    fs.mkdirSync(evilDir, { recursive: true });

    const tfPath = path.join(t3Home, "trusted-folders.json");
    fs.writeFileSync(tfPath, JSON.stringify({ version: 1, folders: [{ name: "proj", path: projDir }] }), "utf8");
    saveWorkersJson(devCfgDir, [
      { key: "t3", name: "T3", platform: "t3", command: "t3 thread start {cwd} -", enabled: true },
    ]);

    const warns = [];
    const failedCalls = [];
    let runnerCalls = 0;
    let ensureCalls = 0;
    const daemon = new DeviceDaemon({
      configDir: devCfgDir,
      deviceId: "dev13",
      hubUrl: "http://127.0.0.1:9",
      token: "tok",
      homeDir,
      env: { T3CODE_HOME: t3Home },
      platform: "darwin",
      logger: { info() {}, warn: (m) => warns.push(String(m)), error() {} },
      client: {
        async syncDevice() { return { ok: true }; },
        async heartbeat() { return { ok: true }; },
        async fail(id, body) { failedCalls.push({ id, body }); },
      },
      ensureT3ProjectFn: async () => {
        ensureCalls += 1;
        return { ok: true };
      },
      runner: async () => {
        runnerCalls += 1;
        return { code: 0, stdout: "{}", stderr: "" };
      },
    });
    await daemon.syncNow();

    // 1) 同步后、执行前把真实目录替换为指向外部目录的符号链接
    fs.rmSync(projDir, { recursive: true, force: true });
    fs.symlinkSync(evilDir, projDir, "dir");

    await daemon.executeTask({
      id: "tsk_toctou_sym",
      context_id: "ctx_13",
      to_agent_id: "dev13--t3",
      workspace: "proj",
      input_text: "run",
      messages: [],
    });
    assert.equal(runnerCalls, 0);
    assert.equal(ensureCalls, 0);
    assert.equal(failedCalls.length, 1);
    assert.match(failedCalls[0].body.error, /符号链接/);
    assert.equal(failedCalls[0].body.error.includes(tmpDir), false, "远端 fail 消息严禁泄漏本机完整路径");
    assert.ok(warns.some((w) => w.includes("tsk_toctou_sym") && w.includes(projDir)), "本地 daemon 日志应保留本机诊断详情");

    // 2) 清单被篡改为损坏 JSON 后再次执行 -> fail-closed 拦截
    fs.writeFileSync(tfPath, "{corrupted", "utf8");
    await daemon.executeTask({
      id: "tsk_toctou_badjson",
      context_id: "ctx_13b",
      to_agent_id: "dev13--t3",
      workspace: "proj",
      input_text: "run",
      messages: [],
    });
    assert.equal(runnerCalls, 0);
    assert.equal(ensureCalls, 0);
    assert.equal(failedCalls.length, 2);
    assert.match(failedCalls[1].body.error, /fail-closed/);
    assert.equal(failedCalls[1].body.error.includes(t3Home), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("T14 & T15 & T16: 热监听与日志去重、200 上限截断、同别名改指目录会话隔离", async () => {
  const tmpDir = makeTempDir("ah-t3-tf-t14-t16-");
  try {
    // T14: 热监听签名变化（无->有->编辑->权限/坏软链->删除）与日志去重 + 恢复 INFO
    const devCfgDir = path.join(tmpDir, "dev14");
    const homeDir = path.join(tmpDir, "home14");
    const docsDir = path.join(homeDir, "Documents");
    const t3Home = path.join(tmpDir, "t3home14");
    const dirA = path.join(tmpDir, "repo-a");
    const dirB = path.join(tmpDir, "repo-b");
    fs.mkdirSync(devCfgDir, { recursive: true });
    fs.mkdirSync(path.join(docsDir, "fallback-doc"), { recursive: true });
    fs.mkdirSync(t3Home, { recursive: true });
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    saveWorkersJson(devCfgDir, [
      { key: "t3", name: "T3", platform: "t3", command: "t3 thread start {cwd} -", resume_command: "t3 thread send {session} -", enabled: true },
    ]);

    const syncedPayloads = [];
    const logs = { info: [], warn: [] };
    const daemon = new DeviceDaemon({
      configDir: devCfgDir,
      deviceId: "dev14",
      hubUrl: "http://127.0.0.1:9",
      token: "tok",
      homeDir,
      env: { T3CODE_HOME: t3Home },
      platform: "darwin",
      logger: {
        info: (m) => logs.info.push(String(m)),
        warn: (m) => logs.warn.push(String(m)),
        error() {},
      },
      client: {
        async syncDevice(_id, payload) {
          syncedPayloads.push(payload);
          return { ok: true };
        },
        async heartbeat(id, opts) {
          if (opts?.verifyOnly) return verifiedClaim(id);
          return { ok: true };
        },
        async complete() {},
        async fail() {},
      },
      runner: async () => ({ code: 0, stdout: "{}", stderr: "" }),
    });

    await daemon.syncNow();
    assert.deepEqual(syncedPayloads.at(-1)[0].workspaces, ["fallback-doc"]);

    // 1) 创建含 1 个坏项 + 1 个好项的文件 -> _flushLocalConfigChanges 感知并同步，重复 syncNow 不刷屏
    const tfPath = path.join(t3Home, "trusted-folders.json");
    fs.writeFileSync(
      tfPath,
      JSON.stringify({
        version: 1,
        folders: [
          { name: "alpha", path: dirA },
          { name: "bad-rel", path: "./bad" },
        ],
      }),
      "utf8"
    );
    const changed1 = await daemon._flushLocalConfigChanges();
    assert.equal(changed1, true);
    assert.deepEqual(syncedPayloads.at(-1)[0].workspaces, ["alpha"]);
    const warnCount1 = logs.warn.filter((w) => w.includes("跳过 1 条")).length;
    assert.equal(warnCount1, 1);

    await daemon.syncNow();
    await daemon.syncNow();
    assert.equal(logs.warn.filter((w) => w.includes("跳过 1 条")).length, 1, "告警未变化时不得重复刷屏");

    // 2) 修复为纯好项 -> 签名变化触发同步并打恢复 INFO
    fs.writeFileSync(tfPath, JSON.stringify({ version: 1, folders: [{ name: "alpha", path: dirA }, { name: "beta", path: dirB }] }), "utf8");
    const changed2 = await daemon._flushLocalConfigChanges();
    assert.equal(changed2, true);
    assert.deepEqual(syncedPayloads.at(-1)[0].workspaces, ["alpha", "beta"]);
    assert.ok(logs.info.some((m) => m.includes("已恢复正常")));

    // 3) 替换为坏软链 -> 签名变化触发同步并 fail-closed + 强告警
    fs.rmSync(tfPath, { force: true });
    fs.symlinkSync(path.join(tmpDir, "missing-tf.json"), tfPath);
    const changed3 = await daemon._flushLocalConfigChanges();
    assert.equal(changed3, true);
    assert.deepEqual(syncedPayloads.at(-1)[0].workspaces, []);
    assert.ok(logs.warn.some((w) => w.includes("[强告警]") && w.includes("fail-closed")));

    // 4) 删除文件 -> 签名变化回退 workspace_root 并打回退 INFO
    fs.rmSync(tfPath, { force: true });
    const changed4 = await daemon._flushLocalConfigChanges();
    assert.equal(changed4, true);
    assert.deepEqual(syncedPayloads.at(-1)[0].workspaces, ["fallback-doc"]);
    assert.ok(logs.info.some((m) => m.includes("已回退 workspace_root")));

    // T15: 205 个有效条目 -> 截断前 200 项，第 201 项执行期同样被拒
    const manyDirs = new Set();
    const manyFolders = [];
    for (let i = 0; i < 205; i++) {
      const name = `ws-${String(i).padStart(3, "0")}`;
      const p = `/virtual/repos/${name}`;
      manyDirs.add(p);
      manyFolders.push({ name, path: p });
    }
    const manyFs = makeFakeFs({
      dirs: manyDirs,
      files: new Map([["/virtual/t3/trusted-folders.json", JSON.stringify({ version: 1, folders: manyFolders })]]),
    });
    const manyRes = loadT3TrustedFolders({ homeDir, env: { T3CODE_HOME: "/virtual/t3" }, platform: "darwin", fsImpl: manyFs });
    assert.equal(manyRes.status, "ok");
    assert.equal(manyRes.workspaces.length, 200);
    assert.equal(manyRes.workspaces[0], "ws-000");
    assert.equal(manyRes.workspaces[199], "ws-199");
    assert.ok(manyRes.warnings.some((w) => w.code === "workspaces_truncated"));
    assert.throws(
      () => resolveWorkspaceDir({ key: "t3", platform: "t3" }, "ws-200", { homeDir, env: { T3CODE_HOME: "/virtual/t3" }, platform: "darwin", fsImpl: manyFs }),
      (err) => err.statusCode === 400 && err.code === "workspace_not_found"
    );

    // T16: 别名重指向新目录时自动隔离旧会话，不复用旧 thread，并重新触发 ensureT3ProjectFn(dirB)
    const t16CfgDir = path.join(tmpDir, "dev16");
    const t16T3Home = path.join(tmpDir, "t3home16");
    fs.mkdirSync(t16CfgDir, { recursive: true });
    fs.mkdirSync(t16T3Home, { recursive: true });
    saveWorkersJson(t16CfgDir, [
      {
        key: "t3",
        name: "T3",
        platform: "t3",
        command: "t3 thread start {cwd} -",
        resume_command: "t3 thread send {session} -",
        enabled: true,
      },
    ]);
    const t16Tf = path.join(t16T3Home, "trusted-folders.json");
    fs.writeFileSync(t16Tf, JSON.stringify({ version: 1, folders: [{ name: "proj", path: dirA }] }), "utf8");

    const t16Runs = [];
    const t16Ensured = [];
    const t16Completes = [];
    let t16Seq = 0;
    const t16Daemon = new DeviceDaemon({
      configDir: t16CfgDir,
      deviceId: "dev16",
      hubUrl: "http://127.0.0.1:9",
      token: "tok",
      homeDir,
      env: { T3CODE_HOME: t16T3Home },
      platform: "darwin",
      client: {
        async syncDevice() { return { ok: true }; },
        async heartbeat(id, opts) {
          if (opts?.verifyOnly) return verifiedClaim(id);
          return { ok: true };
        },
        async complete(id, body) { t16Completes.push({ id, body }); },
        async fail() {},
      },
      ensureT3ProjectFn: async (_w, projectPath) => {
        t16Ensured.push(projectPath);
        return { ok: true, added: true };
      },
      runner: async (cmd, _stdin, _timeout, cwd) => {
        t16Seq += 1;
        t16Runs.push({ cmd, cwd });
        return { code: 0, stdout: JSON.stringify({ session_id: `thr_16_${t16Seq}`, result: "ok" }), stderr: "" };
      },
    });
    await t16Daemon._loadWorkersIfChanged();
    await t16Daemon.executeTask({
      claim_token: "clm_fixture",
      id: "tsk_16_1",
      context_id: "ctx_16",
      to_agent_id: "dev16--t3",
      workspace: "proj",
      input_text: "first",
      messages: [],
    });
    assert.equal(t16Runs[0].cwd, fs.realpathSync(dirA));
    assert.match(t16Runs[0].cmd, /thread start/);
    assert.equal(t16Daemon.sessionStore.get("ctx_16", "t3").workspace_dir, fs.realpathSync(dirA));

    // 将同一别名 "proj" 重指向 dirB
    fs.writeFileSync(t16Tf, JSON.stringify({ version: 1, folders: [{ name: "proj", path: dirB }] }), "utf8");
    await t16Daemon.executeTask({
      claim_token: "clm_fixture",
      id: "tsk_16_2",
      context_id: "ctx_16",
      to_agent_id: "dev16--t3",
      workspace: "proj",
      input_text: "second",
      messages: [],
    });
    assert.equal(t16Runs[1].cwd, fs.realpathSync(dirB));
    assert.match(t16Runs[1].cmd, /thread start/, "别名重指向不同目录时严禁复用旧 session");
    assert.equal(t16Runs[1].cmd.includes("thr_16_1"), false);
    assert.deepEqual(t16Ensured, [fs.realpathSync(dirA), fs.realpathSync(dirB)]);
    assert.equal(t16Completes[1].body.data.workspace, "proj");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("T17 & T18: 非 T3 CLI 零影响与 EXEC_CONTROL_KEYS 400 回归 + ah doctor 全状态输出验证", async () => {
  const tmpDir = makeTempDir("ah-t3-tf-t17-t18-");
  try {
    const homeDir = path.join(tmpDir, "home");
    const docsDir = path.join(homeDir, "Documents");
    const docRepo = path.join(docsDir, "claude-doc-proj");
    const t3Repo = path.join(tmpDir, "t3-only-repo");
    const t3Home = path.join(tmpDir, "t3home");
    fs.mkdirSync(docRepo, { recursive: true });
    fs.mkdirSync(t3Repo, { recursive: true });
    fs.mkdirSync(t3Home, { recursive: true });

    const env = { T3CODE_HOME: t3Home };
    const claudeWorker = { key: "claude", platform: "claude-code" };
    const codexWorker = { key: "codex", platform: "codex" };
    const t3Worker = { key: "t3", platform: "t3", workspace_root: docsDir };

    // T17(1): 无论 trusted-folders.json 为有效 / 显式空 / 损坏，非 T3 Worker 始终走 workspace_root
    for (const content of [
      JSON.stringify({ version: 1, folders: [{ name: "t3-alias", path: t3Repo }] }),
      JSON.stringify({ version: 1, folders: [] }),
      "{broken",
    ]) {
      fs.writeFileSync(path.join(t3Home, "trusted-folders.json"), content, "utf8");
      assert.deepEqual(listWorkspacesForWorker(claudeWorker, { homeDir, env, platform: "darwin" }), ["claude-doc-proj"]);
      assert.deepEqual(listWorkspacesForWorker({ ...codexWorker, workspace_root: "" }, { homeDir, env, platform: "darwin" }), []);
      assert.equal(
        resolveWorkspaceDir(claudeWorker, "claude-doc-proj", { homeDir, env, platform: "darwin" }),
        fs.realpathSync(docRepo)
      );
    }

    // T17(2): EXEC_CONTROL_KEYS HTTP 400 回归
    const hubDir = path.join(tmpDir, "hub");
    const rt = await startHubRuntime({
      configDir: hubDir,
      listen: "127.0.0.1:0",
      env: { AH_API_TOKEN: "t17_tok" },
      withDeviceDaemon: false,
    });
    try {
      const owner = new GatewayClient(rt.url, { token: "t17_tok" });
      await pairTestDevice(owner, { id: "d17", name: "D17" });
      await owner.post("/api/v1/devices/d17/sync", {
        workers: [{ key: "t3", name: "T3", platform: "t3", workspaces: ["t3-alias"], enabled: true }],
      });
      for (const badKey of ["cwd", "workdir"]) {
        await assert.rejects(
          () =>
            owner.post("/api/v1/tasks", {
              to: "d17--t3",
              title: `bad-${badKey}`,
              input_text: "hi",
              workspace: "t3-alias",
              params: { [badKey]: "/etc" },
            }),
          (err) => err.status === 400 && err.code === "exec_control_key_forbidden"
        );
      }
    } finally {
      await rt.stop();
    }

    // T18: ah doctor 全状态输出验证（clean ok / partial ok + workspace_root 覆盖 / disabled / no-t3）
    const docCfgDir = path.join(tmpDir, "doc18");
    fs.mkdirSync(docCfgDir, { recursive: true });
    saveConfigJson(docCfgDir, { mode: "device", deviceId: "doc18" });

    // 无启用 T3 Worker 时不得误报 T3 可信文件夹检查
    saveWorkersJson(docCfgDir, [
      { key: "claude", name: "Claude", platform: "claude-code", command: "node -e 1", enabled: true },
      { key: "t3", name: "T3", platform: "t3", command: "node -e 1", enabled: false },
    ]);
    const noT3Logs = [];
    const noT3Rc = await runDoctor({
      configDir: docCfgDir,
      homeDir,
      env,
      platform: "darwin",
      whichFn: () => "/mock/bin",
      probeT3Fn: null,
      io: { log: (m) => noT3Logs.push(m) },
    });
    assert.equal(noT3Rc, 0);
    assert.equal(noT3Logs.some((l) => l.includes("T3 可信文件夹")), false);

    // 启用带 workspace_root 的 T3 Worker，分别验证 clean ok 与 partial ok
    saveWorkersJson(docCfgDir, [t3Worker]);
    const tfPath = path.join(t3Home, "trusted-folders.json");

    fs.writeFileSync(tfPath, JSON.stringify({ version: 1, folders: [{ name: "t3-alias", path: t3Repo }] }), "utf8");
    const cleanOkLogs = [];
    const cleanOkRc = await runDoctor({
      configDir: docCfgDir,
      homeDir,
      env,
      platform: "darwin",
      whichFn: () => "/mock/t3",
      probeT3Fn: null,
      io: { log: (m) => cleanOkLogs.push(m) },
    });
    assert.equal(cleanOkRc, 0);
    assert.ok(cleanOkLogs.some((l) => l.includes("[OK]") && l.includes("T3 可信文件夹清单正常") && l.includes("已加载 1 个工作区")));
    assert.ok(cleanOkLogs.some((l) => l.includes("[INFO]") && l.includes("workspace_root 配置已被 T3 可信文件夹清单覆盖忽略")));

    fs.writeFileSync(
      tfPath,
      JSON.stringify({
        version: 1,
        folders: [
          { name: "t3-alias", path: t3Repo },
          { name: "Dup", path: t3Repo },
          { name: "dup", path: t3Repo },
          { name: "bad-env", path: "$HOME/x" },
        ],
      }),
      "utf8"
    );
    const partialLogs = [];
    const partialRc = await runDoctor({
      configDir: docCfgDir,
      homeDir,
      env,
      platform: "darwin",
      whichFn: () => "/mock/t3",
      probeT3Fn: null,
      io: { log: (m) => partialLogs.push(m) },
    });
    assert.equal(partialRc, 0);
    assert.ok(partialLogs.some((l) => l.includes("[OK]") && l.includes("跳过 3 条异常/冲突项")));
    assert.ok(partialLogs.some((l) => l.includes("[WARN]") && l.includes("[duplicate_name]")));
    assert.ok(partialLogs.some((l) => l.includes("[WARN]") && l.includes("[env_var_forbidden]")));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
