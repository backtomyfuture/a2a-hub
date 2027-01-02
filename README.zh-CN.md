<div align="center">

<img src="docs/images/banner-zh.svg" alt="a2a-hub — 个人多 Agent 协作中台" width="840" />

<p>
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md"><strong>简体中文</strong></a>
</p>

<p>
  <a href="https://github.com/backtomyfuture/a2a-hub/actions/workflows/check.yml"><img src="https://github.com/backtomyfuture/a2a-hub/actions/workflows/check.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/backtomyfuture/a2a-hub/releases"><img src="https://img.shields.io/github/v/release/backtomyfuture/a2a-hub?include_prereleases&sort=semver" alt="GitHub Release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933.svg" alt="Node.js >= 24" />
  <img src="https://img.shields.io/badge/Dependencies-0-10b981.svg" alt="Zero Runtime Dependencies" />
  <img src="https://img.shields.io/badge/Cloud%20Templates-17%20Presets-0ea5e9.svg" alt="17 Cloud Templates" />
</p>

<p>
  <a href="#3-分钟上手">快速开始</a> ·
  <a href="#核心界面一览">界面预览</a> ·
  <a href="#日常能帮你做什么">使用场景</a> ·
  <a href="docs/ecosystem.md">兼容生态</a> ·
  <a href="docs/architecture.md">架构设计</a> ·
  <a href="SECURITY.md">安全模型</a>
</p>

</div>

### 把你手头所有的 AI 助手，变成一支听你指挥的团队

你大概率已经同时在用好几个 AI：手机上的 **Muse / 豆包 / ChatGPT / Grok / Gemini**，电脑上的 **Claude Code / Codex / Cursor**，还有家里的 Mac 和办公室的 Windows。平时想让它们配合干一件事，只能自己当「人肉传话筒」，在不同窗口之间反复复制粘贴。

**`a2a-hub` 是一个面向个人的零代码多 Agent 协作中台**：你只需要挑一个最顺手的 AI 当**总管**（比如 **Muse**、**AutoClaw** 或 **Claude**），把其余云端助手和电脑统一接进来——之后**只跟总管说话**，它自动分工派单、并行协作、收口汇总；遇到发通知、改文件、部署上线等关键动作，自动暂停**等你本人点一下批准才执行**。

<div align="center">
  <img src="docs/images/demo-tour-zh.gif" alt="a2a-hub 控制台实时交互演示：一键审批、Muse 多助手协作、助手与电脑统一管理、自动化简报" width="100%" />
  <p><sub>真机控制台演示：首页一键审批高危动作 → 查看 Muse 总管统筹多助手并行协作 → 统一管理云端助手与电脑 → 定时自动化简报</sub></p>
</div>

---

## 3 步看懂它怎么帮你干活

不用写编排代码，不用懂服务器运维，也不用给家里电脑开放任何公网端口：

<div align="center">
  <img src="docs/images/how-it-works-zh.svg" alt="3 步看懂 a2a-hub：只跟一个总管说话、中台并行分工协作、一页收口高危你拍板" width="100%" />
</div>

---

## 零代码接入：30 秒接上你的 AI 助手和电脑

不管你想接入云端助手（**Muse、豆包、ChatGPT Dots、Grok、Gemini、千问、AutoClaw** 等 17 套主流预设），还是把家里的 Mac、公司的 Windows 电脑挂到中台，都只需要在网页里点几下、复制粘贴即可：

<div align="center">
  <img src="docs/images/demo-connect-zh.gif" alt="a2a-hub 零代码接入演示：选择云端预设生成接入说明，一行命令连接电脑" width="100%" />
  <p><sub>选择平台预设生成专属接入说明。一条命令即可接入电脑，工具和目录直接在控制台统一管理。</sub></p>
</div>

---

## 核心界面一览

Web 控制台开箱即用，**原生支持浅色 / 深色主题与中英文一键切换**，所有待办、协作过程与设备状态一目了然。

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/console-zh-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/images/console-zh-light.png" />
    <img src="docs/images/console-zh-light.png" alt="a2a-hub Web 控制台首页（自适应深浅主题）" width="100%" />
  </picture>
  <p><sub>首页单列极简视图（随系统自动适配深色 / 浅色主题）：顶部一句话掌握全局，高危审批卡片醒目置顶，一眼看清进行中与最近完成</sub></p>
</div>

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/images/view-threads-zh.png" alt="任务记录与多助手并行协作线程" width="100%" />
      <p align="center"><strong>多助手并行协作（任务记录）</strong><br /><sub>Muse 统筹 Grok 调研 + MacBook Pro 上 Claude Code 改版 + 豆包汇总成稿，全过程收在一条线程里，阶段进展与耗时清晰可查。</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/images/view-agents-zh.png" alt="助手与电脑统一管理视图" width="100%" />
      <p align="center"><strong>云端助手与电脑统一在线（助手与电脑）</strong><br /><sub>云端总管与执行助手、Mac / Windows 本机自动发现的 CLI 工具及零 Token 快捷命令，在线状态与忙碌情况一屏掌握。</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/images/view-connect-zh.png" alt="17 套主流 AI 平台预设接入弹窗" width="100%" />
      <p align="center"><strong>17 套主流平台开箱预设</strong><br /><sub>只需选平台、起名字、用大白话写清擅长什么，自动套用推荐连接模式并生成专属接入引导，告别手改配置文件。</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/images/view-automations-zh.png" alt="自动化定时任务与巡检打卡" width="100%" />
      <p align="center"><strong>零 Token 定时协作与巡检（自动化）</strong><br /><sub>支持按时间跑多步协作流（如每日晨间简报、周五周报），也支持助手定时自检打卡——平时静默不打扰，异常或漏报才推送提醒。</sub></p>
    </td>
  </tr>
</table>

---

## 日常能帮你做什么？

| 场景 | 以前怎么做 | 接入 a2a-hub 后 |
| --- | --- | --- |
| **写一篇深度调研 + 配图/改代码** | 在 Grok 查资料 → 复制给 Claude 改代码 → 再粘贴给豆包润色 | 只跟 **Muse** 说一句目标，中台并行派单、超长内容自动打包成文件交接，一页看终稿 |
| **人在外面，调动家里的电脑干活** | 远程桌面卡顿、折腾内网穿透，手机根本没法操作 | 电脑纯出站连上中台，手机上让总管派给家里的 Claude Code / Codex，干完自动回传结果 |
| **每日简报 / 每周进度汇总** | 每天早上手动刷网页、周五翻记录拼周报 | 配一条定时自动化，到点由 Grok 抓取 → 豆包精炼，结果自动推到飞书 / Bark / Telegram |
| **自动执行敏感操作，又怕 AI 乱来** | 要么全自动提心吊胆，要么全靠自己手点 | 设为「执行前需确认」——AI 准备好一切后暂停，你在控制台、一次性短链或飞书卡片点一下 **批准执行** 才真正运行 |

---

## 3 分钟上手

> **零环境门槛**：不用自己折腾 Node.js 或安装依赖。如果电脑上没有 Node.js >= 24，一键脚本会自动下载并校验官方运行环境到 `~/.local/node`（无需管理员权限，不污染系统）。

### 第一步：启动你的专属中台（二选一）

#### 方式 A：先在自己的电脑上体验（最快，2 分钟跑起来）

**macOS / Linux（打开终端粘贴回车）：**

```sh
curl -fsSL https://raw.githubusercontent.com/backtomyfuture/a2a-hub/main/install.sh | sh -s -- --hub
```

**Windows（打开 PowerShell 粘贴回车）：**

```powershell
$env:AH_HUB="1"; irm https://raw.githubusercontent.com/backtomyfuture/a2a-hub/main/install.ps1 | iex
```

终端会打印控制台网址和一次性登录链接。中台所在电脑无需配对，打开「本机管理」或运行 `ah ui`，选择允许使用的工具和目录。发现工具不会自动授权。

#### 方式 B：7×24 云端长期在线（推荐 Docker 或 Railway）

如果你希望关掉笔记本后，手机和云端总管依然随时在线调度，可以把中台放在云主机或托管平台上：

```sh
docker run -d --name a2a-hub -p 8787:8787 \
  -v a2a_hub_data:/data \
  -e AH_API_TOKEN="请替换为你的高强度访问口令" \
  -e AH_PUBLIC_URL="https://hub.你的域名" \
  ghcr.io/backtomyfuture/a2a-hub:latest
```

<details>
<summary>更多部署方式：Railway 官方托管、家里电脑配公网 HTTPS、从源码启动</summary>

- **Railway 一键托管（官方维护）**：仓库根目录已附带 [`.railway/railway.ts`](.railway/railway.ts)（保留 `/data` 持久化卷挂载，设置 `PORT=8787` 与 `AH_API_TOKEN` 即可）。
- **家里电脑快速获得公网 HTTPS**：本机安装后执行 `ah expose tailscale --auto-token`（Tailscale Funnel）或 `ah expose cf https://hub.你的域名 --auto-token`（Cloudflare Tunnel），无需公网 IP 或路由器端口映射。
- **社区部署参考**：Fly.io / Render / Zeabur 模板见 [`docs/community-deploy/`](docs/community-deploy/README.md)。
- **从源码运行**：
  ```sh
  git clone https://github.com/backtomyfuture/a2a-hub.git && cd a2a-hub
  node bin/ah.mjs up
  ```

</details>
> **升级提醒**  停机备份配置目录后，先升级并重启中台，再逐台升级接入的电脑。旧电脑凭据将失效；在控制台对应电脑卡片或「设备详情」点击 **「重新连接」** 生成一次性接入命令并在该电脑执行即可。回退时需停机并恢复完整备份。

### 第二步：把你常用的 AI 助手和电脑接进来

1. **选择总管**。点击「接入助手 / 电脑」，按向导接入你喜欢的助手，如 Dot、Grok Bots 或 Muse。将负责派单的助手设为总管（Leader）。能否派单由角色和连接方式决定。
2. **连接其他电脑**。在「接入电脑」页签复制一条命令（支持 `macOS / Linux`、`Windows` 与 `发给电脑上的 AI 助手`），在目标电脑终端粘贴运行即可自动安装 CLI、接入 `~/.a2a-hub`、扫描本机工具并启动后台服务。已有电脑如需重连，可在卡片或「设备详情」点击 **「重新连接」**。
3. **让本机 Claude Code / Cursor 直接指挥中台（可选）**：
   ```sh
   claude mcp add --transport http a2a-hub "https://<你的中台地址>/api/v1/mcp"
   ```
   浏览器会自动弹出 OAuth 2.1 授权页，输入访问口令并选择 **「自动签发 / 复用外部控制端」** 即可（云端独立助手则使用控制台给出的专属地址 `/api/v1/mcp/agents/<助手代号>`）。

### 第三步：开始协作

- **交给总管统筹**：在 Muse、AutoClaw 或 Claude Code 里直接说出你的目标，在控制台 **「首页」** 处理追问和审批，在 **「任务记录」** 查看多助手并行过程与最终交付。
- **自己随时派单**：点击右上角 **「发起任务」** 按钮，单派或并行发给多个助手，也可以直接在 **「自动化」** 里创建定时简报或事件触发任务。

---

## 为什么选择 a2a-hub？

| 维度 | `a2a-hub` | 代码编排框架（LangGraph / CrewAI / AutoGen） |
| --- | --- | --- |
| **面向人群与上手成本** | 一行安装 + 零构建 Web 控制台，**零编排代码**，非技术用户也能用 | 需要编写 Python/TS 图代码、封装工具与状态归约 |
| **运行时依赖** | **0 npm 外部依赖**（Node.js >= 24 + 内置 `node:sqlite`） | 庞大的 SDK 依赖树与频繁版本冲突 |
| **复用你现有的 AI** | 直接串联你已订阅的 **17 套云端助手** + **28+ 本机 CLI** | 通常需要另配 API Key，难以复用订阅制桌面/网页助手 |
| **跨电脑组网** | 纯出站 40s HTTP 长轮询，**零入站端口**，家庭宽带即连即用 | 往往需要自建 VPN、内网穿透或外部消息队列 |
| **安全与机主主权** | 指令数据严格隔离 + 机主专属 `auth-required` 审批（网页 / 短链 / 飞书卡片） | 需自行搭建鉴权、沙箱与人工审批回调 |
| **原生 MCP 互联** | 内置 Streamable HTTP MCP（20 工具）+ **OAuth 2.1 PKCE** + 实时事件唤醒 | 需额外适配层或静态 Token |

---

## 系统架构与核心能力（面向开发者与架构师）

> **第一架构原则：需要智能的事交给 Agent，需要确定性的事交给 Hub。**（完整演进宪章见 [`docs/boundaries.md`](docs/boundaries.md)）

<div align="center">
  <img src="docs/images/topology.svg" alt="a2a-hub v2.0 架构与多节点编排拓扑" width="100%" />
</div>

- **单文件确定性底座**：Node.js >= 24 ESM，**0 外部 npm 运行时依赖**，单文件 SQLite WAL（15 张核心表 + FTS5 全文检索），`BEGIN IMMEDIATE` 事务驱动标准 A2A 八态机（`submitted` / `working` / `input-required` / `auth-required` / `completed` / `failed` / `canceled` / `rejected`）。
- **28+ 本机 CLI 自动发现与真并发池**：自动识别 Claude Code、Codex、Gemini、Cursor、T3 Code、OpenCode、Copilot、Amp、Droid、Grok、Qwen、Kimi 等，默认 `maxConcurrent = 4` 真并发池 + 同 `(context_id, worker_key)` 串行 `--resume` 续接，支持运行中纠偏与可选 Git Worktree 隔离。详见 [`docs/ecosystem.md`](docs/ecosystem.md)。
- **17 套云端 / 桌面端单轨预设**：9 套纯 MCP 预设（含 ChatGPT Dots 实时 MCP Events 唤醒）+ 8 套 HTTP/CLI 预设（含 Muse 云 VM 自愈保活、豆包飞书群门铃唤醒），创建即直出唯一接法与激活提示词。
- **20 个原生 MCP 工具 + 附件全链路**：Streamable HTTP + OAuth 2.1 PKCE、角色分级过滤、严格 `outputSchema` 出门校验、多 Leader 按 `actor_id` 水位隔离、`hub://files/<id>` 附件中转与超 6000 字长文自动打包交接。详见 [`docs/mcp.md`](docs/mcp.md)。
- **多步 DAG 协作与双模式自动化**：支持并行扇出 + `summarize_by` 汇总、`depends_on` DAG 依赖编排、定时任务与 Webhook 事件触发、外部助手巡检打卡，以及飞书 / Bark / Telegram / 通用 Webhook 分级推送。
- **严格安全边界**：指令与数据彻底分离（请求夹带 `command`/`cwd`/`env` 直接返回 `HTTP 400`）；工作区白名单 `realpath` 防逃逸；固定脚本快捷命令采用 `shell: false` 与二元审批开关；高危 `auth-required` 仅机主本人可放行。详见 [`SECURITY.md`](SECURITY.md)。

---

## 文档导航

| 文档 | 内容 |
| --- | --- |
| [`docs/ecosystem.md`](docs/ecosystem.md) | 28+ 本机 CLI 与 17 套云端 / 桌面单轨预设完整清单 |
| [`docs/architecture.md`](docs/architecture.md) | 系统分层、SQLite 表结构、40s 长轮询与多 Leader 隔离边界 |
| [`docs/boundaries.md`](docs/boundaries.md) | 架构边界与演进宪章、四类复杂度治理与准入六问 |
| [`docs/mcp.md`](docs/mcp.md) | MCP 工具速查、OAuth 2.1 + PKCE 边界与 `hub://files/<id>` 附件规范 |
| [`docs/cli.md`](docs/cli.md) | 完整 `ah` CLI 命令速查、公网暴露与 2×2 内置 Skill 矩阵 |
| [`docs/configuration.md`](docs/configuration.md) | `config.json`、`workers.json`、工作区白名单与 `app.env` 通知配置 |
| [`docs/standard.md`](docs/standard.md) | 权威规范：A2A 八态状态机、只追加消息日志与 REST API 总览 |
| [`docs/workflow-upgrade.md`](docs/workflow-upgrade.md) | 旧版协作模板与步骤确认升级迁移指南 |
| [`docs/data-migration.md`](docs/data-migration.md) | 控制台在线数据迁移（导出、导入、热重载与恢复） |
| [`SECURITY.md`](SECURITY.md) | 信任模型、指令数据分离与机主审批放行边界 |
| [`CHANGELOG.md`](CHANGELOG.md) | 版本演进记录（v1 历史见 [`HISTORY.md`](HISTORY.md)） |

---

## 演进方向

- **更丰富的手机端交互审批渠道**：在现有的 Web 控制台、一次性审批短链与飞书审批卡片基础上，扩展 Telegram / Slack / Discord 原生按钮审批。
- **更低门槛的首次上手引导**：继续打磨「一键试跑」与常见个人场景的开箱体验，让不懂命令行的用户也能 3 分钟完成首单协作。
- **更稳健的实时协作与执行观测**：持续完善 Codex / Claude Code / T3 Code 原生流式纠偏、执行过程留痕与模型能力自发现体验。

## 参与贡献

欢迎提交 Issue 与 Pull Request！贡献前请阅读 [`CONTRIBUTING.md`](CONTRIBUTING.md) 与 [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)。本地运行零依赖文档守门与完整测试集：

```sh
node scripts/check-docs.mjs && npm test
```

## 服务资源边界

可在 `app.env` 或启动环境设置 `AH_FILE_QUOTA_BYTES` 为正整数，限制附件总字节；未设置时不改变原行为，单文件大小限制仍然生效。删除或清理过期附件后空间可复用。每个数据库只运行一个写入中台。重启仅清理有标记、未提交且确认写入方已停止的附件。启动环境与配置文件同时设置时，配额和出站策略分别取更严格的值。

`AH_OUTBOUND_POLICY` 支持 `default`（默认，沿用原有行为）、`off`（关闭服务出站）和 `public-https`（仅允许通过校验的公网 HTTPS 443 端口，禁止重定向和 URL 片段）。受限模式下飞书审批 WebSocket 长连接不可用；策略覆盖中台通知、Webhook、MCP Events 和定时任务的 HTTP 前置检查（含手动运行）。电脑上工具的联网与 Mac 本地 iMessage 提醒由设备控制。受本机授权管理的新配对电脑禁用 iMessage 提醒。修改后需重启。

## License

[MIT](LICENSE)
