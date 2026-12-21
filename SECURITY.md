# 安全说明

a2a-hub 会在你的机器上按任务拉起本机 CLI，并提供 HTTP API、Streamable HTTP MCP 入口与 Web 控制台。这份文档说明 **v2 的真实信任边界**：它防什么、不防什么，以及怎么报告漏洞。v1 里的 `commands.json`、`Approval_Class`、`/api/v1/tables/*`、`HOP_LIMIT=8`、`hybrid` 角色，以及早期草稿中的 Ed25519 审批私钥（`approval_key.pem` / `hubPublicKey`）、`ah_ctl_` 静态控制端 Token、`?token=` 与 `ah mcp` stdio 桥接均已下线，不再作为现行模型。

## 报告漏洞

请不要在公开 issue 里贴可利用的细节。用 GitHub 的私密漏洞报告：仓库页 **Security → Report a vulnerability**。报告里请写清受影响的版本（`ah --version`）、复现步骤和你认为的影响。

目前只维护最新版本，修复不回补旧版本。

## 信任模型

- **四类鉴权凭据，按身份与端点隔离。**
  - **机主口令（`ah_owner_`，写入 `0600` 的 `app.env` / `AH_API_TOKEN`）**：Hub 启动时若未配置会自动生成强随机口令。用于控制台、CLI 管理、节点配置与机主审批。浏览器通过 `POST /api/v1/auth/login` 或本机一次性 `?login=ah_login_...` 兑换 `HttpOnly; SameSite=Lax` 的 HMAC 签名会话 Cookie（`ah_session`）。**不再支持 `?token=` URL 查询参数**。
  - **设备 Token（`ah_dev_`）**：库内只存 sha256。电脑守护进程（`DeviceDaemon`）用它同步自己的 `workers.json`、长轮询并执行本机 Worker 任务；不能调用总管派单、协作流或只读全局接口，也不可作为 `/api/v1/mcp` 的 OAuth 绑定对象。
  - **Agent Token（`ah_ag_`）**：库内只存 sha256，绑定某一个 HTTP/CLI 独立 Agent。`role=worker` 只能取单、回执和访问已授权附件；`role=leader` 可以派单、跟单、在 ≥ 30 分钟护栏内管理 Hub 定时，并**只读**查看其他总管的线程和任务。Token 用常量时间比较，不能靠 `X-A2A-Node` 请求头冒充其他节点。
  - **MCP OAuth 2.1 访问令牌（`ah_oa_`）**：MCP 客户端（`/api/v1/mcp`）**唯一**接受的凭据形态，始终启用（不设免密模式）。通过 RFC 9728 / 8414 发现与 PKCE `S256` 授权，绑定至独立/云端 Agent 或自动签发/复用的外部控制端（`agents` 表 `kind='controller'`，严禁绑定 `owner` 或 `device-worker`）。`ah_oa_` 仅接受 `Authorization: Bearer` 请求头（绝不接受 `?token=`），路由层纵深隔离仅放行 `/api/v1/mcp` 与 `/api/v1/files*`（其余 `/api/*` 返回 `403 oauth_scope_forbidden`）。`controller` 保留 15 个总管与文件工具（不含 `a2a_register` 与收件箱 3 工具）；`getMcpToolsForRole` 仅对 `leader` 开放 19 工具，其余（含 `"all"` 与未知角色）一律按 6 个 `worker` 工具最小权限兜底。
- **Hub 服务器密钥（`<configDir>/server.secret`，`0600`）**：仅用于会话 Cookie HMAC、OAuth 授权页一次性 CSRF HMAC 与一次性审批短链（`/approve/<令牌>`）HMAC；不再持有或派生 Ed25519 审批密钥对。
- **机主审批放行边界（后 Ed25519 现行模型）**：
  - `auth-required` 状态严格仅允许机主（`owner`）通过 `/api/v1/approvals/:taskId/decide`、一次性审批短链或已配置的飞书审批卡片写入放行决定；`decideApproval` 在落库 `auth_decision` 消息时强制锁定 `from_node === "owner"`（不信任调用方传入的任意来源字段）并绑定最新 `auth_request` 的 `request_id`。
  - 执行端（`DeviceDaemon` 与 `AgentDaemon`）在拉起高危或预检任务前，**直接依据 Hub 鉴权传输层返回的任务消息流**，通过 `isTaskApproved` 校验存在匹配最新 `request_id` 且 `from_node === "owner"` 的 `approved` 记录后方才放行；不再做本地公钥验签。**注意：Hub 与全部远端电脑守护进程必须同步升级**，旧版依赖 Ed25519 验签的守护进程会拒绝新 Hub 的无签名放行记录。
- **本机配置是可信的，任务正文是不可信的。** 真正会在电脑上执行的命令、工作目录和审批策略只来自该电脑本地的 `workers.json` 白名单。任务参数或定时模板里一旦出现 `EXEC_CONTROL_KEYS`（`command`、`cmd`、`argv`、`args`、`cwd`、`workdir`、`shell`、`env`、`timeout`、`timeout_sec`、`resume_command`、`approval_policy`、`verify`），请求会被直接拒收（HTTP 400）。
- **本机一次性登录码（`?login=ah_login_...`）与精简版 `ah ui` 四重回环守卫。** 只为避免把长期机主 Token 写进本机启动提示和浏览器历史。兑换时同时校验：真实 TCP 对端属于回环地址（`127.0.0.0/8`、`::1`，含 `::ffff:127.*`），以及 `Host` 为本机回环主机名（`localhost` / `127.0.0.1` / `[::1]`，可带端口；空 Host 也接受）。不信任 `X-Forwarded-For`。经 Tailscale Funnel / Cloudflare Tunnel 到达的公网域名会被拒绝，且不核销该码。码本身是 144-bit 一次性随机数，默认 5 分钟过期、用完即废；Hub 的 `next` 跳转参数仅白名单放行 `next=local-node` → `/#local-node`，其余一律回退 `/`（防 Open Redirect）。失败时 302 回干净的 `/`，不种 Cookie、不回显失败原因。
- **本机高权管理接口（`/api/v1/local-node/*` 与独立 `ah ui` 的 `/local-api/v1/*`）**：`ah ui` 硬编码只允许绑定 `127.0.0.1` 或 `::1` 并显式拒绝 `--host`（`non_loopback_bind_forbidden`）；独立服务使用每次启动随机 256-bit 内存密钥签发 `HttpOnly; SameSite=Strict` 会话 Cookie。所有本机高权接口强制四重守卫：①真实 TCP 对端回环；②非空且与监听端口精确匹配的回环 `Host` 头（防 DNS Rebinding）；③拒绝任何携带代理转发头（`x-forwarded-for` / `x-forwarded-host` / `forwarded` / `cf-connecting-ip` / `tailscale-user-login`）的请求；④写接口校验同源 `Origin`（及存在的 `Sec-Fetch-Site === "same-origin"`）与 `X-AH-Local-CSRF` 常量时间比对。T3 配对按 `base_dir` 加单飞锁（并发返回 `409 auth_in_progress`），且所有接口、日志与错误文案严禁回显明文凭据。
- **A2A 八态是唯一状态机。** 任务只在 `submitted`、`working`、`input-required`、`auth-required`、`completed`、`failed`、`canceled`、`rejected` 之间迁移；消息日志只追加。
- **多 Leader 只读不等于可写。** 总管与控制端可以看别人的线程和任务（带 `from_node` / `mine`），也可以对他人**已终态**的任务通过 `a2a_dispatch_task(relay_from_task_id=...)` 接力（新任务记在自己名下，源任务与源水位不动）。回复、取消、文件上传到别人的任务、以及推进水位，仍只允许机主或 `from_node` 等于当前调用者。每个 Leader 的水位按 `actor_id` 隔离；`a2a_list_threads`、`a2a_get_thread`、`a2a_inspect` 只读，不写任何水位。他人的非定时协作流在只读视图里只给进度摘要，完整目标与步骤只有发起方和机主能看。
- **Agent 与守护进程是同一个系统用户。** 被拉起的 CLI 读得到守护进程读得到的一切，包括配置目录里的 `app.env` 与（在 Hub 主机上的）`server.secret`、`hub.db`。本项目不提供沙箱。

## 防什么

| 威胁 | 做法 |
|---|---|
| 任务正文里的提示注入改写执行方式 | 可执行命令不从任务参数读取；参数树里出现 `EXEC_CONTROL_KEYS` 直接拒收 |
| 冒写审批决定 | 仅机主（`owner`）可通过控制台、`ah present`、一次性审批链接或白名单飞书卡片调用 `decideApproval`；`auth_decision` 强制写死 `from_node="owner"`，执行端按最新 `request_id` 校验证明记录，过期、已使用或非最新请求被拒绝 |
| 未授权或越权调用 API / 控制台 / MCP | 除 `GET /api/v1/health`、`/.well-known/*`、`/oauth/*`、静态控制台资源和一次性 `/approve/<令牌>` 确认页外，接口强制校验机主口令/Cookie、设备 Token、Agent Token 或 OAuth 2.1 `ah_oa_` Token。`/api/v1/mcp` 仅认 `ah_oa_` 并返回 RFC 9728 `WWW-Authenticate` 挑战，拒绝 `?token=` 与静态 Token；OAuth Token 在路由层被隔离于 `/api/v1/mcp` 与 `/api/v1/files*`；`POST/PATCH /api/v1/agents` 严格校验 `role` 仅允许 `leader`/`worker` |
| 经公网隧道兑原本机一次性登录码或穿透 `ah ui` | 兑换与本机高权接口强制校验真实 TCP 回环 + 非空精确回环 `Host`/端口（防 DNS Rebinding）+ 拒绝所有代理转发头；写接口叠加同源 `Origin`/`Sec-Fetch-Site` 与 `X-AH-Local-CSRF`；`next` 参数仅白名单放行 `local-node` 防 Open Redirect |
| 一个总管改另一个总管的水位或代为回复 / 改他人 Edge 定时 | 水位表以 `actor_id` 为主键；读工具不推进水位；回复与取消走「发起方控制」检查；他人 `driver="edge"` 定时返回 `403 edge_self_managed` |
| 告警渠道意外泄露凭据 | 飞书 / Bark / Telegram / 通用 Webhook 在发送失败详情前会脱敏 Bearer / `ah_*` Token 及 URL 敏感查询参数，并截断摘要 |
| 从外部连入执行节点 | 电脑节点与独立 Agent Daemon 只发起出站 HTTP(S) 请求，不开放入站端口，不做反向隧道 |
| 副作用被重复执行 | 幂等键（`idempotency` 表）与任务租约：回执无效或提交中断只补齐提交，不重跑命令 |
| 凭据外泄进仓库或总线 | `AH_API_TOKEN`、设备 / Agent / OAuth Token 明文、`server.secret`、`hub.db*`、`workers.json`、`app.env` 只留在本机；Token 在库里只存 sha256 与前缀；它们不进 Git、不进普通日志 |

## 不防什么

- **明文 HTTP 链路窃听与 Hub 传输信任。** 内置服务默认是明文 HTTP，且移除 Ed25519 后执行端依赖 Hub HTTP 鉴权通道的完整性来确认 `from_node === "owner"` 放行决定。暴露到公网或跨不可信网络时，**必须**在前面加 TLS/HTTPS 反向代理，或放在 WireGuard / Tailscale 一类加密通道里（`ah expose` 可开启 Tailscale Funnel）。
- **持有机主 Token 或 Leader / OAuth Token 的人都能派单。** 机主可以操作全部任务；Leader 与控制端只能以自己的身份发起。任务最终能在目标电脑上做什么，仍受那台电脑 `workers.json` 与审批策略约束。
- **Hub 主机上的 Agent 读得到本机密钥与数据库。** 若 Hub 同时作为执行电脑，它拉起的 CLI 与 Hub 是同一个系统用户。需要隔离时，不要在 Hub 主机上登记带高权限工具的 Worker，或把 Hub 放到专用机器 / 专用系统用户下。
- **Agent 自身的权限。** 多数无头 CLI 的模板带「跳过权限确认」一类开关，否则无人值守跑不起来。被拉起的进程能做该系统用户能做的任何事。

## 部署建议

1. 始终启用强随机 `AH_API_TOKEN`（`ah up` 默认自动生成）。跨公网访问务必配合 HTTPS 或加密隧道，并显式设置 `AH_PUBLIC_URL`。
2. 升级时**同步升级 Hub 与所有远端电脑上的 `ah` 守护进程**，安装后跑 `ah doctor` 处理告警。
3. 会改文件、跑命令的本机 Worker，应在 `workers.json` 里把 `approval_policy` 设为 `always` 或 `risk`。
4. 安装脚本会从仓库拉取代码并在本机执行，运行前先看一眼脚本内容。
5. 不要把真实 Token、Webhook 地址或 `server.secret` 贴进 issue、PR 或聊天记录。
