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

针对本机 T3 Code（`t3`）执行节点的运行期可观测性，`DeviceDaemon` 采用独立于心跳循环的只读旁路微脉搏（默认 15 秒串行非重入采样：CLI 模式走 `t3 thread show --json --messages 1`，已授权原生通道时复用 MCP `t3_thread_read`），将最新脱敏快照写入既有 `tasks.progress_json.t3_pulse` 随心跳上报，绝不写入 `task_activities` 历史表；在确认本任务实际取得的可靠 `runId` 前保持中性摘要（`summary: ""`），拒绝凭 `latestRunId` 差集或“新建线程”推断归属（防并发第三方串台），终态 `complete`/`ask`/`fail` 回查线程时同样严格启用 `strictRunId` + `confirmedRunIds`（绝不将异轮/缺 ID 文本写入正式回执、错误或追问，且 `fail` 在未确证 `runId` 时保守禁止自动瞬态重跑），采样异常时静默保留上次成功快照（`stale: true`）。如需在终态回看公开阶段性回复，本机 T3 Worker 提供默认开启的历史过程摘录开关（设备侧 `resolveT3TranscriptExcerptsEnabled(worker)` 对未写字段返回 `true`、显式 `false` 关闭、非法非布尔值 fail-closed 返回 `false`，统一遵循非脚本 `isT3Worker` 判定；位于本机 `workers.json` 与本机节点设置面板，面板仅依据服务端投影的布尔字段显示，经 `PATCH /workers/:key/transcript-excerpts` 仅原地切换单个布尔字段而不重建条目或回传 `command`；控制台设备抽屉亦在 `AH_REMOTE_DEVICE_SETTINGS=1` 门控下支持 `worker_transcript_excerpts` 远端切换并呈现 `已开启` / `已关闭` / `仅本机管理` / `设备离线` / `需升级` 5 态提示，且明确告知会脱敏上传至 Hub 并对有读权限的角色含 Leader 可见）：MCP 模式零额外读取复用终态 `t3_thread_read(view="messages", limit=100)`（回答挂起问题 `respond` 成功后直接绑定回答前确证的待答 `runId`、省去冗余事后脉冲回读，绝不回退 `t3_thread_send` 或 CLI 重发；回答前边界或 ID 未知时返回 `unconfirmed` 并明示 T3 侧可能仍在继续，同时不发无 `runId` 的线程级中断以免误停并发第三方运行；按回答前边界排除同 `run` 历史消息；若长最终答复占满 30KB 预算或响应含 `earlierPosition`，则不发额外补读并持久化为部分记录/无阶段记录），CLI 模式仅在终态成功（`isCompleted === true`）且非 `resumeAfterQuestion` 时独立异步补最多 1 次只读查询（`messages=30`、超时 `<= 5s`、512 KiB `maxBuffer`），CLI 失败/中断或同 `run` 回答追问无可靠边界时不采集片段，绝不延迟正式回执、续租或后续领单。已知边界：T3 CLI `--wait --json` 仅在退出时一次性返回最终 `runId`，因此静默 CLI 运行期摘要保持中性且委派唤醒时无法覆盖仅凭结果无法确证归属的主轮/中间轮；MCP 委派唤醒仅覆盖已回传 `runId` 的轮次（缺失身份保守排除）。摘录严格按本任务实际获得的 `runId` 集合归属（排除隐藏思考、用户、工具、继承、旧轮、截断片段、噪声/纯凭据及各轮最终回答；端侧与服务端共用保守纯文本过滤，剥离简单非嵌套思考块后，残留任意类 XML/HTML 标签含闭合/属性/命名空间/实体转义、代码围栏 ` ``` ` / `~~~` 及特殊 `<|...|>` 控制 token 一律整条丢弃，不修改正式回执内容，保留普通数学比较如 `a < b`、`a<b && c>d`、`x<=3`；真实 T3 MCP `visibility="local"` 必须同时满足 `sourceThreadId === threadId`、`creationSource === "provider"`、`status === "completed"` 与明确消息 ID），先脱敏再截断（绝不腰斩 `[REDACTED]`）。仅当节点同步声明 `metadata.save_transcript_excerpts === true` 且终态 `complete`/`fail` 提交成功后才签发短期单次内存授权（`ah_tr_`，TTL 60 秒、绑定原设备/任务/轮次、`submitted` 重试不签发、同内容重放幂等、异内容 `409`；签发与回调异常被隔离，绝不影响已提交终态回执或泄露令牌），经 `POST /api/v1/tasks/:id/transcript-excerpts` 独立补写至 `task_activities`（复用 `kind='system'` 与服务端保留前缀 `sys:runtime_transcript:`，可选 `:m` 标记工作态里程碑、可选 `:p` 后缀持久化“部分记录”标记，覆盖 `truncated`/`hasMore`/`earlierPosition`/超 30 条上限，零新列；每任务累计最多 30 条 × 500 字符，其中工作态结构化里程碑 ≤ 10 条，读侧投影为 `source_type: "runtime_transcript"` 且强制 `evidence: []`，无消息时间戳时标记 `time_source: "captured"`）；零修改任务状态、`updated_at`、`lease_until`、`changed_seq`、水位、预算、协调唤醒或回执。`sendTaskInstruction()` 的 `delivery_hint` 仅在存在当前有效 `claim_token` 的真实 `progress`/`finding` 自报后消除（保留 `native_steer` 语义）。Web 控制台节点「查看过程」按需走 `GET /api/v1/tasks/:id/activities?scope=task&after_id=…` 全分页（非终态节点与预取数据合并去重并按 `after_id` 增量续读，任务状态变更含进入终态时补一次 `after_id` 尾读防漏最后一条，首页加载失败但已有预取时仍显式呈现失败与重试，切线程/晚到失效时复位 `loading` 标 `stale`），混合时间稳定排序并明确标注「助手执行过程摘录」、「部分记录」（区别于「部分加载」）与采集时间；晚到 `task.activities_updated` 仅作为无序号 SSE 缓存失效信号精准刷新当前选中且已展开节点。兼容边界：旧 Hub 不签发授权、默认关节点不签发授权、旧设备不上报时均静默降级为无过程摘录，回退只需关闭开关或回退版本且不删除既有记录。Web 控制台结合 `pageHostname` 与环回地址判定跨设备链接可达性，对本地仅可访线程展示本机打开指引，对 `pending_request_count > 0` 展示中性「T3 有待处理请求」提示。未启用本机 T3 MCP 时，CLI 模式 `steer_mode=none`，运行中纠偏由 API 显式拒绝；启用 `ah workers auth t3` 后改走同 thread 的 MCP `steer`/`interrupt`（默认 `t3_thread_send(mode: "auto")` 统一处理 `steered | queued | started | restarted`，在 `settling` 阶段允许软唤醒主线程而不强杀子线程；超时/断网/未知错误返回 `unknown` 且严禁换 `clientRequestId` 重发或回退 `restart`；仅在 T3 明确拒绝 `auto` 参数/枚举时兼容回退旧路径 `steer → queue / restart → queue`；`waitForRun` 在普通完成与 `settling` 结算分支共用去重且校验未结算的 `followUpRunIds` 消费、以在途发送屏障 `_steerInFlight` 防提前结案、在最终回读前同步置位 `_steerClosed` 拦截迟到纠偏返回 `too_late`，并仅用独立 `sliceAbort` 缩短旧等待切片而不重置总超时），并以 `t3_thread_wait` 作为权威终态判定（CLI 薄客户端路径仍以 `t3 thread start/send --wait --json` 为准，评估见 [docs/issue-185-m3-evaluation.md](issue-185-m3-evaluation.md)）。

> 例外说明（机主清理终态废单 / 废线程）：仅当机主（`owner`）主动调用 `DELETE /api/v1/tasks/:id`（仅限终态任务）或 `DELETE /api/v1/threads/:contextId`（仅限不含活跃任务的线程）清理废单时，允许级联物理删除该任务 / 线程下的历史消息（`messages`）、工作动态（`task_activities`）与附件关联（`file_links`）。

## 3. 核心 REST 接口总览

- **健康与发现（免鉴权）**：
  - `GET /api/v1/health`
  - `GET /.well-known/agent.json`
- **MCP OAuth 2.1 + PKCE 认证与发现**（始终启用，拒绝任何绕过；通用入口允许已授权的 Agent 和控制端，专属入口只允许对应 Agent）：
  - `GET|OPTIONS /.well-known/oauth-protected-resource`、`GET|OPTIONS /.well-known/oauth-protected-resource/api/v1/mcp` 与 `GET|OPTIONS /.well-known/oauth-protected-resource/api/v1/mcp/agents/:agent_id`（RFC 9728 受保护资源元数据，`resource` 精确为无末尾斜杠的 `<origin>/api/v1/mcp` 或 `<origin>/api/v1/mcp/agents/:agent_id`，`authorization_servers` 仍为根 origin；公网部署建议设置 `AH_PUBLIC_URL`，未配置时仅回环反代来源采信 `X-Forwarded-*`；未登录仅校验 ID 格式，不查数据库，零枚举泄漏）
  - `GET|OPTIONS /.well-known/oauth-authorization-server`、`GET|OPTIONS /.well-known/oauth-authorization-server/api/v1/mcp` 与兼容别名 `GET|OPTIONS /.well-known/oauth-authorization-server/api/v1/mcp/agents/:agent_id`（RFC 8414 授权服务器元数据，`issuer` 仍为根 origin）
  - 原始路径与资源严格校验：对照原始路径和 `new URL()` 解析结果，合法 `agent_id` 仅允许 `[A-Za-z0-9._-]+` 并排除单独 `.` / `..` 及系统保留字（`__hub__`、`owner`）；专属地址禁止百分号编码、点段、反斜杠、路径折叠、尾斜杠、查询参数与片段。一次请求只支持一个 `resource`，禁止携带凭据、查询参数或片段。通用 `resource` 仍兼容末尾的斜杠。
  - `POST /oauth/register`（RFC 7591 动态客户端注册，仅支持公开客户端 `token_endpoint_auth_method = "none"`，校验 `redirect_uris` 白名单、单 IP 速率限制与 200 条上限）
  - `GET|POST /oauth/authorize`（零 JS 机主同意页，未登录先两步验证机主口令、不泄露 Agent 名单或目标存在性且口令校验按 IP 限流；强制 PKCE `S256`、浏览器级绑定 Cookie 与单次表单 nonce 解耦并 HMAC 绑定完整授权意图（`client_id` / `redirect_uri` / `response_type` / `code_challenge` / `code_challenge_method` / `scope` / `resource` / `state`）防同步篡改 `target+resource`，支持同浏览器多标签乱序与语言切换；专属 `resource` 登录后渲染单助手一键确认卡（不存在返回 404、`device-worker`/`controller` 返回 403 HTML 不重定向），审批时二次核验 `target` 与身份，通用资源或缺少 `resource` 时保留原身份选择页；**严禁绑定 `owner` 或 `device-worker`**，且不开放 CORS）
  - `POST /oauth/token`（支持 `authorization_code` 与 `refresh_token` 滚动刷新；换票保留显式 `resource` 一致性，缺传时仍按签发目标约束；Access Token `ah_oa_` TTL 2 小时，Refresh Token `ah_or_` 每次刷新滚动续期 90 天并带 30 秒并发刷新宽限。普通刷新与宽限缓存返回前校验专属 `resource` 与身份 ID 和类型，不匹配返回 `400 invalid_target` 且不错误轮换；超宽限旧 Refresh Token 先行触发整条授权吊销，避免借错配 `resource` 绕过吊销）
  - `POST /oauth/revoke`（RFC 7009 令牌撤销，按哈希吊销授权并在关联 OAuth 控制端无剩余活跃授权时联动撤销控制端）
  - 401 发现挑战与专属身份强匹配：`WWW-Authenticate`（`resource_metadata` 精确指向同路径元数据，失效/过期/非 OAuth 令牌追加 `error="invalid_token"`）仅在 MCP 端点返回；访问专属 `/api/v1/mcp/agents/:agent_id` 时有效 OAuth Token 必须满足 `actor.kind === "agent" && actor.id === agent_id`，否则返回 `403 mcp_agent_mismatch`（不查目标存在性、无业务副作用）。通用入口与同身份专属入口可共用同一份有效凭据。
  - `/api/v1/mcp*` 与 OAuth 边界：`ah_oa_` 及所有鉴权均不接受 `?token=`；OAuth Access Token 在路由层纵深隔离仅放行 `/api/v1/mcp`、合法 `/api/v1/mcp/agents/:agent_id` 与 `/api/v1/files*`（其余 `/api/*` 返回 `403 oauth_scope_forbidden`）。`/api/v1/mcp` 已下线静态控制端 Token、Owner Token 与 `ah mcp` stdio 桥接。
  - 分期策略与验证限制：当前阶段仅 `grok-build` 默认将 `mcp_url` 设为专属 `/api/v1/mcp/agents/:agent_id`（并在控制台跳过重复的折叠试用入口），既有 8 套 MCP 模板保留通用 `/api/v1/mcp` 不变、不全量切换、不重写提示词、不加全局开关；服务端在 `mcp_onboarding` 中为合法独立/云端 MCP 助手轻量附加 `agent_mcp_url`，供机主在助手详情现有 MCP 区域折叠展开试用。创建助手时拒绝 `.` / `..` 与系统保留字，空 `id` 或前端自动预填的模板默认代号（`id_is_default: true`）顺延 `-2`/`-3`，手输冲突原样 `409`。跨客户端 URL 索引去重、`resource` 携带差异与并发刷新仍需真实客户端实机验证。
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
  - MCP 映射（共 20 个工具；Leader 20、Controller 14、Worker 11、缺失/未知角色严守 7 最小权限工具）：`a2a_list_schedules`（Worker 瘦身版仅只读查自身 `edge`，不刷 `last_seen_at` 与水位）、`a2a_create_schedule`（upsert，暂停走 `enabled: false`；Worker 瘦身版仅管自身 `edge`，无频率须显式 `enabled: false`）、`a2a_delete_schedule`（Worker 仅删自身 `edge`）、`a2a_schedule_checkin`（Worker/Leader 共享轻量自管打卡，直通 `recordEdgeRun`，首次打卡可自动建档）、`a2a_run_schedule_now`（仅 Leader/Controller 可见，对应 `.../trigger`）
- **任务、线程、审批与文件**：
  - `POST /api/v1/tasks`（支持单目标、`to: [...]` 并发扇出，或追加 `summarize_by` 启动并行+自动汇总协作，`owner`、`leader` 或 `controller`；后两者 `from_node` 锁定为自身 id）
  - `POST /api/v1/tasks/claim`（`controller` 不可认领工人任务）
  - `POST /api/v1/tasks/:id/relay`（将已完成任务结果与经校验的附件直接接力交给下一位或多位 Agent，`owner`、有权限的 `leader` 或 `controller`）
  - [固定协作升级指南](workflow-upgrade.md) 说明显式步骤与机主确认的 `step_index`、`review_ref` 契约。
  - `GET|POST /api/v1/workflows/runs`、`GET /api/v1/workflows/runs/:id`、`POST /api/v1/workflows/runs/:id/{confirm,revise,retry,skip,cancel}`（多步协作流；其中 `confirm`/`revise`/`retry`/`skip` **严格限 `owner`**，`cancel` 限 `owner` 或发起方 `leader` / `controller`；`leader` / `controller` 可只读自己发起的流程及中台定时触发的流程，不能越权写入，也不能把新流程挂到他人 `context_id`）
  - `POST /api/v1/tasks/claim`（Device 跨启用 Worker 批量认领下一条）
  - `POST /api/v1/tasks/resolve-all`（严格限 `owner`，支持可选 `context_id` / `since_ms` 精确范围，批量将未处理的失败/已拒绝任务标为已处理以消红）
  - `POST /api/v1/tasks/:id/{claim,heartbeat,complete,fail,ask,auth,reply,cancel}`（`heartbeat` 支持可选 `steer_results: [{ steer_id, status, via?, reason? }]` 同步上报纠偏投递结果：`status` 白名单 `steered | queued | started | failed | unknown | too_late`，`via`/`reason` 严格枚举白名单；服务端在同事务内校验有效 claim 与 `pending_steers` 归属，陌生/重复/非法枚举静默丢弃并幂等，以保留前缀 `sys:steer_result:<steer_id>` 追加固定中文文案的 `kind: "system"` 活动并移除对应 pending，提交后发无序号 SSE `task.activities_updated` 刷新且不污染 `delivery_hint`；终态/挂起/重试清除未确认 `pending_steers` 时补写 `任务已结束，运行中纠偏结果未确认` 等固定系统活动。HTTP 与同进程内嵌客户端同步支持（携带非空 `steer_results` 时强制校验匹配有效 `claim_token`，缺失或错配返回 `409 stale_claim`），新旧 Device/Hub 混跑向后兼容。）
  - `POST /api/v1/tasks/:id/instructions`（向运行中任务下发双向指示：对 `native` 节点自动去重走实时 `steer`，对 `restart` / `none` 节点写入非破坏性的 `progress.pending_instructions` 随后续 `reportActivity` / `ah report` 响应体顺带送达）
  - `POST /api/v1/tasks/:id/transcript-excerpts`（仅原执行 `device` 调用，零新表零新路由：运行中 `phase="working"` 凭当前有效 `claim_token` 仅允许提交结构化 `todo_list`/`subagent` 里程碑且服务端重建文本、累计最多 10 条、`:m` 标记；终态 `completed`/`failed` 凭提交成功后签发的短期单次内存授权 `ah_tr_` 补写，且两阶段均严格保持复核 `metadata.save_transcript_excerpts === true`（Hub 侧绝不默认放宽，老设备不上报或非 T3 绝不签发/写入）；签发异常隔离不影响终态回执；上限 64 KiB、每任务累计最多 30 条 × 500 字符，先按稳定身份去重再扣额度，支持预算协商兼容旧 Hub 10/240，服务端二次校验脱敏与可疑标签丢弃，同内容重放幂等、异内容返回 `409 grant_already_used`，`submitted` 重试不签发，`:p` 后缀持久化部分记录标记；普通 `POST /activities` 严禁占用保留前缀 `sys:runtime_transcript:` 与 `sys:steer_result:`）。Leader 调用 `a2a_inspect(view="task")` 时在 `actorCanReadTask` 鉴权通过后轻量返回单任务最新 8 条脱敏白名单 `recent_activities`（`id` / `kind` / `source_type` / `body <= 200` 且不腰斩 `[REDACTED]` / `created_at`，时间升序）与准确总数 `activity_count`，零水位/状态副作用。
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
