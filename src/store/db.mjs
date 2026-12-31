// Hub 唯一持久化后端入口（Node >= 24 内置 node:sqlite + WAL）。
// 把设备、Agent、任务、消息、定时自报、幂等键、水位与文件索引统一在一张 hub.db 中，
// 通过 BEGIN IMMEDIATE 保证状态迁移原子性，并在顶层事务提交后才通知外部监听器。
// schema、序列化与 HubStore 已拆到同目录模块，本文件保持全部既有导出兼容。

export {
  PROGRESS_WAKE_HB_KEY,
  REPLAY_GUARD_PROGRESS_KEY,
  generateToken,
  hashToken,
  isHubScheduleTask,
  maskSecret,
  randomId,
  serializeAgent,
  serializeController,
  serializeDevice,
  serializeMessage,
  serializeOAuthClient,
  serializeOAuthGrant,
  serializeOAuthGrantSummary,
  serializePlaybook,
  serializeSchedule,
  serializeTask,
  serializeTaskActivity,
  serializeTaskSummary,
  serializeWorkflowRun,
  stripPrivateProgressKeys,
  tokenPrefix,
} from "./serialize.mjs";
export { CURRENT_SCHEMA_VERSION } from "./schema.mjs";
export { HubStore } from "./hub-store.mjs";
