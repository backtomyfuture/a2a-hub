# Changelog

本项目的主要变更记录如下。节点与中台版本号见 `package.json` / `ah --version`；中台规范见 [docs/standard.md](docs/standard.md)。

## 未发布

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
- **Herdr 启动等待 shell**：新建窗格后不再立刻 `agent.start`。Herdr 返回 `agent_pane_busy`（窗格还不是可用 shell）或 `agent_pane_unavailable`（终端还没起来）时，在启动时限内隔一小段再试。其他启动错误仍马上失败并关掉空壳 Tab。
- **Herdr 改走 Socket API**：`context=herdr` 不再拉起 `herdr` CLI 做终端文本交接。守护进程通过本机 Herdr Socket（协议 22）开 Pane、启动 Agent、订阅事件。派发只带不超过 300 字节的指针，上游上下文和验收在文件信封里。交卷必须原子写入 `result.json`，且 `attempt_id` 匹配当前尝试。Agent 还停在发指针之前的 idle、没有进入 working，不算交卷，也不消耗修复次数。`session.json` 同时保存对话 id 和 Herdr 绑定。
- **WorkBuddy 令牌留在提示词里**：云端定时任务每次都是新沙箱，没有可保留的凭据文件。接入提示词把 Bearer 令牌写在【每次运行】的请求头里，全文只出现一次；创建定时任务时这段原样成为任务指令。不再要求另存文件。401/403 才停轮并提醒机主更换令牌。
- **Railway 改用 Infrastructure as Code**：`railway.json` 在 2026-12-01 后不再被读取，改为 `.railway/railway.ts`。文件里显式声明 `/data` 数据卷挂载，避免 `railway config apply` 把数据卷从服务上摘掉。Railway 服务需要显式设置变量 `PORT=8787`，否则健康检查连不上服务。
- **Amp 失败原因**：Amp 欠费等失败时退出码为 0，`result` 事件只带 `error` 字段、不带 `result`。之前解析器取不到原因，把整段原始 JSONL 截断成失败摘要；现在会直接取 `error`（如 `Out of Credits ...`）。
- **附件能力（`hub://files/<file_id>`）**：Hub 文件存储共用 `hub.db` 的 `files` 表，文件本体落在 `<configDir>/files/blobs`。单个文件默认上限 50MB（`AH_FILE_MAX_BYTES`），默认 7 天过期（`AH_FILE_TTL_MS`），`FileRetentionService` 每小时清理一次过期文件；过期后下载返回 404。接口为 `POST /api/v1/files` 上传、`GET /api/v1/files/<id>` 下载、`GET /api/v1/files/<id>/meta` 查元数据。上传者、机主，以及能看到引用该文件任务的节点可以下载。
- **附件派单、执行与回执**：`ah task create` / `task reply` / `inbox done` / `present reply` 支持可重复的 `--attach <file>`，`ah file upload|download` 单独上传下载；HTTP 网关与 MCP（`a2a_upload_file`、`a2a_read_file`）用 `attachments` 字段挂附件。扇出派单时每个目标节点自动获得授权，已有扇出任务在启动时补齐授权。设备守护进程执行前把附件下载到 `runs/<Task_ID>/files/`，记入 `input.json` 的 `downloaded_files`，并在提示词里列出文件名与本地路径；下载失败会写明原因。控制台支持派单和回复时上传附件、图片预览与下载。
- **节点自报身份**：同一设备上多个 Worker 并发执行时，提示词与环境变量 `AH_AGENT_ID` 都带上当前任务的目标 Agent，不再出现自报节点名串号。
- **控制台接收方式**：HTTP 节点卡片副标题带上接收方式。所有节点只留一行「接收方式」。Webhook 的地址、请求头、密钥掩码、最近投递、最近错误和 30 分钟兜底说明收进这一行的「管理」弹窗，可改 URL、密钥（留空不变）和请求头，并可测试。卡片上不再单独渲染 Webhook 管理框。
- **Webhook 在线判定**：中台不探测回调地址。2xx 投递（含机主测试）记一次活动，但不计入唤醒周期；失败投递不记活动。名片 `Receive_Mode=webhook` 且尚未观测到周期时，在线窗口是 30 分钟兜底 × 2.5 = 75 分钟，上限也是 75 分钟，不再被名册闲置的 30 分钟截断。最近一次投递失败且之后没有检查或成功投递时，控制台圆点用警示色；在线或离线仍按窗口计算。
- **角色收成两种**：对外 HTTP Agent 只有 `worker`（只接单）和 `leader`（派单并接单）。`leader` 拥有原先 `hybrid` 的全部路由（poll、inbox、任务生命周期，以及派单、updates、loops）。旧 Token、`register` 与名片里的 `hybrid` 仍接受，一律按 `leader` 处理；新签发与显式轮换不再写出 `hybrid`。Leader 的身份名片可派单：`CAP-<node>-agent`、`Skill_ID=agent`、`Dispatchable=Yes`、`Admission=admitted`、`role=leader`。控制台添加 leader、leader 不报能力的 `register`，以及 Hub 启动时给 `agent_tokens.json` 里还没有名片的 leader / hybrid 补建，都走这张名片。补建只在该节点一张名片都没有时发生，不覆盖已有 `Admission`。接入提示词与 `a2a-leader` 同时包含接单和跟单。
- **检查间隔统一为 5 分钟**：worker 与 leader 的检查脚本，以及跑不了脚本时的回退，都是每 5 分钟。未知唤醒周期的在线窗口为 5 分钟 × 2.5 = 12.5 分钟。Webhook 的 30 分钟兜底、宿主 `ah daemon` 的长轮询与 15 分钟对账不变。
- **Webhook 密钥改由接收端提供**：机主登记 URL，并填写对方给出的密钥和可选请求头（默认 `Authorization: Bearer <密钥>`，自定义头名则值为密钥原文）。中台不再签发 `whsec_`，响应也不再返回一次性明文；列表只给掩码和头名。出站同时带这枚请求头和原来的 `X-A2A-Signature`（同一把密钥）。只有旧版 HMAC、没有 `header` 字段的记录保持只签名、不附加 `Authorization`；只改头名不会拿旧密钥去填请求头。门铃正文增加一句 `text`，不含指令。`rotate_secret` 忽略。
- **去掉切换接收方式**：删除 `POST /api/v1/admin/nodes/:node/receive`。接收方式只在添加 Agent 时选定；选 Webhook 时向导同时收集 URL、密钥和可选请求头。非 Webhook 节点登记推送返回 409「该节点的接收方式不是 Webhook，不能登记推送」。`DELETE` Webhook 仍把名片改回 `http-poll`。

## [1.1.0] - 2026-11-18

- **接收方式三选一**：HTTP 节点的接收方式只能是定时检查、常驻长连接或 Webhook 之一，由机主 `POST /api/v1/admin/nodes/:node/receive` 切换，并同步该节点全部名片。切到 Webhook 时登记 URL，新建才返回一次性 secret；切走则删除 Webhook。非 Webhook 节点 `PUT /api/v1/admin/webhooks/:node` 返回 409。`DELETE` 该 Webhook 时名片回到 `http-poll`。`register` 不再用自报模式覆盖机主已开启的 Webhook；自报 webhook 但机主未配置时写成 `http-poll` 并警告。宿主节点不能切换。控制台只在当前模式为 Webhook 时显示 Webhook 管理，并说明 30 分钟检查脚本只是兜底。
- **Webhook 门铃**：HTTP Agent 增加接收方式 `http-longpoll` 与 `webhook`（默认定时检查仍是 `http-poll`）。配置目录 `agent_webhooks.json`（0600）保存机主填写的 URL 与 HMAC 密钥；密钥明文只在新建或轮换时返回一次，列表与日志不含密钥。推送只有门铃（`task.assigned` / `task.updated` / `ping`），不含指令正文。签名为 `HMAC-SHA256(secret, timestamp.rawBody)`，不跟随重定向，超时 10 秒，失败按 0/1/3/8 秒重试。管理接口为 `GET|PUT|DELETE /api/v1/admin/webhooks*` 与 `POST .../test`，仅机主可用。
- **添加能力**：`POST /api/v1/admin/cards` 给 http 节点加已接纳名片（带 `admin` scope 的 leader 也可）；宿主节点改为 `POST /api/v1/admin/commands-snippet` 生成 `commands.json` 片段，中台不下发。`DELETE /api/v1/admin/cards/:capId` 仅机主，且只删手动或预置的 http 名片。
- **定时任务只读**：`GET /api/v1/schedules` 仅机主，按节点汇总 cron、下次触发、上次任务与异常（离线 / 失败 / 漏触发）。HTTP Agent 用 `PUT|DELETE /api/v1/agents/:node/schedules/:id` 自报计划，只能改自己的节点，中台不据此触发。
- **控制台**：导航「节点」按节点、Agent、能力分组，可添加能力、选择接收方式并管理 Webhook。新增只读「定时任务」页。界面说法改为节点 / Agent / 能力，API 字段名不变。

## [Unreleased]

- **分 Agent Token**：配置目录 `agent_tokens.json`（0600，只存 sha256 与展示前缀）。机主 `apiToken` 仍是 owner。外部 HTTP Agent 使用绑定 `{node, role, scopes}` 的 Token。`worker` 只走 register、poll、inbox 与任务生命周期；`leader` 可派单、查看自己发起或指向自己的任务、答复和撤销自己发起的任务、loops 与 updates；`hybrid` 两边都有；`scopes` 含 `admin` 的 leader 可接纳名片、改显示名、为其他节点生成接入提示词。任何 Agent 身份不能访问 `/approvals/*`、`/admin/agents`、`/admin/tokens*`、`/state`、`/tables/*`、`/poll`。路径节点、`node`/`from` 与 `X-A2A-Node` 冒充返回 403。仅机主可 `POST /api/v1/admin/agents`（`access=http` 时签发，明文只出现一次）、`GET /api/v1/admin/tokens`、`POST /api/v1/admin/tokens/:node/rotate`、`DELETE /api/v1/admin/tokens/:node`。未配置机主 `apiToken` 时拒绝签发。两把钥匙都没有时接口仍免鉴权。
- **鉴权收紧**：`/api/v1/skills` 与 `/api/v1/skills/:name` 需要鉴权。免鉴权只剩 `/`、`/api/v1/health`、`/.well-known/agent.json`。
- **Leader 增量更新**：`GET /api/v1/agents/:node/updates` 支持 `since=<seq>` 与 `new=1`（Hub 为该 leader 持久化水位）。终态只返回新变化，`input-required` / `auth-required` 在处理完前一直返回。每条带 `changed_seq`，响应带 `watermark`。
- **名册卫生**：无名片且 30 分钟无活动的在线记录不进名册。内存里的在线记录超过 24 小时无活动即清除，名片仍在表里。
- **Hub 本机自动接纳**：`role=hub` 且名片属于本机节点时，空 `Admission` 在对账时补成 `admitted`。已有值（含显式 `pending` / `rejected`）不覆盖。远端节点与外部 Agent 自行 register 的名片仍须机主接纳。
- **定时接入提示词**：外部 Agent 用检查脚本门控。worker / hybrid 每 2 分钟、leader 每 5 分钟跑 `a2a_check.py`（或 `.sh`）；`IDLE` 结束，`WORK` 才执行处理流程。跑不了脚本时回退为 worker 每 10 分钟、leader 每 15 分钟。Token 优先存为 `A2A_HUB_TOKEN`。每次无上下文。Worker 须在同一次运行内完成所认领任务。
- **轻量检查**：`GET /api/v1/agents/:node/check` 只读，不推进 Leader 的 `updates` 水位，只刷新在线状态。`GET /api/v1/kit/a2a_check.py` 与 `.sh` 需要鉴权，返回的脚本不含 Token。
- **Web 控制台**：首页「待我处理」、Agent 按节点分组、大白话派单、添加 Agent 三步向导、Token 重新生成与吊销。
- **名片接纳**：AgentCards 增加本地扩展字段 `Admission`（`admitted` / `pending` / `rejected`，缺省 `pending`）、`Display_Name`、`Admin_Note`。`/agents/register` 不写这三列。远端新名片和升级前的空 `Admission` 仍待接纳后才能派单。管理接口为 `/api/v1/admin/cards/:capId/admission`、`/api/v1/admin/nodes/:node/admission`、`/api/v1/admin/cards/:capId/profile`（`PATCH` 与 `POST`）、`/api/v1/admin/agents` 与 `/api/v1/admin/onboarding`（逻辑在 `src/hub/admission.mjs`）。
- **命名独立化与目录/环境变量迁移（破坏性变更）**：
  - 默认配置目录改为 `~/.a2a-hub`（程序本体位于 `~/.a2a-hub/app/`），不再使用旧版默认配置目录；
  - 配置目录环境变量改为 `AH_HOME`（优先级：`--config <dir>` > `AH_HOME` > `~/.a2a-hub`），不再读取旧配置目录环境变量；
  - 环境变量统一为 `AH_*` 前缀：API Token 仅认 `AH_API_TOKEN`，跳过技能安装仅认 `AH_SKIP_SKILL`，L1 `verify` 注入变量统一为 `AH_TASK_ID`、`AH_ARTIFACT`、`AH_RUN_DIR`、`AH_MAIN_STDOUT`，移除所有旧前缀环境变量；
  - CLI 主命令为 `ah`，命令别名仅保留 `a2a-hub` 与 `ahub`，移除旧命令行别名及对应转发入口；
  - 自启服务名统一为 `ah-<role>.<node>`（macOS launchd）、`ah-<role>-<node>.service`（Linux systemd）与 `ah-<role>-<node>`（Windows 任务计划），非默认配置目录追加配置路径 SHA-256 前 8 位摘要，移除旧服务名兼容与沿用逻辑。
- **安装脚本与配置防覆盖加固**：
  - `install.sh` / `install.ps1` 仅在已有程序目录的 git origin 为 `backtomyfuture/a2a-hub` 时执行 `git pull`，遇到其他仓库来源时提前退出，不改动现有配置与命令入口；
  - 安装前校验 `bin/ah.mjs` 存在并仅对实际存在的入口文件 `chmod`；`~/.local/bin` 不在 `PATH` 时打印 zsh 与 bash 配置提示；未指向本次安装的既有命令软链保持不动；
  - `install`（`--hub` / `--join`）、`ah setup --yes` 与 `ah join` 遇到已有或不兼容配置时不静默覆盖，需显式 `--force`；自定义配置目录的自启服务名按配置路径摘要隔离。

## [1.0.0] - 2026-11-15（`a2a-hub` 首个公开版本）

`a2a-hub` 首个公开版本（`DAEMON_VERSION` = `node-1.0.0`），基于 Node >= 24 ESM 与零外部 npm 运行时依赖（`dependencies: {}`），提供独立自托管多 Agent 编排中台：

- **零依赖 SQLite WAL 总线（`SqliteBus`）**：基于 Node >= 24 内置 `node:sqlite`（`DatabaseSync` WAL 模式）持久化存储 `tasks` / `messages` / `parts` / `runs` / `artifacts` / `agentCards` / `rules` / `loops`，支持 `client_token` 幂等去重与单调递增 `seq` 游标。
- **出站 HTTP 长轮询与外部 Agent 网关（`startHubHttpServer` + `LongPollBroker` + `HttpBus` + `agent-gateway`）**：中台常驻主机暴露统一 REST API、`GET /api/v1/poll` 长轮询端点与面向无守护进程外部 Agent 的 `agent-gateway`（`GET /.well-known/agent.json`、`GET /api/v1/skills[/:name]`、`POST /api/v1/agents/register`、`GET|POST /api/v1/agents/:node/poll`、`GET /api/v1/agents/:node/updates`、`POST /api/v1/tasks/:id/{claim,heartbeat,ask,auth,complete,fail}`），支持 Bearer Token 鉴权与 `hub_runtime.json`；远端执行节点保持零监听端口、纯出站连接，实现毫秒级唤醒与 `PENDING_RECHECK` 短复查。
- **内置 Web 控制台（`src/server/web-ui.mjs`）**：零构建依赖内嵌可视化界面，支持全网拓扑与在线节点/HTTP Agent 监控、AgentCards 三层能力矩阵、A2A 任务时间线与在线 `input-required` 回复、基于 Hub ed25519 私钥的在线签名审批与 LoopForge SOP 编排室。
- **A2A 八态状态机、三层寻址与两层验收**：完整实现 `Node → Worker → Skill` 三层寻址、指令与数据分离（`0600` 权限 `input.json` 与执行控制键拒收）、`direct` 在途执行账本（`runs/<Task_ID>/entry.json`）、本地定时调度（`schedules.json` + `Rules` 只读镜像）、独立 Agent 收件箱（`ah inbox`）、原路结果呈递队列（`present_queue.jsonl` + `ah present`）以及 L1（`verify` 命令）+ L2（`acceptance.criteria` 清单）两层验收。
- **LoopForge 多阶段 SOP 闭环编排引擎（`LoopService` + `ah loop`）**：内置 `plan-code-verify`、`write-review-refine`、`audit-fix-verify` 等 SOP 模板与自定义阶段支持；同一 `Context_ID` 下推进多阶段任务，结合 `acceptanceForTask` 验收结论触发 `retry` / `goto:<stage_id>` / `abort`，受 `Max_Iterations` 与 `HOP_LIMIT=8` 双重熔断保护。
- **可选多通道外部提醒（`ExternalNotifier`）**：支持配置飞书群机器人 Webhook（可选通知渠道）、Bark、Telegram 与通用 Webhook 推送待审批、提问、终态与陈旧任务告警。
- **一键部署与 2×2 Skill 分工**：提供 `install.sh` / `install.ps1`、`ah up` / `ah join`、`ah setup --bus sqlite|http`、`ah doctor`、`ah service`（launchd / systemd / Windows 任务计划）、`ah update`，并按「控制端/执行端 × CLI/纯 HTTP」提供 4 套独立 Skill 模板。
