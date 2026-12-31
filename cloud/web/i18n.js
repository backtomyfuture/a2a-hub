// 云端门户零依赖中英文文案字典。

const STORAGE_KEY = "ah_cloud_locale";

export const MESSAGES = {
  "zh-CN": {
    brandSub: "个人多 Agent 协作中台托管云",
    langToggle: "English",
    logout: "退出登录",
    ssoPendingTitle: "正在为你继续登录个人中台",
    ssoPendingDesc: "完成身份验证后将自动安全跳回你的专属中台。",
    ssoContinueBtn: "继续进入中台",
    loginTitle: "登录你的个人中台",
    loginSubtitle: "使用邮箱验证码或 Google 登录，首次登录将自动为你开通独立隔离的个人中台。",
    emailLabel: "电子邮箱",
    sendOtpBtn: "获取 6 位验证码",
    otpLabel: "6 位验证码",
    verifyOtpBtn: "验证并登录",
    resendOtpBtn: "重新发送",
    resendCountdown: "重新发送 ({sec}s)",
    otpSentHint: "验证码已发送至 {email}，5 分钟内有效（最多尝试 3 次）。",
    orDivider: "或",
    googleLoginBtn: "使用 Google 账号登录",
    boundaryTitle: "隔离与数据边界说明",
    boundaryItem1: "每户独立 SQLite 数据库、独立密钥与独立附件目录，户间严格隔离。",
    boundaryItem2: "你仍使用自己的助手账号与模型额度，平台不代付模型费用。",
    boundaryItem3: "可随时导出清理凭据并停用自动化的离线数据包用于自托管恢复，或申请冻结并异步清理云端主存数据。",
    boundaryItem4: "本服务由平台托管运行并可接触存储内容（含任务正文、消息与附件），请按需评估是否存放敏感信息。",
    hubCardTitle: "我的个人中台",
    hubCardSub: "独立子域与专属隔离存储，关掉网页也能继续完成协作。",
    provisioningMsg: "正在为你准备专属中台，请稍候…",
    retryProvisionBtn: "重试开通",
    tenantDeletedEmptyMsg: "你之前已主动删除个人中台，当前账号下没有运行中的中台。如需再次使用，可点击下方按钮重新开通新子域。",
    reprovisionBtn: "重新开通个人中台",
    tenantUrlLabel: "专属地址",
    openHubBtn: "进入我的中台",
    stateActive: "运行中",
    stateProvisioning: "开通中",
    stateSuspended: "已冻结",
    stateDeleting: "删除中",
    stateDeleted: "已注销",
    stateNone: "未开通",
    reauthTitle: "敏感操作身份验证（5 分钟有效）",
    reauthDesc: "导出备份、下载数据包或注销删除中台前，需在近 5 分钟内完成一次身份复核。",
    reauthOk: "已验证（剩余 {sec} 秒）",
    reauthNeeded: "需重新验证",
    reauthSendBtn: "发送复核验证码到当前邮箱",
    reauthGoogleBtn: "使用 Google 账号重新验证",
    reauthAccountMismatch: "Google 验证使用了另一个账号；已切换账号，请重新登录原账号后再操作。",
    reauthVerifyBtn: "确认验证码",
    reauthSentMsg: "复核验证码已发送到你的登录邮箱。",
    reauthDoneMsg: "身份复核成功，5 分钟内可执行导出或删除操作。",
    exportTitle: "带走我的数据（离线导出）",
    exportDesc: "生成数据库快照与有效附件的离线包，导出时自动清除平台/助手/OAuth/定时检查凭据并停用全部自动化与设备；任务正文、消息与附件中您自行写入的秘密仍会保留，请妥善保管并在自托管端核对后再重新授权。",
    exportCreateBtn: "创建数据导出",
    refreshBtn: "刷新",
    exportRefreshing: "正在刷新导出列表…",
    exportEmpty: "暂无导出任务。",
    exportCreatedMsg: "已提交导出任务，正在后台打包中…",
    exportDownloadBtn: "下载数据包",
    exportUnavailable: "导出服务暂未启用。",
    deleteTitle: "删除我的中台与数据",
    deleteDesc: "确认后将立即冻结中台、撤销外部授权与会话、取消导出并异步清理主存数据库与附件；历史加密备份按默认 30 天保留目标滚动清除，必要删除与审计记录及不可复用子域 slug 将保留。",
    deleteConfirmLabel: "请输入你的中台标识（{slug}）以确认删除",
    deleteAckText: "我已了解中台将立即冻结并异步清理主存，备份按默认 30 天目标滚动清除，且必要的删除记录与当前子域占位将永久保留不再复用。",
    deleteSubmitBtn: "确认冻结并删除中台",
    deleteSlugMismatch: "输入的中台标识与当前中台不一致。",
    deleteSubmittedMsg: "删除请求已受理，中台已冻结并进入主存异步清理流程（备份按默认 30 天目标清除，必要删除记录将保留）。",
    ssoRedirecting: "正在安全签发单次票据并跳转至你的中台…",
    waitlistText: "当前云端容量暂满，未占用正式名额，请在 {sec} 秒后重试。",
    logoutFailed: "退出登录失败，当前会话可能仍然有效，请重试。",
    networkError: "网络请求失败，请稍后重试。",
  },
  en: {
    brandSub: "Hosted Personal Multi-Agent Hub",
    langToggle: "中文",
    logout: "Sign out",
    ssoPendingTitle: "Continuing sign-in to your hub",
    ssoPendingDesc: "Once verified, you will be redirected securely back to your dedicated hub.",
    ssoContinueBtn: "Continue to Hub",
    loginTitle: "Sign in to your personal hub",
    loginSubtitle: "Sign in with email verification code or Google. Your isolated personal hub is provisioned automatically on first sign-in.",
    emailLabel: "Email address",
    sendOtpBtn: "Send 6-digit code",
    otpLabel: "6-digit code",
    verifyOtpBtn: "Verify & Sign in",
    resendOtpBtn: "Resend code",
    resendCountdown: "Resend ({sec}s)",
    otpSentHint: "Code sent to {email}. Valid for 5 minutes (up to 3 attempts).",
    orDivider: "or",
    googleLoginBtn: "Continue with Google",
    boundaryTitle: "Isolation & Data Boundaries",
    boundaryItem1: "Each tenant has its own SQLite database, secret key, and isolated attachment directory.",
    boundaryItem2: "You keep using your own assistant accounts and model quotas; the platform does not proxy model billing.",
    boundaryItem3: "Export a credential-stripped offline archive (with automations paused) for self-hosted recovery, or request hub freeze and asynchronous primary-storage erasure.",
    boundaryItem4: "This service is hosted and platform operators can access stored content (including task text, messages, and attachments); evaluate sensitive data accordingly.",
    hubCardTitle: "My Personal Hub",
    hubCardSub: "Dedicated subdomain and isolated storage that keeps collaborating even when the tab is closed.",
    provisioningMsg: "Provisioning your dedicated hub, please wait…",
    retryProvisionBtn: "Retry provisioning",
    tenantDeletedEmptyMsg: "You previously deleted your personal hub, so this account currently has no active hub. Click below if you want to provision a new hub on a fresh subdomain.",
    reprovisionBtn: "Provision a New Hub",
    tenantUrlLabel: "Dedicated URL",
    openHubBtn: "Open My Hub",
    stateActive: "Active",
    stateProvisioning: "Provisioning",
    stateSuspended: "Suspended",
    stateDeleting: "Deleting",
    stateDeleted: "Deleted",
    stateNone: "Not provisioned",
    reauthTitle: "Recent Verification for Sensitive Actions (5 min)",
    reauthDesc: "Creating/downloading exports or deleting your hub requires identity re-verification within the last 5 minutes.",
    reauthOk: "Verified ({sec}s left)",
    reauthNeeded: "Re-verification required",
    reauthSendBtn: "Send verification code to my email",
    reauthGoogleBtn: "Verify again with Google",
    reauthAccountMismatch: "Google verified a different account. Sign back in to your original account before continuing.",
    reauthVerifyBtn: "Confirm code",
    reauthSentMsg: "Verification code sent to your signed-in email.",
    reauthDoneMsg: "Re-verification succeeded. Valid for 5 minutes.",
    exportTitle: "Take Your Data (Offline Export)",
    exportDesc: "Creates an offline snapshot of your database and active attachments with platform, agent, OAuth, and schedule-check credentials stripped and all automations/devices paused. Content you wrote into tasks, messages, or attachments may still contain secrets—store the archive safely and re-authorize after verifying in self-hosted mode.",
    exportCreateBtn: "Create Export",
    refreshBtn: "Refresh",
    exportRefreshing: "Refreshing export list…",
    exportEmpty: "No export jobs yet.",
    exportCreatedMsg: "Export job queued and building in the background…",
    exportDownloadBtn: "Download bundle",
    exportUnavailable: "Export service is not enabled yet.",
    deleteTitle: "Delete My Hub & Data",
    deleteDesc: "Once confirmed, your hub is immediately frozen, external grants and sessions are revoked, exports are canceled, and primary database/attachments are asynchronously purged. Encrypted backups follow a default 30-day purge target; minimal audit logs, anti-resurrection deletion records, and retired subdomain slugs are retained.",
    deleteConfirmLabel: "Type your hub slug ({slug}) to confirm deletion",
    deleteAckText: "I understand my hub will be frozen immediately, primary storage will be purged asynchronously, backups follow a default 30-day purge target, and required deletion records and retired slug remain permanently reserved.",
    deleteSubmitBtn: "Confirm Freeze & Delete Hub",
    deleteSlugMismatch: "Entered slug does not match your hub slug.",
    deleteSubmittedMsg: "Deletion accepted; your hub is frozen and primary storage erasure is running asynchronously (backups follow a default 30-day purge target; required deletion records are retained).",
    ssoRedirecting: "Issuing one-time ticket and redirecting to your hub…",
    waitlistText: "Cloud capacity is temporarily full. Please retry in {sec} seconds.",
    logoutFailed: "Sign-out failed; your session may still be active. Please retry.",
    networkError: "Network request failed. Please try again.",
  },
};

export function detectInitialLocale() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === "zh-CN" || saved === "en") return saved;
  } catch {}
  const nav = String(navigator.language || "zh-CN").toLowerCase();
  return nav.startsWith("zh") ? "zh-CN" : "en";
}

let currentLocale = detectInitialLocale();

export function getLocale() {
  return currentLocale;
}

export function setLocale(next) {
  currentLocale = next === "en" ? "en" : "zh-CN";
  try {
    localStorage.setItem(STORAGE_KEY, currentLocale);
  } catch {}
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.lang = currentLocale;
  }
  return currentLocale;
}

export function t(key, vars = {}) {
  const dict = MESSAGES[currentLocale] || MESSAGES["zh-CN"];
  let text = dict[key] ?? MESSAGES["zh-CN"][key] ?? key;
  for (const [k, v] of Object.entries(vars || {})) {
    text = text.replaceAll(`{${k}}`, String(v));
  }
  return text;
}

export function pickApiError(data, fallbackKey = "networkError") {
  if (data && typeof data === "object") {
    const zhMsg =
      (typeof data.message === "string" && data.message.trim()) ||
      (data.code && typeof data.error === "string" && data.error.trim()) ||
      "";
    const enMsg =
      (typeof data.message_en === "string" && data.message_en.trim()) ||
      (typeof data.error_en === "string" && data.error_en.trim()) ||
      "";
    if (currentLocale === "en") {
      if (enMsg) return enMsg;
      if (zhMsg) return zhMsg;
    } else {
      if (zhMsg) return zhMsg;
      if (enMsg) return enMsg;
    }
  }
  return t(fallbackKey);
}
