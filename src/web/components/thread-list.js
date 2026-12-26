// 左侧任务记录列表组件：4 个筛选 Tab、极简双行卡片、可信来源轻标识、全库搜索高亮与游标加载更多。

import { isEn, tr } from "../i18n.js";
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

function renderOriginChips(originBadges = []) {
  if (!Array.isArray(originBadges) || !originBadges.length) return "";
  return originBadges
    .map((label) => {
      const isEvent = label === "事件" || label === "Event";
      const display =
        label === "事件"
          ? tr("事件", "Event")
          : label === "定时" || label === "Cron"
            ? tr("定时", "Scheduled")
            : label;
      return `<span class="tl-origin-chip${isEvent ? " is-event" : ""}">${escapeHtml(display)}</span>`;
    })
    .join("");
}

function renderListCard(item, { selectedId = "", searchQuery = "", snippet = "", matchedTaskId = "" } = {}) {
  const active = item.context_id === selectedId;
  const dotCls = `tl-dot is-${item.statusDotTone || "gray"}`;
  const dataTaskAttr = matchedTaskId ? ` data-select-task="${escapeHtml(matchedTaskId)}"` : "";
  const showQuickCancel = !searchQuery && Boolean(item.isActive && item.canCancel);
  const cancelBtnHtml = showQuickCancel
    ? `<button
        type="button"
        class="tl-card-cancel-btn"
        data-list-cancel-thread="${escapeHtml(item.context_id)}"
        data-list-cancel-kind="${escapeHtml(item.cancelKind || "task")}"
        data-list-cancel-phase="${escapeHtml(item.cancelPhase || "active")}"${
          item.cancelWorkflowId ? ` data-list-cancel-wf="${escapeHtml(item.cancelWorkflowId)}"` : ""
        }${
          item.cancelCoordRootId ? ` data-list-cancel-coord-root="${escapeHtml(item.cancelCoordRootId)}"` : ""
        }
        title="${escapeHtml(item.cancelTitle || tr("取消任务", "Cancel task"))}"
        aria-label="${escapeHtml(
          isEn()
            ? `${item.cancelLabel || "Cancel"}: ${item.title || item.context_id}`
            : `${item.cancelLabel || "取消"}：${item.title || item.context_id}`
        )}"
      >${escapeHtml(item.cancelLabel || tr("取消", "Cancel"))}</button>`
    : "";
  return `
    <div class="tl-card${active ? " is-selected" : ""}">
      <button
        type="button"
        class="tl-card-main"
        data-select-thread="${escapeHtml(item.context_id)}"${dataTaskAttr}
      >
        <div class="tl-card-row1">
          <span class="tl-title truncate" title="${escapeHtml(item.title)}">${searchQuery ? highlightText(item.title, searchQuery) : escapeHtml(item.title)}</span>
          ${renderOriginChips(item.originBadges)}
          <span class="tl-time">${escapeHtml(formatRelativeTime(item.updated_at))}</span>
        </div>
        <div class="tl-card-row2">
          <span class="${dotCls}"></span>
          <span class="tl-subtitle truncate">${escapeHtml(item.subtitle)}</span>
          ${item.capacityBlockedBadge ? `<span class="pill pill-warning" style="font-size:10px;padding:1px 6px;flex-shrink:0">${tr("额度阻塞", "Quota Blocked")}</span>` : ""}
          ${item.authBlockedBadge ? `<span class="pill pill-danger" style="font-size:10px;padding:1px 6px;flex-shrink:0">${tr("需重新登录", "Sign-in Required")}</span>` : ""}
          ${renderAvatarStack(item.visibleAgents, item.extraAgentCount)}
        </div>
        ${snippet ? `<div class="tl-snippet truncate">${highlightText(snippet, searchQuery)}</div>` : ""}
      </button>
      ${cancelBtnHtml}
    </div>
  `;
}

function renderLoadMoreFooter({ isAttentionView, hasMore, loadingMore, loadedCount, error }) {
  const en = isEn();
  const parts = [];
  if (error) {
    parts.push(`
      <div class="tl-load-more-wrap">
        <div class="tl-load-more-meta" style="color:var(--danger)">${en ? `Load failed: ${escapeHtml(error)}` : `加载失败：${escapeHtml(error)}`}</div>
        <button type="button" class="btn btn-secondary btn-sm" data-thread-list-retry>${tr("重试加载", "Retry")}</button>
      </div>
    `);
  } else if (hasMore) {
    const meta = isAttentionView
      ? (en
          ? `More records available (${loadedCount} attention candidates loaded)`
          : `还有更多记录（已加载 ${loadedCount} 个关注候选）`)
      : (en
          ? `Showing ${loadedCount} records, more available`
          : `已显示 ${loadedCount} 条，还有更多记录`);
    parts.push(`
      <div class="tl-load-more-wrap">
        <div class="tl-load-more-meta">${escapeHtml(meta)}</div>
        <button
          type="button"
          class="btn btn-secondary btn-sm"
          data-thread-load-more="${isAttentionView ? "attention" : "all"}"
          ${loadingMore ? "disabled" : ""}
        >${loadingMore ? tr("正在加载…", "Loading…") : isAttentionView ? tr("继续加载更多", "Load more") : tr("加载更多", "Load more")}</button>
      </div>
    `);
  }
  return parts.join("");
}

// 仅渲染列表结果区内部 HTML，供搜索输入与后端结果返回时局部更新，绝不销毁重建搜索框 DOM（保护中文 IME 组词）。
export function renderThreadListBody({
  listModel,
  selectedThreadId = "",
  searchQuery = "",
  searchState = null,
  listStatus = null,
  hasMore = false,
  loadingMore = false,
  loadedCount = 0,
  isAttentionView = false,
  agentMap = null,
} = {}) {
  const { visibleItems = [], filter = "all" } = listModel || {};
  const en = isEn();
  const trimmedQuery = String(searchQuery || "").trim();
  const isSearching = Boolean(trimmedQuery);

  if (isSearching) {
    const backendMatchesQuery = searchState && String(searchState.query || "").trim() === trimmedQuery;
    if (backendMatchesQuery && searchState.loading) {
      return `<div class="tl-empty muted">${en ? `Searching all records for "${escapeHtml(trimmedQuery)}"…` : `正在全库检索「${escapeHtml(trimmedQuery)}」…`}</div>`;
    }
    if (backendMatchesQuery && searchState.error) {
      return `<div class="tl-empty muted">${en ? `Search failed: ${escapeHtml(searchState.error)}` : `检索失败：${escapeHtml(searchState.error)}`}</div>`;
    }
    if (backendMatchesQuery && Array.isArray(searchState.results)) {
      const hits = searchState.results;
      if (!hits.length) {
        return `<div class="tl-empty muted">${en ? `No records found matching "${escapeHtml(trimmedQuery)}"` : `未找到包含「${escapeHtml(trimmedQuery)}」的协作记录`}</div>`;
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
            originBadges: [],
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
                ? tr("标题命中", "Matched in title")
                : hit.match_in === "task"
                  ? tr("子任务命中", "Matched in subtask")
                  : tr("正文命中", "Matched in body"),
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
    // 后端全库搜索尚未返回时，先按本地已加载线程即时过滤，避免闪出「未找到」。
    const qLower = trimmedQuery.toLowerCase();
    const localHits = visibleItems.filter((item) => {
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
      return `<div class="tl-empty muted">${tr("正在等待检索结果…", "Waiting for search results…")}</div>`;
    }
    return localHits
      .map((item) => renderListCard(item, { selectedId: selectedThreadId, searchQuery: trimmedQuery }))
      .join("");
  }

  const isLoaded = listStatus ? Boolean(listStatus.loaded) : true;
  const isLoading = Boolean(listStatus?.loading);
  const loadErr = String(listStatus?.error || "");
  const effectiveLoadedCount = Number.isFinite(Number(loadedCount)) && loadedCount > 0 ? loadedCount : visibleItems.length;

  if (!isLoaded) {
    if (loadErr && !isLoading) {
      return `
        <div class="tl-empty">
          <div style="color:var(--danger);margin-bottom:8px">${en ? `Load failed: ${escapeHtml(loadErr)}` : `加载失败：${escapeHtml(loadErr)}`}</div>
          <button type="button" class="btn btn-secondary btn-sm" data-thread-list-retry>${tr("重试加载", "Retry")}</button>
        </div>
      `;
    }
    return `<div class="tl-empty muted">${tr("正在加载任务记录…", "Loading tasks…")}</div>`;
  }

  if (!visibleItems.length) {
    if (loadErr && !isLoading) {
      return `
        <div class="tl-empty">
          <div style="color:var(--danger);margin-bottom:8px">${en ? `Load failed: ${escapeHtml(loadErr)}` : `加载失败：${escapeHtml(loadErr)}`}</div>
          <button type="button" class="btn btn-secondary btn-sm" data-thread-list-retry>${tr("重试加载", "Retry")}</button>
        </div>
      `;
    }
    // 关注候选尚有未加载游标时，严禁展示虚假的「当前没有…」空状态。
    if (hasMore) {
      const hint = isAttentionView
        ? (en
            ? `Loaded ${effectiveLoadedCount} attention candidates with no match in this tab yet; more records are available.`
            : `已加载 ${effectiveLoadedCount} 个关注候选，当前批次未匹配到该分类，还有更多记录未读取。`)
        : tr("还有更多记录未读取。", "More records are available.");
      return `
        <div class="tl-empty muted">${escapeHtml(hint)}</div>
        ${renderLoadMoreFooter({ isAttentionView, hasMore, loadingMore, loadedCount: effectiveLoadedCount, error: loadErr })}
      `;
    }
    const emptyLabel =
      filter === "active"
        ? tr("当前没有进行中的协作", "No active tasks right now")
        : filter === "pending"
          ? tr("当前没有待你处理的事项", "Nothing needs your action right now")
          : filter === "abnormal"
            ? tr("当前没有需要关注的异常", "No issues need attention right now")
            : tr("暂无任务记录", "No task records yet");
    return `<div class="tl-empty muted">${emptyLabel}</div>`;
  }

  return (
    visibleItems
      .map((item) => renderListCard(item, { selectedId: selectedThreadId }))
      .join("") +
    renderLoadMoreFooter({ isAttentionView, hasMore, loadingMore, loadedCount: effectiveLoadedCount, error: loadErr })
  );
}

export function renderThreadListSidebar({
  listModel,
  selectedThreadId = "",
  searchQuery = "",
  searchState = null,
  listStatus = null,
  hasMore = false,
  loadingMore = false,
  loadedCount = 0,
  isAttentionView = false,
  hasNewUpdates = false,
  agentMap = null,
  tabCounts = null,
  tabCountsLoaded = true,
  tabCountsHasMore = undefined,
  tabCountsError = "",
} = {}) {
  const { counts = { all: 0, active: 0, pending: 0, abnormal: 0 }, filter = "all", attentionHasMore = false } = listModel || {};
  const en = isEn();
  const effectiveCounts = tabCounts || counts;
  const effectiveTabHasMore = tabCountsHasMore !== undefined ? Boolean(tabCountsHasMore) : Boolean(attentionHasMore);
  const tabs = [
    { key: "all", label: tr("全部", "All"), count: counts.all },
    { key: "active", label: tr("进行中", "Active"), count: Number(effectiveCounts.active || 0) },
    { key: "pending", label: tr("待处理", "Pending"), count: Number(effectiveCounts.pending || 0) },
    { key: "abnormal", label: tr("异常", "Issues"), count: Number(effectiveCounts.abnormal || 0) },
  ];

  const trimmedQuery = String(searchQuery || "").trim();
  const isSearching = Boolean(trimmedQuery);
  const bodyHtml = renderThreadListBody({
    listModel,
    selectedThreadId,
    searchQuery,
    searchState,
    listStatus,
    hasMore,
    loadingMore,
    loadedCount,
    isAttentionView,
    agentMap,
  });

  const renderTabBadge = (t) => {
    if (t.key === "all") return "";
    // 关注候选尚未加载完成前不得虚报为零，统一用「…」提示未完。
    if (!tabCountsLoaded) {
      const tip = tabCountsError
        ? (en ? `Failed to load counts: ${tabCountsError}` : `角标加载失败：${tabCountsError}`)
        : tr("正在统计待关注记录", "Counting records needing attention");
      return `<span class="tl-tab-count is-${t.key}" title="${escapeHtml(tip)}">…</span>`;
    }
    // 候选尚未读完前不得报精确总数；仅显示带「+」的下界提示，计数为 0 时用「…」提示未完。
    if (effectiveTabHasMore) {
      const label = t.count > 0 ? `${t.count}+` : "…";
      return `<span class="tl-tab-count is-${t.key}" title="${escapeHtml(tr("还有更多记录未加载，当前仅统计已加载候选", "More records not yet loaded; count reflects loaded candidates only"))}">${escapeHtml(label)}</span>`;
    }
    if (t.count > 0) {
      return `<span class="tl-tab-count is-${t.key}">${t.count}</span>`;
    }
    return "";
  };

  return `
    <div class="tl-sidebar">
      <div class="tl-search-wrap">
        <input
          type="search"
          class="tl-search-input"
          data-thread-search
          value="${escapeHtml(searchQuery)}"
          placeholder="${escapeHtml(tr("搜索任务标题、正文或成员…", "Search title, content, or agent…"))}"
          aria-label="${escapeHtml(tr("搜索任务记录", "Search task records"))}"
        />
        <button type="button" class="btn btn-ghost btn-sm tl-search-clear${isSearching ? "" : " hidden"}" data-clear-thread-search title="${escapeHtml(tr("清空搜索", "Clear search"))}">×</button>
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
                ${renderTabBadge(t)}
              </button>
            `
          )
          .join("")}
      </div>
      <div class="tl-updates-banner${hasNewUpdates ? "" : " hidden"}" data-thread-updates-banner role="status">
        <button type="button" class="tl-updates-btn" data-thread-back-to-latest>${tr("有更新，回到最新", "New updates · Back to latest")}</button>
      </div>
      <div class="tl-list-scroll" data-thread-list-scroll>
        ${bodyHtml}
      </div>
    </div>
  `;
}
