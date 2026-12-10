// 准确性与对抗性评估测试集：
// 覆盖命令构造与子进程 Prompt 保真、27 CLI 输出解析对抗矩阵、跨 Agent 上下文连续性，以及 MCP/模板/Skill 契约审计。

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildTaskPrompt } from "../src/client/task-runner.mjs";
import { KNOWN_CLIS, findCliSpec } from "../src/core/cli-catalog.mjs";
import { MCP_OUTPUT_SCHEMAS } from "../src/core/mcp/output-schemas.mjs";
import { MCP_TOOL_REGISTRY, getMcpToolsForRole } from "../src/core/mcp/tools.mjs";
import { buildSpawnSpec, runDetachedCommand, splitCommandLine } from "../src/core/proc.mjs";
import {
  formatCliFailure,
  isTransientCliFailure,
  parseCliOutput,
  renderWorkerCommand,
} from "../src/core/receipt.mjs";
import { TaskService } from "../src/core/task-service.mjs";
import { shellQuote } from "../src/core/thinking.mjs";
import { HubStore } from "../src/store/db.mjs";

const mkTmp = (prefix = "ah-acc-eval-") => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

test("1. Prompt 保真矩阵：多行缩进、Unicode/Emoji、引号反斜杠、directPosix vs shell 及 128 KiB 大文本零截断", async () => {
  const tmpDir = mkTmp("ah-prompt-fidelity-");
  const echoArgScript = path.join(tmpDir, "echo-arg.mjs");
  const echoFileScript = path.join(tmpDir, "echo-file.mjs");
  const echoStdinScript = path.join(tmpDir, "echo-stdin.mjs");

  fs.writeFileSync(echoArgScript, 'process.stdout.write(process.argv[2] ?? "");\n');
  fs.writeFileSync(
    echoFileScript,
    'import fs from "node:fs";\nprocess.stdout.write(fs.readFileSync(process.argv[2], "utf8"));\n'
  );
  fs.writeFileSync(
    echoStdinScript,
    'const chunks = [];\nprocess.stdin.on("data", (c) => chunks.push(c));\nprocess.stdin.on("end", () => process.stdout.write(Buffer.concat(chunks).toString("utf8")));\n'
  );

  try {
    const promptSamples = [
      {
        name: "multiline-python-yaml",
        hasSingleQuote: false,
        text: [
          "def compute(items):",
          "    if not items:",
          "        return  0",
          "",
          "    # 保留空行与双空格",
          "    yaml_cfg = \"\"\"",
          "    services:",
          "      api:",
          "        image: node:24",
          "    \"\"\"",
          "    return len(items)",
        ].join("\n"),
      },
      {
        name: "unicode-cjk-4byte-emoji",
        hasSingleQuote: false,
        text: "中文多语言测试 🚀🎉👨‍👩‍👧‍👦 café naïve 日本語テスト 한국어",
      },
      {
        name: "nested-json-escaped-quotes-trailing-backslash",
        hasSingleQuote: false,
        text: '{"cmd":"echo \\"hello\\"","path":"C:\\dir\\sub\\"}',
      },
      {
        name: "win-trailing-backslash-and-escaped-quote",
        hasSingleQuote: false,
        text: 'C:\\dir\\with\\trailing\\and\\"quote\\',
      },
      {
        name: "mixed-single-and-double-quotes",
        hasSingleQuote: true,
        text: `it's 'quoted' and "double" with C:\\path\\tail\\`,
      },
      ...(process.platform !== "win32"
        ? [
            {
              name: "posix-double-backslash-json",
              hasSingleQuote: false,
              text: '{"cmd":"echo \\"hello\\"","win":"C:\\\\dir\\\\sub\\\\","tail":"\\\\"}',
              skipWinSymmetry: true,
            },
          ]
        : []),
    ];

    for (const sample of promptSamples) {
      const cmd = renderWorkerCommand({
        worker: {
          key: "echo-worker",
          platform: "generic",
          command: `"${process.execPath}" "${echoArgScript}" {prompt}`,
        },
        prompt: sample.text,
        promptFile: path.join(tmpDir, "unused.txt"),
        cwd: tmpDir,
      });

      if (process.platform !== "win32") {
        const directSpec = buildSpawnSpec(cmd, { cwd: tmpDir, platform: process.platform, directPosix: true });
        if (!sample.hasSingleQuote) {
          assert.equal(directSpec.options.shell, false, `${sample.name} 应命中 POSIX 零壳直跑`);
        } else {
          // 含单引号时 shellQuote 生成 '\'' 序列，反斜杠触发安全回退 shell:true
          assert.equal(directSpec.options.shell, true, `${sample.name} 含转义序列应安全回退 shell:true`);
        }

        const resDirect = await runDetachedCommand(cmd, null, 10, tmpDir, null, { directPosix: true });
        assert.equal(resDirect.code, 0, `${sample.name} directPosix 执行失败: ${resDirect.stderr}`);
        assert.equal(resDirect.stdout, sample.text, `${sample.name} directPosix 输出字节不一致`);

        const resShell = await runDetachedCommand(cmd, null, 10, tmpDir, null, { directPosix: false });
        assert.equal(resShell.code, 0, `${sample.name} sh -c 执行失败: ${resShell.stderr}`);
        assert.equal(resShell.stdout, sample.text, `${sample.name} sh -c 输出字节不一致`);
      } else {
        const resWin = await runDetachedCommand(cmd, null, 10, tmpDir);
        assert.equal(resWin.code, 0, `${sample.name} win32 执行失败: ${resWin.stderr}`);
        assert.equal(resWin.stdout, sample.text, `${sample.name} win32 输出字节不一致`);
      }

      if (!sample.skipWinSymmetry) {
        // 跨平台校验 Windows shellQuote 与 splitCommandLine 对称往返（含末尾反斜杠与转义引号）
        const winQuoted = shellQuote(sample.text, "win32");
        const winSpec = buildSpawnSpec(`tool.exe ${winQuoted}`, { cwd: tmpDir, platform: "win32" });
        assert.equal(winSpec.options.shell, false);
        assert.deepEqual(winSpec.args, [sample.text], `${sample.name} win32 splitCommandLine 对称往返失真`);
        assert.deepEqual(splitCommandLine(`tool.exe ${winQuoted}`), ["tool.exe", sample.text]);
      }
    }

    // 128 KiB 超大 Prompt（含缩进、空行、Emoji、JSON 转义）通过 {prompt_file} 与 stdin 零截断传递
    const unitBlock = "  line: \"val\" -> 中文 🚀 \\\\tail\n\n    nested_indent: true\n";
    let largePrompt = "";
    while (Buffer.byteLength(largePrompt, "utf8") < 128 * 1024) {
      largePrompt += unitBlock;
    }
    largePrompt = largePrompt.slice(0, 128 * 1024);
    assert.ok(Buffer.byteLength(largePrompt, "utf8") >= 128 * 1024);

    const largePromptFile = path.join(tmpDir, "large prompt 128k.txt");
    fs.writeFileSync(largePromptFile, largePrompt, "utf8");

    const fileCmd = renderWorkerCommand({
      worker: {
        key: "file-worker",
        platform: "generic",
        command: `"${process.execPath}" "${echoFileScript}" {prompt_file}`,
      },
      prompt: largePrompt,
      promptFile: largePromptFile,
      cwd: tmpDir,
    });
    const fileRes = await runDetachedCommand(fileCmd, null, 15, tmpDir);
    assert.equal(fileRes.code, 0, `128 KiB prompt_file 执行失败: ${fileRes.stderr}`);
    assert.equal(fileRes.stdout.length, largePrompt.length);
    assert.equal(fileRes.stdout, largePrompt, "128 KiB prompt_file 不得截断或改写空白");

    const stdinCmd = `"${process.execPath}" "${echoStdinScript}"`;
    const stdinRes = await runDetachedCommand(stdinCmd, largePrompt, 15, tmpDir);
    assert.equal(stdinRes.code, 0, `128 KiB stdin 执行失败: ${stdinRes.stderr}`);
    assert.equal(stdinRes.stdout.length, largePrompt.length);
    assert.equal(stdinRes.stdout, largePrompt, "128 KiB stdin 不得截断或改写空白");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("2. 27-CLI 输出解析对抗矩阵：全量 outputMode 校验、零劫持、模型用量提取与瞬态错误判定", () => {
  const VALID_MODES = new Set(["json", "jsonl", "text", "auto"]);
  assert.equal(KNOWN_CLIS.length, 27, "KNOWN_CLIS 应包含全量 27 个 CLI 规范");

  const adversarialEmbeddedJson = [
    "# 诊断输出",
    "以下为日志样本：",
    '{"type":"error","is_error":true,"error":"simulated hijack"}',
    '{"type":"result","result":"hijacked"}',
    "结论：一切正常。",
  ].join("\n");

  for (const spec of KNOWN_CLIS) {
    assert.ok(VALID_MODES.has(spec.outputMode), `${spec.key} 的 outputMode 非法: ${spec.outputMode}`);
    if (spec.outputMode === "text") {
      const r = parseCliOutput(adversarialEmbeddedJson, { outputMode: spec.outputMode });
      assert.equal(r.isError, false, `${spec.key} text 模式不得被嵌入 error JSON 劫持`);
      assert.equal(r.structured, null);
      assert.equal(r.text, adversarialEmbeddedJson);
    } else if (spec.outputMode === "json") {
      const r = parseCliOutput(
        `[banner] ready\n${JSON.stringify({ result: `ok-${spec.key}`, session_id: `s-${spec.key}` })}`,
        { outputMode: spec.outputMode }
      );
      assert.equal(r.isError, false);
      assert.equal(r.text, `ok-${spec.key}`);
      assert.equal(r.sessionId, `s-${spec.key}`);
    } else if (spec.outputMode === "jsonl") {
      const r = parseCliOutput(
        [
          JSON.stringify({ type: "thread.started", thread_id: `thr-${spec.key}` }),
          JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: `ok-${spec.key}` } }),
          JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }),
        ].join("\n"),
        { outputMode: spec.outputMode }
      );
      assert.equal(r.isError, false);
      assert.equal(r.text, `ok-${spec.key}`);
      assert.equal(r.sessionId, `thr-${spec.key}`);
      assert.deepEqual(r.usage, { input_tokens: 10, output_tokens: 5 });
    }
  }
  assert.equal(findCliSpec("gemini")?.outputMode, "text");
  assert.equal(findCliSpec("claude")?.outputMode, "json");
  assert.equal(findCliSpec("codex")?.outputMode, "jsonl");

  // text 模式完全忽略嵌入 JSON 与 JSONL
  const textRes = parseCliOutput(adversarialEmbeddedJson, { outputMode: "text" });
  assert.equal(textRes.isError, false);
  assert.equal(textRes.structured, null);
  assert.equal(textRes.text, adversarialEmbeddedJson);

  // auto 模式：1 行说明 + 1 行 JSON 不得劫持；正文行内 JSON 也不得劫持
  const oneIntroOneJson = 'Here is the API reply:\n{"ok":true}';
  const autoIntroRes = parseCliOutput(oneIntroOneJson, { outputMode: "auto" });
  assert.equal(autoIntroRes.isError, false);
  assert.equal(autoIntroRes.structured, null);
  assert.equal(autoIntroRes.text, oneIntroOneJson);

  const inlineProse = 'See {"type":"error","error":"boom","result":"bad"} for details and continue.';
  const autoInlineRes = parseCliOutput(inlineProse, { outputMode: "auto" });
  assert.equal(autoInlineRes.isError, false);
  assert.equal(autoInlineRes.structured, null);
  assert.equal(autoInlineRes.text, inlineProse);

  // json 模式：跳过前置横幅提取末尾完整 JSON、modelUsage 回退最高开销模型、Claude 工具调用空 result:"" 不泄露原始 JSON
  const bannerWithModelUsage = [
    "[cli] initializing...",
    "warning: incomplete {ignored brace",
    JSON.stringify({
      result: "修复完成",
      session_id: "cl_s_99",
      usage: { input_tokens: 200, output_tokens: 50 },
      total_cost_usd: 0.031,
      modelUsage: {
        "claude-haiku-4-5": { inputTokens: 50, outputTokens: 10, costUSD: 0.001 },
        "claude-sonnet-4-6": { inputTokens: 150, outputTokens: 40, costUSD: 0.03 },
      },
    }),
    "[cli] finished",
  ].join("\n");
  const jsonBannerRes = parseCliOutput(bannerWithModelUsage, { outputMode: "json" });
  assert.equal(jsonBannerRes.text, "修复完成");
  assert.equal(jsonBannerRes.sessionId, "cl_s_99");
  assert.equal(jsonBannerRes.actualModel, "claude-sonnet-4-6");
  assert.deepEqual(jsonBannerRes.usage, { input_tokens: 200, output_tokens: 50, total_cost_usd: 0.031 });

  const toolOnlyEmpty = parseCliOutput(
    JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "",
      session_id: "cl_tool_only",
      usage: { input_tokens: 80, output_tokens: 20 },
    }),
    { outputMode: "json" }
  );
  assert.equal(toolOnlyEmpty.isError, false);
  assert.equal(toolOnlyEmpty.hasExtractedText, false);
  assert.equal(toolOnlyEmpty.text, "", "result 为空串时绝不泄露含 session_id/usage 的原始 JSON");
  assert.equal(toolOnlyEmpty.sessionId, "cl_tool_only");

  // jsonl 模式：Codex 事件流与 Claude/OpenCode 流累计 usage
  const codexStream = [
    JSON.stringify({ type: "thread.started", thread_id: "thr_codex_1" }),
    JSON.stringify({ type: "item.completed", item: { type: "reasoning", text: "thinking" } }),
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "第一段实现" } }),
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: 120, output_tokens: 40 } }),
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "第二段补充" } }),
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: 80, output_tokens: 25 } }),
  ].join("\n");
  const codexParsed = parseCliOutput(codexStream, { outputMode: "jsonl" });
  assert.equal(codexParsed.isError, false);
  assert.equal(codexParsed.sessionId, "thr_codex_1");
  assert.equal(codexParsed.text, "第一段实现\n第二段补充");
  assert.deepEqual(codexParsed.usage, { input_tokens: 200, output_tokens: 65 });

  const openCodeStream = [
    JSON.stringify({ type: "step_start", sessionID: "oc_sess_1" }),
    JSON.stringify({ type: "text", part: { text: "OpenCode 结论" }, sessionID: "oc_sess_1" }),
    JSON.stringify({ type: "step_finish", usage: { input_tokens: 40, output_tokens: 15 }, total_cost_usd: 0.004 }),
    JSON.stringify({ type: "result", is_error: false, result: "OpenCode 最终汇总", usage: { input_tokens: 10, output_tokens: 5 }, total_cost_usd: 0.006 }),
  ].join("\n");
  const openCodeParsed = parseCliOutput(openCodeStream, { outputMode: "jsonl" });
  assert.equal(openCodeParsed.isError, false);
  assert.equal(openCodeParsed.sessionId, "oc_sess_1");
  assert.equal(openCodeParsed.text, "OpenCode 最终汇总");
  assert.deepEqual(openCodeParsed.usage, { input_tokens: 50, output_tokens: 20, total_cost_usd: 0.006 });

  // isTransientCliFailure：真瞬态错误 vs exit-0 正文或普通报错中的裸数字 429/503
  assert.equal(isTransientCliFailure({ parsed: { isError: true, text: "HTTP 429 Too Many Requests" }, code: 1 }), true);
  assert.equal(isTransientCliFailure({ stderr: "HTTP/1.1 502 Bad Gateway", code: 1 }), true);
  assert.equal(isTransientCliFailure({ stderr: "503 Service Unavailable", code: 1 }), true);
  assert.equal(isTransientCliFailure({ stderr: "status: 504 Gateway Timeout", code: 1 }), true);
  assert.equal(isTransientCliFailure({ stderr: "request failed: ECONNRESET", code: 1 }), true);

  assert.equal(
    isTransientCliFailure({
      parsed: { isError: false, text: "Status codes 429 and 503 mean retry later." },
      stderr: "",
      code: 0,
    }),
    false,
    "exit 0 正常回答提及 429/503 绝不得误判为瞬态失败"
  );
  assert.equal(
    isTransientCliFailure({ stderr: "Error: ticket 429 in file 503.mjs failed lint", code: 1 }),
    false,
    "报错中普通数字 429/503 绝不得误判为 HTTP 瞬态故障"
  );
  assert.equal(isTransientCliFailure({ stderr: "401 Unauthorized", code: 1 }), false);
  assert.equal(isTransientCliFailure({ stderr: "402 Payment Required", code: 1 }), false);
  assert.equal(isTransientCliFailure({ stderr: "timed out", code: null, signal: "SIGTERM", timedOut: true }), false);

  const formattedErr = formatCliFailure(parseCliOutput(""), "ECONNRESET while connecting", 1);
  assert.match(formattedErr, /ECONNRESET/);
});

test("3. 跨 Agent 上下文连续性：Claude -> Codex -> Claude 增量注入与 65 任务同毫秒排序", () => {
  const dir = mkTmp("ah-ctx-continuity-");
  const store = new HubStore(path.join(dir, "hub.db"));
  try {
    store.createAgent({ id: "leader", name: "Leader", role: "leader" });
    store.createAgent({ id: "box--claude", name: "Claude", role: "worker", platform: "claude-code" });
    store.createAgent({ id: "box--codex", name: "Codex", role: "worker", platform: "codex" });
    const svc = new TaskService(store);

    // 3a) Claude -> Codex -> Claude 多跳续接：Claude 仅收到 Codex 增量进展，绝不收到自己已完成的前序任务
    const ctxRelay = "ctx_claude_codex_claude";
    const d1 = svc.dispatchTasks({ fromNode: "leader", to: "box--claude", contextId: ctxRelay, title: "Step 1 Plan", inputText: "design architecture" });
    const t1 = d1.tasks[0].id;
    svc.claimTaskById(t1, { claimant: "box--claude" });
    svc.complete(t1, { actorId: "box--claude", summary: "claude plan", text: "CLAUDE_SELF_PLAN_OUTPUT_XYZ" });
    const seqAfterClaude1 = store.getTask(t1).changed_seq;

    const d2 = svc.dispatchTasks({ fromNode: "leader", to: "box--codex", contextId: ctxRelay, title: "Step 2 Code", inputText: "implement feature" });
    const t2 = d2.tasks[0].id;
    svc.claimTaskById(t2, { claimant: "box--codex" });
    svc.complete(t2, { actorId: "box--codex", summary: "codex impl", text: "CODEX_DELTA_OUTPUT_ABC" });

    const d3 = svc.dispatchTasks({ fromNode: "leader", to: "box--claude", contextId: ctxRelay, title: "Step 3 Review", inputText: "review codex code" });
    const t3 = d3.tasks[0].id;
    svc.claimTaskById(t3, { claimant: "box--claude" });
    const detail3 = svc.getTaskDetail(t3);

    const prompt3 = buildTaskPrompt(detail3, {
      isResumingSession: true,
      lastSeenSeq: seqAfterClaude1,
      seenTaskIds: [t1],
    });
    assert.ok(prompt3.includes("【其他 Agent 增量进展】"));
    assert.ok(prompt3.includes("CODEX_DELTA_OUTPUT_ABC"), "Claude 续接时必须注入 Codex 的增量产出");
    assert.equal(prompt3.includes("CLAUDE_SELF_PLAN_OUTPUT_XYZ"), false, "Claude 续接时绝不得重复注入自己的前序任务");

    // 3b) 65 条任务（含同毫秒相同 created_at）下 buildContextHistory 返回最新 50 条且严格按 (created_at, rowid) 升序
    const longCtx = "ctx_65_same_ms";
    const baseAt = Date.now() - 100_000;
    const sameTsEarly = baseAt + 16_000;
    const sameTsLate = baseAt + 60_000;

    for (let i = 1; i <= 65; i++) {
      const target = i % 2 === 0 ? "box--codex" : "box--claude";
      const d = svc.dispatchTasks({
        fromNode: "leader",
        to: target,
        contextId: longCtx,
        title: `Task #${i}`,
        inputText: `Body ${i}`,
      });
      const tid = d.tasks[0].id;
      svc.claimTaskById(tid, { claimant: target });
      svc.complete(tid, { actorId: target, summary: `sum ${i}`, text: `out ${i}` });

      // 故意让 #15..#19 与 #60..#65 分别共享完全相同的 created_at 时间戳
      const ts = i >= 15 && i <= 19
        ? sameTsEarly
        : i >= 60
          ? sameTsLate
          : baseAt + i * 1000;
      store.db.prepare("UPDATE tasks SET created_at = ?, updated_at = ? WHERE id = ?").run(ts, ts, tid);
    }

    const hist50 = svc.buildContextHistory(longCtx, null, 50);
    assert.equal(hist50.length, 50, "65 条任务上下文应返回最新的 50 条窗口");
    assert.deepEqual(
      hist50.map((h) => h.title),
      Array.from({ length: 50 }, (_, idx) => `Task #${16 + idx}`),
      "含同毫秒 created_at 时必须按 (created_at, rowid) 严格升序返回 #16..#65"
    );
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("4. MCP 协议、角色 ACL、Templates/Skills 契约审计与零依赖守门", () => {
  // 4a) 角色工具数与完整 schema/annotations 校验
  const leaderTools = getMcpToolsForRole("leader");
  const controllerTools = getMcpToolsForRole("controller");
  const workerTools = getMcpToolsForRole("worker");
  const unknownTools = getMcpToolsForRole("unknown-role");

  assert.equal(leaderTools.length, 19);
  assert.equal(controllerTools.length, 15);
  assert.equal(workerTools.length, 6);
  assert.equal(unknownTools.length, 6, "未知角色应按 worker 最小权限兜底");
  assert.equal(MCP_TOOL_REGISTRY.length, 19);

  for (const entry of MCP_TOOL_REGISTRY) {
    const tool = entry.tool;
    assert.ok(tool.outputSchema && tool.outputSchema.type === "object", `${tool.name} 缺少合法 outputSchema`);
    assert.deepEqual(tool.outputSchema, MCP_OUTPUT_SCHEMAS[tool.name]);
    assert.ok(tool.annotations && typeof tool.annotations === "object", `${tool.name} 缺少 annotations`);
    assert.equal(typeof tool.annotations.readOnlyHint, "boolean", `${tool.name} annotations.readOnlyHint 缺失`);
    assert.equal(typeof tool.annotations.destructiveHint, "boolean", `${tool.name} annotations.destructiveHint 缺失`);
    assert.equal(typeof tool.annotations.idempotentHint, "boolean", `${tool.name} annotations.idempotentHint 缺失`);
    assert.equal(typeof tool.annotations.openWorldHint, "boolean", `${tool.name} annotations.openWorldHint 缺失`);
  }

  // 4b) Templates 与 Skills 契约审计：禁止残留已移除的旧 MCP 工具名，且所有出现的 MCP 工具名均在 19 工具注册表中
  // 注：a2a_get_thread 为现行 19 个活跃工具之一（见 src/core/mcp/tools.mjs），并非废弃工具。
  const activeToolNames = new Set(MCP_TOOL_REGISTRY.map((e) => e.tool.name));
  assert.equal(activeToolNames.has("a2a_get_thread"), true);

  const REMOVED_LEGACY_TOOLS = [
    "a2a_get_task",
    "a2a_list_tasks",
    "a2a_get_workflow",
    "a2a_cancel_task",
    "a2a_retry_task",
    "a2a_hub_status",
    "a2a_search_threads",
    "a2a_relay_task",
    "a2a_prepare_upload",
  ];
  const NON_TOOL_A2A_IDENTIFIERS = new Set(["a2a_token"]);

  const walkFiles = (dir, exts, out = []) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walkFiles(full, exts, out);
      else if (ent.isFile() && exts.has(path.extname(ent.name))) out.push(full);
    }
    return out;
  };

  const repoRoot = fileURLToPath(new URL("..", import.meta.url));
  const contractFiles = [
    ...walkFiles(path.join(repoRoot, "src", "templates"), new Set([".mjs", ".js"])),
    ...walkFiles(path.join(repoRoot, "skills"), new Set([".md", ".mjs", ".js", ".sh"])),
  ];
  assert.ok(contractFiles.length > 0);

  for (const file of contractFiles) {
    const content = fs.readFileSync(file, "utf8");
    const rel = path.relative(repoRoot, file);
    for (const stale of REMOVED_LEGACY_TOOLS) {
      assert.equal(content.includes(stale), false, `${rel} 不得引用已废弃 MCP 工具 ${stale}`);
    }
    for (const match of content.matchAll(/\ba2a_[a-z0-9_]+\b/g)) {
      const ident = match[0];
      if (NON_TOOL_A2A_IDENTIFIERS.has(ident)) continue;
      assert.ok(activeToolNames.has(ident), `${rel} 引用了未注册的 MCP 工具名 ${ident}`);
    }
  }

  // 4c) 零外部运行时依赖校验
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  assert.deepEqual(pkg.dependencies, {});
});
