# 固定协作升级指南 · Workflow upgrade (#243)

本次升级停用协作场景模板和任意步骤打回。已有任务和模板原始数据保留，运行中的流程按原快照继续。助手接入预设、单次派单和已有自动化无需迁移。先升级 Hub，再升级 CLI、刷新控制台与 MCP 工具列表，并更新助手保存的接入提示词。新旧版本混用时，缺少交付标识的确认会被拒绝。

Upgrade the Hub first, then update the CLI, reload the console and refresh MCP discovery and saved agent instructions. Existing runs keep their snapshots. Agent onboarding presets and scheduled jobs are unchanged. Stale confirmation requests must be reviewed again.

## 取回旧模板 · Offline export

使用一致的 SQLite 备份，或正常停止 Hub 后复制数据库。运行中不要只复制 WAL 数据库的主文件。在仓库根目录用 Node 24 或更高版本运行下列命令。脚本只读打开备份，将全部模板（含改过的内置模板）写入新文件，拒绝覆盖。文件包含私人指令，请留在本地。升级前后都可导出。

Use a consistent SQLite backup or copy the database after a clean shutdown. From the repository root, export all saved definitions to a new private file. Keep this file local. Never copy the main file alone from a live WAL database.

```sh
node scripts/export-legacy-playbooks.mjs /path/to/backup/hub.db /private/path/templates.json
```

## 显式步骤 · Explicit steps

将旧模板的每步默认人选改为实际的 `agents`，合入指令和确认设置，移除要跳过的步骤并核对依赖。检查已停用的助手、工作区、脚本参数和潜在的外部写操作。不要将整个导出文件直接派发。定时和事件步骤仍不支持 `confirm_after`。曾经从模板导入的自动化如有“等待确认”文字，请检查实际配置，文字本身不会暂停流程。

Replace placeholders with real agent IDs. Resolve defaults and overrides, check dependencies and external effects, then submit only the intended steps. Scheduled steps do not support human checkpoints.

```sh
ah workflow start --goal "整理文章" --steps '[{"name":"写草稿","agents":["writer"],"confirm_after":true},{"name":"排版","agents":["editor"]}]'
ah workflow start --goal "整理文章" --steps @steps.json
```

文件内容是步骤数组。HTTP `POST /api/v1/workflows/runs` 和 MCP `a2a_start_workflow` 使用同样的目标与步骤。

```json
{"goal_text":"整理文章","steps":[{"name":"写草稿","agents":["writer"],"confirm_after":true},{"name":"排版","agents":["editor"]}]}
```

Stop calling `a2a_list_playbooks`, `hub://playbooks`, the old template routes and `send-back`. Remove `playbook_id`, `step_agents`, `skip_steps`, `instruction_overrides`, `confirm_overrides` and `skip_confirm`. Use the explicit steps above even if the client previously sent both forms.

## 机主确认 · Owner review

机主在控制台检查原稿，选择确认、提出修改意见或终止。修改会重新派单，若已执行外部操作，先核对结果，避免重复发送。修改最多运行 5 轮（含第一版），不能改派或重开已结束的流程。通知链接打开控制台，不能直接批准。需要跨步返工时可终止后交给总管重新安排。

并行流程中，已经派出的其他任务可以继续执行。等待机主确认时，即使另一分支已完成，新步骤也可能要等确认后才派发。要求修改会重新派发当前步，不能代替确认。如需两条分支互不等待，请分开启动。

In parallel workflows, tasks already dispatched may continue. New steps on another branch may wait for owner confirmation even when their own dependencies are complete. Requesting a revision does not release the checkpoint. Start separate workflows for fully independent progress.

Inspect the current version with `ah workflow show <id>` or `GET /api/v1/workflows/runs/:id`. Use the zero-based step index and the matching `run.step_states[index].review_ref` from that version. Submit to `/confirm` with optional `note`, or to `/revise` with required `feedback` when allowed. Review the latest output after a conflict. Never auto-retry with a fresh reference.

```sh
ah workflow confirm <id> --step 0 --review-ref <ref> --note "保留图表"
ah workflow revise <id> --step 0 --review-ref <ref> --feedback "缩短开头"
```

旧版软件可读取保留的历史快照，但不具备新版确认保护。回退前暂停人工操作并核对在途任务，避免覆盖新数据或重复派单。
