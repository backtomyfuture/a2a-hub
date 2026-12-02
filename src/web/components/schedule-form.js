// 中台定时表单与外部打卡片段共用辅助（被 schedule-drawer.js 与 schedule-modal.js 复用，避免重复逻辑）。

import {
  cronToHumanState,
  humanToCron,
  previewNextRunText,
} from "../cron-human.js";
import { agentAvatar, agentStatusOf, deviceAvatar, uiIcon } from "../icons.js";
import { store } from "../state.js";
import {
  agentDisplayName,
  agentSourceLabel,
  escapeHtml,
  sortAgentsForDisplay,
  sortDevicesForDisplay,
} from "../utils.js";

const FREQ_OPTIONS = [
  { id: "daily", label: "每天" },
  { id: "weekdays", label: "工作日" },
  { id: "weekly", label: "每周" },
  { id: "monthly", label: "每月" },
  { id: "interval", label: "固定间隔" },
  { id: "custom", label: "高级 Cron" },
];

const WEEKDAY_BUTTONS = [
  { val: 1, label: "一" },
  { val: 2, label: "二" },
  { val: 3, label: "三" },
  { val: 4, label: "四" },
  { val: 5, label: "五" },
  { val: 6, label: "六" },
  { val: 0, label: "日" },
];

export const EDGE_EVERY_PRESETS = [
  { id: "15m", min: 15, label: "每 15 分钟" },
  { id: "1h", min: 60, label: "每小时" },
  { id: "1d", min: 1440, label: "每天一次" },
  { id: "6d", min: 8640, label: "每 6 天一次（如 iPad 续签）" },
  { id: "7d", min: 10080, label: "每周一次" },
];

export function slugifyScheduleId(rawName, fallback = "job") {
  const cleaned = String(rawName || "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || `${fallback}-${Date.now().toString(36).slice(-4)}`;
}

function shellQuote(arg) {
  const s = String(arg ?? "");
  if (/^[A-Za-z0-9._:/@-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function buildEdgeQuickSnippets({ hubUrl, schId, schName, every }) {
  const base = String(hubUrl || globalThis.location?.origin || "http://127.0.0.1:8787").replace(/\/+$/, "");
  const safeId = /^[A-Za-z0-9._-]+$/.test(String(schId || "").trim())
    ? String(schId).trim()
    : slugifyScheduleId(schId || schName, "my-job");
  const safeName = String(schName || safeId).trim() || safeId;
  const safeEvery = String(every || "1d").trim() || "1d";

  const okJson = JSON.stringify({ name: safeName, every: safeEvery, summary: "简短结果" });
  const errJson = JSON.stringify({ name: safeName, every: safeEvery, error: "失败原因" });

  const botPrompt = `每次执行完「${safeName}」后，顺手用 curl POST 一次 ${base}/api/v1/schedules/${safeId}/runs （带上你原有的 Authorization 头），成功传 ${shellQuote(okJson)}，失败传 ${shellQuote(errJson)}，不用等待或处理返回。`;
  const cliWrap = `ah schedule run ${safeId} --name ${shellQuote(safeName)} --every ${shellQuote(safeEvery)} -- <你的原命令>`;
  return { botPrompt, cliWrap };
}

export function resolveHubTimezone() {
  return store.state?.hub_timezone || "Asia/Shanghai";
}

export function groupAllAgentsForSelection(rawAgents = [], devices = [], selectedIds = []) {
  const selectedSet = new Set(selectedIds);
  // 编辑已有定时任务时，即使某个参与 Agent 已被暂停，也必须可见并可取消勾选，绝不因 disabled 导致无法修改
  const agents = sortAgentsForDisplay(rawAgents).filter((a) => a.enabled || selectedSet.has(a.id));
  const devOrder = sortDevicesForDisplay(devices);
  const devMap = new Map(devices.map((d) => [d.id, d]));
  const groups = [];
  const handledDeviceIds = new Set();

  for (const d of devOrder) {
    const items = agents.filter((a) => a.kind === "device-worker" && a.device_id === d.id);
    if (!items.length) continue;
    handledDeviceIds.add(d.id);
    groups.push({
      id: `dev:${d.id}`,
      title: d.name || d.id,
      isLocal: Boolean(d.is_local),
      device: d,
      items,
    });
  }

  for (const a of agents) {
    if (a.kind !== "device-worker" || !a.device_id || handledDeviceIds.has(a.device_id)) continue;
    handledDeviceIds.add(a.device_id);
    const items = agents.filter((x) => x.kind === "device-worker" && x.device_id === a.device_id);
    const d = devMap.get(a.device_id);
    groups.push({
      id: `dev:${a.device_id}`,
      title: d?.name || a.device_name || a.device_id,
      isLocal: Boolean(d?.is_local),
      device: d || { id: a.device_id },
      items,
    });
  }

  const cloudItems = agents.filter((a) => a.kind !== "device-worker");
  if (cloudItems.length) {
    groups.push({
      id: "cloud",
      title: "云端 / 独立 Agent",
      isLocal: false,
      device: null,
      items: cloudItems,
    });
  }
  return groups;
}

function suggestStepAgentsClient(playbook, agents) {
  const enabledAgents = (agents || []).filter((a) => a.enabled);
  const enabledMap = new Map(enabledAgents.map((a) => [a.id, a]));
  const out = {};
  const codeIds = new Set();
  for (const step of playbook?.steps || []) {
    const saved = (step.default_agents || []).filter((id) => enabledMap.has(id));
    if (saved.length) {
      out[step.key] = [...saved];
      if (step.key === "code") saved.forEach((id) => codeIds.add(id));
      continue;
    }
    if (!enabledAgents.length) {
      out[step.key] = [];
      continue;
    }
    const ranked = [...enabledAgents].sort((a, b) => {
      const score = (ag) => {
        let sc = ag.online ? 100 : 0;
        if (step.prefer_leader && ag.role === "leader") sc += 60;
        if (!step.prefer_leader && ag.role !== "leader") sc += 15;
        if (step.key === "verify" && codeIds.has(ag.id)) sc -= 40;
        return sc;
      };
      return score(b) - score(a);
    });
    if (step.mode === "parallel") {
      const workers = ranked.filter((a) => a.role !== "leader");
      const pool = workers.length >= 2 ? workers : ranked;
      out[step.key] = pool.slice(0, Math.min(2, pool.length)).map((a) => a.id);
    } else {
      const pick = ranked[0]?.id ? [ranked[0].id] : [];
      out[step.key] = pick;
      if (step.key === "code" && pick[0]) codeIds.add(pick[0]);
    }
  }
  return out;
}

export function createHubFormDraft({ existing = null, prefill = null, agents = [], playbooks = [] } = {}) {
  const tpl = existing?.task_template && typeof existing.task_template === "object" ? existing.task_template : {};
  const defaultTz = resolveHubTimezone();

  const human = existing
    ? cronToHumanState(existing.cron_expr || "", existing.interval_min || 60)
    : cronToHumanState("0 9 * * *", 1440);

  const rawMode = existing
    ? (tpl.mode || (tpl.playbook_id ? "playbook" : tpl.summarize_by ? "fanout_summarize" : "direct"))
    : (prefill?.mode || "direct");

  const collabMode = rawMode === "playbook" ? "playbook" : "agents";
  let targets = [];
  if (existing) {
    targets = Array.isArray(tpl.to)
      ? tpl.to.map(String).filter(Boolean)
      : tpl.to
        ? [String(tpl.to)]
        : existing.agent_id && existing.agent_id !== "__hub__"
          ? [existing.agent_id]
          : [];
  } else if (Array.isArray(prefill?.to)) {
    targets = prefill.to.map(String).filter(Boolean);
  }

  const firstPbId = prefill?.playbook_id || tpl.playbook_id || playbooks[0]?.id || "";
  const pbObj = playbooks.find((p) => p.id === firstPbId) || playbooks[0] || null;
  const suggested = pbObj ? (pbObj.suggested_agents || suggestStepAgentsClient(pbObj, agents)) : {};
  const rawStepAgents = existing
    ? (tpl.step_agents && typeof tpl.step_agents === "object" ? tpl.step_agents : suggested)
    : (prefill?.step_agents && typeof prefill.step_agents === "object" ? prefill.step_agents : suggested);

  const stepAgents = {};
  for (const [k, v] of Object.entries(rawStepAgents || {})) {
    stepAgents[k] = Array.isArray(v) ? [...v] : v ? [v] : [];
  }

  const timezone = existing?.timezone || defaultTz;
  const initialCronCfg = existing ? humanToCron(human) : null;
  const initialTiming = existing
    ? {
        timezone,
        cron_expr: String(initialCronCfg?.cron_expr || ""),
        every: String(initialCronCfg?.every || ""),
        interval_min: Number(initialCronCfg?.interval_min || 0),
      }
    : null;

  return {
    id: existing?.id || "",
    name: existing ? existing.name || "" : (prefill?.name || ""),
    timezone,
    human,
    _initialTiming: initialTiming,
    collabMode,
    targets,
    summarizeBy: existing ? String(tpl.summarize_by || "") : String(prefill?.summarize_by || ""),
    summarizePrompt: existing ? String(tpl.summarize_prompt || "") : String(prefill?.summarize_prompt || ""),
    playbookId: pbObj?.id || firstPbId,
    stepAgents,
    skipSteps: new Set(
      Array.isArray(existing ? tpl.skip_steps : prefill?.skip_steps)
        ? (existing ? tpl.skip_steps : prefill.skip_steps).map(String)
        : []
    ),
    instructionOverrides: { ...(tpl.instruction_overrides || {}) },
    confirmOverrides: { ...(tpl.confirm_overrides || {}) },
    skipConfirm: existing ? tpl.skip_confirm !== false : prefill?.skip_confirm !== false,
    inputText: existing ? String(tpl.input_text || existing.summary || "") : String(prefill?.input_text || ""),
    contextMode: existing?.context_mode === "rolling" ? "rolling" : "per_run",
    overlapPolicy: existing?.overlap_policy === "allow" ? "allow" : "skip",
    misfirePolicy: existing?.misfire_policy === "skip" ? "skip" : "fire_once",
    graceSec: existing?.grace_sec !== null && existing?.grace_sec !== undefined ? String(existing.grace_sec) : "",
    timeoutSec: tpl.timeout_sec !== undefined && tpl.timeout_sec !== null ? String(tpl.timeout_sec) : "",
    thinkingLevel: existing ? String(tpl.thinking_level || "") : String(prefill?.thinking_level || ""),
    runAfterSave: false,
    agentSearch: "",
  };
}

export function renderHumanTimePicker(draft, { prefix = "sch" } = {}) {
  const h = draft.human;
  const showClock = h.freq === "daily" || h.freq === "weekdays" || h.freq === "weekly" || h.freq === "monthly";
  const cronCfg = humanToCron(h);
  const preview = previewNextRunText(cronCfg, draft.timezone || resolveHubTimezone());
  const isInvalid = preview === "Cron 表达式格式有误";

  const hoursOpts = Array.from({ length: 24 }, (_, i) => {
    const val = String(i).padStart(2, "0");
    return `<option value="${i}" ${Number(h.hour) === i ? "selected" : ""}>${val} 时</option>`;
  }).join("");
  const minOpts = Array.from({ length: 60 }, (_, i) => {
    const val = String(i).padStart(2, "0");
    return `<option value="${i}" ${Number(h.minute) === i ? "selected" : ""}>${val} 分</option>`;
  }).join("");

  return `
    <div class="sch-time-picker" data-time-picker="${escapeHtml(prefix)}">
      <div class="seg-control sch-freq-tabs" role="tablist">
        ${FREQ_OPTIONS.map(
          (f) => `<button type="button" class="seg-btn ${h.freq === f.id ? "active" : ""}" data-sch-freq="${f.id}">${f.label}</button>`
        ).join("")}
      </div>

      <div class="sch-time-controls">
        ${
          showClock
            ? `<div class="sch-clock-pair">
                <span class="muted" style="font-size:12px">触发时刻</span>
                <select name="human_hour" data-sch-hour style="width:auto">${hoursOpts}</select>
                <span>:</span>
                <select name="human_minute" data-sch-minute style="width:auto">${minOpts}</select>
              </div>`
            : ""
        }

        ${
          h.freq === "weekly"
            ? `<div class="sch-weekday-row" data-sch-weekdays>
                <span class="muted" style="font-size:12px">星期</span>
                ${WEEKDAY_BUTTONS.map((w) => {
                  const active = (h.weekdays || []).includes(w.val);
                  return `<button type="button" class="sch-day-btn ${active ? "active" : ""}" data-sch-dow="${w.val}">${w.label}</button>`;
                }).join("")}
              </div>`
            : ""
        }

        ${
          h.freq === "monthly"
            ? `<label class="row" style="gap:6px;font-size:12px">
                <span class="muted">每月</span>
                <input type="number" name="human_month_day" data-sch-month-day min="1" max="31" value="${escapeHtml(h.monthDay)}" style="width:74px" />
                <span class="muted">日</span>
              </label>`
            : ""
        }

        ${
          h.freq === "interval"
            ? `<div class="row" style="gap:8px;flex-wrap:wrap">
                <span class="muted" style="font-size:12px">每隔</span>
                <input type="number" name="human_interval_val" data-sch-interval-val min="1" max="9999" value="${escapeHtml(h.intervalVal)}" style="width:82px" />
                <select name="human_interval_unit" data-sch-interval-unit style="width:auto">
                  <option value="m" ${h.intervalUnit === "m" ? "selected" : ""}>分钟</option>
                  <option value="h" ${h.intervalUnit === "h" ? "selected" : ""}>小时</option>
                  <option value="d" ${h.intervalUnit === "d" ? "selected" : ""}>天</option>
                </select>
              </div>`
            : ""
        }

        ${
          h.freq === "custom"
            ? `<label class="field" style="flex:1;min-width:210px">
                <span>5 段 Cron 表达式（分 时 日 月 周）</span>
                <input type="text" name="cron_expr" data-sch-raw-cron class="mono" value="${escapeHtml(h.rawCron)}" placeholder="例如：30 8 * * 1,3,5" />
              </label>`
            : ""
        }
      </div>

      <div class="sch-next-preview ${isInvalid ? "is-err" : ""}" data-sch-preview-text>
        ${uiIcon("clock", 13)}
        <span>${escapeHtml(preview)}</span>
        ${cronCfg.cron_expr ? `<span class="mono muted" style="margin-left:auto;font-size:11px">${escapeHtml(cronCfg.cron_expr)}</span>` : ""}
      </div>
    </div>
  `;
}

export function renderHubCollabPicker(draft, agents, devices, playbooks) {
  const selectedSet = new Set(draft.targets || []);
  const groups = groupAllAgentsForSelection(agents, devices, draft.targets);
  const selectableAgents = sortAgentsForDisplay(agents).filter((a) => a.enabled || selectedSet.has(a.id));
  const showSummarize = draft.collabMode === "agents" && selectedSet.size >= 2;
  const activePb = playbooks.find((p) => p.id === draft.playbookId) || playbooks[0] || null;

  return `
    <div class="stack-sm" data-collab-picker>
      <div class="seg-control">
        <button type="button" class="seg-btn ${draft.collabMode === "agents" ? "active" : ""}" data-sch-collab-mode="agents">派给 Agent（单人 / 多人并行汇总）</button>
        <button type="button" class="seg-btn ${draft.collabMode === "playbook" ? "active" : ""}" data-sch-collab-mode="playbook">按协作模板定时跑（Playbook）</button>
      </div>

      ${
        draft.collabMode === "agents"
          ? `<div class="stack-sm">
              <div class="row-between" style="flex-wrap:wrap;gap:8px">
                <span class="muted" style="font-size:12px">勾选 1 位直接执行；勾选多位并行执行（已选 <strong data-sch-target-count>${selectedSet.size}</strong> 位）</span>
                ${
                  selectableAgents.length > 4
                    ? `<input type="search" data-sch-agent-search class="toolbar-search" style="max-width:200px;height:30px" value="${escapeHtml(draft.agentSearch || "")}" placeholder="筛选 Agent..." />`
                    : ""
                }
              </div>
              ${
                groups.length
                  ? `<div class="stack-sm sch-agent-scroll">
                      ${groups
                        .map(
                          (g) => `
                        <div class="dispatch-group" data-sch-agent-group>
                          <div class="dispatch-group-title">
                            ${g.device ? deviceAvatar(g.device, { size: "xs" }) : `<span class="avatar avatar-xs avatar-glyph">${uiIcon("sparkles", 10)}</span>`}
                            <span>${escapeHtml(g.title)}</span>
                            ${g.isLocal ? `<span class="pill pill-primary">本机</span>` : ""}
                          </div>
                          <div class="sch-agent-grid">
                            ${g.items
                              .map((a) => {
                                const searchBlob = `${a.name} ${a.id} ${a.worker_key || ""} ${a.device_name || ""} ${a.summary || ""}`.toLowerCase();
                                const sub = a.summary || a.worker_key || agentSourceLabel(a);
                                return `
                                  <label class="card dispatch-option" data-sch-agent-item data-search-text="${escapeHtml(searchBlob)}">
                                    <input type="checkbox" name="targets" value="${escapeHtml(a.id)}" ${selectedSet.has(a.id) ? "checked" : ""} />
                                    <div style="min-width:0;flex:1">
                                      <div class="row" style="gap:6px">
                                        ${agentAvatar(a, { size: "sm", status: agentStatusOf(a) })}
                                        <span class="truncate" style="font-weight:600;font-size:13px">${escapeHtml(a.name)}</span>
                                        ${!a.enabled ? `<span class="pill">已暂停</span>` : ""}
                                      </div>
                                      <div class="muted truncate" style="font-size:11px;margin-top:2px">${escapeHtml(sub)}</div>
                                    </div>
                                  </label>
                                `;
                              })
                              .join("")}
                          </div>
                        </div>
                      `
                        )
                        .join("")}
                    </div>`
                  : `<div class="error-banner">暂无可用的 Agent，请先接入 Agent 或恢复暂停中的 Agent。</div>`
              }

              <div class="summarize-box ${showSummarize ? "" : "hidden"}" data-sch-summarize-box>
                <div style="font-size:12px;font-weight:600">✨ 多人并行完成后，是否由总管自动汇总成一份结论？</div>
                <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
                  <label class="field">
                    <span>汇总负责人</span>
                    <select name="summarize_by" data-sch-summarize-by>
                      <option value="" ${!draft.summarizeBy ? "selected" : ""}>各自单独汇报，不额外汇总</option>
                      ${selectableAgents
                        .map(
                          (a) =>
                            `<option value="${escapeHtml(a.id)}" ${draft.summarizeBy === a.id ? "selected" : ""}>${escapeHtml(agentDisplayName(a, a.id))}${a.role === "leader" ? "（总管）" : ""}${!a.enabled ? "（已暂停）" : ""}</option>`
                        )
                        .join("")}
                    </select>
                  </label>
                  <label class="field">
                    <span>汇总补充要求（可选）</span>
                    <input type="text" name="summarize_prompt" data-sch-summarize-prompt value="${escapeHtml(draft.summarizePrompt || "")}" placeholder="默认：对比去重并输出最终结论" />
                  </label>
                </div>
              </div>
            </div>`
          : `<div class="stack-sm">
              ${
                playbooks.length
                  ? `<label class="field">
                      <span>选择协作模板</span>
                      <select name="playbook_id" data-sch-playbook-select>
                        ${playbooks
                          .map(
                            (p) =>
                              `<option value="${escapeHtml(p.id)}" ${activePb?.id === p.id ? "selected" : ""}>${escapeHtml(p.icon || "✨")} ${escapeHtml(p.name)}</option>`
                          )
                          .join("")}
                      </select>
                    </label>
                    ${
                      activePb
                        ? `<div class="muted" style="font-size:12px">${escapeHtml(activePb.description || "")}</div>
                           <div class="stack-sm">
                             ${(activePb.steps || [])
                               .map((st, idx) => {
                                 const skipped = draft.skipSteps.has(st.key) || draft.skipSteps.has(String(idx));
                                 const stepPick = new Set(draft.stepAgents[st.key] || st.default_agents || []);
                                 const stepAgents = sortAgentsForDisplay(agents).filter((a) => a.enabled || stepPick.has(a.id));
                                 return `
                                   <div class="card sch-pb-step ${skipped ? "is-skipped" : ""}" style="padding:10px 12px;background:var(--bg)">
                                     <div class="row-between" style="gap:8px;flex-wrap:wrap">
                                       <div class="row" style="gap:6px">
                                         <strong style="font-size:12px">第 ${idx + 1} 步 · ${escapeHtml(st.name)}</strong>
                                         <span class="tag-subtle">${st.mode === "parallel" ? "可多选并行" : "单人负责"}</span>
                                       </div>
                                       ${
                                         st.optional
                                           ? `<label class="row" style="font-size:11px;cursor:pointer">
                                               <input type="checkbox" data-sch-skip-step="${escapeHtml(st.key)}" ${skipped ? "checked" : ""} />
                                               <span>跳过此步</span>
                                             </label>`
                                           : ""
                                       }
                                     </div>
                                     ${
                                       skipped
                                         ? ""
                                         : `<div class="step-agent-pills" style="margin-top:8px">
                                             ${stepAgents
                                               .map(
                                                 (a) => `<label class="step-agent-pill">
                                                   <input type="${st.mode === "parallel" ? "checkbox" : "radio"}" name="pb_step_${escapeHtml(st.key)}" data-sch-step-agent="${escapeHtml(st.key)}" value="${escapeHtml(a.id)}" ${stepPick.has(a.id) ? "checked" : ""} />
                                                   ${agentAvatar(a, { size: "xs" })}
                                                   <span>${escapeHtml(agentDisplayName(a, a.id))}${!a.enabled ? "（暂停）" : ""}</span>
                                                 </label>`
                                               )
                                               .join("")}
                                           </div>`
                                     }
                                   </div>
                                 `;
                               })
                               .join("")}
                           </div>
                           <label class="row" style="font-size:12px;cursor:pointer;margin-top:4px">
                             <input type="checkbox" name="skip_confirm" data-sch-skip-confirm ${draft.skipConfirm ? "checked" : ""} />
                             <span>自动跳过模板中的人工确认卡点（推荐，避免夜间无人值守时停在待确认）</span>
                           </label>`
                        : ""
                    }`
                  : `<div class="error-banner">暂无可用的协作模板</div>`
              }
            </div>`
      }
    </div>
  `;
}

export function renderHubAdvancedDetails(draft, { isCreate = false } = {}) {
  const hasAdv =
    draft.contextMode === "rolling" ||
    draft.overlapPolicy === "allow" ||
    draft.misfirePolicy === "skip" ||
    Boolean(draft.graceSec) ||
    Boolean(draft.timeoutSec) ||
    Boolean(draft.thinkingLevel) ||
    (draft.timezone && draft.timezone !== resolveHubTimezone());
  const curThinking = String(draft.thinkingLevel || "");
  return `
    <details class="adv-details" ${hasAdv && !isCreate ? "open" : ""}>
      <summary>高级调度选项</summary>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px;margin-top:8px">
        <label class="field">
          <span>任务记录归档方式</span>
          <select name="context_mode" data-sch-adv="contextMode">
            <option value="per_run" ${draft.contextMode !== "rolling" ? "selected" : ""}>每次单独开一条新记录（默认）</option>
            <option value="rolling" ${draft.contextMode === "rolling" ? "selected" : ""}>一直追记在同一条固定记录里</option>
          </select>
        </label>
        <label class="field">
          <span>并发策略</span>
          <select name="overlap_policy" data-sch-adv="overlapPolicy">
            <option value="skip" ${draft.overlapPolicy !== "allow" ? "selected" : ""}>上轮未完成则跳过（默认）</option>
            <option value="allow" ${draft.overlapPolicy === "allow" ? "selected" : ""}>允许重叠执行</option>
          </select>
        </label>
        <label class="field">
          <span>错过补偿</span>
          <select name="misfire_policy" data-sch-adv="misfirePolicy">
            <option value="fire_once" ${draft.misfirePolicy !== "skip" ? "selected" : ""}>休眠恢复后补跑一次（默认）</option>
            <option value="skip" ${draft.misfirePolicy === "skip" ? "selected" : ""}>跳过错过的周期</option>
          </select>
        </label>
        <label class="field">
          <span>思考等级</span>
          <select name="thinking_level" data-sch-adv="thinkingLevel">
            <option value="" ${!curThinking ? "selected" : ""}>跟随默认</option>
            ${["off", "low", "medium", "high", "max"]
              .map((lv) => `<option value="${lv}" ${curThinking === lv ? "selected" : ""}>${lv}</option>`)
              .join("")}
          </select>
        </label>
        <label class="field">
          <span>时区</span>
          <input type="text" name="timezone" data-sch-adv="timezone" value="${escapeHtml(draft.timezone)}" />
        </label>
        <label class="field">
          <span>超时时间（秒，留空用默认）</span>
          <input type="number" name="timeout_sec" data-sch-adv="timeoutSec" min="10" max="86400" value="${escapeHtml(draft.timeoutSec)}" placeholder="默认 600" />
        </label>
        <label class="field">
          <span>漏报宽限期（秒，留空自动）</span>
          <input type="number" name="grace_sec" data-sch-adv="graceSec" min="0" max="86400" value="${escapeHtml(draft.graceSec)}" placeholder="自动" />
        </label>
      </div>
    </details>
  `;
}

export function bindHubFormEvents(root, draft, { agents = [], devices = [], playbooks = [] } = {}) {
  if (!root || typeof root.querySelector !== "function") return;

  const updatePreviewOnly = () => {
    const previewEl = root.querySelector("[data-sch-preview-text]");
    if (!previewEl) return;
    const cronCfg = humanToCron(draft.human);
    const txt = previewNextRunText(cronCfg, draft.timezone || resolveHubTimezone());
    const isErr = txt === "Cron 表达式格式有误";
    previewEl.classList?.toggle?.("is-err", isErr);
    previewEl.innerHTML = `${uiIcon("clock", 13)}<span>${escapeHtml(txt)}</span>${
      cronCfg.cron_expr ? `<span class="mono muted" style="margin-left:auto;font-size:11px">${escapeHtml(cronCfg.cron_expr)}</span>` : ""
    }`;
  };

  const rerenderTimePicker = () => {
    const slot = root.querySelector("[data-sch-time-slot]");
    if (!slot) return;
    slot.innerHTML = renderHumanTimePicker(draft);
    bindTimeEvents();
  };

  const bindTimeEvents = () => {
    root.querySelectorAll("[data-sch-freq]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextFreq = btn.getAttribute("data-sch-freq");
        if (nextFreq === "custom" && !draft.human.rawCron) {
          draft.human.rawCron = humanToCron(draft.human).cron_expr || "0 9 * * *";
        }
        draft.human.freq = nextFreq;
        rerenderTimePicker();
      });
    });
    root.querySelector("[data-sch-hour]")?.addEventListener("change", (e) => {
      draft.human.hour = Number(e.target.value);
      updatePreviewOnly();
    });
    root.querySelector("[data-sch-minute]")?.addEventListener("change", (e) => {
      draft.human.minute = Number(e.target.value);
      updatePreviewOnly();
    });
    root.querySelectorAll("[data-sch-dow]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const val = Number(btn.getAttribute("data-sch-dow"));
        const cur = new Set(draft.human.weekdays || []);
        if (cur.has(val)) {
          if (cur.size > 1) cur.delete(val);
        } else {
          cur.add(val);
        }
        draft.human.weekdays = [...cur];
        btn.classList?.toggle?.("active", cur.has(val));
        updatePreviewOnly();
      });
    });
    root.querySelector("[data-sch-month-day]")?.addEventListener("input", (e) => {
      draft.human.monthDay = Number(e.target.value || 1);
      updatePreviewOnly();
    });
    root.querySelector("[data-sch-interval-val]")?.addEventListener("input", (e) => {
      draft.human.intervalVal = Math.max(1, Number(e.target.value || 1));
      updatePreviewOnly();
    });
    root.querySelector("[data-sch-interval-unit]")?.addEventListener("change", (e) => {
      draft.human.intervalUnit = e.target.value;
      updatePreviewOnly();
    });
    root.querySelector("[data-sch-raw-cron]")?.addEventListener("input", (e) => {
      draft.human.rawCron = e.target.value;
      updatePreviewOnly();
    });
  };

  const rerenderCollabPicker = () => {
    const slot = root.querySelector("[data-sch-collab-slot]");
    if (!slot) return;
    slot.innerHTML = renderHubCollabPicker(draft, agents, devices, playbooks);
    bindCollabEvents();
  };

  const bindCollabEvents = () => {
    root.querySelectorAll("[data-sch-collab-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        draft.collabMode = btn.getAttribute("data-sch-collab-mode");
        rerenderCollabPicker();
      });
    });

    const applyAgentFilter = () => {
      const q = String(draft.agentSearch || "").trim().toLowerCase();
      root.querySelectorAll("[data-sch-agent-group]").forEach((grp) => {
        let shown = 0;
        grp.querySelectorAll("[data-sch-agent-item]").forEach((item) => {
          const text = item.getAttribute("data-search-text") || "";
          const match = !q || text.includes(q);
          item.classList?.toggle?.("hidden", !match);
          if (match) shown += 1;
        });
        grp.classList?.toggle?.("hidden", shown === 0);
      });
    };

    root.querySelector("[data-sch-agent-search]")?.addEventListener("input", (e) => {
      draft.agentSearch = e.target.value;
      applyAgentFilter();
    });

    root.querySelectorAll('[data-sch-agent-item] input[name="targets"]').forEach((chk) => {
      chk.addEventListener("change", () => {
        const checked = [];
        root.querySelectorAll('[data-sch-agent-item] input[name="targets"]:checked').forEach((el) => {
          checked.push(el.value);
        });
        draft.targets = checked;
        const cntEl = root.querySelector("[data-sch-target-count]");
        if (cntEl) cntEl.textContent = String(checked.length);
        const sumBox = root.querySelector("[data-sch-summarize-box]");
        if (sumBox) sumBox.classList?.toggle?.("hidden", checked.length < 2);
      });
    });

    root.querySelector("[data-sch-summarize-by]")?.addEventListener("change", (e) => {
      draft.summarizeBy = e.target.value;
    });
    root.querySelector("[data-sch-summarize-prompt]")?.addEventListener("input", (e) => {
      draft.summarizePrompt = e.target.value;
    });

    root.querySelector("[data-sch-playbook-select]")?.addEventListener("change", (e) => {
      draft.playbookId = e.target.value;
      const pb = playbooks.find((p) => p.id === draft.playbookId);
      draft.stepAgents = pb ? { ...(pb.suggested_agents || suggestStepAgentsClient(pb, agents)) } : {};
      draft.skipSteps = new Set();
      rerenderCollabPicker();
    });

    root.querySelectorAll("[data-sch-skip-step]").forEach((chk) => {
      chk.addEventListener("change", () => {
        const key = chk.getAttribute("data-sch-skip-step");
        if (chk.checked) draft.skipSteps.add(key);
        else draft.skipSteps.delete(key);
        rerenderCollabPicker();
      });
    });

    root.querySelectorAll("[data-sch-step-agent]").forEach((inp) => {
      inp.addEventListener("change", () => {
        const key = inp.getAttribute("data-sch-step-agent");
        const checked = [];
        root.querySelectorAll(`[data-sch-step-agent="${key}"]:checked`).forEach((el) => {
          checked.push(el.value);
        });
        draft.stepAgents[key] = checked;
      });
    });

    root.querySelector("[data-sch-skip-confirm]")?.addEventListener("change", (e) => {
      draft.skipConfirm = Boolean(e.target.checked);
    });
  };

  bindTimeEvents();
  bindCollabEvents();

  root.querySelector("[data-sch-name-input]")?.addEventListener("input", (e) => {
    draft.name = e.target.value;
  });
  root.querySelector("[data-sch-goal-input]")?.addEventListener("input", (e) => {
    draft.inputText = e.target.value;
  });
  root.querySelectorAll("[data-sch-adv]").forEach((el) => {
    const field = el.getAttribute("data-sch-adv");
    el.addEventListener(el.tagName === "SELECT" ? "change" : "input", (e) => {
      draft[field] = e.target.value;
      if (field === "timezone") updatePreviewOnly();
    });
  });
  root.querySelector("[data-sch-run-after]")?.addEventListener("change", (e) => {
    draft.runAfterSave = Boolean(e.target.checked);
  });
}

export function buildHubSchedulePayload(draft, { isCreate = false } = {}) {
  const inputText = String(draft.inputText || "").trim();
  if (!inputText) {
    throw new Error("请填写具体要执行的任务目标");
  }
  const cronCfg = humanToCron(draft.human);
  if (!cronCfg.cron_expr && !cronCfg.every && !cronCfg.interval_min) {
    throw new Error("请填写有效的执行周期或 Cron 表达式");
  }

  const name = String(draft.name || "").trim() || inputText.replace(/\s+/g, " ").slice(0, 22) || "定时任务";
  let taskTemplate;

  if (draft.collabMode === "playbook") {
    if (!draft.playbookId) {
      throw new Error("请选择协作模板");
    }
    taskTemplate = {
      mode: "playbook",
      playbook_id: draft.playbookId,
      step_agents: draft.stepAgents || {},
      skip_steps: [...(draft.skipSteps || [])],
      skip_confirm: Boolean(draft.skipConfirm),
      title: `[定时] ${name}`,
      input_text: inputText,
    };
  } else {
    const targets = [...new Set((draft.targets || []).map(String).filter(Boolean))];
    if (!targets.length) {
      throw new Error("请至少选择 1 位执行 Agent");
    }
    const sumBy = targets.length >= 2 ? String(draft.summarizeBy || "").trim() : "";
    if (sumBy) {
      taskTemplate = {
        mode: "fanout_summarize",
        to: targets,
        summarize_by: sumBy,
        ...(String(draft.summarizePrompt || "").trim() ? { summarize_prompt: String(draft.summarizePrompt).trim() } : {}),
        title: `[定时] ${name}`,
        input_text: inputText,
      };
    } else {
      taskTemplate = {
        mode: "direct",
        to: targets,
        title: `[定时] ${name}`,
        input_text: inputText,
      };
    }
  }

  const timeoutRaw = String(draft.timeoutSec || "").trim();
  if (timeoutRaw !== "") {
    const t = Math.trunc(Number(timeoutRaw));
    if (Number.isFinite(t) && t > 0) taskTemplate.timeout_sec = t;
  }
  const thinkingVal = String(draft.thinkingLevel || "").trim();
  if (thinkingVal) {
    taskTemplate.thinking_level = thinkingVal;
  }

  const graceRaw = String(draft.graceSec || "").trim();
  const tz = String(draft.timezone || resolveHubTimezone()).trim() || resolveHubTimezone();
  const init = !isCreate && draft._initialTiming ? draft._initialTiming : null;
  // 编辑既有 Hub 定时时，仅当用户实际修改了排期或时区控件才提交对应字段，防止改名/暂停机主高频定时被误拦。
  const timingModified =
    !init ||
    String(cronCfg.cron_expr || "") !== init.cron_expr ||
    String(cronCfg.every || "") !== init.every ||
    (!cronCfg.cron_expr && Number(cronCfg.interval_min || 0) !== init.interval_min);
  const tzModified = !init || tz !== init.timezone;

  const payload = {
    name,
    driver: "hub",
    ...(timingModified
      ? {
          cron_expr: cronCfg.cron_expr || "",
          ...(cronCfg.every ? { every: cronCfg.every } : {}),
          ...(cronCfg.interval_min && !cronCfg.cron_expr ? { interval_min: cronCfg.interval_min } : {}),
        }
      : {}),
    ...(tzModified ? { timezone: tz } : {}),
    context_mode: draft.contextMode === "rolling" ? "rolling" : "per_run",
    overlap_policy: draft.overlapPolicy === "allow" ? "allow" : "skip",
    misfire_policy: draft.misfirePolicy === "skip" ? "skip" : "fire_once",
    grace_sec: graceRaw === "" ? null : Math.max(0, Math.trunc(Number(graceRaw))),
    summary: inputText.slice(0, 240),
    task_template: taskTemplate,
  };
  if (isCreate && draft.runAfterSave) {
    payload.run = true;
  }
  return payload;
}
