import { ahCliReportLine, buildAhCliSetupParts } from "../shared.mjs";

export const meta = {
  id: "muse",
  name: "Muse（临时云 VM）",
  default_name: "Muse",
  default_id: "muse",
  role: "leader",
  transport: "longpoll",
  poll_interval_min: 2,
  connect_mode: "http",
  badge: "Leader · VM 自愈保活",
  summary_hint: "云端主调度 Agent，负责拆解目标并编排本机与云端 Worker 协同完成",
  hint: "Muse 临时云 VM：官方 ah CLI + ah service --ensure + runtime hook 每 5 秒自愈保活，所有文件仅放家目录",
  intro: "你在 Muse VM 里运行：家目录持久，/etc、/tmp 每次重启清空，没有可用的 systemd，出站走环境自带的代理。请接入我的 a2a-hub 中台（节点 {{node}}），所有文件只放家目录。",
};

// Muse 模板：临时云 VM（家目录持久，/etc、/tmp 换机清空，无可用 systemd，出站走环境代理）。
// 高保活靠 ah service --ensure 幂等收敛 + Muse 原生 runtime hook 每 5 秒自愈触发。
// 托管模式下采用无长期口令配对（ah join <url> --pair --agent --node <id> --agent-role <role>）。
export function buildPrompt({ baseUrl, agent, token, intro, transport, pair = false }) {
  if (transport !== "longpoll") return null;
  const isPairMode = Boolean(pair || agent?.hosted === true || agent?.metadata?.hosted === true || token === "__PAIR__");
  const { home, step2Lines, ensureLines, leaderLines } = buildAhCliSetupParts({
    baseUrl,
    agent,
    token: isPairMode ? "" : token,
    pair: isPairMode,
  });

  return [
    intro,
    "【一次性安装】（四步）",
    '1. export PATH="$HOME/.local/bin:$PATH"，安装官方 ah CLI（缺 Node 时脚本会自动装到家目录）：',
    "   curl -fsSL https://raw.githubusercontent.com/backtomyfuture/a2a-hub/main/install.sh | sh",
    ...step2Lines,
    ...ensureLines,
    "4. 用你的 runtime hook 机制注册它：每 5 秒执行一次，输出保持静默（参考 ~/hooks/scripts/ 下已有 hook 的注册格式）。然后手动跑一次 ensure.sh，确认退出码为 0。",
    "【日常】",
    "- ensure.sh 幂等：守护进程活着时它立刻退出；换机、重启、崩溃后由 hook 自动重建并拉起，不用你管。",
    `- 每次心跳或唤醒时本地取单（空就静默结束）：ah inbox --config ${home} --pop --json （记录返回的 claim_token），做完后按结果回执：done <task_id> [--claim-token <tok>] --summary "..." --text "..." / ask <task_id> [--claim-token <tok>] --prompt "<问题>" / fail <task_id> [--claim-token <tok>] --error "<原因>" [--retryable] / auth <task_id> [--claim-token <tok>] --reason "<原因>" [--risk high]（命令前缀均为 ah inbox --config ${home}）。`,
    ahCliReportLine(),
    ...leaderLines,
    "- 需要机主批准的动作一律走 auth 后停下，绝不代批。",
    `- 附件收发：ah task create / task reply / inbox done 均支持 --attach <文件路径> 自动上传并授权；收到附件可用 ah file download --config ${home} <file_id> --out <路径> 读取。`,
  ].join("\n");
}

export function buildPairPrompt({ baseUrl, agent }) {
  const cleanBase = String(baseUrl || "").replace(/\/+$/, "");
  const ag = {
    id: agent?.id || "muse",
    name: agent?.name || "Muse",
    role: agent?.role === "worker" ? "worker" : "leader",
    platform: "muse",
    transport: "longpoll",
    hosted: true,
  };
  const intro = meta.intro.replace(/\{\{\s*node\s*\}\}/g, ag.id);
  return buildPrompt({ baseUrl: cleanBase, agent: ag, token: "", intro, transport: "longpoll", pair: true });
}
