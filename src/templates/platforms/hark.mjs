import { buildScheduledPrompt } from "../shared.mjs";

export const meta = {
  id: "hark",
  name: "Hark（云端工作区）",
  default_name: "Hark",
  default_id: "hark",
  role: "worker",
  transport: "poll",
  poll_interval_min: 15,
  connect_mode: "http",
  badge: "Worker · 15分定时",
  summary_hint: "Hark Pro 云端个人 AI 助手，自带持久化 /workspace Linux 环境、Handoff 浏览器自动化与 15 分钟定时巡检",
  hint: "Hark Pro 云端工作区（15 分钟定时）：仅 /workspace 跨轮持久，令牌存 0600 文件 /workspace/.a2a/token，不写进家目录或定时指令",
  intro: "我是 {{base}} 这个任务中台的机主，服务是我自己部署的（a2a-hub）。你在 Hark（hark.com）的云端 Linux 工作区里运行：仅 /workspace 跨轮持久，家目录（$HOME）与 /tmp 在下次运行时可能被清空。请以节点 {{node}} 的身份，每 {{interval}} 分钟通过 Scheduled Tasks 按下面流程检查一次，有分配给你的任务就替我完成并回报。下面是完整说明，不需要下载或运行任何脚本。",
};

// Hark Pro（hark.com）模板：托管云端 Linux 工作区仅 /workspace 持久化，$HOME 与 /tmp 跨轮可能清空；
// 无外部 Webhook 唤醒入口，依赖平台自身 Scheduled Tasks 按间隔定时巡检，无待办时静默退出节省额度。
export function buildPrompt({ baseUrl, agent, token, tpl, pollMin, intro, transport }) {
  if (transport !== "poll") return null;
  const runPreamble = token
    ? "每次运行先从 /workspace/.a2a/token 读取令牌并放入请求头 Authorization: Bearer <token>（JSON 请求加 Content-Type: application/json、Accept: application/json）；若该文件缺失则立即停轮并提醒机主补写，不要把明文令牌写进回复、日志或定时任务指令。"
    : "当前中台未开启鉴权，请求不带 Authorization 头；JSON 请求带 Content-Type: application/json 与 Accept: application/json。";

  return buildScheduledPrompt({
    baseUrl,
    agent,
    token,
    tpl,
    pollMin,
    intro,
    tokenStoreHint: "请先将令牌写入 0600 文件 /workspace/.a2a/token（mkdir -p /workspace/.a2a && printf '%s' '<TOKEN>' > /workspace/.a2a/token && chmod 600 /workspace/.a2a/token）；仅 /workspace 跨轮持久，切勿存放在 $HOME、/tmp，也不要把明文令牌写进 Scheduled Tasks 指令或普通对话记忆。",
    runPreamble,
    credLostHint: token ? "（或 /workspace/.a2a/token 缺失）" : "",
    autoWhitelistHint: "网页调研、跨站信息采集、资料整理、方案起草与结构化分析",
  });
}
