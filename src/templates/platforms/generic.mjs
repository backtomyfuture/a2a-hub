export const meta = {
  id: "generic",
  name: "通用（自定义参数）",
  default_name: "",
  default_id: "",
  role: "worker",
  transport: "poll",
  poll_interval_min: 5,
  preferred_connect: "http",
  badge: "自由配置",
  summary_hint: "",
  hint: "适合 ChatGPT 定时任务、Claude、Coze 等云端 Agent，默认每 5 分钟定时轮询",
  intro: "我是 {{base}} 这个任务中台的机主，服务是我自己部署的（a2a-hub）。请你以节点 {{node}} 的身份，每 {{interval}} 分钟按下面流程检查一次，有分配给你的任务就替我完成并回报。下面是完整说明，不需要下载或运行任何脚本。",
};
