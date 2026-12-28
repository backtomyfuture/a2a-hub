<div align="center">

<img src="docs/images/banner-zh.svg" alt="a2a-hub：只跟一个 AI 说话，它替你调动其他所有 AI" width="840" />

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
  <a href="#三步用起来">三步用起来</a> ·
  <a href="#接入你的-ai-和电脑">接入 AI 和电脑</a> ·
  <a href="#常见问题">常见问题</a> ·
  <a href="#给开发者">给开发者</a>
</p>

</div>

**你手头的 AI 越来越多，每个都要单独打开、单独交代。a2a-hub 把它们接到一起：你只跟一个总管（比如 Muse）说想要什么，它把任务分给合适的 AI 和电脑，再把结果汇总给你。**

<p align="center">
  <img src="docs/images/demo-zh.gif" alt="演示：把成都旅行目标交给 Muse，Muse 分给 Gemini、豆包和家里的 Mac mini，发邮件前等你批准，最后交回完整行程" width="100%" />
  <br />
  <sub>真实控制台界面，任务内容为演示数据，等待时间已压缩。</sub>
</p>

## 它怎么工作

<p align="center">
  <img src="docs/images/how-it-works-zh.svg" alt="你把目标告诉 Muse，Muse 通过 a2a-hub 把任务分给云端助手和电脑上的 AI，再把结果交回给你" width="100%" />
</p>

你可以这样交代：

- “带爸妈去成都玩 5 天，帮我做成手机网页，发邮件给家人前先问我。”
- “比较这三款血压计，告诉我哪款适合老人。”
- “用办公室电脑把这 6 份发票汇总成报销表。”

## 三步用起来

### 1. 装到一台常开的电脑上

打开终端（Windows 打开 PowerShell），粘贴对应的一行命令并回车。缺少的运行环境会自动装好，以后开机也会自动启动。

**macOS / Linux：**

```sh
curl -fsSL https://raw.githubusercontent.com/backtomyfuture/a2a-hub/main/install.sh | sh -s -- --hub
```

**Windows（PowerShell）：**

```powershell
$env:AH_HUB="1"; irm https://raw.githubusercontent.com/backtomyfuture/a2a-hub/main/install.ps1 | iex
```

### 2. 打开控制台

在这台电脑的浏览器里打开 <http://127.0.0.1:8787/>，粘贴安装窗口里显示的“机主 Token”登录。这台电脑上已经装好的 AI 命令行工具（如 Claude Code、Codex）会自动出现在「助手与电脑」里。

> 机主 Token 相当于管理员密码，请保存好，不要发给别人。

### 3. 请一位总管，然后交代任务

> **Muse、豆包这类云端 AI 需要能从外网访问你的中台。** 在电脑上装好并登录 [Tailscale](https://tailscale.com/download)，运行 `ah expose tailscale --auto-token`，再回控制台生成接入说明。也可以把中台[装在云服务器上](#部署到云服务器)。只用自己电脑上的 AI 时不需要这一步。

点右上角的「接入助手 / 电脑」，选 Muse，把生成的那段话复制发给它。等它显示“在线”，就可以点「发起任务」，选中 Muse，写下目标，并勾选「让总管自己拆分任务并等待结果」。

<p align="center">
  <img src="docs/images/connect-zh.gif" alt="演示：点击接入助手，选择 Muse，复制生成的接入说明" width="100%" />
</p>

## 接入你的 AI 和电脑

所有助手和电脑都在一个页面里，谁在线、谁擅长什么，一眼就能看到。

<p align="center">
  <img src="docs/images/agents-zh.png" alt="助手与电脑页面：Muse、豆包、Gemini、Grok Bot 和两台电脑都在线" width="100%" />
</p>

| 想接入 | 怎么做 |
| --- | --- |
| **云端 AI**：Muse、豆包、Gemini、ChatGPT Dots、千问等 | 点「接入助手 / 电脑」，选平台，按页面提示把生成的说明发给它（豆包另需一个飞书群来即时唤醒） |
| **另一台电脑**：Windows、Mac、Linux | 点「连接一台电脑」，把生成的命令粘贴到那台电脑上 |
| 用 **Claude Code、Cursor** 指挥中台 | 填入 `https://<你的中台地址>/api/v1/mcp`，在弹出的页面里登录 |

内置 16 套平台模板，并能自动识别 28 种本机 AI 命令行工具，见[完整清单](docs/ecosystem.md)。

## 重要的事，可以让它先问你

需要你点头的任务会停下来，出现在首页的「待你处理」里，手机上也能批准或拒绝。

<p align="center">
  <img src="docs/images/approve-zh.png" alt="手机上的两种批准方式：控制台首页，或通知里的一次性链接" width="640" />
</p>

> **电脑上的 AI 默认直接执行，不会逐次询问。** 想更稳妥，就在助手详情里把「安全确认策略」改成“每次执行前都问我”。这个开关管的是中台所在的电脑；其他电脑要在那台电脑本地的配置里修改，见[安全说明](SECURITY.md)。想在手机上收到提醒，可在「设置」里配置通知并开启一次性确认链接，支持飞书、Bark 和 Telegram。

## 每天重复的事，让它按时做

在「自动化」里设好时间，每次的结果和下次运行时间都会列出来。

<p align="center">
  <img src="docs/images/automation-zh.png" alt="自动化页面：每日新闻简报、机票价格检查和每周照片备份" width="100%" />
</p>

## 常见问题

**要花钱吗？** a2a-hub 免费开源。你接入的 AI 按它们各自的方式收费。

**我的数据在哪里？** 任务记录和文件存在你安装中台的那台机器上。任务内容会发给负责执行的 AI，由对应平台处理。

**电脑关机了怎么办？** 装着中台的电脑关机后，整个中台会停止工作，所以建议装在常开的电脑或云服务器上。其他电脑关机只影响那台电脑上的 AI。

**一定要用 Muse 吗？** 不用。其他助手也可以在详情里设为“总管”，你也可以不设总管，直接把任务派给某个 AI。

**连不上怎么办？** 在电脑上运行 `ah doctor`，它会检查配置并指出问题。仍未解决可以[提交 Issue](https://github.com/backtomyfuture/a2a-hub/issues)，注意不要贴出 Token。

---

## 给开发者

a2a-hub 基于 Node.js >= 24 和单文件 SQLite，没有 npm 运行时依赖。远端电脑只需主动连出，不用开放入站端口。

### 部署到云服务器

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

### 与代码编排框架的区别

| 维度 | `a2a-hub` | 代码编排框架（LangGraph / CrewAI / AutoGen） |
| --- | --- | --- |
| **上手方式** | 一行命令安装 + 零构建 Web 控制台，无需写编排代码 | 需要编写图/节点代码、工具封装与状态归约 |
| **运行时依赖** | **0 npm 运行时依赖**（Node.js >= 24 内置 `node:sqlite`） | 庞大的 Python/JS 依赖树与版本对齐成本 |
| **本机 CLI 执行** | 自动发现 **28+ 本机 CLI**，真并发池 + `--resume` 续接 | 需要自行封装子进程、日志与会话管理 |
| **跨机通信** | 纯出站 40s HTTP 长轮询，**零入站端口** | 需要自建 VPN、SSH 隧道或消息队列 |
| **高危审批护栏** | 机主专属 `auth-required` 放行（控制台 / 一次性短链 / 飞书卡片） | 需自行搭建鉴权与审批回调链路 |
| **MCP 原生接入** | 内置 Streamable HTTP MCP（`/api/v1/mcp`）+ **OAuth 2.1 PKCE** | 需额外适配层或静态 Token |

### 系统架构

<div align="center">
  <img src="docs/images/topology.svg" alt="a2a-hub v2.0 架构与多节点编排拓扑" width="100%" />
</div>

单文件 SQLite WAL（14 张核心表 + FTS5 全文检索）、`BEGIN IMMEDIATE` 事务驱动的 A2A 标准八态机（`submitted` / `working` / `input-required` / `auth-required` / `completed` / `failed` / `canceled` / `rejected`）以及纯出站 40s 长轮询。完整分层见 [`docs/architecture.md`](docs/architecture.md)，权威协议见 [`docs/standard.md`](docs/standard.md)。

### 核心能力

- **28+ 本机 CLI 自动发现**：覆盖 Claude Code、Codex、Gemini、Cursor、OpenCode、Copilot、Amp、Droid、Grok、Qwen、Kimi 等，默认 `maxConcurrent = 4` 真并发池 + 同 `(context_id, worker_key)` 串行 `--resume` 续接。详见 [`docs/ecosystem.md`](docs/ecosystem.md)。
- **16 套云端与桌面端单轨预设**：9 套纯 MCP 预设 + 7 套 HTTP/CLI 预设，创建即直出唯一接法与激活提示词。
- **20 个原生 MCP 工具 + 附件全链路**：Streamable HTTP + OAuth 2.1 PKCE、角色分级过滤、`outputSchema` 出门校验、多 Leader 水位隔离与 `hub://files/<id>` 附件中转。详见 [`docs/mcp.md`](docs/mcp.md)。
- **MCP 地址分两种**：独立 / 云端助手用控制台给出的专属地址 `https://<HUB_HOST>/api/v1/mcp/agents/<助手代号>`；Claude Code、Cursor 等客户端临时指挥中台时用通用地址 `https://<HUB_HOST>/api/v1/mcp`。
- **零 Token 定时任务**：支持中台定时派发多步协作流，以及外部脚本/Bot 打卡上报（`ah schedule run` / `POST /api/v1/schedules/<id>/runs`），仅失败或漏报时告警。
- **严格安全边界**：指令与数据彻底分离（请求夹带 `command`/`cwd`/`env` 直接返回 `HTTP 400`）；工作区白名单 `realpath` 防逃逸；高危 `auth-required` 仅机主本人可放行。详见 [`SECURITY.md`](SECURITY.md)。
- **完整 CLI 工具链**：通过 `ah` 一站式管理中台、设备、Worker、机主审批与独立收件箱。详见 [`docs/cli.md`](docs/cli.md)。

### 文档导航

| 文档 | 内容 |
| --- | --- |
| [`docs/architecture.md`](docs/architecture.md) | 架构分层、14 张 SQLite 表、40s 长轮询与多 Leader 边界 |
| [`docs/boundaries.md`](docs/boundaries.md) | 架构边界与演进宪章、四类复杂度、准入六问与 Phase 1 实证结论 |
| [`docs/mcp.md`](docs/mcp.md) | 20 个 MCP 工具速查、OAuth 2.1 边界与 `hub://files/<id>` 附件规范 |
| [`docs/cli.md`](docs/cli.md) | 完整 `ah` CLI 命令速查、公网暴露与 2×2 内置 Skill 矩阵 |
| [`docs/ecosystem.md`](docs/ecosystem.md) | 28+ 本机 CLI 与 16 套云端 / 桌面单轨模板完整清单 |
| [`docs/configuration.md`](docs/configuration.md) | `config.json`、`workers.json`、工作区目录与 `app.env` 通知配置 |
| [`docs/standard.md`](docs/standard.md) | 权威规范：A2A 八态机、只追加消息日志与 REST API 总览 |
| [`SECURITY.md`](SECURITY.md) | 信任模型、指令数据分离与机主审批放行边界 |
| [`CHANGELOG.md`](CHANGELOG.md) | 现行版本演进（v1 历史见 [`HISTORY.md`](HISTORY.md)） |
| [`docs/workflow-upgrade.md`](docs/workflow-upgrade.md) | 旧协作模板与步骤确认升级指南 |

## 参与贡献

欢迎提交 Issue 与 Pull Request！贡献前请阅读 [`CONTRIBUTING.md`](CONTRIBUTING.md) 与 [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)。本地运行零依赖检查与测试：

```sh
node scripts/check-docs.mjs && npm test
```

## License

[MIT](LICENSE)
