// 统一电脑短码配对、版本核验、本机授权目录指引与内联短码核对组件（Browser ESM，零外部依赖）。
// 仅依赖服务端通过 /api/v1/auth/session 下发的 capabilities 与设备 sync 上报的 capabilities，不做任何部署类型判断。

import { api } from "./api.js";
import { isEn, tr } from "./i18n.js";
import { copyText, escapeHtml, showToast } from "./utils.js";

export function resolveHubUrlForOnboarding(state = null) {
  const fromState = String(state?.hub_url || "").trim().replace(/\/+$/, "");
  if (fromState) return fromState;
  try {
    if (typeof location !== "undefined" && location.origin && location.origin !== "null") {
      return String(location.origin).replace(/\/+$/, "");
    }
  } catch {}
  return "http://127.0.0.1:8787";
}

export function sanitizeDeviceSlug(value, fallback = "my-computer") {
  const slug = String(value || "")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  if (!slug || slug === "." || slug === "..") return fallback;
  return slug;
}

export function suggestNextDeviceId(devices = []) {
  const existing = new Set(
    (Array.isArray(devices) ? devices : [])
      .map((d) => String(d?.id || "").trim().toLowerCase())
      .filter(Boolean)
  );
  if (!existing.has("my-computer")) return "my-computer";
  for (let i = 2; i <= 99; i += 1) {
    const candidate = `my-computer-${i}`;
    if (!existing.has(candidate)) return candidate;
  }
  return "my-computer-new";
}

export function isGrantControlledDevice(device) {
  if (!device || typeof device !== "object") return false;
  const caps = device.capabilities && typeof device.capabilities === "object" ? device.capabilities : null;
  return Boolean(
    caps?.grant_controlled === true ||
    caps?.remote_settings_source === "grant_locked" ||
    caps?.paired_config_dir
  );
}

function isWindowsPlatform(platform = "") {
  const p = String(platform || "").trim().toLowerCase();
  return p === "win32" || p === "windows" || p.startsWith("win32") || p.startsWith("windows");
}

// 与 src/cli/pair.mjs 的 resolvePairConfigDir 保持完全一致的目录约定：
// ~/.a2a-hub-paired/<hostSlug>--device-<deviceSlug>
export function resolvePairedDeviceConfigDir({ hubUrl, deviceId = "my-computer", platform = "" } = {}) {
  let hostSlug = "hub";
  try {
    const u = new URL(String(hubUrl || ""));
    hostSlug = sanitizeDeviceSlug(u.host.replace(/:/g, "-"), "hub");
  } catch {}
  const devSlug = sanitizeDeviceSlug(deviceId, "device");
  const folderName = `${hostSlug}--device-${devSlug}`;
  const isWin = isWindowsPlatform(platform);
  return isWin
    ? `%USERPROFILE%\\.a2a-hub-paired\\${folderName}`
    : `~/.a2a-hub-paired/${folderName}`;
}

// 上报路径使用平台占位符，复制到 PowerShell 时改用它支持的环境变量语法。
function uiCommandForDir(dir) {
  return dir.startsWith("%USERPROFILE%")
    ? `ah ui --config "${dir.replace("%USERPROFILE%", "$env:USERPROFILE")}"`
    : `ah ui --config ${dir}`;
}

export function buildDeviceUiCommand(device, { hubUrl = "", platform = "" } = {}) {
  const caps = device?.capabilities && typeof device.capabilities === "object" ? device.capabilities : null;
  const reportedDir = typeof caps?.paired_config_dir === "string" ? caps.paired_config_dir.trim() : "";
  if (reportedDir) {
    return uiCommandForDir(reportedDir);
  }
  if (isGrantControlledDevice(device) && device?.id) {
    const dir = resolvePairedDeviceConfigDir({
      hubUrl: hubUrl || resolveHubUrlForOnboarding(),
      deviceId: device.id,
      platform: platform || device.platform || "",
    });
    return uiCommandForDir(dir);
  }
  return "ah ui";
}

export function buildPairVersionCheckCommand(platform = "unix") {
  if (String(platform || "").toLowerCase() === "windows") {
    return 'ah --version; ah --help --all | Select-String -SimpleMatch -Pattern "--pair"';
  }
  return 'ah --version && ah --help --all | grep -F -- "--pair"';
}

function escapeDoubleQuotedArg(raw, { powershell = false } = {}) {
  const clean = String(raw || "").replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 80);
  if (!clean) return "";
  if (powershell) {
    return clean.replace(/[`"$]/g, "`$&");
  }
  return clean.replace(/["`$\\]/g, "\\$&");
}

export function buildDevicePairCommands({
  hubUrl = "",
  deviceId = "",
  deviceName = "",
  existingDevices = [],
} = {}) {
  const cleanUrl = String(hubUrl || resolveHubUrlForOnboarding()).trim().replace(/\/+$/, "");
  const fallbackSlug = suggestNextDeviceId(existingDevices);
  const safeDev = sanitizeDeviceSlug(deviceId, fallbackSlug);
  const cleanName = String(deviceName || "").trim().slice(0, 80);
  const includeName = Boolean(cleanName && cleanName !== safeDev);
  const unixNameFlag = includeName ? ` --name "${escapeDoubleQuotedArg(cleanName)}"` : "";
  const winNameFlag = includeName ? ` --name "${escapeDoubleQuotedArg(cleanName, { powershell: true })}"` : "";

  const unix = `ah join "${cleanUrl}" --pair --device ${safeDev}${unixNameFlag}`;
  const windows = `ah join "${cleanUrl}" --pair --device ${safeDev}${winNameFlag}`;
  const verifyUrl = `${cleanUrl}/pair`;

  const unixConfigDir = resolvePairedDeviceConfigDir({ hubUrl: cleanUrl, deviceId: safeDev, platform: "unix" });
  const winConfigDir = resolvePairedDeviceConfigDir({ hubUrl: cleanUrl, deviceId: safeDev, platform: "windows" });
  const unixUiCommand = `ah ui --config ${unixConfigDir}`;
  const winUiCommand = uiCommandForDir(winConfigDir);
  const unixVersionCheck = buildPairVersionCheckCommand("unix");
  const winVersionCheck = buildPairVersionCheckCommand("windows");

  const assistant = isEn()
    ? [
        `Please pair this computer with my a2a-hub (${cleanUrl}) using short-code pairing:`,
        `1. Check that the installed ah CLI supports --pair:\n   macOS / Linux: ${unixVersionCheck}\n   Windows PowerShell: ${winVersionCheck}\n   If missing or --pair is not listed yet, install or update from a release or source build that includes device pairing support before continuing.`,
        `2. Run the pairing command (do NOT pass any static long-term token in commands or chat):\n   ${unix}`,
        `3. Show me the 8-character pairing code and verification URL (${verifyUrl}).`,
        `4. Wait for me to confirm in my signed-in browser. Credentials will be saved into the isolated directory ${unixConfigDir} with 0 enabled tools.`,
        `5. After pairing completes, I will run:\n   ${unixUiCommand}\n   (Windows: ${winUiCommand})\n   to authorize specific local tools and directories.`,
      ].join("\n")
    : [
        `请用短码配对模式把这台电脑接入我的 a2a-hub 中台（${cleanUrl}）：`,
        `1. 先检查本机 ah CLI 是否已支持 --pair：\n   macOS / Linux：${unixVersionCheck}\n   Windows PowerShell：${winVersionCheck}\n   若未安装或没有 --pair 项，请先从包含配对功能的发行/源码版本安装或更新，再继续下一步。`,
        `2. 执行配对命令（不要在命令或聊天里传入任何长期令牌）：\n   ${unix}`,
        `3. 把终端显示的 8 位配对短码和核对地址（${verifyUrl}）告诉我。`,
        `4. 等待我在已登录的浏览器中核对确认。兑换成功后凭据会写入独立目录 ${unixConfigDir}，默认零工具。`,
        `5. 配对完成后，请在该电脑运行以下命令打开本机授权界面勾选工具与目录：\n   ${unixUiCommand}\n   （Windows：${winUiCommand}）`,
      ].join("\n");

  return {
    hubUrl: cleanUrl,
    deviceId: safeDev,
    verificationUrl: verifyUrl,
    unix,
    windows,
    assistant,
    unixConfigDir,
    winConfigDir,
    unixUiCommand,
    winUiCommand,
    unixVersionCheck,
    winVersionCheck,
  };
}

export function renderInlinePairVerifyBox({ prefix = "pair-inline", hubUrl = "" } = {}) {
  const p = escapeHtml(prefix);
  const cleanHub = String(hubUrl || "").trim().replace(/\/+$/, "");
  return `
    <div class="card stack-sm" style="background:var(--bg);padding:12px" data-inline-pair-box="${p}" data-pair-hub-url="${escapeHtml(cleanHub)}">
      <div class="row-between" style="gap:8px;flex-wrap:wrap">
        <strong style="font-size:13px">${tr("步骤 2：核对终端显示的 8 位配对短码", "Step 2: Verify the 8-character pairing code")}</strong>
        <a class="btn btn-ghost btn-sm" href="/pair" target="_blank" rel="noopener">${tr("打开独立核对页", "Open verification page")}</a>
      </div>
      <div class="row" style="gap:8px">
        <input type="text" class="mono" data-pair-code-input="${p}" placeholder="ABCD-EFGH" maxlength="12" style="flex:1;text-transform:uppercase;letter-spacing:0.06em" />
        <button type="button" class="btn btn-secondary btn-sm" data-pair-lookup-btn="${p}">${tr("核对短码", "Look up code")}</button>
      </div>
      <div class="muted" style="font-size:11px">${tr("核对确认后，仅发起配对的原电脑可单次兑换凭据并写入独立配置目录；本页面绝不展示任何长期令牌。", "After confirmation, only the initiating computer can redeem credentials once into its isolated config directory; no long-term token is ever displayed here.")}</div>
      <div class="stack-sm hidden" data-pair-preview="${p}"></div>
    </div>
  `;
}

export function bindInlinePairVerifyBox(root, { prefix = "pair-inline", hubUrl = "", onConfirmed = null } = {}) {
  if (!root || typeof root.querySelector !== "function") return;
  const inputEl = root.querySelector(`[data-pair-code-input="${prefix}"]`);
  const lookupBtn = root.querySelector(`[data-pair-lookup-btn="${prefix}"]`);
  const previewEl = root.querySelector(`[data-pair-preview="${prefix}"]`);
  const boxEl = root.querySelector(`[data-inline-pair-box="${prefix}"]`);
  if (!inputEl || !lookupBtn || !previewEl) return;

  const resolvedHubUrl = String(hubUrl || boxEl?.getAttribute?.("data-pair-hub-url") || resolveHubUrlForOnboarding()).trim();
  let currentPair = null;

  const renderPreview = (pair) => {
    currentPair = pair;
    previewEl.classList.remove("hidden");
    const uiCmd = buildDeviceUiCommand(
      { id: pair.device_id, platform: pair.platform || "", capabilities: { grant_controlled: true } },
      { hubUrl: resolvedHubUrl, platform: pair.platform || "" }
    );
    const osText = [pair.platform, pair.os_info].filter(Boolean).join(" · ") || tr("个人电脑", "Computer");
    previewEl.innerHTML = `
      <div class="card stack-sm" style="padding:10px;border:1px solid var(--border)" data-pair-preview-card="${escapeHtml(pair.device_id)}">
        <div class="row-between" style="font-size:12px;gap:8px;flex-wrap:wrap">
          <span><strong>${escapeHtml(pair.name || pair.device_id)}</strong> <span class="mono muted">(${escapeHtml(pair.device_id)})</span></span>
          <span class="pill">${escapeHtml(osText)}</span>
        </div>
        <div class="muted" style="font-size:12px">${tr("权限说明：新配对电脑默认零工具，不会自动开放任何本机 CLI 或目录。", "Permissions: Newly paired computers start with zero enabled tools; no local CLI or folder is exposed automatically.")}</div>
        <div class="muted" style="font-size:11px">${tr("后续本机授权命令：", "Next local authorization command: ")}<span class="mono">${escapeHtml(uiCmd)}</span></div>
        <div class="row" style="gap:8px;justify-content:flex-end">
          <button type="button" class="btn btn-ghost btn-sm" data-pair-reject="${escapeHtml(prefix)}">${tr("拒绝", "Reject")}</button>
          <button type="button" class="btn btn-primary btn-sm" data-pair-approve="${escapeHtml(prefix)}">${tr("确认配对", "Confirm pairing")}</button>
        </div>
      </div>
    `;

    const decide = async (approve) => {
      if (!currentPair) return;
      const targetPair = currentPair;
      const approveBtn = previewEl.querySelector(`[data-pair-approve="${prefix}"]`);
      const rejectBtn = previewEl.querySelector(`[data-pair-reject="${prefix}"]`);
      if (approveBtn) approveBtn.disabled = true;
      if (rejectBtn) rejectBtn.disabled = true;
      try {
        const payload = {
          pair_id: targetPair.pair_id,
          user_code: targetPair.user_code,
          expected_device_id: targetPair.device_id,
        };
        if (approve) {
          await api.confirmPair(payload);
        } else {
          await api.rejectPair(payload);
        }
        currentPair = null;
        if (!approve) {
          previewEl.innerHTML = `<div class="muted" style="font-size:12px" data-pair-rejected-banner="1">${tr("已拒绝本次配对请求。", "Pairing request rejected.")}</div>`;
          showToast(tr("已拒绝配对请求", "Pairing request rejected"));
        } else {
          previewEl.innerHTML = `
            <div class="stack-sm" data-pair-confirmed-banner="${escapeHtml(targetPair.device_id)}">
              <div class="pill pill-success" style="white-space:normal">${tr("已确认配对！终端将在几秒内自动完成单次兑换并上线（默认零工具）。", "Pairing confirmed! The terminal will redeem credentials once and come online in a few seconds (zero tools enabled by default).")}</div>
              <div class="card stack-sm" style="padding:8px 10px;border:1px solid var(--border)">
                <div class="row-between" style="gap:8px;flex-wrap:wrap">
                  <span style="font-size:12px;font-weight:600">${tr("下一步：在该电脑运行本机授权", "Next: Authorize tools on that computer")}</span>
                  <button type="button" class="btn btn-secondary btn-sm" data-pair-copy-ui-cmd="${escapeHtml(prefix)}">${tr("复制命令", "Copy command")}</button>
                </div>
                <div class="code-box" style="font-size:12px">${escapeHtml(uiCmd)}</div>
              </div>
            </div>
          `;
          previewEl.querySelector(`[data-pair-copy-ui-cmd="${prefix}"]`)?.addEventListener("click", () => {
            void copyText(uiCmd, tr("已复制本机授权命令", "Copied local authorization command"));
          });
          showToast(tr("已确认配对，等待终端完成上线", "Pairing confirmed — awaiting computer completion"));
          await onConfirmed?.(targetPair);
        }
      } catch (err) {
        showToast(err.message || tr("操作失败", "Action failed"), true);
        if (approveBtn) approveBtn.disabled = false;
        if (rejectBtn) rejectBtn.disabled = false;
      }
    };

    previewEl.querySelector(`[data-pair-approve="${prefix}"]`)?.addEventListener("click", () => decide(true));
    previewEl.querySelector(`[data-pair-reject="${prefix}"]`)?.addEventListener("click", () => decide(false));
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
