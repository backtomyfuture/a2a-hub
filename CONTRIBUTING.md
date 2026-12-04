# Contributing

感谢你考虑为 a2a-hub 做贡献。这个项目的第一性原理是：**简单易用，让没有技术基础的人也能方便地把多个助手派上任务**。实现上坚持 Node >= 24 ESM、零运行时依赖（`package.json` 的 `dependencies` 必须保持 `{}`），以及 A2A 八态、指令/数据分离、机主专属审批放行与按 `actor_id` 隔离的水位。

## 仓库结构速览

- `bin/ah.mjs`：CLI 入口（仅 `ah`），分发 `up`、`join`、`setup`、`daemon`、`expose`、`service`、`doctor`、`update` 以及任务 / 审批 / 收件箱等命令。
- `src/core/`：状态机、MCP、OAuth 2.1、定时、协作流、统一密钥与审批链接、配置与运行时。
- `src/server/`：鉴权（`auth.mjs`）、HTTP 网关、OAuth 与审批页。
- `src/store/`：`HubStore`（`node:sqlite` + WAL，14 张表）与文件中转。
- `src/cli/`：安装初始化、自启、自更新、公网暴露与 `doctor`。
- `src/client/`：`DeviceDaemon`、`AgentDaemon`、网关客户端与收件箱。
- `src/web/`：零构建 Web 控制台（`首页概览`、`Agent 与电脑`、`任务记录`、`定时任务`）。
- `src/templates/`：14 套云端 / 桌面端单轨接入模板（`src/core/templates.mjs` 只是兼容重导出）。
- `docs/`：架构、配置、A2A 规范、生态清单与社区部署参考。**`docs/standard.md` 是协议标准**；实现与标准冲突时先改标准、再改实现，并在 `CHANGELOG.md` 记一笔。
- `tests/`：内置 `node:test` 测试（不要加 Jest / Mocha / Vitest，也不要加 `devDependencies`）。
- `scripts/check-docs.mjs`：零依赖守门脚本（依赖红线、语法检查、文档路径与徽章数字）。

这里没有 `src/hub/`、`src/kernel.mjs`、`schema/` 或 `package-lock.json`，也不再使用 `ah daemon --role node|hub`。

## 两条核心治理规矩

1. **新能力先以模板或配置验证，成立后再升格为内核引擎。** 不要一上来就把尚未跑通的编排子系统写进 `src/core/`。这是从 Herdr / LoopForge（建完又从主干删除）里留下的教训：先在 `src/templates/` 或现有任务/场景模型上证明需求，再讨论是否值得成为引擎。
2. **自启 / 自更新是高风险冻结区。** `src/cli/service.mjs`、`src/cli/self-restart.mjs`、`src/cli/update.mjs`、`src/cli/doctor.mjs` 负责「装服务、保活、更新时别杀自己」。非必要不要顺手改这些文件；如果必须改，PR 里要附带针对性验证（至少覆盖你改动的平台路径，相关测试在 `tests/self-restart.test.mjs` 等），不要只靠一次 `npm test` 的绿当作跨 OS 行为已经证明。

## 改动纪律

- **改了网关、状态机、MCP、守护进程或控制台行为**：先跑 `node scripts/check-docs.mjs`，再跑 `npm test`。有条件时用 `ah doctor` 对示例配置与真实配置各看一遍。
- **零依赖红线**：禁止向 `package.json` 的 `dependencies` 或 `devDependencies` 加入外部包。新代码只用 Node 内置模块。
- **凭据红线**：任何真实 API Token（`AH_API_TOKEN`、`ah_owner_` / `ah_dev_` / `ah_ag_` / `ah_oa_`）、Webhook 地址、服务器密钥（`server.secret`）都不得进仓库；示例一律用占位符，真实值走 `0600` 权限的 `app.env`（已 gitignore）。
- **提交信息**：一行说清动了什么、为什么。版本发布时同步 bump `package.json` 与 `src/core/config.mjs` 的 `DAEMON_VERSION`，并在 `CHANGELOG.md` 的 `[Unreleased]` 之上增加版本条目。本仓库不使用 `package-lock.json`。

## 测试

- 怎么跑：在仓库根目录执行 `node scripts/check-docs.mjs` 与 `npm test`。测试脚本是 `node --test tests/*.test.mjs`（由 POSIX shell 展开文件列表）。只用 `node:test` 和 `node:assert`。
- 隔离红线：测试不准连接真实外部服务，不准读 `~/.a2a-hub`，不准依赖环境变量里的真实凭据。状态写在 `os.tmpdir()` 的临时目录里，用例结束要删掉。测试不准留下子进程；会拉起的命令用 `node -e`，并等它退出。
- 新功能随带测试：行为变化要带上对应的 `tests/*.test.mjs`。每条测试用注释写明它守的红线。生产代码只为了可注入增加 export，或极小的依赖注入。
- 控制台测试尽量断言界面行为（渲染后的 DOM 状态），不要堆容易因文案微调而误红的纯字符串包含。

## 设计问题去哪讨论

先读 `docs/architecture.md` 的核心决策——多数「为什么不这样做」都在那里有答案；新提案请开 issue 说明场景与代价。
