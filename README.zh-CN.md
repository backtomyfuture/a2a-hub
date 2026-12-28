<div align="center">

<img src="docs/images/banner.svg" alt="a2a-hub — 零依赖自托管多 Agent 编排中台" width="840" />

<p>
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md"><strong>简体中文</strong></a>
</p>

<p>
  <a href="https://github.com/backtomyfuture/a2a-hub/actions/workflows/check.yml"><img src="https://github.com/backtomyfuture/a2a-hub/actions/workflows/check.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/backtomyfuture/a2a-hub/releases"><img src="https://img.shields.io/github/v/release/backtomyfuture/a2a-hub?include_prereleases&sort=semver" alt="GitHub Release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933.svg" alt="Node.js >= 24" />
  <img src="https://img.shields.io/badge/Cloud%20Templates-16%20Presets-0ea5e9.svg" alt="16 Cloud Templates" />
</p>

<p>
  <a href="docs/architecture.md">架构设计</a> ·
  <a href="docs/mcp.md">MCP 与附件</a> ·
  <a href="docs/cli.md">CLI 速查</a> ·
  <a href="docs/ecosystem.md">兼容生态</a> ·
  <a href="docs/configuration.md">配置手册</a> ·
  <a href="SECURITY.md">安全模型</a>
</p>

</div>

**云端总管负责调度，本机 CLI 负责干活，你只在关键节点审批。**

`a2a-hub` 是基于 Node.js >= 24 与单文件 SQLite WAL 的零依赖自托管多 Agent 编排中台。不用写编排代码，不用开放入站端口，打开控制台就能把 Claude Code、Cursor、Codex、Gemini 和多台电脑上的终端工具收在一起并行派单。

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/console-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/images/console-light.png" />
    <img src="docs/images/console-light.png" alt="a2a-hub Web 控制台" width="100%" />
  </picture>
</div>

---

[旧协作模板与步骤确认升级指南](docs/workflow-upgrade.md)

## 为什么选择 a2a-hub？

| 维度 | `a2a-hub` | 代码编排框架（LangGraph / CrewAI / AutoGen） |
| --- | --- | --- |
| **上手方式** | 一行命令安装 + 零构建 Web 控制台，无需写编排代码 | 需要编写图/节点代码、工具封装与状态归约 |
| **运行时依赖** | **0 npm 运行时依赖**（Node.js >= 24 内置 `node:sqlite`） | 庞大的 Python/JS 依赖树与版本对齐成本 |
| **本机 CLI 执行** | 自动发现 **28+ 本机 CLI**，真并发池 + `--resume` 续接 | 需要自行封装子进程、日志与会话管理 |
| **跨机通信** | 纯出站 40s HTTP 长轮询，**零入站端口** | 需要自建 VPN、SSH 隧道或消息队列 |
| **高危审批护栏** | 机主专属 `auth-required` 放行（控制台 / 一次性短链 / 飞书卡片） | 需自行搭建鉴权与审批回调链路 |
| **MCP 原生接入** | 内置 Streamable HTTP MCP（`/api/v1/mcp`）+ **OAuth 2.1 PKCE** | 需额外适配层或静态 Token |

---

## 5 分钟上手

> **零环境依赖前置**：若目标机器未安装 Node.js >= 24，安装脚本会自动下载并 SHA-256 校验官方 Node 24 LTS 到 `~/.local/node`（无需 `root` 权限），不污染系统环境。

### 1. 一行启动中台

**macOS / Linux：**

```sh
curl -fsSL https://raw.githubusercontent.com/backtomyfuture/a2a-hub/main/install.sh | sh -s -- --hub
```

**Windows（PowerShell）：**

```powershell
$env:AH_HUB="1"; irm https://raw.githubusercontent.com/backtomyfuture/a2a-hub/main/install.ps1 | iex
```

**Docker（7×24 云主机 / 服务器）：**

```sh
docker run -d --name a2a-hub -p 8787:8787 \
  -v a2a_hub_data:/data \
  -e AH_API_TOKEN="请替换为你的高强度密钥" \
  -e AH_PUBLIC_URL="https://hub.你的域名" \
  ghcr.io/backtomyfuture/a2a-hub:latest
```

<details>
<summary>从源码本地构建或部署到 Railway</summary>

```sh
git clone https://github.com/backtomyfuture/a2a-hub.git && cd a2a-hub
docker build -t a2a-hub .
# 或不用 Docker 直接前台启动：
node bin/ah.mjs up
```

Railway IaC 配置见 [`.railway/railway.ts`](.railway/railway.ts)（保留 `/data` 卷挂载，设置 `PORT=8787` 与 `AH_API_TOKEN`）。Fly.io / Render / Zeabur 的社区参考配置见 [`docs/community-deploy/`](docs/community-deploy/README.md)。

</details>

### 2. 接入外部 AI 助手（MCP OAuth 2.1）

独立 / 云端 MCP 助手请使用控制台给出的专属地址 `https://<HUB_HOST>/api/v1/mcp/agents/<助手代号>`。若只是让 **Claude Code**、**Cursor** 等客户端临时指挥中台，填入通用地址 `https://<HUB_HOST>/api/v1/mcp`：

```sh
claude mcp add --transport http a2a-hub "https://<HUB_HOST>/api/v1/mcp"
```

在弹出的 OAuth 2.1 授权页登录机主口令并选择 **「自动签发 / 复用外部控制端」** 即可。家里电脑需要公网 HTTPS？执行 `ah expose tailscale --auto-token` 或 `ah expose cf https://hub.你的域名 --auto-token`。

### 3. 挂载电脑并派发任务

- **挂载其他电脑**：在控制台 **「接入助手 / 电脑」 → 「连接一台电脑」** 生成一条零前置融合命令（或直接运行 `ah join <Hub 地址>`）。
- **通过总管协作**：把目标交给已接入的总管，在「首页」处理审批与追问，在「任务记录」查看协作过程和结果。「自动化」集中展示按时间运行、事件触发和助手自行管理的任务。
- **手动派单**：在控制台、`ah task create`，或让 Claude Code / Cursor 调用 `a2a_dispatch_task`，向本机 Codex、Claude Code 与云端 Agent 并行扇出任务。

---

## 系统架构

<div align="center">
  <img src="docs/images/topology.svg" alt="a2a-hub v2.0 架构与多节点编排拓扑" width="100%" />
</div>

单文件 SQLite WAL（14 张核心表 + FTS5 全文检索）、`BEGIN IMMEDIATE` 事务驱动的 A2A 标准八态机（`submitted` / `working` / `input-required` / `auth-required` / `completed` / `failed` / `canceled` / `rejected`）以及纯出站 40s 长轮询。完整分层见 [`docs/architecture.md`](docs/architecture.md)，权威协议见 [`docs/standard.md`](docs/standard.md)。

---

## 核心能力

- **28+ 本机 CLI 自动发现**：覆盖 Claude Code、Codex、Gemini、Cursor、OpenCode、Copilot、Amp、Droid、Grok、Qwen、Kimi 等，默认 `maxConcurrent = 4` 真并发池 + 同 `(context_id, worker_key)` 串行 `--resume` 续接。详见 [`docs/ecosystem.md`](docs/ecosystem.md)。
- **16 套云端与桌面端单轨预设**：10 套纯 MCP 预设 + 6 套 HTTP/CLI 预设，创建即直出唯一接法与激活提示词。
- **19 个原生 MCP 工具 + 附件全链路**：Streamable HTTP + OAuth 2.1 PKCE、角色分级过滤、`outputSchema` 出门校验、多 Leader 水位隔离与 `hub://files/<id>` 附件中转。详见 [`docs/mcp.md`](docs/mcp.md)。
- **零 Token 定时任务**：支持中台定时派发多步协作流，以及外部脚本/Bot 打卡上报（`ah schedule run` / `POST /api/v1/schedules/<id>/runs`），仅失败或漏报时告警。
- **严格安全边界**：指令与数据彻底分离（请求夹带 `command`/`cwd`/`env` 直接返回 `HTTP 400`）；工作区白名单 `realpath` 防逃逸；高危 `auth-required` 仅机主本人可放行。详见 [`SECURITY.md`](SECURITY.md)。
- **完整 CLI 工具链**：通过 `ah` 一站式管理中台、设备、Worker、机主审批与独立收件箱。详见 [`docs/cli.md`](docs/cli.md)。

---

## 文档导航

| 文档 | 内容 |
| --- | --- |
| [`docs/architecture.md`](docs/architecture.md) | 架构分层、14 张 SQLite 表、40s 长轮询与多 Leader 边界 |
| [`docs/boundaries.md`](docs/boundaries.md) | 架构边界与演进宪章、四类复杂度、准入六问与 Phase 1 实证结论 |
| [`docs/mcp.md`](docs/mcp.md) | 19 个 MCP 工具速查、OAuth 2.1 边界与 `hub://files/<id>` 附件规范 |
| [`docs/cli.md`](docs/cli.md) | 完整 `ah` CLI 命令速查、公网暴露与 2×2 内置 Skill 矩阵 |
| [`docs/ecosystem.md`](docs/ecosystem.md) | 28+ 本机 CLI 与 16 套云端 / 桌面单轨模板完整清单 |
| [`docs/configuration.md`](docs/configuration.md) | `config.json`、`workers.json`、工作区目录与 `app.env` 通知配置 |
| [`docs/standard.md`](docs/standard.md) | 权威规范：A2A 八态机、只追加消息日志与 REST API 总览 |
| [`SECURITY.md`](SECURITY.md) | 信任模型、指令数据分离与机主审批放行边界 |
| [`CHANGELOG.md`](CHANGELOG.md) | 现行版本演进（v1 历史见 [`HISTORY.md`](HISTORY.md)） |

---

## 路线图

- **Web 控制台多语言切换**（简体中文 / English 原生切换）
- **DAG 编排**（代码评审、深度调研、自动化发版流水线）
- **更丰富的审批与通知渠道**（在飞书卡片与一次性短链之外扩展 Slack / Discord / Telegram 交互审批）

## 参与贡献

欢迎提交 Issue 与 Pull Request！贡献前请阅读 [`CONTRIBUTING.md`](CONTRIBUTING.md) 与 [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)。本地运行零依赖检查与测试：

```sh
node scripts/check-docs.mjs && npm test
```

## License

[MIT](LICENSE)
