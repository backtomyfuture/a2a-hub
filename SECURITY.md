# 安全说明

a2a-hub 会在你的机器上按任务拉起本机 CLI，并提供 HTTP API、MCP 入口与 Web 控制台。这份文档说明 **v2 的真实信任边界**：它防什么、不防什么，以及怎么报告漏洞。v1 里的 `commands.json`、`Approval_Class`、`/api/v1/tables/*`、`HOP_LIMIT=8` 与 `hybrid` 角色已经不存在，不能再当作现行模型。

## 报告漏洞

请不要在公开 issue 里贴可利用的细节。用 GitHub 的私密漏洞报告：仓库页 **Security → Report a vulnerability**。报告里请写清受影响的版本（`ah --version`）、复现步骤和你认为的影响。

目前只维护最新版本，修复不回补旧版本。

## 信任模型

- **四类 Token，按身份隔离。**
  - 机主 Token（`ah_owner_`，写入 `0600` 的 `app.env` / `AH_API_TOKEN`）：控制台、CLI 管理与审批签名的全权限。浏览器也可在首次用 `?token=` 校验后改走 `HttpOnly; SameSite=Lax` 的 `ah_session` Cookie，并把地址栏里的 Token 去掉。日常本机打开控制台应优先使用启动日志里的一次性登录链接（见下），避免把长期 Token 写进网址。
  - 设备 Token（`ah_dev_`）：只存 sha256。电脑节点用它同步自己的 `workers.json`、长轮询，并操作本机 Worker 的任务；不能调用总管派单 / 只读协作工具。
  - Agent Token（`ah_ag_`）：只存 sha256，绑定某一个 Agent。`role=worker` 只能取单、回执和访问已授权附件；`role=leader` 可以派单、跟单，并**只读**查看其他总管的线程和任务。Token 用常量时间比较，不能靠请求头冒充其他节点。
  - 控制端 Token（`ah_ctl_`）：只存 sha256，绑定一张控制出口凭证，不进入助手名单。权限对齐 Leader 控制面（派单、只读他人线程、只操作自己派出的任务），不能做 Ed25519 审批或改系统设置 / 中台调度。每个凭证使用自己的 `from_node` 与水位；撤销立即失效。机主 Token 仍可连 MCP，但不推荐（会共用水位）。
- **本机配置是可信的，任务正文是不可信的。** 真正会在电脑上执行的命令、工作目录和审批策略只来自该电脑本地的 `workers.json` 白名单。任务参数里一旦出现 `EXEC_CONTROL_KEYS`（`command`、`cmd`、`argv`、`args`、`cwd`、`workdir`、`shell`、`env`、`timeout`、`timeout_sec`、`resume_command`、`approval_policy`、`verify`），请求会被直接拒收。
- **本机一次性登录码（`?login=ah_login_...`）。** 只为避免把长期机主 Token 写进本机启动提示和浏览器历史。兑换时同时校验：真实 TCP 对端属于回环地址（`127.0.0.0/8`、`::1`，含 `::ffff:127.*`），以及 `Host` 为本机回环主机名（`localhost` / `127.0.0.1` / `[::1]`，可带端口；空 Host 也接受）。不信任 `X-Forwarded-For`。经 Tailscale Funnel / Cloudflare Tunnel 到达的公网域名会被拒绝，且不核销该码。码本身是 144-bit 一次性随机数，默认 5 分钟过期、用完即废。失败时 302 回干净的 `/`，不种 Cookie、不回显失败原因。
- **A2A 八态是唯一状态机。** 任务只在 `submitted`、`working`、`input-required`、`auth-required`、`completed`、`failed`、`canceled`、`rejected` 之间迁移；消息日志只追加。
- **多 Leader 只读不等于可写。** 总管用自己的 `ah_ag_` Token 可以看别人的线程和任务（带 `from_node` / `mine`），也可以对他人**已终态**的任务做接力（新任务记在自己名下，源任务与源水位不动）。回复、取消、文件上传到别人的任务、以及推进水位，仍只允许机主或 `from_node` 等于当前调用者。每个 Leader 的水位按 `actor_id` 隔离；`a2a_list_threads`、`a2a_get_thread`、`a2a_get_task` 只读，不写任何水位。他人的协作流在只读视图里只给进度摘要，完整目标与步骤只有发起方和机主能看。
- **Agent 与守护进程是同一个系统用户。** 被拉起的 CLI 读得到守护进程读得到的一切，包括配置目录里的 `app.env` 与（在 Hub 主机上的）`approval_key.pem`。本项目不提供沙箱。

未设置 `AH_API_TOKEN` 时，本机可免密以机主身份访问（`ah doctor` 会告警）。显式带了错误 Bearer 仍会 401。公网暴露前必须设置强口令。

## 防什么

| 威胁 | 做法 |
|---|---|
| 任务正文里的提示注入改写执行方式 | 可执行命令不从任务参数读取；参数树里出现 `EXEC_CONTROL_KEYS` 直接拒收 |
| 冒写审批决定 | 仅机主（`owner`）可通过控制台、`ah present`、一次性审批链接或已配置的飞书渠道调用 `decideApproval`。Hub 用本机 Ed25519 私钥（`approval_key.pem`，权限 `0600`）签名，远端设备执行前必须用预置的 `hubPublicKey` 验签。签名绑定任务、审批请求与决定值；过期、已使用或非最新 `request_id` 的决定会被拒绝 |
| 未授权调用 API / 控制台 / MCP | 除 `GET /api/v1/health`、`/.well-known/agent.json`、静态控制台资源和一次性 `/approve/<令牌>` 确认页外，接口校验机主 Token、会话 Cookie、设备 Token、Agent Token 或控制端 Token，并按 `actor.kind` / `role` 限制可写范围。MCP 工具错误以 JSON-RPC `result.isError` + `structuredContent.error` 返回，而不是 HTTP 403 |
| 经公网隧道兑原本机一次性登录码 | 兑换同时校验真实 TCP 回环与 `Host` 回环主机名，不信任 `X-Forwarded-For`；拒绝时不核销 144-bit 一次性码，失败只 302 到 `/` |
| 一个总管改另一个总管的水位或代为回复 | 水位表以 `actor_id` 为主键；读工具不推进水位；回复与取消走「发起方控制」检查，全局可见不会变成全局可写 |
| 告警渠道意外泄露凭据 | 飞书 / Bark / Telegram / 通用 Webhook 在发送失败详情前会脱敏 Bearer / `ah_*` Token 及 URL 敏感查询参数，并截断摘要 |
| 从外部连入执行节点 | 电脑节点与独立 Agent Daemon 只发起出站 HTTP(S) 请求，不开放入站端口，不做反向隧道 |
| 副作用被重复执行 | 幂等键（`idempotency` 表）与任务租约：回执无效或提交中断只补齐提交，不重跑命令 |
| 凭据外泄进仓库或总线 | `AH_API_TOKEN`、设备 / Agent Token 明文、`approval_key.pem`、`hub.db*`、`workers.json`、`app.env` 只留在本机；Token 在库里只存 sha256 与前缀；它们不进 Git、不进普通日志 |

## 不防什么

- **明文 HTTP 链路窃听。** 内置服务默认是明文 HTTP。暴露到公网或不可信网络时，必须在前面加 TLS/HTTPS 反向代理，或放在 WireGuard / Tailscale 一类加密通道里。`ah expose` 可用来开 Tailscale Funnel 或探测 Cloudflare 是否误拦。
- **持有机主 Token 或 Leader Token 的人都能派单。** 机主可以操作全部任务；Leader 只能以自己的身份发起。任务最终能在目标电脑上做什么，仍受那台电脑 `workers.json` 与审批策略约束。
- **Hub 主机上的 Agent 读得到签名私钥。** 若 Hub 同时作为执行电脑，它拉起的 CLI 与 Hub 是同一个系统用户。需要隔离时，不要在 Hub 主机上登记带高权限工具的 Worker，或把 Hub 放到专用机器 / 专用系统用户下。
- **Agent 自身的权限。** 多数无头 CLI 的模板带「跳过权限确认」一类开关，否则无人值守跑不起来。被拉起的进程能做该系统用户能做的任何事。
- **桌面 Claude Code 误用机主 Token。** 电脑端 Claude Code 必须单独建一个总管，使用它自己的 `ah_ag_` Token。不要用机主 Token，也不要无参数直接跑 `ah mcp`（默认会读机主 Token，从而和另一位总管共用水位）。
- **把查询参数里的 Token 写进书签或录屏。** 后端仍接受 `?token=`（兼容 Gemini / `http_json` 等旧客户端），但桌面 Claude Code 应使用 `Authorization: Bearer`。控制台首次带 Token 打开后会改走 Cookie；请避免长期把带 Token 的 URL 暴露出去。

## 部署建议

1. 始终启用强随机 `AH_API_TOKEN`（`ah up` 默认自动生成）。跨公网访问务必配合 HTTPS 或加密隧道，并显式设置 `AH_PUBLIC_URL`。
2. 每个执行电脑都在本地配置并核对 `hubPublicKey`。安装后跑 `ah doctor`，处理它报出的每一条告警。
3. 会改文件、跑命令的本机 Worker，应在 `workers.json` 里把审批策略设为需要机主签名的档位。
4. 安装脚本会从仓库拉取代码并在本机执行，运行前先看一眼脚本内容。
5. 不要把真实 Token、Webhook 地址或私钥贴进 issue、PR 或聊天记录。
