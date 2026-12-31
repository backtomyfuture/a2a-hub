# a2a-hub 托管云部署、升级与恢复手册（PR11）

本目录提供 `a2a-hub` 个人中台托管云（`cloud/server.mjs`）的最小权限生产模板与运维手册。

> **试点默认安全边界**：部署样例默认关闭新注册（`CLOUD_SIGNUP_ENABLED=0`）、关闭托管出站（`CLOUD_ALLOW_OUTBOUND=0`）、关闭自动回收（`CLOUD_AUTO_UNLOAD=0`）、关闭个人电脑/本地设备配对（`AH_CLOUD_ENABLE_DEVICES=0`）。仅在对应验收完成后再逐项显式放开。

---

## 1. 目录清单

| 文件 | 用途 |
| --- | --- |
| [Caddyfile](Caddyfile) | Cloudflare DNS-01 主站（`app.example.com`）+ 单层租户通配（`*.hub.example.com`）证书、来源头重建、SSE/40s 长轮询无缓冲转发、不记 URI/敏感头日志，且不覆盖门户 HTML 的 `Referrer-Policy` |
| [a2a-hub-cloud.service](a2a-hub-cloud.service) | 最小权限 systemd 服务（`StartLimit*` 位于 `[Unit]`、`a2a-cloud` 非特权用户、`ProtectSystem=strict`、直接 `/usr/bin/flock -n -F` 持锁防双开、无 `bash -c`、`SIGTERM` 优雅排空） |
| [cloud.env.example](cloud.env.example) | Node 服务端脱敏环境变量样例，变量名与 `cloud/server.mjs` 的 `loadCloudConfigFromEnv` 及 `cloud/pair.mjs` 完全对齐；不含任何活动占位密钥或虚假登录提供方，默认使用 `<CLOUD_DATA_DIR>/platform.secret` 自动生成密钥并关闭全部试点高风险开关 |
| [caddy.env.example](caddy.env.example) | Caddy 独占环境样例（`CLOUD_PORTAL_HOST`、`CLOUD_TENANT_BASE_DOMAIN`、`CLOUD_LISTEN`、`ACME_EMAIL` 及默认注释的 `CLOUDFLARE_API_TOKEN`），不含活动占位凭据，与 Node 进程完全隔离 |
| [deploy.sh](deploy.sh) | 不可变制品部署（支持目录或 `.tar.gz`，自动兼容单顶层包装目录与仓库根布局并校验 `package.json`/`src/`/`cloud/` 必要文件）、匹配真实数据布局的本地明文升级前快照、原子软链切换、带显式主站 `Host` 的 `http.request` 健康检查，以及默认失败停服 / 显式 `--schema-compatible` 才自动降级的安全护栏 |

---

## 2. 试点基线配置、预算与容量声明

- **试验起点**：GCP `us-west1`、`e2-micro`（1 GiB RAM）、30 GiB Standard Persistent Disk、Standard 网络层。
- **域名与证书**：固定主站 `app.example.com`（`CLOUD_PORTAL_HOST`）与单层租户通配 `*.hub.example.com`（`CLOUD_TENANT_BASE_DOMAIN`），Cloudflare **仅 DNS（灰云）**，使用 DNS-01 签发证书。部署时必须实测续签、SSE 推送、40 秒长轮询、断线重连与 10 MiB 附件上传。
- **价格与预算核查**：部署前须现场核实目标账号的真实 GCP 单价、免费额度适用区域与出口计费规则。**9 美元预算仅作为账单告警阈值，不是硬熔断**；须同时配置：
  - 每日邮件发信预算与存量用户保留配额（`CLOUD_EMAIL_DAILY_BUDGET`、`CLOUD_EMAIL_EXISTING_RESERVE`）；
  - 出口流量告警与宿主机磁盘告警；
  - 宿主机最低可用盘与租户存储硬限由 `src/store/hosted-quota.mjs` 代码内置强制执行（单文件 10 MiB、单户 100 MiB、3 天保留期、宿主机低于 1.5 GiB 可用盘拒绝新附件并返回 `507`）。
- **磁盘空间诚实核算**：30 GiB 磁盘同时承载操作系统、systemd/Caddy 日志、SQLite WAL、临时导出文件、升级迁移缓冲与本地升级前快照。**不能承诺在 30 GiB 磁盘上为 300 户各预留 100 MiB**；可开放名额必须按目标机实测结果与可用盘余量收敛。
- **上线前信息披露清单**：准备主站域名、Google OAuth 回调（仅主站 `https://app.example.com/api/auth/callback/google`）、Resend 已验证发信域、异机加密备份目标与独立密钥保管、预算告警、应急联系人，并在用户侧写明平台可见范围、外部助手接收范围、可用地区、数据保留/删除期限与共享进程故障域说明。

---

## 3. 首次安装（Ubuntu / Debian 示例）

1. **安装运行环境**：
   - 安装官方 Node.js 24 LTS（固定补丁版本并记录 `node -v`）。
   - 安装带 `github.com/caddy-dns/cloudflare` 插件的 Caddy v2。
2. **创建隔离账号与目录**：
   ```bash
   sudo useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin a2a-cloud
   sudo mkdir -p /opt/a2a-hub/releases /etc/a2a-hub-cloud /var/lib/a2a-hub-cloud /var/backups/a2a-hub-cloud /var/log/caddy
   sudo chown a2a-cloud:a2a-cloud /var/lib/a2a-hub-cloud
   sudo chmod 0700 /var/lib/a2a-hub-cloud
   sudo chown caddy:caddy /var/log/caddy
   ```
3. **配置脱敏隔离的环境变量**：
   - **Node 侧**：仅首次安装时复制 `cloud.env.example` 到 `/etc/a2a-hub-cloud/cloud.env`（**已有现网环境文件切勿直接覆盖**），权限设为 `0600`、属主 `a2a-cloud:a2a-cloud`：
     - 按真实域名设置 `CLOUD_PORTAL_HOST` / `CLOUD_TENANT_BASE_DOMAIN`，保留 `CLOUD_DATA_DIR=/var/lib/a2a-hub-cloud`、`CLOUD_LISTEN=127.0.0.1:8788`、`CLOUD_TRUST_PROXY=1` 与试点默认关闭项（`CLOUD_SIGNUP_ENABLED=0`、`CLOUD_ALLOW_OUTBOUND=0`、`CLOUD_AUTO_UNLOAD=0`、`AH_CLOUD_ENABLE_DEVICES=0`）。
     - **`platform.secret` 自动生成与已有显式密钥保护**：样例默认不设置 `CLOUD_PLATFORM_SECRET`（也不含占位值），首次启动会自动随机生成 64 位十六进制密钥并持久化到 `<CLOUD_DATA_DIR>/platform.secret`（权限 `0600`）。**跨机迁移或整机灾备恢复时必须单独分权保管并迁移 `platform.secret`**（`cloud/backup.mjs` 不打包该文件）。若线上已显式配置 `CLOUD_PLATFORM_SECRET`（≥32 字符）或兼容别名 `BETTER_AUTH_SECRET`，服务端会优先使用且不会被 `platform.secret` 覆盖；同步模板或升级配置时切勿覆盖或清空既有密钥。
     - **登录提供方按需启用**：样例默认注释 `GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`、`RESEND_API_KEY`、`CLOUD_EMAIL_FROM`，使未填写时 `providers.google=false`、`providers.email_otp=false`；完成对应域与回调验收后再取消注释并填入真实凭据。
     - **空值环境边界**：不要省略或留空核心变量与数值变量。若在空环境中运行 `loadCloudConfigFromEnv({})`，服务端会回退到 `CLOUD_SIGNUP_ENABLED=false`、`CLOUD_LISTEN=127.0.0.1:8790`、`CLOUD_PORTAL_HOST=hub.localhost`、`CLOUD_DATA_DIR=<cwd>/.cloud-data`（在 systemd `ProtectSystem=strict` + `ReadOnlyPaths=/opt/a2a-hub` 下会因只读失败）；且把数值项写成空值 `KEY=` 时，JavaScript `Number("")` 会将其解析为 `0`。
   - **Caddy 侧**：仅首次安装时复制 `caddy.env.example` 到 `/etc/caddy/caddy.env`（已有现网配置切勿覆盖），对齐 `CLOUD_PORTAL_HOST`、`CLOUD_TENANT_BASE_DOMAIN`、`CLOUD_LISTEN` 与 `ACME_EMAIL`，取消注释 `CLOUDFLARE_API_TOKEN` 并填入仅具备目标域名 `Zone:DNS:Edit` 权限的真实 Token，权限设为 `0600`、属主 `caddy:caddy`；通过 systemd drop-in 为 `caddy.service` 注入 `EnvironmentFile=/etc/caddy/caddy.env`。
4. **安装服务与反代配置**：
   - 将 `Caddyfile` 放到 `/etc/caddy/Caddyfile`，执行 `sudo caddy validate --config /etc/caddy/Caddyfile` 后重载。
   - 将 `a2a-hub-cloud.service` 放到 `/etc/systemd/system/a2a-hub-cloud.service`，执行 `sudo systemctl daemon-reload && sudo systemctl enable a2a-hub-cloud.service`。
5. **构建并部署固定制品**：
   - 从受控 Git 提交打包不可变 `.tar.gz`（推荐 `git archive`，天然带单顶层包装目录并排除 `.cloud-data/`、`*.secret`、`*.db` 与 `cloud/node_modules/`）：
     ```bash
     RELEASE_ID="20261230-$(git rev-parse --short HEAD)"
     git archive --format=tar.gz --prefix="a2a-hub-${RELEASE_ID}/" HEAD -o "/tmp/a2a-hub-${RELEASE_ID}.tar.gz"
     sudo bash cloud/deploy/deploy.sh deploy "/tmp/a2a-hub-${RELEASE_ID}.tar.gz" "${RELEASE_ID}"
     ```
   - **制品与发布目录布局**：`deploy.sh deploy` 支持目录或 `.tar.gz`（自动识别单顶层包装目录或仓库根布局），解压后目标目录 `/opt/a2a-hub/releases/<release-id>/` 必须包含：
     ```text
     /opt/a2a-hub/
       current -> /opt/a2a-hub/releases/<release-id>
       previous -> /opt/a2a-hub/releases/<prev-release-id>
       releases/<release-id>/
         package.json          # 根包声明（"type": "module"，dependencies: {}）
         src/                  # 主仓运行时、受管配额与 Web 静态资源
         cloud/
           server.mjs          # systemd ExecStart 入口
           package.json        # 唯一锁版依赖 better-auth
           package-lock.json   # npm ci 锁文件
           node_modules/       # 由 deploy.sh 通过 npm --prefix .../cloud ci --omit=dev 安装
     ```
   - 制品中禁止夹带 `.cloud-data/`、`platform.secret`、`cloud.env`、`caddy.env` 等运行期数据或凭据，`deploy.sh` 校验失败时会自动清理暂存/不完整发布目录并中止。

### 上线前目标机必验清单

- [ ] 主站（`app.example.com`）与任意单层租户子域（`<slug>.hub.example.com`）HTTPS 证书生效，且 `caddy reload` / DNS-01 续签演练通过。
- [ ] `ss -tlnp` 确认 Node 仅监听 `127.0.0.1:8788`，公网仅暴露 Caddy 80/443。
- [ ] 检查 `/var/log/caddy/a2a-hub-cloud.log`：请求带查询串、`Cookie`、`Authorization`、`Referer`、`Origin`、`/approve/<secret>`、`/api/v1/hooks/<secret>` 时，日志中**不包含任何 `uri` / `raw_uri` / `orig_uri` / `uri_query` 字段及上述敏感请求/响应头**。
- [ ] 检查门户首页响应头：Caddy 未把门户 HTML 的 `Referrer-Policy` 覆盖为 `no-referrer`，跨子域 SSO 表单提交携带正确主站 `Origin`。
- [ ] 验证 SSE 实时推送无缓冲、40 秒长轮询不断连、断线重连正常、10 MiB 以内上传成功、超限返回 `413`。
- [ ] 验证试点关闭项生效：`CLOUD_SIGNUP_ENABLED=0`、`CLOUD_ALLOW_OUTBOUND=0`、`CLOUD_AUTO_UNLOAD=0`、`AH_CLOUD_ENABLE_DEVICES=0`。
- [ ] 验证双开拦截：服务运行中手动试启第二个 `flock -n -F /var/lib/a2a-hub-cloud/cloud.lock ...` 进程，立即非零失败退出。

---

## 4. 升级流程与失败停服 / 回退演练

### 标准升级顺序

1. 先完成异机加密灾备（`node cloud/backup.mjs backup`）并核验 `node cloud/backup.mjs verify`，同时确保 `platform.secret`、`/etc/a2a-hub-cloud/cloud.env` 与独立撤销/删除台账已在异机分权留存。
2. 先在内部空户与历史户环境验证目标制品（含 Schema 迁移与冷启动）。
3. 正式机使用 `deploy.sh deploy <artifact> <release-id>`：脚本先做本机升级前快照，再原子切换 `current` 并重启服务，通过 `node:http` `http.request` 向 `CLOUD_LISTEN` 显式发送 `Host: ${CLOUD_PORTAL_HOST}` 检查 `/api/cloud/health`。
4. 优雅停机语义：`SIGTERM` 直接送达 `node`（`flock -n -F` 无子壳、无额外 fork），服务停止接收新流量与新任务，逐户排空活跃请求并刷盘更新 `tenant_wake_index`；若超过 45 秒未完成排空，进程强制结束并在平台库保留 `dirty=1`，重启时自动对账。

### 三类故障处置规则

1. **新版本健康检查失败（默认停服，不盲目降级）**：
   - `deploy.sh deploy` 默认**不自动降级**；健康检查失败后立即执行 `systemctl stop a2a-hub-cloud.service` 保护数据并报错退出。
   - 仅当本次升级明确不含不可逆数据库变更、并在部署时显式声明 `--schema-compatible`（`deploy.sh deploy <artifact> <release-id> --schema-compatible`）时，脚本才会自动切回 `previous` 并重启验证；若回退后健康检查仍失败，同样立即停服。
   - 手工回退同样必须显式确认兼容：
     ```bash
     sudo bash cloud/deploy/deploy.sh rollback --schema-compatible
     ```
2. **新版本引入不兼容数据库变更**：
   - **严禁直接回退旧版二进制**。
   - 保持服务停止（或先置 `CLOUD_SIGNUP_ENABLED=0` 并摘除公网流量）-> 保留当前数据目录为只读隔离副本 -> 核对升级窗口内的新增写入 -> 从升级前一致性快照或异机加密灾备恢复并启动旧版验证。
3. **单租户数据库损坏**：
   - 不得重启或回滚整机影响其他租户。
   - 先冻结受损单户 -> 隔离其 `tenants/<id>/` 目录 -> 从最近加密灾备（`node cloud/backup.mjs restore-tenant`）恢复该单户 `hub.db`、`server.secret` 与 `files/blobs` -> 对账未完成任务与撤销记录后解冻恢复。

---

## 5. 备份边界与加密灾备恢复（目标 RPO ≤ 24h，RTO ≤ 4h）

必须明确区分两类备份各自覆盖和**未覆盖**的范围：

1. **`deploy.sh backup`（本地明文升级前快照，权限 `0700`/`0600`）**：
   - **已覆盖**：匹配真实运行布局的 `platform.db`（`VACUUM INTO` / 回退 `node:sqlite backup`）、`platform.secret`（若存在）、撤销/删除台账（若存在：`tenants/.tombstones/tombstones.jsonl`、`tombstones.jsonl` 及可选 `CLOUD_TOMBSTONE_LEDGER` 存为 `external-tombstones.jsonl`）、全部非隐藏目录 `tenants/<id>/` 下的 `hub.db`（一致性快照）、`server.secret`、`config.json`、`app.env` 与全量 `files/blobs/`（按磁盘现状原样复制，不按过期时间或删除态过滤），以及快照摘要 `manifest.json`。
   - **未覆盖**：**未加密**、**不会传至异机**，且不复制 `ENV_FILE`（默认 `/etc/a2a-hub-cloud/cloud.env`）、`/etc/caddy/caddy.env`、`/etc/caddy/Caddyfile`、`/etc/systemd/system/a2a-hub-cloud.service`、瞬态目录 `tenants/.exports/`、`cloud.lock`、`*.db-wal` / `*.db-shm`（WAL 已合并进一致性快照）与灾备主密钥 KEK。
2. **`node cloud/backup.mjs`（异机加密灾备，详细步骤见 [../RESTORE.md](../RESTORE.md)）**：
   - **已覆盖**：信封加密（独立 KEK + 每备份随机 DEK + 分块 AES-256-GCM）的 `platform.db`（`platform.db.enc`）、加密内层清单 `inventory.json.enc`、防篡改外层清单 `backup-manifest.json`，以及所有非 `deleting`/`deleted` 且未命中墓碑账本的租户的 `hub.db`、每户受控文件（`server.secret` / `config.json` / `app.env`）与**有效附件**（截至快照时刻未过期或受活跃协作流保护的 `files/blobs/`）。
   - **未覆盖（须独立分权保管，并在异机恢复时补齐）**：主密钥 KEK、`<CLOUD_DATA_DIR>/platform.secret`（默认自动生成持久化在数据目录中，**但 `cloud/backup.mjs` 不会将其打入加密备份**；跨机迁移或整机恢复时必须单独保管并恢复，或继续使用既有显式 `CLOUD_PLATFORM_SECRET`）、`/etc/a2a-hub-cloud/cloud.env`（含显式密钥 / OAuth / Resend 凭据）、`/etc/caddy/caddy.env`（含 `CLOUDFLARE_API_TOKEN`）、持续异地同步的独立 `tombstones.jsonl` 账本（默认位于 `<CLOUD_DATA_DIR>/tenants/.tombstones/tombstones.jsonl`；`backup.mjs` 仅读取其跳过已删租户，恢复时必须通过 `--tombstone-ledger` 从外部传入），以及瞬态 `tenants/.exports/` 与已过期且未受协作流保护的附件。

---

## 6. 监控、隐私与放量纪律

- **对外/常规日志最小化**：Caddy 访问日志不记录 URI、查询串与敏感头；应用日志只记录匿名流程耗时与失败类别，严禁记录令牌、Cookie、请求体、任务正文与文件内容。
- **内部观测指标**：租户驻留原因分布、占槽等待耗时、定时到期延迟（P99 ≤ 30s）、活跃长轮询/SSE 连接数、事件循环延迟（P99 < 100ms）、热 API 延迟（P95 < 300ms）、冷启动延迟（P95 < 2s）、磁盘剩余空间、内存/换页、发信消耗、出口流量与最近备份时间。
- **运维权限收敛**：仅运维身份可冻结单户或置 `CLOUD_SIGNUP_ENABLED=0` 暂停新开户，**不提供任何冒充机主登录租户控制台的后门**。
- **分阶段放量**：
  1. 内部 2 户功能与异常退出演练通过；
  2. 在目标机使用 `node cloud/scripts/bench-tenants.mjs --require-pool` 复现候选容量与 24 小时稳定测试（本机指标不代表生产容量）；
  3. 开放首批 5 户（名额满明确返回等待状态），持续观察 7 天，且期间至少完成 1 次部署重启演练与 1 次备份恢复演练；
  4. 按用户体验观察修复最大卡点后，再按目标机实测安全容量逐级放量。
- **立即停放量条件**：出现任何串户、越权执行、静默漏单、密钥外泄或无法恢复，立即置 `CLOUD_SIGNUP_ENABLED=0` 并停受影响入口，保留脱敏证据并撤销受影响凭据，禁止以削弱安全边界换取容量。
