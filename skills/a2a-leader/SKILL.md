---
name: a2a-leader
description: "云端/独立调度者（Leader Agent）接入 a2a-hub v2.0 编排中台的 REST HTTP 协议规范。负责发现可用 Agent、并发扇出派单与增量汇总回执。"
---

# a2a-hub Leader Agent HTTP 接入规范（v2.0）

## 鉴权与请求头
- 所有接口（除 `/api/v1/health` 与 `/.well-known/agent.json`）须携带：
  `Authorization: Bearer <AGENT_TOKEN>`
  `Accept: application/json`
- **多端不要共用水位**。若只是让 Claude Code 等编码助手指挥中台，请到控制台「设置 → 允许外部助手指挥中台」签发独立的 `ah_ctl_` 控制端凭证，不必先建一个总管。不要用机主 Owner Token，也不要无参数直接跑 `ah mcp`（会默认读取 Owner Token，从而共用水位）。只有需要 7×24 在线的常驻总管，才创建 Leader 并使用它自己的 `ah_ag_` Token。回复、取消和 `ack` 只作用于自己派出的任务。

## 1. 上线登记与刷新名片
```http
POST /api/v1/agents/register
Content-Type: application/json

{
  "id": "<your_agent_id>",
  "summary": "云端主调度 Agent，负责目标拆解与汇总",
  "skills": ["planning", "orchestration"]
}
```

## 2. 发现全网在线能力与中台健康简报
```http
GET /api/v1/agents?enabled=1
GET /api/v1/status/brief
```
返回每个 Agent 的 `id`、`name`、`role`、`summary`（能力定位）、`skills`、`default_model`、`detected_model`（本机工具探测到的当前默认模型）、`default_thinking`、`thinking_levels`（支持的思考等级列表）、`online`、`enabled`、`queue_depth`（当前排队任务数）与 `active_task_id`；支持 `?enabled=1` / `?online=1` 过滤。`GET /api/v1/status/brief`（MCP 对应 `a2a_hub_status`）可一跳获取中台健康简报（在线/离线设备、待审批/待回复与异常定时）。只向 `enabled: true` 的节点派单；跨电脑节点无需关心其物理路由，中台自动通过设备通道送达。

## 3. 单点派单与多 Agent 并发扇出
```http
POST /api/v1/tasks
Content-Type: application/json

{
  "to": ["mac-mini--claude", "grok-bot"],
  "title": "并行调研与代码修复",
  "input_text": "请各自检查并发回报...",
  "context_id": "<可选：沿用已有线程实现多轮上下文共享>",
  "thinking_level": "<可选：留空跟随默认，或 off/low/medium/high/max>",
  "priority": 7
}
```
- `thinking_level` 为可选参数（`off` / `low` / `medium` / `high` / `max`，留空跟随目标 Agent 或本机工具自身默认）；多目标派单时各节点按自身支持的 `thinking_levels` 自动映射，不支持独立思考参数的工具会自动忽略而不报错。
- `to` 传多个 Agent ID 时，Hub 会在同一个 `context_id` 下原子创建多条子任务并各自追踪状态；多目标列表中若含任一已暂停（`enabled: false`）节点，整笔请求会被 `409` 拒绝。
- 若同时传入 `"summarize_by": "<汇总Agent_ID>"`（需 `to` 不少于 2 个目标），中台会在所有节点完成后自动把结果与附件交给指定 Agent 汇总成最终结论，并返回 `workflow_run`。
- **场景模板与多步接力（Playbooks & Relay）**：
  - 查看开箱即用的场景模板与推荐执行人：`GET /api/v1/playbooks`（MCP 工具 `a2a_list_playbooks`）
  - 一键启动多步协作（并行+汇总 / 软件开发 / 方案评审 / 内容润色）：`POST /api/v1/workflows/runs`（MCP 工具 `a2a_start_workflow`），中台自动搬运每一步完整文本与附件；遇到 `waiting_confirm` 人工确认卡点或 `paused_error` 异常暂停时**仅机主本人有权限确认、退回或恢复**，请提醒机主在控制台「待我处理」或手机通知中处理；查看进度 `GET /api/v1/workflows/runs/<run_id>`（MCP 工具 `a2a_get_workflow`）。
  - 把单条已完成任务交给下一棒继续：`POST /api/v1/tasks/<task_id>/relay`（MCP 工具 `a2a_relay_task`）。
- **同事项续线程**：对同一执行方的追问、补充、复测，若属于同一事项，原任务处于 `input-required` 时走 `POST /api/v1/tasks/<task_id>/reply` 补答恢复；其余情况（原任务已终态或需追加新指示）必须携带原 `context_id` 续派（使同设备 CLI Worker 自动 `--resume` 续接会话并保持线程完整），只有真正的新事项才留空新建线程。
- **主机级任务每机单派**：主机更新、安装、配置或巡检类任务每台设备仅派给一个在线 Worker，避免同机多 CLI 并发冲突。
- 严禁在 `params` 中传递 `command`、`cwd`、`env` 等执行控制字段（会被 400 拒绝）。

## 4. 增量拉取子任务进度与回执（水位推进）
- 只读轻量巡检（不推进水位，同时刷新在线心跳）：`GET /api/v1/agents/<your_agent_id>/check`（返回 `leader_updates_count`、`pending_count` 与 `tasks`；无更新时应静默结束不报空）
- 支持常驻循环的节点可用 `GET /api/v1/agents/<your_agent_id>/poll?since=<seq>&timeout=35` 实时等待子任务回执与直派任务；不支持常驻循环的云端节点应配置定时轮询 `/check` -> `/updates?new=1`
- 拉取增量更新（推荐用 `ack=<上次next_seq>` 实现至少投递一次，兼容 `?new=1` 立即推进；默认精简去重并附带 `threads_summary`，需全量时传 `?full=1`）：`GET /api/v1/agents/<your_agent_id>/updates?ack=<last_next_seq>` 或 `GET /api/v1/agents/<your_agent_id>/updates?new=1`
- 查看整条协作对话线程历史：`GET /api/v1/threads/<context_id>`。Leader 可只读看到其他总管的线程；MCP 对应 `a2a_list_threads`（`scope=all|mine`）、`a2a_get_thread`、`a2a_get_task`。返回里的 `from_node` 是最早的发起方，`mine: false` 表示这条线程不是你发起的。这三个只读调用不推进任何水位。别人发起的协作流在线程里只有进度摘要（状态、步数、最多 800 字结论）；完整目标、步骤和步骤状态请用 `a2a_get_workflow`，且只能看自己发起的。
- 他人已终态的任务可以 `a2a_relay_task` 接力，新任务的 `from_node` 是你自己，原任务和原水位不动。接力进别人的线程后，`scope=mine` 能看到这条线程，但线程级 `from_node` 仍是最早的发起方，`mine` 仍是 `false`。不要对 `mine: false` 的任务调用 `a2a_reply_task`。
- `a2a_check_updates` 可以附带 `context_id` 同时看一条线程。这个线程不存在时返回 `thread: null`，并且不会确认或推进你自己的水位。
- **按回执正文判结果**：跟踪每笔派单至终态（含 `completed` / `failed` / `canceled` / `rejected`），汇报前核对 `receipt.text` / `summary`，空输出或 `(执行完成，无输出文本)` 占位回执视为未验证。

## 5. 处理阻塞态
- 若**自己派出的**子任务进入 `input-required`，可查看提问后代答恢复（可附带 `attachments`）：
  `POST /api/v1/tasks/<task_id>/reply` `{"body": "补充信息..."}`
- 其他总管派出的任务只能只读查看或在终态后接力，不能代为回复或取消。`a2a_hub_status` 的 `attention_items` 带 `from_node`，先对上发起方再动手。
- 若子任务进入 `auth-required`：**仅机主本人有权限在控制台或 `ah present` 进行签名审批**，Leader 请勿尝试伪造或越权放行，请提示机主审批。

## 6. 附件上传、扇出授权与读取
- **上传文件**：`POST /api/v1/files`（支持 JSON `{"name":"probe.txt","content":"..."}` 或二进制流 + `X-File-Name` 请求头），返回 `file.uri`（`hub://files/<id>`）与 `file.download_path`。若通过 MCP 接入：小文件（**512KB / 524288 字节以内**）用 `a2a_upload_file` 内联上传；更大的文件先调用 `a2a_prepare_upload`，再用同一凭据把原始字节 `POST` 到 `/api/v1/files`（请求头必须带 `X-File-Id`）。
- **派单挂载附件**：在 `POST /api/v1/tasks` 请求体传入 `"attachments": [{"uri": "hub://files/<id>"}]`（或直接传 URI 字符串数组），Hub 会在同一事务内自动将该文件授权给**所有**受派节点（包括多节点扇出的全部子任务）。
- **读取/下载附件**：`GET /api/v1/files/<file_id>`（或查看元数据 `GET /api/v1/files/<file_id>/meta`）。若通过 MCP 接入，可调用 `a2a_upload_file`（≤512KB）、`a2a_prepare_upload`（大文件）与 `a2a_read_file`。

## 7. 定时任务（MCP 映射现有 REST，不另建模型）
- 查看：`GET /api/v1/schedules`（仅机主）或 `GET /api/v1/agents/<agent_id>/schedules`（机主或该 Agent 自身）。MCP：`a2a_list_schedules`。返回带 `next_expected_at` 与最近一次运行摘要。总管 Agent 只能看自己的条目。
- 新建或更新（含暂停）：`PUT /api/v1/agents/<agent_id>/schedules/<schedule_id>`。MCP：`a2a_create_schedule`（upsert）。暂停请传 `enabled: false`，不要删除。`driver=hub` 的中台派发仅机主可增改删；模板 `params` 与其余位置严禁 `command` / `cwd` / `env` 等执行控制字段，`timeout_sec` 只允许出现在模板顶层。
- 删除：`DELETE /api/v1/agents/<agent_id>/schedules/<schedule_id>`。MCP：`a2a_delete_schedule`。`driver=hub` 仅机主可删。
- 立即运行：`POST /api/v1/agents/<agent_id>/schedules/<schedule_id>/trigger`（严格限机主）。MCP：`a2a_run_schedule_now`。触发后产生真实任务，回执链路与定时触发一致。
- 这组 MCP 工具只对 Leader / 机主可见，执行员的 `tools/list` 中不会出现。
