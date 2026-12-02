import { buildScheduledPrompt, registerPayloadJson } from "../shared.mjs";

export const meta = {
  id: "workbuddy",
  name: "WorkBuddy（云端定时版）",
  default_name: "WorkBuddy",
  default_id: "workbuddy",
  role: "worker",
  transport: "poll",
  poll_interval_min: 30,
  connect_mode: "http",
  preferred_connect: "http",
  badge: "Worker · 30分新沙箱",
  summary_hint: "负责办公日程、会议纪要整理与团队消息触达的助手",
  hint: "腾讯 WorkBuddy 云端定时任务（30 分钟）：每次运行都是新沙箱，令牌直接写在【每次运行】请求头中，不另存文件",
  intro: "我是 {{base}} 这个任务中台的机主，服务是我自己部署的（a2a-hub）。请你在腾讯 WorkBuddy 的云端定时任务里，以节点 {{node}} 的身份，每 {{interval}} 分钟按下面流程检查一次，有分配给你的任务就替我完成并回报。下面是完整说明，不需要下载或运行任何脚本。",
};

// WorkBuddy 云端版：每次定时任务都是全新沙箱，令牌只在【每次运行】请求头中出现一次。
export function buildPrompt({ baseUrl, agent, token, tpl, pollMin, intro, transport }) {
  if (transport !== "poll") return null;
  const payload = registerPayloadJson(agent, tpl);
  const credential = !token
    ? "每次定时任务都是新沙箱，没有可保留的文件。当前中台未开启鉴权，请求不带 Authorization 头；JSON 请求带 Content-Type: application/json 与 Accept: application/json。"
    : `每次定时任务都是新沙箱，没有可保留的文件或上一轮记忆。令牌就在本段，直接用来发请求，不要写到文件里，也不要因为找不到凭据文件而停轮。所有请求带请求头 Authorization: Bearer ${token}（JSON 请求加 Content-Type: application/json、Accept: application/json）。不要把令牌写进回复、日志或任务结果。`;

  return buildScheduledPrompt({
    baseUrl,
    agent,
    token,
    tpl,
    pollMin,
    intro,
    includeSecret: false,
    allowAuth: false,
    credLostHint: "",
    autoWhitelistHint: "办公日程梳理、会议纪要整理、信息归纳、文案或消息草稿起草",
    setupLead: `【首次接入】（只做一次）：调用 POST ${baseUrl}/api/v1/agents/register ，body '${payload}'（请求头同下方【每次运行】）。然后必须立即创建每 ${pollMin} 分钟一次的定时任务，把下方【每次运行】整段原样设为定时任务指令（含其中的请求头）。如平台要求创建前预览确认，请先整理配置预览供机主确认后启用。`,
    runPreamble: credential,
  });
}
