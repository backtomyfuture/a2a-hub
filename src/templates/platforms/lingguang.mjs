import { buildScheduledPrompt } from "../shared.mjs";

export const meta = {
  id: "lingguang",
  name: "灵光（蚂蚁 Agent）",
  default_name: "灵光",
  default_id: "lingguang",
  role: "worker",
  transport: "poll",
  poll_interval_min: 5,
  connect_mode: "http",
  preferred_connect: "http",
  badge: "Worker · 定时轮询",
  summary_hint: "擅长中文资料整理、结构化总结与日常办公内容协作的云端 Agent",
  hint: "灵光云端定时任务：默认 5 分钟轮询，凭据存工作区独立配置文件，内置免确认内容处理范围",
  intro: "我是 {{base}} 这个任务中台的机主，服务是我自己部署的（a2a-hub）。请你在灵光的云端定时任务里，以节点 {{node}} 的身份，每 {{interval}} 分钟按下面流程检查一次，有分配给你的任务就替我完成并回报。下面是完整说明，不需要下载或运行任何脚本。",
};

export function buildPrompt({ baseUrl, agent, token, tpl, pollMin, intro, transport }) {
  if (transport !== "poll") return null;
  return buildScheduledPrompt({
    baseUrl,
    agent,
    token,
    tpl,
    pollMin,
    intro,
    allowAuth: false,
    tokenStoreHint: "请将令牌保存在工作区配置文件或工具配置中（勿写入普通对话记忆或定时任务 query）。",
    credLostHint: "（或工作区凭据配置缺失）",
    autoWhitelistHint: "信息归纳、文档总结、要点提炼与日常办公文案起草",
  });
}
