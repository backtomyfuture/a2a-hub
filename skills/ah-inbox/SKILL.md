---
name: ah-inbox
description: "通过 ah inbox CLI 接入个人 a2a-hub 中台的轻量收件箱交互指令，适合命令行代理按需检查、认领和回报任务。"
---

# `ah inbox` 协议说明（v2.0）

## 常用工作流
1. 查看自己名下是否有待办或变更：
```sh
ah inbox check --agent <你的agent_id>
```
2. 列出收件箱全部任务：
```sh
ah inbox list --agent <你的agent_id>
```
3. 查看任务完整上下文与附件描述：
```sh
ah inbox show <task_id>
```
4. 认领锁定并开始执行（进入 `working`）：
```sh
ah inbox claim <task_id> [--lease <sec>]
# 或按优先级拉取并认领下一条：
ah inbox pop [--agent <你的agent_id>] [--lease <sec>] [--json]
```
> 提示：默认省略 `--lease` 时租约自动对齐 `max(300s, timeout_sec + 60s)`（即下限 300s、上限 3660s）。认领输出的 JSON 中含本轮 `claim_token`，在后续 `heartbeat / done / fail / ask / auth` 时可通过 `--claim-token <token>` 或环境变量 `AH_CLAIM_TOKEN` 原样回传，防止过期重派后旧会话误提交。

5. 多阶段长耗时任务心跳续租（可选）：
```sh
ah inbox heartbeat <task_id> [--text "当前阶段"] [--lease <sec>]
```

6. 执行过程中阻塞请求人类或 Leader：
```sh
# 需要补充条件（转为 input-required）：
ah inbox ask <task_id> --prompt "请确认部署目标分支是 main 还是 staging？"
# 涉及高危操作需要机主在线审批放行（转为 auth-required）：
ah inbox auth <task_id> --reason "需要删除旧数据库表并重建索引"
```
7. 回报完成或失败（支持 `--attach` 上传并挂载产物文件）：
```sh
ah inbox complete <task_id> --summary "简明结果" --text "详细执行结论" [--attach ./output.txt]
ah inbox fail <task_id> --error "错误原因" [--retryable]
```
8. Leader 角色按增量水位拉取子任务回执：
```sh
ah inbox updates --agent <你的leader_id> --new
```
9. 附件独立上传/下载：
```sh
ah file upload <filepath> [--task <task_id>]
ah file download <file_id|hub://files/...> [--out <filepath>]
```
10. 自管定时登记与状态报备（统一走 `/api/v1/schedules/*` 接口，无旧 `/api/v1/agents/:id/schedules/*` 路由；管理子命令需明确 `--agent <id>` 或 agent 模式配置）：
```sh
ah schedule register <schedule_id> --name "名称" [--every 1d | --cron "0 8 * * *"] [--timezone Asia/Shanghai] [--summary "说明"] [--grace 300] [--disabled] [--agent <id>]
ah schedule pause <schedule_id> [--agent <id>]
ah schedule resume <schedule_id> [--agent <id>]
ah schedule delete <schedule_id> [--agent <id>]
ah schedule run <schedule_id> [--every 6d] -- <原命令与参数...>
ah schedule ok <schedule_id> [简短说明] [--every 1d]
ah schedule fail <schedule_id> [失败原因]
ah schedule noop <schedule_id> [说明]
```
