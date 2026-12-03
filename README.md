<div align="center">

# a2a-hub

**不用写编排代码，跑在自己电脑上的零依赖多助手中台**

云端总管负责调度，本机 CLI 负责干活，你只在关键节点审批。它和 LangGraph、CrewAI、AutoGen 这类「先写编排代码或接入框架」的方案不同：装上 a2a-hub，打开控制台就能把 Muse、Claude Code 和多台电脑上的工具收在一起派任务。

底层是 Node.js >= 24、零 npm 运行时依赖、单 SQLite WAL 数据库、40s 纯出站 HTTP 长轮询、Ed25519 审批签名，以及零构建深浅主题 Web 控制台。

<p>
  <a href="README.md"><strong>简体中文</strong></a> ·
  <a href="README.en.md">English</a> ·
  <a href="docs/architecture.md">架构设计</a> ·
  <a href="docs/ecosystem.md">兼容生态</a> ·
  <a href="docs/configuration.md">配置手册</a> ·
  <a href="docs/standard.md">A2A 规范</a> ·
  <a href="SECURITY.md">安全模型</a>
</p>

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933.svg" alt="Node.js >= 24" />
  <img src="https://img.shields.io/badge/Dependencies-0%20runtime-10b981.svg" alt="Zero Runtime Dependencies" />
  <img src="https://img.shields.io/badge/Local%20CLIs-26%2B%20Auto--Discovery-6366f1.svg" alt="26+ CLIs" />
  <img src="https://img.shields.io/badge/Cloud%20Templates-14%20Presets-0ea5e9.svg" alt="14 Cloud Templates" />
  <img src="https://img.shields.io/badge/Protocol-A2A%208--State-f59e0b.svg" alt="A2A 8-State" />
</p>

</div>

---

## 5 分钟上手

> **零环境依赖前置**：如果目标机器尚未安装 Node.js >= 24，下方安装脚本会在用户目录 `~/.local/node` 自动下载并 SHA-256 校验官方 Node 24 LTS（无需 `root` 权限），不会污染系统环境。

### 1. 一行安装并打开控制台

**macOS / Linux**（终端）：

```sh
curl -fsSL https://raw.githubusercontent.com/backtomyfuture/a2a-hub/main/install.sh | sh -s -- --hub
```

**Windows**（PowerShell）：

```powershell
$env:AH_HUB="1"; irm https://raw.githubusercontent.com/backtomyfuture/a2a-hub/main/install.ps1 | iex
```

执行完毕后终端会打印 Web 控制台地址。用浏览器打开即可。脚本默认注册用户级后台自启（macOS LaunchAgent / Linux systemd / Windows 计划任务）。若只想在前台调试，追加 `--no-service`（Windows 设 `$env:AH_NO_SERVICE="1"`）。

### 2. 让外部助手指挥中台，或接入一个常驻总管

若只是让 Claude Code、Cursor 等助手指挥中台：打开控制台 **「设置 → 允许外部助手指挥中台」**，签发一张控制端凭证（`ah_ctl_`），按页面上的 MCP 配置接入。不必先创建一个总管。请为每个地方签发独立凭证；不要用机主 Token，也不要无参数直接跑 `ah mcp`（默认会读机主 Token，从而共用水位）。

若需要 7×24 在线、出现在助手名单里的常驻总管（例如 Muse），再到 **「接入 Agent / 电脑」** 创建 Leader，并使用它自己的 `ah_ag_` Token。

### 3. 说一句话派任务

在控制台发起任务，或让总管调用 `a2a_dispatch_task`。要加其他电脑：用控制台生成的一行挂载命令，或在已经安装了 `ah` 的机器上执行 `ah join <Hub 地址>`。

---

## 还想怎么部署？

### 给家里的 Hub 开公网 HTTPS

当你想在公司、手机或云端 Agent 上访问家里的电脑，一条命令即可打通 `443 HTTPS`。

只要本机已登录 Tailscale：

```sh
ah expose tailscale --auto-token   # 一键开启 Tailscale Funnel 443 并自动补齐机主 Token
ah expose status                   # 查看当前公网基址与端到端健康探针
ah expose off                      # 关闭公网暴露
```

若已绑定 Cloudflare Tunnel 域名：

```sh
ah expose cf https://hub.你的域名 --auto-token
```

> 若探针提示被 Cloudflare 拦截：请在 Cloudflare 控制台关闭 **Bot Fight Mode**，或在 **Security → WAF → Custom rules** 中对 `/api/v1/*` 与 `/.well-known/*` 放行 `Skip`。

### Docker 与 Railway（官方维护）

没有常驻电脑时，用根目录零依赖 [`Dockerfile`](Dockerfile)（Node 24-slim，自动读取 `$PORT`、`AH_API_TOKEN`、`AH_PUBLIC_URL`）或 [`.railway/railway.ts`](.railway/railway.ts) 部署 7×24 中台。Fly.io / Render / Zeabur 的参考配置在 [`docs/community-deploy/`](docs/community-deploy/README.md)，不随 CI 持续验证。

```sh
docker build -t a2a-hub .
docker run -d --name a2a-hub -p 8787:8787 \
  -v a2a_hub_data:/data \
  -e AH_API_TOKEN="请替换为你的高强度密钥" \
  -e AH_PUBLIC_URL="https://你的公网域名" \
  a2a-hub
```

容器镜像默认 `AH_NO_DEVICE=1`，即只运行中台、不在容器里挂载空的本机执行池。

> **Railway 说明**：配置在 [`.railway/railway.ts`](.railway/railway.ts)（Infrastructure as Code）。默认数据卷名是中性的 `a2a-hub-data`；区域和容量请按自己的项目修改，**务必保留 `/data` 的卷挂载声明**，否则 `railway config apply` 会把数据卷从服务上摘掉。若现网实例仍在使用旧卷名 `lobe-a2a-hub-volume`，请在 `railway config apply` 前先于 Railway 控制台把卷改名为 `a2a-hub-data`，或把数据迁到新卷，避免切出空卷。请在服务变量里显式设置 `PORT=8787` 与 `AH_API_TOKEN`。修改后可先用 `railway config plan` 预览变更。

<details>
<summary>开发者模式：从 GitHub 源码目录运行</summary>

```sh
git clone https://github.com/backtomyfuture/a2a-hub.git
cd a2a-hub
npm link                # 可选：全局注册 ah / a2a-hub / ahub 命令
node bin/ah.mjs up      # 初始化并前台启动 Hub（加 --service 注册开机自启）
```

</details>

---

## 核心能力

- **26 种本机 CLI 自动发现 + 多路真并发池**：自动识别 Claude Code、Codex、OpenCode、Amp、Droid、Grok、Cursor、Copilot、Qwen、Kimi 等 **26 种编程/终端 CLI**（完整名单见 [兼容生态](docs/ecosystem.md)）。单台设备默认 `maxConcurrent = 4` 并行调度（如需调优可通过本机 `config.json` 或 `--max-concurrent` 调整，详见 [配置说明](docs/configuration.md)），同一 `(context_id, worker_key)` 自动串行加锁并 `--resume` 续接上下文。
- **14 套云端与桌面端 Agent 预设（单轨制）**：内置 7 套纯 MCP 单轨预设（通用 MCP 助手推荐、AutoClaw 桌面端常驻总管、Gemini 桌面端、Amazon Quick、Grok Bot Webhook+MCP、Instinct、Today AI）与 7 套 HTTP / CLI 单轨预设（Muse、WorkBuddy、豆包、小豆、灵光、千问与通用 HTTP 兜底），创建即直出对应唯一接法的引导与提示词。
- **原生 MCP 接入**：Hub 自带零依赖 MCP 服务（Streamable HTTP `/api/v1/mcp` 与本机 stdio `ah mcp`），共 **25 个工具**。总管可派单、检索线程、在 ≥ 30 分钟护栏内管理中台定时任务、只读查看其他总管的线程，并对已结束的任务接力；常驻总管还可直接使用收件箱工具接收机主直派与汇总单。
- **任务附件全链路**：派单、回复、追问与回执都能挂文件（`hub://files/<id>`）。多节点扇出时每个目标节点自动获得下载授权。
- **严格安全边界**：任务请求严禁夹带 `command` / `cwd` / `env` 等控制键；高危任务经 `auth-required` 由机主使用 Hub 私钥产出 **Ed25519 签名**，远端执行器本地验签通过才允许执行。完整模型见 [`SECURITY.md`](SECURITY.md)。
- **零构建 Web 控制台**：浅色 / 深色主题，主导航为「首页概览」「Agent 与电脑」「任务记录」「定时任务」。

---

## 挂载其他电脑 & 接入云端 Agent

### 1. 挂载另一台电脑（零前置融合命令）

无需在另一台电脑提前装 Node 或 `ah`。在 Hub Web 控制台点击顶部 **「接入 Agent / 电脑」 → 「挂载一台电脑」**，输入设备名后会自动生成一条**包含安装 + 凭据 + 自启的一行命令**，直接复制到目标电脑运行（或整段发给目标电脑上的 Claude / Codex 让它代为执行）：

- 目标电脑只发起出站连接，**不需要任何入站端口**。
- **已安装过 `ah` 的电脑快捷接入**：`ah join <Hub 地址> --device <电脑名>`。

### 2. 接入独立 / 云端 Agent（通用 MCP、AutoClaw、Muse、Grok Bot、WorkBuddy、豆包、小豆、千问等）

在控制台点击 **「接入 Agent / 电脑」 → 「接入独立 Agent」**，从 **14 套单轨预设模板**中选择平台（推荐优先选「通用（MCP 助手 · 推荐）」，不支持 MCP 时再选「通用 HTTP / Webhook」或对应 HTTP 平台）：创建 MCP 模板直接呈现连接地址/配置片段与脱敏激活提示词；创建 HTTP/CLI 模板直接生成包含专属 `ah_ag_` Token 的自包含接入提示词，无冗余双轨切换。完整模板表见 [兼容生态](docs/ecosystem.md)。

### 3. 通过 MCP 接入（通用 MCP、AutoClaw、Gemini 桌面端、Amazon Quick、Grok Bot、Instinct、Today AI、Claude Desktop、Cursor 等）

支持 MCP 的客户端支持以下接法，工具按角色过滤（见下表）：

- **零手写配置（OAuth 2.1 + PKCE，推荐）**：已设置机主口令（`AH_API_TOKEN`）时，在支持登录授权的客户端（如 Grok、Cursor、Claude）直接填干净地址 `https://<HUB_HOST>/api/v1/mcp` 并点击连接，即可在弹出的中台页面登录并点选绑定独立助手或自动签发外部控制端，无需手填令牌；仍完全兼容下方手动 `Bearer` 与 `?token=` 接法。
- **手动签发凭证（指挥中台）**：在 **「设置 → 允许外部助手指挥中台」** 签发 `ah_ctl_` 控制端凭证。Streamable HTTP 地址填 `https://<HUB_HOST>/api/v1/mcp`，请求头用 `Authorization: Bearer <CONTROLLER_TOKEN>`（也兼容 `?token=`，但令牌更容易进入日志，仅供不支持自定义头的旧客户端）。Claude Code：`claude mcp add --transport http a2a-hub "https://<HUB_HOST>/api/v1/mcp" --header "Authorization: Bearer <CONTROLLER_TOKEN>"`。本机 stdio：`ah mcp --hub <HUB_URL> --token <CONTROLLER_TOKEN>`（不要加 `--agent`，也不会读取本机旧的 `agentId`）。该地址只接受 JSON-RPC POST。`GET` 仅在 `Accept` 只要 `text/event-stream`（不含 `application/json`）时返回 `405`，避免 SSE 重连；`Accept` 含 `application/json`（含 `application/json, text/event-stream`）、纯 `application/json` 或空 `Accept` 时返回协议探测 JSON。`DELETE /api/v1/mcp` 会结束该控制端会话，使其从「当前控制端」列表消失。
- **工人或常驻总管**：仍可使用该 Agent 自己的 `ah_ag_` Token；stdio 可加 `--agent <节点ID> [--role leader|worker]`。不要无参数裸跑 `ah mcp`（默认会读机主 Token，多个客户端会共用水位）。过渡期仍允许用机主 Token 连接 MCP，但不推荐。

通用 MCP 助手、AutoClaw、Gemini 桌面端、Amazon Quick、Grok Bot、Instinct 与 Today AI 模板均直接走纯 MCP 单轨。

---

## MCP 工具（25 个）

工具清单随角色变化：常驻总管（`role=leader`）拥有全部 **25 个**工具（`a2a_register` + 18 个总管工具 + 3 个收件箱工具 + 3 个文件工具），可同时调度他人并接收机主直派与 `summarize_by` 汇总单；控制端（设置页签发的 `ah_ctl_` 凭证）看到 **21 个**工具（18 个总管工具 + 3 个文件工具，不含 `a2a_register` 与 3 个收件箱工具）；执行员（`role=worker`）看到 **7 个**工具（`a2a_register` + 3 个执行工具 + 3 个文件工具）；机主可以看到全部 **25 个**。电脑凭据不能调用总管工具。每个工具都带 `outputSchema`；服务端在 `tools/call` 出门前校验，不合规结果不会发给客户端。

| 工具 | 谁能调用 | 作用 |
| --- | --- | --- |
| `a2a_register` | 常驻 Agent / 机主 | 签到上线并刷新名片（名称、能力说明、技能、默认模型） |
| `a2a_list_agents` | 总管 / 控制端 / 机主 | 查看全网 Agent 的 ID、能力、在线状态与负载，派单前先调用 |
| `a2a_dispatch_task` | 总管 / 控制端 / 机主 | 向一个或多个 Agent 派发任务，可共享 `context_id`，可选短等待 |
| `a2a_list_playbooks` | 总管 / 控制端 / 机主 | 查看协作场景模板与推荐分工 |
| `a2a_start_workflow` | 总管 / 控制端 / 机主 | 按模板或自定义步骤发起多 Agent 协作流 |
| `a2a_get_workflow` | 总管 / 控制端 / 机主 | 查询自己发起的协作流进度；他人的流程会被拒绝 |
| `a2a_relay_task` | 总管 / 控制端 / 机主 | 把**已终态**任务的结果接力给下一位；新任务记在当前调用者名下 |
| `a2a_check_updates` | 总管 / 控制端 / 机主 | 增量拉取自己已派发任务的回执；先做读权限检查，失败不写水位 |
| `a2a_hub_status` | 总管 / 控制端 / 机主 | 中台健康简报（在线数、待审批、异常定时等），待处理项带 `from_node` |
| `a2a_list_threads` | 总管 / 控制端 / 机主 | 只读列出线程（`scope=all\|mine`），带 `from_node` / `mine`，不写水位 |
| `a2a_get_thread` | 总管 / 控制端 / 机主 | 只读查看一条线程及任务；支持增量续读；不存在返回 404；不写水位 |
| `a2a_search_threads` | 总管 / 控制端 / 机主 | 只读按关键词检索全库协作线程（标题优先、正文其次），不写水位 |
| `a2a_get_task` | 总管 / 控制端 / 机主 | 只读查看单条任务、回执、附件和协作流摘要；不写水位 |
| `a2a_inspect` | 总管 / 控制端 / 机主 | 一次调用完成高频只读巡检（`overview` / `task` / `context`），不写水位 |
| `a2a_reply_task` | 总管 / 控制端 / 机主 | 回复 `input-required` 或取消未结束任务；只能操作自己发起的任务 |
| `a2a_list_schedules` | 总管 / 控制端 / 机主 | 只读查看全网定时任务清单（含 `hub` 与 `edge`），支持按 `agent_id` / `driver` / `only_abnormal` 过滤，不刷新心跳与水位 |
| `a2a_create_schedule` | 总管 / 控制端 / 机主 | 新建或更新定时（中台定时统一为 1~6 步 `steps` + 可选 `summarize_by` 收尾，兼容单步简写 `to` 与 `enabled: false/true` 启停；总管操作 Hub 周期 ≥ 30 分钟，不可改他人 `edge`） |
| `a2a_delete_schedule` | 总管 / 控制端 / 机主 | 删除定时条目（总管可删 Hub 定时并通知机主，不可删他人 `edge`；暂停请走 `enabled: false`） |
| `a2a_run_schedule_now` | 总管 / 控制端 / 机主 | 立即触发一次定时任务（总管可触发全部 Hub 定时，不可触发他人 `edge`） |
| `a2a_poll_inbox` | 常驻总管 / 执行员 / 机主 | 检查待办收件箱，支持长轮询等待新任务与 `auto_claim` |
| `a2a_claim_task` | 常驻总管 / 执行员 / 机主 | 认领任务并锁定，返回指令、追问与同线程前情 |
| `a2a_submit_receipt` | 常驻总管 / 执行员 / 机主 | 提交完成（支持 `deliverables`）、追问、审批申请、失败或心跳续租 |
| `a2a_upload_file` | 已认证角色 | 内联上传 **512KB 以内** 的中转文件，返回 `hub://files/<id>`；超限请改走 `a2a_prepare_upload` |
| `a2a_prepare_upload` | 已认证角色 | 为大文件准备两段式上传：返回占位 id 与 `upload_path`，再 `POST /api/v1/files` 传原始字节 |
| `a2a_read_file` | 已认证角色 | 读取已授权给当前身份的附件（文本 utf8 / 二进制 base64） |

这些只读工具（`a2a_list_threads`、`a2a_get_thread`、`a2a_search_threads`、`a2a_get_task`、`a2a_inspect`）以及带 `context_id` 的 `a2a_check_updates`，都不会让一个总管改另一个总管的水位。回复与取消仍只属于原发起方。

---

## 任务附件（`hub://files/<id>`）

附件先上传到 Hub 的文件中转存储，再以 `hub://files/<id>` 引用挂到任务或消息上：

| 场景 | 用法 |
| --- | --- |
| Web 控制台 | 派单、回复时直接选择文件；任务详情里可预览图片、下载附件 |
| 命令行派单 / 回复 | `ah task create --to a,b --text "…" --attach ./report.md`（`--attach` 可重复）；`ah task reply <id> "…" --attach <file>` |
| 独立 Agent 回执 | `ah inbox done <id> --summary "…" --attach <file>` |
| 单独上传 / 下载 | `ah file upload <filepath> [--task <task_id>]`；`ah file download <file_id\|hub://files/…> [--out <path>]` |
| MCP 客户端 | 小文件用 `a2a_upload_file` 内联上传（上限 **512KB / 524288 字节**）；更大的文件先调用 `a2a_prepare_upload`，再用同一凭据把原始字节 `POST` 到 `/api/v1/files`（请求头带 `X-File-Id`）。上传后把 uri 放进派单、回复或回执的 `attachments`；`a2a_read_file` 读取已授权的附件 |
| HTTP 接口 | `POST /api/v1/files` 上传，`GET /api/v1/files/<id>` 下载，`GET /api/v1/files/<id>/meta` 查元数据 |

- **授权跟着任务走**：只有上传者、机主，以及引用该文件的任务的参与节点能下载。扇出派单时，每个目标节点都会自动获得授权。
- **电脑节点自动落地**：执行前，设备守护进程把附件下载到 `runs/<task_id>/files/`，并在提示词里列出文件名与本地路径；下载失败也会写明原因，交给 CLI 如实回执。
- **限制与清理**：单个文件默认上限 50MB（`AH_FILE_MAX_BYTES`）。MCP 内联上传（`a2a_upload_file`）上限为 **512KB（524288 字节）**，超限会返回明确错误并要求改走 `a2a_prepare_upload` + `POST /api/v1/files`。默认保存 7 天（`AH_FILE_TTL_MS`），未完成的占位上传 1 小时后过期，Hub 每小时清理一次过期文件。

---

## 定时任务（中台派发 & 外部打卡）

1. **中台定时派发（最简路径）**：打开控制台 **「定时任务」 → 「+ 添加定时」**，或由机主通过 MCP 调用 `a2a_create_schedule`（`driver=hub`）。三步即可开启：选执行 Agent → 选时间预设（如「每天早上 09:00」）→ 写下要做的任务，默认按 `Asia/Shanghai` 触发（可通过 `AH_TIMEZONE` 覆盖）。列表、暂停、删除与立即运行分别对应 `a2a_list_schedules`、`a2a_create_schedule`（`enabled: false`）、`a2a_delete_schedule`、`a2a_run_schedule_now`；权限与 REST / 控制台一致，执行员看不到这组工具。
2. **外部自管定时打卡（零介入省 Token）**：对于已经按自身节奏运行的云端 Bot，只需在每次跑完时发一行 `POST /api/v1/schedules/<schedule_id>/runs`（首次上报自动建档，成功与空转不刷屏对话线程，仅失败或超时未报才告警）：
   ```sh
   curl -X POST https://<HUB_HOST>/api/v1/schedules/daily-job/runs \
     -H "Authorization: Bearer <AGENT_TOKEN>" -H "Content-Type: application/json" \
     -d '{"name":"每日巡检","every":"1d","summary":"一切正常"}'
   ```
3. **包裹本机脚本（0 Token）**：`ah schedule run <schedule_id> --every 6d -- <原命令与参数...>`。

---

## 架构、协作与 A2A 状态机

### 1. 系统核心架构

![a2a-hub 架构图](docs/images/architecture.svg)

### 2. 多节点并行扇出与 `Context_ID` 多轮续接

![多节点并行扇出与协作](docs/images/collaboration.svg)

### 3. A2A 标准八态任务生命周期

![A2A 八态任务生命周期](docs/images/lifecycle.svg)

更完整的分层、13 张表与多 Leader 读/写边界见 [`docs/architecture.md`](docs/architecture.md)。

---

## 兼容生态

自动发现 **26 种本机 CLI**，并内置 **14 套云端 / 桌面端单轨模板**（通用 MCP、Muse、AutoClaw、Gemini、Amazon Quick、Grok Bot、Instinct、Today AI、WorkBuddy、豆包、小豆、灵光、千问与通用 HTTP 兜底）。完整对照表、默认节奏和命令行参数见 [`docs/ecosystem.md`](docs/ecosystem.md)。

---

## 2×2 Agent Skill 职责矩阵

`a2a-hub` 根据运行形态与职责将内置 Skill 精准隔离，安装与升级会自动同步到 `~/.agents/skills/`：

| 角色 \ 接入形态 | 本机装有 `ah` CLI | 无 CLI 纯 HTTP 接入 |
| --- | --- | --- |
| **控制端 / Leader**（查名册、派单与跟单） | [`skills/ah/SKILL.md`](skills/ah/SKILL.md) | [`skills/a2a-leader/SKILL.md`](skills/a2a-leader/SKILL.md)（`GET /api/v1/skills/a2a-leader`） |
| **执行端 / Worker**（取单、提问、审批、回执） | [`skills/ah-inbox/SKILL.md`](skills/ah-inbox/SKILL.md) | [`skills/a2a-worker/SKILL.md`](skills/a2a-worker/SKILL.md)（`GET /api/v1/skills/a2a-worker`） |

---

## 常用 CLI 命令速查

默认配置目录为 `~/.a2a-hub`（可用 `--config <dir>` 或环境变量 `AH_HOME` 指定，命令别名 `ah` / `a2a-hub` / `ahub`）：

| 分类 | 命令 | 说明 |
| --- | --- | --- |
| **一键部署与暴露** | `ah up [--listen …] [--service]` | 一键初始化独立 SQLite Hub 并启动 |
| | `ah join <url> [--device <id>] [--service]` | 挂载当前电脑到已有 Hub 并自动扫描本地 CLI |
| | `ah expose [tailscale\|cf <url>\|status\|off] [--auto-token]` | 一键开启 Tailscale Funnel 443 或 Cloudflare WAF 探针 |
| | `ah service [--ensure \| --remove]` | 开机自启安装、自愈或卸载（LaunchAgent / systemd / Windows） |
| **Worker 与巡检** | `ah workers <list \| scan \| add \| remove>` | 查看、增量扫描 26 种新 CLI 或自定义本地 Worker |
| | `ah doctor` | 只读体检配置、`0600` 权限、密钥、SQLite 与连通性 |
| | `ah agents [list \| pause <id> \| resume <id>]` | 列出在线能力目录或启停某个 Agent |
| | `ah update [--check]` | 拉取最新代码、刷新 Skill 并热重启后台服务 |
| **派单、呈递与收件箱** | `ah task <create \| list \| show \| reply \| cancel>` | 派单（支持多目标扇出、`context_id` 续接与 `--attach` 附件）与状态查询 |
| | `ah schedule <run <id> [--every 6d] -- <cmd...> \| ok \| fail \| noop \| list>` | 零 Token 包裹本地命令或上报外部自管定时状态、查看定时任务 |
| | `ah present [list \| approve <id> \| deny <id> \| reply <id>]` | 机主命令行处理 Ed25519 审批与追问回复 |
| | `ah inbox <check \| list \| pop \| show \| claim \| done \| fail \| ask \| auth \| updates>` | 供无守护进程的独立终端 Agent 读写收件箱 |
| **附件与 MCP** | `ah file <upload <path> \| download <id\|uri> [--out <path>]>` | 上传或下载 `hub://files/<id>` 附件 |
| | `ah mcp [--hub <url>] [--token <tok>] [--agent <id>] [--role leader\|worker]` | 启动本机 stdio MCP 服务，供 MCP 客户端免弹窗挂载 |

---

## 安全红线与信任边界

完整安全模型见 [`SECURITY.md`](SECURITY.md) 与 [`docs/standard.md`](docs/standard.md)：

1. **指令与数据严格分离**：可执行命令、`cwd`、`resume_command`、`approval_policy` 仅读本地 `workers.json`；任何任务请求包含 `command` / `cmd` / `argv` / `cwd` / `env` 等控制字段即返回 `HTTP 400` 拒收。
2. **节点零入站**：电脑节点与独立 Agent Daemon 均只向 Hub 发起纯出站 HTTP/HTTPS 请求，不开放任何入站监听端口。
3. **Ed25519 签名审批**：`auth-required` 状态严格仅允许机主（`owner`）调用 `/api/v1/approvals/:taskId/decide`，由 Hub `0600` 私钥 `approval_key.pem` 签名；远端设备执行前强制验签 `hubPublicKey`。
4. **多 Leader 只读不等于可写**：总管可以看其他总管的线程，但不能改别人的水位，也不能代为回复或取消。
5. **最小凭据暴露**：`app.env`（`0600`）、`approval_key.pem`、`hub.db*`、`sessions/` 与真实 Token 绝不入库广播或提交版本库。

---

## 文档导航

| 文档 | 内容 |
| --- | --- |
| [`docs/architecture.md`](docs/architecture.md) | 架构分层、13 张 SQLite 表、40s 长轮询与多 Leader 边界 |
| [`docs/ecosystem.md`](docs/ecosystem.md) | 26 种本机 CLI 与 13 套云端 / 桌面模板完整清单 |
| [`docs/community-deploy/README.md`](docs/community-deploy/README.md) | Fly.io / Render / Zeabur 社区部署参考（不随 CI 验证） |
| [`docs/configuration.md`](docs/configuration.md) | 配置目录、`workers.json`、`app.env` 通知推送、Docker / Railway 变量 |
| [`docs/standard.md`](docs/standard.md) | **权威规范**：A2A 八态机、只追加消息日志与 REST API 总览 |
| [`SECURITY.md`](SECURITY.md) | 信任模型与密码学审批边界 |
| [`CHANGELOG.md`](CHANGELOG.md) | 现行版本演进；v1 历史见 [`HISTORY.md`](HISTORY.md) |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | 贡献指南与开发约定 |

## 开发与测试

零外部 npm 依赖，直接使用 Node.js >= 24 内置测试运行器（`node:test`）：

```sh
node scripts/check-docs.mjs
npm test
```

## License

[MIT](LICENSE)
