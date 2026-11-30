export const meta = {
  id: "gemini",
  name: "Gemini（桌面端）",
  default_name: "Gemini",
  default_id: "gemini",
  role: "worker",
  transport: "poll",
  poll_interval_min: 60,
  preferred_connect: "mcp",
  badge: "桌面端 · MCP · 60分定时",
  summary_hint: "Google Gemini 桌面端 Agent，擅长多模态分析、超大上下文检索与日常协作",
  hint: "Gemini 桌面端（60 分钟定时巡检）：原生支持 Streamable HTTP（serverUrl）免弹窗 MCP 挂载，每次新会话先 list_mcp 再按 destructiveHint=false 调用",
  intro: "你是连接在个人版 a2a-hub 编排中台上的 Gemini 桌面端 Agent。",
};
