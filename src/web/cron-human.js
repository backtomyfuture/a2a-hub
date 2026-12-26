// 零依赖人话时间与 5 段 Cron 双向转换及浏览器端触发预览工具（Browser ESM / Node 通用）。

import { isEn, tr } from "./i18n.js";

const DEFAULT_TZ = "Asia/Shanghai";

const MACRO_MAP = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};

const MONTH_ALIASES = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

const DOW_ALIASES = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
};

const WEEKDAY_PART_TO_DOW = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};

const DOW_CN = {
  0: "日",
  1: "一",
  2: "二",
  3: "三",
  4: "四",
  5: "五",
  6: "六",
};

const DOW_EN = {
  0: "Sun",
  1: "Mon",
  2: "Tue",
  3: "Wed",
  4: "Thu",
  5: "Fri",
  6: "Sat",
};

const MONTH_EN_SHORT = ["", "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const MON_FIRST_ORDER = [1, 2, 3, 4, 5, 6, 0];

function pad2(n) {
  return String(Math.max(0, Math.trunc(Number(n) || 0))).padStart(2, "0");
}

function clampInt(val, min, max, fallback) {
  if (val === undefined || val === null || val === "") return fallback;
  const n = Math.trunc(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

function sortMonFirst(days) {
  const uniq = [...new Set(days.map((d) => (Number(d) === 7 ? 0 : Number(d))).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))];
  return uniq.sort((a, b) => MON_FIRST_ORDER.indexOf(a) - MON_FIRST_ORDER.indexOf(b));
}

function parseSimpleDowField(rawDow) {
  const cleaned = String(rawDow || "")
    .trim()
    .toLowerCase()
    .replace(/[a-z]{3}/g, (m) => (DOW_ALIASES[m] !== undefined ? String(DOW_ALIASES[m]) : m));
  if (!cleaned || cleaned === "*" || cleaned.includes("/")) return null;
  const out = [];
  for (const seg of cleaned.split(",")) {
    const part = seg.trim();
    if (/^\d+$/.test(part)) {
      const v = Number(part);
      if (v < 0 || v > 7) return null;
      out.push(v === 7 ? 0 : v);
    } else if (/^(\d+)-(\d+)$/.test(part)) {
      const m = /^(\d+)-(\d+)$/.exec(part);
      const a = Number(m[1]);
      const b = Number(m[2]);
      if (a < 0 || b > 7 || a > b) return null;
      for (let v = a; v <= b; v++) out.push(v === 7 ? 0 : v);
    } else {
      return null;
    }
  }
  return out.length ? sortMonFirst(out) : null;
}

export function humanToCron({
  freq = "daily",
  hour = 9,
  minute = 0,
  weekdays = [1],
  monthDay = 1,
  intervalVal = 15,
  intervalUnit = "m",
  rawCron = "",
} = {}) {
  const h = clampInt(hour, 0, 23, 9);
  const m = clampInt(minute, 0, 59, 0);

  if (freq === "daily") {
    return { cron_expr: `${m} ${h} * * *`, every: null, interval_min: 1440 };
  }
  if (freq === "weekdays") {
    return { cron_expr: `${m} ${h} * * 1-5`, every: null, interval_min: 1440 };
  }
  if (freq === "weekly") {
    const days = sortMonFirst(Array.isArray(weekdays) ? weekdays : [weekdays]);
    const list = days.length ? days : [1];
    if (list.length === 5 && list.every((d, i) => d === i + 1)) {
      return { cron_expr: `${m} ${h} * * 1-5`, every: null, interval_min: 1440 };
    }
    return {
      cron_expr: `${m} ${h} * * ${list.join(",")}`,
      every: null,
      interval_min: Math.max(1440, Math.round(10080 / list.length)),
    };
  }
  if (freq === "monthly") {
    const d = clampInt(monthDay, 1, 31, 1);
    return { cron_expr: `${m} ${h} ${d} * *`, every: null, interval_min: 43200 };
  }
  if (freq === "interval") {
    const val = Math.max(1, clampInt(intervalVal, 1, 9999, 15));
    const unit = intervalUnit === "d" ? "d" : intervalUnit === "h" ? "h" : "m";
    if (unit === "m") {
      if (val === 1) return { cron_expr: "* * * * *", every: null, interval_min: 1 };
      if (val < 60 && 60 % val === 0) {
        return { cron_expr: `*/${val} * * * *`, every: null, interval_min: val };
      }
      if (val === 60) {
        return { cron_expr: "0 * * * *", every: null, interval_min: 60 };
      }
      return { cron_expr: "", every: `${val}m`, interval_min: val };
    }
    if (unit === "h") {
      if (val === 1) return { cron_expr: "0 * * * *", every: null, interval_min: 60 };
      if (val < 24 && 24 % val === 0) {
        return { cron_expr: `0 */${val} * * *`, every: null, interval_min: val * 60 };
      }
      return { cron_expr: "", every: `${val}h`, interval_min: val * 60 };
    }
    if (val === 1) {
      return { cron_expr: `${m} ${h} * * *`, every: null, interval_min: 1440 };
    }
    return { cron_expr: "", every: `${val}d`, interval_min: val * 1440 };
  }
  return {
    cron_expr: String(rawCron || "").trim(),
    every: null,
    interval_min: null,
  };
}

export function cronToHumanState(cronExpr = "", intervalMin = 60) {
  const base = {
    freq: "daily",
    hour: 9,
    minute: 0,
    weekdays: [1],
    monthDay: 1,
    intervalVal: 15,
    intervalUnit: "m",
    rawCron: String(cronExpr || "").trim(),
  };

  const raw = String(cronExpr || "").trim();
  if (!raw) {
    const mins = Math.max(1, Math.trunc(Number(intervalMin) || 60));
    if (mins >= 1440 && mins % 1440 === 0) {
      return { ...base, freq: "interval", intervalVal: mins / 1440, intervalUnit: "d" };
    }
    if (mins >= 60 && mins % 60 === 0) {
      return { ...base, freq: "interval", intervalVal: mins / 60, intervalUnit: "h" };
    }
    return { ...base, freq: "interval", intervalVal: mins, intervalUnit: "m" };
  }

  const expanded = MACRO_MAP[raw.toLowerCase()] || raw;
  const fields = expanded.split(/\s+/);
  if (fields.length !== 5) {
    return { ...base, freq: "custom", rawCron: raw };
  }

  const [minF, hrF, domF, monF, dowF] = fields;
  if (monF !== "*") {
    return { ...base, freq: "custom", rawCron: raw };
  }

  if (minF === "*" && hrF === "*" && domF === "*" && dowF === "*") {
    return { ...base, freq: "interval", intervalVal: 1, intervalUnit: "m" };
  }
  const minStep = /^\*\/(\d+)$/.exec(minF);
  if (minStep && hrF === "*" && domF === "*" && dowF === "*") {
    const n = Number(minStep[1]);
    if (n >= 1 && n <= 59) {
      return { ...base, freq: "interval", intervalVal: n, intervalUnit: "m" };
    }
  }
  if (minF === "0" && hrF === "*" && domF === "*" && dowF === "*") {
    return { ...base, freq: "interval", intervalVal: 1, intervalUnit: "h" };
  }
  const hrStep = /^\*\/(\d+)$/.exec(hrF);
  if (minF === "0" && hrStep && domF === "*" && dowF === "*") {
    const n = Number(hrStep[1]);
    if (n >= 1 && n <= 23) {
      return { ...base, freq: "interval", intervalVal: n, intervalUnit: "h" };
    }
  }

  if (/^\d+$/.test(minF) && /^\d+$/.test(hrF)) {
    const m = Number(minF);
    const h = Number(hrF);
    if (m >= 0 && m <= 59 && h >= 0 && h <= 23) {
      if (domF === "*" && dowF === "*") {
        return { ...base, freq: "daily", hour: h, minute: m };
      }
      if (domF === "*") {
        const days = parseSimpleDowField(dowF);
        if (days) {
          if (days.length === 5 && days.every((d, i) => d === i + 1)) {
            return { ...base, freq: "weekdays", hour: h, minute: m, weekdays: days };
          }
          if (days.length === 7) {
            return { ...base, freq: "daily", hour: h, minute: m };
          }
          return { ...base, freq: "weekly", hour: h, minute: m, weekdays: days };
        }
      }
      if (dowF === "*" && /^\d+$/.test(domF)) {
        const d = Number(domF);
        if (d >= 1 && d <= 31) {
          return { ...base, freq: "monthly", hour: h, minute: m, monthDay: d };
        }
      }
    }
  }

  return { ...base, freq: "custom", rawCron: raw };
}

function formatExplicitMonthDayCron(rawExpr) {
  const expanded = MACRO_MAP[String(rawExpr || "").trim().toLowerCase()] || String(rawExpr || "").trim();
  const fields = expanded.split(/\s+/);
  if (fields.length !== 5) return "";
  const [minF, hrF, domF, monF, dowF] = fields;
  // 仅翻译星期字段不设限、分钟/小时/日期均为单一整数且月份为明确清单的表达式，避免误读复杂组合或星期受限规则。
  if (dowF !== "*" || !/^\d+$/.test(minF) || !/^\d+$/.test(hrF) || !/^\d+$/.test(domF)) {
    return "";
  }
  const m = Number(minF);
  const h = Number(hrF);
  const d = Number(domF);
  if (m < 0 || m > 59 || h < 0 || h > 23 || d < 1 || d > 31) return "";
  const months = [];
  for (const seg of monF.split(",")) {
    const part = seg.trim().toLowerCase();
    if (!part) return "";
    let monNum = NaN;
    if (/^\d+$/.test(part)) monNum = Number(part);
    else if (MONTH_ALIASES[part] !== undefined) monNum = MONTH_ALIASES[part];
    if (!Number.isInteger(monNum) || monNum < 1 || monNum > 12) return "";
    if (!months.includes(monNum)) months.push(monNum);
  }
  if (!months.length) return "";
  months.sort((a, b) => a - b);
  if (isEn()) {
    const monStr = months.map((m) => MONTH_EN_SHORT[m] || String(m)).join(", ");
    return `${monStr} ${d} at ${pad2(h)}:${pad2(m)}`;
  }
  return `${months.join("、")} 月的 ${d} 日 ${pad2(h)}:${pad2(m)}`;
}

export function formatHumanSchedule(sch) {
  const en = isEn();
  if (!sch || typeof sch !== "object") return en ? "No schedule" : "未设排期";
  if (sch.driver === "edge" && sch.cadence_configured === false) {
    return en ? "Log check-ins only" : "仅记录打卡";
  }
  if (sch.trigger_type === "event" || sch.task_template?.trigger?.type === "event") {
    const deb = Number(sch.task_template?.trigger?.debounce_sec || 0);
    if (en) return deb > 0 ? `Event trigger · ${deb}s debounce` : "Event trigger · Instant";
    return deb > 0 ? `事件触发 · 防抖 ${deb}s` : "事件触发 · 即时";
  }
  const st = cronToHumanState(sch.cron_expr || "", sch.interval_min || 60);
  const hhmm = `${pad2(st.hour)}:${pad2(st.minute)}`;

  if (st.freq === "daily") return en ? `Daily ${hhmm}` : `每天 ${hhmm}`;
  if (st.freq === "weekdays") return en ? `Weekdays ${hhmm}` : `工作日 ${hhmm}`;
  if (st.freq === "weekly") {
    if (en) {
      const labels = (st.weekdays || []).map((d) => DOW_EN[d] || String(d)).join(", ");
      return `${labels || "Mon"} ${hhmm}`;
    }
    const labels = (st.weekdays || []).map((d) => DOW_CN[d] || String(d)).join("、");
    return `每周${labels || "一"} ${hhmm}`;
  }
  if (st.freq === "monthly") return en ? `Monthly on day ${st.monthDay} at ${hhmm}` : `每月 ${st.monthDay} 日 ${hhmm}`;
  if (st.freq === "interval") {
    if (en) {
      if (st.intervalUnit === "d") return st.intervalVal === 1 ? "Daily" : `Every ${st.intervalVal} days`;
      if (st.intervalUnit === "h") return st.intervalVal === 1 ? "Every hour" : `Every ${st.intervalVal}h`;
      return `Every ${st.intervalVal} min`;
    }
    if (st.intervalUnit === "d") return st.intervalVal === 1 ? "每天" : `每 ${st.intervalVal} 天`;
    if (st.intervalUnit === "h") return `每 ${st.intervalVal} 小时`;
    return `每 ${st.intervalVal} 分钟`;
  }
  const explicitLabel = formatExplicitMonthDayCron(st.rawCron);
  if (explicitLabel) return explicitLabel;
  const tz = String(sch.timezone || "").trim();
  if (st.rawCron) return tz ? `${st.rawCron} · ${tz}` : st.rawCron;
  return en ? "Custom schedule" : "自定义排期";
}

function replaceAliases(token, aliasMap) {
  if (!aliasMap) return token;
  return token.replace(/[a-z]{3}/gi, (m) => {
    const mapped = aliasMap[m.toLowerCase()];
    return mapped !== undefined ? String(mapped) : m;
  });
}

function parseCronField(rawField, min, max, { aliasMap = null, mapSevenToZero = false } = {}) {
  const cleaned = replaceAliases(String(rawField || "").trim(), aliasMap);
  if (!cleaned) return null;
  if (cleaned === "*") {
    const all = new Set();
    for (let v = min; v <= max; v++) all.add(mapSevenToZero && v === 7 ? 0 : v);
    return { values: all, wildcard: true };
  }
  const values = new Set();
  for (const seg of cleaned.split(",")) {
    const part = seg.trim();
    if (!part) return null;
    const [rangePart, stepPart, extra] = part.split("/");
    if (extra !== undefined) return null;
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) return null;
      step = Number(stepPart);
      if (step <= 0) return null;
    }
    let start = min;
    let end = max;
    if (rangePart !== "*") {
      if (rangePart.includes("-")) {
        const [a, b, r] = rangePart.split("-");
        if (r !== undefined || !/^\d+$/.test(a) || !/^\d+$/.test(b)) return null;
        start = Number(a);
        end = Number(b);
      } else {
        if (!/^\d+$/.test(rangePart)) return null;
        start = Number(rangePart);
        end = stepPart !== undefined ? max : start;
      }
    }
    if (start < min || end > max || start > end) return null;
    for (let v = start; v <= end; v += step) {
      values.add(mapSevenToZero && v === 7 ? 0 : v);
    }
  }
  return values.size ? { values, wildcard: false } : null;
}

function parseBrowserCron(expr) {
  const raw = String(expr || "").trim();
  if (!raw) return null;
  const expanded = MACRO_MAP[raw.toLowerCase()] || raw;
  const fields = expanded.split(/\s+/);
  if (fields.length !== 5) return null;
  const minutes = parseCronField(fields[0], 0, 59);
  const hours = parseCronField(fields[1], 0, 23);
  const dom = parseCronField(fields[2], 1, 31);
  const months = parseCronField(fields[3], 1, 12, { aliasMap: MONTH_ALIASES });
  const dow = parseCronField(fields[4], 0, 7, { aliasMap: DOW_ALIASES, mapSevenToZero: true });
  if (!minutes || !hours || !dom || !months || !dow) return null;
  return {
    minutes: minutes.values,
    hours: hours.values,
    dom: dom.values,
    domWildcard: dom.wildcard,
    months: months.values,
    dow: dow.values,
    dowWildcard: dow.wildcard,
    sortedMinutes: [...minutes.values].sort((a, b) => a - b),
  };
}

function getPartsInTz(ms, timeZone = DEFAULT_TZ) {
  let tz = String(timeZone || DEFAULT_TZ).trim() || DEFAULT_TZ;
  let fmt;
  try {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      weekday: "short",
      hourCycle: "h23",
    });
  } catch {
    tz = DEFAULT_TZ;
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      weekday: "short",
      hourCycle: "h23",
    });
  }
  const parts = fmt.formatToParts(new Date(ms));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let dow = 0;
  for (const p of parts) {
    if (p.type === "year") year = Number(p.value);
    else if (p.type === "month") month = Number(p.value);
    else if (p.type === "day") day = Number(p.value);
    else if (p.type === "hour") hour = Number(p.value) % 24;
    else if (p.type === "minute") minute = Number(p.value);
    else if (p.type === "weekday") dow = WEEKDAY_PART_TO_DOW[p.value] ?? 0;
  }
  return { year, month, day, hour, minute, dow };
}

export function computePreviewNextRunMs(scheduleConfig = {}, timeZone = DEFAULT_TZ, now = Date.now()) {
  const cronRaw = String(scheduleConfig?.cron_expr || "").trim();
  if (!cronRaw) {
    const mins = Math.max(1, Number(scheduleConfig?.interval_min || 60));
    return Number(now) + mins * 60_000;
  }
  const parsed = parseBrowserCron(cronRaw);
  if (!parsed) return null;

  const startMs = Math.floor(Number(now) / 60_000) * 60_000 + 60_000;
  const maxMs = startMs + 5 * 366 * 24 * 3600_000;
  let t = startMs;
  while (t <= maxMs) {
    const p = getPartsInTz(t, timeZone);
    const dayOk = !parsed.domWildcard && !parsed.dowWildcard
      ? (parsed.dom.has(p.day) || parsed.dow.has(p.dow))
      : (parsed.dom.has(p.day) && parsed.dow.has(p.dow));
    if (!parsed.months.has(p.month) || !dayOk) {
      const safeSkipMin = p.hour < 23 ? Math.max(1, (23 - p.hour) * 60 - p.minute) : Math.max(1, 60 - p.minute);
      t += safeSkipMin * 60_000;
      continue;
    }
    if (!parsed.hours.has(p.hour)) {
      t += Math.max(1, 60 - p.minute) * 60_000;
      continue;
    }
    if (parsed.minutes.has(p.minute)) return t;
    const nextMin = parsed.sortedMinutes.find((m) => m > p.minute);
    t += (nextMin !== undefined ? nextMin - p.minute : Math.max(1, 60 - p.minute)) * 60_000;
  }
  return null;
}

export function formatNextRunAtText(nextMs, timeZone = DEFAULT_TZ, now = Date.now()) {
  const num = Number(nextMs);
  if (!Number.isFinite(num) || num <= 0) return "";
  const en = isEn();
  const tz = String(timeZone || DEFAULT_TZ).trim() || DEFAULT_TZ;
  const today = getPartsInTz(now, tz);
  const tomorrow = getPartsInTz(Number(now) + 86_400_000, tz);
  const target = getPartsInTz(num, tz);
  const hhmm = `${pad2(target.hour)}:${pad2(target.minute)}`;

  if (target.year === today.year && target.month === today.month && target.day === today.day) {
    return en ? `Today ${hhmm}` : `今天 ${hhmm}`;
  }
  if (target.year === tomorrow.year && target.month === tomorrow.month && target.day === tomorrow.day) {
    return en ? `Tomorrow ${hhmm}` : `明天 ${hhmm}`;
  }
  if (target.year === today.year) {
    return en ? `${MONTH_EN_SHORT[target.month] || target.month} ${target.day} ${hhmm}` : `${target.month}月${target.day}日 ${hhmm}`;
  }
  return en
    ? `${target.year}-${pad2(target.month)}-${pad2(target.day)} ${hhmm}`
    : `${target.year}年${target.month}月${target.day}日 ${hhmm}`;
}

export function previewNextRunText(scheduleConfig = {}, timeZone = DEFAULT_TZ, now = Date.now()) {
  const nextMs = computePreviewNextRunMs(scheduleConfig, timeZone, now);
  if (!nextMs) return tr("Cron 表达式格式有误", "Invalid Cron expression");
  return `${tr("下次触发：", "Next run: ")}${formatNextRunAtText(nextMs, timeZone, now)}`;
}
