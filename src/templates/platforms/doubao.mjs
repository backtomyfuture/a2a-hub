import { buildScheduledPrompt } from "../shared.mjs";

export const meta = {
  id: "doubao",
  name: "豆包（云端定时）",
  default_name: "豆包",
  default_id: "doubao",
  role: "worker",
  transport: "poll",
  poll_interval_min: 60,
  connect_mode: "http",
  preferred_connect: "http",
  badge: "Worker · 60分定时",
  summary_hint: "擅长中文长文写作、资料总结与创意策划的云端 Agent",
  hint: "豆包云端定时任务（60 分钟，在线窗口 90 分钟）：令牌存 0600 文件 /home/user/.a2a/token，不进定时任务 query",
  intro: "我是 {{base}} 这个任务中台的机主，服务是我自己部署的（a2a-hub）。请你在豆包的云端定时任务里，以节点 {{node}} 的身份，每 {{interval}} 分钟按下面流程检查一次，有分配给你的任务就替我完成并回报。下面是完整说明，不需要下载或运行任何脚本。",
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
    tokenStoreHint: "请将令牌存为 0600 文件 /home/user/.a2a/token，定时任务指令/query 只引用该路径，勿写明文。",
    credLostHint: "（或 /home/user/.a2a/token 缺失）",
    autoWhitelistHint: "文案撰写、内容润色、资料总结、信息整理与方案起草",
  });
}
