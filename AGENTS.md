# AGENTS.md — a2a-hub v2.0

a2a-hub：自托管个人版多 Agent 编排中台（基于 A2A 八态数据模型，统一采用关系型 SQLite WAL + 单 HTTP 网关 + 零构建 ESM Web 控制台，支持云端调度者 `Leader` 并发扇出、`Context_ID` 跨任务多轮上下文续接、电脑端本地 CLI 并发执行池与统一机主审批流）。
本仓库只有 Node >= 24 ESM 实现且**零外部 npm 运行时依赖**（`dependencies: {}`）：`ah` 同时承载 `hub`（完整中台 + 可选本机执行池）、`device`（远程电脑挂载节点）与 `agent`（独立长连接 Agent）三种模式，配置目录取 `--config <dir>` > `AH_HOME` > `~/.a2a-hub`。

## 目录与职责

- `bin/ah.mjs`：CLI 分发 `up | join | setup | daemon | expose | service | doctor | update | agents | workers | task | workflow | schedule | file | present | inbox`（自动检测代理并重拉起 `NODE_USE_ENV_PROXY=1`，维护 `daemon.lock`）。
- `src/store/db.mjs`：持久化入口，保持全部既有导出兼容。实现拆在 `src/store/schema.mjs`（14 张核心表 + `tasks_fts`/`messages_fts` FTS5 全文虚表 DDL、含 Phase 7 高频索引与版本迁移至 v7，含 `workflow_runs.notify_audit_json` 持久化通知审计）、`src/store/serialize.mjs`（实体序列化与 Token / SQL 辅助）和 `src/store/hub-store.mjs`（`HubStore` 门面：内置 `node:sqlite` `DatabaseSync` + WAL + LRU `stmt()`/`stmtForIn()` 语句缓存 + `BEGIN IMMEDIATE` / 嵌套 `SAVEPOINT` 与提交后 `afterCommit`）。14 张表为：`meta`、`devices`、`agents`（含 `kind='controller'` 控制端）、`tasks`、`playbooks`、`workflow_runs`、`messages`、`schedules`、`idempotency`、`watermarks`、`files`、`file_links`、`oauth_clients`、`oauth_grants`。
- `src/store/files.mjs`：`FileStore` 与 `FileRetentionService`，共享 `hub.db` 的 `files` / `file_links` 表，支持锁外 `stageBlob()` + 锁内 `commitStagedBlob()` / `discardStagedBlob()` 避免大交接写盘阻塞 SQLite 写锁，并在 `<configDir>/files/blobs` 落地中转文件。
- `src/core/errors.mjs` / `src/core/access.mjs` / `src/core/task-present.mjs`：公共 HTTP 错误构造函数（`makeHttpError`）、角色与任务/文件权限判定纯函数，以及任务/线程/协作流脱敏序列化出口与 `hydrateTaskMessages` 读取侧按需水合（彻底解除业务核心层 `src/core/` 对 `src/server/`、`src/core/mcp/` 与 `src/web/` 的反向依赖；仅 `src/core/hub-runtime.mjs` 作为进程装配入口引用 `src/server/http-server.mjs`）。
- `src/core/config.mjs`：加载 `config.json`、`workers.json`、`app.env`；自动发现本机 CLI（目录见 `src/core/cli-catalog.mjs` 的 27 种 `KNOWN_CLIS`）与默认模型；强制递归校验 `EXEC_CONTROL_KEYS`（含 `repair_command` / `allow_schema_repair`），并通过 `resolveWorkerSchemaRepairConfig` 收口本地只读格式整理策略（默认关闭全权限 `resume_command` 重跑）。
- `src/core/workspace.mjs`：任务级工作区根目录解析（本地 `workspace_root` 或三平台系统「文稿」目录缓存）、白名单一级子目录扫描、T3 Worker 可信文件夹白名单（`~/.t3/trusted-folders.json` / `$T3CODE_HOME/trusted-folders.json` 的 schema/别名/重名/`path` 校验、fail-closed 与五态语义）、执行端无缓存 `lstat`/`realpath` 防路径穿越与符号链接逃逸校验，以及工作区读写锁（`WorkspaceLockManager`）与可选临时 Git Worktree 隔离。
- `src/core/workspace-edit.mjs`：控制台设置「工作区根目录」：`workspace_state` 状态快照（根目录模式 `default | custom | disabled`、解析后的路径、下拉建议、T3 可信清单覆盖标记）、设备本机改写 `workers.json` 的 `workspace_root`（`applyWorkspaceRoot`：绝对路径或 `~/`、禁止 `..`/环境变量/符号链接，并拒绝文件系统根与用户主目录本身，校验失败不写盘）与 `AH_REMOTE_WORKSPACE_EDIT` 开关解析。Hub 经 `POST /api/v1/devices/:id/workers/:key/workspace-root`（仅机主）把 `{ mode, path }` 放入带 TTL 的内存信令，设备下次 `poll` 取走并回传结果；远端设备默认关闭、内嵌本机 Hub 设备默认开启。
- `src/core/broker.mjs`：`LongPollBroker`，维护单调序号事件流（Hold 上限 `MAX_LONGPOLL_SEC = 40` 防云网关断连）及活跃窗口在线判定。
- `src/core/task-service.mjs` / `src/core/receipt-schema.mjs`：唯一权威 A2A 八态状态机引擎（`submitted`, `working`, `input-required`, `auth-required`, `completed`, `failed`, `canceled`, `rejected`）与结构化回执 Schema/Transfer 校验模块（抗孤立引号且不泄露违规外层的内层子对象，声明 `receipt_schema` 时运行元数据写入受限 `receipt.meta` 保持 `receipt.data` 纯净），支撑 `to: [...]` 多节点扇出、`context_id` 前情汇集、可重试故障重试、陈旧任务回收（无租约兜底 `STALE_MIN=20` 分钟；接口默认租约 `DEFAULT_TASK_LEASE_SEC=300`；守护进程存活租约 `taskLivenessLeaseSec()` = 120 秒；Schema 校验失败且超租约任务直接 `retryable=false` 转 `failed` 防僵尸与重复副作用）、通用交付物 `deliverables`、运行中纠偏 `steerTask`、按 `actor_id` 隔离的 Leader 水位增量消费与线程游标分页/全文检索。
- `src/core/capabilities.mjs`：Agent 结构化模型目录（`model_catalog`）、运行模式（`runtime_modes`）与约束条件（`constraints`）归一化，统一两层模型/思考等级优先级解析（`resolveEffectiveDispatchConfig`：显式/步级指定 > Agent 中台默认 > CLI 自身默认，并自动消除 `agy` 等内嵌思考档位冲突）及派前防错校验（兼容未上报能力目录的老节点）。
- `src/core/handoff.mjs`：共享长文交接打包（超 6000 字自动生成 SHA-256 去重 `.md` 交接附件与回滚清理）与跨上下文附件安全过滤引擎，供 `WorkflowService` 与 `CoordinatorService` 共用。
- `src/core/run-runtime.mjs`：共享编排运行时（`RunRuntime`）与纯原语：`assertTargetDispatchable` / `validateTargetsBatch` 统一目标派前校验（含 `command_error` 拦截与非机主脱敏）、`cascadeCancelTasks` 安全级联取消、`syncScheduleRunHead` 定时头态同步、`assertBudgetWithinLimit` 预算熔断，以及基于现有 `meta` 表的持久化幂等 `pending_advance` Outbox（崩溃后 `reconcilePendingAdvances` 幂等重放，绝不回滚已提交任务结果）。
- `src/core/playbooks.mjs` / `src/core/workflow-service.mjs`：4 套开箱即用协作场景模板（`research-synth`、`feature-dev`、`multi-review`、`content-pipeline`）与横纵统一多步协作引擎（支持多节点并行加 `summarize_by` 自动汇总、`depends_on` DAG 依赖编排与异构 `branches` 分支、超 6000 字自动 `.md` 交接附件、`waiting_confirm` 人工确认/退回门控、`paused_error` 恢复，以及事后 `relay` 转交）。
- `src/core/coordinator-service.mjs`：负责人异步协作内核（由独立常驻 `role=leader` Agent 担任负责人，零新表持久化在 `tasks.params_json`；单事务双触发自动唤醒与 `wake_policy` 提前唤醒策略、基于 `changed_seq` 的链级事件版本账本 `delivered_subtask_seqs` 区分本轮完成与整链结案、活跃轮次自动归属与防绕过强护栏、链级总时限自动回收与统一终态收尾、不可伪造 `guide_offset` 与下游回执围栏、超 6000 字 `.md` 交接附件安全隔离、一键停止熔断 `ah task stop` 与定时闭环聚合）。
- `src/core/server-secret.mjs`：Hub 统一密钥 `<configDir>/server.secret`（用于 Cookie、CSRF、审批短链 HMAC）与执行端审批放行校验 `isTaskApproved`、`extractLastAuthRequest`。
- `src/core/approval-links.mjs` / `src/server/approval-page.mjs`：一次性审批链接（HMAC 令牌、限时、单次使用）与 `/approve/<令牌>` 确认页；审批超时等设置解析。
- `src/core/feishu-ws.mjs` / `src/core/feishu-approval.mjs`：零依赖飞书长连接（pbbp2 帧协议）与飞书应用审批卡片渠道（审批人白名单）。
- `src/templates/`：14 套单轨内置平台模板（`DEFAULT_AGENT_TEMPLATES`，由 `src/templates/index.mjs` 聚合 `src/templates/platforms/`；含 7 套纯 MCP 模板与 7 套 HTTP/CLI 模板，每套唯一绑定 `connect_mode: "mcp" | "http"`）。配置目录若有 `agent_templates.json`，自定义模板会保留，内置元数据默认随新版刷新。
- `src/core/webhooks.mjs` / `src/core/notifier.mjs` / `src/core/cron.mjs` / `src/core/event-hooks.mjs` / `src/core/schedules.mjs`：HMAC-SHA256 签名 Webhook 门铃（`redirect: "manual"` 防 SSRF 重定向）、飞书/Bark/Telegram/通用 Webhook 机主实时推送（统一入口静音 `AH_NOTIFY_ON=off|none`、瞬态退避重试、Bark/Telegram/飞书业务码校验、渠道状态回写 `notify_audit`、`resolveUrgencyChannelOptions` 语义映射、敏感凭据脱敏截断与 `schedule.leader_changed` 总管改定时/轮换事件令牌审计推送，支持 `notify_mode` 与 `notify_rule`）、零依赖 5 段 IANA 时区 Cron 引擎（含连续触发最小间隔检测）、无状态 HMAC 派生 `ah_hk_` 事件触发器及 Pre-Task `meta` 防抖/取消/去重状态机，与双模式定时调度（`hub` 中台定时/事件触发均向机主与总管 `Leader`/`Controller` 开放管理与令牌查看/轮换，普通 `Worker`/`Device` 仍禁止且总管变更实时审计推送；`edge` 外部自管只读铁律与打卡告警）。
- `src/core/receipt.mjs` / `src/core/script-worker.mjs` / `src/core/session-store.mjs` / `src/core/proc.mjs` / `src/core/worker-transport.mjs` / `src/core/thinking.mjs` / `src/core/retention.mjs`：CLI 命令安全渲染、固定脚本 Worker（`kind="script"` 零 shell 直跑、扁平 `args_schema`、二元审批收口与审批参数安全预览）、`stdout` JSON/JSONL 解析、`(context_id, worker_key)` 会话续接、POSIX 零壳直跑与增量行流回调、持久化热 Worker 进程池（`WarmWorkerPool` 支持 `ndjson-stdio` 与 `claude-stream-json` 并无缝回退冷执行；声明 `receipt_schema`、`isolation="worktree"` 或 `claude-stream-json` 缺少 `context_id` 时一律走冷执行，并支持 `stale_session` 精准驱逐与已退出子进程防误杀）、思考等级规范化/CLI 参数构造（`off | low | medium | high | max`）与模型参数防注入校验，以及本地 `runs/`、`sessions/` 与 `daemon.log` 定期清理/轮转。
- `src/core/telemetry.mjs`：`CapabilityTelemetry` 滑动窗口实证遥测（近 50 条终态任务计算 `pickup_p50_ms`、`exec_p50_ms`/`p95`、成功率、连续失败退化状态 `degraded`），联动 Playbook 推荐、Coordinator 路由指引与状态视图。
- `src/core/node-runtime.mjs`：Node 稳定入口解析（`resolveStableNodeExec`、`isVersionedNodePath`）、服务 `PATH` 净化（`sanitizeServicePath`）与跨平台已安装自启配置只读巡检（`inspectInstalledService`），供 `service` / `doctor` / `update` 复用。
- `src/core/device-sync.mjs` / `src/core/hub-runtime.mjs`：抽取共享的本机 Hub 设备 `workers.json` 合并（`resolveDeviceSyncWorkers`）与设备长轮询状态机（`pollDeviceState`），供同进程客户端与 HTTP `/sync`、`/poll` 路由复用；`hub-runtime.mjs` 单进程拉起 Hub（SQLite + HTTP 网关 + 本机 `DeviceDaemon`）。
- `src/core/mcp-server.mjs` / `src/core/mcp/`：零依赖 MCP（JSON-RPC 2.0，协议版本 `2025-06-18`）。`src/core/mcp/tools.mjs` 是工具 schema 与角色访问策略的声明式注册表（`tools/list` 顺序和 `tools/call` 准入同一来源；常驻 `role=leader` 开放全部 19 个工具含自身收件箱 3 工具，`controller` 保留 15 个工具不含 `a2a_register` 与收件箱工具，`worker` 及未知角色最小权限兜底保留 6 个工具）；`src/core/mcp/present.mjs` 薄重导出 `src/core/task-present.mjs` 并补充 `readerActorId`，handler 只做业务执行。入口文件保持既有导出不变。只读聚合工具 `a2a_inspect`（`overview` / `task` / `context` / `workflow` / `schedule_hook`）与线程列表/关键词检索工具 `a2a_list_threads(query?)` 复用同一套角色校验、多 Leader 隔离与协作流脱敏，且不写水位；`a2a_dispatch_task` 支持 `relay_from_task_id` 终态接力。Leader 侧定时任务工具组（`a2a_list_schedules` / `a2a_create_schedule` / `a2a_delete_schedule` / `a2a_run_schedule_now`）支持全网只读过滤（不刷 `last_seen` 与水位）、Hub 统一分步协作流（1~6 个 `steps` + 可选 `summarize_by` 收尾，兼容单步简写 `to`，并允许 Leader/控制端只读查看定时触发的协作流）、事件推送触发器（`trigger`、`notify_rule`、步级/汇总 `receipt_schema`、轮换令牌 `rotate_hook_token` 与只读查询 `a2a_inspect(view="schedule_hook")`）、Leader ≥ 30 分钟 Cron 防刷护栏与他人 Edge 定时只读铁律（`403 edge_self_managed`）。全部 MCP 工具（共 19 个）均声明精简后的 `outputSchema`（见 `src/core/mcp/output-schemas.mjs`）与语义对齐的 `annotations`，`tools/call` 出门前校验，失败不把残缺结果发给客户端。
- `src/server/auth.mjs` / `src/server/http-server.mjs` / `src/server/routes/` / `src/server/routes/hooks.mjs`：机主口令 / `HttpOnly` Cookie 会话 / 设备 Token / Agent Token 分级鉴权与防冒充路由守卫。网关负责鉴权注入、MCP 挂载与托管 `src/web/` 控制台；REST 按域拆到 `src/server/routes/`；外部事件 Webhook `POST /api/v1/hooks/:id` 由 `src/server/routes/hooks.mjs` 独立鉴权（禁 `CORS *`、禁 query token、按调度限流并流式截断包体）。Leader 的 HTTP 只读范围与 MCP 一致，不会因此放开文件上传或 workflow 启动。
- `src/core/oauth.mjs` / `src/server/routes/oauth.mjs`：零依赖 MCP OAuth 2.1 + PKCE（元数据发现、动态客户端注册、零 JS 同意页授权、滚动刷新令牌与撤销）；始终启用，绝不绑定 `owner` 或 `device-worker`。
- `src/client/`：`GatewayClient`、`DeviceDaemon`（支持 `maxConcurrent` 真并发池 + 同 `(context_id, worker_key)` 串行锁）、`AgentDaemon` 与 `inbox`/`present`/`schedule` CLI 实现。
- `src/cli/`：`flags.mjs`、`workers.mjs`（`ah workers` / `ah agents list` 脚本试跑与格式化辅助）、`setup.mjs`、`doctor.mjs`、`expose.mjs`（Tailscale Funnel 与 Cloudflare WAF Bot 探针）、`service.mjs`（macOS LaunchAgent / Linux systemd + `--ensure` / Windows schtasks）、`self-restart.mjs`、`update.mjs`。后四者属于自启/自更新冻结区，非必要不顺手改。
- `src/web/`：零构建原生 HTML + CSS + Browser ESM Web 控制台（含 `src/web/live-sync.js` 视图感知 SSE 增量过滤与指数退避自动重连）。主导航是 `首页概览`、`Agent 与电脑`、`任务记录`、`定时任务`；右上角是 `设置` 与 `接入 Agent / 电脑`。明确区分「跟随终端默认」与「中台已指定」模型、支持本机/远端统一刷新模型目录、下线模型提醒，展示实时 `task.progress`、实证 `agent.telemetry`（含 `by_category` 与 `degraded`）、`receipt_schema_validation` 校验状态，以及定时任务与多步协作的步级模型/思考等级与 `effective_steps` 来源可观测展示。
- `docs/ecosystem.md`：27 种本机 CLI 与 14 套云端/桌面单轨模板的完整清单。`docs/boundaries.md`：架构边界、四类复杂度与确定性删除原则、准入六问及 Phase 1 观察清单。`docs/community-deploy/` 是 Fly.io / Render / Zeabur 的社区部署参考（不随 CI 验证）。
- `skills/`：2×2 四类 Skill（`ah`、`ah-inbox`、`a2a-leader`、`a2a-worker`）。
- `tests/`：内置 `node:test` 测试集。`scripts/check-docs.mjs`：文档与语法守门。`scripts/probe-clis.mjs`：零依赖只读本机 CLI 能力探针与 `~/.a2a-hub/runs` 基线汇总脚本。`scripts/bench-fts.mjs`：FTS5 `unicode61` vs `trigram` 与大库读写性能实测基准脚本。

## 命令

```sh
node scripts/check-docs.mjs
npm test
```

## 安全与开发约定

- **架构边界与准入约束**：新增功能、模块或表结构前，必须先对照 `docs/boundaries.md` 过一遍「准入六问」与「需要智能的事交给 Agent，需要确定性的事交给 Hub」原则，并严守确定性删除原则（只删确定冗余，不删未充分探索的可能性）。
- **Node >= 24 ESM，零外部依赖**，注释使用简洁中文说明「为什么」。
- **指令与数据分离**：本地可执行的 `command`、`cwd`、`approval_policy` 仅读本地 `workers.json`；任何任务请求参数出现 `EXEC_CONTROL_KEYS` 直接拒收（HTTP 400）。
- **审批放行边界**：`auth-required` 仅机主（`owner`）可通过 `/api/v1/approvals/:taskId/decide`、一次性审批短链或飞书审批卡片写入放行决定；执行端在拉起高危任务前必须通过 `isTaskApproved` 校验存在匹配最新 `request_id` 的机主 `approved` 记录。
- **多 Leader**：只读可见与发起方控制分开。水位按 `actor_id` 隔离；读工具不得写水位。
- **不提交隐私状态**：禁止提交 `.a2a-hub/`、`app.env`、`config.json`、`workers.json`、`hub.db*`、`server.secret`、`approval_key.pem`、`runs/`、`sessions/` 与任何真实令牌。
- 未经要求不要提交、推送或发版。
