# a2a-hub v2.0 配置与接入说明

**多台电脑升级时，请先升级并重启中台，再逐台升级接入的电脑。** 新版电脑需要中台返回服务器时间才能确认任务仍有效。若中台版本过旧，电脑会停止启动新任务。使用旧设备令牌接入的电脑需重新短码配对，并在本机确认可用工具和目录。

## 配置目录结构（默认 `~/.a2a-hub`，可用 `AH_HOME` 或 `--config` 覆盖）

- `config.json`：运行身份（`mode: "hub" | "device" | "agent"`）、设备 ID、监听地址或上行 `hubUrl`、`maxConcurrent`（默认 4，本地执行池并发安全阀，可通过本机 `config.json` 或 `ah up` / `ah join --max-concurrent` 调整）。
- `workers.json`：本机自动发现与自定义的可执行 CLI 列表（权限边界、工作目录 `cwd`、模型选项与 `--resume` 模板完全由本文件决定，任务参数不可覆盖）。
  - **默认模型留空语义**：`default_model` 留空（`""`）表示**跟随工具自身默认模型**；若扫描或探测到工具配置中的默认模型，会写入 `detected_model` 并仅作展示/候选提示，不强行覆盖命令行参数。
  - **思考等级与模型探测**：支持 `default_thinking`（留空跟随默认，或 `off` / `low` / `medium` / `high` / `max`）与 `thinking_levels`（各 CLI 支持的独立思考档位，不支持的工具会自动忽略思考参数）。REST 与 CLI 入口额外宽容接收 `minimal`（归一为 `low`）与 `xhigh`（归一为 `max`）；MCP 工具严格采用标准 5 档枚举。
  - **CLI 常用参数**：`ah workers scan --probe-models` 扫描并按需探测各 CLI 可用模型列表；默认模型与默认思考等级统一在 Web 控制台节点详情抽屉中配置（不再通过 `ah workers add --model --thinking` 写入本地 `workers.json`）；`ah task create` / `ah task relay` 支持 `--model <m>`、`--thinking <level>` 与 `--workspace <name>` 覆盖单次任务参数。
  - **任务级工作区（`workspace_root` + `workspace`）**：本地 `workers.json` 支持可选字段 `workspace_root`（未配置时默认取系统「文稿」目录：macOS `~/Documents`、Windows 经注册表 `Personal` / PowerShell `MyDocuments` 解析兼容 OneDrive 重定向、Linux 读取 `user-dirs.dirs` / `xdg-user-dir DOCUMENTS` 并回退 `~/Documents`；显式设为 `""` 或目录不存在则关闭该能力）。DeviceDaemon 同步时会把根目录下一级非隐藏子目录名列表上报为 `workspaces`，派单时传 `workspace: "<子目录名>"` 即可在目标目录中执行（T3 Worker 若目录尚未登记会自动执行 `t3 project add`；切换工作区自动隔离 CLI 会话；执行端继续经 `realpath` 防符号链接逃逸，且 `EXEC_CONTROL_KEYS` 仍严格禁止 `cwd`/`workdir`）。
  - **选择授权目录**：电脑只有一个授权目录时自动使用。多个目录时，在派单或接力时选择目录。使用 `ah task create` 或 `ah task relay` 时，传 `--workspace <目录名>`，如另指定汇总助手，用 `--summarize-by <助手 ID> --summarize-workspace <汇总目录名>`。同一步里的电脑共用一个目录名，若需要不同目录，请分步派单。
  - **在控制台设置根目录（机主专属）**：节点详情抽屉的「工作区根目录」下拉可选「系统默认 / 自定义目录… / 关闭工作区」；自定义时直接输入绝对路径或 `~/` 开头的路径（也可从下拉建议里选，例如 `/Users/you/Downloads/agent-icons`）。保存后 Hub 把 `{mode, path}` 转交设备，由设备守护在本机校验（绝对路径或 `~/`、禁止 `..` 与环境变量、末端不得为符号链接，并拒绝文件系统根与用户主目录本身）后写入该 Worker 的 `workspace_root`（默认＝删除该字段，关闭＝写 `""`），结果与新的可选文件夹随下一次同步显示。变更会写入 Hub 与设备日志，并推送机主通知。**受本机授权（`device-grants.json`）控制的设备（含短码配对电脑及已初始化授权文件的内嵌 Hub 设备）锁定关闭远程设备设置（`grant_locked`）**，即使写入 `AH_REMOTE_DEVICE_SETTINGS=1` 也不生效，工具与目录统一在该电脑 `ah ui`（Hub 本机亦为 `/#local-node`）管理；仅未启用本机授权的传统设备沿用 `AH_REMOTE_DEVICE_SETTINGS`（向下兼容旧键 `AH_REMOTE_WORKSPACE_EDIT`，默认远端关闭、内嵌开启，热加载无需重启）。T3 Worker 若存在 `trusted-folders.json`，该清单优先于 `workspace_root`，控制台会显示提示并禁用设置，需先在该电脑处理清单文件。
  - **T3 原生 MCP 控制（`ah workers auth t3`）**：T3 Worker 默认走 CLI 薄客户端，`steer_mode=none`。在该电脑执行 `ah workers auth t3` 默认采用**纯本机免浏览器一键配对**（通过 `t3 auth pairing create` 签发一次性配对码并经本机 `127.0.0.1` 回环调用 `/oauth/mcp/decision` 完成 OAuth 2.1 + PKCE，无需开启 Tailscale 或 T3 Connect；自动配对失败时平滑回退到浏览器 OAuth 回调），凭据以 `0600` 写入配置目录的 `t3-mcp-auth.json`（绝不上报 Hub、不写入 `workers.json`）。支持 `--access <full-access|auto|approval-required>`（默认 `full-access`）、`--browser`（强制浏览器授权）、`--no-browser`（纯无头，失败直接退出不回退）、`--status`（查看授权与到期时间，不打印 token）与 `--revoke`（撤销）。授权按 `workers.json` 里 T3 Worker 的命令定位实例（含自定义 `--base-dir`），多个 T3 Worker 时用 `--worker <key>` 指定；每个实例各存一份凭据、互不覆盖。T3 服务地址只接受本机回环地址。守护进程监听该文件与 T3 `userdata/server-runtime.json`，授权或撤销后约 5 秒内热同步 `steer_mode`。
  - **T3 Worker 可信文件夹白名单（`~/.t3/trusted-folders.json`）**：对于 T3 Worker（`platform === "t3"` 或 `key === "t3"`），若本机存在 `~/.t3/trusted-folders.json`（设置了环境变量 `T3CODE_HOME` 时为 `$T3CODE_HOME/trusted-folders.json`），a2a-hub 将**优先以该清单为准并忽略 `workspace_root`（含 `""`）**；仅当文件不存在时才回退上述 `workspace_root` 模式。非 T3 CLI Worker 始终只读 `workspace_root`，不受影响。
    - 格式要求（需保存为**无 BOM UTF-8**）：`{"version":1,"folders":[{"name":"my-repo","path":"~/code/my-repo"}]}`（允许跨父目录、自定义别名及忽略 UI 扩展字段；`folders: []` 表示显式关闭工作区暴露）。
    - 校验与安全边界：`name` 必填且复用工作区名称合法性校验，大小写不敏感重名时同名项全部跳过；`path` 只允许当前平台绝对路径或 `~/` 展开（禁止相对路径、`..` 与环境变量）；目标目录末端不得为符号链接，且每次执行无缓存重做 `lstat`+`realpath` 校验；文件损坏、不可读（如 `EACCES`/坏软链）、`version` 非法或非空清单全部条目被过滤为空时，均 **fail-closed 暴露空清单 `[]`（绝不回退 `workspace_root`）**，并在 `daemon` 日志与 `ah doctor` 输出 `[WARN]` 强告警。
- `app.env`（`0600`，原子写保留原注释、空行与未修改键顺序）：机主 Token `AH_API_TOKEN`、公网基址 `AH_PUBLIC_URL`、默认系统与通知语言 `AH_LOCALE`（留空跟随浏览器自动识别，可设为 `zh-CN` 或 `en`，**热加载无需重启**，同时驱动外部推送通知与默认控制台/落地页/CLI 语言；Web 控制台顶栏、OAuth 授权页与一次性审批页亦可随时一键切换中英文）、默认定时时区 `AH_TIMEZONE`（默认固定为 `Asia/Shanghai`，不受宿主机或容器 `UTC` 时区影响）、远程设备设置开关 `AH_REMOTE_DEVICE_SETTINGS`（向下兼容旧键 `AH_REMOTE_WORKSPACE_EDIT`，新键优先；**热加载无需重启**）、Mac 本机信息提醒开关 `AH_IMESSAGE_WAKE=1`（默认关闭，**热加载无需重启**，仅在授权通过 Messages.app 发送云端助手任务提醒的 macOS 设备上显式开启）、Mac 本机信息提醒接收人白名单 `AH_IMESSAGE_WAKE_TARGETS`（开启开关后必填，**热加载无需重启**，多个 E.164 手机号或 Apple ID 邮箱用逗号/分号/空白分隔；白名单为空时本机不会代发，邮箱匹配大小写不敏感），以及外部告警推送环境变量：
  - `AH_FEISHU_WEBHOOK`
  - `AH_BARK_URL`
  - `AH_TELEGRAM_BOT_TOKEN` + `AH_TELEGRAM_CHAT_ID`
  - `AH_NOTIFY_WEBHOOK`
  - `AH_NOTIFY_ON=action|all`
  - **热加载与进程环境变量优先级**：修改 `app.env` 中的 `AH_IMESSAGE_WAKE`、`AH_IMESSAGE_WAKE_TARGETS`、`AH_REMOTE_DEVICE_SETTINGS`（含旧键 `AH_REMOTE_WORKSPACE_EDIT`）、`AH_NATIVE_CODEX` 与 `AH_NATIVE_CLAUDE` 后，运行中的 `DeviceDaemon`（含内嵌 Hub 本机设备）将在数秒内自动热加载并同步能力，**无需重启守护进程**（其中 `AH_NATIVE_CODEX` / `AH_NATIVE_CLAUDE` 仅本机可改，远端设置硬拦截且仅影响下一次任务启动）；`AH_API_TOKEN`、`AH_PUBLIC_URL`、`AH_TIMEZONE`、`AH_NO_DEVICE` 仍需重启生效。若启动进程时显式注入了同名外部环境变量，进程级环境变量始终优先于 `app.env`（`ah doctor` 会仅列出被覆写的键名提示，不泄露任何密钥）。
- **控制台「设备设置」与脱敏健康自检（机主专属）**。短码配对的电脑和启用本机授权的中台电脑都锁定远程设置。请在目标电脑打开 `ah ui` 管理工具与目录。中台所在的 Mac 还可以在本机管理页配置和测试 iMessage，远端配对电脑不提供此通道。仅未启用本机授权且允许远程设置的设备支持从控制台修改 iMessage 开关、收件人和已有 Worker 的启停状态。机主可以在「助手与电脑 → 设备设置」查看或请求双重脱敏后的 `doctor` 健康自检报告（设备端与中台均自动清除 `ah_*`/`Bearer`/`sk-*` 等凭据模式，单条限长 240 字符、最多 50 条）。对已启用且确认为标准内置模板的 `claude` / `codex`，`doctor` 还会以独立 3 秒超时、有界并发直接执行 `claude auth status` / `codex login status`（按相同二进制与登录环境去重），远程仅上报固定状态码（`logged_in` / `login_required` / `unknown`）与中英双语修复文案，不传出原始输出、邮箱、组织、路径或异常文本，且登录不代表当前有可用额度。`imessage_config.targets` 与 `doctor` 检查明细仅限机主独占的控制台状态与 `/api/v1/devices/:id/doctor` 可见，绝不泄露给 Agent 或 MCP 工具；每次远程修改均写日志并异步推送机主审计通知。
- **执行过程留痕**（`save_transcript_excerpts`）。启用本机授权后，所有工具都关闭过程摘录，包括 T3。本机管理页和远程控制台均无法打开此功能。未启用本机授权时，T3 默认开启，内置 Claude Code 和 Codex 默认关闭，非法值按关闭处理。阶段文字、待办标题和子任务标题可能包含业务信息。关闭后停止采集和上传并清空待发队列，已保存的历史记录仍会保留。
- **本机原生控制热开关**（`AH_NATIVE_CODEX` / `AH_NATIVE_CLAUDE`）。启用本机授权后，这两个原生控制通道均关闭。其余设备默认开启，可在本机 `app.env` 分别设置。变更仅影响下一次任务启动，正在运行的任务沿用原通道。
  - **升级后仍显示 `restart`**：列表里的值可能由续聊能力推导。新版标准模板未设置 `steer_mode` 时，满足下列条件就会自动启用原生纠偏。要查看当前原因，在「助手与电脑 → 设备设置 → 健康自检」点击「立即重新自检」。
    - `explicit_steer_override` 表示本机已指定纠偏方式。升级会保留 `workers.json` 里的 `restart` 或 `none`。移除该字段可恢复自动选择。写入 `native` 也要通过模板和版本检查。
    - `legacy_template` 表示仍在使用旧模板。旧版 Claude 的 JSON 输出也可能触发 `output_mode_conflict`。请先用 `ah workers upgrade --dry-run` 预览，再用 `ah workers upgrade <key>` 逐个升级。
  - **更换 CLI 安装位置**：标准内置 Claude / Codex 命令的绝对路径失效时，设备会在启动前按标准位置（包括 `PATH` 和 `~/.local/bin`）重新查找。自检会提示查找结果。设备不会改写 `workers.json`，自定义命令仍按原配置执行。
  - **Codex 原生通道（`AH_NATIVE_CODEX`）**：当 Hub 声明 `hub_capabilities.replay_guard === true`、`AH_NATIVE_CODEX` 开启、标准内置非旧版 Codex 模板（无显式 `warm_protocol` / `transport_mode` 且 `resolveCodexAppServerPolicy` 校验通过）且 Codex 版本 `>= 0.180.0` 时，设备自动上报 `steer_mode: "native"` 并优先走 `codex app-server` 原生通道；发送 `turn/start` 前准备期失败（且未调 `confirmReplayGuard`）安全降级回冷执行，一旦尝试发送 `turn/start` 则严禁自动回退重跑。设为 `AH_NATIVE_CODEX=0` 可立即将新任务切回冷执行。
  - **Claude 单任务双向流（`AH_NATIVE_CLAUDE`）**：当 Hub 声明 `hub_capabilities.replay_guard === true`、`AH_NATIVE_CLAUDE` 开启、标准内置非旧版 Claude 模板（无显式 `warm_protocol` / `transport_mode`、无 `output_mode` 冲突且 `resolveClaudeStreamEligibility` 校验通过）且 Claude Code 版本 `>= 2.1.358` 时，设备自动上报 `steer_mode: "native"` 并优先走 `claude_stream` 单任务双向流（`-p --input-format stream-json --output-format stream-json --verbose`）。启动进程/写首帧前先完成 `confirmReplayGuard()`；进程启动或首帧写出后严禁自动回退冷执行。纠偏语义为「**已中断上一轮，正在按补充要求继续**」（`status: "started"`、`via: "interrupt_continue"`，不展示为原地无损修改），并把中断窗口内连续补充合并为一次新输入且保留不变的任务总超时预算。设为 `AH_NATIVE_CLAUDE=0` 可立即将新任务切回单向 `stream-json` 冷执行；由 `0` 热开为 `1` 时守护进程自动补探 Claude 版本并升格能力。
- 交互式 `ah setup` 在 macOS 上会询问是否允许这台 Mac 代发 iMessage 提醒；同意后需填写允许接收的联系人。`ah doctor` 只读检查开关是否打开、白名单是否为空。云端助手要用 Mac 信息提醒时，在控制台为该 Agent 显式配置 iMessage 门铃；仅填写 `webhook_url` 的节点仍走原来的 Webhook 回调，离线时不会因此变成可派单。
- 审批渠道（`app.env` 或控制台「设置 → 快捷确认方式」，改后无需重启）：
  - `AH_APPROVAL_LINKS=1`：通知里附带一次性审批链接
  - `AH_APPROVAL_LINK_TTL_MIN`：链接有效期，默认 30，上限 1440
  - `AH_APPROVAL_TIMEOUT_MIN`：审批超时自动拒绝，默认 1440，`0` 关闭
  - `AH_FEISHU_APP_ID` / `AH_FEISHU_APP_SECRET` / `AH_FEISHU_APPROVERS` / `AH_FEISHU_CHAT_ID` / `AH_FEISHU_DOMAIN`：飞书应用审批，见下文
- `hub.db`（`0600`）：SQLite WAL 主库（仅 Hub 模式）。

- `server.secret`（`0600`）：Hub 统一 HMAC 密钥（用于会话 Cookie、OAuth 授权页一次性 CSRF 令牌与一次性审批短链；仅 Hub 模式）。
- `agent_templates.json`（`0600`）：可选的独立 Agent 平台覆盖文件（内置 16 套单轨模板不再主动落盘复制；若存在自定义文件，升级时保留自定义模板并自动刷新内置单轨元数据 `connect_mode` / `mcp_auth_style` / `mcp_config_tab` 等）。
- `files/blobs/`：通过 `/api/v1/files` 中转的附件与产物，默认 7 天自动清理（`AH_FILE_TTL_MS`、`AH_FILE_MAX_BYTES` 可调）。

## 一行无前置安装与增量扫描

- **macOS / Linux 一行启动或挂载**：
  - `curl -fsSL https://raw.githubusercontent.com/backtomyfuture/a2a-hub/main/install.sh | sh -s -- --hub`
  - `curl -fsSL https://raw.githubusercontent.com/backtomyfuture/a2a-hub/main/install.sh | sh -s -- --join "https://<token>@<hub-host>" --device <id>`
- **Windows 一行启动或挂载（`ah.cmd` PATH 行为）**：
  - `$env:AH_HUB="1"; irm https://raw.githubusercontent.com/backtomyfuture/a2a-hub/main/install.ps1 | iex`
  - `install.ps1` 生成的 `%USERPROFILE%\.a2a-hub\bin\ah.cmd` 会优先检测并使用系统 `PATH` 中版本 `>= 24` 的 `node`（便于未来升级系统 Node 26+ 时自动切换），仅当未命中或版本低于 24 时回退到脚本安装的 `%USERPROFILE%\.local\node-v24\node.exe`。
- **增量发现本机 28 种 CLI**：新装 CLI 工具后执行 `ah workers scan` 或在控制台点击设备行的「扫描本机工具」。
- **按助手安全升级内置模板（Claude / Codex）**：旧版 `claude` / `codex` 条目升级到 `stdin` 单次传入、`stream-json --verbose` 与显式 `{schema_args}` 新模板时，请在本机执行 `ah workers upgrade --dry-run` 预览，再对单个助手执行 `ah workers upgrade <key>`（或通过本机 `ah ui` / `/#local-node` 的「③ 本机 Workers → 预览升级」确认）；升级按旧模板指纹核对并在写前重读 `workers.json`，遇到任何手工修改或 `output_mode` 冲突自动跳过，保留开关、工作区、审批、模型、环境、热池与原二进制路径（变更记录保存在 `0600` 的 `template-migrations.json`）。未设置 `output_mode` 的历史 Claude `--output-format json` 模板仍按 `json` 解析。严格 Claude/Codex JSONL 流的完整单行解析硬上限与热池统一为 `4 * 1024 * 1024`（4 MiB）字符，原始 `stdout` 总捕获（64 KiB 头 + 1 MiB 尾）及其他 CLI 默认 256 KiB 单行上限保持不变；单行超过 4 MiB 硬上限时按不可信流 fail closed（不交付、不自动重试、不重建过期会话、不回退冷执行、不泄露原文）。如需回退，可在本机设置 `AH_LEGACY_CLI_TEMPLATES=1`（停用新模板生成）或 `AH_DISABLE_NATIVE_SCHEMA=1`（或 `codex` / `claude`，停用对应 CLI 原生 Schema 注入并保留 Hub 终审与新旧输出解析）。

## 容器与 PaaS 云端部署（Docker / Railway）

官方维护的路径是根目录 [`Dockerfile`](../Dockerfile) 与 [`.railway/railway.ts`](../.railway/railway.ts)。Fly.io / Render / Zeabur 的参考配置已移到 [`docs/community-deploy/`](community-deploy/README.md)，不随 CI 持续验证。

镜像内置 Node 24 与零依赖源码，启动命令为：
```sh
node bin/ah.mjs up --config /data --skip-skill
```
推荐环境变量：
- `PORT` / `AH_LISTEN=0.0.0.0:8787`
- `AH_API_TOKEN=<强随机口令>`
- `AH_PUBLIC_URL=https://你的公网域名`（若平台提供了 `RAILWAY_PUBLIC_DOMAIN` 等变量也会自动推断）
- `AH_LOCALE=en`（可选：设为 `en` 或 `zh-CN` 指定中台默认界面、通知与 CLI 语言；留空时 Web 控制台与 OAuth/审批页自动跟随浏览器语言）
- `AH_TIMEZONE=Asia/Shanghai`：中台定时任务默认时区（默认已固定 `Asia/Shanghai` 防容器 `UTC` 偏移，可按需设为任意 IANA 时区）
- `AH_NO_DEVICE=1`：镜像默认值，只运行中台，不在容器里挂载空的本机执行池。

### Railway

Railway 读取 [`.railway/railway.ts`](../.railway/railway.ts)（Infrastructure as Code），不再读取 `railway.json`。

- 默认数据卷名是中性的 `a2a-hub-data`。区域和容量请按自己的项目修改。
- 若现网实例仍在使用旧卷名 `lobe-a2a-hub-volume`，请在 `railway config apply` 前先于 Railway 控制台把卷改名为 `a2a-hub-data`，或把数据迁到新卷，避免切出空卷。
- 必须保留 `/data` 的卷挂载声明（`volumeMounts: { "/data": data }`），否则 `railway config apply` 会把数据卷从服务上摘掉。
- 在服务变量里显式设置 `PORT=8787`，否则健康检查可能连不上服务。
- 变量不由该文件管理（`variables: { managed: false }`），`AH_API_TOKEN` 等仍在 Railway 控制台或 `railway variables` 里设置。
- 改动前先用 `railway config plan` 预览，确认没有删除数据卷之类的破坏性变更，再 `railway config apply`。预览和应用需要 Railway 的 TypeScript SDK，可用 `npm install --no-save --no-package-lock railway` 临时安装，不改动 `package.json`。

## 浏览器登录与会话安全

控制台登录支持通过前端登录框提交机主口令（`POST /api/v1/auth/login`）或使用 Hub 启动日志打印的本机回环一次性登录链接（`?login=ah_login_...`），核验通过后服务端下发 `HttpOnly; SameSite=Lax` 的 HMAC 签名会话 Cookie（`ah_session`），并通过 `302 Location: /` 剥离地址栏一次性码（仅白名单 `next=local-node` 可跳转至 `/#local-node`，防 Open Redirect）。API 仅接受 `Authorization: Bearer` 请求头或会话 Cookie，不接受 `?token=` 查询参数。

### 精简版 `ah ui` 本机节点管理面（回环独占 & Hub 同机合流）

- 在 **Hub 宿主机**运行 `ah ui` 时，若本机回环 Hub 正在运行且机主 Token 可读，会调用仅回环机主可访问的 `POST /api/v1/auth/loopback-login-code` 换取一次性登录码并直达 Hub 控制台 `/#local-node`，**不另起第二个本地端口**。
- 在 **纯远端 `device` 节点**或本机 Hub 离线时，`ah ui` 启动仅绑定 `127.0.0.1` 的精简回环控制服务（显式拒绝 `--host` 参数），打印 5 分钟一次性登录链接（`HttpOnly; SameSite=Strict` 内存会话 Cookie）；SSH/无头环境自动输出 `ssh -L` 端口转发提示。
- 面板严格克制在本机独占 4 项：①连接与重连（`hubUrl`/`token`/`deviceId`/`maxConcurrent`、`daemon.lock`、服务摘要与连通测试）；②离线 `doctor` 与脱敏 `daemon.log` 查看；③本机 `workers.json` 表单（含 `agent`/`script` 试跑校验与关联脚本保留提示）；④T3 本机原生 MCP 单飞锁配对（默认无头模式，失败给出脱敏原因与浏览器回退）与 macOS iMessage `-1743` 权限引导。
- 所有本机高权接口（`/api/v1/local-node/*` 与 `/local-api/v1/*`）强制四重回环防跨站守卫：真实 TCP 回环 + 非空精确回环 `Host`/端口（防 DNS Rebinding）+ 拒绝代理转发头 + 写接口同源 `Origin`/`Sec-Fetch-Site` 与 `X-AH-Local-CSRF` 常量时间比对。

## 审批渠道

所有渠道最终都调用同一个 `decideApproval`，强制锁定 `from_node = "owner"` 写入 `auth_decision`。执行端（DeviceDaemon、AgentDaemon）依据 Hub 鉴权传输层返回的消息流核对最新 `request_id` 的机主批准记录，不关心审批是从哪个渠道发起的。

| 渠道 | 身份证明 | 适用场景 |
|---|---|---|
| 控制台 / `ah present approve` | 机主 Token 或会话 Cookie | 默认 |
| 一次性审批链接 | 持有链接（`server.secret` 派生的 HMAC 令牌、限时、只能用一次） | Bark、Telegram 私聊、邮件等只有机主能看到的通知 |
| 飞书应用卡片 | 飞书长连接回调里的操作人在白名单内 | 团队或手机上处理 |

### 一次性审批链接

1. 设置 `AH_PUBLIC_URL`，确保手机能打开这个地址。
2. 开启 `AH_APPROVAL_LINKS=1`。之后 `auth-required` 通知会多出一行「一键审批」链接。
3. 打开链接只会看到确认页；点「批准并放行」或「拒绝」才生效。链接过期、已用过，或任务出现了更新的审批请求时，页面会提示失效。

飞书群机器人 Webhook 是群内所有人可见的，开启链接后群成员都能审批。只给机主自己时再开启。

### 飞书应用审批（长连接）

1. 在飞书开放平台的企业自建应用里开通机器人能力，并申请「以应用身份发消息」权限（`im:message:send_as_bot`）。
2. 「事件与回调 → 回调配置」选择「使用长连接接收回调」，添加回调 `card.action.trigger`（卡片回传交互）。Hub 需要先以正确的 App ID / Secret 运行起来，保存长连接配置时才能检测到在线客户端。
3. 在 `app.env` 或控制台填写 `AH_FEISHU_APP_ID`、`AH_FEISHU_APP_SECRET`、`AH_FEISHU_APPROVERS`（审批人 `open_id`，逗号分隔；也接受 `user_id` / `union_id`）。审批人需要在应用的可用范围内，才能收到私聊卡片。可选 `AH_FEISHU_CHAT_ID`，把卡片同时发到某个群（机器人需在群里），群里只有白名单用户的点击有效。
4. 国际版 Lark 设置 `AH_FEISHU_DOMAIN=https://open.larksuite.com`。

控制台「设置 → 快捷确认方式」会显示长连接状态（已连接、重连中、异常）和最近一次错误。
