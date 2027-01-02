# 控制台在线数据迁移 / Console Online Data Migration

自 Issue #310 Phase 3 起，数据迁移统一在 Web 控制台「设置 → 数据迁移」完成；旧版顶层 CLI 子命令（`ah export`、`ah verify-export`、`ah restore`）已移除，底层内核保留在 `src/core/export.mjs` 与 `src/core/tar-gz.mjs` 供控制台接口与云端运维复用。

## 在线导出（无需停机）

1. 以机主身份打开源中台控制台，进入右上角 **「设置 → 数据迁移」** 点击 **「导出数据」**（调用 `POST /api/v1/migration/export`）。
2. 导出采用 WAL 安全的 SQLite Backup API 在线生成一致性快照，仅在快照与附件固定（`hardlink` / copy）窗口内通过 `FileStore` 引用计数 `exportHold` 暂停过期清理并延迟物理删除；脱敏清理、哈希校验与 `.tar.gz` 流式打包全部在临时目录离线完成，不中断正常业务。
3. 导出范围仅包含业务数据（任务、消息、协作流、定时配置、有效附件与重建后的 FTS5 索引），**不含任何凭据或密钥**，因此用于迁移而非完整备份。用户自行写入的任务正文、消息、回执与附件仍可能含敏感信息，请妥善保管。

## 在线导入与热重载

1. 启动全新的空目标中台（尚未存在任务、定时、协作流、附件、远端电脑或独立助手；仅含本机自动创建的 `hubDeviceId` 与其本机工具时允许导入）。
2. 进入 **「设置 → 数据迁移」**，通过 `GET /api/v1/migration/status` 确认可导入状态后选择 `.tar.gz` 迁移包并确认上传（流式落盘至临时目录，上限 512 MiB / 50,000 条目）。
3. 校验会在临时目录完成 `manifest.json`、`SHA256SUMS`、SQLite 完整性、Schema 版本、附件哈希、脱敏不变量与云端配额检查（`AH_FILE_QUOTA_BYTES`）。任意校验失败均直接返回错误并保持现网库零改动。
4. 校验通过后，内层运行时执行 `swapDatabaseAndReload()`：优雅停掉旧内层服务（不关闭外层 HTTP 端口，也不改写 `app.env`、`config.json`、`workers.json`、`server.secret`、`approval_key.pem`、`t3-mcp-auth.json`、`hub_runtime.json`），将新 `hub.db` 与 `files/blobs` 原子切换并重启内层运行时；若切换或启动异常自动回滚至原库。
5. 切换期间其他请求短暂返回 `503 hub_reloading`，机主当前登录 Cookie 与口令保持有效。

## 迁移后恢复步骤

1. **先确认旧中台已停止**，避免新旧实例同时执行相同定时任务。
2. 在 **「助手与电脑」** 中，凭据已清空的远端电脑会显示 **「待重新连接」** 徽标；打开卡片或详情点击 **「重新连接」** 生成一次性接入命令（10 分钟有效）并在该电脑终端执行。重连保留原名称、简介与备注，轮换设备凭据并恢复启用。
3. 若导入库包含与当前本机 `hubDeviceId` 同名的设备，本机运行时会在启动时自动将其恢复为启用态；其他远端电脑仍保持待重连。
4. 独立/云端助手会显示 **「待重新连接」**，请在详情抽屉中重新完成 MCP OAuth 授权或重设访问令牌。
5. 核对被暂停的在途任务、协作流、HTTP 前置检查密钥与事件触发令牌后，在 **「自动化」** 页点击 **「全部恢复」**（`POST /api/v1/schedules/enable-all`，跳过无频率仅打卡的 Edge 条目，并返回缺密钥/未重连设备提示）。HTTP 检查的 `_seen_ids` 去重历史会保留。

---

Since Issue #310 Phase 3, data migration runs online in the Web Console under **Settings → Data Migration**. The legacy `ah export`, `ah verify-export`, and `ah restore` CLI commands have been removed; `src/core/export.mjs` and `src/core/tar-gz.mjs` remain as reusable internal libraries.

- **Export (`POST /api/v1/migration/export`)**: Runs online without `daemon.lock` using SQLite's WAL-safe backup API and a brief `FileStore` `exportHold` window (suspending `sweepExpired()` and deferring physical blob unlinks until pinning completes). Excludes all credentials, secrets, OAuth grants, join codes, webhooks, and MCP subscriptions; user-authored task/message/attachment content may still contain secrets you entered.
- **Import (`POST /api/v1/migration/import`)**: Allowed only on an empty Hub (`GET /api/v1/migration/status`, ignoring only an auto-created local `hubDeviceId` and its local workers). Streams up to 512 MiB uncompressed / 50,000 entries to temp disk, verifies checksums, SQLite integrity, schema version, sanitization invariants, and storage quota before swapping `hub.db` and `files/blobs` via zero-downtime inner runtime reload (`swapDatabaseAndReload`). External config/secrets (`app.env`, `server.secret`, etc.) and the owner session remain untouched, with automatic rollback on failure.
- **Recovery**: Migrated remote devices and standalone agents display **Reconnect required** (`needs_reconnect: true`). Click **Reconnect** on each computer to run the one-time onboarding command (preserves name, summary, and note, rotates credentials, and resumes the device), re-authorize standalone agents, verify paused in-flight items and stripped HTTP check secrets, and click **Resume All** (`POST /api/v1/schedules/enable-all`) under **Automations**. HTTP check `_seen_ids` deduplication history is preserved.
