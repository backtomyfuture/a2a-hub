// T3 过程展示与协作记录对抗性行为测试（仅基于公开入口 buildThreadViewModel / renderThreadDetailView / renderThreadsView）。
// 不锁内部实现细节、CSS 类名或特定新文案，聚焦高风险行为不变量与边界退化。

import assert from "node:assert/strict";
import test from "node:test";
import { api } from "../src/web/api.js";
import { renderThreadDetailView } from "../src/web/components/thread-process.js";
import { initLocale, setLocale } from "../src/web/i18n.js";
import { setState, store, subscribe } from "../src/web/state.js";
import { buildThreadViewModel } from "../src/web/thread-view-model.js";
import {
  invalidateTaskActivitiesCache,
  notifyThreadsLiveUpdate,
  renderActivityItem,
  renderThreadsView,
  resetThreadsViewState,
} from "../src/web/views/threads.js";

const prevGlobals = {
  document: globalThis.document,
  CSS: globalThis.CSS,
  confirm: globalThis.confirm,
};

globalThis.CSS = globalThis.CSS || { escape: (s) => String(s) };
globalThis.document = globalThis.document || {
  activeElement: null,
  getElementById: () => null,
  querySelector: () => null,
};
globalThis.confirm = () => true;

test.after(() => {
  setLocale("zh-CN");
  globalThis.document = prevGlobals.document;
  globalThis.CSS = prevGlobals.CSS;
  globalThis.confirm = prevGlobals.confirm;
});

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(fn, { timeoutMs = 2000, intervalMs = 15, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  return String(haystack || "").split(needle).length - 1;
}

function stripTags(html) {
  return String(html || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

// 零依赖轻量 HTML 树与事件容器：支持任意属性/类名/标签选择器与真实点击回放，避免耦合具体属性名或样式类。
const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);

function parseAttrs(raw) {
  const attrs = {};
  const re = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    const name = m[1].toLowerCase();
    attrs[name] = m[2] ?? m[3] ?? m[4] ?? "";
  }
  return attrs;
}

function matchesSimpleSelector(node, simple) {
  if (!node || !simple) return false;
  const tagMatch = /^[a-zA-Z0-9_-]+/.exec(simple);
  let rest = simple;
  if (tagMatch) {
    if (node.tag !== tagMatch[0].toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  const tokenRe = /#([a-zA-Z0-9_-]+)|\.([a-zA-Z0-9_-]+)|\[([a-zA-Z0-9_:-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g;
  let m;
  let matchedLen = 0;
  while ((m = tokenRe.exec(rest)) !== null) {
    matchedLen += m[0].length;
    if (m[1]) {
      if (node.attrs.id !== m[1]) return false;
    } else if (m[2]) {
      const classes = String(node.attrs.class || "").split(/\s+/).filter(Boolean);
      if (!classes.includes(m[2])) return false;
    } else if (m[3]) {
      const attrName = m[3].toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(node.attrs, attrName)) return false;
      const expected = m[4] ?? m[5] ?? m[6];
      if (expected !== undefined && node.attrs[attrName] !== expected) return false;
    }
  }
  return matchedLen === rest.length;
}

function matchesSingleChain(node, selector) {
  const parts = selector.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return false;
  if (!matchesSimpleSelector(node, parts[parts.length - 1])) return false;
  let cur = node.parent;
  for (let i = parts.length - 2; i >= 0; i -= 1) {
    let found = false;
    while (cur && cur.tag !== "#root") {
      if (matchesSimpleSelector(cur, parts[i])) {
        found = true;
        cur = cur.parent;
        break;
      }
      cur = cur.parent;
    }
    if (!found) return false;
  }
  return true;
}

function matchesSelector(node, selector) {
  return String(selector || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .some((part) => matchesSingleChain(node, part));
}

function makeMiniNode(tag, attrs, parent, startIdx, rawHtmlRef) {
  const listeners = new Map();
  const node = {
    tag,
    attrs,
    parent,
    children: [],
    startIdx,
    endIdx: startIdx,
    endTagEndIdx: startIdx,
    scrollTop: 0,
    value: attrs.value || "",
    disabled: Object.prototype.hasOwnProperty.call(attrs, "disabled"),
    isConnected: true,
    classList: {
      toggle(cls, force) {
        const set = new Set(String(node.attrs.class || "").split(/\s+/).filter(Boolean));
        const next = force !== undefined ? Boolean(force) : !set.has(cls);
        if (next) set.add(cls);
        else set.delete(cls);
        node.attrs.class = [...set].join(" ");
      },
      add(cls) {
        this.toggle(cls, true);
      },
      remove(cls) {
        this.toggle(cls, false);
      },
      contains(cls) {
        return String(node.attrs.class || "").split(/\s+/).includes(cls);
      },
    },
    get outerHtml() {
      return rawHtmlRef.html.slice(node.startIdx, node.endTagEndIdx);
    },
    get textContent() {
      return stripTags(node.outerHtml);
    },
    getAttribute(name) {
      const k = String(name || "").toLowerCase();
      return Object.prototype.hasOwnProperty.call(node.attrs, k) ? node.attrs[k] : null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = listeners.get(type);
      if (!arr) return;
      listeners.set(type, arr.filter((f) => f !== fn));
    },
    matches(sel) {
      return matchesSelector(node, sel);
    },
    closest(sel) {
      let cur = node;
      while (cur && cur.tag !== "#root") {
        if (matchesSelector(cur, sel)) return cur;
        cur = cur.parent;
      }
      return null;
    },
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === node) return true;
        cur = cur.parent;
      }
      return false;
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const ch of n.children) {
          if (matchesSelector(ch, sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(node);
      return out;
    },
    querySelector(sel) {
      return node.querySelectorAll(sel)[0] || null;
    },
    click() {
      let stopped = false;
      const evt = {
        target: node,
        currentTarget: node,
        preventDefault() {},
        stopPropagation() {
          stopped = true;
        },
      };
      let cur = node;
      while (cur && !stopped) {
        const fns = cur._listeners?.get("click") || [];
        for (const fn of [...fns]) {
          evt.currentTarget = cur;
          fn(evt);
        }
        cur = cur.parent;
      }
    },
    _listeners: listeners,
  };
  return node;
}

function parseMiniHtml(html) {
  const ref = { html: String(html || "") };
  const root = makeMiniNode("#root", {}, null, 0, ref);
  root.endIdx = ref.html.length;
  root.endTagEndIdx = ref.html.length;
  const stack = [root];
  const tagRe = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9_-]+)\s*>|<([a-zA-Z0-9_-]+)((?:\s+[^<>]*?)?)(\/?)>/g;
  let m;
  while ((m = tagRe.exec(ref.html)) !== null) {
    if (m[0].startsWith("<!--")) continue;
    if (m[1]) {
      const closeTag = m[1].toLowerCase();
      for (let i = stack.length - 1; i >= 1; i -= 1) {
        if (stack[i].tag === closeTag) {
          const closed = stack.splice(i)[0];
          closed.endIdx = m.index;
          closed.endTagEndIdx = m.index + m[0].length;
          break;
        }
      }
      continue;
    }
    const tag = m[2].toLowerCase();
    const attrs = parseAttrs(m[3] || "");
    const selfClose = Boolean(m[4]) || VOID_TAGS.has(tag);
    const parent = stack[stack.length - 1];
    const node = makeMiniNode(tag, attrs, parent, m.index, ref);
    parent.children.push(node);
    if (selfClose) {
      node.endIdx = m.index + m[0].length;
      node.endTagEndIdx = m.index + m[0].length;
    } else {
      stack.push(node);
    }
  }
  for (let i = 1; i < stack.length; i += 1) {
    stack[i].endIdx = ref.html.length;
    stack[i].endTagEndIdx = ref.html.length;
  }
  return root;
}

function createInteractiveContainer() {
  let rawHtml = "";
  let tree = parseMiniHtml("");
  const containerListeners = new Map();
  const container = {
    get innerHTML() {
      return rawHtml;
    },
    set innerHTML(val) {
      rawHtml = String(val ?? "");
      tree = parseMiniHtml(rawHtml);
    },
    scrollTop: 0,
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    addEventListener(type, fn) {
      if (!containerListeners.has(type)) containerListeners.set(type, []);
      containerListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = containerListeners.get(type);
      if (!arr) return;
      containerListeners.set(type, arr.filter((f) => f !== fn));
    },
    contains(el) {
      return tree.contains(el);
    },
    querySelector(sel) {
      return tree.querySelector(sel);
    },
    querySelectorAll(sel) {
      return tree.querySelectorAll(sel);
    },
    getTree() {
      return tree;
    },
  };
  return container;
}

function makeLongMarkdownReport({ headMarker, midMarker, tailMarker, lineCount = 291, targetChars = 5619, linkPrefix = "https://example.com/issue75/ref-" }) {
  const lines = [];
  lines.push(`# ${headMarker} 多租户托管云服务实施方案`);
  lines.push("");
  lines.push(`摘要结论：保留个人版单机架构，通过同仓托管层实现隔离；详见 [架构基线](${linkPrefix}1)。`);
  for (let i = 4; i <= lineCount - 1; i += 1) {
    if (i === 40) {
      lines.push(`- 隔离设计参考 [租户隔离方案](${linkPrefix}2) 与本地权限边界核验。`);
    } else if (i === 100) {
      lines.push(`- 引导流程参考 [自助注册引导](${linkPrefix}3) 与域名路由策略。`);
    } else if (i === 145) {
      lines.push(`## ${midMarker} 存储与热池容量压测分析`);
    } else if (i === 180) {
      lines.push(`- 存储拆分参考 [独立存储选型](${linkPrefix}4) 与冷热迁移约束。`);
    } else if (i === 240) {
      lines.push(`- 验收回归参考 [上线验收清单](${linkPrefix}5) 与灰度回滚预案。`);
    } else {
      lines.push(`第 ${i} 行分析记录：核心模块边界、容量假设与回退保护说明。`);
    }
  }
  lines.push(`结论收尾：${tailMarker}`);
  let text = lines.join("\n");
  if (targetChars !== null) {
    const diff = targetChars - text.length;
    if (diff > 0) {
      lines[lineCount - 1] += " " + "x".repeat(diff - 1);
      text = lines.join("\n");
    } else if (diff < 0) {
      // 从普通填充行裁齐，保证行数、链接和哨兵标记不变
      let over = -diff;
      for (let i = 5; i < lineCount - 2 && over > 0; i += 1) {
        if (lines[i].includes("https://") || lines[i].includes("MARKER")) continue;
        const removable = Math.max(0, lines[i].length - 6);
        const take = Math.min(over, removable);
        if (take > 0) {
          lines[i] = lines[i].slice(0, lines[i].length - take);
          over -= take;
        }
      }
      text = lines.join("\n");
    }
  }
  return text;
}

function makeIssue75AdversarialFixture() {
  const agentMap = new Map([
    ["mac-mini--t3", { id: "mac-mini--t3", name: "T3 Code", kind: "device-worker", device_id: "mac-mini", device_name: "mac-mini", platform: "t3", worker_key: "t3", online: true }],
    ["muse", { id: "muse", name: "Muse", role: "leader", online: true }],
  ]);
  const report = makeLongMarkdownReport({
    headMarker: "ISSUE75_HEAD_MARKER",
    midMarker: "ISSUE75_MID_MARKER",
    tailMarker: "ISSUE75_TAIL_MARKER",
    lineCount: 291,
    targetChars: 5619,
  });
  const task = {
    id: "tsk_issue75_adv",
    root_task_id: "tsk_issue75_adv",
    context_id: "ctx_issue75_adv",
    from_node: "muse",
    to_agent_id: "mac-mini--t3",
    title: "Issue #75 多租户托管云服务实施方案",
    input_text: "请针对 Issue #75 给出详细实施方案与验收路径",
    state: "completed",
    source: "direct",
    created_at: Date.parse("2026-12-26T12:29:44.086Z"),
    claimed_at: Date.parse("2026-12-26T12:29:44.474Z"),
    completed_at: Date.parse("2026-12-26T12:43:00.631Z"),
    progress: { stage: "running" },
    attachments: [
      { id: "a75b000000000001", name: "issue75-brief.md", mime: "text/markdown", size: 1024, attachment_role: "user_input" },
    ],
    deliverables: [
      { kind: "link", type: "pr", title: "Issue 75 RFC PR", url: "https://github.com/org/repo/pull/75" },
      { kind: "link", type: "doc", title: "Isolation Design", url: "https://github.com/org/repo/issues/7501" },
      { kind: "link", type: "doc", title: "Onboarding Flow", url: "https://github.com/org/repo/issues/7502" },
      { kind: "link", type: "doc", title: "Storage Benchmark", url: "https://github.com/org/repo/issues/7503" },
      { kind: "link", type: "doc", title: "Rollout Checklist", url: "https://github.com/org/repo/issues/7504" },
    ],
    receipt: {
      summary: report.slice(0, 220),
      text: report,
      attachments: [
        { id: "a75b000000000002", name: "issue75-report.pdf", mime: "application/pdf", size: 8192, attachment_role: "deliverable" },
      ],
      data: {
        worker_key: "t3",
        actual_model: "claude-opus-4",
        thread_link: "https://app.t3.codes/threads/env-1/thr-75",
        thread_status: "completed",
      },
    },
    messages: [],
  };
  // 6 条 /root/* 正常启动/完成（先落库 id 1..6） + 6 条时间交错晚到阶段进展（后落库 id 7..12）
  const activities = [
    { id: 1, task_id: task.id, actor_id: "mac-mini--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 0, time_source: "message", kind: "milestone" }, body: "子任务启动：/root/isolation", created_at: "2026-12-26T12:30:29.930Z" },
    { id: 2, task_id: task.id, actor_id: "mac-mini--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 1, time_source: "message", kind: "milestone" }, body: "子任务启动：/root/onboarding", created_at: "2026-12-26T12:30:35.100Z" },
    { id: 3, task_id: task.id, actor_id: "mac-mini--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 2, time_source: "message", kind: "milestone" }, body: "子任务启动：/root/storage", created_at: "2026-12-26T12:30:55.843Z" },
    { id: 4, task_id: task.id, actor_id: "mac-mini--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 3, time_source: "message", kind: "milestone" }, body: "子任务完成：/root/onboarding", created_at: "2026-12-26T12:32:26.619Z" },
    { id: 5, task_id: task.id, actor_id: "mac-mini--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 4, time_source: "message", kind: "milestone" }, body: "子任务完成：/root/storage", created_at: "2026-12-26T12:32:43.205Z" },
    { id: 6, task_id: task.id, actor_id: "mac-mini--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 5, time_source: "message", kind: "milestone" }, body: "子任务完成：/root/isolation", created_at: "2026-12-26T12:33:10.550Z" },
    { id: 7, task_id: task.id, actor_id: "mac-mini--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 0, time_source: "message" }, body: "STAGE_PROG_1：核对 #75 约束与同仓隔离边界", created_at: "2026-12-26T12:30:05.021Z" },
    { id: 8, task_id: task.id, actor_id: "mac-mini--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 1, time_source: "message" }, body: "STAGE_PROG_2：拆出隔离、引导与存储三条并行审查", created_at: "2026-12-26T12:31:15.200Z" },
    { id: 9, task_id: task.id, actor_id: "mac-mini--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 2, time_source: "message" }, body: "STAGE_PROG_3：确认每户独立 SQLite 与泛域名入口可行", created_at: "2026-12-26T12:32:17.699Z" },
    { id: 10, task_id: task.id, actor_id: "mac-mini--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 3, time_source: "message" }, body: "STAGE_PROG_4：比对存储与引导结论，收敛配额阈值", created_at: "2026-12-26T12:32:55.100Z" },
    { id: 11, task_id: task.id, actor_id: "mac-mini--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 4, time_source: "message" }, body: "STAGE_PROG_5：完成热池长轮询连接上限与冷启延迟估算", created_at: "2026-12-26T12:33:40.400Z" },
    { id: 12, task_id: task.id, actor_id: "mac-mini--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 5, time_source: "message" }, body: "STAGE_PROG_6：综合三路审查并生成最终实施方案", created_at: "2026-12-26T12:34:38.731Z" },
  ];
  return {
    agentMap,
    task,
    report,
    activities,
    detail: {
      context_id: task.context_id,
      title: task.title,
      from_node: task.from_node,
      origin: {
        task_id: task.id,
        from_node: task.from_node,
        input_text: task.input_text,
        created_at: task.created_at,
        attachments: task.attachments,
      },
      tasks: [task],
    },
  };
}

function getTimelineToggleControls(tree) {
  const processSection = tree.querySelector("[data-process-section]") || tree;
  const controls = [
    ...processSection.querySelectorAll("button"),
    ...processSection.querySelectorAll("summary"),
  ];
  return controls.filter((el) => {
    if (el.getAttribute("data-cancel-task") !== null) return false;
    if (el.getAttribute("data-delete-task") !== null) return false;
    if (el.getAttribute("data-load-older-tasks") !== null) return false;
    if (el.getAttribute("data-retry-node-activities") !== null) return false;
    if (el.getAttribute("data-more-node-activities") !== null) return false;
    if (el.getAttribute("data-coord-stop") !== null) return false;
    return true;
  });
}

async function withThreadsViewSession(fn) {
  const origApi = {
    listThreads: api.listThreads,
    getThread: api.getThread,
    getTaskActivities: api.getTaskActivities,
  };
  const savedStore = {
    state: store.state,
    activeTab: store.activeTab,
    selectedThreadId: store.selectedThreadId,
    selectedThreadDetail: store.selectedThreadDetail,
    threadFilter: store.threadFilter,
    threadSearch: store.threadSearch,
    threadRawLogMode: store.threadRawLogMode,
    threadExpandedNodes: store.threadExpandedNodes,
    threadExpandedChains: store.threadExpandedChains,
    threadExpandedReply: store.threadExpandedReply,
    threadExpandedLinks: store.threadExpandedLinks,
    threadExpandedRequirement: store.threadExpandedRequirement,
    pendingScrollTaskId: store.pendingScrollTaskId,
  };
  const container = createInteractiveContainer();
  const unsub = subscribe(() => {
    if (store.activeTab === "threads" && store.state) {
      renderThreadsView(container, async () => {});
    }
  });
  try {
    resetThreadsViewState();
    return await fn({ container });
  } finally {
    unsub();
    api.listThreads = origApi.listThreads;
    api.getThread = origApi.getThread;
    api.getTaskActivities = origApi.getTaskActivities;
    Object.assign(store, savedStore);
    resetThreadsViewState();
  }
}

// =============================================================================
// 1. #75 形态单直派：5619字/291行/5链接 + 6条/root/* + 6条时间交错晚到进展
// =============================================================================
test("1. #75 单直派长报告：默认隐藏正常 /root/* 路径且进展可见、单入口看全部12、展开不重复正文/链接/附件", () => {
  const { agentMap, task, report, activities, detail } = makeIssue75AdversarialFixture();
  assert.equal(report.length, 5619, "测试夹具报告长度应精确为 5619 字符");
  assert.equal(report.split("\n").length, 291, "测试夹具报告行数应精确为 291 行");
  for (let i = 1; i <= 5; i += 1) {
    assert.ok(report.includes(`https://example.com/issue75/ref-${i}`), `测试夹具应包含第 ${i} 个链接`);
  }

  const vm = buildThreadViewModel(detail, {
    agentMap,
    activitiesByTask: new Map([[task.id, activities]]),
  });
  const renderAct = (act, agMap) => renderActivityItem(act, agMap, new Map(), { compactInNode: true });

  // A. 默认折叠态
  const collapsedHtml = renderThreadDetailView(vm, {
    agentMap,
    expandedNodeIds: new Set(),
    expandedChainIds: new Set(),
    replyExpanded: false,
    renderActivityItemFn: renderAct,
  });
  assert.ok(collapsedHtml.includes("ISSUE75_HEAD_MARKER"), "默认折叠态应展示报告开头");
  assert.ok(!collapsedHtml.includes("ISSUE75_TAIL_MARKER"), "5619 字长报告默认应折叠而非铺满整页");
  assert.ok(!collapsedHtml.includes("/root/isolation"), "默认态应隐藏正常启动/完成的 /root/isolation 内部路径");
  assert.ok(!collapsedHtml.includes("/root/onboarding"), "默认态应隐藏正常启动/完成的 /root/onboarding 内部路径");
  assert.ok(!collapsedHtml.includes("/root/storage"), "默认态应隐藏正常启动/完成的 /root/storage 内部路径");
  assert.ok(collapsedHtml.includes("STAGE_PROG_6"), "默认态必须直接可见阶段进展（最新进展）");

  const collapsedTree = parseMiniHtml(collapsedHtml);
  const timelineControls = getTimelineToggleControls(collapsedTree);
  assert.equal(
    timelineControls.length,
    1,
    `折叠态应提供单一明确的时间线入口以查看全部 12 条（实际找到 ${timelineControls.length} 个入口：${timelineControls.map((c) => c.textContent).join(" | ")}）`
  );
  assert.ok(
    timelineControls[0].textContent.includes("12"),
    `单一时间线入口应标明全部 12 条记录，实际文案：${timelineControls[0].textContent}`
  );

  // B. 展开节点（replyExpanded: false）—— 全部 12 条按真实时间戳交错呈现，且长正文/链接/附件不重复
  const expandedCollapsedReplyHtml = renderThreadDetailView(vm, {
    agentMap,
    expandedNodeIds: new Set([task.id]),
    expandedChainIds: new Set(),
    replyExpanded: false,
    renderActivityItemFn: renderAct,
    getNodeActivityStateFn: () => ({ loaded: true, items: activities, hasMore: false }),
  });
  for (let i = 1; i <= 6; i += 1) {
    assert.ok(expandedCollapsedReplyHtml.includes(`STAGE_PROG_${i}`), `展开时间线后必须包含全部阶段进展 STAGE_PROG_${i}`);
  }
  assert.equal(countOccurrences(expandedCollapsedReplyHtml, "/root/isolation"), 2, "展开后应包含 /root/isolation 的启动与完成两条");
  assert.equal(countOccurrences(expandedCollapsedReplyHtml, "/root/onboarding"), 2, "展开后应包含 /root/onboarding 的启动与完成两条");
  assert.equal(countOccurrences(expandedCollapsedReplyHtml, "/root/storage"), 2, "展开后应包含 /root/storage 的启动与完成两条");

  // 验证按真实时间交错排序（晚到高 ID 的 STAGE_PROG_1 在 12:30:05，早于 id=1 的 12:30:29）
  const chronologicalMarkers = [
    "STAGE_PROG_1",
    "/root/isolation",
    "STAGE_PROG_2",
    "STAGE_PROG_3",
    "/root/onboarding",
    "STAGE_PROG_4",
    "STAGE_PROG_5",
    "STAGE_PROG_6",
  ];
  let lastPos = -1;
  for (const marker of chronologicalMarkers) {
    const pos = expandedCollapsedReplyHtml.indexOf(marker, Math.max(0, lastPos));
    assert.ok(pos > lastPos, `展开时间线未按真实时间交错排序：${marker} 应排在前序事件之后`);
    lastPos = pos;
  }

  assert.equal(
    countOccurrences(expandedCollapsedReplyHtml, "ISSUE75_TAIL_MARKER"),
    0,
    "主答复未展开时，展开过程节点绝不得把 5619 字正文尾部重复渲染进节点详情"
  );
  assert.equal(
    countOccurrences(expandedCollapsedReplyHtml, "ISSUE75_HEAD_MARKER"),
    1,
    "展开过程节点不得把主答复开头正文再重复一遍"
  );
  assert.ok(
    countOccurrences(expandedCollapsedReplyHtml, 'href="https://example.com/issue75/ref-1"') <= 1,
    "展开过程节点不得重复渲染答复正文里的链接"
  );
  const expandedNodeDetailHtml = parseMiniHtml(expandedCollapsedReplyHtml).querySelector(`[data-node-detail="${task.id}"]`)?.outerHtml || "";
  assert.equal(
    countOccurrences(expandedNodeDetailHtml, 'href="https://example.com/issue75/ref-1"'),
    0,
    "展开过程节点详情内部不得重复出现答复正文里的链接"
  );
  assert.equal(
    countOccurrences(expandedCollapsedReplyHtml, 'href="https://github.com/org/repo/pull/75"'),
    1,
    "展开过程节点不得重复渲染交付物链接"
  );
  assert.equal(
    countOccurrences(expandedCollapsedReplyHtml, 'href="https://github.com/org/repo/issues/7504"'),
    0,
    "顶部已收纳的超额交付物链接不得在展开节点里重复平铺"
  );
  assert.equal(
    countOccurrences(expandedCollapsedReplyHtml, 'href="/api/v1/files/a75b000000000002"'),
    1,
    "展开过程节点不得重复渲染结果附件"
  );
  assert.equal(
    countOccurrences(expandedCollapsedReplyHtml, 'href="/api/v1/files/a75b000000000001"'),
    1,
    "展开过程节点不得重复渲染需求输入附件"
  );

  // C. 展开节点 + 主答复与超额交付链接也展开 —— 5 个 Markdown 链接、5 个交付链接与正文各只出现 1 次
  const expandedFullReplyHtml = renderThreadDetailView(vm, {
    agentMap,
    expandedNodeIds: new Set([task.id]),
    expandedChainIds: new Set(),
    replyExpanded: true,
    isLinksExpandedFn: () => true,
    renderActivityItemFn: renderAct,
    getNodeActivityStateFn: () => ({ loaded: true, items: activities, hasMore: false }),
  });
  assert.equal(countOccurrences(expandedFullReplyHtml, "ISSUE75_MID_MARKER"), 1, "展开全文与过程节点时正文中段仅出现 1 次");
  assert.equal(countOccurrences(expandedFullReplyHtml, "ISSUE75_TAIL_MARKER"), 1, "展开全文与过程节点时正文尾部仅出现 1 次");
  for (let i = 1; i <= 5; i += 1) {
    assert.equal(
      countOccurrences(expandedFullReplyHtml, `href="https://example.com/issue75/ref-${i}"`),
      1,
      `展开节点与全文后，第 ${i} 个 Markdown 链接不得重复`
    );
  }
  for (const url of [
    "https://github.com/org/repo/pull/75",
    "https://github.com/org/repo/issues/7501",
    "https://github.com/org/repo/issues/7502",
    "https://github.com/org/repo/issues/7503",
    "https://github.com/org/repo/issues/7504",
  ]) {
    assert.equal(
      countOccurrences(expandedFullReplyHtml, `href="${url}"`),
      1,
      `展开节点与交付链接后，交付链接 ${url} 必须只出现 1 次`
    );
  }
});

test("1B. #75 交互闭环：renderThreadsView 中点一次单一时间线入口展开全部 12 条，刷新后展开态与去重不变量仍成立", async () => {
  await withThreadsViewSession(async ({ container }) => {
    const { agentMap, task, activities, detail } = makeIssue75AdversarialFixture();
    api.listThreads = async () => ({ threads: [], next_cursor: null, has_more: false });
    api.getThread = async () => ({ thread: detail });
    api.getTaskActivities = async (_tid, opts = {}) => ({
      activities,
      next_after_id: activities.length,
      has_more: false,
      scope: opts.scope,
    });
    Object.assign(store, {
      state: { agents: [...agentMap.values()], devices: [], controllers: [], counts: {} },
      activeTab: "threads",
      selectedThreadId: detail.context_id,
      selectedThreadDetail: detail,
      threadExpandedNodes: {},
      threadExpandedReply: {},
      threadExpandedLinks: {},
    });
    renderThreadsView(container, async () => {});
    await waitFor(() => container.innerHTML.includes("STAGE_PROG_6"), { label: "#75 initial chain prefetch" });

    assert.ok(!container.innerHTML.includes("/root/isolation"), "默认态不展示 /root/isolation");
    const controls = getTimelineToggleControls(container.getTree());
    assert.equal(controls.length, 1, "默认态仅保留 1 个时间线入口");
    assert.ok(controls[0].textContent.includes("12"), "唯一时间线入口标明 12 条记录");

    // 点击该唯一时间线入口 -> 展示全部 12 条（含 6 条 /root/* 启停与 6 条阶段进展）且不重复正文/链接/附件
    controls[0].click();
    await waitFor(() => container.innerHTML.includes("/root/isolation") && container.innerHTML.includes("STAGE_PROG_1"), {
      label: "#75 timeline expanded via single entry",
    });
    assert.equal(countOccurrences(container.innerHTML, "/root/isolation"), 2);
    assert.equal(countOccurrences(container.innerHTML, "/root/onboarding"), 2);
    assert.equal(countOccurrences(container.innerHTML, "/root/storage"), 2);
    assert.equal(countOccurrences(container.innerHTML, "ISSUE75_TAIL_MARKER"), 0, "展开时间线不得泄露折叠中的 5619 字尾部");
    assert.equal(countOccurrences(container.innerHTML, 'href="/api/v1/files/a75b000000000002"'), 1, "展开时间线不得重复附件");
  });
});

// =============================================================================
// 2. 高优先级事件（失败/中断/审批/纠偏/发现）不受最近 3/6 普通进展条数限制
// =============================================================================
test("2. 高优先级事件（子任务失败/中断、审批、纠偏、关键发现）不被后续大量普通进展挤出默认预览", () => {
  const agentMap = new Map([
    ["mac--t3", { id: "mac--t3", name: "T3 Code", device_name: "mac", platform: "t3", online: true }],
    ["muse", { id: "muse", name: "Muse", role: "leader", online: true }],
  ]);

  const highPriMessages = [
    { id: 101, kind: "auth_request", from_node: "mac--t3", body: "HIGH_PRI_AUTH：申请执行敏感清理", created_at: Date.parse("2026-12-26T12:00:04.000Z") },
    { id: 102, kind: "steer", from_node: "owner", body: "HIGH_PRI_STEER：优先排查 WAL 锁竞争", created_at: Date.parse("2026-12-26T12:00:05.000Z") },
  ];
  const makeActs = (taskId) => [
    { id: 1, task_id: taskId, actor_id: "mac--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 0, time_source: "message", kind: "milestone" }, body: "子任务失败：权限审查子代理 (/root/broken-subagent)", created_at: "2026-12-26T12:00:01.000Z" },
    { id: 2, task_id: taskId, actor_id: "mac--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 1, time_source: "message", kind: "milestone" }, body: "子任务中断：压测探针子代理 (/root/halted-subagent)", created_at: "2026-12-26T12:00:02.000Z" },
    { id: 3, task_id: taskId, actor_id: "mac--t3", kind: "finding", source_type: "agent", body: "HIGH_PRI_FINDING：发现租户连接池泄漏", created_at: "2026-12-26T12:00:03.000Z" },
    // 随后追加 8 条更晚的普通阶段进展，超过 3/6 条预览上限
    ...Array.from({ length: 8 }, (_, idx) => ({
      id: 10 + idx,
      task_id: taskId,
      actor_id: "mac--t3",
      kind: "system",
      source_type: "runtime_transcript",
      transcript_meta: { seq: idx, time_source: "message" },
      body: `ORDINARY_STAGE_${idx + 1}：常规整理文档与格式检查`,
      created_at: new Date(Date.parse("2026-12-26T12:01:00.000Z") + idx * 10_000).toISOString(),
    })),
  ];

  const requiredMarkers = [
    "权限审查子代理",
    "压测探针子代理",
    "HIGH_PRI_FINDING",
    "HIGH_PRI_AUTH",
    "HIGH_PRI_STEER",
  ];

  // 2A. 单节点直派折叠态：高优事件全保留（不露 /root/* 路径），较早普通进展被裁剪
  const singleTask = {
    id: "tsk_hp_single",
    root_task_id: "tsk_hp_single",
    context_id: "ctx_hp_single",
    to_agent_id: "mac--t3",
    state: "completed",
    title: "高优先级事件保底（单直派）",
    created_at: Date.parse("2026-12-26T12:00:00.000Z"),
    completed_at: Date.parse("2026-12-26T12:05:00.000Z"),
    receipt: { text: "已完成分析。" },
    messages: highPriMessages,
  };
  const singleActs = makeActs(singleTask.id);
  const vmSingle = buildThreadViewModel(
    { context_id: singleTask.context_id, title: singleTask.title, tasks: [singleTask] },
    { agentMap, activitiesByTask: new Map([[singleTask.id, singleActs]]) }
  );
  const htmlSingle = renderThreadDetailView(vmSingle, {
    agentMap,
    expandedNodeIds: new Set(),
    expandedChainIds: new Set(),
  });
  for (const m of requiredMarkers) {
    assert.ok(htmlSingle.includes(m), `单直派默认预览不得因后续 8 条普通进展而丢失高优先级事件：${m}`);
  }
  assert.ok(!htmlSingle.includes("/root/broken-subagent") && !htmlSingle.includes("/root/halted-subagent"), "默认预览保留失败中断的同时仍应隐藏原始技术路径");
  assert.ok(!htmlSingle.includes("ORDINARY_STAGE_1") && htmlSingle.includes("ORDINARY_STAGE_8"), "普通进展应按最近上限裁剪，而高优事件不受该上限限制");

  // 展开完整时间线后，原始 /root/* 路径与全部 8 条普通进展均可核查
  const htmlSingleExpanded = renderThreadDetailView(vmSingle, {
    agentMap,
    expandedNodeIds: new Set([singleTask.id]),
    expandedChainIds: new Set(),
    getNodeActivityStateFn: () => ({ loaded: true, items: singleActs, hasMore: false }),
  });
  assert.ok(htmlSingleExpanded.includes("/root/broken-subagent") && htmlSingleExpanded.includes("ORDINARY_STAGE_1"), "展开完整时间线应完整呈现原始路径与被折叠普通进展");

  // 2B. 多节点协作折叠态（受更紧的 2~3 条普通进展截断限制）
  const multiTaskA = { ...singleTask, id: "tsk_hp_a", root_task_id: "tsk_hp_a", context_id: "ctx_hp_multi" };
  const multiTaskB = {
    id: "tsk_hp_b",
    root_task_id: "tsk_hp_b",
    context_id: "ctx_hp_multi",
    to_agent_id: "muse",
    state: "completed",
    title: "协同核对",
    created_at: Date.parse("2026-12-26T12:00:10.000Z"),
    completed_at: Date.parse("2026-12-26T12:04:00.000Z"),
    receipt: { text: "B 节点已完成。" },
    messages: [],
  };
  const vmMulti = buildThreadViewModel(
    { context_id: "ctx_hp_multi", title: "多节点高优先级保底", tasks: [multiTaskA, multiTaskB] },
    { agentMap, activitiesByTask: new Map([[multiTaskA.id, makeActs(multiTaskA.id)]]) }
  );
  const htmlMulti = renderThreadDetailView(vmMulti, {
    agentMap,
    expandedNodeIds: new Set(),
    expandedChainIds: new Set(),
  });
  for (const m of requiredMarkers) {
    assert.ok(htmlMulti.includes(m), `多节点折叠预览不得因最近普通进展截断而丢失高优先级事件：${m}`);
  }
  assert.ok(!htmlMulti.includes("ORDINARY_STAGE_1") && htmlMulti.includes("ORDINARY_STAGE_8"), "多节点紧凑态仅保留最近普通进展，同时保底高优先级事件");
});

// =============================================================================
// 3. 运行时顶部实时进度与运行中节点不被正常 /root/* 路径淹没
// =============================================================================
test("3. 运行时顶部实时进度条与运行中节点不被后续正常 /root/* 路径淹没，高优失败仍可见", () => {
  const agentMap = new Map([
    ["mac--t3", { id: "mac--t3", name: "T3 Code", device_name: "mac", platform: "t3", online: true }],
  ]);
  const workingTask = {
    id: "tsk_working_paths",
    root_task_id: "tsk_working_paths",
    context_id: "ctx_working_paths",
    to_agent_id: "mac--t3",
    state: "working",
    title: "运行中架构审查",
    created_at: Date.parse("2026-12-26T12:30:00.000Z"),
    claimed_at: Date.parse("2026-12-26T12:30:01.000Z"),
    progress: { stage: "running" },
    messages: [],
  };
  const acts = [
    { id: 1, task_id: workingTask.id, actor_id: "mac--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 0, time_source: "message" }, body: "MEANINGFUL_PROGRESS：正在交叉验证租户隔离方案", created_at: "2026-12-26T12:30:10.000Z" },
    { id: 2, task_id: workingTask.id, actor_id: "mac--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 1, time_source: "message", kind: "milestone" }, body: "子任务启动：/root/alpha", created_at: "2026-12-26T12:30:20.000Z" },
    { id: 3, task_id: workingTask.id, actor_id: "mac--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 2, time_source: "message", kind: "milestone" }, body: "子任务启动：/root/beta", created_at: "2026-12-26T12:30:25.000Z" },
    { id: 4, task_id: workingTask.id, actor_id: "mac--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 3, time_source: "message", kind: "milestone" }, body: "子任务完成：/root/alpha", created_at: "2026-12-26T12:30:40.000Z" },
    { id: 5, task_id: workingTask.id, actor_id: "mac--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 4, time_source: "message", kind: "milestone" }, body: "子任务完成：/root/beta", created_at: "2026-12-26T12:30:50.000Z" },
    { id: 6, task_id: workingTask.id, actor_id: "mac--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 5, time_source: "message", kind: "milestone" }, body: "子任务启动：/root/gamma", created_at: "2026-12-26T12:31:00.000Z" },
    { id: 7, task_id: workingTask.id, actor_id: "mac--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 6, time_source: "message", kind: "milestone" }, body: "子任务完成：/root/gamma", created_at: "2026-12-26T12:31:10.000Z" },
  ];

  const vm = buildThreadViewModel(
    { context_id: workingTask.context_id, title: workingTask.title, tasks: [workingTask] },
    { agentMap, activitiesByTask: new Map([[workingTask.id, acts]]), now: Date.parse("2026-12-26T12:31:30.000Z") }
  );
  const html = renderThreadDetailView(vm, {
    agentMap,
    expandedNodeIds: new Set(),
    expandedChainIds: new Set(),
  });
  const tree = parseMiniHtml(html);
  const liveBarText = tree.querySelector("[data-live-progress]")?.textContent || "";
  const processText = tree.querySelector("[data-process-section]")?.textContent || "";

  assert.ok(!html.includes("NaN"), "ISO 时间戳不得渲染出 NaN");
  assert.ok(liveBarText.includes("MEANINGFUL_PROGRESS"), `顶部实时进度应突出真实阶段进展，而非被 /root/* 淹没；实际：${liveBarText}`);
  assert.ok(!/\/root\/(?:alpha|beta|gamma)/.test(liveBarText), `顶部实时进度不应展示原始 /root/* 路径：${liveBarText}`);
  assert.ok(processText.includes("MEANINGFUL_PROGRESS"), `运行中节点不得被 6 条 /root/* 挤掉真实阶段进展；实际：${processText}`);
  assert.ok(!/\/root\/(?:alpha|beta|gamma)/.test(processText), `运行中折叠节点不应被正常 /root/* 路径淹没：${processText}`);

  // 3B. 运行中出现早期的子任务失败，随后跟 6 条正常 /root/* 里程碑：失败告警必须在顶部与节点浮现，同时隐藏技术路径
  const actsWithFail = [
    { id: 1, task_id: workingTask.id, actor_id: "mac--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 0, time_source: "message", kind: "milestone" }, body: "子任务失败：安全扫描子代理 (/root/crashed-worker)", created_at: "2026-12-26T12:30:05.000Z" },
    ...acts.slice(1),
  ];
  const vmFail = buildThreadViewModel(
    { context_id: workingTask.context_id, title: workingTask.title, tasks: [workingTask] },
    { agentMap, activitiesByTask: new Map([[workingTask.id, actsWithFail]]), now: Date.parse("2026-12-26T12:31:30.000Z") }
  );
  const htmlFail = renderThreadDetailView(vmFail, {
    agentMap,
    expandedNodeIds: new Set(),
    expandedChainIds: new Set(),
  });
  const failTree = parseMiniHtml(htmlFail);
  const failLiveText = failTree.querySelector("[data-live-progress]")?.textContent || "";
  const failProcText = failTree.querySelector("[data-process-section]")?.textContent || "";
  assert.ok(failLiveText.includes("安全扫描子代理") && /失败|failed/i.test(failLiveText), `运行中顶部进度条应优先展示子任务失败，实际：${failLiveText}`);
  assert.ok(failProcText.includes("安全扫描子代理") && /失败|failed/i.test(failProcText), `运行中节点不得被后续正常 /root/* 里程碑淹没失败告警，实际：${failProcText}`);
  assert.ok(!/\/root\/(?:crashed-worker|alpha|beta|gamma)/.test(htmlFail), "运行中默认视图不应泄露 /root/* 技术路径");

  // 3C. 纯路径子任务失败（无人类可读名）也必须保留失败信号，不被后续正常启停淹没
  const actsPurePathFail = [
    { id: 1, task_id: workingTask.id, actor_id: "mac--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 0, time_source: "message", kind: "milestone" }, body: "子任务失败：/root/crashed-worker", created_at: "2026-12-26T12:30:05.000Z" },
    ...acts.slice(1),
  ];
  const vmPurePathFail = buildThreadViewModel(
    { context_id: workingTask.context_id, title: workingTask.title, tasks: [workingTask] },
    { agentMap, activitiesByTask: new Map([[workingTask.id, actsPurePathFail]]), now: Date.parse("2026-12-26T12:31:30.000Z") }
  );
  const htmlPurePathFail = renderThreadDetailView(vmPurePathFail, {
    agentMap,
    expandedNodeIds: new Set(),
    expandedChainIds: new Set(),
  });
  assert.ok(/子任务.*失败|subagent failed/i.test(htmlPurePathFail), "纯路径子任务失败仍须在默认态保留明确失败告警");
  assert.ok(!htmlPurePathFail.includes("/root/crashed-worker"), "纯路径子任务失败在默认态隐藏原始 /root/* 路径");
});

// =============================================================================
// 4. 同名重复、缺失名称、缺失配对/阶段进展不伪造进度
// =============================================================================
test("4. 同名子任务重复运行与缺失名称/配对/进展时绝不伪造完成度或数量", () => {
  const agentMap = new Map([
    ["mac--t3", { id: "mac--t3", name: "T3 Code", device_name: "mac", platform: "t3", online: true }],
  ]);

  // 4A. 同名子任务：第 1 次完成，第 2 次再次启动且尚未完成（运行中）
  const dupTask = {
    id: "tsk_dup_sub",
    root_task_id: "tsk_dup_sub",
    context_id: "ctx_dup_sub",
    to_agent_id: "mac--t3",
    state: "working",
    title: "同名子任务重跑",
    created_at: Date.parse("2026-12-26T12:00:00.000Z"),
    claimed_at: Date.parse("2026-12-26T12:00:01.000Z"),
    messages: [],
  };
  const dupActs = [
    { id: 1, task_id: dupTask.id, actor_id: "mac--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 0, time_source: "message", kind: "milestone" }, body: "子任务启动：/root/worker", created_at: "2026-12-26T12:00:02.000Z" },
    { id: 2, task_id: dupTask.id, actor_id: "mac--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 1, time_source: "message", kind: "milestone" }, body: "子任务完成：/root/worker", created_at: "2026-12-26T12:00:10.000Z" },
    { id: 3, task_id: dupTask.id, actor_id: "mac--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 2, time_source: "message", kind: "milestone" }, body: "子任务启动：/root/worker", created_at: "2026-12-26T12:00:20.000Z" },
  ];
  const vmDup = buildThreadViewModel(
    { context_id: dupTask.context_id, title: dupTask.title, tasks: [dupTask] },
    { agentMap, activitiesByTask: new Map([[dupTask.id, dupActs]]), now: Date.parse("2026-12-26T12:00:30.000Z") }
  );
  const dupNode = vmDup.processModel.chains[0].stages[0].workerNodes[0];
  const dupHtml = renderThreadDetailView(vmDup, { agentMap, expandedNodeIds: new Set(), expandedChainIds: new Set() });
  assert.ok(
    !(dupNode.processSummary.subagentCount > 0 && dupNode.processSummary.completedSubagentCount >= dupNode.processSummary.subagentCount),
    `同名子任务第 2 次启动未完成时，不得把 completedSubagentCount(${dupNode.processSummary.completedSubagentCount}) 算成等于 subagentCount(${dupNode.processSummary.subagentCount}) 伪造全部完成`
  );
  assert.ok(!/1\/1|全部完成|all completed/i.test(dupHtml), "同名子任务仍有未完成实例时不得展示 1/1 或全部完成");

  // 4B. 缺失名称的 3 条子任务启动（0 条完成）——不得通过 Math.ceil(3/2)=2 伪造“2 个子任务”
  const unnamedTask = {
    id: "tsk_unnamed_sub",
    root_task_id: "tsk_unnamed_sub",
    context_id: "ctx_unnamed_sub",
    to_agent_id: "mac--t3",
    state: "working",
    title: "无名子任务启动",
    created_at: Date.parse("2026-12-26T12:00:00.000Z"),
    claimed_at: Date.parse("2026-12-26T12:00:01.000Z"),
    messages: [],
  };
  const unnamedActs = [
    { id: 1, task_id: unnamedTask.id, actor_id: "mac--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 0, time_source: "message", kind: "milestone" }, body: "子任务启动：", created_at: "2026-12-26T12:00:02.000Z" },
    { id: 2, task_id: unnamedTask.id, actor_id: "mac--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 1, time_source: "message", kind: "milestone" }, body: "子任务启动：", created_at: "2026-12-26T12:00:04.000Z" },
    { id: 3, task_id: unnamedTask.id, actor_id: "mac--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 2, time_source: "message", kind: "milestone" }, body: "子任务启动：", created_at: "2026-12-26T12:00:06.000Z" },
  ];
  const vmUnnamed = buildThreadViewModel(
    { context_id: unnamedTask.context_id, title: unnamedTask.title, tasks: [unnamedTask] },
    { agentMap, activitiesByTask: new Map([[unnamedTask.id, unnamedActs]]), now: Date.parse("2026-12-26T12:00:20.000Z") }
  );
  const unnamedNode = vmUnnamed.processModel.chains[0].stages[0].workerNodes[0];
  assert.notEqual(unnamedNode.processSummary.subagentCount, 2, "3 条缺失名称的启动记录绝不得按 ceil(3/2) 伪造为 2 个子任务");
  assert.equal(unnamedNode.processSummary.completedSubagentCount, 0, "0 条完成记录时 completedSubagentCount 必须为 0");

  // 4C. 无任何活动且仅裸占位 stage="running"：绝不伪造阶段进展或百分比
  const bareTask = {
    id: "tsk_bare_stage",
    root_task_id: "tsk_bare_stage",
    context_id: "ctx_bare_stage",
    to_agent_id: "mac--t3",
    state: "working",
    title: "无进展运行态",
    created_at: Date.parse("2026-12-26T12:00:00.000Z"),
    claimed_at: Date.parse("2026-12-26T12:00:01.000Z"),
    progress: { stage: "running" },
    messages: [],
  };
  const vmBare = buildThreadViewModel(
    { context_id: bareTask.context_id, title: bareTask.title, tasks: [bareTask] },
    { agentMap, activitiesByTask: new Map(), now: Date.parse("2026-12-26T12:00:20.000Z") }
  );
  assert.equal(vmBare.processModel.chains[0].stages[0].workerNodes[0].progressText, "", "裸占位 stage=running 不得当成阶段进展");
  assert.ok(!/\d+%/.test(vmBare.liveProgress.headline + vmBare.liveProgress.detailLine), "无进展时不得伪造百分比");
  assert.ok(!/\b1\/\d+\b/.test(vmBare.liveProgress.headline + vmBare.liveProgress.detailLine), "无结构证据时不得伪造步骤分母");

  // 4D. 仅有孤立完成（缺启动）或含失败子任务（缺启动）时绝不伪造 1/1 全部完成
  const orphanActs = [
    { id: 1, task_id: "tsk_orphan", actor_id: "mac--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 0, time_source: "message", kind: "milestone" }, body: "子任务启动：/root/a", created_at: "2026-12-26T12:00:01.000Z" },
    { id: 2, task_id: "tsk_orphan", actor_id: "mac--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 1, time_source: "message", kind: "milestone" }, body: "子任务完成：/root/a", created_at: "2026-12-26T12:00:05.000Z" },
    { id: 3, task_id: "tsk_orphan", actor_id: "mac--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 2, time_source: "message", kind: "milestone" }, body: "子任务失败：/root/b", created_at: "2026-12-26T12:00:08.000Z" },
  ];
  const vmOrphanFail = buildThreadViewModel(
    {
      context_id: "ctx_orphan",
      title: "部分完成含无启动失败子任务",
      tasks: [{ id: "tsk_orphan", root_task_id: "tsk_orphan", context_id: "ctx_orphan", to_agent_id: "mac--t3", state: "completed", created_at: 1000, completed_at: 5000, receipt: { text: "完成总结" }, messages: [] }],
    },
    { agentMap, activitiesByTask: new Map([["tsk_orphan", orphanActs]]) }
  );
  const orphanHtml = renderThreadDetailView(vmOrphanFail, { agentMap, expandedNodeIds: new Set(), expandedChainIds: new Set() });
  assert.ok(!/1\/1|全部完成|all completed/i.test(orphanHtml), "存在失败子任务时绝不得展示 1/1 或全部完成");
  assert.ok(/失败|failed/i.test(orphanHtml), "失败子任务告警必须在默认态可见");
});

// =============================================================================
// 5. 多轮同助手 & 多人多卡长文独立折叠
// =============================================================================
test("5A. 多人多卡长文默认各自折叠，并通过 renderThreadsView 交互独立展开/收起互不串扰", async () => {
  await withThreadsViewSession(async ({ container }) => {
    const agentA = { id: "ag_alpha", name: "Alpha Reviewer", role: "worker", online: true };
    const agentB = { id: "ag_beta", name: "Beta Reviewer", role: "worker", online: true };
    const reportA = makeLongMarkdownReport({ headMarker: "CARD_A_HEAD", midMarker: "CARD_A_MID", tailMarker: "CARD_A_TAIL", lineCount: 40, targetChars: null, linkPrefix: "https://example.com/a/" });
    const reportB = makeLongMarkdownReport({ headMarker: "CARD_B_HEAD", midMarker: "CARD_B_MID", tailMarker: "CARD_B_TAIL", lineCount: 40, targetChars: null, linkPrefix: "https://example.com/b/" });
    const detail = {
      context_id: "ctx_fanout_fold",
      title: "并行双评审长报告",
      from_node: "owner",
      tasks: [
        { id: "tsk_fan_a", root_task_id: "tsk_fan_a", context_id: "ctx_fanout_fold", to_agent_id: "ag_alpha", state: "completed", title: "Alpha 评审", created_at: 1000, completed_at: 2000, receipt: { text: reportA }, messages: [] },
        { id: "tsk_fan_b", root_task_id: "tsk_fan_b", context_id: "ctx_fanout_fold", to_agent_id: "ag_beta", state: "completed", title: "Beta 评审", created_at: 1001, completed_at: 2100, receipt: { text: reportB }, messages: [] },
      ],
    };

    api.listThreads = async () => ({ threads: [], next_cursor: null, has_more: false });
    api.getThread = async () => ({ thread: detail });
    api.getTaskActivities = async () => ({ activities: [], next_after_id: 0 });

    Object.assign(store, {
      state: { agents: [agentA, agentB], devices: [], controllers: [], counts: {} },
      activeTab: "threads",
      selectedThreadId: detail.context_id,
      selectedThreadDetail: detail,
    });
    renderThreadsView(container, async () => {});

    const resultEl = container.querySelector("[data-result-section]");
    assert.ok(resultEl, "多人扇出应渲染结果区");
    assert.ok(resultEl.textContent.includes("CARD_A_HEAD") && resultEl.textContent.includes("CARD_B_HEAD"), "两张卡片均应展示开头内容");
    assert.ok(!resultEl.textContent.includes("CARD_A_TAIL"), "多卡长文默认应折叠 Card A 尾部");
    assert.ok(!resultEl.textContent.includes("CARD_B_TAIL"), "多卡长文默认应折叠 Card B 尾部");

    // 定位每张卡片各自的长文展开按钮（不锁特定属性名或文案）
    const cardArticles = resultEl.querySelectorAll("article");
    const cardA = cardArticles.find((a) => a.textContent.includes("CARD_A_HEAD"));
    const cardB = cardArticles.find((a) => a.textContent.includes("CARD_B_HEAD"));
    assert.ok(cardA && cardB, "结果区应分别渲染 Alpha 与 Beta 两张独立意见卡");
    const btnA = cardA.querySelector("button");
    const btnB = cardB.querySelector("button");
    assert.ok(btnA && btnB, "每张长文意见卡都应具备独立的展开/收起按钮");

    // 点击仅展开 Card A：Card A 展开而 Card B 保持折叠
    btnA.click();
    const afterA = container.querySelector("[data-result-section]");
    assert.ok(afterA.textContent.includes("CARD_A_TAIL"), "点击 Card A 展开后应显示 CARD_A_TAIL");
    assert.ok(!afterA.textContent.includes("CARD_B_TAIL"), "展开 Card A 时 Card B 必须保持折叠状态");

    // 再点击展开 Card B：两者同时展开，随后收起 Card A 仅影响 Card A
    const cardB2 = afterA.querySelectorAll("article").find((a) => a.textContent.includes("CARD_B_HEAD"));
    cardB2.querySelector("button").click();
    const afterB = container.querySelector("[data-result-section]");
    assert.ok(afterB.textContent.includes("CARD_A_TAIL") && afterB.textContent.includes("CARD_B_TAIL"), "展开 Card B 后两张卡均可同时展开");

    const cardA3 = afterB.querySelectorAll("article").find((a) => a.textContent.includes("CARD_A_HEAD"));
    cardA3.querySelector("button").click();
    const afterCollapseA = container.querySelector("[data-result-section]");
    assert.ok(!afterCollapseA.textContent.includes("CARD_A_TAIL"), "收起 Card A 后应隐藏 CARD_A_TAIL");
    assert.ok(afterCollapseA.textContent.includes("CARD_B_TAIL"), "收起 Card A 不得影响已展开的 Card B");
  });
});

test("5B. 多轮同助手（同 thread 内三轮直派同一助手）：保留全部轮次不误吞首轮，且各轮长文完全独立折叠", async () => {
  await withThreadsViewSession(async ({ container }) => {
    const agent = { id: "mac--t3", name: "T3 Code", device_name: "mac", platform: "t3", online: true };
    const reportTurn1 = makeLongMarkdownReport({ headMarker: "TURN1_HEAD", midMarker: "TURN1_MID", tailMarker: "TURN1_TAIL", lineCount: 40, targetChars: null, linkPrefix: "https://example.com/t1/" });
    const reportTurn2 = makeLongMarkdownReport({ headMarker: "TURN2_HEAD", midMarker: "TURN2_MID", tailMarker: "TURN2_TAIL", lineCount: 40, targetChars: null, linkPrefix: "https://example.com/t2/" });
    const reportTurn3 = makeLongMarkdownReport({ headMarker: "TURN3_HEAD", midMarker: "TURN3_MID", tailMarker: "TURN3_TAIL", lineCount: 40, targetChars: null, linkPrefix: "https://example.com/t3/" });
    // 同一 context_id 下对同一助手先后发起三轮（无 parent_task_id，真实同上下文续问场景）
    const detail = {
      context_id: "ctx_multiturn_same",
      title: "同助手三轮深度讨论",
      from_node: "owner",
      tasks: [
        { id: "tsk_turn_1", root_task_id: "tsk_turn_1", context_id: "ctx_multiturn_same", to_agent_id: "mac--t3", state: "completed", title: "第一轮方案", input_text: "请先给方案初稿", created_at: 1000, completed_at: 2000, receipt: { text: reportTurn1 }, messages: [] },
        { id: "tsk_turn_2", root_task_id: "tsk_turn_2", context_id: "ctx_multiturn_same", to_agent_id: "mac--t3", state: "completed", title: "第二轮修订", input_text: "补充隔离细节", created_at: 5000, completed_at: 6000, receipt: { text: reportTurn2 }, messages: [] },
        { id: "tsk_turn_3", root_task_id: "tsk_turn_3", context_id: "ctx_multiturn_same", to_agent_id: "mac--t3", state: "completed", title: "第三轮定稿", input_text: "给出最终结论", created_at: 9000, completed_at: 10000, receipt: { text: reportTurn3 }, messages: [] },
      ],
    };

    const agentMap = new Map([[agent.id, agent]]);
    const vm = buildThreadViewModel(detail, { agentMap });
    assert.notEqual(vm.header.threadMode, "fanout", "同一助手的多轮续接不应被误判为多人并行扇出(fanout)");

    api.listThreads = async () => ({ threads: [], next_cursor: null, has_more: false });
    api.getThread = async () => ({ thread: detail });
    api.getTaskActivities = async () => ({ activities: [], next_after_id: 0 });
    Object.assign(store, {
      state: { agents: [agent], devices: [], controllers: [], counts: {} },
      activeTab: "threads",
      selectedThreadId: detail.context_id,
      selectedThreadDetail: detail,
      threadExpandedNodes: { [detail.context_id]: ["tsk_turn_1", "tsk_turn_2"] },
    });
    renderThreadsView(container, async () => {});

    // 三轮节点全部保留，且三轮长文默认全部折叠
    const processEl = container.querySelector("[data-process-section]");
    assert.ok(processEl?.querySelector('[data-task-id="tsk_turn_1"]'), "第一轮任务必须保留");
    assert.ok(processEl?.querySelector('[data-task-id="tsk_turn_2"]'), "第二轮任务必须保留");
    assert.ok(processEl?.querySelector('[data-task-id="tsk_turn_3"]'), "第三轮任务必须保留");
    assert.ok(container.innerHTML.includes("TURN1_HEAD") && !container.innerHTML.includes("TURN1_TAIL"), "展开第一轮节点后其长文答复默认折叠");
    assert.ok(container.innerHTML.includes("TURN2_HEAD") && !container.innerHTML.includes("TURN2_TAIL"), "展开第二轮节点后其长文答复默认折叠");
    assert.ok(container.innerHTML.includes("TURN3_HEAD") && !container.innerHTML.includes("TURN3_TAIL"), "结果区第三轮长文答复默认折叠");

    // 仅展开第一轮节点内长文：第二轮与第三轮保持折叠
    const turn1Detail = container.querySelector('[data-node-detail="tsk_turn_1"]');
    const turn1Toggle = turn1Detail?.querySelectorAll("button").find((b) => b.getAttribute("data-toggle-full-reply") !== null);
    assert.ok(turn1Toggle, "第一轮长文节点应提供独立展开按钮");
    turn1Toggle.click();
    assert.ok(container.innerHTML.includes("TURN1_TAIL"), "点击第一轮展开后应显示 TURN1_TAIL");
    assert.ok(!container.innerHTML.includes("TURN2_TAIL"), "展开第一轮不得影响第二轮折叠状态");
    assert.ok(!container.innerHTML.includes("TURN3_TAIL"), "展开第一轮不得影响第三轮主答复折叠状态");

    // 再展开结果区第三轮：第二轮仍保持折叠，第一轮保持展开
    const resultEl = container.querySelector("[data-result-section]");
    const expandLatestBtn = resultEl.querySelector("button");
    assert.ok(expandLatestBtn, "最新轮次长答复应提供展开按钮");
    expandLatestBtn.click();
    assert.ok(container.innerHTML.includes("TURN3_TAIL"), "展开最新轮次后应显示 TURN3_TAIL");
    assert.ok(container.innerHTML.includes("TURN1_TAIL"), "展开第三轮不得重置已展开的第一轮");
    assert.ok(!container.innerHTML.includes("TURN2_TAIL"), "展开第三轮不得连带展开第二轮");
  });
});

// =============================================================================
// 6. 独立 workflow.final_summary 不可吞末步
// =============================================================================
test("6. 独立 workflow.final_summary 不可吞掉末步回执正文、交付物与结构化数据（两步与单步均成立）", () => {
  const agentMap = new Map([
    ["ag_1", { id: "ag_1", name: "Researcher", role: "worker", online: true }],
    ["ag_2", { id: "ag_2", name: "Reviewer", role: "worker", online: true }],
  ]);

  // 6A. 两步串行工作流 + 独立 final_summary
  const t1 = {
    id: "tsk_wf_s1",
    root_task_id: "tsk_wf_s1",
    context_id: "ctx_wf_summary",
    run_id: "wfr_1",
    to_agent_id: "ag_1",
    state: "completed",
    title: "步骤一收集",
    created_at: 1000,
    completed_at: 2000,
    receipt: { text: "STEP1_UNIQUE_BODY" },
    messages: [],
  };
  const t2 = {
    id: "tsk_wf_s2",
    root_task_id: "tsk_wf_s2",
    context_id: "ctx_wf_summary",
    run_id: "wfr_1",
    to_agent_id: "ag_2",
    state: "completed",
    title: "步骤二复核",
    created_at: 2100,
    completed_at: 3500,
    deliverables: [{ kind: "link", title: "Step2 PR", url: "https://example.com/wf-step2-pr" }],
    receipt: {
      text: "FINAL_STEP_UNIQUE_DETAIL_9981",
      attachments: [{ id: "f200000000000002", name: "step2-audit.csv", mime: "text/csv", attachment_role: "worker_artifact" }],
      data: { worker_key: "claude", checks_passed: 42 },
    },
    messages: [],
  };
  const wfDetail = {
    context_id: "ctx_wf_summary",
    title: "发布前双步复核",
    workflow_run: {
      id: "wfr_1",
      title: "发布前双步复核",
      status: "completed",
      is_dag: false,
      mode: "serial",
      final_summary: "INDEPENDENT_WORKFLOW_SUMMARY_7742",
      steps: [{ name: "收集" }, { name: "复核" }],
      step_states: [
        { status: "completed", task_ids: ["tsk_wf_s1"] },
        { status: "completed", task_ids: ["tsk_wf_s2"] },
      ],
    },
    tasks: [t1, t2],
  };

  const vmWf = buildThreadViewModel(wfDetail, { agentMap });
  assert.equal(vmWf.resultSection.mode, "orchestrated_final");
  assert.equal(vmWf.resultSection.fullText, "INDEPENDENT_WORKFLOW_SUMMARY_7742");

  const wfExpandedHtml = renderThreadDetailView(vmWf, {
    agentMap,
    expandedNodeIds: new Set(["tsk_wf_s2"]),
    expandedChainIds: new Set(),
  });
  assert.ok(wfExpandedHtml.includes("INDEPENDENT_WORKFLOW_SUMMARY_7742"), "顶部结果区应展示独立 workflow.final_summary");
  assert.ok(wfExpandedHtml.includes("FINAL_STEP_UNIQUE_DETAIL_9981"), "展开末步节点时绝不得被独立 workflow.final_summary 吞掉末步正文");
  assert.ok(wfExpandedHtml.includes("https://example.com/wf-step2-pr"), "末步交付物链接应保持可见");
  assert.ok(wfExpandedHtml.includes("/api/v1/files/f200000000000002"), "末步附件应保持可见");
  const wfTree = parseMiniHtml(wfExpandedHtml);
  const wfDepth1Html = wfTree.querySelector("[data-result-section]")?.outerHtml || "";
  assert.ok(!wfDepth1Html.includes("checks_passed") && !wfDepth1Html.includes("tr-structured") && !/\b42\b/.test(wfDepth1Html), "Depth 1 不得展示末步结构化字段");
  const wfSubfolds = wfTree.querySelector('[data-node-detail="tsk_wf_s2"] .tr-detail-subfolds');
  const wfStructFold = wfSubfolds?.querySelector("details.tr-subfold.tr-structured-fold");
  assert.ok(wfStructFold, "Depth 2 .tr-detail-subfolds 必须包含默认折叠的原始数据块");
  assert.equal(Object.prototype.hasOwnProperty.call(wfStructFold.attrs, "open"), false, "Depth 2 原始数据块默认必须折叠");
  assert.ok(wfStructFold.textContent.includes("原始数据") && wfStructFold.textContent.includes("42"), "末步结构化字段应在 Depth 2 原始数据折叠块中保持可见");

  // 6B. 单步工作流 + 独立 final_summary（最容易误触发“单节点去重”而吞末步的高危形态）
  const singleStepWfDetail = {
    context_id: "ctx_wf_single",
    title: "单步工作流",
    workflow_run: {
      id: "wfr_single",
      title: "单步工作流",
      status: "completed",
      is_dag: false,
      mode: "serial",
      final_summary: "SINGLE_WF_INDEPENDENT_SUMMARY",
      steps: [{ name: "唯一执行步" }],
      step_states: [{ status: "completed", task_ids: ["tsk_wf_only"] }],
    },
    tasks: [
      {
        id: "tsk_wf_only",
        root_task_id: "tsk_wf_only",
        context_id: "ctx_wf_single",
        run_id: "wfr_single",
        to_agent_id: "ag_2",
        state: "completed",
        title: "唯一执行步",
        created_at: 1000,
        completed_at: 2000,
        receipt: { text: "SINGLE_WF_STEP_REAL_OUTPUT" },
        messages: [],
      },
    ],
  };
  const vmWfSingle = buildThreadViewModel(singleStepWfDetail, { agentMap });
  const wfSingleExpandedHtml = renderThreadDetailView(vmWfSingle, {
    agentMap,
    expandedNodeIds: new Set(["tsk_wf_only"]),
    expandedChainIds: new Set(),
  });
  assert.ok(wfSingleExpandedHtml.includes("SINGLE_WF_INDEPENDENT_SUMMARY"), "结果区应展示独立 final_summary");
  assert.ok(wfSingleExpandedHtml.includes("SINGLE_WF_STEP_REAL_OUTPUT"), "单步工作流存在独立 final_summary 时，展开该步绝不得吞掉其真实回执正文");
});

// =============================================================================
// 7. 部分结果、空回执、结构化回执、业务附件可见与内部交接隔离
// =============================================================================
test("7. 部分结果、空回执、纯结构化回执与业务附件均清晰可见，内部交接文件不混入成果区", () => {
  const agentMap = new Map([
    ["ag_ok", { id: "ag_ok", name: "Worker OK", role: "worker", online: true }],
    ["ag_fail", { id: "ag_fail", name: "Worker Fail", role: "worker", online: true }],
  ]);

  // 7A. 未完成但含部分结果 + 交付物 + 附件（使用 coordinator 失败链，明确进入 incomplete 分支）
  const partialDetail = {
    context_id: "ctx_partial",
    title: "部分完成协作",
    coordinator: {
      root_task_id: "tsk_coord_root",
      final_task_id: "tsk_coord_root",
      agent_id: "ag_fail",
      status: "failed",
      error_message: "coordinator_deadline_exceeded",
    },
    tasks: [
      {
        id: "tsk_coord_root",
        root_task_id: "tsk_coord_root",
        context_id: "ctx_partial",
        to_agent_id: "ag_fail",
        state: "failed",
        error_message: "coordinator_deadline_exceeded",
        params: { coordinator: { enabled: true, root_task_id: "tsk_coord_root" } },
        created_at: 1000,
        completed_at: 4000,
        messages: [],
      },
      {
        id: "tsk_sub_ok",
        root_task_id: "tsk_coord_root",
        parent_task_id: "tsk_coord_root",
        context_id: "ctx_partial",
        to_agent_id: "ag_ok",
        state: "completed",
        source: "coordinator_subtask",
        params: { _coord_subtask: { root_task_id: "tsk_coord_root" } },
        created_at: 1100,
        completed_at: 2500,
        deliverables: [{ kind: "link", title: "Partial Doc", url: "https://example.com/partial-doc" }],
        receipt: {
          summary: "PARTIAL_RESULT_SAVED_SUMMARY",
          text: "PARTIAL_RESULT_SAVED_SUMMARY",
          attachments: [{ id: "c700000000000001", name: "partial-bundle.zip", attachment_role: "worker_artifact" }],
        },
        messages: [],
      },
    ],
  };
  const vmPartial = buildThreadViewModel(partialDetail, { agentMap });
  assert.equal(vmPartial.resultSection.mode, "incomplete");
  const htmlPartial = renderThreadDetailView(vmPartial, { agentMap, expandedNodeIds: new Set(), expandedChainIds: new Set() });
  assert.ok(htmlPartial.includes("PARTIAL_RESULT_SAVED_SUMMARY"), "未完成协作必须呈现已保留的局部产出");
  assert.ok(htmlPartial.includes("https://example.com/partial-doc"), "未完成协作必须呈现局部交付物链接");
  assert.ok(htmlPartial.includes("/api/v1/files/c700000000000001"), "未完成协作必须呈现局部附件");

  // 7B. 空回执（仅运行元数据 worker_key/actual_model，无任何业务产出）
  const emptyDetail = {
    context_id: "ctx_empty_rcpt",
    title: "空回执任务",
    tasks: [
      {
        id: "tsk_empty_1",
        root_task_id: "tsk_empty_1",
        context_id: "ctx_empty_rcpt",
        to_agent_id: "ag_ok",
        state: "completed",
        created_at: 1000,
        completed_at: 2000,
        receipt: { data: { worker_key: "t3", actual_model: "claude-4", session_id: "s1" } },
        messages: [],
      },
    ],
  };
  const vmEmpty = buildThreadViewModel(emptyDetail, { agentMap });
  assert.equal(vmEmpty.resultSection.mode, "empty_receipt", "仅有运行元数据时必须判为空回执");
  assert.ok(vmEmpty.actionItems.some((a) => a.kind === "empty_receipt"), "空回执应进入待处理提示");
  const htmlEmpty = renderThreadDetailView(vmEmpty, { agentMap, expandedNodeIds: new Set(["tsk_empty_1"]), expandedChainIds: new Set() });
  assert.ok(/空回执|empty receipt/i.test(htmlEmpty), "空回执界面必须给出明确警示");

  // 7C. 纯结构化回执（无正文，含业务 data，同时夹带运行元数据）
  const structuredDetail = {
    context_id: "ctx_struct_rcpt",
    title: "纯结构化回执",
    tasks: [
      {
        id: "tsk_struct_1",
        root_task_id: "tsk_struct_1",
        context_id: "ctx_struct_rcpt",
        to_agent_id: "ag_ok",
        state: "completed",
        created_at: 1000,
        completed_at: 2000,
        receipt: {
          text: "",
          data: { worker_key: "t3", actual_model: "claude-4", verdict: "SHIP_IT_NOW", latency_p95_ms: 37 },
        },
        messages: [],
      },
    ],
  };
  const vmStruct = buildThreadViewModel(structuredDetail, { agentMap });
  assert.notEqual(vmStruct.resultSection.mode, "empty_receipt", "有业务结构化数据时不得误判为空回执");
  const htmlStruct = renderThreadDetailView(vmStruct, { agentMap, expandedNodeIds: new Set(), expandedChainIds: new Set() });
  const structResHtml = parseMiniHtml(htmlStruct).querySelector("[data-result-section]")?.outerHtml || "";
  assert.ok(structResHtml.includes("SHIP_IT_NOW") && structResHtml.includes("37"), "结构化业务字段必须在结果区直接可见");
  assert.ok(!structResHtml.includes("worker_key"), "运行元数据 worker_key 不应污染业务结构化展示");

  // 7D. 仅附件与 hub://files/ 交付物（无正文）+ internal_handoff 隔离
  const attOnlyDetail = {
    context_id: "ctx_att_only",
    title: "附件交付与内部交接隔离",
    tasks: [
      {
        id: "tsk_att_1",
        root_task_id: "tsk_att_1",
        context_id: "ctx_att_only",
        to_agent_id: "ag_ok",
        state: "completed",
        created_at: 1000,
        completed_at: 2000,
        attachments: [{ id: "d700000000000001", name: "spec-in.md", attachment_role: "user_input" }],
        deliverables: [{ kind: "link", title: "Hub File Spec", url: "hub://files/d700000000000099" }],
        receipt: {
          text: "",
          attachments: [
            { id: "d700000000000002", name: "result-metrics.csv", attachment_role: "worker_artifact" },
            { id: "d700000000000003", name: "internal-handoff-secret.md", attachment_role: "internal_handoff" },
          ],
        },
        messages: [],
      },
    ],
  };
  const vmAtt = buildThreadViewModel(attOnlyDetail, { agentMap });
  assert.notEqual(vmAtt.resultSection.mode, "empty_receipt", "有附件与交付物时不得判为空回执");
  const htmlAttCollapsed = renderThreadDetailView(vmAtt, { agentMap, expandedNodeIds: new Set(), expandedChainIds: new Set() });
  const resultAttHtml = parseMiniHtml(htmlAttCollapsed).querySelector("[data-result-section]")?.outerHtml || "";
  assert.ok(resultAttHtml.includes("/api/v1/files/d700000000000099"), "hub://files/<id> 交付物应解析为可下载链接");
  assert.ok(resultAttHtml.includes("/api/v1/files/d700000000000002"), "worker_artifact 业务附件应在成果区可见");
  assert.ok(!resultAttHtml.includes("internal-handoff-secret.md"), "internal_handoff 附件不得混入顶部成果区");
  const htmlAttExpanded = renderThreadDetailView(vmAtt, { agentMap, expandedNodeIds: new Set(["tsk_att_1"]), expandedChainIds: new Set() });
  assert.ok(htmlAttExpanded.includes("internal-handoff-secret.md"), "internal_handoff 附件应在展开节点/内部交接区可查");
});

// =============================================================================
// 8. 刷新与分页状态（游标续读、origin 保真、节点活动分页断页重试、切线程防串页）
// =============================================================================
test("8. 刷新与分页状态：保留真实 origin、加载更早任务去重、节点活动断页续读与切线程防旧响应覆盖", async () => {
  await withThreadsViewSession(async ({ container }) => {
    const agent = { id: "mac--t3", name: "T3 Code", device_name: "mac", platform: "t3", online: true };
    const originObj = { task_id: "tsk_p0", from_node: "owner", input_text: "TRUE_ORIGIN_PROMPT_0", created_at: 1000, attachments: [] };
    const pageHead = {
      context_id: "ctx_paged",
      title: "长分页协作",
      origin: originObj,
      pagination: { has_more: true, returned_tasks: 2, total_tasks: 4, next_before_created_at: 3000, next_before_rowid: 3 },
      tasks: [
        { id: "tsk_p2", root_task_id: "tsk_p0", context_id: "ctx_paged", to_agent_id: "mac--t3", state: "completed", title: "第3步", input_text: "SLICE_INPUT_2", created_at: 3000, completed_at: 3500, receipt: { text: "R2" }, messages: [] },
        { id: "tsk_p3", root_task_id: "tsk_p0", context_id: "ctx_paged", to_agent_id: "mac--t3", state: "completed", title: "第4步", input_text: "SLICE_INPUT_3", created_at: 4000, completed_at: 4500, receipt: { text: "R3" }, messages: [] },
      ],
    };
    const pageOlder = {
      context_id: "ctx_paged",
      title: "长分页协作",
      origin: originObj,
      pagination: { has_more: false, returned_tasks: 2, total_tasks: 4, next_before_created_at: null, next_before_rowid: null },
      tasks: [
        { id: "tsk_p0", root_task_id: "tsk_p0", context_id: "ctx_paged", to_agent_id: "mac--t3", state: "completed", title: "第1步", input_text: "TRUE_ORIGIN_PROMPT_0", created_at: 1000, completed_at: 1500, receipt: { text: "R0" }, messages: [] },
        { id: "tsk_p1", root_task_id: "tsk_p0", context_id: "ctx_paged", to_agent_id: "mac--t3", state: "completed", title: "第2步", input_text: "SLICE_INPUT_1", created_at: 2000, completed_at: 2500, receipt: { text: "R1" }, messages: [] },
      ],
    };

    const getThreadCalls = [];
    api.listThreads = async () => ({ threads: [], next_cursor: null, has_more: false });
    api.getThread = async (cid, opts = {}) => {
      getThreadCalls.push({ cid, opts });
      if (cid === "ctx_paged") {
        if (opts.before_created_at) return { thread: pageOlder };
        return { thread: pageHead };
      }
      return {
        thread: {
          context_id: cid,
          title: "另一个线程 B",
          tasks: [{ id: "tsk_other_b", root_task_id: "tsk_other_b", context_id: cid, to_agent_id: "mac--t3", state: "completed", created_at: 9000, completed_at: 9500, receipt: { text: "THREAD_B_BODY" }, messages: [] }],
        },
      };
    };

    // 节点活动分页：第 1 页返回 100 条，第 2 页首次失败，点击续读后从 afterId=100 补齐第 2 页
    const actCalls = [];
    let failSecondPageOnce = true;
    api.getTaskActivities = async (tid, opts = {}) => {
      actCalls.push({ tid, scope: opts.scope, afterId: opts.afterId || 0 });
      if (opts.scope === "chain") return { activities: [], next_after_id: 0 };
      if ((opts.afterId || 0) === 0) {
        return {
          activities: Array.from({ length: 100 }, (_, i) => ({
            id: i + 1,
            task_id: tid,
            actor_id: "mac--t3",
            kind: "progress",
            body: `PAGE1_ACT_${i + 1}`,
            created_at: 3000 + i,
          })),
          next_after_id: 100,
        };
      }
      if (failSecondPageOnce) {
        failSecondPageOnce = false;
        throw new Error("simulated page2 network error");
      }
      return {
        activities: [
          { id: 101, task_id: tid, actor_id: "mac--t3", kind: "progress", body: "PAGE2_ACT_101", created_at: 3200 },
        ],
        next_after_id: 101,
      };
    };

    Object.assign(store, {
      state: { agents: [agent], devices: [], controllers: [], counts: {} },
      activeTab: "threads",
      selectedThreadId: "ctx_paged",
      selectedThreadDetail: pageHead,
      threadExpandedNodes: {},
    });
    renderThreadsView(container, async () => {});

    // 8A. 分页切片不得把第 3 步当成原始需求
    assert.ok(container.innerHTML.includes("TRUE_ORIGIN_PROMPT_0"), "分页详情必须优先使用 detail.origin 展示首条需求");
    assert.ok(!container.innerHTML.includes("SLICE_INPUT_2"), "未展开第 3 步时不应把切片首条输入错当成原始需求");

    // 8B. 展开 tsk_p3 -> 首页成功(100条) + 次页失败 -> 保留已加载 100 条并暴露续读重试按钮 -> 点击续读从 afterId=100 补齐
    const rowP3 = container.querySelector('[data-toggle-node="tsk_p3"]');
    assert.ok(rowP3, "应存在 tsk_p3 节点行");
    rowP3.click();
    await waitFor(() => container.querySelector('[data-more-node-activities="tsk_p3"]'), { label: "partial activity page2 error button" });
    assert.match(container.innerHTML, /已加载 100 条 · 加载失败/);
    assert.ok(container.innerHTML.includes("PAGE1_ACT_100"), "第 2 页失败时必须保留已加载的第 1 页记录");
    assert.ok(
      /部分加载|加载不全|未读完全部|partial|incomplete/i.test(container.innerHTML),
      "未读完全部页时必须明确标示加载不全/部分状态而非总数"
    );

    container.querySelector('[data-more-node-activities="tsk_p3"]').click();
    await waitFor(() => container.innerHTML.includes("PAGE2_ACT_101"), { label: "resumed page2 activity" });
    const taskScopeCalls = actCalls.filter((c) => c.tid === "tsk_p3" && c.scope === "task");
    assert.equal(taskScopeCalls[taskScopeCalls.length - 1].afterId, 100, "续读重试应从 afterId=100 继续而非从 0 重头拉取");

    // 8C. 点击加载更早任务 -> 合并 4 条任务不重复且保留 tsk_p3 展开态
    const olderBtn = container.querySelector("[data-load-older-tasks]");
    assert.ok(olderBtn, "has_more=true 时应渲染加载更早记录按钮");
    olderBtn.click();
    await waitFor(() => (store.selectedThreadDetail?.tasks || []).length === 4, { label: "load older tasks merged" });
    assert.deepEqual(
      store.selectedThreadDetail.tasks.map((t) => t.id),
      ["tsk_p0", "tsk_p1", "tsk_p2", "tsk_p3"],
      "加载更早任务后应按时间前置合并且无重复"
    );
    assert.ok(store.threadExpandedNodes.ctx_paged?.includes("tsk_p3"), "分页刷新后应保持原节点展开状态");

    // 8D. 刷新触发期间切换到线程 B：旧线程 A 的慢响应不得覆盖线程 B
    let resolveSlowA;
    const origGetThread = api.getThread;
    api.getThread = async (cid, opts) => {
      if (cid === "ctx_paged") {
        return await new Promise((resolve) => {
          resolveSlowA = () => resolve({ thread: pageHead });
        });
      }
      return await origGetThread(cid, opts);
    };
    notifyThreadsLiveUpdate({ contextIds: ["ctx_paged"] });
    await waitFor(() => typeof resolveSlowA === "function", { label: "slow ctx_paged refresh in flight" });
    setState({ selectedThreadId: "ctx_other_b", selectedThreadDetail: null });
    await waitFor(() => container.innerHTML.includes("THREAD_B_BODY"), { label: "thread B rendered" });
    resolveSlowA();
    await sleep(40);
    assert.equal(store.selectedThreadId, "ctx_other_b", "慢响应到达后选中线程仍应为线程 B");
    assert.ok(container.innerHTML.includes("THREAD_B_BODY"), "线程 A 过期刷新不得覆盖线程 B 内容");

    // 8E. 多节点未展开节点收到 SSE 缓存失效时不触发多余 scope=task 拉取
    const beforeCallCount = actCalls.length;
    invalidateTaskActivitiesCache({ taskId: "tsk_p2", contextId: "ctx_other_b" });
    await sleep(30);
    assert.equal(
      actCalls.slice(beforeCallCount).filter((c) => c.scope === "task").length,
      0,
      "未展开或非当前线程的节点收到失效事件时不得触发多余全量分页拉取"
    );

    // 8F. 链预取命中 100 条上限时，折叠态不得把 100 伪装成精确总数（应标 100+ / 加载不全）
    const truncTask = {
      id: "tsk_trunc",
      root_task_id: "tsk_trunc",
      context_id: "ctx_trunc",
      to_agent_id: "mac--t3",
      state: "completed",
      title: "链预取截断验证",
      created_at: 1000,
      completed_at: 5000,
      receipt: { text: "汇总完成" },
      messages: [],
    };
    const truncDetail = { context_id: "ctx_trunc", title: truncTask.title, tasks: [truncTask] };
    api.getThread = async () => ({ thread: truncDetail });
    api.getTaskActivities = async (tid, opts = {}) => ({
      activities: Array.from({ length: 100 }, (_, i) => ({
        id: i + 1,
        task_id: tid,
        actor_id: "mac--t3",
        kind: "progress",
        body: `CHAIN_CAP_ACT_${i + 1}`,
        created_at: 2000 + i,
      })),
      next_after_id: 100,
      ...(opts.scope === "chain" ? { has_more: true } : { has_more: false }),
    });
    setState({ selectedThreadId: "ctx_trunc", selectedThreadDetail: truncDetail });
    await waitFor(() => container.innerHTML.includes("CHAIN_CAP_ACT_100"), { label: "100-item truncated chain prefetch" });
    assert.ok(container.innerHTML.includes("100+"), "链预取截断在 100 条时入口应标示 100+ 而非假精确总数");
    assert.ok(/加载不全|load incomplete|非总数|not total/i.test(container.innerHTML), "链预取截断时必须向用户提示加载不全");
  });
});

// =============================================================================
// 9. 安全转义（XSS 防护）与凭据脱敏
// =============================================================================
test("9. 安全转义与凭据脱敏：全视图杜绝 XSS 注入与危险协议链接，技术细节与原始日志自动脱敏", () => {
  const xssAgent = { id: "ag_xss", name: '<script>alert("ag")</script>Agent', role: "worker", online: true };
  const agentMap = new Map([[xssAgent.id, xssAgent]]);
  const secretOpenAi = "sk-proj-secret1234567890abcdef123456";
  const secretRawData = "sk-ant-rawdata9876543210abcdef123456";
  const secretHub = "ah_owner_secret9876543210abcdef";
  const secretJwt = "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig_secret_123456";

  const xssTask = {
    id: "tsk_xss",
    root_task_id: "tsk_xss",
    context_id: "ctx_xss",
    to_agent_id: xssAgent.id,
    state: "failed",
    title: '<img src=x onerror=alert("title")>',
    input_text: `<script>alert("in")</script> token=${secretHub}`,
    workspace: `/tmp/work?api_key=${secretOpenAi}`,
    error_message: `failed with ${secretOpenAi} and ${secretJwt} <svg onload=alert("err")>`,
    deliverables: [
      { kind: "link", title: '<svg onload=alert("deliv")>', url: "javascript:alert(1)" },
      { kind: "link", title: "DataLink", url: "data:text/html,<script>alert(2)</script>" },
    ],
    receipt: {
      text: '<script>alert("body")</script> [evil](javascript:alert(3)) [safe](https://example.com/ok)',
      data: { secret_field: secretRawData },
    },
    created_at: 1000,
    completed_at: 2000,
    messages: [],
  };
  const xssActs = [
    {
      id: 1,
      task_id: xssTask.id,
      actor_id: xssAgent.id,
      kind: "system",
      source_type: "runtime_transcript",
      transcript_meta: { seq: 0, time_source: "message", kind: "milestone" },
      body: '子任务失败：<img src=x onerror=alert("ms")>',
      created_at: "2026-12-26T12:00:01.000Z",
    },
    {
      id: 2,
      task_id: xssTask.id,
      actor_id: xssAgent.id,
      kind: "finding",
      body: '<script>alert("act")</script>',
      evidence: [{ type: "link", label: '<b>ev</b>', url: "javascript:alert(4)" }],
      created_at: "2026-12-26T12:00:02.000Z",
    },
  ];
  const detail = {
    context_id: "ctx_xss",
    title: xssTask.title,
    origin: { task_id: xssTask.id, from_node: "owner", input_text: xssTask.input_text, created_at: 1000, attachments: [] },
    tasks: [xssTask],
  };

  const vm = buildThreadViewModel(detail, { agentMap, activitiesByTask: new Map([[xssTask.id, xssActs]]) });
  const renderAct = (act, agMap) => renderActivityItem(act, agMap, new Map(), { compactInNode: true });

  const views = [
    { name: "collapsed", html: renderThreadDetailView(vm, { agentMap, expandedNodeIds: new Set(), expandedChainIds: new Set(), renderActivityItemFn: renderAct }) },
    { name: "expanded", html: renderThreadDetailView(vm, { agentMap, expandedNodeIds: new Set([xssTask.id]), expandedChainIds: new Set(), renderActivityItemFn: renderAct, getNodeActivityStateFn: () => ({ loaded: true, items: xssActs, hasMore: false }) }) },
    { name: "rawLog", html: renderThreadDetailView(vm, { rawLogMode: true, agentMap, expandedNodeIds: new Set(), expandedChainIds: new Set() }) },
  ];

  for (const { name, html } of views) {
    assert.ok(!/<script\b/i.test(html), `${name} 视图不得出现未转义 <script> 标签`);
    assert.ok(!/<img\b[^>]*onerror=/i.test(html), `${name} 视图不得出现未转义 <img onerror=...>`);
    assert.ok(!/<svg\b[^>]*onload=/i.test(html), `${name} 视图不得出现未转义 <svg onload=...>`);
    assert.ok(!/href\s*=\s*["']\s*javascript:/i.test(html), `${name} 视图不得渲染 javascript: 协议链接`);
    assert.ok(!/href\s*=\s*["']\s*data:/i.test(html), `${name} 视图不得渲染 data: 协议链接`);
    assert.ok(!html.includes(secretOpenAi), `${name} 视图不得泄露 OpenAI 风格密钥`);
    assert.ok(!html.includes(secretJwt), `${name} 视图不得泄露 Bearer JWT`);
    if (name === "rawLog") {
      assert.ok(!html.includes(secretHub), "rawLog 视图不得泄露 Hub 令牌");
      assert.ok(!html.includes(secretRawData), "rawLog 视图不得泄露结构化回执中的密钥");
      assert.ok(html.includes("[REDACTED]"), "rawLog 脱敏后应展示 [REDACTED] 占位符");
    }
  }
});

// =============================================================================
// 10. 中英文国际化（en 零中文泄漏 + zh-CN 正常回归）
// =============================================================================
test("10. 中英文国际化：en 模式下 #75/空回执/失败部分结果/独立工作流与原始日志零中文泄漏，切回 zh-CN 正常", () => {
  initLocale({ hubDefaultLocale: "en" });
  setLocale("en");
  try {
    const hanRe = /[\u3400-\u9fff]/;
    const agentMap = new Map([
      ["mac--t3", { id: "mac--t3", name: "T3 Code", device_name: "mac", platform: "t3", online: true }],
      ["muse", { id: "muse", name: "Muse", role: "leader", online: true }],
    ]);

    const enReport = Array.from({ length: 24 }, (_, i) => `Paragraph ${i + 1}: Architecture verification notes and [link ${i + 1}](https://example.com/en/${i + 1}).`).join("\n");
    const enTask = {
      id: "tsk_en_full",
      root_task_id: "tsk_en_full",
      context_id: "ctx_en_full",
      from_node: "muse",
      to_agent_id: "mac--t3",
      title: "Multi-tenant cloud rollout review",
      input_text: "Review Issue 75 and write an implementation memo.",
      state: "completed",
      source: "direct",
      created_at: Date.parse("2026-12-26T12:29:44.086Z"),
      claimed_at: Date.parse("2026-12-26T12:29:44.474Z"),
      completed_at: Date.parse("2026-12-26T12:43:00.631Z"),
      receipt: { text: enReport, summary: enReport.slice(0, 120) },
      messages: [
        { id: 1, kind: "steer", from_node: "owner", body: "Focus on WAL isolation.", created_at: Date.parse("2026-12-26T12:31:00.000Z") },
      ],
    };
    const enActs = [
      { id: 1, task_id: enTask.id, actor_id: "mac--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 0, time_source: "message", kind: "milestone" }, body: "子任务启动：/root/isolation", created_at: "2026-12-26T12:30:29.930Z" },
      { id: 2, task_id: enTask.id, actor_id: "mac--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 1, time_source: "message", kind: "milestone" }, body: "子任务完成：/root/isolation", created_at: "2026-12-26T12:32:10.000Z" },
      { id: 3, task_id: enTask.id, actor_id: "mac--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 2, time_source: "message", kind: "milestone" }, body: "子任务失败：/root/storage-check", created_at: "2026-12-26T12:32:30.000Z" },
      { id: 4, task_id: enTask.id, actor_id: "mac--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 3, time_source: "message", kind: "milestone" }, body: "子任务中断：/root/bench", created_at: "2026-12-26T12:32:45.000Z" },
      { id: 5, task_id: enTask.id, actor_id: "mac--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 4, time_source: "message", kind: "milestone" }, body: "计划进度（2/4）：进行中「Verify tenant quotas」", created_at: "2026-12-26T12:33:00.000Z" },
      { id: 6, task_id: enTask.id, actor_id: "mac--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 0, time_source: "message" }, body: "Verified tenant isolation boundary and SQLite WAL lock behavior.", created_at: "2026-12-26T12:34:00.000Z" },
    ];
    const renderAct = (act, agMap) => renderActivityItem(act, agMap, new Map(), { compactInNode: true });
    const vmEn = buildThreadViewModel(
      { context_id: enTask.context_id, title: enTask.title, from_node: "muse", tasks: [enTask] },
      { agentMap, activitiesByTask: new Map([[enTask.id, enActs]]) }
    );

    const enCollapsed = renderThreadDetailView(vmEn, { agentMap, expandedNodeIds: new Set(), expandedChainIds: new Set(), renderActivityItemFn: renderAct });
    const enExpanded = renderThreadDetailView(vmEn, { agentMap, expandedNodeIds: new Set([enTask.id]), expandedChainIds: new Set(), renderActivityItemFn: renderAct, getNodeActivityStateFn: () => ({ loaded: true, items: enActs, hasMore: false }) });
    const enRaw = renderThreadDetailView(vmEn, { rawLogMode: true, agentMap, expandedNodeIds: new Set(), expandedChainIds: new Set() });

    for (const [label, html] of [["enCollapsed", enCollapsed], ["enExpanded", enExpanded], ["enRaw", enRaw]]) {
      const leaks = html.match(/[\u3400-\u9fff]+/g);
      assert.equal(hanRe.test(html), false, `${label} must not leak Chinese characters: ${JSON.stringify(leaks)}`);
    }

    // en 模式下空回执、失败未完成与工作流同样零中文泄漏
    const vmEnEmpty = buildThreadViewModel(
      { context_id: "ctx_en_empty", title: "Empty check", tasks: [{ id: "t_ee", root_task_id: "t_ee", context_id: "ctx_en_empty", to_agent_id: "mac--t3", state: "completed", created_at: 1000, completed_at: 2000, receipt: {}, messages: [] }] },
      { agentMap }
    );
    const htmlEnEmpty = renderThreadDetailView(vmEnEmpty, { agentMap, expandedNodeIds: new Set(["t_ee"]), expandedChainIds: new Set() });
    assert.equal(hanRe.test(htmlEnEmpty), false, `EN empty receipt leaked Chinese: ${JSON.stringify(htmlEnEmpty.match(/[\u3400-\u9fff]+/g))}`);

    const vmEnFail = buildThreadViewModel(
      { context_id: "ctx_en_fail", title: "Timeout check", tasks: [{ id: "t_ef", root_task_id: "t_ef", context_id: "ctx_en_fail", to_agent_id: "mac--t3", state: "failed", error_message: "task_lease_expired", created_at: 1000, completed_at: 2000, messages: [] }] },
      { agentMap }
    );
    const htmlEnFail = renderThreadDetailView(vmEnFail, { agentMap, expandedNodeIds: new Set(["t_ef"]), expandedChainIds: new Set() });
    assert.equal(hanRe.test(htmlEnFail), false, `EN failed task leaked Chinese: ${JSON.stringify(htmlEnFail.match(/[\u3400-\u9fff]+/g))}`);
  } finally {
    setLocale("zh-CN");
  }

  // 切回 zh-CN 后恢复中文输出
  const { agentMap, detail, activities } = makeIssue75AdversarialFixture();
  const vmZh = buildThreadViewModel(detail, { agentMap, activitiesByTask: new Map([[detail.tasks[0].id, activities]]) });
  const zhHtml = renderThreadDetailView(vmZh, { agentMap, expandedNodeIds: new Set(), expandedChainIds: new Set() });
  assert.ok(/[\u3400-\u9fff]/.test(zhHtml), "切回 zh-CN 后界面应恢复中文展示");
});

// =============================================================================
// 11. 边界对抗：失败事件不被旧 finding 误标为“发现新线索”，含失败子任务不伪报 1/1 计数
// =============================================================================
test("11. 边界对抗：运行中旧 finding 后发生子任务失败不得误标“发现新线索”，含无启动失败子任务不得报 1/1 计数", () => {
  const agentMap = new Map([
    ["mac--t3", { id: "mac--t3", name: "T3 Code", device_name: "mac", platform: "t3", online: true }],
  ]);

  // 11A. t=1 出现 finding，t=2 出现子任务失败 -> 顶部 liveProgress 标题不得把失败误标为“发现新线索”
  const runningTask = {
    id: "tsk_find_then_fail",
    root_task_id: "tsk_find_then_fail",
    context_id: "ctx_find_then_fail",
    to_agent_id: "mac--t3",
    state: "working",
    title: "线索后子任务失败",
    created_at: Date.parse("2026-12-26T12:00:00.000Z"),
    claimed_at: Date.parse("2026-12-26T12:00:01.000Z"),
    messages: [],
  };
  const acts = [
    { id: 1, task_id: runningTask.id, actor_id: "mac--t3", kind: "finding", source_type: "agent", body: "发现旧配置项", created_at: "2026-12-26T12:00:05.000Z" },
    { id: 2, task_id: runningTask.id, actor_id: "mac--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 0, time_source: "message", kind: "milestone" }, body: "子任务失败：权限审查子代理", created_at: "2026-12-26T12:00:15.000Z" },
  ];
  const vmLive = buildThreadViewModel(
    { context_id: runningTask.context_id, title: runningTask.title, tasks: [runningTask] },
    { agentMap, activitiesByTask: new Map([[runningTask.id, acts]]), now: Date.parse("2026-12-26T12:00:25.000Z") }
  );
  assert.ok(vmLive.liveProgress.detailLine.includes("权限审查子代理"), "顶部明细应呈现最新的子任务失败");
  assert.ok(
    !/发现新线索|reported a finding/i.test(vmLive.liveProgress.headline),
    `顶部明细已为子任务失败，标题不得因历史 finding 仍标为“发现新线索”，实际 headline：${vmLive.liveProgress.headline}`
  );

  // 11B. /root/a 启动+完成 且 /root/b 缺失启动直接失败 -> processSummary 不得输出 completedSubagentCount === subagentCount (1/1)
  const failSubActs = [
    { id: 1, task_id: "tsk_sub_cnt", actor_id: "mac--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 0, time_source: "message", kind: "milestone" }, body: "子任务启动：/root/a", created_at: "2026-12-26T12:00:01.000Z" },
    { id: 2, task_id: "tsk_sub_cnt", actor_id: "mac--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 1, time_source: "message", kind: "milestone" }, body: "子任务完成：/root/a", created_at: "2026-12-26T12:00:05.000Z" },
    { id: 3, task_id: "tsk_sub_cnt", actor_id: "mac--t3", kind: "system", source_type: "runtime_transcript", transcript_meta: { seq: 2, time_source: "message", kind: "milestone" }, body: "子任务失败：/root/b", created_at: "2026-12-26T12:00:08.000Z" },
  ];
  const vmFailCnt = buildThreadViewModel(
    {
      context_id: "ctx_sub_cnt",
      title: "含失败子任务计数核验",
      tasks: [{ id: "tsk_sub_cnt", root_task_id: "tsk_sub_cnt", context_id: "ctx_sub_cnt", to_agent_id: "mac--t3", state: "completed", created_at: 1000, completed_at: 5000, receipt: { text: "完成总结" }, messages: [] }],
    },
    { agentMap, activitiesByTask: new Map([["tsk_sub_cnt", failSubActs]]) }
  );
  const ps = vmFailCnt.processModel.chains[0].stages[0].workerNodes[0].processSummary;
  assert.ok(
    !(ps.subagentCount > 0 && ps.completedSubagentCount >= ps.subagentCount),
    `存在失败子任务 /root/b 时，processSummary 不得误报 completedSubagentCount(${ps.completedSubagentCount}) === subagentCount(${ps.subagentCount})`
  );
});
