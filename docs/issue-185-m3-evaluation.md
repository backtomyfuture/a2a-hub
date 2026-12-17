# Issue #185 M3 后续架构可行性评估

本文档记录 Issue #185 M3 阶段明确延期至实证观察后的两项机制评估结论。评估严格基于当前仓库真实实现与 [`docs/boundaries.md`](./boundaries.md) 的「第一架构原则」及「准入六问」。

---

## 一、`WarmWorkerPool` 逐任务动态绑定 `AH_REPORT_TOKEN` 可行性评估

### 1. 现状与代码边界

- **`DeviceDaemon` 隔离现状**（[`src/client/device-daemon.mjs`](../src/client/device-daemon.mjs)）：
  - 本机工作动态代理（`127.0.0.1:0` `_ensureReportServer`）仅向冷执行 CLI 子进程（`this.runner`）注入短效降权变量 `AH_REPORT_URL` 与 `AH_REPORT_TOKEN`（`coldTaskEnv`），并在任务 `finally` 阶段调用 `_revokeReportToken(reportToken)` 立即吊销。
  - `WarmWorkerPool` 明确排除在 `AH_REPORT_TOKEN` 注入之外；此外，声明 `receipt_schema` 或 `isolation === "worktree"` 的任务也会强制跳过热池走冷执行。
- **`WarmWorkerPool` 两种协议的进程复用边界**（[`src/core/worker-transport.mjs`](../src/core/worker-transport.mjs)）：
  1. **`_spawnEntry()`**：仅在进程启动时构造一次 OS `env`，且显式剥离 `AH_TASK_ID`、`AH_CONTEXT_ID`、`AH_RUN_DIR`，防止将首单临时变量固化进常驻子进程。OS 层面对已运行子进程**无法从外部修改 `process.env`**。
  2. **`ndjson-stdio`**：按 `${worker.key}::${effCwd}::${effModel}::${effThinking}::${effCmdTag}` 建池，**跨任务、跨 `context_id` 复用同一进程**；每轮通过 `_runTurnOnEntry()` 向 `stdin` 写入一行 JSON 请求帧（含 `id`、`prompt`、`context_id`、`task_id`、`run_dir`、`session_id`、`cwd`、`model`、`thinking_level`）。
  3. **`claude-stream-json`**：按 `${worker.key}::${effContextId}::${effCwd}::${effModel}::${effThinking}::${effCmdTag}` 建池（缺 `context_id` 时回退冷执行），并在同一条目的 `entry.turnChain` 上串行执行多轮对话；每轮只能向 `stdin` 发送 `{ type: "user", message: { role: "user", content: prompt } }`，由外部 `claude` 二进制内部消费。

### 2. 分协议隔离边界、串写风险与改造成本

| 维度 | `ndjson-stdio`（自定义协议 Worker） | `claude-stream-json`（Claude Code 流式热池） |
| --- | --- | --- |
| **逐轮传参通道** | 可通过 `stdin` JSON 请求帧扩展字段传递（如 `report_url`、`report_token`），**不可**通过 OS 环境变量传递 | 无逐轮元数据通道，仅支持 `type: "user"` 对话文本 |
| **进程/状态串写风险** | **中**：同一进程跨 `context_id` 复用，若自定义 Worker 在模块全局或工具回调中缓存上轮 `report_token`，异步回调可能串用旧任务凭据（虽有 `_revokeReportToken` 与 `claimToken` 栅栏拦截过期提交，但并发/残留逻辑仍易出错） | **极高且不可控**：若将 `AH_REPORT_TOKEN` 拼入用户 `prompt`，会永久进入模型上下文与本地会话历史（违背凭据最小可见原则）；模型可能跨轮复述/误用旧轮次 Token，或忽略不上报 |
| **流式进度替代能力** | 原生支持 `{ type: "progress", stage, detail }` 行帧，经 `onProgress` 直接更新心跳 `progress_json` | 原生输出丰富 JSONL 事件，经 `extractStreamProgressHint()` 自动提取 `thinking` / `tool_use` / `responding` 并随心跳上报 |
| **改造成本** | 中：需同步升级 `ndjson-stdio` 协议规范与所有外部适配脚本，且要处理异步工具调用期间 Token 生命周期 | 高 / 不可行：除非逐任务重启进程，否则无法安全注入逐任务 OS `env`；而逐任务重启直接摧毁热池消除 0.5–3s 冷启动的意义 |

### 3. 对照准入六问与推荐结论

1. **真实场景与已有替代**：热池节点（尤其是 `claude-stream-json`）在运行期已通过 `extractStreamProgressHint()` 实时产出工具调用与阶段进展；需要执行 `ah report --finding` 触发负责人中途唤醒的长程复杂任务，目前已可直接走冷执行 CLI（默认启用）或由 Worker 关闭 `warm_protocol`。
2. **明确结论**：
   - **`claude-stream-json`：明确不做**。OS 环境变量不可逐轮动态变更，提示词注入会污染会话历史并带来跨轮凭据泄露与串用风险，违背安全与确定性边界。
   - **`ndjson-stdio`：M3 保持延后不做**。仅当后续真实使用观察（4–8 周实证）出现「自定义 `ndjson-stdio` 长驻 Worker 必须高频上报 `finding` 且无法退回冷执行」的明确痛点时，再在协议请求帧内增加按轮次显式传递 `report_url`/`report_token`（禁止写全局 `process.env`），并严格依赖单轮结束后立即 `_revokeReportToken` 兜底。

---

## 二、T3 新线程运行期获取 `threadId` 的轻量方式评估

### 1. 现状与问题背景

- 在 [`src/core/cli-catalog.mjs`](../src/core/cli-catalog.mjs) 中，T3 Code（`t3`）新线程命令模板为：
  `{bin} thread start --wait --json --generate-title {model_args} {thinking_args} {cwd} -`
- 现有同步执行模型下，`t3 thread start --wait --json` 会在整个对话轮次结束（或进入 `waiting` 挂起）时才向 `stdout` 一次性输出完整 JSON 结果（含 `threadId`）。因此：
  - **续接任务**（`canResume && prevSess.session_id`）及**运行中通过 `stdout` 行流已输出合法 `threadId` 的任务**，M3 旁路微脉搏可在运行期立即开始采样；
  - **全新 T3 线程**在 `t3` 尚未吐出 `threadId` 前，无法得知目标线程 ID。

### 2. 三条候选路径对比

| 评估维度 | 路径 A：上游 CLI 首行预输出 `threadId`（流式头帧） | 路径 B：改造为异步启动 + 轮询 `t3 thread show` 等终态 | 路径 C：基于 `cwd` + 时间窗轮询 `t3 thread list` 猜测匹配 |
| --- | --- | --- | --- |
| **实现机制** | 上游 `t3 thread start --wait --json`（或流式模式）创建线程后立即输出首行 `{ threadId }` / NDJSON 头帧，结束时再输出终态结果；`DeviceDaemon.handleStdoutLine` 已具备即时捕获与激活旁路采样的钩子 | 去掉 `--wait`，先调 `t3 thread start --json` 拿 `threadId`，再由 `DeviceDaemon` 轮询 `t3 thread show` 判定终态并取回最终消息 | 启动 `t3 thread start --wait` 后并行调用 `t3 thread list --project <cwd> --json`，按 `createdAt >= startedAt` 猜最新线程 |
| **确定性与可靠性** | **高（100% 确定性）**：由 `t3` 权威返回本进程创建的精确 `threadId`，多任务并发零冲突 | **低（状态判定脆弱）**：`status: "idle"` 无法准确区分正常完成、被用户中断或失败；`exit 2`、`pendingRequestCount` 与 `runId` 竞态复杂；丢失 `--wait` 原生退出码与终止清理语义 | **极低（高误匹配风险）**：`DeviceDaemon` 默认 `maxConcurrent = 4`，若多条 T3 任务并发落在默认 `~/.t3/scratch` 或同一工作区，极易互相认错线程；且用户手动在 T3 桌面端新建线程时会被中台误认领、泄露隐私对话 |
| **复杂度与长期维护** | **极低**：`DeviceDaemon`（`handleStdoutLine` -> `extractStreamProgressHint` -> `activateThread`）与 `receipt.mjs`（`parseCliOutput` 兼容 JSONL 与尾块 JSON）均已就绪，无需中台额外状态机 | **高**：推翻 `--wait --json` 单一权威终态模型，中台需自建远端线程状态机与超时/取消补偿逻辑，违背 `docs/boundaries.md` 准入六问 #4、#6 | **中但不可接受**：引入启发式猜测与并发锁窗口，直接违背「确定性底座」第一原则 |

### 3. 对照准入六问与推荐结论

1. **真实痛点边界**：M3 中通过 `progress.t3_pulse` 对未知线程号的新任务明确呈现中性等待态（「T3 执行中 · 尚未获取线程号（新线程将在完成后补展链接）」），且终态仍按原有 `parseCliOutput` + `defaultInspectT3Thread` 完整补展链接；仅有长耗时全新 T3 线程才存在运行期无实时 `threadId` 的短暂空窗。
2. **明确结论**：
   - **否决路径 C（`cwd` 时间窗猜测）**：在并发执行与桌面端共用同一工作区（尤其默认 `~/.t3/scratch`）时必然产生线程错配与隐私串台，绝对不能进入 Hub。
   - **否决路径 B（异步轮询终态改造）**：破坏 `t3 thread start/send --wait --json` 唯一权威终态判定，维护成本与边界故障率远高于收益。
   - **推荐路径 A（上游 `t3` CLI 首行预输出 `threadId`）**：保持现行 `--wait` 同步权威模型不变，待上游 `t3` CLI 在创建线程后立即向 `stdout` 打印首行 `threadId` 事件即可零改造直连 `DeviceDaemon` 既有 `handleStdoutLine` 旁路激活路径。
