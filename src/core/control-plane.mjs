// 控制出口与「只当控制端用的旧 Leader」共用的判定。
// 不得把控制端写入 agents 表；本文件只描述哪些既有 Leader 不应再计入助手在线 / 失联告警。
// 与 src/web/utils.js 的同名函数保持同一口径（零构建前端不能 import 本文件）。

export function isControlPlaneLeader(agent) {
  if (!agent || agent.role !== "leader") return false;
  if (agent.kind === "device-worker") return false;
  if (agent.device_id) return false;
  return true;
}

export function countablePresenceAgents(agents) {
  return (agents || []).filter((agent) => agent && !isControlPlaneLeader(agent));
}
