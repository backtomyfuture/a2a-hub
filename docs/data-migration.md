# 单户数据迁移 / Single-Hub migration

迁移前停止源中台及其自动重启服务，确认没有其他程序写入源目录。保留原目录作为回退副本；迁移过程不会迁移配置或凭据。以下路径仅为示例：

```sh
ah export --config /path/to/source --out /path/to/backup.tar.gz
ah verify-export --from /path/to/backup.tar.gz
ah restore --config /path/to/new-hub --from /path/to/backup.tar.gz
```

导出文件必须不存在，恢复目标必须不存在或为空。导出会获取 `daemon.lock`，建立 SQLite 一致性快照并核对有效附件；缺失或损坏的有效附件会导致导出失败。恢复在目标旁的临时目录校验清单、哈希、数据库和附件后切换，失败会清理临时目录。导出、校验与恢复的上限一致：解压后文件总大小 512 MiB、条目 50,000 个，超限时导出失败。归档及临时空间需要足够的磁盘容量。

归档保留任务、消息、工作流、定时配置和有效附件并重建全文索引；过期且不受活跃协作流保护的附件不迁移。设备和助手停用，定时和事件触发关闭，非终态任务与在途协作流标为取消，负责人协作停止；它们不会自动重跑。请先核对外部副作用，再按需手动重建任务或重新启用定时。清理包括配置、节点及中台凭据、OAuth、配对、审批链接、会话、Webhook 密钥与订阅。需要在新环境重新配置和授权。用户写入的任务、消息、回执和附件仍可能含敏感信息；归档应妥善保管，清单哈希只检查完整性，不证明来源可信。

核对数据后，配置并启动新中台。在控制台打开对应电脑卡片或详情点击「重新连接」生成一次性接入命令（10 分钟有效），并在该电脑终端粘贴执行；重连会保留原名称、简介与备注、轮换设备凭据并自动恢复启用，再按需检查工具与工作区根目录。HTTP 前置检查的 `_seen_ids` 去重历史会保留，重新启用前仍需核对外部副作用。切换期间不要同时启用新旧中台的相同自动化。若要回退，先停新实例并核对切换后产生的写入及外部副作用，再使用保留的原目录；新实例产生的数据不会自动合并。

Stop the source Hub and its auto-restart service before exporting, and retain the original directory for rollback. The commands above export, verify, and restore to an absent or empty directory. Credentials and configuration are excluded and restored devices are paused; open each original device in the console and click Reconnect to generate a one-time onboarding command (valid for 10 minutes), then paste and run it on that computer. Reconnecting preserves name, summary, and note, rotates device credentials, and resumes the device—review tools, folders, and agents before re-enabling schedules. HTTP check deduplication history is retained. Schedules are disabled and in-flight tasks and workflows are canceled to prevent automatic replay. Review side effects before manually restarting work. User-authored content can still contain secrets; protect the archive. Checksums detect corruption, not archive authenticity. Export, verification and restore share limits of 512 MiB uncompressed and 50,000 entries; export fails if either is exceeded.
