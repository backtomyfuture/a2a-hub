// 统一 CLI 轻量参数解析（`ah` 主入口及 inbox/present/schedule 子命令共用）。

const BOOLEAN_FLAGS = new Set([
  "all",
  "yes",
  "help",
  "version",
  "service",
  "system",
  "user",
  "ensure",
  "remove",
  "uninstall",
  "force",
  "skip-skill",
  "auto-token",
  "init-only",
  "setup-only",
  "no-daemon",
  "no-device",
  "pop",
  "json",
  "enabled",
  "online",
  "check",
  "new",
  "advance",
  "full",
  "include-working",
  "retryable",
  "probe-models",
  "coordinator",
  "test",
  "finding",
  "browser",
  "no-browser",
  "no-open",
  "revoke",
  "confirm-replay",
  "pair",
]);

const REPEATABLE_FLAGS = new Set(["attach", "ack"]);

export function parseSimpleFlags(argv) {
  const out = { _: [] };
  const assignFlag = (key, val) => {
    if (REPEATABLE_FLAGS.has(key)) {
      if (!Array.isArray(out[key])) out[key] = out[key] ? [out[key]] : [];
      out[key].push(val);
    } else {
      out[key] = val;
    }
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h") {
      out.help = true;
    } else if (a === "-v") {
      out.version = true;
    } else if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 2) {
        assignFlag(a.slice(2, eq), a.slice(eq + 1));
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith("-")) {
          assignFlag(key, next);
          i++;
        } else {
          assignFlag(key, true);
        }
      }
    } else {
      out._.push(a);
    }
  }
  return out;
}

export const OFFLINE_COMMANDS = new Set(["workers", "service", "mcp", "report", "ui"]);
export const CLIENT_REQUEST_COMMANDS = new Set([
  "agents",
  "task",
  "workflow",
  "flow",
  "inbox",
  "present",
  "schedule",
  "file",
  "doctor",
]);

// 识别本地回环 Hub URL（127.0.0.1 / localhost / ::1 / [::1]），跳过不必要的代理重拉起冷启动。
export function isLoopbackHubUrl(rawUrl) {
  const raw = String(rawUrl || "").trim();
  if (!raw) return false;
  let host = "";
  try {
    const withProto = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) ? raw : `http://${raw}`;
    host = new URL(withProto).hostname.toLowerCase();
  } catch {
    host = raw.toLowerCase();
  }
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  return bare === "127.0.0.1" || bare === "localhost" || bare === "::1";
}

export function shouldReexecWithProxy({ cmd = "", hubUrl = "", env = process.env } = {}) {
  if (!env || env.NODE_USE_ENV_PROXY === "1" || env.__AH_PROXY_REEXEC === "1") return false;
  const hasProxy = Boolean(
    env.HTTPS_PROXY ||
    env.https_proxy ||
    env.HTTP_PROXY ||
    env.http_proxy ||
    env.ALL_PROXY ||
    env.all_proxy
  );
  if (!hasProxy) return false;
  const c = String(cmd || "").trim();
  if (!c || OFFLINE_COMMANDS.has(c)) return false;
  if (CLIENT_REQUEST_COMMANDS.has(c) && isLoopbackHubUrl(hubUrl)) {
    return false;
  }
  return true;
}
