---
name: a2a-worker
description: "独立/云端执行者（Worker Agent）接入 a2a-hub v2.0 编排中台的 REST HTTP 协议规范。涵盖检查队列、长轮询唤醒、认领、追问/报批与完结回执。"
---

# a2a-hub Worker Agent HTTP 接入规范（v2.0）

## 鉴权
所有业务请求请携带：
- `Authorization: Bearer <AGENT_TOKEN>`
- `Accept: application/json`

## 1. 上线与能力声明
每次重启或能力调整时调用：
```http
POST /api/v1/agents/register
{
  "id": "<your_agent_id>",
  "summary": "你擅长的任务一句话说明",
  "default_model": "grok-3"
}
```

## 2. 发现待办任务（三种可选接入模式）
- **定时轮询 (Poll)**：`GET /api/v1/agents/<your_agent_id>/check`（同时刷新在线心跳，返回 `ok`、`paused`、`work`、`pending_count` 与预过滤后的待认领 `tasks` 摘要数组）；当 `paused: true` 或 `work: false`（`tasks` 为空）时应静默结束，有活时用 `task.id` 直接调用 `/claim` 或查 `GET /api/v1/agents/<your_agent_id>/poll?timeout=0`
- **长连接 (Longpoll)**：`GET /api/v1/agents/<your_agent_id>/poll?since=<seq>&timeout=35`（Hold 上限 40s，超时后立即重连；不支持常驻循环的云端平台应降级为定时 `/check` 轮询）
- **Webhook 门铃**：收到 Hub `POST` 推送后，检验 HMAC-SHA256 签名并用 `task_id` 调 `/claim`（或回拉 `GET /api/v1/tasks/<task_id>` / `/poll?timeout=0`）；建议同时保留低频定时 `/check` 兜底巡检，防止漏收回调并维持在线心跳

## 3. 标准八态生命周期操作
1. **认领任务**（`submitted -> working`）：
   `POST /api/v1/tasks/<task_id>/claim` `{}`
   默认省略 `lease_sec` 时租约自动对齐 `max(300s, timeout_sec + 60s)`（即下限 `300s`、上限 `3660s`）。认领响应包含本次轮次令牌 `claim_token`，**强烈建议**在后续 `heartbeat / ask / auth / complete / fail`（及 MCP `a2a_submit_receipt`）中原样回传 `claim_token`，防止租约过期重派后旧会话误提交覆盖新结果。
2. **心跳续租**（多阶段长耗时任务阶段切换时使用）：
   `POST /api/v1/tasks/<task_id>/heartbeat` `{"progress":{"text":"阶段2"}}`
3. **需要机主或 Leader 补充条件**（`working -> input-required`）：
   `POST /api/v1/tasks/<task_id>/ask` `{"prompt":"请提供 API 环境名"}`
4. **遇到高危动作需机主审批放行**（`working -> auth-required`）：
   `POST /api/v1/tasks/<task_id>/auth` `{"reason":"准备覆盖线上配置","risk_level":"high"}`
5. **完成提交回执**（`working -> completed`）：
   `POST /api/v1/tasks/<task_id>/complete` `{"summary":"已完成修改","text":"详细结果..."}`
   - 若处于协作流「检查关卡（`gate`）」步骤或需提前结束本轮，可附带可选 `"flow_action": "continue" | "stop"`（MCP `a2a_submit_receipt` / `ah inbox done --flow-action` 同理，并须提供非空 `summary`）；纯文本 CLI 须在回复**最后一行纯文本独占**写 `[A2A_FLOW: CONTINUE]` 或 `[A2A_FLOW: STOP]`（勿加标点、引用或代码块）。未明确表态时，门禁步将默认拦截后续步骤并告警。
6. **执行失败**（`working -> failed`，若可自动重试可传 `retryable: true`）：
   `POST /api/v1/tasks/<task_id>/fail` `{"error":"网络超时","retryable":true}`

## 4. 附件读取与交付（HTTP / MCP）
- **下载任务附件**：若认领的任务或 `answer` 消息包含 `attachments`（如 `hub://files/<id>` / `download_path`），使用自身 `Authorization: Bearer <AGENT_TOKEN>` 请求 `GET /api/v1/files/<file_id>` 获取内容（元数据 `GET /api/v1/files/<file_id>/meta`）。
- **回执附带产物**：先调用 `POST /api/v1/files` 上传输出文件，再在 `POST /api/v1/tasks/<task_id>/complete` 中传入 `"attachments": [{"uri": "hub://files/<id>"}]`。
- 若通过 MCP 接入，请直接调用 `a2a_read_file` 与 `a2a_upload_file`（内联上限 512KB / 524288 字节；更大文件请改由具备 HTTP 凭据的客户端直接 `POST /api/v1/files` 一步直传，最高 50MB）。

## 5. 自管定时任务状态报备（可选，零介入省 Token）
若本节点有独立运行的定时任务（无需中台调度，仅让中台记录状态并在失败或超时未报时告警），统一通过 `/api/v1/schedules/*`（或 MCP 工具 `a2a_create_schedule` / `a2a_list_schedules` / `a2a_delete_schedule` / `a2a_schedule_checkin`，不再使用 `/api/v1/agents/:id/schedules/*`）登记与报备（Token/OAuth 自动绑定自身身份；每 Agent 最多 20 条，频率下限 5 分钟；无频率且仅需记录打卡时须显式传 `enabled: false`）：
- **显式登记**：`PUT /api/v1/schedules/<schedule_id>` `{"name":"iPad续签","every":"6d"}`（或 MCP `a2a_create_schedule`）
- **跑完成功**：`POST /api/v1/schedules/<schedule_id>/runs` `{"name":"iPad续签","every":"6d","summary":"续签成功"}`（或 MCP `a2a_schedule_checkin`；兼容旧版 HTTP `/runs` 空体 `{}` 首次建档）
- **跑完失败**：`POST /api/v1/schedules/<schedule_id>/runs` `{"name":"iPad续签","every":"6d","error":"证书异常"}`
- **空转无动作**：`POST /api/v1/schedules/<schedule_id>/runs` `{"every":"15m","noop":true}`
- 装有 `ah` CLI 的环境可直接包裹原命令（0 Token）：`ah schedule run <schedule_id> --name "iPad续签" --every 6d -- <原命令与参数>`，也支持 `register` / `pause` / `resume` / `delete`（均需明确 `--agent <id>` 或 agent 模式配置）。
