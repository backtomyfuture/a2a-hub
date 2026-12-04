# a2a-hub v2.0 架构设计

## 设计目标
从第一性原理重构多 Agent 编排中台，消灭传统双总线同步裂脑与复杂配置包袱，做到：
1. **单一协议栈**：所有端（Web 控制台、云端 Leader Agent、本地/远端 DeviceDaemon、独立 Worker 脚本）全部统一走清晰的 REST + 40s HTTP 长轮询协议，彻底移除底表透传与冗余状态镜像。
2. **真实关系型 SQLite 持久化**：使用 Node >= 24 内置 `node:sqlite` + WAL 模式，13 张表直接映射结构化列与索引，依托 `BEGIN IMMEDIATE` 事务保证状态迁移零竞态，且**仅在事务成功提交后**才唤醒长轮询与外部通知。
3. **无准入摩擦**：机主主动颁发的设备 / Agent Token 即刻生效（`enabled = 1`），无需二次去「待准入列表」审批；日常提供轻量级「启用 / 暂停」开关。
4. **DeviceDaemon 多路并发池**：本地 CLI（Claude Code / Codex / OpenCode / Gemini 等）默认支持 `maxConcurrent = 4` 并行调度不同工作区/任务（由本机 `config.json` 或 `--max-concurrent` 独立管控），同时对相同 `(context_id, worker_key)` 施加串行顺序锁，保护 CLI `--resume` 会话文件不发生并发损坏。
5. **严格的执行隔离与密码学审批边界**：
   - 任务请求参数若包含 `EXEC_CONTROL_KEYS`（如 `command`、`cwd`、`env`）立刻拒绝。
   - 当任务进入 `auth-required` 时，**唯有持有 Hub 私钥的机主（`owner`）**可通过控制台或 `ah present approve` 产出 Ed25519 签名；远端设备在启动高危命令前必须通过本地预置的 `hubPublicKey` 验签放行。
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

MCP 客户端走同一网关的 `/api/v1/mcp`（或本机 `ah mcp` stdio）。Leader 的 HTTP `GET /api/v1/threads`、单线程与单任务只读范围与 MCP 一致，不会因此放开文件上传或 workflow 启动。

HTTP 网关在 `src/server/http-server.mjs` 负责鉴权注入、Accept 矩阵、MCP 挂载与静态资源，REST 按域拆到 `src/server/routes/`。MCP 实现在 `src/core/mcp/`：声明式工具注册表同时派生 `tools/list` 与调用准入；线程只读脱敏由 `src/core/mcp/present.mjs` 作为 MCP 与 HTTP 的单一出口。

## SQLite 表（13）

表结构、迁移与门面类按职责拆在 `src/store/`，共享同一个 `hub.db`：

- `src/store/schema.mjs`：13 张表的 DDL、索引与版本迁移
- `src/store/serialize.mjs`：实体行序列化 / 反序列化纯函数
- `src/store/hub-store.mjs`：唯一 `HubStore` 门面（事务与 `afterCommit` 语义不变）
- `src/store/db.mjs`：薄入口，保持全部既有导出兼容


| 表 | 用途 |
| --- | --- |
| `meta` | 库级键值（schema 版本等） |
| `devices` | 电脑节点：平台、出站传输方式、并发上限、设备 Token 哈希 |
| `agents` | 总管 / 执行员：角色、平台模板、Webhook、Agent Token 哈希、所属电脑 |
| `tasks` | A2A 任务：`context_id`、`from_node`、目标 Agent、八态、回执、租约、序号 |
| `playbooks` | 协作场景模板（内置 + 自定义步骤） |
| `workflow_runs` | 一次多步协作流的进度、步骤状态与结论 |
| `messages` | 只追加的任务/线程消息；审批决定可带 Ed25519 签名 |
| `schedules` | 双模式定时（`hub` 中台派发 / `edge` 外部打卡） |
| `idempotency` | 写操作幂等键 |
| `watermarks` | 每个 `actor_id` 自己的增量水位（`last_seq`），互不改写 |
| `controllers` | 中台 MCP 控制出口凭证（`ah_ctl_`）：名称、Token 哈希、撤销时间；不进入助手名单 |
| `files` | 中转附件索引（本体在 `<configDir>/files/blobs`） |
| `file_links` | 文件与任务的多对多授权（扇出、追问、回执） |

## 多 Leader 读/写边界

- 每个 Leader 的水位只由自己的 `actor_id` 推进。`a2a_list_threads`、`a2a_get_thread`、`a2a_inspect` 不得写水位。
- 只读可见与发起方控制分开：Leader 可以看全局线程；回复、取消仍要求机主或 `from_node === actor.id`。
- 终态接力生成的新任务 `from_node` 是当前调用者；源任务状态、源发起人、源水位保持不变。线程级 `from_node` 始终是该线程最早的发起人。
- 他人发起的 `workflow_run` 在只读线程视图里只保留进度摘要（状态、步数、当前步名称、截断结论）。完整目标与步骤只有发起方、中台定时（仅限 Leader/控制端只读）和机主能看；`a2a_inspect(view="workflow")` 对他人非定时流程继续拒绝。
