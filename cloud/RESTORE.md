# a2a-hub 云端迁出、单户恢复与整机灾备恢复手册

本手册覆盖两类独立场景：

1. **用户迁出与单户离线恢复**：用户通过门户下载单户导出包（`a2a-hub-export-*.tar.gz`），在隔离机器上使用自托管版 `a2a-hub` 离线校验、只读查验并平滑切换。
2. **平台加密灾备与整机 / 单户恢复**：运维侧基于独立加密灾备（`cloud/backup.mjs`）与独立墓碑/撤权账本（`tombstones.jsonl`）在试点目标 **RPO ≤ 24 小时、RTO ≤ 4 小时** 内恢复服务，同时确保已删除用户和已撤销凭据绝不复活。

---

## 1. 数据清除与保留期限（事先公开约定）

| 数据位置 | 清除触发 | 清除期限 | 备注 |
| --- | --- | --- | --- |
| **主存储租户目录** (`/data/tenants/<id>/`) | 用户确认删除（`POST /api/cloud/delete`） | 立即冻结撤权，后台删除作业完成即清除（通常数秒内） | 含 `hub.db`、`files/blobs/`、`server.secret` 与临时配置 |
| **临时导出产物** (`.exports/*.tar.gz`) | 单次下载完成、连接中断、超过有效期（默认 15 分钟）或租户删除 | 立即删除 | 禁止永久公网下载链接，仅支持 `POST /api/cloud/exports/:id/download` 单次消费 |
| **独立防复活墓碑账本** (`tombstones.jsonl` / `deletion_tombstones`) | 用户删除或会话撤权 | 永久保留最小不可逆标记（仅 `tenant_id`、不可复用 `slug`、`session_epoch`、时间戳，不含任何任务正文或附件） | 用于阻止域名复用和灾备恢复时复活已删用户 |
| **加密灾备历史副本** | 灾备滚动淘汰周期 | 最长 **30 天**（与删除响应中的 `backup_purge_deadline_at` 一致） | 淘汰前若触发灾备恢复，恢复程序会先应用独立墓碑账本，自动跳过并清除已删用户 |

---

## 2. 用户迁出与单户离线恢复（Self-Hosted Migration）

### 2.1 导出包内容与安全边界

单户迁出包（`a2a-hub-export-v1.tar.gz`）仅包含：

- `manifest.json`：格式版本、Schema 版本、数据一致性截止时间 `cutoff_at`、数据库与全部有效附件的字节数与 SHA-256 清单、清理统计与安全提示。
- `SHA256SUMS`：包内全部文件（含 `manifest.json`、`hub.db`、有效 `files/blobs/` 与 `README-RESTORE.md`）的标准校验清单。
- `hub.db`：经过一致性快照、凭据清理、自动执行关闭、FTS5 全文索引重建与 `VACUUM INTO` 压缩的洁净单文件 SQLite 数据库。
- `files/blobs/<xx>/<id>`：截至 `cutoff_at` 仍有效（未过期或受活跃协作流保护）的附件原始文件。
- `README-RESTORE.md`：随包内嵌的离线恢复速查说明。

**导出包绝不包含且已失效的秘密**：
- 不包含 `server.secret`、`approval_key.pem`、`app.env`、`config.json`、`workers.json`、`t3-mcp-auth.json`、`runs/`、`sessions/`。
- `hub.db` 内已清空：`oauth_grants`、`oauth_clients`、`idempotency`（含一次性审批链接消费记录）、`meta` 中全部 `mcp_sub:*` / `pending_advance:*` / `pending_hook:*` / `hook_dedup:*`。
- `agents` 与 `devices` 已清零 `token_hash` / `webhook_url` / `webhook_secret` / `metadata.wake` 且全部设为 `enabled = 0`。
- `schedules` 已全部设为 `enabled = 0`、`triggerable = 0`、`next_run_at = NULL`，并剥离 HTTP 前置检查秘密参数、硬编码鉴权头与事件触发器 `token_salt`。
- 非终态任务、活跃协作流与负责人协作链已统一收敛为已暂停/取消态，离线打开副本不会自动派单、发送通知或恢复旧任务。

> **重要提示**：任务标题、正文、消息与附件内容由用户自行输入或产出，仍可能包含您粘贴过的敏感信息，请将导出包保存在受信任的私有存储中。

### 2.2 在隔离目录校验与离线只读查验

1. **创建全新空目录并解包**（禁止覆盖已有自托管 `~/.a2a-hub`）：

```sh
mkdir -p ~/a2a-hub-migrated
chmod 700 ~/a2a-hub-migrated
tar -xzf a2a-hub-export-<slug>-<id>.tar.gz -C ~/a2a-hub-migrated
cd ~/a2a-hub-migrated
```

2. **校验文件哈希清单**：

```sh
# Linux
sha256sum -c SHA256SUMS
# macOS
shasum -a 256 -c SHA256SUMS
```

所有条目必须显示 `OK`；若任意一项不匹配，立即停止导入并重新申请导出。

3. **只读核验（静音外部通知、关闭本机执行池）**：

```sh
AH_HOME="$HOME/a2a-hub-migrated" \
AH_NOTIFY_ON=off \
AH_NO_DEVICE=1 \
ah up --host 127.0.0.1 --port 18888
```

- 首次启动会自动生成全新的 `server.secret` 与本机机主登录口令；所有旧云端 Cookie、OAuth Token、Agent/Device Token、审批短链和 `ah_hk_` 事件令牌均天然失效。
- 浏览器访问 `http://127.0.0.1:18888`，核对：
  - 历史线程、任务回执、消息与全文检索均可读；
  - 有效附件可正常打开下载；
  - 所有助手、设备、定时任务均处于停用状态，未产生新派单或外部推送。

### 2.3 正式切换与防双跑铁律

**严禁云端源站与自托管目标端同时启用同一条定时任务或自动化！**

1. **先停源端**：登录云端中台，停用要迁出的定时任务与外部事件接入，确认当前无未决审批或正在运行的协作流。
2. **再启目标端**：在自托管目标端逐一重新配置外部通知（可选）、重新授权 Agent / OAuth 客户端 / 电脑设备、补回前置 HTTP 检查所需密钥，然后逐项启用定时任务并做一次手工试跑。
3. **安全切回**：若迁移后需回退到云端，**必须先停止自托管进程并关闭目标端定时**，再重新启用云端自动化。

---

## 3. 平台加密灾备与密钥分权保管

### 3.1 密钥分权原则

- 平台登录签名密钥与灾备加密密钥分别保管。默认首次启动生成的 `<CLOUD_DATA_DIR>/platform.secret` 不在 `cloud/backup.mjs` 的加密归档内，需单独保管。若使用 `CLOUD_PLATFORM_SECRET` 或 `BETTER_AUTH_SECRET`，请在独立的配置备份中保留原值。升级前的本机快照可能包含该文件，按敏感数据管理，详见[部署手册](./deploy/README.md)。
- 灾备采用信封加密（Envelope Encryption）：每次备份随机生成独立的 256 位 DEK，使用分块流式 AES-256-GCM 加密 `platform.db`、每个租户的 `hub.db + 有效 blobs + server.secret` 归档及内层清单 `inventory.json`。
- 主密钥（KEK，256 位）**严禁存放在备份存储桶、备份目录或同一份备份快照内**；必须由运维通过独立密钥管理系统（KMS / 密码库 / 离线密钥文件）分权保管，并通过 `--key-id` 记录版本以便轮换。
- 独立墓碑与撤权账本（`tombstones.jsonl`）必须独立于每日灾备快照持续异地同步（例如实时追加同步到独立只写对象存储或独立运维主机）。

### 3.2 生成主密钥与日常加密备份

```sh
# 仅首次或轮换密钥时在受控环境生成 32 字节主密钥（权限 0600，绝不放入备份目录）
node cloud/backup.mjs generate-key > /etc/a2a-hub-secrets/dr-kek-v1.key
chmod 600 /etc/a2a-hub-secrets/dr-kek-v1.key

# 执行一致性加密灾备（输出目录必须不存在或为空，禁止覆盖）
node cloud/backup.mjs backup \
  --platform-db /data/platform.db \
  --tenants-dir /data/tenants \
  --out /backups/dr-2026-12-30 \
  --key-file /etc/a2a-hub-secrets/dr-kek-v1.key \
  --key-id primary-kek-v1 \
  --tombstone-ledger /data/tombstones/tombstones.jsonl

# 立即校验加密灾备完整性与密钥可用性（不落盘明文数据库）
node cloud/backup.mjs verify \
  --backup-dir /backups/dr-2026-12-30 \
  --key-file /etc/a2a-hub-secrets/dr-kek-v1.key
```

---

## 4. 整机与单户灾备恢复流程（RPO ≤ 24h / RTO ≤ 4h）

### 4.1 整机恢复（Full-Instance DR）

**铁律：恢复目标必须为全新空目录；必须先应用最新的独立 `tombstones.jsonl` 墓碑与撤权账本并核验通过后，才允许接入公网流量。**

1. **隔离流量**：在反代 / 负载均衡摘除故障节点流量，确保旧实例已停止写入（防止双写分叉）。
2. **准备空恢复目录并校验备份**：

```sh
node cloud/backup.mjs verify \
  --backup-dir /backups/dr-2026-12-30 \
  --key-file /etc/a2a-hub-secrets/dr-kek-v1.key
```

3. **执行整机解密恢复并强制应用独立墓碑与撤权账本**：

```sh
node cloud/backup.mjs restore \
  --backup-dir /backups/dr-2026-12-30 \
  --target-dir /data-restored \
  --key-file /etc/a2a-hub-secrets/dr-kek-v1.key \
  --tombstone-ledger /secure-ledger/tombstones.jsonl
```

程序会自动执行以下不可跳过步骤：
- 验证 `backup-manifest.json` 的 MAC、解封 DEK、校验所有密文与明文 SHA-256 及每个分块的 AES-256-GCM 认证标签；
- 解析并校验 `tombstones.jsonl`（若账本缺失或任意一行损坏，**立刻中止恢复**，绝不盲目还原）；
- 对所有命中 `tenant_deleted` 墓碑的租户：**跳过目录还原**，在恢复后的 `platform.db` 中强制将其置为 `state = 'deleted'`、递增 `session_epoch`、清除 `owner_user_id` 关联、保留不可复用 `slug` 墓碑，并删除其唤醒索引与挂起导出；
- 对命中 `session_revoked` 的存活租户：在 `platform.db` 中提升 `session_epoch`，并在对应 `hub.db` 中撤销 `revoked_before` 之前的 OAuth 授权；
- 对恢复出的 `platform.db` 与全部存活租户 `hub.db` 执行 `PRAGMA integrity_check`。

4. **核对恢复报告与冒烟检查**：
   - 检查命令输出的 `suppressed_deleted_tenants` 包含全部已删租户，`restored_tenants` 为预期存活租户；
   - 在首次启动前，将单独保管的 `platform.secret` 放入已还原的数据目录，确保服务账号可读且权限为 `0600`。原先通过环境变量配置密钥的实例应恢复原配置。若丢失原密钥，请先安排重新登录并验证会话状态，避免把新生成的密钥当作原密钥；
   - 在本机回环启动服务做健康检查，确认已删租户目录不存在且无法登录，存活租户数据可读；
   - 切入新数据目录并恢复公网流量。

### 4.2 单户恢复（Single-Tenant DR）

用于单户数据误损坏恢复，或协助用户从灾备提取单户脱敏副本：

```sh
# 仅恢复单个存活租户到空目录（若该户已在 tombstones.jsonl 中被删，命令会直接报错拒绝）
node cloud/backup.mjs restore-tenant \
  --backup-dir /backups/dr-2026-12-30 \
  --tenant-id <tenant_id> \
  --target-dir /data-single-restore/<tenant_id> \
  --key-file /etc/a2a-hub-secrets/dr-kek-v1.key \
  --tombstone-ledger /secure-ledger/tombstones.jsonl

# 如需交给用户自行离线运行（自动删除云端 server.secret 并执行与迁出一致的凭据清理）：
node cloud/backup.mjs restore-tenant \
  --backup-dir /backups/dr-2026-12-30 \
  --tenant-id <tenant_id> \
  --target-dir /data-single-export/<tenant_id> \
  --key-file /etc/a2a-hub-secrets/dr-kek-v1.key \
  --tombstone-ledger /secure-ledger/tombstones.jsonl \
  --sanitize
```

切换前须先通过 `pool.suspend(<tenant_id>)` 暂停目标租户并备份原故障目录，**禁止自动覆盖线上目录**。

---

## 5. 演练失败与止损规则

- 任意一次备份校验、整机/单户恢复演练或防复活校验失败：**立即停止试点放量**。
- 保留源数据与故障现场，**禁止自动覆盖源库或跳步绕过墓碑账本**。
- 修复根因后，必须完整重跑 `node --test cloud/tests/export-restore.test.mjs` 与一次独立空目录恢复演练并记录耗时，确认重新满足 RPO ≤ 24h、RTO ≤ 4h 后方可恢复试点。
