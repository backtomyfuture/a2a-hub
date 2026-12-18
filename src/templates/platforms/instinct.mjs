import { buildAgentMcpPrompt } from "../shared.mjs";

export const meta = {
  id: "instinct",
  name: "Instinct（MCP 助手）",
  default_name: "Instinct",
  default_id: "instinct",
  role: "worker",
  transport: "poll",
  poll_interval_min: 5,
  connect_mode: "mcp",
  badge: "MCP · 提醒唤醒/定时",
  mcp_auth_style: "oauth",
  mcp_config_tab: "http_json",
  summary_hint: "Instinct AI 助手，通过 MCP 协议接入中台并参与多 Agent 任务协作",
  hint: "Instinct：支持 OAuth 免密 MCP 接入，可配 Mac 信息提醒低延迟唤醒并搭配长周期兜底巡检",
  intro: "你是连接在个人版 a2a-hub 编排中台上的 Instinct Agent。",
};

export function buildMcpPrompt({ agent, template }) {
  const wakeEnabled = Boolean(agent?.metadata?.wake?.enabled);
  const extraSections = [
    "【收到提醒唤醒与收件箱清空闭环】",
    "- **收到 `[A2A-WAKE]` 提醒消息时**：提醒文本仅作触发信号、不含任务正文；请立即调用 `a2a_poll_inbox({ \"auto_claim\": true })`（若你同时是 Leader，也调用 `a2a_check_updates`）从 Hub 拉取真实任务与回执。",
    "- **提交回执后自动续领收件箱**：每次 `a2a_submit_receipt` 返回 `pending_inbox_count > 0` 时，请在本次会话中继续循环调用 `a2a_poll_inbox({ \"auto_claim\": true })` 处理剩余待办（单轮最多连续处理 5 条；若仍有积压，结束本轮后等待系统下次提醒或开启新一轮继续处理），避免漏单。",
    "- **极简回复防上下文膨胀**：由提醒消息触发并向 Hub 提交完回执后，在原消息通道只需极简回复 `OK`（不要把长篇报告原文粘贴回聊天窗口）。",
    ...(wakeEnabled
      ? ["- **长周期兜底巡检**：当前已启用有任务时提醒唤醒，建议将定时兜底巡检间隔设为 60~240 分钟以显著降低空闲 Token 消耗。"]
      : []),
  ];
  return buildAgentMcpPrompt({
    agent,
    template: template || meta,
    defaultTemplate: meta,
    extraSections,
  });
}
