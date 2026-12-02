import { buildScheduledPrompt } from "../shared.mjs";

export const meta = {
  id: "qwen",
  name: "千问 Go（小时级定时）",
  default_name: "千问",
  default_id: "qwen",
  role: "worker",
  transport: "poll",
  poll_interval_min: 60,
  connect_mode: "http",
  preferred_connect: "http",
  badge: "Worker · 小时级定时",
  summary_hint: "擅长结构化数据分析、文档翻译与代码辅助的云端 Agent",
  hint: "千问 Go 小时级定时任务（60 分钟，在线窗口 90 分钟）：凭证存工作区 a2a_token.txt，内置宽任务边界与异常隔离",
  intro: "我是 {{base}} 这个任务中台的机主，服务是我自己部署的（a2a-hub）。请你在千问的定时任务里，以节点 {{node}} 的身份，每 {{interval}} 分钟按下面流程检查一次，有分配给你的任务就替我完成并回报。下面是完整说明，不需要下载或运行任何脚本。",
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
    tokenStoreHint: "请在工作区新建 a2a_token.txt 保存该凭证，定时任务执行时从该文件读取，勿明文写入定时任务配置或普通对话记忆。",
    credLostHint: "（或找不到 a2a_token.txt）",
    autoWhitelistHint: "文本翻译、总结归纳、文案撰写、结构化数据分析、代码解释或片段生成",
  });
}
