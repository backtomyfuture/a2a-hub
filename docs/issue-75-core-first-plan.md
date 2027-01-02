# #75 实施计划｜先完善个人中台，再托管多个实例

2027-01-02 · A 与 B1、B2 在本地集成验收，B3 和 C 待实施 · [需求 #75](https://github.com/backtomyfuture/a2a-hub/issues/75) · [参考实现 #287](https://github.com/backtomyfuture/a2a-hub/pull/287)

> **2027-01-02 架构更新（Issue #310 Phase 3）**：迁移体验收敛为控制台在线迁移（`设置 → 数据迁移`）：新增 `FileStore` `exportHold`、`exportLiveHubToArchive()`、稳定外壳 + 可热替换内层运行时（`swapDatabaseAndReload`）、仅机主 `GET /api/v1/migration/status` / `POST /api/v1/migration/export` / `POST /api/v1/migration/import`、`POST /api/v1/schedules/enable-all`（「全部恢复」）与 `needs_reconnect` 恢复徽标；移除顶层 `ah export`、`ah verify-export`、`ah restore` CLI 命令，保留 `src/core/export.mjs` 与 `src/core/tar-gz.mjs` 作为可复用内部库。
>
> **2027-01-02 架构更新（Issue #310 Phase 1）**：根据真实使用反馈，产品收敛为信任 Hub 的单一控制面模型。已删除 `src/core/device-grants.mjs`、本机三档执行策略、本地单次确认与强制多工作区派单拦截（A2/A3 本机授权层下线，A1 配对暂留待 Phase 2 替换为一键接入）。新配对电脑自动发现并启用本机工具；工具 `enabled` 与二元 `approval_policy`（`never | always`）以 Hub 为单一真源并支持离线切换（本机 `workers.json` 规则仅作更严并集）；默认工作区根目录迁至 `~/a2a-workspace`（设备级设置 + 工具级覆盖，T3 无工作区沿用 `~/.t3/scratch`）；远程设备设置统一并入 `POST /api/v1/devices/:id/settings` 并默认常开；所有设备恢复原生 Codex/Claude/T3 通道与过程留痕。保留 A0/A3 执行前取消/`claim_token`/租约核验、`EXEC_CONTROL_KEYS` 拦截、独立设备凭据与撤权、A5 数据迁移、A6 资源/出站边界、B1/B2 多实例运行时以及云端宿主机隔离（无本机设备时隐藏 `/#local-node` 且 `/api/v1/worker-presets` 不探测宿主机文件系统）。

## 1. 交付目标与范围

一个人先在自部署中台接入家里和办公室的两台电脑。各自在本机选择工具、目录和审批方式。人离开电脑后，用户选择的 Leader 仍能发起协作、接收结果。需要机主审批时由机主决定。换成平台托管后，同样授权、同样任务应有相同结果。另一位用户可以使用相同设备名和助手名，两户互不可见。迁出后能在全新自部署环境恢复业务数据并重新连接设备。

先发布可独立使用的个人中台增强，再验收进程内双实例，最后接入平台账号。各阶段可以单独停下。首个内部试点就要覆盖电脑，不能用纯云助手首单代替。远端电脑升级后须用原设备 ID 重新配对并授权。本机中台只需授权。独立 Agent 的接入方式不变。

### 现有证据与取舍

- 对照主线 `225e0b6`、[PR 快照 2c7b1d1](https://github.com/backtomyfuture/a2a-hub/tree/2c7b1d190712fd2763e5c6ff45f05ada23241902) 和共同基点 `032dccc`。从共同基点计算，PR 改动 104 个文件，新增 44,521 行、删除 1,255 行。数字含测试与部署文件。本文以下 cloud/ 路径及 hosted 专属文件均指该快照。
- 保留 [原计划](https://github.com/backtomyfuture/a2a-hub/blob/2c7b1d19/docs/issue-75-implementation-plan.md) 的每户单独 SQLite、同仓独立云包、运行池与迁出方向。调整原先把电脑接入放在云助手试点之后的顺序。[原验收](https://github.com/backtomyfuture/a2a-hub/blob/2c7b1d19/docs/issue-75-acceptance.md) 可提供测试素材，拆分后须重跑。实机、真实客户端、异机恢复和目标机负载仍待验证。
- 不直接合并整包。固定快照作为提取来源，每个小 PR 从当时最新 main 建立，先移植对应测试，再提取实现。双方共同修改的 `src/templates/{en,index}.mjs`、`src/web/components/add-modal.js`、`src/web/i18n.js`、`tests/web-console.test.mjs` 按主线增量重做，保留 Pickle 与后续模板。另回归主线会话脱敏、人工等待态和负责人进度唤醒。每次提取登记原文件、目标 PR、测试、遗留差异，全部有归属后再决定关闭 #287。
- [配对开关](https://github.com/backtomyfuture/a2a-hub/blob/2c7b1d19/cloud/pair.mjs#L77-L79) 与 [会话输出](https://github.com/backtomyfuture/a2a-hub/blob/2c7b1d19/src/server/routes/public-auth.mjs#L54-L60)、[前端判断](https://github.com/backtomyfuture/a2a-hub/blob/2c7b1d19/src/web/state.js#L108-L115) 未贯通。只改默认值不能解决入口问题。[执行端](https://github.com/backtomyfuture/a2a-hub/blob/2c7b1d19/src/client/device-daemon.mjs#L4102-L4245) 对普通任务也等待本机确认。两项都要用真实链路验收。

### 按 [架构边界](boundaries.md#5-每次新增功能前的准入六问) 回答准入六问

| 问题 | 本方案的判断 |
|---|---|
| 真实场景 | 一人多机、异地派单、独立撤权、迁出自管 |
| 现有能力组合 | 复用 DeviceDaemon、workspace、审批、workflow、schedule 和 ah ui。补齐配对、授权和实例装配 |
| Agent 能完成什么 | Agent 负责选工具、规划和总结，不担任身份、授权或隔离的裁判 |
| Hub 必须保证什么 | 凭据单次兑换、机主审批、权限落地、任务租约、存储一致性与恢复 |
| 用户新增认知 | 仍从「接入助手 / 电脑」进入。首次只选电脑、工具和目录，高级选项折叠 |
| 长期维护 | 共用一套设备协议、执行器和测试。新增持久状态必须写明所有者、过期、升级与清理。根包保持 Node ≥24、零运行依赖 |

不做组织 RBAC、计费、第二套任务引擎、分布式调度或全面重写现有 CLI。只有平台需要的账号、全局配额分配、租户索引和运营备份留在 cloud/。

## 2. 先确定哪些行为必须一致

| 责任方 | 拥有的决定 | 禁止越界 |
|---|---|---|
| 个人中台 | 单机主、任务与审批、配对、设备目录、工作流、数据迁移、通用额度与出站检查 | 不认识平台账号表，不按租户改任务八态或给业务表补 tenant_id |
| 机主的电脑 | 最终允许的工具、命令、目录、权限上限、远程设置开关、离线停用 | 云端请求不能更改本地执行模板、扩大权限或代签本机确认 |
| 平台 | 身份映射、路由、实例生命周期、宿主机隔离、服务资源上限 | 不把服务器上的 CLI、文件、本机管理和回环登录暴露给租户。平台管理员不自动成为个人中台机主 |

区分平台宿主机与用户配对的电脑。前者始终禁止租户访问，后者按本机授权运行。独立数据库提供数据分隔，同进程仍共享故障域，运营方也控制服务端。信任平台是开放高权限远程执行的前提。若要求运营方也无法伪造任务，需另立端到端授权设计，在此之前保留本机确认或限制该能力。

**策略计算**：执行范围取工具实际能力、本机授权和服务端允许范围的交集。审批要求取各方要求的并集。服务端负责派前提示和拒绝，执行端在拉起或复用进程前重新检查。客户端只消费结果。旧设备需重新配对；无法核验当前认领和租约时停止执行并提示升级。禁止通过部署类型直接决定某个 CLI 是否可用。

| 本机预设（拟议） | 普通任务 | 写入及高风险 | 适用限制 |
|---|---|---|---|
| 严格 | 每轮本机确认 | 需要时另加机主审批 | 不确定是否信任服务端时使用 |
| 受限，推荐给新连接 | 授权范围内自动执行 | 写入或命中风险规则先经机主审批，超范围拒绝 | 只提供已有证据支持的限制能力 |
| 信任，须本机显式选择 | 沿用本地 Worker 策略 | 保留原审批要求与脚本规则 | 说明服务端信任风险，不由远程设置开启 |

预设只是配置快捷方式。旧设备保留 ID、备注和暂停状态，权限须重新授予。目录白名单约束工作路径，不等于操作系统文件隔离。Claude 禁工具模式不能算代码审查能力。无法证实沙箱行为的 CLI 不标注为受限可用，也不全局禁用。设备授权与当次任务审批分开，已有 auth-required 始终验证最新 request_id 的机主决定。

## 3. 分批实施清单

下列编号为计划序号。每行一个可独立审查的 PR，括号内为前置项。下表列出验收标准，实机放行需另行验证。每次只改所在行的职责，附中英文提示、测试和必要迁移说明。

### A. 先在自部署环境交付

| PR | 主线落点与 #287 取材 | 最小验收 | 失败时回退 |
|---|---|---|---|
| A0 基线（无） | 扩展 tests/device-daemon、device-settings、workspace、local-node-ui、web-console 相关测试。临时目录起真实 Hub、两个设备客户端和可记录调用次数的替身 Worker。记录旧版接入、审批、取消、续接与重启结果 | 两机同名 Worker 可区分，跨机交接只执行一次，旧配置升级前后内容相同。记录设备数、任务数和每轮调用次数 | 仅测试，可独立撤回 |
| A1 配对（A0） | 历史短码配对实现已在 Issue #310 Phase 2 演进为一次性接入码方案（`src/core/join-codes.mjs`、`src/server/routes/join-codes.mjs`、`src/cli/join.mjs`），统一使用 `~/.a2a-hub` 与 1-RTT 幂等兑换 | 签发默认 10 分钟到期、哈希落盘、断线同 `client_nonce` 幂等重试、首同步抹除重放密文、重名自动后缀、绑定 `target_device_id` 重连保留元数据并恢复启用 | 删除待兑码记录并重新生成 |
| A2 本机授权（A1） | 从 hosted-device-policy.mjs 提取本机授权、停用、撤权。复用 node-config.mjs、workspace.mjs、routes/local-node.mjs、local-node-panel.js。按中台和设备隔离配置，原子写入。先完成执行端拒绝与撤权，再开放授权 UI | 授权单个目录和工具，重启后保持。目录失效停止执行。离线暂停可恢复，永久撤权清凭据与会话，重连需重新授权。另一台电脑不受影响 | 停用新连接，保留限制性标记和旧配置备份。旧程序不能把受限配置当作全权限配置加载 |
| A3 统一执行（A2） | 在 device-daemon.mjs 原审批和工作区流程前合并授权检查，复用 isTaskApproved、claim_token、租约与本机确认。将 #287 的 Codex、Claude 限制做成按工具能力选择的模板。检查冷启动、热复用、恢复、纠偏和格式修复各路径 | 三档逐项验证。普通受限任务无需人在电脑旁，严格模式确认单次有效。授权变化先废弃旧进程和会话。Codex、Claude、T3 各验证原有模式，无法满足限制时明确拒绝。撤权中止在途执行，已产生的副作用不承诺回滚 | 关闭新授权执行并停池，旧设备等待重新配对。不可通过回退绕开审批 |
| A4 统一接入体验（A1–A3） | 历史短码配对 UI 已在 Issue #310 Phase 2 替换为 `src/web/components/add-modal.js` 的一键接入命令弹窗（macOS/Linux、Windows、AI 助手三页签，SSE + 2.5s 轮询两阶段状态与「派一个任务试试」CTA），非本机卡片与设备详情均提供「重新连接」入口 | 真实接口驱动签发/状态/重连，同源托管 `/install.sh` 与 `/install.ps1` | 停用相关入口并重新生成命令 |
| A5 数据迁移（A0） | 从 cloud/export.mjs、tar-gz.mjs、RESTORE.md 抽取单户快照、清单、校验和恢复。Issue #310 Phase 3 已升级为控制台在线导出/流式导入与运行时热重载，并移除顶层 `ah export` / `ah verify-export` / `ah restore` CLI 命令（保留 `src/core/export.mjs`、`src/core/tar-gz.mjs` 内部库） | 自部署→全新空自部署。核对任务、消息、附件哈希、工作流和定时。凭据、会话、审批链接和平台身份不随迁。恢复后设备/助手标为 `needs_reconnect`，定时默认停用，在途任务标为取消防重跑 | 原库保持可用，失败丢弃临时目录或自动回滚；切回前先停新实例，核对已发生写入 |
| A6 服务资源边界（A0） | 拆取 hosted-quota.mjs、hosted-policy.mjs，沿用 store/files.mjs、safe-https.mjs、notifier.mjs、webhooks.mjs 和 MCP Events。仅增加实际需要的限额和出站策略参数。额度分配留在平台 | 未配置时自部署行为一致。并发上传、分阶段写入、取消与清理账实相符。通知、事件、Webhook 都走指定策略，拒绝时返回可解释原因 | 自部署撤新配置。托管策略缺失时停止接流量，不得退到无限制 |

**A 阶段实现记录**（按依赖顺序叠放，逐层审查）

| 批次 | 代码与回归入口 | 保留的差异 |
|---|---|---|
| [A0 #300](https://github.com/backtomyfuture/a2a-hub/pull/300) | tests/core-first-a0*.test.mjs | 使用回环 Hub 与替身进程，不代表两台物理机实测 |
| [A1 #301](https://github.com/backtomyfuture/a2a-hub/pull/301) | （历史记录）原 `pair.mjs` 已在 #310 Phase 2 替换为 `src/core/join-codes.mjs`、`src/cli/join.mjs` | 统一一次性接入码与 `~/.a2a-hub` |
| [A2 #303](https://github.com/backtomyfuture/a2a-hub/pull/303) | src/core/device-grants.mjs | 最终授权保存在电脑上 |
| [A3 #304](https://github.com/backtomyfuture/a2a-hub/pull/304) | src/client/device-daemon.mjs | A0 取消待办已转成强制断言，真实 CLI 仍需实机验证 |
| [A4 #305](https://github.com/backtomyfuture/a2a-hub/pull/305) | （历史记录）原 `device-pair.js` 已在 #310 Phase 2 移除，改为一键接入命令弹窗 | 同源托管 `/install.sh` 与 `/install.ps1` |
| [A5 #306](https://github.com/backtomyfuture/a2a-hub/pull/306) | src/core/export.mjs、[迁移手册](data-migration.md) | 停写迁移，恢复后重新接入 |
| A6 | src/store/files.mjs、src/core/outbound-policy.mjs | 以单写者为边界，受限出站模式关闭飞书审批长连接 |

各批测试位于 tests/core-first-a*.test.mjs。平台账户、租户路由和跨实例配额分配仍由后续阶段负责。

**A 放行条件**：在无 cloud/ 依赖的根包上完成安装、两机协作、远程审批、单机撤权与迁移。A1–A3 期间新入口仅用于测试，A4 后才宣传可用。升级演练须验证旧设备凭据失效和原 ID 恢复。

**A0 异常基线与 A3 必修项**：在回环 Hub 依次认领、取消、直接执行已认领快照，终态保持 canceled，但替身 Worker 仍启动一次。此用例未经过常驻轮询，不能据此推断生产发生率。A3 必须在执行前核对取消状态和认领轮次，覆盖实际轮询、冷启动和复用路径，并将 core-first-a0-edge 测试中的待办改为强制断言。无法消除复核后至启动间的竞态，继续保留在途取消机制。

**重试统计口径**：普通 Worker 在进程中断、租约过期后可能按 max_retries 重排。每次验收分别统计任务、认领轮次、实际调用和已发生的副作用。按预算重排属于预期行为，同轮重复启动、取消后启动或重复提交外部副作用均阻止放量。不可安全重试的操作使用零重试或业务幂等键。

### B. 把个人中台变成可嵌入实例

| PR | 实施范围 | 最小验收 | 失败时回退 |
|---|---|---|---|
| B1 运行时拆分（A0，可先验证） | 沿用 startHubRuntime 和 createInProcessDeviceClient。提取 #287 的 HTTP 请求处理器，分离实例创建、监听、退出信号和关闭。bin/ah.mjs 继续拥有进程级职责 | 原 ah up、内嵌设备和独立 HTTP 行为一致。测试直接调用实例处理器，无需每户监听端口。重复关闭不抛错 | CLI 退回原装配路径 |
| B2 双实例（B1、A5、A6） | 每实例注入 configDir、环境白名单、存储、密钥、broker、定时器和服务策略。逐项查进程全局缓存与退出钩子。移植 hosted-runtime、hub-request-handler 和存储测试 | 同进程两户使用相同标识，验证任务、附件、全文检索、水位、OAuth、配对、SSE 互不串户。停 A 后 B 正常，A 的计时器、连接、文件句柄释放 | 关多实例入口，保留单实例运行 |
| B3 身份与宿主隔离（B2、A4） | 在 http-server、public-auth、auth-admin、OAuth 同意页和本机路由统一外部身份注入。沿用 owner、agent、device 权限。身份必须来自可信装配层。禁止宿主设备发现、回环直登和宿主设置 | 同一套接口测试分别使用本地机主和注入身份。机主审批、MCP 授权、撤销一致。租户无法管理平台宿主，已配对电脑仍可接单 | 关闭外部身份入口，托管请求拒绝访问，不能回落到宿主机主 |

**B 放行条件**：根包不导入 cloud/，不安装账号依赖。双实例跑完 A 的同一套任务用例，所有行为差异登记原因。新增部署判断限于入口装配、身份与平台边界，设备执行、业务页面和任务状态机不新增按部署名切换的分支。

### C. 增加多租户职责

| PR | 从 #287 提取的代码与调整 | 最小验收 | 失败时回退 |
|---|---|---|---|
| C1 账号与路由（B3） | cloud/auth、db、tenants、sso、server、security、web 和独立包。平台库只管理账号、租户映射和生命周期。先用固定常驻实例，显式关闭公开注册 | 两户开通、登录、退出、再次登录、MCP OAuth。跨户请求拒绝，退出后不自动重新登录。根包打包无云依赖 | 暂停新开通，保留已有数据，回退兼容服务 |
| C2 统一接入（C1） | 云端配对地址只解析租户并调用 A1。电脑使用短码，助手按协议和角色接入。将平台允许范围注入 A4。门户只管理账号和进入个人中台 | 两户各两台电脑，含同名设备。真实会话打开向导，不同 Leader 分别派单、MCP 查询、跨电脑协作、撤销一台，其余三台继续工作 | 停止新配对，可分别撤销已配对凭据，不影响既有任务查询 |
| C3 生命周期（C1、B2） | cloud/tenant-pool、wake-index、data-store。先常驻再启用回收。覆盖 Cron、Edge 漏报、事件队列、租约、审批、负责人截止和 pending_advance。区分连接驻留与实际执行 | 5 户 5 槽与 5 户 4 槽对照，记录长轮询与 SSE 占用、到期延迟、重复派单、重启恢复和内存。无可回收槽时明确限流 | 关闭自动卸载，限制开通量至常驻容量。索引可从各户数据重建 |
| C4 迁出与恢复（C1、A5） | cloud/export 仅封装身份与下载，backup、RESTORE 管平台加密备份、删除账本和恢复。复用 A5 格式，先开放迁出，迁入只对新空户试验 | 托管→自部署→空测试户。异机恢复后已撤权凭据仍无效，已删除户不复活，定时不重复执行。恢复失败原实例可用 | 暂停导入与删除，保留只读导出；恢复时先隔离、核对账本，再接流量 |
| C5 内测与发布（C2–C4） | 提取 cloud/deploy 和独立 CI。验证正式域名、邮件、授权回调、真实客户端和目标机。按邀请小批开通，自动卸载与公开注册分别放量 | 下方验收表全部通过，完成 24 小时目标机观察和一次退版演练。记录制品版本、数据库兼容范围与负责人 | 停开新户、关回收、按户隔离。仅在数据库兼容时退制品，否则先在隔离目录恢复核验 |

## 4. 验收与发布记录

| 场景 | 操作与判定 |
|---|---|
| 首次使用 | 新用户从登录到首个真实回执，记录步骤数、耗时、失败点、是否需要人工编辑配置。分别测自部署和托管，不把模拟客户端计作实机 |
| 离家协作 | 两台物理电脑，同名工具、不同目录。任选支持派单的 Leader 发起 A 处理→B 审阅，使用交接附件。普通授权任务本机确认次数为 0，预期两步各执行一次。另测关网页定时触发 |
| 权限矩阵 | 普通、写入、风险、超范围、取消、断网、过期、重试逐档测。记录实际执行次数、审批方和状态。未授权执行为 0。旧版客户端和旧服务端分别测试 |
| 实机兼容 | macOS 先跑 Codex、Claude Code 和 T3，Linux、Windows 分别验证安装、配对、停用、撤权。每项标明工具版本、支持档位与未测项，未验证平台不宣称支持 |
| 隔离与恢复 | 两户同名资源，停用一户、重启服务、撤销一台设备、恢复备份；另一户任务完整。跨户可见记录、重复副作用、撤权后新执行均为 0 |
| 容量 | 分别记录注册户数、驻留户数、在线设备、长连接、任务样本量、RSS、磁盘、接单与到期延迟 p50/p95。先测同机常驻基线，再决定回收阈值。没有目标机数据前不承诺容量 |

每个 PR 记录基点、变更范围、升级与退版路径、真实/模拟环境、通过数/总数、跳过与失败原因。出现跨户数据、越权、丢任务、重复执行或不可恢复数据时停止放量。测试用独立临时目录，不读取个人真实配置。

根包每批执行，A0 先运行第一组建立基线。

```sh
node --test tests/device-daemon.test.mjs tests/device-settings.test.mjs tests/workspace.test.mjs tests/local-node-ui.test.mjs tests/web-console.test.mjs
node scripts/check-docs.mjs
npm test
npm pack --dry-run --json
git diff --check
```

C1 起追加云包检查，C3 起追加两条容量对照。以下命令依赖尚未提取的云端文件。

```sh
npm --prefix cloud ci
npm --prefix cloud run check
npm --prefix cloud test
node cloud/scripts/bench-tenants.mjs --tenants 5 --max-hot 5 --require-pool
node cloud/scripts/bench-tenants.mjs --tenants 5 --max-hot 4 --require-pool
```

## 5. 排期与第一批交付

按一名熟悉仓库的工程师估算，A0–A4 约 9–15 人日，A5–A6 约 4–7 人日，B 约 5–8 人日，C 约 9–15 人日，合计 27–45 人日。估算假设可复用现有测试和云端模块，不含外部审核、等待实机、24 小时观察和试点反馈。A0 后按实际回归成本重估，A3 后按 CLI 支持矩阵再估。

优先顺序为 A0 → A1 → A2 → A3 → A4。资源允许时 A5、A6 和 B1 可在 A0 后独立验证，B2 等它们完成，B3 等 A4。C1 后 C2、C3、C4 可独立推进。第一批演示到 A4 为止，展示两台电脑接入、无人值守首单、远程审批和单机撤权。若这条路径仍需逐次回到电脑前，先修正设备策略再推进托管试点。
