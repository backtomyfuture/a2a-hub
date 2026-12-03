# a2a-hub v2.0 协议与数据规范（权威）

## 1. A2A 八态任务生命周期

任何任务记录在其生命周期内严格位于以下八种状态之一：

| 状态 | 含义 | 允许迁移到的下一状态 |
| --- | --- | --- |
| `submitted` | 已提交排队，等待认领 | `working`, `auth-required`, `canceled`, `rejected` |
| `working` | 已由执行者锁定（持有租约 `lease_until`）执行中 | `completed`, `failed`, `submitted` (可重试/租约超时重排), `input-required`, `auth-required`, `canceled` |
| `input-required` | 执行阻塞，等待发起方或机主补充回答 | `submitted` (收到 `reply`), `auth-required` (非机主补充高危/审批任务触发重审), `canceled` |
| `auth-required` | 命中高危规则或预检策略，等待机主签名放行 | `submitted` (机主签名 `approve`), `rejected` (机主 `deny`), `canceled` |
| `completed` | 成功完成（终态，不可重开） | — |
| `failed` | 执行失败且耗尽重试预算（终态） | — |
| `canceled` | 发起方或机主主动取消（终态） | — |
| `rejected` | 审批被拒或参数违反安全策略（终态） | — |

> 例外说明（外部自管定时归档 `source = 'edge_cron'`）：外部 Bot 自管定时任务不由中台派单，平时成功或空转（`noop`）仅更新 `schedules` 打卡账本、不写 `tasks` 表；仅当运行失败（`failed`）、携带附件（`attachments`）或显式指定 `record_task: true` 时，直接写入一条终态任务（`completed` 或 `failed`）及对应的单条 `receipt` / `error` 消息，不经过 `submitted` 与 `dispatch`。

## 2. 只追加消息日志（`messages`）

每条状态跃迁都会在 `messages` 表追加一条不可篡改的记录（`dispatch`、`status`、`question`、`answer`、`auth_request`、`auth_decision`、`receipt`、`error`、`retry`、`cancel`），任何正常流转接口均不得修改或删除历史消息。

> 例外说明（机主清理终态废单 / 废线程）：仅当机主（`owner`）主动调用 `DELETE /api/v1/tasks/:id`（仅限终态任务）或 `DELETE /api/v1/threads/:contextId`（仅限不含活跃任务的线程）清理废单时，允许级联物理删除该任务 / 线程下的历史消息（`messages`）与附件关联（`file_links`）。

## 3. 核心 REST 接口总览

- **健康与发现（免鉴权）**：
  - `GET /api/v1/health`
  - `GET /.well-known/agent.json`
- **MCP OAuth 2.1 + PKCE 认证与发现**（`open` 免密模式下以下发现与 OAuth 端点统一返回 404，且 `/api/v1/mcp` 不开放 CORS）：
  - `GET /.well-known/oauth-protected-resource` 与 `GET /.well-known/oauth-protected-resource/api/v1/mcp`（RFC 9728 受保护资源元数据，`resource` 为无末尾斜杠的 `<origin>/api/v1/mcp`；公网部署建议设置 `AH_PUBLIC_URL`，未配置时仅回环反代来源采信 `X-Forwarded-*`）
  - `GET /.well-known/oauth-authorization-server` 与 `GET /.well-known/oauth-authorization-server/api/v1/mcp`（RFC 8414 授权服务器元数据）
  - `POST /oauth/register`（RFC 7591 动态客户端注册，仅支持公开客户端 `token_endpoint_auth_method = "none"`，校验 `redirect_uris` 白名单、单 IP 速率限制与 200 条上限）
  - `GET|POST /oauth/authorize`（零 JS 机主同意页，未登录先两步验证机主口令、不泄露 Agent 名单且口令校验按 IP 限流；强制 PKCE `S256`、无状态 HMAC 一次性 CSRF 令牌与严格 CSP/防嵌入头，仅允许绑定独立/云端 Agent 或外部控制端 `controller`，**严禁绑定 `owner` 或 `device-worker`**，且不开放 CORS）
  - `POST /oauth/token`（支持 `authorization_code` 与 `refresh_token` 滚动刷新；Access Token `ah_oa_` TTL 2 小时，Refresh Token `ah_or_` 每次刷新滚动续期 90 天（滑动有效期）并带 30 秒并发刷新宽限，宽限外重放旧 Refresh Token 立即吊销整条授权）
  - `POST /oauth/revoke`（RFC 7009 令牌撤销，按哈希吊销授权并在关联无手动令牌的 OAuth 控制端无剩余活跃授权时联动撤销控制端）
  - 401 发现挑战：`WWW-Authenticate`（含 `resource_metadata`，失效/过期令牌追加 `error="invalid_token"`）仅在 `/api/v1/mcp` 返回，不影响其他 REST 接口。
  - OAuth Access Token（`ah_oa_`）仅接受 `Authorization: Bearer` 请求头（绝不接受 `?token=`），且路由层纵深隔离仅放行 `/api/v1/mcp` 与 `/api/v1/files*`（其余 `/api/*` 返回 403 `oauth_scope_forbidden`）。
  - 既有 Bearer（`ah_ag_` / `ah_ctl_` / 机主）与 `/api/v1/mcp?token=` 兼容路径原样保留。
  - 边界隔离：OAuth 2.1 授权仅用于外部 MCP 客户端接入认证，与 A2A 八态任务 `auth-required`（Ed25519 机主私钥签名审批高危操作）完全分离。
- **认证与控制台状态**：
  - `GET /api/v1/auth/session`, `POST /api/v1/auth/login`, `POST /api/v1/auth/logout`
  - `GET /api/v1/state` (`owner`)
  - `GET /api/v1/status/brief`（`owner`、`leader` 或控制端 `controller`：一句话全局健康简报、全量状态计数、阻塞/异常摘要；助手在线分母不含控制端凭证）
  - `GET /api/v1/poll?since=<seq>&timeout=<sec<=40>` (`owner`)
  - 控制出口凭证（仅 `owner`）：`GET|POST /api/v1/admin/controllers`，`POST /api/v1/admin/controllers/:id/rotate`，`POST /api/v1/admin/controllers/:id/revoke`。签发 `ah_ctl_` 控制端 Token，不写入 `agents` 表；权限对齐 Leader 控制面，可管理并打卡自己的 `edge` 定时条目，不能审批、不能改 `driver=hub` 调度，也不能冒充其他发起方。签发接口不接受自选 id。MCP 入口 `/api/v1/mcp` 接受该 Token（Bearer 或过渡期 `?token=`）；`DELETE` 结束该控制端会话。HTTP 在场仅在合法 MCP 请求后续租（3 分钟），JSON-RPC 协议错误不续；stdio 随进程进出，收到 SIGINT/SIGTERM 时也会 DELETE 离场。轮换 Token 会清掉旧会话。推荐在控制台「设置 → 允许外部助手指挥中台」签发，不必先创建 Leader。机主 Token 过渡期仍可连 MCP，但不推荐（会共用水位 `actor_id=owner`）。
- **电脑宿主设备**：
  - `POST|GET /api/v1/devices`, `PATCH|DELETE /api/v1/devices/:id`, `POST /api/v1/devices/:id/rotate-token` (`owner`)
  - `POST /api/v1/devices/:id/sync`, `GET /api/v1/devices/:id/poll` (`device` 仅限自身或 `owner`)
- **Agent 管理与协作**：
  - `GET /api/v1/agents`（全网已激活能力目录，不含敏感密钥）
  - `POST /api/v1/agents`, `PATCH|DELETE /api/v1/agents/:id`, `POST /api/v1/agents/:id/rotate-token`, `GET /api/v1/agents/:id/onboarding`, `POST /api/v1/agents/:id/webhook-test` (`owner`)
  - `POST /api/v1/agents/register`, `GET /api/v1/agents/:id/{check,poll,inbox}` (`agent` 仅限自身或 `owner`)
  - `GET /api/v1/agents/:id/updates?since=<seq>&ack=<seq>&new=1&full=1&include_working=1`（`leader` 仅限自身或 `owner`；默认过滤纯 `submitted`/`working` 噪音并精简 `input_text` 与重复回执正文，保留单份回执、可重试回退及 `threads_summary`；传 `ack=<seq>` 先确认再拉取且不预推进本次新水位，实现至少投递一次；未传 `ack` 时为兼容存量客户端保持 `new=1`/`advance` 推进约定；`full=1` 返回全量任务）
- **定时调度与状态报备（`schedules`）**：
  - `GET /api/v1/schedules` (`owner`)
  - `POST /api/v1/schedules/:sid/runs`（`agent` / `controller` 自动绑定自身身份，或 `owner` 指定 `agent_id`；默认返回精简 JSON，传 `full=1` 返回完整详情）
  - `GET /api/v1/agents/:id/schedules`（`agent` / `controller` 仅限自身或 `owner`）
  - `POST /api/v1/agents/:id/schedules/:sid/runs`（`agent` / `controller` 仅限自身或 `owner`；默认返回精简 JSON，传 `full=1` 返回完整详情）
  - `PUT|DELETE /api/v1/agents/:id/schedules/:sid`（`driver='hub'` 严格限 `owner`；`driver='edge'` 限 `owner` 或该 `agent` / `controller` 本身）
  - `POST /api/v1/agents/:id/schedules/:sid/trigger`（严格限 `owner`，且仅对 `driver='hub'` 或 `triggerable=true` 的条目开放）
  - `POST /api/v1/agents/:id/schedules/:sid/ack`（严格限 `owner`；`failing` 仅消红旧失败不动排期，`missed` 清除超时告警并顺延至下个周期窗口）
  - MCP 映射（仅 Leader / 机主可见，Worker 不可见，权限与上列 REST 一致）：`a2a_list_schedules`、`a2a_create_schedule`（upsert，暂停走 `enabled: false`）、`a2a_delete_schedule`、`a2a_run_schedule_now`（仅机主，对应 `.../trigger`）
- **任务、线程、审批与文件**：
  - `POST /api/v1/tasks`（支持单目标、`to: [...]` 并发扇出，或追加 `summarize_by` 启动并行+自动汇总协作，`owner`、`leader` 或 `controller`；后两者 `from_node` 锁定为自身 id）
  - `POST /api/v1/tasks/claim`（`controller` 不可认领工人任务）
  - `POST /api/v1/tasks/:id/relay`（将已完成任务结果与经校验的附件直接接力交给下一位或多位 Agent，`owner`、有权限的 `leader` 或 `controller`）
  - `GET /api/v1/playbooks`、`POST|PUT|DELETE /api/v1/playbooks/*`（内置/自定义场景协作模板，`GET` 限 `owner`/`leader`，写删重置限 `owner`）
  - `GET|POST /api/v1/workflows/runs`、`GET /api/v1/workflows/runs/:id`、`POST /api/v1/workflows/runs/:id/{confirm,send-back,retry,skip,cancel}`（多步协作流；其中 `confirm`/`send-back`/`retry`/`skip` **严格限 `owner`**，`cancel` 限 `owner` 或发起方 `leader` / `controller`；`leader` / `controller` 可只读自己发起的流程及中台定时触发的流程，不能越权写入，也不能把新流程挂到他人 `context_id`）
  - `POST /api/v1/tasks/claim`（Device 跨启用 Worker 批量认领下一条）
  - `POST /api/v1/tasks/resolve-all`（严格限 `owner`，支持可选 `context_id` / `since_ms` 精确范围，批量将未处理的失败/已拒绝任务标为已处理以消红）
  - `POST /api/v1/tasks/:id/{claim,heartbeat,complete,fail,ask,auth,reply,cancel}`
  - `POST /api/v1/tasks/:id/{resolve,retry}`、`DELETE /api/v1/tasks/:id`（严格限 `owner`；`resolve` 标为已处理、`retry` 由机主接管同线程重派并自动消红旧失败且报告过期剔除附件、`DELETE` 仅允许删除已结束的终态任务并级联清理其历史消息）
  - `POST /api/v1/approvals/:taskId/decide`（**严格限 `owner`**，使用 Ed25519 私钥签名；注：曾触发过 `auth_request` 或策略为 `always` 的任务处于 `input-required` 时，非机主 `reply` 会作废旧审批并重开新 `request_id` 转回 `auth-required`，机主本人 `reply` 则直接恢复 `submitted`）
  - `GET /api/v1/threads`, `GET|DELETE /api/v1/threads/:contextId`（`DELETE` 严格限 `owner`，且仅允许删除不含活跃任务的线程）
  - `POST /api/v1/files`, `GET /api/v1/files/:id`, `GET /api/v1/files/:id/meta`
  - MCP 附件：`a2a_upload_file` 仅用于 **512KB（524288 字节）** 以内的内联上传；更大文件先调用 `a2a_prepare_upload`（返回占位 id 与 `upload_path`），再以同一凭据 `POST /api/v1/files`（请求头 `X-File-Id`，或 JSON/`?file_id=`）写入原始字节。上传完成后该 id 成为正式 `hub://files/<id>`，授权规则仍按上传者与任务参与方放行。
  - MCP `tools/list` 中全部工具均带 `outputSchema`；`tools/call` 成功结果出门前按 schema 校验，失败返回 `schema_mismatch` 且不把残缺结果发给客户端。

## 4. 定时任务双模式规范（`hub` / `edge`）

- **默认时区**：未显式指定 `timezone` 时统一使用 Hub 配置的 `AH_TIMEZONE`（默认固定为 `Asia/Shanghai`），不读取运行宿主机系统时区，确保云端容器（UTC）与控制台展示一致。
- **中台派发（`driver = 'hub'`）**：`owner` 全权，总管 Agent / 控制端可在 ≥ 30 分钟最小间隔护栏内管理（并向机主推送审计通知）。中台定时统一为分步白盒协作流：1~6 个自定义执行步骤 `steps`（每步含 `name` / `agents` / `instruction` 及可选布尔门禁 `gate`；兼容单步简写 `to` 落库为 1 步）+ 可选 1 个收尾 Agent（`summarize_by` / `summarize_prompt`）。由 Hub 内置 5 段 Cron / 间隔引擎到期统一调用 `WorkflowService.startRun`，固定采用「每次新建独立记录（`per_run`）+ 上轮未完跳过重入（`skip`）+ 休眠合并补跑一次（`fire_once`）」。
  - **步骤门禁（`gate`）与早退（`flow_action`）**：完结回执支持可选 `flow_action`（`continue` / `stop`，非法值返回 `400 invalid_flow_action`；无结构化字段时协作引擎兼容读取回执正文末行纯文本独占的 `[A2A_FLOW: CONTINUE]` / `[A2A_FLOW: STOP]`）。非末步任一任务判定 `stop` 时优先触发早退（高于 `confirm_after`），后续步骤置 `skipped` 并静默完成（`early_stopped: true`，不触发外部完成推送）；`gate: true` 且存在后续步骤时若无人 `stop` 且任一任务未给出 `continue`，按 fail-closed 停在 `paused_error`（`gate_blocked: true`）等待机主处理。
- **外部自管（`driver = 'edge'`）**：由外部 Agent 或脚本自身定时器驱动，跑完单步调用 `runs` 报备（首次上报自动建档且 `triggerable = false`）。结果判定遵循三条确定性规则：非空 `error`（或 `outcome='failed'`）计失败，`noop: true`（或 `outcome='noop'`）计空转，其余均计成功（`completed`）。预期完成窗口按 `next_run_at + last_duration_ms + grace_sec` 计算（未设 `grace_sec` 时取周期的 50%，下限 30 秒、上限 7200 秒），超时未报且本轮未告警时推送一次 `schedule.missed` 告警。
