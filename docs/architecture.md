# a2a-hub v2.0 架构设计

## 设计目标
从第一性原理重构多 Agent 编排中台，消灭传统双总线同步裂脑与复杂配置包袱，做到：
1. **单一协议栈**：所有端（Web 控制台、云端 Leader Agent、本地/远端 DeviceDaemon、独立 Worker 脚本）全部统一走清晰的 REST + 40s HTTP 长轮询协议，彻底移除底表透传与冗余状态镜像。
2. **真实关系型 SQLite 持久化**：使用 Node >= 24 内置 `node:sqlite` + WAL 模式，14 张表直接映射结构化列与索引，依托 `BEGIN IMMEDIATE` 事务保证状态迁移零竞态，且**仅在事务成功提交后**才唤醒长轮询与外部通知。
3. **无准入摩擦**：机主主动颁发的设备 / Agent Token 即刻生效（`enabled = 1`），无需二次去「待准入列表」审批；日常提供轻量级「启用 / 暂停」开关。
4. **DeviceDaemon 多路并发池**：本地 CLI（Claude Code / Codex / OpenCode / Gemini 等）默认支持 `maxConcurrent = 4` 并行调度不同工作区/任务（由本机 `config.json` 或 `--max-concurrent` 独立管控），同时对相同 `(context_id, worker_key)` 施加串行顺序锁，保护 CLI `--resume` 会话文件不发生并发损坏。
5. **严格的执行隔离与机主审批边界**：
   - 任务请求参数若包含 `EXEC_CONTROL_KEYS`（如 `command`、`cwd`、`env`）立刻拒绝。
   - 当任务进入 `auth-required` 时，**唯有机主（`owner`）**可通过控制台、`ah present approve`、一次性审批短链（由 `server.secret` HMAC 保护）或飞书审批卡片写入 `auth_decision`（强制锁定 `from_node = "owner"`）；执行端依据鉴权传输层返回的消息流，通过 `isTaskApproved` 校验存在匹配最新 `request_id` 的机主批准记录后才放行。
6. **多 Leader 只读与终态接力**：Claude Code、Muse 等总管各自使用独立的 `ah_ag_` Token 和水位。Leader 可以只读查看其他总管的线程和任务；回复、取消、水位确认仍只属于原发起方。他人已经终态的任务可以接力，新任务记在当前 Leader 名下，源任务和源水位不动。

## 数据流与通信拓扑

```text
  [云端 Leader / Bot]               [Web 控制台]                [远端 Mac / Linux / VPS]
  GET /agents/:id/poll              GET /api/v1/poll            DeviceDaemon (并发池 <= 4)
  POST /tasks (to fan-out)          HttpOnly Cookie 鉴权         GET /devices/:id/poll (<=40s)
             \                            |                            /
              \                           v                           /
               +----------------> [ Hub HTTP 网关 ] <----------------+
                                  src/server/http-server.mjs
                                  + src/server/routes/
                                          |
                          +---------------+---------------+
                          |               |               |
                          v               v               v
                     TaskService    LongPollBroker   WebhookDispatcher
                     (唯一状态机)    (在线窗口+唤醒)   & ExternalNotifier
                          |
                          v
                   HubStore + FileStore (hub.db SQLite WAL)
```

MCP 客户端统一走同一网关的 `/api/v1/mcp`（Streamable HTTP + OAuth 2.1 + PKCE）。Leader 的 HTTP `GET /api/v1/threads`、单线程与单任务只读范围与 MCP 一致，不会因此放开文件上传或 workflow 启动。

HTTP 网关在 `src/server/http-server.mjs` 负责鉴权注入、Accept 矩阵、MCP 挂载与静态资源，REST 按域拆到 `src/server/routes/`。MCP 实现在 `src/core/mcp/`：声明式工具注册表同时派生 `tools/list` 与调用准入（共 19 个工具，全部附带 `outputSchema` 并在出门前校验）；线程与任务只读脱敏出口在 `src/core/task-present.mjs`（`src/core/mcp/present.mjs` 做薄重导出并补充 `readerActorId`），作为 MCP 与 HTTP 的单一出口。

## SQLite 表（14）

表结构、迁移与门面类按职责拆在 `src/store/`，共享同一个 `hub.db`：

- `src/store/schema.mjs`：14 张表的 DDL、索引与版本迁移（v1→v2 将 `controllers` 并入 `agents`，v2→v3 清理死列；迁移前自动保留 `hub.db.bak-v*` 备份）
- `src/store/serialize.mjs`：实体行序列化 / 反序列化纯函数
- `src/store/hub-store.mjs`：唯一 `HubStore` 门面（事务与 `afterCommit` 语义不变）
- `src/store/db.mjs`：薄入口，保持全部既有导出兼容


| 表 | 用途 |
| --- | --- |
| `meta` | 库级键值（`schema_version` 等） |
| `devices` | 电脑节点：平台、出站传输方式、并发上限、设备 Token 哈希 |
| `agents` | 总管 / 执行员 / OAuth 控制端（`kind='controller'`）：角色、平台模板、Webhook、Agent Token 哈希、所属电脑 |
| `tasks` | A2A 任务：`context_id`、`from_node`、目标 Agent、八态、回执、租约、序号 |
| `playbooks` | 历史协作模板，仅供[离线导出](workflow-upgrade.md) |
| `workflow_runs` | 一次多步协作流的进度、步骤状态与结论 |
| `messages` | 只追加的任务/线程消息；审批决定强制锁定 `from_node = "owner"` |
| `schedules` | 双模式定时（`hub` 中台派发 / `edge` 外部打卡） |
| `idempotency` | 写操作幂等键 |
| `watermarks` | 每个 `actor_id` 自己的增量水位（`last_seq`），互不改写 |
| `files` | 中转附件索引（本体在 `<configDir>/files/blobs`） |
| `file_links` | 文件与任务的多对多授权（扇出、追问、回执） |
| `oauth_clients` | MCP OAuth 2.1 动态注册客户端元数据 |
| `oauth_grants` | MCP OAuth 2.1 授权记录（绑定 `agent` 或 `controller`，含滚动刷新令牌哈希） |

## 多 Leader 读/写边界

- 每个 Leader 的水位只由自己的 `actor_id` 推进。`a2a_list_threads`、`a2a_get_thread`、`a2a_inspect` 不得写水位。
- 只读可见与发起方控制分开：Leader 可以看全局线程；回复、取消仍要求机主或 `from_node === actor.id`。
- 终态接力生成的新任务 `from_node` 是当前调用者；源任务状态、源发起人、源水位保持不变。线程级 `from_node` 始终是该线程最早的发起人。
- 他人发起的 `workflow_run` 在只读线程视图里只保留进度摘要（状态、步数、当前步名称、截断结论）。完整目标与步骤只有发起方、中台定时（仅限 Leader/控制端只读）和机主能看；`a2a_inspect(view="workflow")` 对他人非定时流程继续拒绝。

## 一次性接入码与同源安装脚本（Issue #310 Phase 2）

- **零新表状态机（`src/core/join-codes.mjs` + `src/server/routes/join-codes.mjs`）**：接入码仅以 SHA-256 哈希写入 `meta`（`join:code:<code_id>`），默认 10 分钟有效。`POST /api/v1/join/exchange` 在单笔 `BEGIN IMMEDIATE` 事务内完成校验、防重名自动后缀（`mac` → `mac-2`）或绑定 `target_device_id` 原设备重连（保留名称/简介/备注、轮换令牌并恢复 `enabled = 1`）。断网重试窗（120s）仅凭同一 `client_nonce` 可取回经 `server.secret` AES-256-GCM 加密的相同令牌；首次 `POST /api/v1/devices/:id/sync` 立即抹除密文并推进为 `synced`。
- **同源脚本与统一目录**：网关按精确白名单免鉴权提供 `GET /install.sh` 与 `GET /install.ps1`（`no-store`、`nosniff`），支持子域名与子路径 Cloud 租户地址。CLI `ah join <url> --code <code>`（`src/cli/join.mjs`）统一使用 `~/.a2a-hub`，兑换前检测本机是否为 Hub 以避免误烧码或覆盖 `hub.db`，原地重连保留自定义 `workers.json` 与 `workspaceRoot`。

## 控制台在线数据迁移与热重载运行时（Issue #310 Phase 3）

- **稳定外壳与可热替换内层运行时（`src/core/hub-runtime.mjs`）**：外层持有绑定端口的 `http.Server`、`serverSecret`、`ownerToken`、单飞 `migrationLock` 与统一 `handleRequest`；内层封装 `HubStore`、`FileStore`、`TaskService`、`WorkflowService`、`LongPollBroker`、定时器及可选本机 `DeviceDaemon`。`swapDatabaseAndReload()` 在切换期间对其他请求返回 `503 hub_reloading`（豁免当前导入响应），仅原子替换 `hub.db` 与 `files/blobs`（保留 `app.env`、`config.json`、`workers.json`、`server.secret` 与会话 Cookie），并在异常时自动回滚至备份并恢复旧内层运行时。
- **在线导出与流式导入（`src/core/export.mjs` + `src/store/files.mjs` + `src/server/routes/migration.mjs`）**：`POST /api/v1/migration/export` 借助 `FileStore` 引用计数 `exportHold` 在线完成 WAL 安全 SQLite Backup 与附件固定（期间暂停 `sweepExpired()` 并延迟物理删盘）；`POST /api/v1/migration/import` 校验空库状态（仅忽略本机 `hubDeviceId` 与其本机工具），流式落盘（上限 512 MiB）完成完整性/哈希/脱敏/配额校验后触发热重载。旧 `ah export`、`ah verify-export`、`ah restore` CLI 命令已移除，内部库保持复用。
- **恢复体验**：`/api/v1/state` 与 `/api/v1/devices` 为缺凭据的非本机电脑及缺令牌且无有效 OAuth 授权的独立助手派生 `needs_reconnect: true`（不暴露 `token_hash`），引导一键重连或重新授权；`POST /api/v1/schedules/enable-all`（「全部恢复」）批量恢复有效停用定时并返回注意事项。

## 远程设备设置与脱敏自检通道（零新表、双层守门）

- **内存信令与无状态自愈**：设备能力快照、`settings_apply`（含 `imessage`、`device_workspace_root`、`worker_workspace_root`、`worker_transcript_excerpts`）及 `doctor` 触发/报告信令均存放在 `LongPollBroker` 内存 Map（带 TTL），不新增 SQLite 表；当 Hub 重启导致在线设备能力快照为空时，`pollDeviceState` 自动下发 `sync_requested: true` 触发设备补同步。
- **双层安全守门（控制面 SSOT + 指令/数据分离）**：
  1. Hub 侧 `POST /api/v1/devices/:id/settings`、`POST /api/v1/devices/:id/imessage-test`、`GET/POST /api/v1/devices/:id/doctor`、`POST /api/v1/devices/:id/workers/enable-all` 强制 `requireOwner`；工具 `enabled` 与二元 `approval_policy`（`never | always`）直接写入 `hub.db`（支持离线修改，不再写回本机 `workers.json`）；设备回传 `settings-results` / `doctor-report` 严格校验 `actor.kind === "owner" || (actor.kind === "device" && actor.id === devId)` 防跨设备冒充；下发设置记日志并异步触发机主审计通知。
  2. 设备侧 `DeviceDaemon` 默认接收白名单远程设置（`imessage`、`device_workspace_root`、`worker_workspace_root`、`worker_transcript_excerpts`），并在本机执行二次白名单与路径安全校验；`app.env` 写入强制走 `patchNodeAppEnv(..., { source: "remote" })`，`config.json` 仅允许改 `workspaceRoot`，`workers.json` 仅允许改已有 Worker 的 `workspace_root` / `save_transcript_excerpts`，严禁新增/删除或触碰 `EXEC_CONTROL_KEYS`。本地 `workers.json` 的 `approval_policy`（`always` / 历史 `risk`）通过 `metadata.local_approval_policy` 与 Hub 策略取更严并集。
- **隐私隔离与双重脱敏**：`imessage_config.targets` 与 `doctor` 检查明细仅限机主独占的 `enrichStateSnapshot` 和 `GET /api/v1/devices/:id/doctor` 返回，绝不进入 `formatAgentsPublicList`、MCP 工具或非机主接口；`doctor` 报告在设备端采集与 Hub 接收时各做一次凭据脱敏与长度/条数裁剪（240 字符 / 50 条）。

## 统一执行接口与原生控制（Codex `app-server` / Claude 双向流）

- **设备内部统一执行句柄（`src/core/runtime-execution.mjs`）**：`startExecution(ctx)` 维护 `starting -> running -> settling -> ended` 单调生命周期、按 `steer_id` 去重串行的纠偏队列（支持适配层声明 `isCoalescingSteer()` 在中断窗口内合并多条同任务补充）、早到取消屏障与幂等进程树清理（复用 `buildSpawnSpec` 与 `killEntryProcess`）；本轮实际路径通过心跳 `progress.execution_mode`（`cold_cli` / `warm_pool` / `t3_mcp` / `codex_app_server` / `claude_stream`）与 `progress.actual_steer_mode`（`none` / `restart` / `native`）暴露白名单值。
- **Codex `app-server` 原生控制（`src/core/codex-app-server-transport.mjs`）**：单任务独占 stdio JSON-RPC 2.0 子进程（分离 stdout 与有界 stderr，限制单行字节、待处理请求数与分阶段超时），仅在 Hub 声明 `hub_capabilities.replay_guard === true`、本机热开关 `AH_NATIVE_CODEX` 开启、标准内置非旧版 Codex 模板且无自定义限制标志、无显式 `warm_protocol` / `transport_mode` 且版本 `>= 0.180.0` 时才上报 `steer_mode: "native"`。
- **Claude Code 单任务双向流（`src/core/claude-stream-transport.mjs`）**：独立于 `AH_NATIVE_CODEX` 受 `AH_NATIVE_CLAUDE` 控制，与 `src/core/worker-transport.mjs` 共享帧编解码与命令构造（绝不接管显式配置了 `warm_protocol` / `transport_mode` 的热池 Worker）。单任务独占 `-p --input-format stream-json --output-format stream-json --verbose` 子进程；启动进程/写首帧前先完成 PR5 `confirmReplayGuard()`，一旦拉起进程或写出首帧 `user` 严禁自动回退冷执行。每轮独立维护流状态、缓冲与 PR4 过程留痕并保持任务总超时 `deadline` 不变，过滤嵌套子代理帧。纠偏发一次 `control_request(interrupt)`，严格核对可乱序到达的 `control_response(request_id, success)` 与无真实失败证据的旧轮 `result(error_during_execution)` 后，才将中断窗口内同任务多条补充（上限 8 条、最多 5 次续接）按序标明边界合并为一次新 `user` 帧（不重复原业务指令），待确认新轮启动后才上报 `status: "started"`、`via: "interrupt_continue"`，界面诚实标明「已中断上一轮，正在按补充要求继续（不代表助手已采纳）。」；正常抢先完成、真实失败、缺确认/不匹配或取消均绝不盲发下一轮。
- **隔离、拒批与安全降级边界**：Codex 严格按 `activeThreadId` + `activeTurnId` 过滤事件，`commentary` 与 `reasoning` 绝不进入最终回执；服务端带 `id` 的权限/审批/追问/未知方法请求一律立即明确拒绝或返回 `-32601` 错误，无 `id` 通知绝不回包；`turn/steer` 绑定 `expectedTurnId` 仅确认匹配回包才上报 `steered`，冲突/已结束回 `too_late`，超时/断连回 `unknown`；两者取消/中止均协议优先、宽限 3 秒后按平台清理进程树（含 POSIX 孙进程组）并在退出确认后释放工作区锁。准备期（未调 `confirmReplayGuard`、未发 `turn/start` 或未拉起 Claude 双向进程且未写首帧）失败可安全降级回冷执行；一旦进入受保护执行，任何断线或协议错误严禁自动回退冷执行重跑。
