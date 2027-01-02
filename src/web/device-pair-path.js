// 配对设备的路径与本机授权命令，供首屏及配对界面共用。
export function resolveHubUrlForOnboarding(state = null) {
  const fromState = String(state?.hub_url || "").trim().replace(/\/+$/, "");
  let origin = "";
  try { origin = typeof location !== "undefined" && location.origin !== "null" ? String(location.origin).replace(/\/+$/, "") : ""; } catch {}
  const loopback = (value) => {
    try { return ["localhost", "127.0.0.1", "[::1]", "::1"].includes(new URL(value).hostname.toLowerCase()); } catch { return false; }
  };
  if (fromState && !(loopback(fromState) && origin && !loopback(origin))) return fromState;
  return origin || fromState || "http://127.0.0.1:8787";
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
export function uiCommandForDir(dir) {
  return dir.startsWith("%USERPROFILE%")
    ? `ah ui --config "${dir.replace("%USERPROFILE%", "$env:USERPROFILE")}"`
    : `ah ui --config ${dir}`;
}

export function buildDeviceUiCommand(device, { hubUrl = "", platform = "" } = {}) {
  const caps = device?.capabilities && typeof device.capabilities === "object" ? device.capabilities : null;
  if (device?.is_local) return "ah ui";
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
