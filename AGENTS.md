# AGENTS.md — a2a-hub v2.0

a2a-hub：自托管个人版多 Agent 编排中台（基于 A2A 八态数据模型，统一采用关系型 SQLite WAL + 单 HTTP 网关 + 零构建 ESM Web 控制台，支持云端调度者 `Leader` 并发扇出、`Context_ID` 跨任务多轮上下文续接、电脑端本地 CLI 并发执行池与 Ed25519 审批签名）。
本仓库只有 Node >= 24 ESM 实现且**零外部 npm 运行时依赖**（`dependencies: {}`）：`ah`（主入口）、`a2a-hub` 与 `ahub` 同时承载 `hub`（完整中台 + 可选本机执行池）、`device`（远程电脑挂载节点）与 `agent`（独立长连接 Agent）三种模式，配置目录取 `--config <dir>` > `AH_HOME` > `~/.a2a-hub`。

## 目录与职责

- `bin/ah.mjs`：CLI 分发 `up | join | setup | daemon | expose | service | doctor | update | agents | workers | task | workflow | schedule | file | present | inbox | mcp`（自动检测代理并重拉起 `NODE_USE_ENV_PROXY=1`，维护 `daemon.lock`）。
- `src/store/db.mjs`：持久化入口，保持全部既有导出兼容。实现拆在 `src/store/schema.mjs`（15 张表 DDL、索引与版本迁移）、`src/store/serialize.mjs`（实体序列化与 Token / SQL 辅助）和 `src/store/hub-store.mjs`（`HubStore` 门面：内置 `node:sqlite` `DatabaseSync` + WAL + `BEGIN IMMEDIATE` / 嵌套 `SAVEPOINT` 与提交后 `afterCommit`）。15 张表为：`meta`、`devices`、`agents`、`tasks`、`playbooks`、`workflow_runs`、`messages`、`schedules`、`idempotency`、`watermarks`、`files`、`file_links`、`controllers`、`oauth_clients`、`oauth_grants`。
- `src/store/files.mjs`：`FileStore` 与 `FileRetentionService`，共享 `hub.db` 的 `files` / `file_links` 表，并在 `<configDir>/files/blobs` 落地中转文件。
- `src/core/config.mjs`：加载 `config.json`、`workers.json`、`app.env`；自动发现本机 CLI（目录见 `src/core/cli-catalog.mjs` 的 26 种 `KNOWN_CLIS`）与默认模型；强制递归校验 `EXEC_CONTROL_KEYS`。
- `src/core/broker.mjs`：`LongPollBroker`，维护单调序号事件流（Hold 上限 `MAX_LONGPOLL_SEC = 40` 防云网关断连）及活跃窗口在线判定。
- `src/core/task-service.mjs`：唯一权威 A2A 八态状态机引擎（`submitted`, `working`, `input-required`, `auth-required`, `completed`, `failed`, `canceled`, `rejected`），支撑 `to: [...]` 多节点扇出、`context_id` 前情汇集、可重试故障重试、陈旧任务回收（无租约兜底 `STALE_MIN=20` 分钟；接口默认租约 `DEFAULT_TASK_LEASE_SEC=300`；守护进程存活租约 `taskLivenessLeaseSec()` = 120 秒）、通用交付物 `deliverables`、按 `actor_id` 隔离的 Leader 水位增量消费与线程游标分页/全文检索。
- `src/core/capabilities.mjs`：Agent 结构化模型目录（`model_catalog`）、运行模式（`runtime_modes`）与约束条件（`constraints`）归一化，以及派前防错校验（兼容未上报能力目录的老节点）。
- `src/core/playbooks.mjs` / `src/core/workflow-service.mjs`：4 套开箱即用协作场景模板（`research-synth`、`feature-dev`、`multi-review`、`content-pipeline`）与横纵统一多步协作引擎（支持多节点并行加 `summarize_by` 自动汇总、超 6000 字自动 `.md` 交接附件、`waiting_confirm` 人工确认/退回门控、`paused_error` 恢复，以及事后 `relay` 转交）。
- `src/core/approval-sign.mjs`：Ed25519 审批签名与验签（私钥存于 `<configDir>/approval_key.pem`），以及执行端统一验签入口 `verifyTaskApproval`。
- `src/core/approval-links.mjs` / `src/server/approval-page.mjs`：一次性审批链接（HMAC 令牌、限时、单次使用）与 `/approve/<令牌>` 确认页；审批超时等设置解析。
- `src/core/feishu-ws.mjs` / `src/core/feishu-approval.mjs`：零依赖飞书长连接（pbbp2 帧协议）与飞书应用审批卡片渠道（审批人白名单）。
- `src/templates/`：14 套单轨内置平台模板（`DEFAULT_AGENT_TEMPLATES`，由 `src/templates/index.mjs` 聚合 `src/templates/platforms/`；含 7 套纯 MCP 模板与 7 套 HTTP/CLI 模板，每套唯一绑定 `connect_mode: "mcp" | "http"` 并同步 `preferred_connect`）。配置目录若有 `agent_templates.json`，自定义模板会保留，内置元数据默认随新版刷新。`src/core/templates.mjs` 只做兼容重导出，供既有 import 路径使用。
- `src/core/webhooks.mjs` / `src/core/notifier.mjs` / `src/core/cron.mjs` / `src/core/schedules.mjs`：HMAC-SHA256 签名 Webhook 门铃（`redirect: "manual"` 防 SSRF 重定向）、飞书/Bark/Telegram/通用 Webhook 机主实时推送（含敏感凭据脱敏截断与 `schedule.leader_changed` 总管改定时审计推送）、零依赖 5 段 IANA 时区 Cron 引擎（含连续触发最小间隔检测）与双模式定时调度（`hub` 中台触发，允许 Leader 在 ≥ 30 分钟护栏内管理 + `edge` 外部自管只读铁律与打卡告警）。
- `src/core/receipt.mjs` / `src/core/session-store.mjs` / `src/core/proc.mjs` / `src/core/thinking.mjs`：CLI 命令安全渲染、`stdout` JSON/JSONL 解析、`(context_id, worker_key)` 会话续接，以及思考等级规范化/CLI 参数构造（`off | low | medium | high | max`）与模型参数防注入校验。
- `src/core/hub-runtime.mjs`：单进程拉起 Hub（SQLite + HTTP 网关 + 本机 `DeviceDaemon`）。
- `src/core/mcp-server.mjs` / `src/core/mcp/`：零依赖 MCP（JSON-RPC 2.0）。`src/core/mcp/tools.mjs` 是工具 schema 与角色访问策略的声明式注册表（`tools/list` 顺序和 `tools/call` 准入同一来源；常驻 `role=leader` 开放全部 25 个工具含自身收件箱 3 工具，`controller` 保留 21 个工具不含 `a2a_register` 与收件箱工具，`worker` 保留 7 个工具）；`src/core/mcp/present.mjs` 是线程/任务/协作流只读脱敏、回执质量评估（`evaluateReceiptQuality`）与交付物归一化的唯一出口（MCP 与 HTTP `GET /api/v1/threads/:id` 共用）；handler 只做业务执行。入口文件保持既有导出不变。只读聚合工具 `a2a_inspect`（`overview` / `task` / `context`）与全库检索工具 `a2a_search_threads` 复用同一套角色校验、多 Leader 隔离与协作流脱敏，且不写水位。Leader 侧定时任务工具组（`a2a_list_schedules` / `a2a_create_schedule` / `a2a_delete_schedule` / `a2a_run_schedule_now`）支持全网只读过滤（不刷 `last_seen` 与水位）、Hub 统一分步协作流（1~6 个 `steps` + 可选 `summarize_by` 收尾，兼容单步简写 `to`，并允许 Leader/控制端只读查看定时触发的协作流）、Leader ≥ 30 分钟防刷护栏与他人 Edge 定时只读铁律（`403 edge_self_managed`）。全部 MCP 工具（共 25 个）均声明 `outputSchema`（见 `src/core/mcp/output-schemas.mjs`）与语义对齐的 `annotations`，`tools/call` 出门前校验，失败不把残缺结果发给客户端。
- `src/server/auth.mjs` / `src/server/http-server.mjs` / `src/server/routes/`：机主口令 / `HttpOnly` Cookie 会话 / 设备 Token / Agent Token 分级鉴权与防冒充路由守卫。网关负责鉴权注入、MCP 挂载与托管 `src/web/` 控制台；REST 按域拆到 `src/server/routes/`。Leader 的 HTTP 只读范围与 MCP 一致，不会因此放开文件上传或 workflow 启动。
- `src/core/oauth.mjs` / `src/server/routes/oauth.mjs`：零依赖 MCP OAuth 2.1 + PKCE（元数据发现、动态客户端注册、零 JS 同意页授权、滚动刷新令牌与撤销）；仅在开启机主口令时启用，绝不绑定 `owner` 或 `device-worker`。
- `src/client/`：`GatewayClient`、`DeviceDaemon`（支持 `maxConcurrent` 真并发池 + 同 `(context_id, worker_key)` 串行锁）、`AgentDaemon` 与 `inbox`/`present`/`schedule` CLI 实现。
- `src/cli/`：`setup.mjs`、`doctor.mjs`、`expose.mjs`（Tailscale Funnel 与 Cloudflare WAF Bot 探针）、`service.mjs`（macOS LaunchAgent / Linux systemd + `--ensure` / Windows schtasks）、`self-restart.mjs`、`update.mjs`。后四者属于自启/自更新冻结区，非必要不顺手改。
- `src/web/`：零构建原生 HTML + CSS + Browser ESM Web 控制台。主导航是 `首页概览`、`Agent 与电脑`、`任务记录`、`定时任务`；右上角是 `设置` 与 `接入 Agent / 电脑`。
- `docs/ecosystem.md`：26 种本机 CLI 与 14 套云端/桌面单轨模板的完整清单。`docs/community-deploy/` 是 Fly.io / Render / Zeabur 的社区部署参考（不随 CI 验证）。
- `skills/`：2×2 四类 Skill（`ah`、`ah-inbox`、`a2a-leader`、`a2a-worker`）与轻量检查脚本 `skills/a2a-check/`。
- `tests/`：内置 `node:test` 测试集。`scripts/check-docs.mjs`：文档与语法守门。

## 命令

```sh
node scripts/check-docs.mjs
npm test
```

## 安全与开发约定

- **Node >= 24 ESM，零外部依赖**，注释使用简洁中文说明「为什么」。
- **指令与数据分离**：本地可执行的 `command`、`cwd`、`approval_policy` 仅读本地 `workers.json`；任何任务请求参数出现 `EXEC_CONTROL_KEYS` 直接拒收（HTTP 400）。
- **审批签名边界**：`auth-required` 仅机主（`owner`）可通过 `/api/v1/approvals/:taskId/decide` 使用 Hub 私钥签名放行；远端设备执行前必须用 `hubPublicKey` 验签。
- **多 Leader**：只读可见与发起方控制分开。水位按 `actor_id` 隔离；读工具不得写水位。
- **不提交隐私状态**：禁止提交 `.a2a-hub/`、`app.env`、`config.json`、`workers.json`、`hub.db*`、`approval_key.pem`、`runs/`、`sessions/` 与任何真实令牌。
- 未经要求不要提交、推送或发版。
