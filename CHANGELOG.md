# Changelog

本项目的主要变更记录如下。版本号见 `package.json` / `ah --version`（`DAEMON_VERSION`）；中台规范见 [docs/standard.md](docs/standard.md)。

2026-11-22 v2.0 重写之前的 v1 历史（含 Herdr、LoopForge 及当时的总线模型）已移至 [HISTORY.md](HISTORY.md)，不代表当前实现。

## [Unreleased]

- **控制台可读性对齐与完整历史摘要分页（#228 PR 1 / P0）**：
  - **独立历史摘要与关注候选查询**：`GET /api/v1/threads` 新增 `?summary=1` 分页摘要（默认 30 条，不含 `tasks[]`）与 `?summary=1&view=attention` 全局关注候选视图（限机主及全局 `leader`/`controller`，单次最多 1,000 条并支持续查，禁止非摘要或按 `agent` 截断）；默认请求与 MCP `scope=mine` 保持旧契约兼容。优化长链线程分页查询性能，按可信来源与同任务/调度定义区分「定时」与「事件」（事件子任务与重试不误标定时，混合线程保留双标），仅对受限 Worker 的新摘要隐藏他人流程/负责人信息且按可见集计算失败数。零新依赖、零表结构迁移。
  - **任务记录页与实时一致性**：取消例行定时完成记录折叠栏与旧页码；「全部」改为最近 30~300 整体重取 + 超 300 游标追加，「进行中 / 待处理 / 异常」与默认「全部」角标统一由关注候选池驱动（未加载完或未读完显示 `…` / `N+`）。详情翻页改为按已浏览深度统一重取并原子更新（消除前后顺序漏项、状态回退及并发饥饿，新任务到来时按正增量顺延深度保住最早已读节点，翻页失败保留可读内容并提示），返回任务记录页自动核对当前详情（含在途请求补核对）且在状态接口偶发失败时仍不丢线程更新；修复过期刷新 502 重试风暴（关注首载失败后可随事件或重进页恢复）、切换筛选/离开返回漏提示、首载在途事件丢失、关注续读后全部页角标冻结、跨会话旧响应覆盖、键盘焦点丢失与跨页/跨线程草稿误覆盖，并补齐重试时同步恢复角标。
  - **首页、自动化与四屏适配**：首页与其余三页对齐 1240px 外层容器并保留待办正文可读宽度；首页进展仅显示含中文摘要或有效百分比（含 0%）；两处发起人显示统一为中文可读名；自动化页收口为「全部 / 需关注 / 已暂停或静音」三项并同步旧筛选归一化，所有分组与设备子分组头部准确区分「执行失败 / 超时未报 / 待介入 / 通知未送达」，自管提醒按钮文案统一为「关闭 / 恢复逾期提醒」；支持无星期限制的明确月份日时表达（如季度表达），复杂表达式保留原文与时区；修复 375px 下超长名称/模型/标题、运行状态标题溢出及窄屏设备卡头空白拉高，单步直派省略重复节点标题。

- **工作动态三层脱敏兜底与正则补洞（#192）**：
  - `src/core/receipt.mjs` 补齐 `redactSensitiveText` 规则（PEM/PGP 私钥块、全部厂商/中台前缀改负向环视覆盖下划线紧邻形态并补 `ah_oc_`/`ah_login_`/`ASIA`/Stripe/Google/GitLab、URL Basic Auth 支持空用户名与密码含 `@` 且保护 `x-access-token:[REDACTED]@host` 不吞主机、`access[_-]?key(?:[_-]?id)?` 与全角冒号 `：`、裸值排除 `&`/`#` 保留查询串其他参数、以及支持中英文引号与限定 ASCII 凭据值的中文敏感键名规则），并导出严格小写匹配的 `isExactHubFileUri` 与递归浅拷贝 `redactActivityEvidence`。
  - 落地三层脱敏兜底：`TaskService.reportActivity` / `_normalizeActivityEvidence` 在原文长度校验后、幂等比对与落库前先脱敏再截断（`evidence.type` 收口为白名单枚举、`evidence` 脱敏后二次校验 URL 合法性、不因 `[REDACTED]` 膨胀误拒 400，且在服务层兼容升级前存量明文行的同 `dedupe_key` 重试幂等不误报 409）；`CoordinatorService._buildFindingsSection` 与 `presentTaskActivity` 分别在唤醒拼装（含增量并入与超 6000 字 `.md` 附件）及读回侧幂等兜底覆盖存量脏库；`DeviceDaemon._handleReportHttp` 在转发 Hub 前对字符串 `body` 与数组 `evidence` 做本机前置脱敏（非对抗恶意编码的安全边界，不影响终态回执、`receipt.data` 与 Script 输出）。

- **主力体验与生态扩展（#185 M3）**：
  - **T3 Code 纯旁路微脉搏**：`src/core/receipt.mjs` 导出 `sanitizePulseSummary` 并共享与 `bin/ah.mjs` 一致的敏感凭据脱敏规则（覆盖 `Bearer`/`Authorization`、`sk-`/`ghp_`/`ah_ag_`/`ah_dev_`/`ah_owner_` 与闭合/未闭合引号 KV），扩展 `parseT3ThreadShowOutput` 解析 `itemCount`、`runCount` 与 `snippet`（绝不用 `--messages 1` 切片长度冒充全量计数）；`DeviceDaemon` 新增完全独立于心跳续租的只读旁路采样控制器（`t3 thread show --json --messages 1`，默认 `15_000ms` 串行非重入，对续接任务与运行期 stdout 捕获线程号自动激活，慢查询/异常静默降级保旧快照并标 `stale: true`，任务退出立即清理计时器与在途子进程），经心跳写入 `tasks.progress_json.t3_pulse` 且零写 `task_activities`；Web 控制台线程视图导出 `renderTaskT3Pulse` 严格覆盖非 T3 隐藏、远程直达链接（防危险协议）、跨设备 loopback 降级本机指引、未获线程号中性等待与故障保旧快照 5 种状态，并对 `pending_request_count > 0` 采用中性「T3 有待处理请求」文案。
  - **云端 14 套模板补齐两档汇报指引与防滥报判据**：在 `src/templates/shared.mjs` 提炼 MCP（`a2a_report`）、`ah CLI`（`ah report`）与 HTTP REST（`/activities`）统一两档汇报与 `finding` 严格判据、`pending_instructions` 确认及「不改状态/不续租/不代批」边界，并同步接入 `autoclaw`、`gemini`、`amazon-quick`、`grok-bot`、`muse`、`xiaodou` 及全部定时/长轮询/Webhook HTTP 模板（严守 MCP 零 `curl`、零明文 Token 与现有契约）。
  - **两项后续架构评估记录**：新增 [`docs/issue-185-m3-evaluation.md`](docs/issue-185-m3-evaluation.md)，对照 [`docs/boundaries.md`](docs/boundaries.md) 准入六问完成 `WarmWorkerPool`（`ndjson-stdio` vs `claude-stream-json`）逐任务动态绑定 `AH_REPORT_TOKEN` 与 T3 新线程运行期获取 `threadId` 三路径的实证评估与推荐结论，并同步 [`docs/standard.md`](docs/standard.md)。

- **统一事件驱动中途调度与双向指示（#185 M2）**：
  - 强化协作链五条事务不变量（`I1` 单活跃未终结 Leader Turn 严格校验、`I2` 子任务派单 `claim_token` + `triggered_by_activity_id` 防陈旧/僵尸认领与因果追溯、`I3` 认领冻结 `claimed_activity_ids` 且仅在决策提交 `completed` 时标记 `consumed_by_turn_id`、`I4` 预算/白名单/审批单调/总时限/上下文全链继承、`I5` 终态与停链防迟到事件复活）。
  - 实现基于数据库持久化的 `finding` 固定合并窗口（默认 `4000ms` 随首条未消费 `finding.created_at` 计算，不重置到期时间）与重启恢复 `reconcilePendingFindings`，`submitted` 未认领 Turn 全员终结时原地合流升级为 `final` Turn 并退还 `proactive_wake_used` 且保留 `rendered_subtask_ids`。
  - 实现业务轮次 `business_round` 与提前唤醒预算 `proactive_wake_used`（默认上限 `max_proactive_wakes = 4`）双账本隔离、5 步无死锁推进决策、提前唤醒支持「克制不干预」直接 `complete` 或 `flow_action: "continue"` 保持在途子任务继续运行。
  - 新增双向指示通道（`TaskService.sendTaskInstruction`、`POST /api/v1/tasks/:id/instructions`、MCP `a2a_reply_task(action="instruct")`）：`native` 节点互斥复用实时 `steer`，`restart`/`none` 节点走轻量非破坏性的 `progress_json.pending_instructions` 随 `reportActivity` / `a2a_report` / `ah report` 响应体顺带送达，需显式按 `ack_instruction_ids` / `--ack <id>` 确认；同步统一端侧脱敏函数 `redactSensitiveText` 覆盖 PEM 私钥、环境变量与 URL Basic Auth 凭据。
- **任务执行期工作动态底座（#185 M1）**：新增独立 `task_activities` 表（SQLite Schema v8，随终态任务/线程删除级联清理）与 `POST/GET /api/v1/tasks/:id/activities` 接口，支持执行中任务（`state = 'working'`）上报轻量进度（`progress`）与关键发现（`finding`），严格校验 `to_agent_id` + `claim_token`、2000 字正文上限、附件证据权限边界与 `dedupe_key` 幂等（同键异体返回 `409`），全程零编排状态机改动（不改任务状态、不刷新租约、不推进 Leader `updates` 水位或 `changed_seq`）。同步新增原生 MCP 工具 `a2a_report`（工具注册表扩充至 20 个，含 `outputSchema` 与快照测试）、`DeviceDaemon` 单实例本机 `127.0.0.1:0` 降权上报代理（仅向冷执行 CLI 注入短效 `AH_REPORT_URL`/`AH_REPORT_TOKEN`，绝不暴露 `claim_token` 且不注入 `WarmWorkerPool`，任务结束立即吊销）、`ah report [--finding] [--dedupe <key>] <text>` 客户端命令（发包前密钥脱敏、短超时失败不阻断主任务），以及 Web 控制台线程详情页「工作动态」时间线（按任务链聚合、XSS 安全纯文本渲染、常规进度默认折叠、关键发现与系统事件高亮）。

- **本机扫描识别企业版 CodeBuddy（命令名 `cli`）**：按公开版 `codebuddy` 的非交互参数登记（`-p --output-format json -y`，`-r` 续接，`platform` 仍为 `codebuddy` 以复用图标与 JSON 回执），并透传 `--effort`（`minimal` / `low` / `medium` / `high` / `xhigh` / `max`，留空不传）。命令名过于泛化，只有安装路径含 `@genie/agent-cli`，或文件头含 `CODEBUDDY` / `@genie/agent-cli`（含 Windows 反斜杠路径）才进入扫描；默认模型读 `~/.cli/settings.json`，不传 `--model` 时跟随该配置。

- **企业版 CodeBuddy 按账号探测模型，思考档位跟模型走**：与其他可探测 CLI 一样走 `modelsCommand`（企业版没有 `models` 子命令，账号模型在 `cli --help` 的 `Currently supported`；`auto` 不进下拉框）。思考档位按 T3 的形式写在每个模型上，取自 `~/.cli/local_storage` 产品快照的 `reasoning.supportedEfforts`；没有声明的模型用清单上的同一套档位。探测失败保留上一张成功的能力卡。

- **任务级指定工作区（#133）**：本地 `workers.json` 支持可选 `workspace_root`（默认自动解析三平台系统「文稿」目录：macOS `~/Documents`、Windows 注册表 `Personal` / PowerShell `MyDocuments` 兼容 OneDrive 重定向、Linux `user-dirs.dirs` / `xdg-user-dir DOCUMENTS` 并回退 `~/Documents`，结果缓存且可设 `""` 关闭）；`DeviceDaemon` 同步上报根目录下非隐藏一级子目录名列表 `workspaces`；任务新增一级字段 `workspace`（入库 `tasks.workspace`、Schema v5），Hub 创建/扇出/协作流/定时任务阶段严格校验白名单并返回 `HTTP 400 invalid_workspace`；执行端对 `workspace` 做字符与 `realpath` 防符号链接逃逸校验后同时用作 runner `cwd` 与命令模板 `{cwd}`，T3 Worker 首次进入未登记目录时自动 `t3 thread list` 探测并 `t3 project add`；`SessionStore` 记录 `workspace` 并在同 `context_id` 切换工作区时隔离旧会话，回执 `data` 回显 `workspace`；同步覆盖 `ah task create --workspace`、HTTP API、MCP `a2a_dispatch_task` / `a2a_start_workflow` / `a2a_create_schedule` 与 Web 控制台派单下拉框（无可用工作区时隐藏），`EXEC_CONTROL_KEYS` 仍严格拦截 `cwd`/`workdir`。

- **新增本机 T3 Code（`t3` CLI）一等公民 Worker 支持（#114）与后续增强**：`KNOWN_CLIS` 扩充至 27 种，自动搜索 `~/.t3/bin` 与 `$T3CODE_HOME/bin` 并采用 stdin（`-`）投递任务提示词规避 Windows 多行截断与命令行长度限制；命令模板使用 `{model_args} {thinking_args} {cwd}`，默认 `cwd` 指向 `~/.t3/scratch`（支持按项目目录定制工作区且跨机预设保留可移植 `~`）；支持 `<provider>/<model>` 自动拆分 `--provider` / `--model`、自动读取 `~/.t3/userdata/settings.json` 非密钥默认模型与可见候选、仅在显式指定模型时按 provider 透传 `--option effort/reasoningEffort` 思考等级、缺省默认模型友好中文报错与 `ah doctor` 提示；原生衔接 T3 `exit 2` / `status: "waiting"` 至 A2A `input-required`（自动校验线程 ID 并拉取线程最新追问与链接、带线程 ID 区分文字追问与 T3 桌面端审批），完成与失败回执同时附带 `thread_link` / `thread_status` / `actual_model`；旧线程被删自动清会话重建、防环执行边界、`ah doctor` 服务与工作区探活以及 Web 控制台 `T3` 徽标。

- **控制台为 Cue 补上官方图标**：云端 Agent `cue`（以及名字里带 Cue 的节点）使用 [cue.im](https://cue.im/) 官方标，不再显示通用机器人图标。

- **v2 架构精简、安全收口与稳定性加固（PR #94）**：
  - **破坏性变更与升级清单**：
    1. **MCP 静态 Token 与 `ah mcp` stdio 桥接下线**：`/api/v1/mcp` 现仅接受 OAuth 2.1 + PKCE 颁发的 `ah_oa_` Bearer 令牌（含 RFC 9728 `WWW-Authenticate` 挑战，不再支持 `ah_ctl_` 静态 Token、`?token=` 参数或 Owner 直连）；`ah mcp` 已移除，运行将返回退出码 `1` 并打印 Streamable HTTP + OAuth 2.1 迁移提示。现有 MCP 客户端需改填 `<Hub地址>/api/v1/mcp` 并重新完成 OAuth 登录授权。
    2. **移除 Ed25519 审批签名，Hub 与所有远端电脑守护进程必须同步升级**：下线 `approval_key.pem` 与 `hubPublicKey`，改为依据 Hub 鉴权通道消息流中 `from_node === "owner"` 的最新 `request_id` 批准记录放行（`decideApproval` 强制锁定 `from_node = "owner"`）。**升级时务必同步更新 Hub 与全部远端电脑上的 `ah` 守护进程**，否则旧版 `device-daemon` 会因缺少 Ed25519 签名而拒绝新 Hub 的 `auth_decision`。
    3. **会话与一次性短链失效**：HMAC 密钥收敛至 `server.secret`（不再依赖 `approval_key.pem` 派生签名语义），升级后机主原有 `ah_session` Cookie 与升级前发出且未使用的 `/approve/<令牌>` 短链均会失效，机主需重新登录 Web 控制台并按需重发审批通知。
    4. **定时任务路由收口至 `/api/v1/schedules/*`**：移除旧双轨 `/api/v1/agents/:id/schedules/*` 路由，统一以 `agent_id` / `driver` 区分 Hub 与 Edge；`PUT|DELETE /api/v1/schedules/:id` 在 Hub 与调用者自身 Edge 同名共存且未传 `agent_id` 时返回 `409 ambiguous_schedule_id`，杜绝静默误抢占 Hub 定时。
    5. **`ah service` 与安装更新收口**：`ah service` 不再读取旧 `node.json`（仅认 `config.json`）；`ah update`、`install.sh` 与 `install.ps1` 在无 `.git` 时严格只认 `.ah-tarball-install` 标记，移除 `bin/ah.mjs` 兜底，避免误覆盖 Docker `/app` 或手工源码目录；`install.ps1` 移除 UTF-8 BOM 并让 `ah.cmd` 优先使用系统 `PATH` 中 `node >= 24`。
    6. **命令行入口仅保留 `ah`**：移除 `a2a-hub` 与 `ahub` 二进制别名。
  - **数据存储、MCP 与守护进程加固**：
    - `controllers` 并入 `agents`（`kind='controller'`）且 v2 升级先校验主键冲突并在冲突时中止保留原表；数据库执行任何结构迁移前先做 `PRAGMA wal_checkpoint(TRUNCATE)` 并生成 `0600` 的 `hub.db.bak-v<schemaVersion>-<timestamp>` 备份。
    - 精简 MCP 工具注册表至 **19 个工具**（同步更新 `autoclaw` / `grok-bot` / `gemini` / `amazon-quick` 模板中的已下线工具名）；`getMcpToolsForRole("all")` 不再提权，与未知角色一致按最小权限 6 工具兜底；`POST/PATCH /api/v1/agents` 严格校验 `role` 仅允许 `leader` / `worker`。
    - `POST/PATCH /api/v1/agents` 与 `store.createAgent` 统一保留系统标识 `__hub__` 与 `owner`，严格校验 `role` 仅允许 `leader` / `worker`。
    - 修复 `DeviceDaemon` 心跳取消竞态（仅终态触发中止，排除 `input-required`/`auth-required`，且 `runner` 返回后迟到 `409` 不阻断正常 `complete`）；修复 `ah inbox list --agent` 改走 `/api/v1/tasks` 保留全状态任务可见；`HubRuntime` 与独立 Edge `DeviceDaemon` 均保护全部非终态任务及其线程 `sessions/*.json`（Edge 断网时仅轮转日志不盲删目录），并通过 `getActiveTaskIds()` 与 `manageLocalRetention: false` 解除内嵌重复清理与私有耦合。

> 注：以下为 PR #94 之前同周期内的历史演进记录；凡涉及 MCP 静态 Token、`ah_ctl_`、`ah mcp`、Ed25519 审批、24–25 个工具、两段式占位上传或 `/api/v1/agents/:id/schedules/*` 的旧约定，均已被上方 PR #94 变更取代。

- **Agent 接入提示词单轨化重构、新版 MCP 提示词升级与常驻 Leader 收件箱补齐**：
  - **13 套平台模板单轨化（每套唯一 `connect_mode: "mcp" | "http"`）**：支持原生 MCP 的 5 套模板（`generic` 通用 MCP 助手推荐、`autoclaw`、`gemini`、`amazon-quick`、`grok-bot` Webhook 门铃 + MCP）仅输出纯 MCP 引导与脱敏激活提示词；不支持 MCP 的 8 套模板（`muse`、`workbuddy`、`doubao`、`xiaodou`、`lingguang`、`qwen`、`today` 及新增末尾兜底 `generic-http`）仅保留原 HTTP / `ah` CLI 单轨。Web 控制台彻底移除「提示词直连 / MCP 挂载」双轨切换，OAuth 优先模板置顶干净地址并折叠手动配置，Webhook 新建表单不再强卡 `webhook_url` 必填（可先拿提示词建完 routine 后回详情补填）。
  - **接口与升级契约说明**：`POST /api/v1/agents` 默认 `platform` 改为 `"generic"`（MCP 单轨）；MCP 模板的 `onboarding_prompt` 直接返回 MCP 激活提示词（不含 Token 明文与 `curl`），HTTP 模板返回 `mcp_onboarding: null`；历史旧 ID（`generic-poll` / `generic-longpoll` / `generic-webhook` 及退役/未知平台 ID）由 `findTemplate` 安全回落到 `generic-http`，避免存量 HTTP Agent 升级后查看说明或轮换 Token 时被误翻为 MCP；自定义 `prompt` 模板在单轨下始终优先保留。
  - **常驻 Leader 开放 MCP 收件箱 3 工具**：名册中的常驻 `role=leader` Agent 开放全部 25 个 MCP 工具（新增 `a2a_poll_inbox`、`a2a_claim_task`、`a2a_submit_receipt`，受既有 `to_agent_id === actor.id` 资源隔离保护且不推进水位），使其可正常接机主直派单与 `summarize_by` 汇总单；`controller`（`ah_ctl_`）保持 21 个工具并显式拦截注册与收件箱工具（`403 forbidden`）。同步升级全部 5 套 MCP 提示词对齐 PR #70–#80 能力（`a2a_inspect`、`a2a_search_threads`、长线程增量分页、`playbooks`/`workflows`、Hub ≥30 分钟定时管理与 `edge_self_managed` 边界、`deliverables`、结构化确认参数及防空回执）。

- **MCP OAuth 2.1 + PKCE 与控制出口阶段 D 对齐（#51）**：为 `/api/v1/mcp` 新增零外部依赖 OAuth 2.1 + PKCE 完整闭环（RFC 9728 / 8414 双路径元数据发现、RFC 7591 动态注册、零 JS 同意页、强制 `S256`、`authorization_code` + `refresh_token` 滚动刷新与 RFC 7009 撤销）。支持 OAuth 的客户端（如 Grok、Cursor、Claude）只需填干净地址 `https://<hub>/api/v1/mcp` 即可网页点选绑定独立/云端 Agent 或自动签发/复用的外部控制端（`controller`），严禁绑定 `owner` 或 `device-worker`；未登录同意页先做限流口令验证再展示助手列表（零信息泄漏），无状态 HMAC 一次性 CSRF 令牌防驱逐；Access Token（`ah_oa_`）绝不接受 `?token=` 且纵深隔离仅放行 `/api/v1/mcp` 与 `/api/v1/files*`；Refresh Token 每次刷新滚动续期 90 天并带 30 秒并发宽限（宽限外重放整条吊销、重启后宽限期不二次轮换）；`open` 免密模式所有 OAuth 端点返回 404 且关闭 `/api/v1/mcp` CORS；既有 `Bearer` 与 `?token=` 零回归兼容。同步补齐控制台首页与线程页的控制端可读名称展示、Agent 抽屉一键断开 OAuth 连接及设置抽屉 `OAuth` 标识。

- **中台 MCP 控制出口（阶段 A）**：系统设置新增「允许外部助手指挥中台」。机主可签发、命名、轮换、撤销独立的 `ah_ctl_` 控制端凭证（不写入 `agents` 表），用该凭证经 Streamable HTTP、Claude Code 或 `ah mcp --token` 指挥中台。派单 `from_node` 对应该凭证，水位按凭证隔离；权限对齐 Leader 控制面，控制端可管理并打卡自己的 `edge` 定时条目，但不能审批或改 `driver=hub` 调度，REST / MCP 也不能冒充其他发起方或把协作流挂到他人线程。`ah mcp --token ah_ctl_…` 不会再带上本机旧的 `agentId`。在场按 MCP 会话（HTTP 仅对合法 MCP 请求续 3 分钟活动租约，stdio 随进程进出，SIGINT/SIGTERM 与 `DELETE /api/v1/mcp` 立即结束），不计入助手在线，也不触发「主调度 Leader 已失联」。Muse 等常驻总管仍是助手名单里的在线节点。签发接口不接受自选 id。关闭设置抽屉会清掉只显示一次的明文 Token，并在下次打开时刷新控制端列表。机主 Token 过渡期仍可连 MCP，但不推荐。指挥中台的官方路径改为设置页出口。

- **MCP 工具补齐 outputSchema**：全部 24 个工具（含 `a2a_inspect`、定时任务工具组和 `a2a_prepare_upload`）在 `tools/list` 中带上与实际返回对齐的 `outputSchema`。`tools/call` 成功结果在出门前按 schema 校验，失败记服务端错误日志并返回 `schema_mismatch`，不把残缺结果发给客户端。schema 变更须同步更新快照测试。

- **MCP 附件两段式上传**：`a2a_upload_file` 内联上限明确为 512KB（524288 字节，按解码后实际大小计）；超限拒绝并提示改走 `a2a_prepare_upload`。新工具返回占位 `file` id 与 `upload_path`，客户端用同一凭据把原始字节 `POST` 到现有 `/api/v1/files`（请求头 `X-File-Id`），上传完成后该 id 即成为正式 `hub://files/<id>`。授权规则不变；未完成的占位 1 小时后过期，不能挂到派单或被读取。

- **MCP 定时任务工具组**：为 Leader / 机主新增 `a2a_list_schedules`、`a2a_create_schedule`（upsert，含 `enabled: false` 暂停）、`a2a_delete_schedule`、`a2a_run_schedule_now`，直接映射现有 schedules REST 与控制台语义，不改触发引擎。Worker 的 `tools/list` 不可见这组工具。`driver=hub` 的增改删与立即触发仍仅限机主；模板继续拦截 `EXEC_CONTROL_KEYS`，`timeout_sec` 只允许出现在模板顶层。

- **MCP GET 按内容协商返回协议探测**：`GET /api/v1/mcp` 仅在 `Accept` 只要 `text/event-stream`、不含 `application/json` 时返回 405，避免纯 SSE 客户端重连。`Accept` 含 `application/json`（含 `application/json, text/event-stream`）、纯 JSON 或空 `Accept` 时返回 200 协议探测 JSON。

- **全面审计修复**：`parseCookies` 不再因第三方畸形百分号编码让鉴权整段 500；`GET /api/v1/tasks` 与线程列表、`actorCanReadTask` 对齐，Leader 默认可见全局任务并支持 `scope=mine`；超限请求体在声明的 `Content-Length` 已超过上限时提前拒绝，流式超限时改为返回完整的 `413 payload_too_large` JSON 并关闭连接，不再直接 `destroy` 套接字。`afterCommit` 在事务失败与内层 SAVEPOINT 回滚时的语义补了回归单测。跨 Leader 附件仍保持参与方可见、未参与 Leader 不可下载的防窃取边界。未知 Agent 角色（如 `executor` / `assistant`）的 MCP 工具列表按 `all` 兜底，避免拆分后只剩 `any` 工具。本机一次性登录码在校验 TCP 回环的同时校验 `Host` 为本机回环主机名，拒绝经隧道转发的公网域名且不核销该码；兑换失败改为 302 到干净的 `/`。`a2a_inspect` 三个视图不再刷新 `last_seen`，`pending_approvals` 单独按 `auth-required` 查询，任务视图去掉与 `task.messages` 重复的顶层 `messages`。旧版 Railway 卷名 `lobe-a2a-hub-volume` 的迁移提醒写入部署说明。

- **控制台测试治理、CLI 核心单测与 MCP 高频只读巡检**：把 Web 控制台里靠源码字符串匹配的脆弱断言改成 HTTP 契约、主题规则解析和渲染后的 DOM 钩子验证；为 `setup.mjs` / `expose.mjs` 补齐可离线运行的纯函数、初始化幂等与参数校验单测。新增向后兼容的只读聚合工具 `a2a_inspect`（`overview` / `task` / `context`），一次调用即可查看在线摘要、任务详情/审批/子任务或线程时间线，复用既有角色校验、多 Leader 隔离与协作流脱敏，且不写水位。原有 18 个 MCP 工具保持不变。

- **存储层拆分、租约常量化，以及本机登录与新手引导**：`src/store/db.mjs` 拆成 `schema.mjs`（DDL 与迁移）、`serialize.mjs`（实体序列化）和 `hub-store.mjs`（唯一 `HubStore` 门面），入口文件保持全部既有导出；`BEGIN IMMEDIATE` / `SAVEPOINT` / `afterCommit` 语义不变。默认接口租约（300 秒）、守护进程存活租约（120 秒）与无租约 `STALE_MIN`（20 分钟）兜底在 `src/core/config.mjs` 收成一套有注释的常量，数值不变。Web 控制台在尚未出现第一条任务时展示「5 分钟看到第一条回执」三步引导，有任务后不再打扰看板。`ah up` 与初始化日志不再把长期机主 Token 拼进控制台 URL，改为打印干净地址和 5 分钟本机一次性登录链接（仅回环可兑换、用完即废，种 `HttpOnly` Cookie 后跳到 `/`）。既有 `/?token=`、登录页和 Bearer 路径保持兼容，远程鉴权强度不降级。
- **文档对齐、部署收敛与 CI 守门**：重写 `SECURITY.md` / `CONTRIBUTING.md` 与 Issue / PR 模板，使之与 v2 真实信任边界和目录结构一致；补齐 `AGENTS.md`、`docs/architecture.md` 与双语 README 中的 12 张表、18 个 MCP 工具、控制台导航和模板路径。26 种本机 CLI 与 12 套云端模板的完整清单迁到 [`docs/ecosystem.md`](docs/ecosystem.md)。仓库根目录只保留 [`Dockerfile`](Dockerfile) 与 [`.railway/railway.ts`](.railway/railway.ts)（默认数据卷改名为中性的 `a2a-hub-data`）；`fly.toml`、`render.yaml`、`zeabur.json` 下沉到 [`docs/community-deploy/`](docs/community-deploy/README.md)，并注明不随 CI 持续验证。新增零依赖 [`scripts/check-docs.mjs`](scripts/check-docs.mjs)，在 Ubuntu / macOS / Windows 上检查 `dependencies: {}`、源码语法、`AGENTS.md` 路径和 README Presets 徽章。

- **多端 Leader 只读与终态接力**：Claude Code 与 Muse 各自使用独立 `ah_ag_` Token。Leader 可用 `a2a_list_threads`、`a2a_get_thread`、`a2a_get_task` 只读查看其他总管的线程和任务（带 `from_node` 与 `mine`），这三个调用不推进水位。回复和取消仍只允许原发起方。他人已结束的任务可以接力，新任务记在当前 Leader 名下。`a2a_hub_status` 的待处理项带上 `from_node`。Claude Code 的接入命令改为 Header 鉴权；`?token=` 仍可用于旧客户端。`GET /api/v1/mcp` 在 Accept 含 `text/event-stream` 时返回 405。别人发起的协作流在线程里只给进度摘要，完整目标、步骤和步骤状态仍只有发起方和机主能看。`a2a_check_updates` 传入一个不存在的线程时返回 `thread: null`，并且不推进自己的水位。接力进别人的线程后，`scope=mine` 里这条线程的发起人仍是最早的那位。
- **任务记录标出是哪台电脑的工具**：本机工具在每台电脑上名字一样（都叫 Grok CLI）。任务列表、任务箭头和执行看板上，本机工具写成「电脑名 · Grok CLI」。云端 Agent 没有电脑，仍只显示名字。
- **概览页去掉折叠的「近 24 小时」图**：这张图默认收起，点开后又和右侧栏对不齐。24 小时的完成数和未处理失败仍留在顶部指标和执行看板里。
- **暂停的 Agent 和电脑从「全部」里拿开**：手工暂停的工具、以及整台暂停的电脑，不再混在「全部」「电脑里的工具」「独立 Agent」里。单独的「暂停」页用来查看和恢复。整机虽已暂停，但上面还有在途任务时，「进行中」仍显示这台电脑。在其他分页里搜不到时，会提示去「暂停」看。扫描本机会把工具加回来，所以暂停仍然保留，只是不挡视线。
- **在线数字不再计入暂停**：首页「电脑与 Agent 状态」、顶部「设备与 Agent」，以及「我的电脑」卡片上的在线人数，分子和分母都只算还在用的。整台暂停，或上面的工具都暂停了，显示「已暂停」，不再写成在线 0/N。暂停的在不在线，都不再统计。
- **首页数字不再让人看成报错**：电脑与 Agent 状态里，电脑右侧去掉并发槽位，和云端 Agent 一样只显示在线人数。定时任务没有异常时显示总项数；已暂停、还没跑过的写在说明里，不再用 20/22 这种比例。
- **`ah update` 不再把自己和守护进程一起杀掉**：任务里执行更新时，真正的 `ah service` 改到任务进程外面，等当前任务退出并留下回执时间后再重启。这样 macOS / Linux 不会因为重启来不及回执而记 `task_lease_expired`，Windows 也不会在 `taskkill /T` 时把正在跑的更新连根结束。Linux 上这次重启由 systemd 临时服务拉起，避免和守护进程待在同一个 cgroup 里被一起停掉。人在终端里手动执行 `ah update` 仍然马上重启。
- **任务里更新时，父进程链对不上也不再 15 秒就重启**：守护进程把正在跑的任务 pid 写到运行目录和 `active-tasks/`。`ah update` 找不到 ppid 链时改等这个 pid 退出；pid 已经没了，就等到 Hub 回执标记出现，最多等 10 分钟。不再只等 15 秒宽限就把守护进程拉起来。
- **执行中的租约不再等于整段任务超时**：设备守护进程和独立 Agent 每 30 秒续一次约，租约 120 秒。任务超时仍负责到点结束进程。守护进程被重启拆掉后，Hub 大约 2 分钟内可以重派。

- **任务失败退出闭环与定时异常消红**：在不改变 A2A 八态协议、不新增数据表与后台定时器的前提下，仅于 `tasks` 表新增 `resolved_at` 列，老库升级时自动回填 24 小时以前的陈年历史失败以防升级后红标刷屏。机主可对失败/被拒任务一键「重试」（由机主接管同线程重派并自动消红旧失败，过期中转附件显式提示且定时任务重试不篡改跑批时钟）、单条/按范围「标为已处理」（`POST /api/v1/tasks/:id/resolve`、`POST /api/v1/tasks/resolve-all`）或物理删除已结束的终态废单/废线程（`DELETE /api/v1/tasks/:id`、`DELETE /api/v1/threads/:contextId`，将级联删除其 `messages` 历史消息与 `file_links` 关联，见规范 §2 例外说明）。同线程更早轮次的未处理失败会在后续轮次成功完成后自动消红（同轮并发扇出互不误消），且已消红旧失败不再注入后续 Agent 上下文；首页「等你回复」卡片补齐取消入口（带确认），定时巡检支持 `POST /api/v1/agents/:id/schedules/:sid/ack`（`failing` 仅消红不跳过本轮，`missed` 明确提示并顺延至下个周期）。
- **双模式定时任务与零介入状态打卡**：新增零依赖 5 段 Cron + IANA 时区计算引擎（`src/core/cron.mjs`，默认固定 `Asia/Shanghai`，可通过 `AH_TIMEZONE` 覆盖）与双模式 `ScheduleService`。`driver=hub`（仅机主可管理）由中台到期主动派发单点或扇出任务，默认开启重叠跳过（`overlap_policy=skip`）与休眠合并补跑一次（`misfire_policy=fire_once`）；`driver=edge` 面向自管定时的外部 Bot 与本地脚本，跑完单步调用 `POST /api/v1/schedules/:sid/runs`（或 `ah schedule run|ok|fail|noop|list`）报备状态，首次上报自动建档（`triggerable` 默认为 `false`），成功与空转只记打卡账本不刷屏对话线程，仅失败或带附件时归档任务并告警。超时未报窗口按 `next_run_at + last_duration_ms + grace_sec`（宽限上限 2 小时）计算并单次推送 `schedule.missed` 告警，派发失败推送 `schedule.failed` 告警。
  - **破坏性变更说明**：旧版 `PUT /api/v1/agents/:id/schedules/:sid` 携带 `{"run": true}` 时，对外部自管（`driver=edge`）条目改为记一次无副作用成功打卡，**不再往该 Agent 收件箱派发待办任务**；已下发的历史 Worker 接入提示词不会自动更新，建议按需切换至 `POST /api/v1/schedules/:sid/runs`。
- **控制台视觉升级**：新增站点图标（`favicon.svg` / `favicon-32.png` / `apple-touch-icon.png`），顶栏品牌标识与按钮改用线性图标。Agent、CLI Worker 与电脑节点按平台显示品牌图标（Claude Code、Codex、Gemini、Cursor、Copilot、Qwen、Kimi、豆包等，macOS / Windows / Linux），没有官方图标的平台用品牌色字母徽标，在线状态以角标呈现。待办概览的任务动态改为定宽列网格，状态、时间与取消按钮逐行对齐，左右两栏顶边与底边对齐；待处理卡片的回复与审批输入行统一布局。品牌图标来源与许可见 `src/web/icons/brands/NOTICE.md`。
- **控制台信息分工**：待办概览只看「此刻」：新增「近 24 小时」面板（逐小时完成 / 失败柱状图、成功率、中位耗时、最活跃 Agent）；「任务动态」改为「执行看板」，分进行中 / 失败 / 最近完成三栏，分别显示已运行时长、发生时间和耗时，待处理任务只在上方卡片出现。对话线程页负责翻历史：线程列表支持搜索、按状态筛选（待处理 / 进行中 / 有失败）和每页 12 条分页，线程详情默认展开最近 5 个任务，更早的按需加载；`/api/v1/state` 返回的线程上限由 80 提到 200。Agent 与设备页（以及首页节点负载、派单弹窗）统一排序：Leader 置顶，其余按在线、连不上、已暂停排列。Aider、Factory Droid、AutoClaw、Muse、Amazon Quick、Today AI、Instinct 换成官方图标。

- **一次性审批链接**：开启 `AH_APPROVAL_LINKS=1`（或控制台「审批渠道」勾选）后，`auth-required` 通知（Bark / 飞书群机器人 / Telegram / 通用 Webhook）附带 `/approve/<令牌>` 链接，Bark 点击直接打开确认页。令牌用 Hub 私钥派生的密钥做 HMAC，绑定任务、审批请求与过期时间（`AH_APPROVAL_LINK_TTL_MIN`，默认 30 分钟），只能用一次。GET 只展示确认页，点「签名并放行 / 拒绝」后 POST 才生效，聊天软件预抓取链接不会误批。放行签名仍由 Hub 私钥完成。拿到链接的人都能审批，多人可见的渠道请谨慎开启。
- **审批超时**：`auth-required` 超过 `AH_APPROVAL_TIMEOUT_MIN` 分钟（默认 1440，`0` 关闭）未处理时自动拒绝，`auth_decision` 的 `from_node` 为 `hub-approval-timeout`。
- **只认最新审批请求**：`decideApproval` 带了 `request_id` 但不是最新一条时返回 409 `stale_request`，旧链接、旧卡片不会签出执行端验不过的决定。`auth_decision.data` 增加 `channel`（`console` / `cli` / `link` / `feishu` / `timeout`）与 `operator`。
- **AgentDaemon 验签**：独立 Agent 守护进程执行前与 DeviceDaemon 一样校验 Hub 签名，进入过审批但没有有效批准的任务直接失败。验签公钥优先取 `config.json` 的 `hubPublicKey`，未固定时用 `register` 响应新增的 `approval_public_key`。
- **飞书应用审批（长连接）**：配置 `AH_FEISHU_APP_ID`、`AH_FEISHU_APP_SECRET`、`AH_FEISHU_APPROVERS`（可选 `AH_FEISHU_CHAT_ID`、`AH_FEISHU_DOMAIN`）后，Hub 通过飞书长连接接收 `card.action.trigger` 卡片回调，不需要公网回调地址。任务进入审批时给每位审批人私聊推送互动卡片（配置了群则同时发群），只有白名单内用户的点击会被采纳；审批在任意渠道结束后，已发出的卡片都会刷新成最终状态。长连接帧协议零依赖实现，编码与 protobufjs 逐字节一致。
- **Telegram 通知改为纯文本**：不再使用 Markdown 解析，避免令牌或标题里的 `_` 截断链接。

- **WorkBuddy 令牌留在提示词里**：云端定时任务每次都是新沙箱，没有可保留的凭据文件。接入提示词把 Bearer 令牌写在【每次运行】的请求头里，全文只出现一次；创建定时任务时这段原样成为任务指令。不再要求另存文件。401/403 才停轮并提醒机主更换令牌。
- **Railway 改用 Infrastructure as Code**：`railway.json` 在 2026-12-01 后不再被读取，改为 `.railway/railway.ts`。文件里显式声明 `/data` 数据卷挂载，避免 `railway config apply` 把数据卷从服务上摘掉。Railway 服务需要显式设置变量 `PORT=8787`，否则健康检查连不上服务。
- **Amp 失败原因**：Amp 欠费等失败时退出码为 0，`result` 事件只带 `error` 字段、不带 `result`。之前解析器取不到原因，把整段原始 JSONL 截断成失败摘要；现在会直接取 `error`（如 `Out of Credits ...`）。
- **附件能力（`hub://files/<file_id>`）**：Hub 文件存储共用 `hub.db` 的 `files` 表，文件本体落在 `<configDir>/files/blobs`。单个文件默认上限 50MB（`AH_FILE_MAX_BYTES`），默认 7 天过期（`AH_FILE_TTL_MS`），`FileRetentionService` 每小时清理一次过期文件；过期后下载返回 404。接口为 `POST /api/v1/files` 上传、`GET /api/v1/files/<id>` 下载、`GET /api/v1/files/<id>/meta` 查元数据。上传者、机主，以及能看到引用该文件任务的节点可以下载。
- **附件派单、执行与回执**：`ah task create` / `task reply` / `inbox done` / `present reply` 支持可重复的 `--attach <file>`，`ah file upload|download` 单独上传下载；HTTP 网关与 MCP（`a2a_upload_file`、`a2a_read_file`）用 `attachments` 字段挂附件。扇出派单时每个目标节点自动获得授权，已有扇出任务在启动时补齐授权。设备守护进程执行前把附件下载到 `runs/<Task_ID>/files/`，记入 `input.json` 的 `downloaded_files`，并在提示词里列出文件名与本地路径；下载失败会写明原因。控制台支持派单和回复时上传附件、图片预览与下载。
- **节点自报身份**：同一设备上多个 Worker 并发执行时，提示词与环境变量 `AH_AGENT_ID` 都带上当前任务的目标 Agent，不再出现自报节点名串号。

## [2.0.0] - 2026-11-22

从 v1 总线模型重写为现行个人多 Agent 中台（对应 `package.json` / `DAEMON_VERSION` = `2.0.0`）：

- **删除 Herdr 与 LoopForge**：不再把尚未验证的边缘编排引擎和 SOP 循环放进主干；协作改为 `context_id` 多轮续接、任务扇出，以及后来独立演进的场景模板 / 协作流。
- **单一关系型 SQLite**：使用 Node >= 24 内置 `node:sqlite` + WAL，实体直接落表（起初是精简表结构，后续扩展为现行 12 张表），以 `BEGIN IMMEDIATE` / `SAVEPOINT` 保证状态迁移原子性，并在提交后才唤醒长轮询与通知。
- **统一 HTTP 网关与零构建控制台**：所有端走 REST + 40s 出站长轮询；Web 控制台为原生 HTML/CSS/ESM，不再使用 v1 的底表透传与 `SqliteBus` / `HttpBus` 双总线。
- **执行隔离**：本地可执行命令只来自电脑上的 `workers.json`；任务参数出现 `EXEC_CONTROL_KEYS` 即拒收。`DeviceDaemon` 默认最多 4 路并发，并对相同 `(context_id, worker_key)` 串行加锁以保护 CLI `--resume`。
- **分级凭据与 Ed25519 审批**：机主 `AH_API_TOKEN`（`ah_owner_`）、设备 `ah_dev_`、Agent `ah_ag_` 分开签发；设备与 Agent Token 只存 sha256。`auth-required` 仅机主可用 Hub 私钥签名放行，远端执行前用 `hubPublicKey` 验签。
- **一行安装与跨电脑挂载**：`install.sh` / `install.ps1` 可自动安装 Node 24 并启动 Hub；控制台生成融合安装命令，目标电脑纯出站接入。

