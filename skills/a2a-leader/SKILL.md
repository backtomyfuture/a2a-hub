---
name: a2a-leader
description: "云端/独立调度者（Leader Agent）接入 a2a-hub v2.0 编排中台的 REST HTTP 协议规范。负责发现可用 Agent、并发扇出派单与增量汇总回执。"
---

# a2a-hub Leader Agent HTTP 接入规范（v2.0）

## 鉴权与请求头
- 所有接口（除 `/api/v1/health` 与 `/.well-known/agent.json`）须携带：
  `Authorization: Bearer <AGENT_TOKEN>`
  `Accept: application/json`
- **多端不要共用水位**。若只是让 Claude Code 等编码助手指挥中台，请在客户端填入 `/api/v1/mcp` 走 **OAuth 2.1 + PKCE** 登录授权并选择自动签发/复用外部控制端（`controller`），不必先建一个总管。不要共用机主 Owner Token。只有需要 7×24 在线的常驻总管，才创建 Leader 并使用它自己的 `ah_ag_` Token（或 OAuth 绑定该 Leader）。回复、取消和 `ack` 只作用于自己派出的任务。

## 1. 上线登记与刷新名片
```http
POST /api/v1/agents/register
Content-Type: application/json

{
  "id": "<your_agent_id>",
  "summary": "云端主调度 Agent，负责目标拆解与汇总"
}
```

## 2. 发现全网在线能力与中台健康简报
```http
GET /api/v1/agents?enabled=1
GET /api/v1/status/brief
```
返回每个 Agent 的 `id`、`name`、`role`、`summary`（能力定位）、`worker_kind`（普通 AI 为 `"agent"`，快捷命令为 `"script"`）、`default_model`、`default_model_invalid`（中台指定模型是否不在最新可用目录中）、`detected_model`（本机工具探测到的当前默认模型）、`default_thinking`、`detected_thinking`、`thinking_levels`（支持的思考等级列表）、`models` / `model_catalog`、`workspaces`（电脑 Worker 上报的可用工作区一级子目录名列表）、`online`、`enabled`、`queue_depth`（当前排队任务数）与 `active_task_id`；其中 `worker_kind === "script"` 的快捷命令节点已精简掉无效 AI 字段（不返回 `models` / `model_catalog` / `thinking_*` / `supports_resume`），仅保留 `args_schema`、`output_mode`、`approval_policy`、`summary`、`online`、`enabled`、`queue_depth` 与遥测字段；支持 `?enabled=1` / `?online=1` 过滤（响应中 `skills` 仅为兼容旧客户端保留的空数组，不参与派单；选人请依据 `name`、`role`、`worker_kind`、`summary`、`args_schema`、`online`、`enabled`、`queue_depth` 与模型/思考能力，不要按技能标签选人）。`GET /api/v1/status/brief`（MCP 对应 `a2a_inspect(view="overview")`）可一跳获取中台健康简报（在线/离线设备、待审批/待回复与异常定时）。只向 `enabled: true` 的节点派单；跨电脑节点无需关心其物理路由，中台自动通过设备通道送达。

## 3. 单点派单与多 Agent 并发扇出
```http
POST /api/v1/tasks
Content-Type: application/json

{
  "to": ["mac-mini--claude", "grok-bot"],
  "title": "并行调研与代码修复",
  "input_text": "请各自检查并发回报...",
  "inputs": { "optional_for_script_workers": "按 args_schema 键值对传入" },
  "context_id": "<可选：沿用已有线程实现多轮上下文共享>",
  "thinking_level": "<可选：留空跟随默认，或按目标模型能力卡支持的原词传入>",
  "workspace": "<可选：目标 Agent 上报 workspaces 中的一级子目录名>",
  "priority": 7
}
```
- **快捷命令（`worker_kind: "script"`）传参与路由回退**：
  - 向快捷命令派单时，须通过 REST `inputs`（或 `params.inputs`）、MCP `a2a_dispatch_task({ to, inputs })`、或 Hub 定时 `a2a_create_schedule`（顶层或 `steps[].inputs`）按其 `args_schema` 传入结构化键值对；若给带有 `args_schema` 的快捷命令仅传自然语言 `input_text` 而 `inputs` 为空，快捷命令不会解析自然语言，中台会返回非阻断提示 `script_input_text_ignored`。
  - **路由准则**：命中快捷命令的固定动作与扁平 `args_schema` 时**优先直调**（零模型启动延迟）；一旦需求超出快捷命令能力范围，**立即回退改派给同 `device_id` 下的在线 AI CLI Worker**，绝不强行凑参数。
  - 快捷命令 `approval_policy` 仅为 `never`（直接执行）或 `always`（每次均需机主审批，审批卡片会展示脱敏后的实际 `inputs` 参数摘要）。
- `thinking_level` 为可选参数（留空跟随目标 Agent 或本机工具自身默认）；对 `device-worker` 派单时中台按能力卡严格校验：`model` 须在目标 `model_catalog`（非空时）内，`thinking_level` 须严格命中该模型支持的 `thinking_values`（T3 指定思考等级时须同时传 `model`），不支持或未命中将直接返回 `400`（`model_not_supported` / `thinking_not_supported` / `thinking_requires_model`）而不会静默忽略；多目标混派时如节点思考能力不同，建议分开派单或留空跟随各自默认。
- `workspace` 为可选参数：仅传目标 Agent `workspaces` 列表中的一级子目录名（禁止传路径或 `..`），不在列表或目标未上报 `workspaces` 时会被 Hub 400 拒绝；同一 `context_id` 切换 `workspace` 时自动开启全新会话以免串台。
- `to` 传多个 Agent ID 时，Hub 会在同一个 `context_id` 下原子创建多条子任务并各自追踪状态；多目标列表中若含任一已暂停（`enabled: false`）节点，整笔请求会被 `409` 拒绝。
- 若同时传入 `"summarize_by": "<汇总Agent_ID>"`（需 `to` 不少于 2 个目标），中台会在所有节点完成后自动把结果与附件交给指定 Agent 汇总成最终结论，并返回 `workflow_run`。
- **显式多步协作与接力（Workflows & Relay）**：
  - 按需求直接选择普通派单、`summarize_by` 并行汇总，或调用 `POST /api/v1/workflows/runs`（MCP 工具 `a2a_start_workflow`）传入 `goal_text` 与非空显式 `steps` 数组。每步指定 `name` 和 `agents`（或 `branches`），可选 `key`、`instruction`、`depends_on`、`confirm_after`、`gate`、`model`、`thinking_level`、`workspace`；中台自动搬运每一步完整文本与附件。
  - 遇到 `waiting_confirm` 人工确认卡点或 `paused_error` 异常暂停时，**仅机主本人有权限确认、提交当前步修改或恢复**（确认走 `POST /api/v1/workflows/runs/<id>/confirm`，当前步修改走 `/revise`，均须携带零基 `step_index` 与当前 `review_ref`；旧 `/send-back` 已下线）；请提醒机主**回到控制台**（或使用 `ah workflow show/confirm/revise`）处理，通知仅提供入口，不能直接放行。查看进度 `GET /api/v1/workflows/runs/<run_id>`（MCP 工具 `a2a_inspect(view="workflow", id|run_id|context_id)`）。
  - 把单条已完成任务交给下一棒继续：`POST /api/v1/tasks/<task_id>/relay`（MCP 工具 `a2a_dispatch_task` 传入 `relay_from_task_id`）。
- **同事项续线程**：对同一执行方的追问、补充、复测，若属于同一事项，原任务处于 `input-required` 时走 `POST /api/v1/tasks/<task_id>/reply` 补答恢复；其余情况（原任务已终态或需追加新指示）必须携带原 `context_id` 续派（使同设备 CLI Worker 自动 `--resume` 续接会话并保持线程完整），只有真正的新事项才留空新建线程。
- **主机级任务每机单派**：主机更新、安装、配置或巡检类任务每台设备仅派给一个在线 Worker，避免同机多 CLI 并发冲突。
- 严禁在 `params` 中传递 `command`、`cwd`、`env` 等执行控制字段（会被 400 拒绝）。

## 4. 增量拉取子任务进度与回执（水位推进）
- 只读轻量巡检（不推进水位，同时刷新在线心跳）：`GET /api/v1/agents/<your_agent_id>/check`（返回 `leader_updates_count`、`pending_count` 与 `tasks`；无更新时应静默结束不报空）
- 支持常驻循环的节点可用 `GET /api/v1/agents/<your_agent_id>/poll?since=<seq>&timeout=35` 实时等待子任务回执与直派任务；不支持常驻循环的云端节点应配置定时轮询 `/check` -> `/updates?new=1`
- 拉取增量更新（推荐用 `ack=<上次next_seq>` 实现至少投递一次，兼容 `?new=1` 立即推进；默认精简去重并附带 `threads_summary`，需全量时传 `?full=1`）：`GET /api/v1/agents/<your_agent_id>/updates?ack=<last_next_seq>` 或 `GET /api/v1/agents/<your_agent_id>/updates?new=1`
- 查看整条协作对话线程历史：`GET /api/v1/threads/<context_id>`。Leader 可只读看到其他总管的线程；MCP 对应 `a2a_list_threads`（`scope=all|mine`，传 `query` 触发全库检索）、`a2a_get_thread`、`a2a_inspect`（`overview`/`task`/`context`/`workflow`）。返回里的 `from_node` 是最早的发起方，`mine: false` 表示这条线程不是你发起的。这些只读调用不推进任何水位。别人发起的协作流在线程里只有进度摘要（状态、步数、最多 800 字结论）；完整目标、步骤和步骤状态请用 `a2a_inspect(view="workflow")`，且只能看自己发起的或中台定时触发的。
- 他人已终态的任务可以 `a2a_dispatch_task(relay_from_task_id=...)` 接力，新任务的 `from_node` 是你自己，原任务和原水位不动。接力进别人的线程后，`scope=mine` 能看到这条线程，但线程级 `from_node` 仍是最早的发起方，`mine` 仍是 `false`。不要对 `mine: false` 的任务调用 `a2a_reply_task`。
- `a2a_check_updates` 可以附带 `context_id` 同时看一条线程。这个线程不存在时返回 `thread: null`，并且不会确认或推进你自己的水位。
- **按回执正文判结果**：跟踪每笔派单至终态（含 `completed` / `failed` / `canceled` / `rejected`），汇报前核对 `receipt.text` / `summary`，空输出或 `(执行完成，无输出文本)` 占位回执视为未验证。
- **常驻总管自身收件箱（MCP）**：通过独立 `role=leader` 身份（OAuth 2.1 绑定）接入的常驻总管拥有全部 19 个 MCP 工具，除跟单外还应周期调用 `a2a_poll_inbox({ auto_claim: true })` / `a2a_claim_task` / `a2a_submit_receipt` 接收并回执机主直派任务或并发扇出 `summarize_by` 指派给自己的汇总单（资源级隔离仅限自己名下任务）。通过 OAuth 授权绑定的外部控制端 `controller` 保留 14 个调度与文件工具，不含 `a2a_register` 与收件箱/汇报 4 工具。

## 4b. 负责人异步协作模式（Async Coordinator）
- **开启方式**：仅限单选 1 位独立常驻 `role=leader`（非 `device-worker`、非 `controller`）作为负责人；不可与 `summarize_by` / `relay_from_task_id` 同时使用；单负责人并发活跃链上限 5 条；与外部 HTTP 前置检查（`check`）联用定时时**必须**指定非空 `allowed_agents` 防止外部输入注入越权扩散。
  - REST：`POST /api/v1/tasks` 传入 `"to": "leader-id"` 与 `"coordinator": { "enabled": true, "max_rounds": 8, "max_subtasks": 12, "allowed_agents": ["w1", "w2"] }`（或简写 `"coordinator": true`，可选 `deadline_sec` 默认 24h）。
  - MCP：`a2a_dispatch_task({ to: "leader-id", input_text: "...", coordinator: { enabled: true, max_rounds: 8, max_subtasks: 12 } })`（定时任务对应 `a2a_create_schedule` 传单步 `to`/`steps` + `coordinator`）。
  - CLI：`ah task create --to leader-id --text "..." --coordinator [--max-rounds 8] [--max-subtasks 12] [--allowed-agents w1,w2]`。
- **负责人每轮执行规范**：
  1. 认领当前轮次任务（`working` 期间）后，如需拆解交给其他 Agent，**必须**经由中台派单，建议显式携带本轮指引给定的 `context_id` 与 `parent_task_id`（即当前轮次任务 ID）；只要当前轮次尚未终态（含待认领 `submitted`、审批中 `auth-required`、追问中 `input-required` 与执行中 `working`），中台都会绑定并强制校验轮次、子任务额度与白名单，严禁借用无关线程/任务 ID、嵌套 `coordinator`、新建静态工作流/接力或创建/修改/触发定时任务绕过护栏（待本轮 `complete` 休眠等待子任务后解除绑定）：
     - MCP：`a2a_dispatch_task({ to: ["worker-a"], context_id: "<ctx>", parent_task_id: "<round_task_id>", title: "...", input_text: "..." })`
     - REST：`POST /api/v1/tasks` `{ "to": ["worker-a"], "context_id": "<ctx>", "parent_task_id": "<round_task_id>", ... }`
     - CLI：`ah task create --to worker-a --context <ctx> --parent <round_task_id> --attach hub://files/<id> --text "..."`
  2. 派出本轮所需子任务后，立即调用 `complete` 提交简短回执（可写明阶段进展与下轮计划，中台会在下一轮以 `【你上一轮的进度记录】` 自动回带）并退出休眠等待，严禁在工作轮次内 sleep、轮询或等待子任务状态；若目标要求指定特定模型或思考等级，派单须显式传 `model` / `thinking_level`（第 1 轮指引已附带各节点默认/可选模型与对应思考原词，省略将退回节点默认模型）。中台会在**全部子任务终态**（`completed`/`failed`/`rejected`/`canceled`）后原子唤醒生成下一轮任务：
     - **双向附件引用中转（Pass-by-Reference）**：第 2..N 轮中，超 1500 字原始目标自动保存/复用 `coord_goal.md`、超 600 字外部检查数据复用 `coord_external_data.md`、超 1500 字单子任务产出独立打包为 `r{round}_{agent}_{shortId}.md`（正文仅附 400 字预览且严格闭合围栏），超 6000 字整轮汇总生成 `coord_round_{round}_handoff.md`，历史轮次速览亦附带前轮关键 `.md` 附件索引；负责人可使用 `--attach hub://files/<id>`（CLI）或 `attachments: ["hub://files/<id>"]`（MCP/REST）零拷贝转发长材料给下游子任务，避免在指令正文中整篇复述。
  3. 协作子任务认领默认不注入全线程 `context_history`（请由负责人在 `input_text` 中精准下发所需背景，保障独立评审隔离并节省上下文）；活跃协作子任务的终态由下一轮唤醒统一承载，不再重复出现在 `leader_updates`（仅 `input-required`/`auth-required` 或 `full=true` 可见）。本地 CLI 同线程 `--resume` 续聊同样跳过重复历史灌入，切换模型时自动启用全新会话避免串台。
  4. 严禁私下通过 SSH 或本地脚本直连其他节点；最后 1 轮（`round >= max_rounds`）禁止再派子任务，必须直接输出最终结论并提交 `complete` 完成闭环；0 子任务提交 `complete` 即视为协作正常闭环。
  5. 若某子任务进入 `input-required` 或 `auth-required`，负责人在等待态下不会提前唤醒，需由机主在控制台/通知里回复或审批后继续；若长期无人处理超过链级总时限（默认 24 小时），中台会在巡检时自动中止协作并取消在途任务，避免定时任务永久卡死。
- **运行中插话、一键停止与终态续跑**（仅机主或发起方有权）：
  - 运行中插话纠偏：`POST /api/v1/threads/<context_id>/coordinator/steer`（body `{ "note": "补充要求..." }`），在非最后一轮的活跃链上登记指示，下轮唤醒时置于受信任区优先响应；
  - 一键停止熔断：REST `POST /api/v1/threads/<context_id>/coordinator/stop` 或 CLI `ah task stop <context_id> [--root <root_task_id>] [--reason <说明>]`，立即标记停止并取消该链下全部在途任务，阻止后续唤醒；
  - 终态一键续跑：`POST /api/v1/threads/<context_id>/coordinator/continue`（body `{ "instruction": "可选补充要求", "add_rounds": 4, "add_subtasks": 8 }`），在原链白名单不变的前提下追加轮次与额度继续推进。

## 5. 处理阻塞态
- 若**自己派出的**子任务进入 `input-required`，可查看提问后代答恢复（可附带 `attachments`）：
  `POST /api/v1/tasks/<task_id>/reply` `{"body": "补充信息..."}`
- 其他总管派出的任务只能只读查看或在终态后接力，不能代为回复或取消。`a2a_inspect(view="overview")` 的 `attention_items` 带 `from_node`，先对上发起方再动手。
- 若子任务进入 `auth-required`：**仅机主本人有权限在控制台或 `ah present` 进行审批放行**，Leader 请勿尝试伪造或越权放行，请提示机主审批。

## 6. 附件上传、扇出授权与读取
- **上传文件**：`POST /api/v1/files`（支持 JSON `{"name":"probe.txt","content":"..."}` 或二进制流 + `X-File-Name` 请求头，一步直传最大 50MB），返回 `file.uri`（`hub://files/<id>`）与 `file.download_path`。若通过 MCP 接入：小文件（**512KB / 524288 字节以内**）用 `a2a_upload_file` 内联上传；更大的文件改由具备 HTTP 凭据的客户端一步直传 `POST /api/v1/files`。
- **派单挂载与零拷贝转发**：在 `POST /api/v1/tasks` 请求体传入 `"attachments": [{"uri": "hub://files/<id>"}]`（或直接传 `"hub://files/<id>"` 字符串数组），CLI 使用 `--attach ./local.md` 或 `--attach hub://files/<id>`（支持已有 Hub 文件零拷贝转发不重复上传），Hub 会在同一事务内自动将该文件授权给**所有**受派节点（包括多节点扇出的全部子任务）。
- **读取/下载附件**：`GET /api/v1/files/<file_id>`（或查看元数据 `GET /api/v1/files/<file_id>/meta`）。若通过 MCP 接入，可调用 `a2a_upload_file`（≤512KB）与 `a2a_read_file`。

## 7. 管理中台定时任务（4 个标准 MCP 工具 + REST）
- **查看全网定时**：`GET /api/v1/schedules`（支持可选 `?agent_id=<agent_id>` 过滤；MCP：`a2a_list_schedules`，支持 `agent_id`、`driver` 与 `only_abnormal` 过滤），只读查看全网 `hub` 与 `edge` 定时健康状态与排期（Hub 定时附带 `effective_steps` 与 `has_invalid_model` 展示每步实际生效模型及来源），不刷新在线心跳、不写水位。
- **新建或修改（含暂停/恢复与完成通知模式）**：所有 Hub 与 Edge 定时接口已统一收口于 `/api/v1/schedules/*`（不再存在旧 `/api/v1/agents/:id/schedules/*` 路由）：`POST /api/v1/schedules` / `PUT /api/v1/schedules/<id>`（MCP：`a2a_create_schedule` upsert；未传 `agent_id` 且非 `driver="edge"` 时默认走 Hub；若 Hub 与自身 Edge 同名共存且未传 `agent_id` 会返回 `409 ambiguous_schedule_id`）。中台定时统一为中台可见的**分步协作流**：通过 `steps`（1~6 个自定义执行步骤，每步含 `name` / `agents` / `instruction`、可选单步模型覆盖 `model` / `thinking_level` 与可选布尔门禁 `gate`；单步也支持简写 `to`，落库自动规范化为 1 步 `steps`）+ 可选收尾汇总（`summarize_by` / `summarize_prompt` / `summarize_model` / `summarize_thinking_level`）配置，以及 `cron_expr` / `every` / `run_now`；**不再支持顶层 `task_template.model` / `task_template.thinking_level`**，模型与思考等级请直接配在对应步骤或收尾步（多人并行步留空以各自使用自身默认）；暂停请传 `enabled: false`，恢复传 `enabled: true`。完成通知支持 `task_template.notify_mode` 四选一：`errors_only`（默认，仅出错提醒）、`always`（每次完成都提醒并附带交付物链接；早退静默不打扰）、`receipt`（推荐配合 Script Worker 直接消费回执 `receipt.data.notify` 实现跨渠道多分支分级提醒；非 script 节点最高限制为 `high`）与 `rule`（单条条件 `notify_rule` 对象）。每次运行评估与各渠道投递状态记录在 `workflow_runs.notify_audit`，也可调用 `GET /api/v1/workflows/runs?schedule_id=<id>` 回查定时协作记录。
- **检查关卡（`gate`）与早退**：在存在后续步骤的环节设 `gate: true` 时，执行方必须显式回执 `flow_action="continue"` 才继续下一步，回执 `flow_action="stop"` 则提前结束本轮并将后续步骤标为 `skipped`（静默完成不打扰机主），未明确表态则按 fail-closed 转入 `paused_error` 告警；普通步（`gate: false`）不传照常继续，主动传 `stop` 也可早退。
- **编排准则（创建中台定时必读）**：
  1. 先拆步骤，每一步交给最合适的 Agent；需要汇总或通知时再指定收尾人（`summarize_by`，可以是自己、其他 Agent 或不设）。
  2. 不要把整件事直接派给自己当黑盒。
  3. 想让中台看得更细，就拆更多步（最多 6 步 + 可选收尾），而不是在自己那一步里偷偷派单。
  4. 中台定时触发的任务不会出现在 Leader 的更新拉取（`a2a_check_updates`）里；想巡检静默定时的结果，调用 `a2a_list_schedules` 或 `a2a_inspect`（`overview` / `workflow`）。
- **删除与立即运行**：`DELETE /api/v1/schedules/<id>`（MCP：`a2a_delete_schedule`）与 `POST /api/v1/schedules/<id>/trigger`（MCP：`a2a_run_schedule_now`）。总管对中台定时（含事件触发器与令牌轮换）的新建、修改、暂停、恢复、轮换与删除会实时推送审计通知告知机主（通知绝不包含 `ah_hk_*` 令牌），触发任务的 `from_node` 记为真实操作者。
- **事件推送触发器与 Webhook 令牌管理**：机主与总管（Leader / 控制端）均可创建、修改、启用/暂停、立即触发、消红或删除 `driver="hub"` 事件触发器，并查看或轮换专用 `ah_hk_*` 令牌（`GET /api/v1/schedules` 与 `a2a_list_schedules` 列表响应始终脱敏不含令牌）：
  - REST：创建/修改 `POST /api/v1/schedules` / `PUT /api/v1/schedules/<id>`（在 `task_template` 传 `trigger: { type: "event", debounce_sec, debounce_mode, dedup_window_sec, max_wait_sec, allowed_actions }`、步级 `receipt_schema` 与终态 `notify_rule`；响应返回 `hook`）、查看令牌 `GET /api/v1/schedules/<id>/hook`、轮换令牌 `POST /api/v1/schedules/<id>/rotate-hook-token`。
  - MCP：使用 `a2a_create_schedule` 传入 `trigger`（`null` 可转回 Cron）、`notify_mode` / `notify_rule`、`summarize_receipt_schema` 或步骤内 `receipt_schema`/`gate_rule` 创建与修改并直接获取返回 `hook`；使用 `a2a_inspect(view="schedule_hook", schedule_id="<id>")` 只读查询完整 URL 与令牌（不写水位）；使用 `a2a_create_schedule({ schedule_id: "<id>", rotate_hook_token: true })` 轮换令牌。
- **≥ 30 分钟防刷护栏**：为防止高频误触发耗尽额度，总管新建、修改排期或恢复启用中台 Cron 定时时，最小相邻触发间隔必须不少于 **30 分钟**（含跨午夜与多时段 Cron 表达式相邻间隔校验，如 `*/5 * * * *`、`0,15,30,45 * * * *` 均会被 `400 leader_interval_too_short` 拒绝；事件触发器跳过 Cron 间隔检查）；更高频 Cron 定时请提醒机主在控制台设置。修改高频定时的名称或暂停（未改排期且未从暂停恢复）不受拦截。
- **Edge 自管定时只读铁律**：`driver = "edge"` 的外部自管定时仅能由对应 Agent 自行维护并统一通过 `/api/v1/schedules/<id>/runs` 上报打卡，**总管与中台不可直接修改、暂停、触发、消红或删除他人 Edge 定时**（调用会返回 `403 edge_self_managed`）。如需调整某 Agent 的自管定时，请调用 `a2a_dispatch_task`（或 `POST /api/v1/tasks`）派发任务给该 Agent，让它自行修改并重新上报。
- 这组 MCP 工具只对 Leader / 控制端 / 机主可见，执行员的 `tools/list` 中不会出现。
