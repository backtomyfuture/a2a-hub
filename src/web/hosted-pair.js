// 托管云免长期口令配对前端纯函数与内联短码核对组件（Browser ESM，零外部依赖）。
// 仅供 add-modal / agent-drawer 在 hosted:true 模式下使用；自托管路径不受影响。

import { api } from "./api.js";
import { isEn, tr } from "./i18n.js";
import { copyText, escapeHtml, showToast } from "./utils.js";

export function resolveHostedHubUrl(state = null) {
  const fromState = String(state?.hub_url || "").trim().replace(/\/+$/, "");
  if (fromState) return fromState;
  try {
    if (typeof location !== "undefined" && location.origin && location.origin !== "null") {
      return String(location.origin).replace(/\/+$/, "");
    }
  } catch {}
  return "https://hub.example.com";
}

function hostedSlug(value, fallback) {
  const slug = String(value || "").trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return slug && slug !== "." && slug !== ".." ? slug : fallback;
}

export function hostedMuseConfigDir({ hubUrl, nodeId = "muse" } = {}) {
  let host = "hosted";
  try { host = hostedSlug(new URL(String(hubUrl)).host.replace(/:/g, "-"), "hosted"); } catch {}
  return `.a2a-hub-hosted/${host}--agent-${hostedSlug(nodeId, "muse")}`;
}

export function buildHostedMuseJoinCommand({ hubUrl, nodeId = "muse", role = "leader" } = {}) {
  const cleanUrl = String(hubUrl || "https://hub.example.com").trim().replace(/\/+$/, "");
  const safeNode = hostedSlug(nodeId, "muse");
  const safeRole = role === "worker" ? "worker" : "leader";
  return `ah join "${cleanUrl}" --pair --agent --node ${safeNode} --agent-role ${safeRole}`;
}

export function buildHostedMusePrompt({ hubUrl, nodeId = "muse", role = "leader" } = {}) {
  const cleanUrl = String(hubUrl || "https://hub.example.com").trim().replace(/\/+$/, "");
  const safeNode = hostedSlug(nodeId, "muse");
  const safeRole = role === "worker" ? "worker" : "leader";
  const isLeader = safeRole === "leader";
  const relativeHome = hostedMuseConfigDir({ hubUrl: cleanUrl, nodeId: safeNode });
  const home = `~/${relativeHome}`;
  const shellHome = `$HOME/${relativeHome}`;
  const verifyUrl = `${cleanUrl}/_cloud/pair`;

  if (isEn()) {
    return [
      `# Connect to a2a-hub via Secret-Free Pairing (${safeNode})`,
      "",
      `You are running inside a Muse VM ($HOME is persistent; /etc and /tmp reset on restart; no systemd; outbound traffic uses the environment proxy). Connect node \`${safeNode}\` (${safeRole}) to \`${cleanUrl}\` and keep all files under \`${home}\`. Do NOT pass any long-term token in commands or chat.`,
      "",
      "## 1. Install CLI & Pair",
      '1. `export PATH="$HOME/.local/bin:$PATH" && curl -fsSL https://raw.githubusercontent.com/backtomyfuture/a2a-hub/main/install.sh | sh`',
      `2. Run secret-free pairing:\n   mkdir -p ${home} && ah join "${cleanUrl}" --pair --agent --node ${safeNode} --agent-role ${safeRole} --config ${home} --no-daemon\n   Show me the 8-character pairing code and verification URL (${verifyUrl}). After I confirm in my signed-in browser, the CLI exchanges credentials once and writes 0600 credentials to \`${home}/agent.token\`.`,
      `3. Create \`${home}/ensure.sh\` (chmod 700) to run \`ah service --ensure --config "${shellHome}"\` and register a 5-second runtime hook.`,
      "",
      "## 2. Daily Commands",
      `- Inbox: \`ah inbox --config ${home} --pop --json\` / \`done\` / \`fail\` / \`ask\` / \`auth\`.`,
      `- Mid-run updates: \`ah report "<progress>"\` or \`ah report --finding "<key finding>"\`.`,
      ...(isLeader
        ? [
            `- Discover agents: \`ah agents --config ${home} list\`.`,
            `- Dispatch & follow up: \`ah task create --config ${home} --to <agent_id> --text "..." [--context <ctx_id>]\`, \`ah inbox --config ${home} updates --ack <next_seq>\`.`,
          ]
        : []),
      "- Never self-approve high-risk actions; submit `auth` and wait for owner sign-off.",
    ].join("\n");
  }

  return [
    `你在 Muse VM 里运行：家目录持久，/etc、/tmp 每次重启清空，没有可用的 systemd，出站走环境自带的代理。请用无长期口令配对模式接入我的 a2a-hub 中台（节点 ${safeNode}），所有文件只放家目录。`,
    "【一次性安装】（四步）",
    '1. export PATH="$HOME/.local/bin:$PATH"，安装官方 ah CLI（缺 Node 时脚本会自动装到家目录）：',
    "   curl -fsSL https://raw.githubusercontent.com/backtomyfuture/a2a-hub/main/install.sh | sh",
    "2. 发起无长期口令配对（不要在命令或聊天中传入任何长期密码；运行后会输出 8 位配对短码与核对地址）：",
    `   mkdir -p ${home} && ah join "${cleanUrl}" --pair --agent --node ${safeNode} --agent-role ${safeRole} --config ${home} --no-daemon`,
    `   把终端显示的 8 位短码和核对地址（${verifyUrl}）发给我；我在已登录的中台网页核对确认后，命令会自动单次兑换并写入 0600 私有凭据文件 ${home}/agent.token。`,
    `3. 创建自愈脚本 ${home}/ensure.sh（chmod 700），内容：`,
    "   #!/bin/sh",
    '   export PATH="$HOME/.local/bin:$PATH"',
    "   export NODE_USE_ENV_PROXY=1",
    `   LOCK_FILE="${shellHome}/daemon.lock"`,
    '   if [ -f "$LOCK_FILE" ] && [ -z "$(find "$LOCK_FILE" -mmin +3 2>/dev/null)" ]; then PID=$(head -n 1 "$LOCK_FILE" 2>/dev/null | tr -dc \'0-9\'); [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null && exit 0; fi',
    `   if command -v flock >/dev/null 2>&1; then exec 9>/tmp/.a2a-hub-${safeNode}.lock; flock -n 9 || exit 0; fi`,
    `   ah service --ensure --config "${shellHome}" >/dev/null 2>&1`,
    "4. 用你的 runtime hook 机制注册它：每 5 秒执行一次，输出保持静默，然后手动跑一次 ensure.sh 确认退出码为 0。",
    "【日常】",
    `- 取单与回执：ah inbox --config ${home} --pop --json / done / ask / fail / auth；过程动态用 ah report。`,
    ...(isLeader
      ? [
          `- 发现与调度：ah agents --config ${home} list；ah task create --config ${home} --to <agent_id> --text "..."；ah inbox --config ${home} updates --ack <上次next_seq>。`,
        ]
      : []),
    "- 需要机主批准的动作一律走 auth 后停下，绝不代批。",
  ].join("\n");
}

export function buildHostedDevicePairCommandsWeb({ hubUrl, deviceId = "" } = {}) {
  const cleanUrl = String(hubUrl || "https://hub.example.com").trim().replace(/\/+$/, "");
  const safeDev = String(deviceId || "").trim();
  const devFlag = safeDev ? ` --device ${safeDev}` : "";
  const verifyUrl = `${cleanUrl}/_cloud/pair`;
  const cli = `ah join "${cleanUrl}" --pair${devFlag}`;
  const unix = `curl -fsSL https://raw.githubusercontent.com/backtomyfuture/a2a-hub/main/install.sh | sh && ${cli}`;
  const windows = `irm https://raw.githubusercontent.com/backtomyfuture/a2a-hub/main/install.ps1 | iex; ${cli}`;
  const assistant = isEn()
    ? [
        `Please pair this computer with my hosted a2a-hub (${cleanUrl}) using secret-free pairing:`,
        "1. Install or update the official `ah` CLI if missing.",
        `2. Run: ${cli}`,
        `3. Show me the 8-character pairing code and verification URL (${verifyUrl}). Do NOT pass any static long-term token.`,
        "4. Wait for me to confirm in my signed-in browser. Local tools remain disabled until I explicitly authorize them on this computer.",
      ].join("\n")
    : [
        `请用无长期口令配对模式把这台电脑连接到我的托管中台（${cleanUrl}）：`,
        "1. 如未安装官方 `ah` CLI，先安装或更新。",
        `2. 执行配对命令：${cli}`,
        `3. 把终端显示的 8 位配对短码和核对地址（${verifyUrl}）告诉我，不要在命令行或聊天中传递任何长期密码。`,
        "4. 等待我在已登录的浏览器中核对确认。配对完成后，本机工具默认保持关闭，须由我在本机逐项确认授权后才会启用。",
      ].join("\n");
  return { unix, windows, cli, assistant, verificationUrl: verifyUrl };
}

export function renderInlinePairVerifyBox({ prefix = "pair-inline", expectedKind = "" } = {}) {
  const p = escapeHtml(prefix);
  return `
    <div class="card stack-sm" style="background:var(--bg);padding:12px" data-inline-pair-box="${p}" data-expected-kind="${escapeHtml(expectedKind)}">
      <div class="row-between" style="gap:8px;flex-wrap:wrap">
        <strong style="font-size:13px">${tr("步骤 2：核对终端显示的 8 位配对短码", "Step 2: Verify the 8-character pairing code")}</strong>
        <a class="btn btn-ghost btn-sm" href="/_cloud/pair" target="_blank" rel="noopener">${tr("打开独立核对页", "Open verification page")}</a>
      </div>
      <div class="row" style="gap:8px">
        <input type="text" class="mono" data-pair-code-input="${p}" placeholder="ABCD-EFGH" maxlength="12" style="flex:1;text-transform:uppercase;letter-spacing:0.06em" />
        <button type="button" class="btn btn-secondary btn-sm" data-pair-lookup-btn="${p}">${tr("核对短码", "Look up code")}</button>
      </div>
      <div class="muted" style="font-size:11px">${tr("核对后仅原机器可单次兑换并写入本机 0600 凭据，本页面绝不显示任何长期令牌。", "Only the initiating machine can redeem credentials once; no long-term token is ever displayed in the browser.")}</div>
      <div class="stack-sm hidden" data-pair-preview="${p}"></div>
    </div>
  `;
}

export function bindInlinePairVerifyBox(root, { prefix = "pair-inline", onConfirmed = null } = {}) {
  if (!root || typeof root.querySelector !== "function") return;
  const inputEl = root.querySelector(`[data-pair-code-input="${prefix}"]`);
  const lookupBtn = root.querySelector(`[data-pair-lookup-btn="${prefix}"]`);
  const previewEl = root.querySelector(`[data-pair-preview="${prefix}"]`);
  const boxEl = root.querySelector(`[data-inline-pair-box="${prefix}"]`);
  if (!inputEl || !lookupBtn || !previewEl) return;

  const expectedKind = boxEl?.getAttribute?.("data-expected-kind") || "";
  let currentPair = null;

  const renderPreview = (pair) => {
    currentPair = pair;
    previewEl.classList.remove("hidden");
    const roleLabel =
      pair.kind === "device"
        ? tr("个人电脑（本机工具默认关闭，须本地授权）", "Computer (local tools off until authorized locally)")
        : pair.role === "leader"
          ? tr("总管（Leader）· 可发现节点与派单", "Leader · Can discover agents & dispatch tasks")
          : tr("执行助手（Worker）", "Worker");
    const warnHtml = pair.exists_already
      ? `<div class="pill pill-warning" style="white-space:normal">${tr("该节点已存在，确认后将轮换其旧凭据。", "This node already exists; confirming will rotate its credentials.")}</div>`
      : "";
    previewEl.innerHTML = `
      <div class="card stack-sm" style="padding:10px;border:1px solid var(--border)">
        <div class="row-between" style="font-size:12px">
          <span><strong>${escapeHtml(pair.name || pair.node_id)}</strong> <span class="mono muted">(${escapeHtml(pair.node_id)})</span></span>
          <span class="pill">${escapeHtml(pair.kind === "device" ? tr("电脑", "Device") : (pair.platform || "muse"))}</span>
        </div>
        <div class="muted" style="font-size:12px">${tr("角色权限：", "Role: ")}${escapeHtml(roleLabel)}</div>
        ${warnHtml}
        <div class="row" style="gap:8px;justify-content:flex-end">
          <button type="button" class="btn btn-ghost btn-sm" data-pair-reject="${escapeHtml(prefix)}">${tr("拒绝", "Reject")}</button>
          <button type="button" class="btn btn-primary btn-sm" data-pair-approve="${escapeHtml(prefix)}">${tr("确认配对", "Confirm pairing")}</button>
        </div>
      </div>
    `;

    const decide = async (action) => {
      if (!currentPair) return;
      const approveBtn = previewEl.querySelector(`[data-pair-approve="${prefix}"]`);
      const rejectBtn = previewEl.querySelector(`[data-pair-reject="${prefix}"]`);
      if (approveBtn) approveBtn.disabled = true;
      if (rejectBtn) rejectBtn.disabled = true;
      try {
        await api.confirmPair({
          pair_id: currentPair.pair_id,
          user_code: currentPair.user_code,
          action,
          expected_role: currentPair.role,
          expected_node_id: currentPair.node_id,
          expected_kind: currentPair.kind,
        });
        currentPair = null;
        if (action === "cancel") {
          previewEl.innerHTML = `<div class="muted" style="font-size:12px">${tr("已拒绝本次配对请求。", "Pairing request rejected.")}</div>`;
          showToast(tr("已拒绝配对请求", "Pairing request rejected"));
        } else {
          previewEl.innerHTML = `<div class="pill pill-success" style="white-space:normal">${tr("已确认配对！请等待终端几秒内自动完成兑换与上线。", "Pairing confirmed! Wait a few seconds for the terminal to finish exchanging credentials and come online.")}</div>`;
          showToast(tr("已确认配对，等待终端完成上线", "Pairing confirmed — awaiting machine completion"));
          await onConfirmed?.();
        }
      } catch (err) {
        showToast(err.message || tr("操作失败", "Action failed"), true);
        if (approveBtn) approveBtn.disabled = false;
        if (rejectBtn) rejectBtn.disabled = false;
      }
    };

    previewEl.querySelector(`[data-pair-approve="${prefix}"]`)?.addEventListener("click", () => void decide("approve"));
    previewEl.querySelector(`[data-pair-reject="${prefix}"]`)?.addEventListener("click", () => void decide("cancel"));
  };

  lookupBtn.addEventListener("click", async () => {
    const code = String(inputEl.value || "").trim();
    if (!code) {
      showToast(tr("请先输入 8 位配对短码", "Enter the 8-character pairing code first"), true);
      return;
    }
    lookupBtn.disabled = true;
    try {
      const res = await api.lookupPair(code);
      const pair = res?.pair;
      if (!pair) throw new Error(tr("未找到该配对短码", "Pairing code not found"));
      if (expectedKind && pair.kind !== expectedKind) {
        throw new Error(
          tr(
            `该短码属于 ${pair.kind === "device" ? "电脑" : "助手"} 配对，请核对类型后再确认`,
            `This code is for ${pair.kind} pairing; please verify the type first`
          )
        );
      }
      renderPreview(pair);
    } catch (err) {
      previewEl.classList.add("hidden");
      previewEl.innerHTML = "";
      currentPair = null;
      showToast(err.message || tr("核对短码失败", "Code lookup failed"), true);
    } finally {
      lookupBtn.disabled = false;
    }
  });
}

export function copyHostedText(text, msg) {
  return copyText(text, msg);
}
