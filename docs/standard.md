# a2a-hub v2.0 协议与数据规范（权威）

## 1. A2A 八态任务生命周期

任何任务记录在其生命周期内严格位于以下八种状态之一：

| 状态 | 含义 | 允许迁移到的下一状态 |
| --- | --- | --- |
| `submitted` | 已提交排队，等待认领 | `working`, `auth-required`, `canceled`, `rejected` |
| `working` | 已由执行者锁定（持有租约 `lease_until`）执行中 | `completed`, `failed`, `submitted` (可重试/租约超时重排), `input-required`, `auth-required`, `canceled` |
| `input-required` | 执行阻塞，等待发起方或机主补充回答 | `submitted` (收到 `reply`), `auth-required` (非机主补充高危/审批任务触发重审), `canceled` |
| `auth-required` | 命中高危规则或预检策略，等待机主确认放行 | `submitted` (机主批准 `approve`), `rejected` (机主 `deny`), `canceled` |
| `completed` | 成功完成（终态，不可重开） | — |
| `failed` | 执行失败且耗尽重试预算（终态） | — |
| `canceled` | 发起方或机主主动取消（终态） | — |
| `rejected` | 审批被拒或参数违反安全策略（终态） | — |

> 例外说明（外部自管定时归档 `source = 'edge_cron'`）：外部 Bot 自管定时任务不由中台派单，平时成功或空转（`noop`）仅更新 `schedules` 打卡账本、不写 `tasks` 表；仅当运行失败（`failed`）、携带附件（`attachments`）或显式指定 `record_task: true` 时，直接写入一条终态任务（`completed` 或 `failed`）及对应的单条 `receipt` / `error` 消息，不经过 `submitted` 与 `dispatch`。

## 2. 只追加消息日志（`messages`）与工作动态（`task_activities`）

每条状态跃迁都会在 `messages` 表追加一条不可篡改的记录（`dispatch`、`status`、`question`、`answer`、`auth_request`、`auth_decision`、`receipt`、`error`、`retry`、`cancel`），任何正常流转接口均不得修改或删除历史消息。

独立表 `task_activities`（Schema v8）用于记录执行中任务（`state = 'working'`）的细粒度工作动态与关键发现（`kind = 'progress' | 'finding' | 'system'`），严格与 `messages` 状态跃迁账本解耦：`progress` 上报不改写任务状态、不刷新租约、不推进 Leader `updates` 水位；而活跃负责人协作链子任务上报 `finding` 后，在事务提交后基于首条未消费 `finding.created_at` 调度 3～5 秒固定合并窗口（默认 `4000ms`），触发统一的 5 步无死锁中途唤醒评估与负责人双向指示通道（`pending_instructions`）。每条动态显式区分来源（`source_type: "system" | "agent_self_report"`），并映射到 A2A `TaskStatusUpdateEvent`（`state: "working", final: false`）语义。

针对本机 T3 Code（`t3`）执行节点的运行期可观测性，`DeviceDaemon` 采用独立于心跳循环的只读旁路微脉搏（默认 15 秒串行非重入采样：CLI 模式走 `t3 thread show --json --messages 1`，已授权原生通道时复用 MCP `t3_thread_read`），将最新脱敏快照写入既有 `tasks.progress_json.t3_pulse` 随心跳上报，绝不写入 `task_activities` 历史表且采样异常时静默保留上次成功快照（`stale: true`）；Web 控制台结合 `pageHostname` 与环回地址判定跨设备链接可达性，对本地仅可访线程展示本机打开指引，对 `pending_request_count > 0` 展示中性「T3 有待处理请求」提示。未启用本机 T3 MCP 时，CLI 模式 `steer_mode=none`，运行中纠偏由 API 显式拒绝；启用 `ah workers auth t3` 后改走同 thread 的 MCP `steer`/`interrupt`，并以 `t3_thread_wait` 作为权威终态判定（CLI 薄客户端路径仍以 `t3 thread start/send --wait --json` 为准，评估见 [docs/issue-185-m3-evaluation.md](issue-185-m3-evaluation.md)）。

> 例外说明（机主清理终态废单 / 废线程）：仅当机主（`owner`）主动调用 `DELETE /api/v1/tasks/:id`（仅限终态任务）或 `DELETE /api/v1/threads/:contextId`（仅限不含活跃任务的线程）清理废单时，允许级联物理删除该任务 / 线程下的历史消息（`messages`）、工作动态（`task_activities`）与附件关联（`file_links`）。

## 3. 核心 REST 接口总览

- **健康与发现（免鉴权）**：
  - `GET /api/v1/health`
  - `GET /.well-known/agent.json`
- **MCP OAuth 2.1 + PKCE 认证与发现**（始终启用，拒绝任何绕过；`/api/v1/mcp` 仅开放给通过 OAuth 2.1 授权的 Agent 与控制端）：
  - `GET /.well-known/oauth-protected-resource` 与 `GET /.well-known/oauth-protected-resource/api/v1/mcp`（RFC 9728 受保护资源元数据，`resource` 为无末尾斜杠的 `<origin>/api/v1/mcp`；公网部署建议设置 `AH_PUBLIC_URL`，未配置时仅回环反代来源采信 `X-Forwarded-*`）
  - `GET /.well-known/oauth-authorization-server` 与 `GET /.well-known/oauth-authorization-server/api/v1/mcp`（RFC 8414 授权服务器元数据）
  - `POST /oauth/register`（RFC 7591 动态客户端注册，仅支持公开客户端 `token_endpoint_auth_method = "none"`，校验 `redirect_uris` 白名单、单 IP 速率限制与 200 条上限）
  - `GET|POST /oauth/authorize`（零 JS 机主同意页，未登录先两步验证机主口令、不泄露 Agent 名单且口令校验按 IP 限流；强制 PKCE `S256`、无状态 HMAC 一次性 CSRF 令牌与严格 CSP/防嵌入头，仅允许绑定独立/云端 Agent 或外部控制端 `controller`，**严禁绑定 `owner` 或 `device-worker`**，且不开放 CORS）
  - `POST /oauth/token`（支持 `authorization_code` 与 `refresh_token` 滚动刷新；Access Token `ah_oa_` TTL 2 小时，Refresh Token `ah_or_` 每次刷新滚动续期 90 天（滑动有效期）并带 30 秒并发刷新宽限，宽限外重放旧 Refresh Token 立即吊销整条授权）
  - `POST /oauth/revoke`（RFC 7009 令牌撤销，按哈希吊销授权并在关联 OAuth 控制端无剩余活跃授权时联动撤销控制端）
  - 401 发现挑战：`WWW-Authenticate`（含 `resource_metadata`，失效/过期/非 OAuth 令牌追加 `error="invalid_token"`）仅在 `/api/v1/mcp` 返回，不影响其他 REST 接口。
  - `/api/v1/mcp` 与 OAuth 边界：`ah_oa_` 及所有鉴权均不接受 `?token=`；OAuth Access Token 在路由层纵深隔离仅放行 `/api/v1/mcp` 与 `/api/v1/files*`（其余 `/api/*` 返回 `403 oauth_scope_forbidden`）。`/api/v1/mcp` 已下线静态控制端 Token、Owner Token 与 `ah mcp` stdio 桥接。
  - 边界隔离：OAuth 2.1 授权仅用于外部 MCP 客户端接入认证，与 A2A 八态任务 `auth-required`（机主审批高危操作，`from_node === "owner"`）完全分离。
- **认证与控制台状态**：
  - `GET /api/v1/auth/session`, `POST /api/v1/auth/login`, `POST /api/v1/auth/logout`（控制台使用 `HttpOnly; SameSite=Lax` 的 `ah_session` Cookie 或本机一次性 `?login=` 码登录，不提供 `?token=` 直登）
  - `GET /api/v1/state` (`owner`)
  - `GET /api/v1/status/brief`（`owner`、`leader` 或控制端 `controller`：一句话全局健康简报、全量状态计数、阻塞/异常摘要；助手在线分母不含控制端）
  - `GET /api/v1/poll?since=<seq>&timeout=<sec<=40>` (`owner`)
  - 控制出口管理（仅 `owner`）：`GET /api/v1/admin/controllers`、`POST|DELETE /api/v1/admin/controllers/:id/revoke`。外部控制端统一经 OAuth 2.1 同意页创建/复用并写入 `agents` 表（`kind='controller'`）；权限对齐 Leader 控制面，可管理并打卡自己的 `edge` 定时条目，不能审批、不能改他人 `edge` 调度，也不能冒充其他发起方。`DELETE /api/v1/mcp` 结束控制端在线会话；`GET /api/v1/admin/controllers` 返回各控制端及其活跃 `oauth_grants`；撤销即吊销关联授权并立即清理在场会话。
- **电脑宿主设备**：
  - `POST|GET /api/v1/devices`, `PATCH|DELETE /api/v1/devices/:id`, `POST /api/v1/devices/:id/rotate-token` (`owner`)
  - `POST /api/v1/devices/:id/sync`, `GET /api/v1/devices/:id/poll` (`device` 仅限自身或 `owner`)
- **Agent 管理与协作**：
  - `GET /api/v1/agents`（全网已激活能力目录，不含敏感密钥）
  - `POST /api/v1/agents`, `PATCH|DELETE /api/v1/agents/:id`, `POST /api/v1/agents/:id/rotate-token`, `GET /api/v1/agents/:id/onboarding`, `POST /api/v1/agents/:id/webhook-test` (`owner`；其中 `POST`/`PATCH` 严格校验 `role` 仅允许 `"leader"` 或 `"worker"`，MCP 模板禁止轮换静态 Token)
  - `POST /api/v1/agents/register`, `GET /api/v1/agents/:id/{check,poll}` (`agent` 仅限自身或 `owner`)
  - `GET /api/v1/agents/:id/updates?since=<seq>&ack=<seq>&new=1&full=1&include_working=1`（`leader` 仅限自身或 `owner`；默认过滤纯 `submitted`/`working` 噪音并精简 `input_text` 与重复回执正文，保留单份回执、可重试回退及 `threads_summary`；传 `ack=<seq>` 先确认再拉取且不预推进本次新水位，实现至少投递一次；未传 `ack` 时为兼容存量客户端保持 `new=1`/`advance` 推进约定；`full=1` 返回全量任务）
- **定时调度与状态报备（`schedules`）**：
  - `GET /api/v1/schedules`（支持可选 `?agent_id=` 过滤：机主 / Leader / 控制端可看全量或按 `agent_id` 过滤，Worker 只能看自身）
  - `POST /api/v1/schedules`、`PUT|DELETE /api/v1/schedules/:sid`（统一收口于 `/api/v1/schedules/*`，无旧 `/api/v1/agents/:id/schedules/*` 路由；通过 `agent_id` 或 `driver='edge'` 区分对象：未传或 `__hub__` 为中台定时，限 `owner` 或受 ≥ 30 分钟护栏约束的 `leader` / `controller`；传具体 `agent_id` 或 `driver='edge'` 为该 Agent 的 Edge 定时，限 `owner` 或该 `agent` / `controller` 本身；若调用方为 `agent` / `controller` 且未显式指定 `agent_id` / `driver` 时 Hub 与自身 Edge 同名共存，返回 `409 ambiguous_schedule_id`）
  - `POST /api/v1/schedules/:sid/runs`（`agent` / `controller` 自动绑定自身身份，或 `owner` 指定 `agent_id`；默认返回精简 JSON，传 `full=1` 返回完整详情）
  - `POST /api/v1/schedules/:sid/trigger`（支持 `agent_id`，未传按 Hub 处理；Hub 限 `owner` / `leader`，Edge 严格限 `owner` 且仅对 `triggerable=true` 开放）
  - `POST /api/v1/schedules/:sid/ack`（支持 `agent_id`，未传按 Hub 处理；`failing` 仅消红旧失败不动排期，`missed` 清除超时告警并顺延至下个周期窗口）
  - MCP 映射（仅 Leader / 机主可见，Worker 不可见，权限与上列 REST 一致）：`a2a_list_schedules`、`a2a_create_schedule`（upsert，暂停走 `enabled: false`）、`a2a_delete_schedule`、`a2a_run_schedule_now`（对应 `.../trigger`）
- **任务、线程、审批与文件**：
  - `POST /api/v1/tasks`（支持单目标、`to: [...]` 并发扇出，或追加 `summarize_by` 启动并行+自动汇总协作，`owner`、`leader` 或 `controller`；后两者 `from_node` 锁定为自身 id）
  - `POST /api/v1/tasks/claim`（`controller` 不可认领工人任务）
  - `POST /api/v1/tasks/:id/relay`（将已完成任务结果与经校验的附件直接接力交给下一位或多位 Agent，`owner`、有权限的 `leader` 或 `controller`）
  - `GET /api/v1/playbooks`、`POST|PUT|DELETE /api/v1/playbooks/*`（内置/自定义场景协作模板，`GET` 限 `owner`/`leader`，写删重置限 `owner`）
  - `GET|POST /api/v1/workflows/runs`、`GET /api/v1/workflows/runs/:id`、`POST /api/v1/workflows/runs/:id/{confirm,send-back,retry,skip,cancel}`（多步协作流；其中 `confirm`/`send-back`/`retry`/`skip` **严格限 `owner`**，`cancel` 限 `owner` 或发起方 `leader` / `controller`；`leader` / `controller` 可只读自己发起的流程及中台定时触发的流程，不能越权写入，也不能把新流程挂到他人 `context_id`）
  - `POST /api/v1/tasks/claim`（Device 跨启用 Worker 批量认领下一条）
  - `POST /api/v1/tasks/resolve-all`（严格限 `owner`，支持可选 `context_id` / `since_ms` 精确范围，批量将未处理的失败/已拒绝任务标为已处理以消红）
  - `POST /api/v1/tasks/:id/{claim,heartbeat,complete,fail,ask,auth,reply,cancel}`
  - `POST /api/v1/tasks/:id/instructions`（向运行中任务下发双向指示：对 `native` 节点自动去重走实时 `steer`，对 `restart` / `none` 节点写入非破坏性的 `progress.pending_instructions` 随后续 `reportActivity` / `ah report` 响应体顺带送达）
  - `POST /api/v1/tasks/:id/activities`、`GET /api/v1/tasks/:id/activities?scope=chain|task&after_id=<id>&limit=<n>`（工作动态上报与只读查询；写入严格校验 `task.state === 'working'`、`to_agent_id` 与有效 `claim_token`、`body <= 2000` 字（按原文校验后再做脱敏）、`evidence.type` 枚举白名单、附件证据权限边界及 `dedupe_key` 幂等/内容冲突 `409`（服务层兼容升级前存量明文行的同键重试）；服务端在入库（`body` 与 `evidence` 的 `label`/非 `hub://files/` 引用均先脱敏再截断，脱敏在幂等比对前执行）、读回（`presentTaskActivity`）与 Coordinator 唤醒拼装三处统一幂等调用 `redactSensitiveText` 作为数据卫生兜底；支持通过 `ack_instruction_ids` 显式按 ID 确认待确认指示并将 `pending_instructions` 顺带返回给执行方；查询按任务链 `root_task_id` 或单任务游标分页，绝不修改任务状态或推进水位）
  - `POST /api/v1/tasks/:id/{resolve,retry}`、`DELETE /api/v1/tasks/:id`（严格限 `owner`；`resolve` 标为已处理、`retry` 由机主接管同线程重派并自动消红旧失败且报告过期剔除附件、`DELETE` 仅允许删除已结束的终态任务并级联清理其历史消息与工作动态）
  - `POST /api/v1/approvals/:taskId/decide`（**严格限 `owner`**，落库 `auth_decision` 消息强制锁定 `from_node = "owner"` 并绑定最新 `request_id`；注：曾触发过 `auth_request` 或策略为 `always` 的任务处于 `input-required` 时，非机主 `reply` 会作废旧审批并重开新 `request_id` 转回 `auth-required`，机主本人 `reply` 则直接恢复 `submitted`）
  - `GET /api/v1/threads`（支持 `?summary=1&limit=30&cursor=<c>` 返回不含 `tasks[]` 的轻摘要列表及 `next_cursor` / `has_more`；支持 `?summary=1&view=attention` 仅向机主及具备全局读取权限的 `leader`/`controller` 开放，普通 `worker` 返回 `403`，**仅限 `summary=1` 且禁止附带 `agent` 过滤**（分别返回 `400 summary_required` / `400 agent_filter_not_supported`，防止放大完整响应或裁切同线程兄弟任务影响分类），复用 `ATTENTION_PRED` 无来源限制选取候选上下文并聚合完整可见状态，单请求最多返回 1,000 个候选并带可续查 `next_cursor` / `has_more`；非法 `view` 返回 `400 invalid_view`；不写水位；默认未传 `summary=1` 维持旧契约返回完整 `tasks[]` 且保留既有 HTTP/MCP `scope=mine` 语义。每条线程摘要按可信调度元数据 `source`、`schedule_id`、`run_id`/同 `(context_id, schedule_id)` 证据与 `schedules` 定义（不依赖标题前缀，也不把继承自事件触发的子任务/重试误判为定时）派生只读 `is_scheduled`、`is_cron`、`is_event`、`has_manual`，详情 `GET /api/v1/threads/:contextId` 对已确认调度来源的任务附只读 `origin_kind`；**仅**在 `?summary=1` 且调用方为受限 `worker` 时过滤他人 `workflow`、`coordinator` 与不可见首任务标题/发起人，且失败吸收仅基于可见 `coordinator` 计算（防止隐藏状态差分泄露））、`GET|DELETE /api/v1/threads/:contextId`（`DELETE` 严格限 `owner`，且仅允许删除不含活跃任务的线程）
  - `POST /api/v1/files`, `GET /api/v1/files/:id`, `GET /api/v1/files/:id/meta`
  - MCP 附件：`a2a_upload_file` 仅用于 **512KB（524288 字节）** 以内的内联上传；更大文件由具备 HTTP 凭据的客户端一步 `POST /api/v1/files` 直传（上限 50MB）。上传成功后返回 `hub://files/<id>`，授权规则仍按上传者与任务参与方放行。
  - MCP `tools/list` 中全部工具均带 `outputSchema`；`tools/call` 成功结果出门前按 schema 校验，失败返回 `schema_mismatch` 且不把残缺结果发给客户端。

## 4. 定时任务双模式规范（`hub` / `edge`）

- **默认时区**：未显式指定 `timezone` 时统一使用 Hub 配置的 `AH_TIMEZONE`（默认固定为 `Asia/Shanghai`），不读取运行宿主机系统时区，确保云端容器（UTC）与控制台展示一致。
- **中台派发（`driver = 'hub'`）**：`owner` 全权，总管 Agent / 控制端可在 ≥ 30 分钟最小间隔护栏内管理（并向机主推送审计通知）。中台定时统一为分步白盒协作流：1~6 个自定义执行步骤 `steps`（每步含 `name` / `agents` / `instruction` 及可选布尔门禁 `gate`；兼容单步简写 `to` 落库为 1 步）+ 可选 1 个收尾 Agent（`summarize_by` / `summarize_prompt`）。由 Hub 内置 5 段 Cron / 间隔引擎到期统一调用 `WorkflowService.startRun`，固定采用「每次新建独立记录（`per_run`）+ 上轮未完跳过重入（`skip`）+ 休眠合并补跑一次（`fire_once`）」。
  - **步骤门禁（`gate`）与早退（`flow_action`）**：完结回执支持可选 `flow_action`（`continue` / `stop`，非法值返回 `400 invalid_flow_action`；无结构化字段时协作引擎兼容读取回执正文末行纯文本独占的 `[A2A_FLOW: CONTINUE]` / `[A2A_FLOW: STOP]`）。非末步任一任务判定 `stop` 时优先触发早退（高于 `confirm_after`），后续步骤置 `skipped` 并静默完成（`early_stopped: true`，不触发外部完成推送）；`gate: true` 且存在后续步骤时若无人 `stop` 且任一任务未给出 `continue`，按 fail-closed 停在 `paused_error`（`gate_blocked: true`）等待机主处理。
- **外部自管（`driver = 'edge'`）**：由外部 Agent 或脚本自身定时器驱动，跑完单步调用 `runs` 报备（首次上报自动建档且 `triggerable = false`）。结果判定遵循三条确定性规则：非空 `error`（或 `outcome='failed'`）计失败，`noop: true`（或 `outcome='noop'`）计空转，其余均计成功（`completed`）。预期完成窗口按 `next_run_at + last_duration_ms + grace_sec` 计算（未设 `grace_sec` 时取周期的 50%，下限 30 秒、上限 7200 秒），超时未报且本轮未告警时推送一次 `schedule.missed` 告警。
