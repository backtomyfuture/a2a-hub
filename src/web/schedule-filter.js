// 轻量定时筛选归一化纯函数：抽离自 views/schedules.js，避免首页首屏静态拖入 Schedules 家族。

export function normalizeScheduleFilter(rawFilter) {
  const f = String(rawFilter || "").trim().toLowerCase();
  if (f === "attention" || f === "abnormal" || f === "notify_failed") return "attention";
  if (f === "disabled" || f === "paused" || f === "muted") return "disabled";
  return "all";
}
