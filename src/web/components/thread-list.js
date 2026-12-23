// 左侧任务记录列表组件：4 个筛选 Tab、极简双行卡片、全库搜索高亮与定时记录折叠栏。

import { agentDisplayName, escapeHtml, formatRelativeTime } from "../utils.js";

function highlightText(text, query) {
  const src = String(text || "");
  const q = String(query || "").trim();
  if (!q) return escapeHtml(src);
  const lower = src.toLowerCase();
  const qLower = q.toLowerCase();
  let out = "";
  let pos = 0;
  while (pos < src.length) {
    const idx = lower.indexOf(qLower, pos);
    if (idx < 0) {
      out += escapeHtml(src.slice(pos));
      break;
    }
    out += escapeHtml(src.slice(pos, idx));
    out += `<mark class="search-mark">${escapeHtml(src.slice(idx, idx + q.length))}</mark>`;
    pos = idx + q.length;
  }
  return out;
}

function avatarInitial(name) {
  const s = String(name || "").trim();
  if (!s) return "?";
  // 去掉「电脑名 · 」前缀再取首字，避免所有同机 Worker 头像都显示同一个字
  const clean = s.includes("·") ? s.split("·").pop().trim() : s;
  return (clean || s).slice(0, 1).toUpperCase();
}

function renderAvatarStack(visibleAgents = [], extraCount = 0) {
  if (!visibleAgents.length) return "";
  return `
    <span class="tl-avatars" aria-hidden="true">
      ${visibleAgents
        .map(
          (ag) =>
            `<span class="tl-avatar" title="${escapeHtml(ag.name)}">${escapeHtml(avatarInitial(ag.name))}</span>`
        )
        .join("")}
      ${extraCount > 0 ? `<span class="tl-avatar is-more">+${extraCount}</span>` : ""}
    </span>
  `;
}

function renderListCard(item, { selectedId = "", searchQuery = "", snippet = "", matchedTaskId = "" } = {}) {
  const active = item.context_id === selectedId;
  const dotCls = `tl-dot is-${item.statusDotTone || "gray"}`;
  const dataTaskAttr = matchedTaskId ? ` data-select-task="${escapeHtml(matchedTaskId)}"` : "";
  return `
    <button
      type="button"
      class="tl-card${active ? " is-selected" : ""}"
      data-select-thread="${escapeHtml(item.context_id)}"${dataTaskAttr}
    >
      <div class="tl-card-row1">
        <span class="tl-title truncate">${searchQuery ? highlightText(item.title, searchQuery) : escapeHtml(item.title)}</span>
        <span class="tl-time">${escapeHtml(formatRelativeTime(item.updated_at))}</span>
      </div>
      <div class="tl-card-row2">
        <span class="${dotCls}"></span>
        <span class="tl-subtitle truncate">${escapeHtml(item.subtitle)}</span>
        ${item.capacityBlockedBadge ? `<span class="pill pill-warning" style="font-size:10px;padding:1px 6px;flex-shrink:0">额度阻塞</span>` : ""}
        ${item.authBlockedBadge ? `<span class="pill pill-danger" style="font-size:10px;padding:1px 6px;flex-shrink:0">需重新登录</span>` : ""}
        ${renderAvatarStack(item.visibleAgents, item.extraAgentCount)}
      </div>
      ${snippet ? `<div class="tl-snippet truncate">${highlightText(snippet, searchQuery)}</div>` : ""}
    </button>
  `;
}

// 仅渲染列表结果区内部 HTML，供搜索输入与后端结果返回时局部更新，绝不销毁重建搜索框 DOM（保护中文 IME 组词）。
export function renderThreadListBody({
  listModel,
  selectedThreadId = "",
  searchQuery = "",
  searchState = null,
  scheduledExpanded = false,
  page = 1,
  pageSize = 30,
  agentMap = null,
} = {}) {
  const { visibleItems, routineScheduled, scheduledBar, filter } = listModel;
  const trimmedQuery = String(searchQuery || "").trim();
  const isSearching = Boolean(trimmedQuery);

  if (isSearching) {
    const backendMatchesQuery = searchState && String(searchState.query || "").trim() === trimmedQuery;
    if (backendMatchesQuery && searchState.loading) {
      return `<div class="tl-empty muted">正在全库检索「${escapeHtml(trimmedQuery)}」…</div>`;
    }
    if (backendMatchesQuery && searchState.error) {
      return `<div class="tl-empty muted">检索失败：${escapeHtml(searchState.error)}</div>`;
    }
    if (backendMatchesQuery && Array.isArray(searchState.results)) {
      const hits = searchState.results;
      if (!hits.length) {
        return `<div class="tl-empty muted">未找到包含「${escapeHtml(trimmedQuery)}」的协作记录</div>`;
      }
      return hits
        .map((hit) => {
          const agents = [...new Set((Array.isArray(hit.agents) ? hit.agents : []).filter(Boolean))];
          const visibleAgents = agents.slice(0, 3).map((id) => ({
            id,
            name: agentDisplayName(agentMap?.get?.(id), id),
          }));
          const attentionFailCount = Number(
            hit.needs_attention_fail_count !== undefined && hit.needs_attention_fail_count !== null
              ? hit.needs_attention_fail_count
              : (hit.unresolved_failed_count || 0)
          );
          const capacityBlockedCount = Number(hit.capacity_blocked_count || 0);
          const authBlockedCount = Number(hit.auth_blocked_count || 0);
          const wfPending = hit.workflow?.status === "waiting_confirm" || hit.workflow?.status === "paused_error";
          const isOnlyCapBlocked =
            !wfPending &&
            Number(hit.pending_action_count || 0) === 0 &&
            attentionFailCount === 0 &&
            capacityBlockedCount > 0;
          const isOnlyAuthBlocked =
            !wfPending &&
            Number(hit.pending_action_count || 0) === 0 &&
            attentionFailCount > 0 &&
            authBlockedCount > 0 &&
            authBlockedCount === attentionFailCount;
          const fakeItem = {
            context_id: hit.context_id,
            title: hit.title || hit.context_id,
            updated_at: hit.updated_at,
            capacityBlockedBadge: isOnlyCapBlocked,
            authBlockedBadge: isOnlyAuthBlocked,
            statusDotTone:
              (Number(hit.pending_action_count || 0) > 0 || wfPending)
                ? "amber"
                : attentionFailCount > 0
                  ? "red"
                  : isOnlyCapBlocked
                    ? "amber"
                    : (hit.states?.working || hit.states?.submitted)
                      ? "blue"
                      : "green",
            subtitle:
              hit.match_in === "title"
                ? "标题命中"
                : hit.match_in === "task"
                  ? "子任务命中"
                  : "正文命中",
            visibleAgents,
            extraAgentCount: Math.max(0, agents.length - 3),
          };
          return renderListCard(fakeItem, {
            selectedId: selectedThreadId,
            searchQuery: trimmedQuery,
            snippet: hit.snippet || "",
            matchedTaskId: hit.matched_task_id || "",
          });
        })
        .join("");
    }
    // 后端全库搜索尚未返回或同步渲染时，先按本地已加载线程即时过滤，避免闪出「未找到」。
    const qLower = trimmedQuery.toLowerCase();
    const seen = new Set();
    const pool = [];
    for (const item of [...visibleItems, ...routineScheduled]) {
      if (!item || seen.has(item.context_id)) continue;
      seen.add(item.context_id);
      pool.push(item);
    }
    const localHits = pool.filter((item) => {
      const hay = [
        item.title,
        item.context_id,
        item.fromName,
        ...(item.visibleAgents || []).map((a) => a.name),
        ...(item.agents || []),
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return hay.includes(qLower);
    });
    if (!localHits.length) {
      return `<div class="tl-empty muted">未找到包含「${escapeHtml(trimmedQuery)}」的协作记录</div>`;
    }
    return localHits
      .map((item) => renderListCard(item, { selectedId: selectedThreadId, searchQuery: trimmedQuery }))
      .join("");
  }

  let bodyHtml = "";
  const total = visibleItems.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(Math.max(1, Number(page || 1)), totalPages);
  const start = (safePage - 1) * pageSize;
  const paged = visibleItems.slice(start, start + pageSize);

  if (!paged.length) {
    const emptyLabel =
      filter === "active"
        ? "当前没有进行中的协作"
        : filter === "pending"
          ? "当前没有待你处理的事项"
          : filter === "abnormal"
            ? "当前没有需要关注的异常"
            : "暂无任务记录";
    bodyHtml = `<div class="tl-empty muted">${emptyLabel}</div>`;
  } else {
    bodyHtml = paged
      .map((item) => renderListCard(item, { selectedId: selectedThreadId }))
      .join("");
    if (totalPages > 1) {
      bodyHtml += `
        <div class="tl-pager">
          <button type="button" class="btn btn-ghost btn-sm" data-thread-page="${safePage - 1}" ${safePage <= 1 ? "disabled" : ""}>上一页</button>
          <span class="muted" style="font-size:12px">${safePage} / ${totalPages}</span>
          <button type="button" class="btn btn-ghost btn-sm" data-thread-page="${safePage + 1}" ${safePage >= totalPages ? "disabled" : ""}>下一页</button>
        </div>
      `;
    }
  }

  if (scheduledBar?.show) {
    // 仅在服务端明确提供今日精确计数时展示「今日」，否则诚实显示已折叠的常规记录条数。
    const summaryText =
      scheduledBar.todayOkCount !== null && scheduledBar.todayOkCount !== undefined && scheduledBar.todayOkCount > 0
        ? `自动定时记录（今日 ${scheduledBar.todayOkCount} 条正常记录）`
        : `自动定时记录（${scheduledBar.routineCount} 条常规记录）`;
    bodyHtml += `
      <div class="tl-scheduled-fold">
        <div class="tl-scheduled-bar">
          <button type="button" class="tl-scheduled-toggle" data-toggle-scheduled-fold>
            <span>${scheduledExpanded ? "▾" : "▸"}</span>
            <span class="truncate">${escapeHtml(summaryText)}</span>
          </button>
          <button type="button" class="btn btn-ghost btn-sm tl-scheduled-jump" data-jump-schedules>自动化</button>
        </div>
        ${
          scheduledExpanded
            ? `<div class="tl-scheduled-list">
                ${
                  routineScheduled.length
                    ? routineScheduled
                        .slice(0, 30)
                        .map((item) => renderListCard(item, { selectedId: selectedThreadId }))
                        .join("")
                    : `<div class="tl-empty muted" style="padding:10px 8px">暂无已折叠的常规记录</div>`
                }
              </div>`
            : ""
        }
      </div>
    `;
  }
  return bodyHtml;
}

export function renderThreadListSidebar({
  listModel,
  selectedThreadId = "",
  searchQuery = "",
  searchState = null,
  scheduledExpanded = false,
  page = 1,
  pageSize = 30,
  agentMap = null,
} = {}) {
  const { counts, filter } = listModel;
  const tabs = [
    { key: "all", label: "全部", count: counts.all },
    { key: "active", label: "进行中", count: counts.active },
    { key: "pending", label: "待处理", count: counts.pending },
    { key: "abnormal", label: "异常", count: counts.abnormal },
  ];

  const trimmedQuery = String(searchQuery || "").trim();
  const isSearching = Boolean(trimmedQuery);
  const bodyHtml = renderThreadListBody({
    listModel,
    selectedThreadId,
    searchQuery,
    searchState,
    scheduledExpanded,
    page,
    pageSize,
    agentMap,
  });

  return `
    <div class="tl-sidebar">
      <div class="tl-search-wrap">
        <input
          type="search"
          class="tl-search-input"
          data-thread-search
          value="${escapeHtml(searchQuery)}"
          placeholder="搜索任务标题、正文或成员…"
          aria-label="搜索任务记录"
        />
        <button type="button" class="btn btn-ghost btn-sm tl-search-clear${isSearching ? "" : " hidden"}" data-clear-thread-search title="清空搜索">×</button>
      </div>
      <div class="tl-tabs" role="tablist">
        ${tabs
          .map(
            (t) => `
              <button
                type="button"
                role="tab"
                class="tl-tab${filter === t.key ? " is-active" : ""}"
                data-thread-filter="${t.key}"
                aria-selected="${filter === t.key ? "true" : "false"}"
              >
                <span>${t.label}</span>
                ${t.count > 0 && t.key !== "all" ? `<span class="tl-tab-count is-${t.key}">${t.count}</span>` : ""}
              </button>
            `
          )
          .join("")}
      </div>
      <div class="tl-list-scroll" data-thread-list-scroll>
        ${bodyHtml}
      </div>
    </div>
  `;
}
