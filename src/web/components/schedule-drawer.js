import { api } from "../api.js";
import { formatHumanSchedule } from "../cron-human.js";
import { agentAvatar, uiIcon } from "../icons.js";
import { stripMarkdown } from "../markdown.js";
import { setState, store } from "../state.js";
import {
  agentDisplayName,
  bindBackdropClose,
  copyText,
  escapeHtml,
  formatDateTime,
  formatDuration,
  formatInterval,
  showToast,
  stateLabel,
} from "../utils.js";
import { resetDispatchModalState } from "./dispatch-modal.js";
import {
  bindHubFormEvents,
  buildEdgeQuickSnippets,
  buildHubSchedulePayload,
  createHubFormDraft,
  EDGE_EVERY_PRESETS,
  renderHubAdvancedDetails,
  renderHubCollabPicker,
  renderHumanTimePicker,
} from "./schedule-form.js";

function findSelectedSchedule() {
  const key = store.selectedScheduleKey;
  if (!key) return null;
  const idx = key.indexOf(":::");
  if (idx === -1) return null;
  const aid = key.slice(0, idx);
  const sid = key.slice(idx + 3);
  return (store.state?.schedules || []).find((s) => s.agent_id === aid && s.id === sid) || null;
}

function healthInfo(sch) {
  const h = sch.health || "idle";
  if (h === "paused") return { dot: "is-idle", pill: "pill", text: sch.driver === "edge" ? "已静默" : "已暂停" };
  if (h === "running") return { dot: "is-run", pill: "pill pill-primary", text: "执行中" };
  if (h === "attention") return { dot: "is-warn", pill: "pill pill-warning", text: "待你介入" };
  if (h === "missed") return { dot: "is-fail", pill: "pill pill-danger", text: "超时未报" };
  if (h === "failing") return { dot: "is-fail", pill: "pill pill-danger", text: "上次失败" };
  if (h === "healthy") return { dot: "is-ok", pill: "pill pill-success", text: "正常" };
  return { dot: "is-idle", pill: "pill", text: sch.driver === "hub" ? "待触发" : "待首报" };
}

function runStateText(state) {
  if (state === "noop") return "静默打卡";
  if (state === "skipped_overlap") return "跳过重入";
  if (state === "skipped_paused") return "目标暂停跳过";
  return stateLabel(state);
}

function runDotClass(state) {
  if (state === "completed") return "is-ok";
  if (state === "failed" || state === "rejected" || state === "canceled") return "is-fail";
  if (state === "input-required" || state === "auth-required") return "is-warn";
  if (state === "working" || state === "submitted") return "is-run";
  return "is-idle";
}

function renderHistoryHtml(sch) {
  const runs = [...(Array.isArray(sch.recent_runs) ? sch.recent_runs : [])].reverse();
  if (!runs.length) {
    return `<div class="empty-box" style="padding:20px">暂无执行或打卡历史记录</div>`;
  }
  return `
    <div class="stack-sm">
      ${runs
        .map((r) => {
          const cleanSum = r.error_message ? r.error_message : stripMarkdown(r.summary || "");
          const targets = Array.isArray(r.targets_summary) ? r.targets_summary : [];
          return `
            <div class="card sch-history-item" style="padding:10px 12px;background:var(--bg)">
              <div class="row-between" style="gap:8px;flex-wrap:wrap">
                <div class="row" style="gap:7px">
                  <span class="status-dot ${runDotClass(r.state)}"></span>
                  <strong style="font-size:12px">${escapeHtml(runStateText(r.state))}</strong>
                  ${
                    r.workflow_step?.name
                      ? `<span class="tag-subtle">第 ${Number(r.workflow_step.index) + 1}/${r.workflow_step.total} 步 · ${escapeHtml(r.workflow_step.name)}</span>`
                      : ""
                  }
                </div>
                <div class="row" style="gap:8px">
                  ${r.duration_ms != null ? `<span class="muted" style="font-size:11px">${escapeHtml(formatDuration(r.duration_ms))}</span>` : ""}
                  <span class="muted" style="font-size:11px">${escapeHtml(formatDateTime(r.created_at))}</span>
                </div>
              </div>
              ${
                cleanSum
                  ? `<div class="${r.error_message ? "schedule-snippet is-err" : "muted"}" style="font-size:12px;margin-top:6px;white-space:normal">${escapeHtml(cleanSum)}</div>`
                  : ""
              }
              ${
                targets.length > 1
                  ? `<div class="row" style="flex-wrap:wrap;gap:5px;margin-top:6px">
                      ${targets
                        .map(
                          (ts) => `<span class="tag-subtle" title="${escapeHtml(ts.error_message || "")}">
                            <span class="status-dot ${runDotClass(ts.state)}" style="width:6px;height:6px;margin-right:4px"></span>${escapeHtml(ts.agent_name || ts.agent_id)}
                          </span>`
                        )
                        .join("")}
                    </div>`
                  : ""
              }
              ${
                r.context_id
                  ? `<div style="margin-top:6px;text-align:right">
                      <button type="button" class="btn btn-ghost btn-sm" data-sch-jump-thread="${escapeHtml(r.context_id)}">查看记录 ${uiIcon("arrow-right", 12)}</button>
                    </div>`
                  : ""
              }
            </div>
          `;
        })
        .join("")}
    </div>
  `;
}

// 长轮询刷新时只更新头部状态与执行历史，不重建 Tab 1 表单以免销毁编辑中的草稿
export function refreshScheduleDrawerStatus(root) {
  const sch = findSelectedSchedule();
  if (!sch || !root) return;
  const hi = healthInfo(sch);
  const dot = root.querySelector("[data-sch-drawer-status-dot]");
  if (dot) dot.className = `status-dot ${hi.dot}`;
  const pill = root.querySelector("[data-sch-drawer-health-pill]");
  if (pill) {
    pill.className = hi.pill;
    pill.textContent = hi.text;
  }
  const histBox = root.querySelector("[data-sch-history-list]");
  if (histBox) {
    histBox.innerHTML = renderHistoryHtml(sch);
    if (typeof histBox.querySelectorAll === "function") {
      histBox.querySelectorAll("[data-sch-jump-thread]").forEach((btn) => {
        btn.addEventListener("click", () => {
          setState({
            selectedScheduleKey: null,
            activeTab: "threads",
            selectedThreadId: btn.getAttribute("data-sch-jump-thread"),
            selectedThreadDetail: null,
          });
        });
      });
    }
  }
}

export function renderScheduleDrawer(root, refreshFn) {
  const sch = findSelectedSchedule();
  if (!sch) {
    root.innerHTML = "";
    return;
  }

  const agents = store.state?.agents || [];
  const devices = store.state?.devices || [];
  const playbooks = store.state?.playbooks || [];
  const agentMap = new Map(agents.map((a) => [a.id, a]));
  const isHub = sch.driver === "hub";
  const canTrigger = isHub || Boolean(sch.triggerable);
  const activeTab = !isHub || store.scheduleDrawerTab !== "checkin"
    ? (store.scheduleDrawerTab || "edit")
    : "edit";
  const hi = healthInfo(sch);

  const sourceLabel = isHub
    ? "中台编排"
    : `外部自管 · ${sch.agent_device_name || agentMap.get(sch.agent_id)?.name || sch.agent_id}`;

  const createdBy = sch.created_by || "owner";
  const updatedBy = sch.updated_by || "owner";
  const createdByName = sch.created_by_name || agentMap.get(createdBy)?.name || createdBy;
  const updatedByName = sch.updated_by_name || agentMap.get(updatedBy)?.name || updatedBy;
  const auditParts = [];
  if (isHub && createdBy !== "owner") auditParts.push(`由 ${createdByName} 创建`);
  if (isHub && updatedBy !== "owner" && (updatedBy !== createdBy || createdBy === "owner")) {
    auditParts.push(`最近由 ${updatedByName} 修改`);
  }

  const draft = isHub
    ? createHubFormDraft({ existing: sch, agents, playbooks })
    : null;

  const edgeAgent = !isHub ? agentMap.get(sch.agent_id) : null;
  const edgePeriodRaw = sch.cron_expr
    ? `${sch.cron_expr} · ${sch.timezone || "Asia/Shanghai"}`
    : `${formatInterval(sch.interval_min)} · ${sch.timezone || "Asia/Shanghai"}`;
  const edgePresetEvery = EDGE_EVERY_PRESETS.find((p) => p.min === sch.interval_min)?.id || `${sch.interval_min || 60}m`;
  const snippets = !isHub
    ? buildEdgeQuickSnippets({
        hubUrl: store.state?.hub_url,
        schId: sch.id,
        schName: sch.name,
        every: edgePresetEvery,
      })
    : null;

  root.innerHTML = `
    <div class="drawer-backdrop" data-drawer-backdrop>
      <aside class="drawer-panel sch-drawer-panel">
        <div class="row-between" style="margin-bottom:12px;gap:10px;align-items:flex-start">
          <div style="min-width:0;flex:1">
            <div class="row" style="gap:8px;flex-wrap:wrap">
              <span class="status-dot ${hi.dot}" data-sch-drawer-status-dot></span>
              <h2 style="margin:0;font-size:17px" class="truncate">${escapeHtml(sch.name)}</h2>
              <span class="${hi.pill}" data-sch-drawer-health-pill>${escapeHtml(hi.text)}</span>
            </div>
            <div class="muted" style="font-size:12px;margin-top:4px">${escapeHtml(sourceLabel)} · ${escapeHtml(formatHumanSchedule(sch))}</div>
            ${auditParts.length ? `<div class="muted" style="font-size:11px;margin-top:3px">${escapeHtml(auditParts.join(" · "))}</div>` : ""}
          </div>
          <div class="row" style="gap:6px;flex-shrink:0">
            ${
              canTrigger
                ? `<button type="button" class="btn btn-secondary btn-sm" id="sch-drawer-run">${uiIcon("play", 12)} 立即运行</button>`
                : ""
            }
            <button type="button" class="btn btn-ghost btn-sm btn-icon btn-danger-ghost" id="sch-drawer-delete" title="移除定时" aria-label="移除定时">${uiIcon("trash", 14)}</button>
            <button type="button" class="btn btn-ghost btn-sm" id="sch-drawer-close">关闭</button>
          </div>
        </div>

        <div class="seg-control" style="margin-bottom:14px">
          <button type="button" class="seg-btn ${activeTab === "edit" ? "active" : ""}" data-sch-drawer-tab="edit">编辑设置</button>
          <button type="button" class="seg-btn ${activeTab === "history" ? "active" : ""}" data-sch-drawer-tab="history">执行历史 (${(sch.recent_runs || []).length})</button>
          ${
            !isHub
              ? `<button type="button" class="seg-btn ${activeTab === "checkin" ? "active" : ""}" data-sch-drawer-tab="checkin">打卡接入代码</button>`
              : ""
          }
        </div>

        ${
          activeTab === "edit"
            ? isHub
              ? `<form id="sch-drawer-hub-form" class="stack-md">
                  <label class="field">
                    <span>任务名称</span>
                    <input type="text" name="name" data-sch-name-input value="${escapeHtml(draft.name)}" placeholder="例如：每日代码巡检" />
                  </label>

                  <div class="field">
                    <span>运行周期</span>
                    <div data-sch-time-slot>${renderHumanTimePicker(draft)}</div>
                  </div>

                  <div class="field">
                    <span>执行人与协作方式</span>
                    <div data-sch-collab-slot>${renderHubCollabPicker(draft, agents, devices, playbooks)}</div>
                  </div>

                  <label class="field">
                    <span>具体要做什么 *</span>
                    <textarea name="input_text" data-sch-goal-input rows="3" placeholder="写明执行目标与预期交付物..." required>${escapeHtml(draft.inputText)}</textarea>
                  </label>

                  ${renderHubAdvancedDetails(draft, { isCreate: false })}

                  <div class="row-between" style="padding-top:4px">
                    <span class="muted" style="font-size:11px">修改执行人或时间不会丢失历史记录</span>
                    <button type="submit" class="btn btn-primary">保存修改</button>
                  </div>
                </form>`
              : `<form id="sch-drawer-edge-form" class="stack-md">
                  <div class="sch-edge-notice row-between" style="gap:10px;flex-wrap:wrap;align-items:center">
                    <span style="flex:1;min-width:200px">此定时由外部助手/脚本自行管理，中台与总管不直接修改其排期；如需调整，请直接给它派发任务让它自己修改并重新上报。</span>
                    <button type="button" class="btn btn-secondary btn-sm" id="sch-edge-dispatch-adjust">派任务让它调整</button>
                  </div>

                  <div class="card stack-sm" style="padding:12px;background:var(--bg)">
                    <div class="row-between">
                      <span class="muted" style="font-size:12px">所属节点</span>
                      <div class="row" style="gap:6px">
                        ${agentAvatar(edgeAgent || { id: sch.agent_id }, { size: "xs" })}
                        <strong style="font-size:13px">${escapeHtml(edgeAgent ? agentDisplayName(edgeAgent, sch.agent_id) : sch.agent_id)}</strong>
                      </div>
                    </div>
                    <div class="row-between" style="gap:10px">
                      <span class="muted" style="font-size:12px">当前排期（只读）</span>
                      <div style="text-align:right">
                        <div style="font-weight:600;font-size:13px">${escapeHtml(formatHumanSchedule(sch))}</div>
                        <div class="muted mono" style="font-size:11px" id="edge-readonly-period">${escapeHtml(edgePeriodRaw)}</div>
                      </div>
                    </div>
                  </div>

                  <label class="field">
                    <span>显示名称</span>
                    <input type="text" name="name" value="${escapeHtml(sch.name)}" required />
                  </label>

                  <label class="field">
                    <span>备注说明（选填）</span>
                    <input type="text" name="summary" value="${escapeHtml(sch.summary || "")}" placeholder="例如：每周自动续签开发证书" />
                  </label>

                  <label class="field">
                    <span>超时宽限期（秒，留空则按周期自动计算）</span>
                    <input type="number" name="grace_sec" min="0" max="86400" value="${sch.grace_sec ?? ""}" placeholder="自动（当前 ${escapeHtml(sch.effective_grace_sec ?? "-")} 秒）" />
                  </label>

                  <label class="row" style="font-size:13px;cursor:pointer">
                    <input type="checkbox" name="enabled" value="1" ${sch.enabled ? "checked" : ""} />
                    <span>启用超时与异常告警（取消勾选可临时静默）</span>
                  </label>

                  <label class="row" style="font-size:13px;cursor:pointer">
                    <input type="checkbox" name="triggerable" value="1" ${sch.triggerable ? "checked" : ""} />
                    <span>显示「立即运行」按钮（仅当该助手同时监听中台新任务时勾选）</span>
                  </label>

                  <div style="text-align:right">
                    <button type="submit" class="btn btn-primary">保存观测设置</button>
                  </div>
                </form>`
            : activeTab === "history"
              ? `<div data-sch-history-list>${renderHistoryHtml(sch)}</div>`
              : `<div class="stack-md">
                  <div class="muted" style="font-size:12px">
                    让外部助手或本地脚本在每次执行完后调用一次中台打卡接口即可；成功/空转不刷屏对话线程，失败或超时未报时自动推送提醒。
                  </div>
                  <div class="stack-sm">
                    <div class="row-between">
                      <strong style="font-size:12px">方式 A：Bot 提示词片段</strong>
                      <button type="button" class="btn btn-secondary btn-sm" id="sch-drawer-copy-bot">复制提示词</button>
                    </div>
                    <div class="code-box" id="sch-drawer-bot-code">${escapeHtml(snippets.botPrompt)}</div>
                  </div>
                  <div class="stack-sm">
                    <div class="row-between">
                      <strong style="font-size:12px">方式 B：ah schedule run 包装命令（0 Token）</strong>
                      <button type="button" class="btn btn-secondary btn-sm" id="sch-drawer-copy-cli">复制命令</button>
                    </div>
                    <div class="code-box" id="sch-drawer-cli-code">${escapeHtml(snippets.cliWrap)}</div>
                  </div>
                </div>`
        }
      </aside>
    </div>
  `;

  bindBackdropClose(root.querySelector("[data-drawer-backdrop]"), () => {
    setState({ selectedScheduleKey: null });
  });
  root.querySelector("#sch-drawer-close")?.addEventListener("click", () => {
    setState({ selectedScheduleKey: null });
  });

  root.querySelectorAll("[data-sch-drawer-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      setState({ scheduleDrawerTab: btn.getAttribute("data-sch-drawer-tab") });
    });
  });

  root.querySelector("#sch-drawer-run")?.addEventListener("click", async () => {
    try {
      if (isHub) await api.triggerHubSchedule(sch.id);
      else await api.triggerSchedule(sch.agent_id, sch.id);
      showToast(`已触发「${sch.name}」`);
      await refreshFn();
      refreshScheduleDrawerStatus(root);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  root.querySelector("#sch-drawer-delete")?.addEventListener("click", async () => {
    if (!confirm(`确认移除定时「${sch.name}」吗？历史任务记录仍保留。`)) return;
    try {
      if (isHub) await api.deleteHubSchedule(sch.id);
      else await api.deleteSchedule(sch.agent_id, sch.id);
      setState({ selectedScheduleKey: null });
      showToast("已移除");
      await refreshFn();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  root.querySelectorAll("[data-sch-jump-thread]").forEach((btn) => {
    btn.addEventListener("click", () => {
      setState({
        selectedScheduleKey: null,
        activeTab: "threads",
        selectedThreadId: btn.getAttribute("data-sch-jump-thread"),
        selectedThreadDetail: null,
      });
    });
  });

  root.querySelector("#sch-drawer-copy-bot")?.addEventListener("click", () => {
    const txt = root.querySelector("#sch-drawer-bot-code")?.textContent || "";
    void copyText(txt, "已复制提示词");
  });
  root.querySelector("#sch-drawer-copy-cli")?.addEventListener("click", () => {
    const txt = root.querySelector("#sch-drawer-cli-code")?.textContent || "";
    void copyText(txt, "已复制包装命令");
  });

  if (activeTab === "edit" && isHub && draft) {
    bindHubFormEvents(root, draft, { agents, devices, playbooks });
    root.querySelector("#sch-drawer-hub-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const payload = buildHubSchedulePayload(draft, { isCreate: false });
        await api.upsertHubSchedule(sch.id, payload);
        showToast("定时设置已保存");
        await refreshFn();
        renderScheduleDrawer(root, refreshFn);
      } catch (err) {
        showToast(err.message, true);
      }
    });
  }

  if (activeTab === "edit" && !isHub) {
    root.querySelector("#sch-edge-dispatch-adjust")?.addEventListener("click", () => {
      const periodLabel = formatHumanSchedule(sch);
      resetDispatchModalState();
      setState({
        selectedScheduleKey: null,
        showDispatchModal: true,
        dispatchMode: "quick",
        dispatchPlaybookId: "",
        dispatchContextId: "",
        dispatchPreselect: sch.agent_id ? [sch.agent_id] : [],
        dispatchGoalPrefill: `请帮我调整你自管的定时任务「${sch.name}」（代号 ${sch.id}，当前周期：${periodLabel}）的排期或执行内容：`,
      });
    });

    root.querySelector("#sch-drawer-edge-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget || e.target);
      const graceRaw = String(fd.get("grace_sec") || "").trim();
      // 严守 Edge 边界：仅提交中台观测属性，绝不携带 cron_expr / every / interval_min / timezone
      const payload = {
        name: String(fd.get("name") || "").trim() || sch.name,
        summary: String(fd.get("summary") || "").trim(),
        grace_sec: graceRaw === "" ? null : Math.max(0, Math.trunc(Number(graceRaw))),
        enabled: Boolean(fd.get("enabled")),
        triggerable: Boolean(fd.get("triggerable")),
      };
      try {
        await api.upsertSchedule(sch.agent_id, sch.id, payload);
        showToast("已保存外部定时观测设置");
        await refreshFn();
        renderScheduleDrawer(root, refreshFn);
      } catch (err) {
        showToast(err.message, true);
      }
    });
  }
}
