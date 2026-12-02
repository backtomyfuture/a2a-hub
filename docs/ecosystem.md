# a2a-hub 兼容生态

这份清单是 README 里「26 种本机 CLI + 12 套云端 / 桌面模板」的完整明细。自动发现逻辑在 [`src/core/cli-catalog.mjs`](../src/core/cli-catalog.mjs)（`KNOWN_CLIS`），模板在 [`src/templates/`](../src/templates/)（由 [`src/templates/index.mjs`](../src/templates/index.mjs) 聚合，`src/core/templates.mjs` 只做兼容重导出）。

Hub 不依赖这些外部工具本身；只在本机已安装对应 CLI 时把它登记为可调度的 Worker，或在控制台为云端 / 桌面 Agent 生成接入提示词。

## 26 种自动发现的本机 CLI

| CLI Key | 工具名称 | 可执行命令 / 别名 | 非交互免审批模式与能力特点 |
| --- | --- | --- | --- |
| `claude` | Claude Code | `claude` | `-p --output-format json --dangerously-skip-permissions`，支持 `--resume` |
| `codex` | Codex CLI | `codex` | `exec --dangerously-bypass-approvals-and-sandbox --json`，支持 `exec resume` |
| `opencode` | OpenCode | `opencode` | `run --format json`，支持 `-s {session}` 续接 |
| `gemini` | Gemini CLI | `gemini` | `-p {prompt} --yolo` |
| `aider` | Aider | `aider` | `--yes --no-auto-commits --message` |
| `goose` | Goose | `goose` | `run --text` |
| `amp` | Amp CLI | `amp` | `--dangerously-allow-all --stream-json -x`，支持 `threads continue` 续接 |
| `droid` | Factory Droid | `droid` | `exec --output-format json --auto high`，支持 `-s {session}` 续接 |
| `agy` | Antigravity CLI | `agy` | `--output-format json --dangerously-skip-permissions -p`，支持 `--conversation` |
| `grok` | Grok CLI | `grok` | `--output-format json --always-approve -p`，支持 `-r {session}` 续接 |
| `cursor` | Cursor Agent | `cursor-agent` | `-p --output-format json --force`，支持 `--resume` 续接 |
| `codebuddy` | CodeBuddy Code | `codebuddy` / `cbc` | `-p --output-format json -y`，兼容数组事件流与 `-r` 续接 |
| `copilot` | GitHub Copilot CLI | `copilot` | `-p {prompt} --allow-all --silent` |
| `qwen` | Qwen Code | `qwen` | `-p {prompt} --yolo --output-format json`，支持 `--resume` |
| `kimi` | Kimi Code CLI | `kimi` | `-p {prompt} --output-format stream-json`，支持 `-S {session}` 续接 |
| `kiro` | AWS Kiro CLI | `kiro-cli` | `chat --no-interactive --trust-all-tools` |
| `cline` | Cline CLI | `cline` | `-y --json` |
| `kilo` | Kilo Code CLI | `kilo` / `kilocode` | `run --auto --format json` |
| `auggie` | Augment Auggie | `auggie` | `--print`，支持 `--resume` |
| `vibe` | Mistral Vibe | `vibe` | `-p {prompt} --auto-approve --output json`，支持 `--resume` |
| `crush` | Charm Crush | `crush` | `crush run {prompt}` |
| `pi` | Pi Coding Agent | `pi` | `-p --mode json` |
| `devin` | Devin CLI | `devin` | `--permission-mode dangerous --respect-workspace-trust false -p` |
| `openhands` | OpenHands CLI | `openhands` | `--headless --json -t` |
| `iflow` | iFlow CLI | `iflow` | `-p {prompt} --yolo` |
| `qoder` | Qoder CLI | `qodercli` / `qoder` | `-p {prompt} --output-format json --yolo` |

新装 CLI 后执行 `ah workers scan`（加 `--force` 可刷新同名内置命令模板，加 `--probe-models` 可探测 CLI 可用模型列表），或在控制台「Agent 与电脑」里扫描本机 / 抽屉内点击「探测模型」。

### 默认模型与 `thinking_level` 支持矩阵

- **默认模型留空语义**：内置发现的 CLI 默认保持 `default_model: ""`（跟随工具自身配置与默认模型）；若本地配置文件探测到默认模型，则记录到 `detected_model` 供界面柔和展示（`自动 · <detected_model>`）与候选提示，不会强行附加 `-m/--model`。
- **模型列表探测（`modelsCommand`）**：`opencode`（`models`）、`agy`（`models`）、`grok`（`models`）、`cursor`（`models`）、`pi`（`--list-models`）支持通过 `ah workers scan --probe-models` 或控制台「探测模型」按钮动态探测可用模型；`claude`、`codex`、`gemini` 附带常用预设候选。
- **思考等级（`thinking_level`）支持矩阵**（统一使用 `off` / `low` / `medium` / `high` / `max` 原始档位名，留空跟随工具默认；不支持的 CLI 自动忽略不传参）：

| CLI Key | 命令行参数形式 | 支持档位 | 映射说明 |
| --- | --- | --- | --- |
| `claude` | `--effort <level>` | `low` / `medium` / `high` / `max` | `off` 自动映射为 `low` |
| `codex` | `-c model_reasoning_effort=<level>` | `low` / `medium` / `high` / `max` | `off`→`low`，`max`→`xhigh` |
| `opencode` | `--variant <level>` | `low` / `medium` / `high` / `max` | `off` 自动映射为 `low` |
| `aider` | `--reasoning-effort <level>` | `low` / `medium` / `high` | `off`→`low`，`max`→`high` |
| `amp` | `--effort <level>` | `low` / `medium` / `high` / `max` | `off` 自动映射为 `low` |
| `droid` | `--reasoning-effort <level>` | `off` / `low` / `medium` / `high` | `max`→`high` |
| `agy` | `--effort <level>` | `low` / `medium` / `high` / `max` | `off` 自动映射为 `low` |
| `grok` | `--reasoning-effort <level>` | `low` / `medium` / `high` / `max` | `off` 自动映射为 `low` |
| `copilot` | `--effort <level>` | `low` / `medium` / `high` / `max` | `off` 自动映射为 `low` |
| `pi` | `--thinking <level>` | `off` / `low` / `medium` / `high` / `max` | 原值透传 |
| 其余 16 种 CLI | 无独立思考参数 | `[]`（不支持） | 透传时自动忽略并正常执行 |

## 12 套云端 / 桌面端接入模板

| 模板 ID | 预设名称 | 角色 | 接入方式 | 默认节奏 | 典型定位 |
| --- | --- | --- | --- | --- | --- |
| `generic` | 通用（自定义参数） | `worker` | HTTP 定时检查 | 5 分钟 | 自由配置任何协议接入 Agent |
| `muse` | Muse（临时云 VM） | `leader` | HTTP 长轮询 | 2 分钟 | 云端主调度，拆解目标并扇出编排，VM 自愈保活 |
| `autoclaw` | AutoClaw（澳龙桌面端） | `leader` | HTTP 定时检查 | 5 分钟 | 智谱桌面端 Agent，7×24 巡检与多 Agent 协同调度 |
| `gemini` | Gemini（桌面端） | `worker` | MCP 定时检查 | 60 分钟 | 多模态分析与超大上下文检索 |
| `amazon-quick` | Amazon Quick（云端 MCP） | `worker` | MCP 定时检查 | 15 分钟 | Quick Flows 定时巡检与企业数据协作 |
| `grok-bot` | Grok Bot（Webhook） | `worker` | Webhook 门铃 | 30 分钟兜底 | 实时联网搜索与 X/Web 舆情分析 |
| `workbuddy` | WorkBuddy（云端定时版） | `worker` | HTTP 定时检查 | 30 分钟 | 办公日程、会议纪要与团队触达，每次运行都是新沙箱 |
| `doubao` | 豆包（云端定时） | `worker` | HTTP 定时检查 | 60 分钟 | 中文长文写作、资料总结与创意策划 |
| `xiaodou` | 小豆（豆包工作沙箱） | `worker` | HTTP 定时检查 | 60 分钟 | 豆包工作 Linux 沙箱，`ah` CLI + `ensure.sh` + 小时级定时接单 |
| `lingguang` | 灵光（蚂蚁 Agent） | `worker` | HTTP 定时检查 | 5 分钟 | 中文资料整理与结构化总结 |
| `qwen` | 千问 Go（小时级定时） | `worker` | HTTP 定时检查 | 60 分钟 | 结构化数据分析、文档翻译与代码辅助 |
| `today` | Today AI（云端定时） | `worker` | HTTP 定时检查 | 15 分钟 | 纯 curl 直连精简巡检，异常按任务隔离 |

老版本 Hub 的配置目录里若已有 `agent_templates.json`，升级时会保留你自定义的模板，并自动刷新未锁定的内置元数据。
