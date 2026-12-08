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
  "check",
  "new",
  "advance",
  "full",
  "include-working",
  "retryable",
  "probe-models",
  "coordinator",
]);

const REPEATABLE_FLAGS = new Set(["attach"]);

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
