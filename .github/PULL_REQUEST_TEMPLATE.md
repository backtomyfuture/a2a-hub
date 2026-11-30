## 变更说明 / Summary

## 检查清单 / Checklist

- [ ] 与 docs/standard.md 冲突时，先改标准并在 CHANGELOG.md 记一笔
- [ ] `node scripts/check-docs.mjs` 与 `npm test` 已通过；`package.json` 的 `dependencies` 仍是 `{}`
- [ ] 发版变更同步 bump：`package.json`、`src/core/config.mjs` 的 `DAEMON_VERSION`，并更新 CHANGELOG.md
- [ ] 未提交任何凭据、`app.env`、`.a2a-hub/`、`hub.db*`、`approval_key.pem`、`workers.json` 等本地状态文件
- [ ] 没有顺手改 `src/cli/service.mjs`、`self-restart.mjs`、`update.mjs`、`doctor.mjs`；若必须改，已附针对性验证
- [ ] 新增的用户能力优先落在模板或配置，而不是先做新的内核引擎
