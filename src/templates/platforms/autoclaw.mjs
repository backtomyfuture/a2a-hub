import { buildScheduledPrompt } from "../shared.mjs";

export const meta = {
  id: "autoclaw",
  name: "AutoClaw（澳龙桌面端）",
  default_name: "AutoClaw",
  default_id: "autoclaw",
  role: "leader",
  transport: "poll",
  poll_interval_min: 5,
  preferred_connect: "http",
  badge: "桌面端 · 定时轮询",
  summary_hint: "智谱 AutoClaw（澳龙）本地桌面端 Agent，支持 7×24 定时巡检、多通道触达与多 Agent 协同调度",
  hint: "AutoClaw 澳龙桌面端（HTTP 提示词优先，也支持 MCP）：用内置 Cron 每 5 分钟巡检，凭据存本地受限文件，支持调度与接单",
  intro: "我是 {{base}} 这个任务中台的机主，服务是我自己部署的（a2a-hub）。请你在 AutoClaw（澳龙桌面端）中以节点 {{node}} 的身份接入，利用内置定时任务（Cron）每 {{interval}} 分钟按下面流程巡检一次，有分配给你的任务或子任务回执就替我处理并回报。下面是完整说明，不需要下载或运行任何脚本。",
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
    tokenStoreHint: "请将令牌存为本地工作区受限文件（如 ~/.autoclaw/a2a_token，0600 权限）或环境变量，内置 Cron 定时任务执行时读取，勿明文写入定时任务配置或普通对话记忆。",
    credLostHint: "（或本地凭据文件缺失）",
  });
}
