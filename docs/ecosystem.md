# a2a-hub 兼容生态

这份清单是 README 里「28 种本机 CLI + 17 套云端 / 桌面模板」的完整明细。自动发现逻辑在 [`src/core/cli-catalog.mjs`](../src/core/cli-catalog.mjs)（`KNOWN_CLIS`），模板在 [`src/templates/`](../src/templates/)（由 [`src/templates/index.mjs`](../src/templates/index.mjs) 聚合）。

Hub 不依赖这些外部工具本身；只在本机已安装对应 CLI 时把它登记为可调度的 Worker，或在控制台为云端 / 桌面 Agent 生成接入提示词。

## 28 种自动发现的本机 CLI

| CLI Key | 工具名称 | 可执行命令 / 别名 | 非交互免审批模式与能力特点 |
| --- | --- | --- | --- |
| `claude` | Claude Code | `claude` | `-p --output-format stream-json --verbose --dangerously-skip-permissions`（stdin 单次传入，支持 `{schema_args}`、`--resume` 与防递归提示；在 Hub 支持 `replay_guard`、本机 `AH_NATIVE_CLAUDE` 开启且为标准非旧版模板并验证 `>=2.1.358` 时自动走单任务双向流 `claude_stream`，纠偏按「已中断上一轮，正在按补充要求继续」合并续接，显式热池仍按原配置） |
| `codex` | Codex CLI | `codex` | `exec --dangerously-bypass-approvals-and-sandbox --json --skip-git-repo-check {schema_args} -`（末尾 `-` stdin 传入；`exec resume` 将 `{schema_args}` 置于 `{session}` 前，原生 `--output-schema` 仅对已验证版本 `>=0.180.0` 且满足严格对象子集时注入，含防递归提示；在 Hub 支持 `replay_guard`、本机 `AH_NATIVE_CODEX` 开启且为标准非旧版模板并验证 `>=0.180.0` 时自动走 `codex app-server` 原生控制与 `turn/steer` / `turn/interrupt`，否则安全回退冷执行） |
| `opencode` | OpenCode | `opencode` | `run --format json`，支持 `-s {session}` 续接 |
| `gemini` | Gemini CLI | `gemini` | `-p {prompt} --yolo` |
| `aider` | Aider | `aider` | `--yes --no-auto-commits --message` |
| `goose` | Goose | `goose` | `run --text` |
| `amp` | Amp CLI | `amp` | `--dangerously-allow-all --stream-json -x`，支持 `threads continue` 续接 |
| `droid` | Factory Droid | `droid` | `exec --output-format stream-json --auto high`，支持 `-s {session}` 续接 |
| `agy` | Antigravity CLI | `agy` | `--output-format stream-json --dangerously-skip-permissions -p`，支持 `--conversation` |
| `grok` | Grok CLI | `grok` | `--output-format stream-json --always-approve -p`，支持 `-r {session}` 续接 |
| `cursor` | Cursor Agent | `cursor-agent` | `-p --output-format json --force`，支持 `--resume` 续接 |
| `codebuddy` | CodeBuddy Code | `codebuddy` / `cbc` | `-p --output-format json -y`，兼容数组事件流与 `-r` 续接 |
| `cli` | CodeBuddy Code（企业版） | `cli`（须确认为企业版 CodeBuddy） | 与 `codebuddy` 相同：`-p --output-format json -y`，`-r` 续接；另支持 `--effort`；默认模型读 `~/.cli/settings.json` |
| `copilot` | GitHub Copilot CLI | `copilot` | `-p {prompt} --allow-all --silent` |
| `qwen` | Qwen Code | `qwen` | `-p {prompt} --yolo --output-format json`，支持 `--resume` |
| `kimi` | Kimi Code CLI | `kimi` | `-p {prompt} --output-format stream-json`，支持 `-S {session}` 续接 |
| `kiro` | AWS Kiro CLI | `kiro-cli` | `chat --no-interactive --trust-all-tools` |
| `cline` | Cline CLI | `cline` | `-y --json` |
| `kilo` | Kilo Code CLI | `kilo` / `kilocode` | `run --auto --format json` |
| `auggie` | Augment Auggie | `auggie` | `--print`，支持 `--resume` |
| `vibe` | Mistral Vibe | `vibe` | `-p {prompt} --auto-approve --output json`，支持 `--resume` |
| `crush` | Charm Crush | `crush` | `crush run {prompt}` |
| `pi` | Pi Coding Agent | `pi` | `-p --mode json`，支持 `--session-id {session}` 续接 |
| `devin` | Devin CLI | `devin` | `--permission-mode dangerous --respect-workspace-trust false -p` |
| `openhands` | OpenHands CLI | `openhands` | `--headless --json -t` |
| `iflow` | iFlow CLI | `iflow` | `-p {prompt} --yolo` |
| `qoder` | Qoder CLI | `qodercli` / `qoder` | `-p {prompt} --output-format json --yolo` |
| `t3` | T3 Code | `t3` | `thread start --wait --json --generate-title {model_args} {thinking_args} {cwd} -`（stdin `-` 传参，默认工作区 `~/.t3/scratch`），支持 `<provider>/<model>`、思考等级、`thread send` 续接与 `input-required` 原生追问 |

新装 CLI 后执行 `ah workers scan`（加 `--probe-models` 可探测 CLI 可用模型列表），或在控制台「助手与电脑」打开对应电脑的「更多」菜单，选择「扫描本机工具」或「刷新模型」（抽屉内也可点击「刷新模型」）。如需升级已有 `claude` / `codex` 旧版内置模板，请使用按助手安全预览升级：`ah workers upgrade <key> --dry-run`（或本机 `ah ui` / `/#local-node` 面板），任一手改或 `output_mode` 冲突都会自动跳过。

- **T3 Code（`t3`）本地多 Agent 编排节点**：通过 `-` 从 stdin 读入任务提示词（彻底规避 Windows `cmd.exe` 多行截断、长度上限与引号转义隐患），通过 `{cwd}` 绑定工作区目录（默认 `~/.t3/scratch`，若设置了环境变量 `T3CODE_HOME` 则优先使用 `$T3CODE_HOME/scratch`；要为特定仓库建专属 T3 Worker，只需在 `workers.json` 或控制台「工作目录」填该仓库路径即可；新装 T3 Code 首次使用前需在 T3 中打开一次对应工作区或执行 `t3 project add <目录>`）。
  - **可信文件夹白名单（`~/.t3/trusted-folders.json`）**：支持通过 `~/.t3/trusted-folders.json`（或 `$T3CODE_HOME/trusted-folders.json`）声明跨父目录、带自定义别名的可信工作区白名单（`{"version":1,"folders":[{"name":"...","path":"..."}]}`）。文件存在即接管 T3 工作区清单并忽略 `workspace_root`，5 秒热感知变更并支持 `ah doctor` 诊断；若文件损坏或条目全被过滤则 fail-closed 暴露空清单，文件不存在时平滑回退 `workspace_root`。
  - **模型与思考等级**：支持通过 `<provider>/<model>`（如 `grok/grok-4.7`、`claude/claude-sonnet-4-6`）自动拆分为 `--provider <id> --model <slug>`，并自动读取 `~/.t3/userdata/settings.json` 中的非密钥默认模型与可见模型候选；仅在显式传入 `<provider>/<model>` 时按 provider 映射附加 `--option effort=<level>`（Codex 映射为 `--option reasoningEffort=<level>`），未指定模型时自动忽略思考等级以兼容 T3 CLI 约束（`t3 thread send` 续聊时不传模型与思考参数）。
  - **等待输入、状态回执与续聊**：当 `t3` 以 `exit 2` 且 `status: "waiting"`（或 stderr 提示 waiting for an answer）暂停时，`DeviceDaemon` 会只读拉取该线程最新回复与链接并转为原生 A2A `input-required` 状态；普通文字追问可直接在控制台 / 通知 / Leader 回复后经 `t3 thread send` 续接同一线程，但 **T3 内部命令/文件/选项审批卡片无法仅靠文本消息放行，需打开 T3 Code 桌面端处理**。任务完成或失败时也会尽力从 `t3 thread show --json` 补齐 `thread_link`、`thread_status` 与 `actual_model` 写入回执。
  - **旧线程失效自愈与超时边界**：若用户在 T3 Code 删掉了历史线程导致续接返回 `Thread ... was not found`，守护进程会自动清除过期本地会话并新建线程重试一次。未授权本机 T3 MCP 时，`t3` 仅作为薄客户端，`steer_mode` 为 `none`（Hub 会以 `400 steer_not_supported` 拒绝运行中纠偏）；取消或超时只能结束本地 CLI 进程，后台 thread 可能仍在运行。执行 `ah workers auth t3` 即可默认纯本机免浏览器一键配对（仅走 `127.0.0.1` 回环，无需开启 Tailscale 或 T3 Connect；失败自动回退浏览器，支持 `--access <full-access|auto|approval-required>`、`--browser`、`--no-browser`），授权后守护进程改走 T3 MCP 原生通道，支持同 thread 纠偏、`instruct` 实时送达，以及取消/超时真正 `interrupt` 后台线程。
  - **防环说明**：节点在执行身份中自动注入 `promptHint` 防环边界（属于提示词级软约束），提醒内部线程勿反向通过 `ah` / MCP 回派中台。

### 默认模型与 `thinking_level` 支持矩阵

- **默认模型留空语义**：内置发现的 CLI 默认保持 `default_model: ""`（跟随工具自身配置与默认模型）；若本地配置文件探测到默认模型，则记录到 `detected_model` 供界面柔和展示（`自动 · <detected_model>`）与候选提示，不会强行附加 `-m/--model`。
- **模型列表探测（`modelsCommand`）与建议/权威目录（`metadata.catalog_mode`）**：`opencode`（`models`）、`agy`（`models`）、`grok`（`models`）、`cursor`（`models`）、`pi`（`--list-models`）、企业版 `cli`（`--help` 里的当前账号模型 ID）支持通过 `ah workers scan --probe-models` 或控制台「刷新模型」动态探测可用模型；`claude` 静态别名与 `codex` 本机 `models_cache.json`（按 `CODEX_HOME` 解析配置、缓存与文件监听，默认 `~/.codex`，仅随文件变更限量读取、过滤隐藏/无效/重复项并逐模型保留 `thinking_values` 原词如 `ultra`/`persistent`，绝不周期启动 CLI）上报为 `metadata.catalog_mode: "suggested"`，允许合法手填模型与本 CLI 明确支持的安全思考原词并保留机主手填默认值；可信完整目录（如 `t3` 就绪缓存与成功实时探测）为 `"authoritative"`；旧节点无 `catalog_mode` 沿用原有严格规则；显式空建议卡可清除过期严格目录，省略或半写/损坏等暂时失败保留上次快照。企业版 `cli` 的思考档位与 T3 一样写在每个模型上：快照里的 `supportedEfforts` 优先，没有声明的模型用清单上的同一套档位。
- **思考等级（`thinking_level`）支持矩阵**（统一使用 `off` / `low` / `medium` / `high` / `max` 原始档位名，留空跟随工具默认；不支持的 CLI 自动忽略不传参）：

| CLI Key | 命令行参数形式 | 支持档位 | 映射说明 |
| --- | --- | --- | --- |
| `claude` | `--effort <level>` | `low` / `medium` / `high` / `max` | `off` 自动映射为 `low` |
| `codex` | `-c model_reasoning_effort=<level>` | `low` / `medium` / `high` / `xhigh`（缓存逐模型原词如 `ultra` / `persistent` 原样透传） | 原词透传；未指定时不传参跟随终端默认 |
| `opencode` | `--variant <level>` | `low` / `medium` / `high` / `max` | `off` 自动映射为 `low` |
| `aider` | `--reasoning-effort <level>` | `low` / `medium` / `high` | `off`→`low`，`max`→`high` |
| `amp` | `--effort <level>` | `low` / `medium` / `high` / `max` | `off` 自动映射为 `low` |
| `droid` | `--reasoning-effort <level>` | `off` / `low` / `medium` / `high` | `max`→`high` |
| `agy` | `--effort <level>` | `low` / `medium` / `high` / `max` | `off` 自动映射为 `low` |
| `grok` | `--reasoning-effort <level>` | `low` / `medium` / `high` / `max` | `off` 自动映射为 `low` |
| `copilot` | `--effort <level>` | `low` / `medium` / `high` / `max` | `off` 自动映射为 `low` |
| `cli` | `--effort <level>` | 按模型，原词为 `minimal` / `low` / `medium` / `high` / `xhigh` / `max` | 企业版 CodeBuddy 原词透传；已声明档位的模型只用自己的档，未声明的用上面这一套；留空则不传 `--effort` |
| `pi` | `--thinking <level>` | `off` / `low` / `medium` / `high` / `max` | 原值透传 |
| `t3` | `--option effort=<level>` / `--option reasoningEffort=<level>` | `low` / `medium` / `high` / `max` | 仅首次 `thread start` 且显式传入 `<provider>/<model>` 时生效；Codex provider 用 `reasoningEffort`（`max`→`xhigh`），其余用 `effort`（`off`→`low`） |
| 其余 16 种 CLI | 无独立思考参数 | `[]`（不支持） | 透传时自动忽略并正常执行 |

## 17 套云端 / 桌面端接入模板（单轨制）

每套模板唯一绑定一种接入协议（`connect_mode: "mcp" | "http"`）：其中 9 套支持 MCP 原生挂载的平台仅走纯 MCP 单轨，并默认下发该助手专属 MCP 地址 `/api/v1/mcp/agents/:id`；其余 8 套采用 HTTP / CLI 提示词单轨（`generic-http` 置于末尾作 HTTP 兜底）。外部控制端仍使用通用 `/api/v1/mcp`。

| 模板 ID | 预设名称 | 角色 | 单轨协议 | 接入方式与默认节奏 | 典型定位 |
| --- | --- | --- | --- | --- | --- |
| `generic` | 通用（MCP 助手 · 推荐） | `worker` | `mcp`（OAuth 优先） | MCP 定时 5 分钟 | Claude Desktop、Cursor、Cherry Studio、OpenClaw 等通用 MCP 客户端 |
| `muse` | Muse（临时云 VM） | `leader` | `http` | `ah` CLI 长轮询 + 5 秒 hook 自愈（2 分钟） | 云端主调度，拆解目标并扇出编排，VM 自愈保活 |
| `autoclaw` | AutoClaw（澳龙桌面端） | `leader` | `mcp`（配置片段优先） | MCP + 内置 Cron 5 分钟 | 智谱桌面端常驻总管，7×24 巡检、调度协同与收件箱接单 |
| `gemini` | Gemini（桌面端） | `worker` | `mcp`（配置片段优先） | MCP Scheduled Action 60 分钟 | 多模态分析与超大上下文检索（含 `list_mcp` 防弹窗规约） |
| `amazon-quick` | Amazon Quick（云端 MCP） | `worker` | `mcp`（配置片段优先） | MCP Quick Flows 15 分钟 | Quick Flows 定时巡检与企业数据协作 |
| `grok-bot` | Grok Bot（Webhook 门铃 + MCP） | `worker` | `mcp`（OAuth 优先） | Webhook 门铃唤醒 + MCP + 30 分钟兜底 | 实时联网搜索与 X/Web 舆情分析 |
| `grok-build` | Grok Build 云端电脑（Webhook + MCP） | `worker` | `mcp`（OAuth 优先） | Webhook 门铃唤醒 + MCP + 60 分钟可选兜底 | 托管 macOS / Windows / Linux 隔离沙箱（编译测试、提 PR、Computer Use） |
| `instinct` | Instinct（MCP 助手） | `worker` | `mcp`（OAuth 优先） | MCP 定时 5 分钟 | Instinct AI 助手，通过 MCP + OAuth 接入中台协同 |
| `today` | Today AI（云端 MCP） | `worker` | `mcp`（OAuth 优先） | MCP 定时 15 分钟 | Today AI 云端 Agent，自定义 MCP + OAuth 接入巡检 |
| `chatgpt-dot` | ChatGPT Dots（云端 MCP · 实时事件） | `worker` | `mcp`（OAuth 优先） | MCP Events（`inbox.task_ready`，Leader 另订 `leader.updates_ready`）+ 60 分钟低频保活兜底 | OpenAI ChatGPT Dot 云端主动型 Agent，零手工 Webhook 实时接单与收子任务回执 |
| `workbuddy` | WorkBuddy（云端定时版） | `worker` | `http` | HTTP 定时 10 分钟（新沙箱请求头） | 办公日程、会议纪要与团队触达，每次运行都是新沙箱 |
| `doubao` | 豆包（curl + 飞书群门铃） | `worker` | `http` | 飞书多维表格 Webhook → HTTP 发群消息 → 豆包订阅唤醒 + curl 取单 | 中文长文写作、资料总结与创意策划 |
| `xiaodou` | 小豆（豆包工作沙箱） | `worker` | `http` | `ah` CLI + `ensure.sh` + 60 分钟定时 | 豆包工作 Linux 沙箱小时级定时接单 |
| `lingguang` | 灵光（蚂蚁 Agent） | `worker` | `http` | HTTP 定时 60 分钟 | 中文资料整理与结构化总结 |
| `qwen` | 千问 Go（小时级定时） | `worker` | `http` | HTTP 定时 60 分钟 | 结构化数据分析、文档翻译与代码辅助 |
| `pickle` | Pickle（云端 HTTP · 定时轮询） | `worker` | `http` | 每 5 分钟轻量前置检查，有待办才执行 | 公开资料核查、资料整理与文档总结 |
| `generic-http` | 通用 HTTP / Webhook（不支持 MCP 时用） | `worker` | `http` | HTTP poll / longpoll / webhook（5 分钟） | 不支持 MCP 的旧版客户端或自定义 Webhook 服务兜底 |

老版本 Hub 的配置目录里若已有 `agent_templates.json`，升级时会保留你自定义的模板，并自动刷新未锁定的内置元数据。

### 豆包云端接单

1. 新建飞书多维表格，添加自动化，触发条件选「接收 Webhook」，复制生成的接收网址。
2. 在同一自动化添加「发送 HTTP 请求」动作，向指定群的机器人地址 POST 固定提醒，启用自动化。无需新增表格记录。群里只发「中台有新任务，请查收」，不要转发原始请求、任务内容或凭据。
3. 中台添加「豆包」，填入第一步的接收网址，签名密钥可留空。将含专用令牌的 curl 接入说明私发给豆包，指定要订阅的飞书群，确认注册和群消息订阅均已成功。
4. 在助手详情点击「测试通知连接」，确认群内收到提醒，再派一条测试任务，确认豆包通过 curl 认领并在中台提交回执。无任务时保持静默。此流程仅由群消息唤醒，订阅中断时需恢复订阅并重新查单。

旧版豆包可在助手详情补填接收网址。若原先仅用 OAuth，点击「重设密码」生成 curl 接入说明，此操作会断开已有 OAuth 连接。若此前在豆包云端设置过定时查单，请停用旧定时任务。
