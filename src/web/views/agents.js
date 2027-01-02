import {
  getAgentLiveTaskSummary,
  normalizeAgentFilter,
  resolveAgentAvailability,
  resolveDeviceConnectionStatus,
} from "../agent-view-model.js";
import { api } from "../api.js";
import { buildDeviceUiCommand, isGrantControlledDevice, resolveHubUrlForOnboarding } from "../device-pair.js";
import { renderAgentCard } from "../components/agent-card.js";
import { resetAddModalState } from "../components/add-modal.js";
import { resetAddWorkerModalState } from "../components/add-worker-modal.js";
import { deviceAvatar, uiIcon } from "../icons.js";
import { isEn, tr } from "../i18n.js";
import { setState, store } from "../state.js";
import {
  copyText,
  escapeHtml,
  formatRelativeTime,
  isScriptAgent,
  onlineFractionLabel,
  showToast,
  sortAgentsForDisplay,
  sortDevicesForDisplay,
} from "../utils.js";

function matchesStatus(avail, filterId) {
  if (filterId === "paused") return avail.isPaused;
  if (filterId === "available") return avail.isAvailable;
  if (filterId === "running") return avail.hasLive;
  return !avail.isPaused;
}

function matchesQuery(agent, qLower) {
  if (!qLower) return true;
  const parts = [
    agent.name,
    agent.id,
    agent.worker_key,
    agent.device_id,
    agent.device_name,
    agent.summary,
    agent.platform,
    agent.default_model,
    agent.detected_model,
    agent.default_thinking,
    ...(Array.isArray(agent.tools) ? agent.tools : []),
  ];
  return parts.filter(Boolean).join(" ").toLowerCase().includes(qLower);
}

function matchesDeviceQuery(dev, qLower) {
  if (!qLower) return true;
  const parts = [dev.name, dev.id, dev.os_info, dev.platform, dev.summary];
  return parts.filter(Boolean).join(" ").toLowerCase().includes(qLower);
}

function deviceEmptyNote(allDevWorkers, devConn, filterId, device = null) {
  const isGrantUnavail = (w) => Boolean(w?.grant_unavailable === true || w?.metadata?.grant_unavailable === true);
  const isManuallyPaused = (w) =>
    w?.manually_paused === true || (w?.manually_paused === undefined && w?.enabled === false && !isGrantUnavail(w));
  const pausedCount = allDevWorkers.filter(isManuallyPaused).length;
  const ungrantedCount = allDevWorkers.filter((w) => isGrantUnavail(w) && !isManuallyPaused(w)).length;
  if (filterId === "paused") {
    return devConn.paused
      ? tr("这台电脑已暂停接活。需要时点右上角「更多 → 恢复电脑」。", "This device is paused. Open More → Resume device in the top right to re-enable it.")
      : tr("这台电脑上没有已暂停的工具。", "No paused tools on this device.");
  }
  if (allDevWorkers.length > 0 && pausedCount === allDevWorkers.length) {
    return tr("这台电脑上的工具都已暂停，到「暂停」里可以恢复。", "All tools on this device are paused. Open the Paused tab to resume them.");
  }
  if (allDevWorkers.length > 0 && ungrantedCount === allDevWorkers.length) {
    return isGrantControlledDevice(device)
      ? ""
      : tr("这台电脑上的工具需要本机授权，请在该电脑打开本机管理授权。", "Tools on this device require local authorization. Open local settings on that computer to authorize.");
  }
  if (devConn.needsOnboarding) return "";
  if (isGrantControlledDevice(device) && allDevWorkers.length === 0) {
    return "";
  }
  if (filterId === "available" && allDevWorkers.length > 0) {
    if (devConn.code === "offline") {
      return tr("这台电脑暂时离线，上线后上面的工具会自动恢复可用。", "This device is currently offline. Its tools will become available automatically when it reconnects.");
    }
    if (ungrantedCount > 0 && pausedCount === 0) {
      return tr("这台电脑上的工具需要本机授权，请查看「全部」并在该电脑完成授权。", "Tools on this device require local authorization. Check All and authorize them on that computer.");
    }
    if (ungrantedCount > 0 && pausedCount > 0) {
      return tr("这台电脑上部分工具需要本机授权，部分工具已暂停；请分别在「全部」和「暂停」中查看。", "Some tools on this device require local authorization and some are paused. Check All and Paused respectively.");
    }
    return tr("这台电脑上暂无可用工具，请查看「全部」或「暂停」。", "No available tools on this device. Check All or Paused.");
  }
  return tr("这台电脑还没有添加工具，可在右上角「更多」里扫描或添加。", "No tools added on this device yet. Open More in the top right to scan or add one.");
}

function renderDeviceGuide(d, devConn, allDevWorkers, filterId) {
  if (filterId === "paused" || filterId === "running") return "";
  const hubUrl = resolveHubUrlForOnboarding(store.state);
  const grantControlled = isGrantControlledDevice(d);
  if (devConn.needsOnboarding) {
    return `
      <div class="device-connect-guide is-first-connect" data-device-first-connect="${escapeHtml(d.id)}">
        <div class="device-connect-guide-text">
          <div class="device-connect-guide-title">${uiIcon("link", 13)} <span>${tr("这台电脑还没有连上中台", "This device hasn't connected yet")}</span></div>
          <div class="muted" style="font-size:12px">${tr("请在目标电脑运行接入命令，确认短码后再选择工具与目录。", "Run the join command on this computer, confirm its code, then choose tools and folders.")}</div>
        </div>
        <div class="row" style="gap:8px;flex-wrap:wrap">
          <button type="button" class="btn btn-sm btn-secondary" data-dev-settings="${escapeHtml(d.id)}">${tr("查看设备设置", "Device settings")}</button>
        </div>
      </div>
    `;
  }
  if (grantControlled && allDevWorkers.every((w) => w.grant_unavailable || w.metadata?.grant_unavailable)) {
    if (d.is_local) {
      return `<div class="device-connect-guide is-zero-workers" data-device-grant-guide="1">
        <div class="device-connect-guide-text">${tr("本机无需配对。在中台所在电脑打开本机管理，选择工具和允许访问的目录。", "On the Hub computer, open local settings to choose tools and folders. No pairing is needed.")}</div>
        <a class="btn btn-sm btn-primary" href="#local-node">${tr("本机管理", "Local settings")}</a>
      </div>`;
    }
    const uiCmd = buildDeviceUiCommand(d, { hubUrl });
    return `
      <div class="device-connect-guide is-zero-workers" data-device-zero-workers="${escapeHtml(d.id)}" data-device-grant-guide="1">
        <div class="device-connect-guide-text" style="flex:1;min-width:0">
          <div class="device-connect-guide-title">${uiIcon("settings", 13)} <span>${tr("已配对，尚未在本机授权任何工具", "Paired — no local tools authorized yet")}</span></div>
          <div class="muted" style="font-size:12px;margin-bottom:6px">${tr("新配对电脑默认零工具，不会自动开放本机 CLI 或目录。请在该电脑终端运行下方命令（带正确的独立配置目录），在本地浏览器授权工具与目录：", "Newly paired computers start with zero enabled tools and do not expose local CLIs or folders automatically. Run this command (with the isolated config directory) on that computer to authorize tools and directories locally:")}</div>
          <div class="code-box" style="font-size:12px" data-device-ui-cmd-box="${escapeHtml(d.id)}">${escapeHtml(uiCmd)}</div>
        </div>
        <div class="row" style="gap:8px;flex-wrap:wrap">
          <button type="button" class="btn btn-sm btn-primary" data-copy-device-ui-cmd="${escapeHtml(d.id)}" data-ui-cmd="${escapeHtml(uiCmd)}">${tr("复制授权命令", "Copy command")}</button>
          <button type="button" class="btn btn-sm btn-secondary" data-dev-settings="${escapeHtml(d.id)}">${tr("查看设备设置", "Device settings")}</button>
        </div>
      </div>
    `;
  }
  if (devConn.code === "online" && allDevWorkers.length === 0) {
    const uiCmd = buildDeviceUiCommand(d, { hubUrl });
    return `
      <div class="device-connect-guide is-zero-workers" data-device-zero-workers="${escapeHtml(d.id)}">
        <div class="device-connect-guide-text">
          <div class="device-connect-guide-title">${uiIcon("scan", 13)} <span>${tr("已连接，尚未发现本机工具", "Connected — no local tools found yet")}</span></div>
          <div class="muted" style="font-size:12px">${
            isEn()
              ? `Scan for installed CLI tools on this computer, add one manually, or run <span class="mono">${escapeHtml(uiCmd)}</span> locally on that computer.`
              : `可以先扫描本机已安装的 CLI 工具、手动添加工具与快捷命令，或在该电脑运行 <span class="mono">${escapeHtml(uiCmd)}</span> 打开本机管理。`
          }</div>
        </div>
        <div class="row" style="gap:8px;flex-wrap:wrap">
          <button type="button" class="btn btn-sm btn-primary" data-dev-scan-workers="${escapeHtml(d.id)}">${uiIcon("scan", 12)} ${tr("扫描本机工具", "Scan local tools")}</button>
          <button type="button" class="btn btn-sm btn-secondary" data-dev-add-worker="${escapeHtml(d.id)}" data-add-kind="agent">${uiIcon("plus", 12)} ${tr("添加本地工具", "Add local tool")}</button>
        </div>
      </div>
    `;
  }
  return "";
}

function renderDeviceNodeSection(d, allDevWorkers, matchedWorkers, tasks, options) {
  const en = isEn();
  const { isCollapsed, isFocused, isFiltered, hasQuery, filterId, devConn } = options;
  const onlineLabel = devConn.needsOnboarding
    ? ""
    : onlineFractionLabel(allDevWorkers, { deviceEnabled: d.enabled !== false });
  const capBadge = (d.active_count || 0) > 0
    ? `<span class="pill pill-primary">${en ? `${d.active_count} running` : `处理中 ${d.active_count} 个`}</span>`
    : "";
  const docSummary = d.doctor?.summary;
  const docBadge =
    docSummary && Number(docSummary.fail || 0) > 0
      ? `<span class="pill pill-danger">${en ? `Doctor errors ${Number(docSummary.fail)}` : `自检异常 ${Number(docSummary.fail)}`}</span>`
      : docSummary && Number(docSummary.warn || 0) > 0
        ? `<span class="pill pill-warning">${en ? `Doctor warnings ${Number(docSummary.warn)}` : `自检告警 ${Number(docSummary.warn)}`}</span>`
        : "";
  const statusPillTone = devConn.code === "online"
    ? "pill-success"
    : devConn.code === "paused"
      ? "pill-warning"
      : "";
  const subParts = [
    d.os_info || d.platform || (devConn.needsOnboarding ? tr("等待首次连接", "Awaiting first connection") : tr("未知系统", "Unknown OS")),
    devConn.needsOnboarding
      ? tr("尚未上线", "Never connected")
      : en
        ? `Last seen ${formatRelativeTime(d.last_seen_at)}`
        : `最近活跃 ${formatRelativeTime(d.last_seen_at)}`,
    d.summary || "",
  ].filter(Boolean);
  const hubUrl = resolveHubUrlForOnboarding(store.state);
  const grantControlled = isGrantControlledDevice(d);
  const uiCmd = buildDeviceUiCommand(d, { hubUrl });
  const guideHtml = renderDeviceGuide(d, devConn, allDevWorkers, filterId);
  const emptyText = deviceEmptyNote(allDevWorkers, devConn, filterId, d);

  return `
    <section class="device-node-card ${isFocused ? "is-focused" : ""} ${devConn.needsOnboarding ? "is-first-connect" : ""}" data-device-card="${escapeHtml(d.id)}" data-device-status="${escapeHtml(devConn.code)}">
      <div class="device-node-head">
        <div
          class="device-node-toggle"
          role="button"
          tabindex="0"
          aria-expanded="${isCollapsed ? "false" : "true"}"
          data-toggle-device-collapse="${escapeHtml(d.id)}"
        >
          <span class="device-chevron ${isCollapsed ? "" : "is-open"}">${uiIcon("chevron-right", 14)}</span>
          ${deviceAvatar(d, { size: "xl", status: devConn.avatarStatus, title: devConn.label })}
          <div style="min-width:0;flex:1">
            <div class="row" style="flex-wrap:wrap;gap:8px">
              <strong class="device-name">${escapeHtml(d.name || d.id)}</strong>
              ${d.is_local ? `<span class="pill pill-primary">${tr("这台电脑", "This computer")}</span>` : ""}
              ${grantControlled ? `<span class="pill" data-device-grant-pill>${tr("本机授权受控", "Local grants")}</span>` : ""}
              <span class="pill ${statusPillTone}" data-device-status-pill>${escapeHtml(devConn.label)}</span>
              ${onlineLabel && devConn.code !== "paused" ? `<span class="pill">${escapeHtml(onlineLabel)}</span>` : ""}
              ${capBadge}
              ${docBadge}
              ${
                (hasQuery || isFiltered) && matchedWorkers.length !== allDevWorkers.length
                  ? `<span class="pill pill-primary">${en ? `${matchedWorkers.length} matched` : `匹配 ${matchedWorkers.length}`}</span>`
                  : ""
              }
            </div>
            <div class="muted device-sub">
              <span class="mono">${escapeHtml(d.id)}</span> · ${escapeHtml(subParts.join(" · "))}
            </div>
          </div>
        </div>

        <div class="row device-node-actions">
          <button type="button" class="btn btn-sm btn-secondary" data-dev-settings="${escapeHtml(d.id)}" title="${tr("管理该电脑的 iMessage 提醒、Worker 启停与健康自检", "Manage iMessage alerts, worker toggles, and health checks for this device")}">${uiIcon("settings", 12)} ${tr("设备设置", "Device settings")}</button>
          <details class="device-more-menu" data-device-menu="${escapeHtml(d.id)}">
            <summary class="btn btn-sm btn-secondary device-more-trigger" aria-label="${escapeHtml(en ? `More actions (${d.name || d.id})` : `更多操作（${d.name || d.id}）`)}">${uiIcon("more-horizontal", 13)}<span>${tr("更多", "More")}</span></summary>
            <div class="device-more-popover" role="menu">
              ${
                grantControlled
                  ? `<button type="button" class="device-menu-item" role="menuitem" data-copy-device-ui-cmd="${escapeHtml(d.id)}" data-ui-cmd="${escapeHtml(uiCmd)}">${uiIcon("settings", 13)} <span>${tr("复制本机授权命令 (ah ui)", "Copy local auth command (ah ui)")}</span></button>`
                  : `<button type="button" class="device-menu-item" role="menuitem" data-dev-add-worker="${escapeHtml(d.id)}" data-add-kind="agent">${uiIcon("plus", 13)} <span>${tr("添加本地工具", "Add local tool")}</span></button>
              <button type="button" class="device-menu-item" role="menuitem" data-dev-add-worker="${escapeHtml(d.id)}" data-add-kind="script">${uiIcon("plus", 13)} <span>${tr("添加快捷命令", "Add script shortcut")}</span></button>
              <button type="button" class="device-menu-item" role="menuitem" data-dev-scan-workers="${escapeHtml(d.id)}">${uiIcon("scan", 13)} <span>${tr("扫描本机工具", "Scan local tools")}</span></button>`
              }
              <button type="button" class="device-menu-item" role="menuitem" data-dev-refresh-models="${escapeHtml(d.id)}" title="${tr("刷新该电脑上各工具的可用模型与默认配置", "Refresh available models and default settings on this device")}">${uiIcon("retry", 13)} <span>${tr("刷新模型", "Refresh models")}</span></button>
              <button type="button" class="device-menu-item" role="menuitem" data-dev-toggle="${escapeHtml(d.id)}" data-dev-enabled="${d.enabled ? "1" : "0"}">
                ${d.enabled ? `${uiIcon("pause", 13)} <span>${tr("暂停电脑", "Pause device")}</span>` : `${uiIcon("play", 13)} <span>${tr("恢复电脑", "Resume device")}</span>`}
              </button>
              <div class="device-menu-sep" role="separator"></div>
              <button type="button" class="device-menu-item is-danger" role="menuitem" data-dev-delete="${escapeHtml(d.id)}">${uiIcon("trash", 13)} <span>${tr("移除电脑", "Remove device")}</span></button>
            </div>
          </details>
        </div>
      </div>

      ${
        isCollapsed
          ? ""
          : (() => {
              const aiWorkers = matchedWorkers.filter((a) => !isScriptAgent(a));
              const scriptWorkers = matchedWorkers.filter((a) => isScriptAgent(a));
              if (!matchedWorkers.length) {
                return `<div class="device-node-body stack-sm">
                  ${guideHtml}
                  ${emptyText ? `<div class="device-empty-note muted">${escapeHtml(emptyText)}</div>` : ""}
                </div>`;
              }
              return `<div class="device-node-body stack-md">
                ${guideHtml}
                ${
                  aiWorkers.length
                    ? `<div class="stack-sm">
                        ${scriptWorkers.length ? `<div class="muted" style="font-size:12px;font-weight:600">${en ? `AI Tools (${aiWorkers.length})` : `AI 工具 (${aiWorkers.length})`}</div>` : ""}
                        <div class="device-worker-grid">${aiWorkers
                          .map((a) => renderAgentCard(a, tasks, { compactInDevice: true, device: d }))
                          .join("")}</div>
                      </div>`
                    : ""
                }
                ${
                  scriptWorkers.length
                    ? `<div class="stack-sm">
                        <div class="muted" style="font-size:12px;font-weight:600">${en ? `Script Shortcuts (Fixed Script · Zero Tokens) (${scriptWorkers.length})` : `快捷命令（固定脚本 · 零 Token） (${scriptWorkers.length})`}</div>
                        <div class="device-worker-grid">${scriptWorkers
                          .map((a) => renderAgentCard(a, tasks, { compactInDevice: true, device: d }))
                          .join("")}</div>
                      </div>`
                    : ""
                }
              </div>`;
            })()
      }
    </section>
  `;
}

function computeAgentsViewState(s) {
  const agents = sortAgentsForDisplay(s.agents || []);
  const devices = sortDevicesForDisplay(s.devices || []);
  const tasks = s.tasks || [];
  const f = normalizeAgentFilter(store.agentFilter);
  const qRaw = String(store.agentSearch || "");
  const q = qRaw.trim().toLowerCase();
  const collapsedSet = new Set(Array.isArray(store.collapsedDeviceIds) ? store.collapsedDeviceIds : []);
  const focusId = store.focusDeviceId || "";

  const devMap = new Map(devices.map((d) => [d.id, d]));
  const availById = new Map();
  for (const a of agents) {
    const dev = a.device_id ? devMap.get(a.device_id) || null : null;
    availById.set(a.id, resolveAgentAvailability(a, { device: dev, devices, tasks }));
  }

  const cloudAgents = agents.filter((a) => a.kind !== "device-worker");
  const deviceWorkers = agents.filter((a) => a.kind === "device-worker");
  const activeCount = agents.filter((a) => !availById.get(a.id)?.isPaused).length;
  const availableCount = agents.filter((a) => availById.get(a.id)?.isAvailable).length;
  const runningCount = agents.filter((a) => availById.get(a.id)?.hasLive).length;
  const pausedCount = agents.filter((a) => availById.get(a.id)?.isPaused).length;

  const en = isEn();
  const FILTERS = [
    { id: "all", label: en ? `All (${activeCount})` : `全部 (${activeCount})` },
    { id: "available", label: en ? `Available (${availableCount})` : `可用 (${availableCount})` },
    { id: "running", label: en ? `Running (${runningCount})` : `进行中 (${runningCount})` },
    { id: "paused", label: en ? `Paused (${pausedCount})` : `暂停 (${pausedCount})` },
  ];

  const cloudFiltered = cloudAgents.filter(
    (a) => matchesStatus(availById.get(a.id), f) && matchesQuery(a, q)
  );
  const showCloudSection = cloudFiltered.length > 0;

  const deviceEntries = [];
  for (const d of devices) {
    const allDevWorkers = deviceWorkers.filter((a) => a.device_id === d.id);
    const devConn = resolveDeviceConnectionStatus(d, allDevWorkers);
    const devicePaused = devConn.paused;
    const matchedWorkers = devicePaused && f === "paused"
      ? allDevWorkers.filter((a) => matchesQuery(a, q))
      : allDevWorkers.filter((a) => matchesStatus(availById.get(a.id), f) && matchesQuery(a, q));

    let includeDevice = false;
    if (devicePaused && f !== "paused") {
      // 整机暂停平时不占「全部」或「可用」；仍有在途任务时，「进行中」仍要看得到。
      includeDevice = f === "running" && matchedWorkers.length > 0;
    } else if (f === "paused") {
      includeDevice = devicePaused || matchedWorkers.length > 0;
    } else if (q) {
      includeDevice = matchedWorkers.length > 0 || (f === "all" && matchesDeviceQuery(d, q));
    } else {
      includeDevice = f === "all" || matchedWorkers.length > 0;
    }
    if (!includeDevice) continue;
    const isFocused = Boolean(focusId && d.id === focusId);
    const isCollapsed = q || isFocused || devConn.needsOnboarding ? false : collapsedSet.has(d.id);
    deviceEntries.push({ device: d, devConn, allDevWorkers, matchedWorkers, isCollapsed, isFocused });
  }

  const allShownCollapsed = deviceEntries.length > 0 && deviceEntries.every((item) => item.isCollapsed);
  const showEmptyGlobal = agents.length === 0 && devices.length === 0;
  const showNoMatches = !showEmptyGlobal && !showCloudSection && deviceEntries.length === 0;
  const pausedHiddenCount = f === "paused"
    ? 0
    : agents.filter((agent) => {
        const avail = availById.get(agent.id);
        if (!avail?.isPaused || !matchesQuery(agent, q)) return false;
        if (f === "running" && avail.hasLive) return false;
        return true;
      }).length;
  const emptyMessage = pausedHiddenCount > 0
    ? en
      ? `No active matches for this filter. ${pausedHiddenCount} more ${pausedHiddenCount === 1 ? "is" : "are"} paused — open Paused to view or resume.`
      : `当前筛选下没有可接活的匹配。另有 ${pausedHiddenCount} 个已暂停的，打开「暂停」可以查看或恢复。`
    : tr("当前筛选下暂无匹配的助手或电脑。", "No matching agents or devices.");

  return {
    devices,
    tasks,
    f,
    qRaw,
    q,
    collapsedSet,
    focusId,
    FILTERS,
    cloudFiltered,
    showCloudSection,
    deviceEntries,
    allShownCollapsed,
    showEmptyGlobal,
    showNoMatches,
    emptyMessage,
  };
}

function renderAgentsListBody(view) {
  const {
    devices,
    tasks,
    f,
    q,
    cloudFiltered,
    showCloudSection,
    deviceEntries,
    showEmptyGlobal,
    showNoMatches,
    emptyMessage,
  } = view;

  const en = isEn();
  return `
    ${
      showEmptyGlobal
        ? `<div class="empty-box">
            <div style="margin-bottom:10px">${tr("还没有接入任何助手或电脑。", "No agents or devices connected yet.")}</div>
            <div class="row" style="gap:8px;justify-content:center;flex-wrap:wrap">
              <button type="button" class="btn btn-primary btn-sm" id="agents-empty-onboard-btn">${tr("+ 接入第一个助手或电脑", "+ Add your first agent or device")}</button>
              <button type="button" class="btn btn-secondary btn-sm" id="agents-empty-add-device-btn" data-open-add-device="1">${tr("+ 连接一台电脑", "+ Connect a computer")}</button>
            </div>
          </div>`
        : ""
    }

    ${
      showCloudSection
        ? `<section style="margin-bottom:22px">
            <div class="section-header" style="margin-top:8px">
              <h2 class="section-title">${en ? `Cloud / Standalone Agents (${cloudFiltered.length})` : `云端 / 独立助手 (${cloudFiltered.length})`}</h2>
            </div>
            <div class="agent-grid">${cloudFiltered.map((a) => renderAgentCard(a, tasks, { devices })).join("")}</div>
          </section>`
        : ""
    }

    ${
      deviceEntries.length
        ? `<section>
            <div class="section-header" style="margin-top:${showCloudSection ? "6px" : "8px"}">
              <h2 class="section-title">${en ? `My Computers (${deviceEntries.length})` : `我的电脑 (${deviceEntries.length})`}</h2>
              <button type="button" class="btn btn-secondary btn-sm" id="btn-agents-add-device" data-open-add-device="1">${uiIcon("plus", 12)} ${devices.length > 0 ? tr("连接另一台电脑", "Connect another computer") : tr("连接电脑", "Connect computer")}</button>
            </div>
            <div class="stack-md">
              ${deviceEntries
                .map(({ device, devConn, allDevWorkers, matchedWorkers, isCollapsed, isFocused }) =>
                  renderDeviceNodeSection(device, allDevWorkers, matchedWorkers, tasks, {
                    devConn,
                    isCollapsed,
                    isFocused,
                    isFiltered: f !== "all",
                    hasQuery: Boolean(q),
                    filterId: f,
                  })
                )
                .join("")}
            </div>
          </section>`
        : ""
    }

    ${
      showNoMatches
        ? `<div class="empty-box">${escapeHtml(emptyMessage)}</div>`
        : ""
    }
  `;
}

function closeOpenDeviceMenus(scopeRoot, exceptEl = null) {
  if (!scopeRoot || typeof scopeRoot.querySelectorAll !== "function") return;
  scopeRoot.querySelectorAll("details.device-more-menu[open]").forEach((menu) => {
    if (menu !== exceptEl) menu.open = false;
  });
}

function bindAgentListEvents(listRoot, refreshFn) {
  if (!listRoot || typeof listRoot.querySelectorAll !== "function") return;

  listRoot.querySelector("#agents-empty-onboard-btn")?.addEventListener("click", () => {
    resetAddModalState("agent");
    setState({ showAddModal: "agent" });
  });

  listRoot.querySelectorAll("[data-open-add-device]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      closeClosestMenu(btn);
      resetAddModalState("device");
      setState({ showAddModal: "device" });
    });
  });

  listRoot.querySelectorAll("[data-copy-device-ui-cmd]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      closeClosestMenu(btn);
      const cmd = btn.getAttribute("data-ui-cmd") || "";
      if (cmd) void copyText(cmd, tr("已复制本机授权命令", "Copied local authorization command"));
    });
  });

  // 同时只展开一个设备菜单，点击菜单项后收起，键盘 Esc 收起。
  listRoot.querySelectorAll("details.device-more-menu").forEach((menu) => {
    menu.addEventListener("toggle", () => {
      if (menu.open) closeOpenDeviceMenus(listRoot, menu);
    });
    menu.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && menu.open) {
        e.preventDefault();
        e.stopPropagation();
        menu.open = false;
        menu.querySelector("summary")?.focus?.();
      }
    });
  });

  const closeClosestMenu = (el) => {
    const menu = el?.closest?.("details.device-more-menu");
    if (menu) menu.open = false;
  };

  const toggleOneDevice = (id) => {
    if (!id) return;
    const next = new Set(Array.isArray(store.collapsedDeviceIds) ? store.collapsedDeviceIds : []);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setState({ collapsedDeviceIds: [...next] });
  };

  listRoot.querySelectorAll("[data-toggle-device-collapse]").forEach((el) => {
    el.addEventListener("click", () => toggleOneDevice(el.getAttribute("data-toggle-device-collapse")));
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggleOneDevice(el.getAttribute("data-toggle-device-collapse"));
      }
    });
  });

  listRoot.querySelectorAll("[data-dev-settings]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      closeClosestMenu(btn);
      setState({
        selectedDeviceId: btn.getAttribute("data-dev-settings"),
        selectedAgentId: null,
        showSettingsDrawer: false,
        selectedScheduleKey: null,
      });
    });
  });

  listRoot.querySelectorAll("[data-dev-add-worker]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      closeClosestMenu(btn);
      const kind = btn.getAttribute("data-add-kind") === "script" ? "script" : "agent";
      resetAddWorkerModalState(kind);
      setState({ showAddWorkerDeviceId: btn.getAttribute("data-dev-add-worker") });
    });
  });

  listRoot.querySelectorAll("[data-dev-scan-workers]").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      closeClosestMenu(btn);
      const id = btn.getAttribute("data-dev-scan-workers");
      try {
        const res = await api.scanDeviceWorkers(id, {});
        if (res.local) {
          const added = Array.isArray(res.added) ? res.added : [];
          showToast(
            added.length
              ? isEn()
                ? `Found ${res.discovered_count} local ${res.discovered_count === 1 ? "tool" : "tools"}; added: ${added.join(", ")}`
                : `扫描到 ${res.discovered_count} 个本机工具，已新增上线: ${added.join(", ")}`
              : isEn()
                ? `Detected ${res.discovered_count || 0} local ${Number(res.discovered_count || 0) === 1 ? "tool" : "tools"}; all are already listed`
                : `共检测到 ${res.discovered_count || 0} 个本机工具，均已在列表中`
          );
          await refreshFn();
        } else {
          await copyText(res.cli_command || "ah workers scan", tr("远端电脑请在终端运行扫描命令（已复制：ah workers scan）", "Run the scan command on the remote computer (copied: ah workers scan)"));
        }
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  listRoot.querySelectorAll("[data-dev-refresh-models]").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      closeClosestMenu(btn);
      if (btn.disabled) return;
      const id = btn.getAttribute("data-dev-refresh-models");
      btn.disabled = true;
      try {
        const res = await api.refreshDeviceCapabilities(id);
        if (res?.local) {
          showToast(isEn() ? `Refreshed available models for ${Number(res.refreshed_count ?? 0)} tools` : `已刷新 ${Number(res.refreshed_count ?? 0)} 个工具的可用模型`);
          await refreshFn();
        } else {
          showToast(res?.online ? tr("已通知远端电脑刷新模型，几秒后自动同步", "Requested model refresh on the remote device; will sync in a few seconds") : tr("远端电脑当前离线，将在下次上线后自动刷新", "Remote device is offline; models will refresh automatically when it reconnects"));
        }
      } catch (err) {
        showToast(err.message, true);
      } finally {
        btn.disabled = false;
      }
    });
  });

  listRoot.querySelectorAll("[data-open-agent]").forEach((el) => {
    el.addEventListener("click", (e) => {
      if (e.target.closest("[data-quick-dispatch]")) return;
      setState({ selectedAgentId: el.getAttribute("data-open-agent") });
    });
  });

  listRoot.querySelectorAll("[data-quick-dispatch]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      setState({
        showDispatchModal: true,
        dispatchPreselect: [btn.getAttribute("data-quick-dispatch")],
        dispatchContextId: "",
      });
    });
  });

  listRoot.querySelectorAll("[data-dev-toggle]").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      closeClosestMenu(btn);
      const id = btn.getAttribute("data-dev-toggle");
      const cur = btn.getAttribute("data-dev-enabled") === "1";
      try {
        await api.updateDevice(id, { enabled: !cur });
        showToast(cur ? tr("已暂停这台电脑接活", "Device paused") : tr("已恢复这台电脑接活", "Device resumed"));
        await refreshFn();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  listRoot.querySelectorAll("[data-dev-delete]").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      closeClosestMenu(btn);
      const id = btn.getAttribute("data-dev-delete");
      if (
        typeof globalThis.confirm === "function" &&
        !globalThis.confirm(
          isEn()
            ? `Remove device "${id}" and its auto-discovered local tools?`
            : `确定移除电脑「${id}」以及上面自动扫描的本地工具吗？`
        )
      ) return;
      try {
        await api.deleteDevice(id);
        showToast(tr("已移除电脑", "Device removed"));
        await refreshFn();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });
}

let activeMenuContainer = null;
let docClickBound = false;
function ensureOutsideMenuClickListener() {
  if (docClickBound || typeof globalThis.document?.addEventListener !== "function") return;
  docClickBound = true;
  globalThis.document.addEventListener("click", (e) => {
    if (!activeMenuContainer) return;
    if (e.target?.closest?.("details.device-more-menu")) return;
    closeOpenDeviceMenus(activeMenuContainer);
  });
}

export function renderAgentsView(container, refreshFn) {
  const s = store.state;
  if (!s) return;

  activeMenuContainer = container;
  ensureOutsideMenuClickListener();

  let latestView = computeAgentsViewState(s);
  const { f, qRaw, q, focusId, FILTERS, deviceEntries, allShownCollapsed } = latestView;

  container.innerHTML = `
    <div class="section-header agents-toolbar" style="margin-top:0">
      <div class="filter-bar">
        ${FILTERS.map(
          (item) => `
          <button type="button" class="filter-chip ${f === item.id ? "active" : ""}" data-filter="${item.id}">${escapeHtml(item.label)}</button>
        `
        ).join("")}
      </div>
      <div class="row agents-toolbar-right">
        <input
          type="text"
          id="agent-search-input"
          class="toolbar-search"
          value="${escapeHtml(qRaw)}"
          placeholder="${tr("搜索助手、电脑、模型、能力...", "Search agents, devices, models, tools...")}"
        />
        <button type="button" class="btn btn-secondary btn-sm${deviceEntries.length && !q ? "" : " hidden"}" id="btn-toggle-all-devices">${allShownCollapsed ? tr("全部展开", "Expand all") : tr("全部收起", "Collapse all")}</button>
      </div>
    </div>

    <div id="agents-list-region">
      ${renderAgentsListBody(latestView)}
    </div>
  `;

  if (focusId) {
    const focusedCard = container.querySelector(`[data-device-card="${CSS.escape(focusId)}"]`);
    focusedCard?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
    store.focusDeviceId = "";
  }

  // 局部更新列表区，保证搜索框 DOM 在输入与中文 IME 组合期间不被销毁重建。
  const syncListRegion = () => {
    const listRegion = container.querySelector("#agents-list-region");
    if (!listRegion) return;
    latestView = computeAgentsViewState(store.state || s);
    listRegion.innerHTML = renderAgentsListBody(latestView);
    const toggleAllBtn = container.querySelector("#btn-toggle-all-devices");
    if (toggleAllBtn) {
      toggleAllBtn.classList?.toggle("hidden", !(latestView.deviceEntries.length && !latestView.q));
      toggleAllBtn.textContent = latestView.allShownCollapsed ? tr("全部展开", "Expand all") : tr("全部收起", "Collapse all");
    }
    bindAgentListEvents(listRegion, refreshFn);
  };

  container.querySelectorAll("[data-filter]").forEach((btn) => {
    btn.addEventListener("click", () => setState({ agentFilter: btn.getAttribute("data-filter") }));
  });

  const searchInput = container.querySelector("#agent-search-input");
  searchInput?.addEventListener("input", (e) => {
    store.agentSearch = e.target.value;
    syncListRegion();
  });

  container.querySelector("#btn-toggle-all-devices")?.addEventListener("click", () => {
    const next = new Set(Array.isArray(store.collapsedDeviceIds) ? store.collapsedDeviceIds : []);
    if (latestView.allShownCollapsed) {
      for (const item of latestView.deviceEntries) next.delete(item.device.id);
    } else {
      for (const item of latestView.deviceEntries) next.add(item.device.id);
    }
    setState({ collapsedDeviceIds: [...next] });
  });

  const initialListRegion = container.querySelector("#agents-list-region");
  bindAgentListEvents(
    initialListRegion && typeof initialListRegion.querySelectorAll === "function" ? initialListRegion : container,
    refreshFn
  );
}
