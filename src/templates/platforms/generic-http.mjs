import { buildGenericHttpPrompt } from "../shared.mjs";

export const meta = {
  id: "generic-http",
  name: "通用 HTTP / Webhook（不支持 MCP 时用）",
  default_name: "",
  default_id: "",
  role: "worker",
  transport: "poll",
  poll_interval_min: 5,
  connect_mode: "http",
  badge: "HTTP · 兜底",
  summary_hint: "",
  hint: "适用于不支持 MCP 的旧版客户端或自定义 Webhook / 长轮询服务，支持定时轮询、长轮询与 Webhook 三种 HTTP 接入",
  intro: "我是 {{base}} 这个任务中台的机主，服务是我自己部署的（a2a-hub）。请你以节点 {{node}} 的身份，每 {{interval}} 分钟按下面流程检查一次，有分配给你的任务就替我完成并回报。下面是完整说明，不需要下载或运行任何脚本。",
};

// 通用 HTTP 兜底模板：完整支撑 poll / longpoll / webhook 三种老方案接入提示词。
export function buildPrompt({ baseUrl, agent, token, tpl, pollMin, intro, transport }) {
  return buildGenericHttpPrompt({
    baseUrl,
    agent,
    token,
    tpl,
    pollMin,
    intro: transport === "longpoll" || transport === "webhook" ? "" : intro,
    transport,
  });
}
