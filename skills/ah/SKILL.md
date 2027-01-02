---
name: ah
description: "个人多 Agent 编排中台（a2a-hub v2.0）主控命令行与集群运维指南。用于在主机上查看在线 Agent、向多个节点并行派单、处理阻塞审批与巡检服务状态。"
---

# a2a-hub 主控 CLI (`ah`)

## 核心概念（三层结构）
- **Agent**：具备独立能力和定位的执行单元（云端 HTTP Agent、本地/远端电脑同步的 CLI Worker）。
- **Device**：运行 `ah daemon` 的物理机或虚拟机，自动发现本地 Claude / Codex / OpenCode / Gemini 等 CLI。
- **Thread / Task**：以 `context_id` 串联的多轮对话与并发子任务，遵循 A2A 八态模型。

## 常用操作

### 1. 查看全网可用 Agent
```sh
ah agents list
ah agents pause <agent_id>
ah agents resume <agent_id>
```

### 2. 派发任务（支持多 Agent 并发扇出、自动汇总、显式多步协作与同线程续接）
```sh
ah task create --to <agent_id1,agent_id2> --title "简短标题" --text "详细目标与验收要求" [--timeout <sec>] [--max-retries <0-5>] [--summarize-by <leader_id>] [--attach ./spec.md|hub://files/<id>]
# 调用快捷命令（worker_kind=script）传结构化参数 inputs（有 args_schema 时直接传 --inputs，可省略 --text）：
ah task create --to <script_agent_id> --inputs '{"date":"2026-12-15"}'
# 将已完成任务的结果和附件直接接力交给下一位（或多位+汇总）：
ah task relay <task_id> --to <next_agent_id> --text "请基于上一步结果继续..." [--attach hub://files/<id>]
# 显式传入步骤发起多步协作（支持内联 JSON 或 @文件路径；playbooks/templates/send-back 已下线）：
ah workflow start --goal "整理材料，确认草稿后再排版" --steps '[{"key":"draft","name":"起草","agents":["writer"],"instruction":"只生成草稿","confirm_after":true},{"key":"format","name":"排版","agents":["editor"],"instruction":"整理为 Markdown"}]'
ah workflow start --goal "按文件执行" --steps @steps.json
# 查看当前交付标识与可复制操作命令（CLI 与 HTTP 均使用零基 --step 序号；通知仅提供入口）：
ah workflow show <run_id>
ah workflow confirm <run_id> --step 0 --review-ref <ref> [--note "同意继续"]
ah workflow revise <run_id> --step 0 --review-ref <ref> --feedback "缩短开头，保留案例"
# 在同一条 Thread 下延续上下文多轮执行：
ah task create --to <agent_id> --context <ctx_id> --text "补充下一步要求"
```

**派单与验单口径（Leader / 主控通用）**：
- **同事项续线程**：对同一执行方的追问、补充、复测，若属于同一事项，应视为原 Thread 的延续——仅当原任务处于 `input-required`（追问挂起）时用 `ah task reply <task_id>` 补答恢复；其余情况（原任务已终态，或需追加要求/复测）用 `ah task create --to <agent_id> --context <原 ctx_id>` 续派（同设备 CLI Worker 会按 `(context_id, worker_key)` 自动串行并 `--resume` 续接会话）。只有真正的新事项才新建 context，避免执行方丢失上下文重复核查、控制台线程割裂。
- **跳过已暂停节点**：派单前先用 `ah agents list` 确认目标已启用且在线；勿将 `paused`（`enabled=false`）节点放入 `--to` 扇出列表（任一目标暂停会导致整笔派单被 `409` 拒绝）。
- **快捷命令（`[快捷命令]`）路由与回退**：当目标列表中有贴合当前需求且能力范围明确命中的快捷命令时，优先直接调用它并严格通过 `--inputs <json|@file>` 传参（快捷命令只读取 `inputs`，不会解析自然语言 `--text`）；**一旦需求超出其 `summary` 或 `args_schema` 范围，立即改派给同台电脑的在线 AI Worker，绝不拿脚本参数硬凑或强行拼接复杂指令**。
- **主机级任务每机单派**：更新、安装、配置与主机巡检等机器级任务，每台设备只派给一个在线 Worker，避免同机多 CLI 并发操作同一套本地文件；仅在验证各 Worker 会话能力时才逐个派单。
- **按回执正文判结果**：跟踪任务至终态（`completed` / `failed` / `canceled` / `rejected`），汇报前核对回执正文；空输出或 `(执行完成，无输出文本)` 占位回执视为未验证，不可直接当作已完成结论。

### 3. 查看、附件传输与控制任务
```sh
ah task list [--state working] [--agent <agent_id>] [--json]
ah task show <task_id>
ah task reply <task_id> "机主补充说明" [--attach ./patch.diff]   # 仅适用于 input-required 状态
ah task cancel <task_id>
ah file upload ./report.pdf [--task <task_id>]
ah file download <file_id|hub://files/...> [--out ./report.pdf]
```

### 4. 处理待审批（auth-required）与追问（input-required）
```sh
ah present list
ah present approve <task_id> [--note "同意修改"]
ah present deny <task_id> [--note "危险操作拒绝"]
ah present reply <task_id> "确认使用方案 A"
```

### 5. 定时任务（`ah schedule`）
```sh
ah schedule list [--agent <agent_id>] [--json]
ah schedule register <schedule_id> --name "名称" [--every 1d | --cron "0 8 * * *"] [--timezone Asia/Shanghai] [--summary "说明"] [--grace 300] [--disabled] --agent <agent_id>
ah schedule pause <schedule_id> --agent <agent_id>
ah schedule resume <schedule_id> --agent <agent_id>
ah schedule delete <schedule_id> --agent <agent_id>
ah schedule run <schedule_id> [--every 6d] [--name "名称"] -- <原命令与参数...>
ah schedule ok <schedule_id> [简短说明] [--every 1d]
ah schedule fail <schedule_id> [失败原因]
ah schedule noop <schedule_id> [说明]
```

### 6. 运维与公网暴露
```sh
ah up [--listen 0.0.0.0:8787] [--service]
ah join http://<hub_host>:8787 --code <join_code> --service
ah expose [tailscale | cf <https://domain> | status | off] --auto-token
ah doctor
ah service [--ensure | --remove]
```

### 7. 本机 AI 代配快捷命令（`ah workers add --kind script`）

帮机主把常用本机命令/薄脚本接入为快捷命令时，按以下标准流程执行：

1. **先过准入三问**：
   - 是否“一卡一动作”、高频复现且一句能说清？
   - 参数能否收敛为扁平 `args_schema`（仅顶层 `string/number/boolean/enum`，不支持子命令路由、位置参数、条件必填或 shell 管道）？
   - 是否确定需要跳过 LLM 启动开销直接执行？
   （任一不满足，直接让普通 AI CLI Worker 执行即可，不要强行封装成快捷命令。）
2. **薄脚本落盘约定与语义化推送（推荐 `receipt.notify`）**：若原始工具需要裁剪敏感字段、限制返回条数、或用于定时/事件自动化，将薄包装脚本统一写到 `~/.a2a-hub/scripts/<key>.*`（例如 `.mjs` / `.py` / `.sh`）并自控条数与脱敏。
   - **语义化推送协议（推荐）**：定时/事件脚本直接在 stdout JSON 顶层返回 `notify: { urgency: "none"|"low"|"normal"|"high"|"urgent", title, body, group? }`，配合定时任务的 `notify_mode: "receipt"` 即可跨 Bark / 飞书 / Telegram 自动推送，同时保留原有业务字段；仓库内可参考 [examples/scripts/wecom-checkin.py](../../examples/scripts/wecom-checkin.py)。
3. **审批策略二选一**：只读查询或安全提醒使用 `--approval never`（直接执行）；涉及写操作、修改、重启、发送消息等副作用必须使用 `--approval always`（每次执行前弹窗/卡片确认并展示实际 `inputs`，不再使用 `risk`）。
4. **必须先 `--test` 试跑验通再落盘**：
```sh
ah workers add --kind script \
  --key check-sample \
  --name "示例快捷查询" \
  --command "node ~/.a2a-hub/scripts/check-sample.mjs" \
  --output-mode json \
  --args-schema '{"date":{"type":"string","flag":"--date","required":false,"description":"查询日期 YYYY-MM-DD"}}' \
  --approval never \
  --timeout 120 \
  --summary "按日期查询示例状态并返回结构化 JSON" \
  --test --test-inputs '{"date":"2026-12-15"}'
```
   - `--timeout` 取值范围为 `10`–`3600` 秒（快捷命令默认 `120`）；`--test` 试跑超时上限为 `Math.min(timeout, 30)` 秒，在写入 `workers.json` 前用真实参数数组（`shell: false`）实际运行一次并校验返回码与 JSON/text 输出；**试跑不通过绝不会写入 `workers.json`**。
   - 下线移除使用 `ah workers remove <key>`；若提示 `~/.a2a-hub/scripts/` 下存在关联脚本文件，告知机主按需手工清理，勿擅自删除用户脚本。
