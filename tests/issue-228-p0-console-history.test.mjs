import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { COORDINATOR_ORIGIN } from "../src/core/coordinator-service.mjs";
import { getZonedParts, nextCronRunMs } from "../src/core/cron.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { handleMcpRpcMessage } from "../src/core/mcp-server.mjs";
import { api } from "../src/web/api.js";
import { buildHubSchedulePayload, createHubFormDraft } from "../src/web/components/schedule-form.js";
import { renderThreadListBody, renderThreadListSidebar } from "../src/web/components/thread-list.js";
import { renderThreadDetailView } from "../src/web/components/thread-process.js";
import { formatHumanSchedule } from "../src/web/cron-human.js";
import { buildHomeViewModel, formatHomeProgressText } from "../src/web/home-view-model.js";
import { setState, store } from "../src/web/state.js";
import {
  buildThreadListItem,
  buildThreadListModel,
  buildThreadViewModel,
  formatActorDisplayName,
  SPECIAL_ACTOR_LABELS,
} from "../src/web/thread-view-model.js";
import { actorDisplayName, buildControllerMap } from "../src/web/utils.js";
import { normalizeScheduleFilter } from "../src/web/views/schedules.js";
import { notifyThreadsLiveUpdate, renderThreadsView, resetThreadsViewState } from "../src/web/views/threads.js";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

function makeDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushTicks(ms = 20) {
  await new Promise((r) => setTimeout(r, ms));
}

async function startIsolatedHub(prefix = "ah-228-p0-") {
  const dir = makeTempDir(prefix);
  const ownerToken = "ah_owner_test_228_p0_token";
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    withDeviceDaemon: false,
    env: { ...process.env, AH_API_TOKEN: ownerToken },
    logger: { log() {}, info() {}, warn() {}, error() {} },
  });
  const baseUrl = rt.url;
  const req = async (urlPath, { method = "GET", token = ownerToken, body = null } = {}) => {
    const headers = { Accept: "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== null) headers["Content-Type"] = "application/json";
    const resp = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
    });
    const data = await resp.json().catch(() => ({}));
    return { status: resp.status, data };
  };
  return {
    dir,
    rt,
    baseUrl,
    req,
    async close() {
      await rt.stop();
      rmSafe(dir);
    },
  };
}

function inTx(db, fn) {
  db.exec("BEGIN");
  try {
    fn();
    db.exec("COMMIT");
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch {}
    throw err;
  }
}

function seedRawTask(db, row) {
  const now = row.updated_at ?? Date.now();
  db.prepare(`
    INSERT INTO tasks (
      id, context_id, parent_task_id, run_id, step_index,
      from_node, to_agent_id, title, input_text, params_json, attachments_json,
      state, priority, source, schedule_id, error_message, receipt_json,
      retry_count, max_retries, timeout_sec,
      created_at, updated_at, completed_at, resolved_at, changed_seq
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, 5, ?, ?, ?, ?, 0, 1, 300, ?, ?, ?, ?, ?)
  `).run(
    row.id,
    row.context_id,
    row.parent_task_id ?? null,
    row.run_id ?? null,
    row.step_index ?? null,
    row.from_node ?? "owner",
    row.to_agent_id ?? "w1",
    row.title ?? row.id,
    row.input_text ?? "test input",
    row.params_json ?? "{}",
    row.state ?? "completed",
    row.source ?? "direct",
    row.schedule_id ?? null,
    row.error_message ?? null,
    row.receipt_json ?? null,
    row.created_at ?? now,
    now,
    row.completed_at ?? (["completed", "failed", "canceled", "rejected"].includes(row.state ?? "completed") ? now : null),
    row.resolved_at ?? null,
    row.changed_seq ?? 0
  );
}

function createInteractiveThreadsContainer() {
  const els = new Map();
  const makeEl = (key, initial = {}) => {
    const listeners = new Map();
    const classes = new Set(initial.classes || []);
    const attrs = new Map(Object.entries(initial.attrs || {}));
    const el = {
      key,
      innerHTML: initial.innerHTML || "",
      value: initial.value ?? "",
      scrollTop: initial.scrollTop ?? 0,
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, force) => {
          const next = force === undefined ? !classes.has(c) : Boolean(force);
          if (next) classes.add(c);
          else classes.delete(c);
          return next;
        },
        contains: (c) => classes.has(c),
      },
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      setAttribute: (k, v) => attrs.set(k, String(v)),
      addEventListener: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      dispatch: (ev, extra = {}) => {
        for (const fn of [...(listeners.get(ev) || [])]) {
          fn({
            target: el,
            currentTarget: el,
            preventDefault() {},
            stopPropagation() {},
            ...extra,
          });
        }
      },
      focus() {},
      contains: () => false,
      matches: () => false,
      closest: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      listeners,
    };
    return el;
  };

  let html = "";
  const scrollEl = makeEl("scroll");
  const bannerEl = makeEl("banner", { classes: ["hidden"] });
  const backBtn = makeEl("back-btn");
  const searchInput = makeEl("search");
  const clearBtn = makeEl("clear", { classes: ["hidden"] });
  const tabBtns = {
    all: makeEl("tab-all", { attrs: { "data-thread-filter": "all" } }),
    active: makeEl("tab-active", { attrs: { "data-thread-filter": "active" } }),
    pending: makeEl("tab-pending", { attrs: { "data-thread-filter": "pending" } }),
    abnormal: makeEl("tab-abnormal", { attrs: { "data-thread-filter": "abnormal" } }),
  };
  let loadMoreBtns = [];
  let selectBtns = [];
  let deleteThreadBtns = [];
  let replyForms = [];
  let replyInputs = new Map();

  const wireDynamicControls = (srcHtml) => {
    const htmlStr = String(srcHtml || "");
    loadMoreBtns = [...htmlStr.matchAll(/data-thread-load-more="(all|attention)"/g)].map((m) =>
      makeEl(`load-more-${m[1]}`, { attrs: { "data-thread-load-more": m[1] } })
    );
    selectBtns = [...htmlStr.matchAll(/data-select-thread="([^"]+)"/g)].map((m) =>
      makeEl(`select-${m[1]}`, { attrs: { "data-select-thread": m[1] } })
    );
    deleteThreadBtns = [...htmlStr.matchAll(/data-delete-thread="([^"]+)"/g)].map((m) =>
      makeEl(`delete-${m[1]}`, { attrs: { "data-delete-thread": m[1] } })
    );
    replyForms = [...htmlStr.matchAll(/data-reply-form="([^"]+)"/g)].map((m) => {
      const tid = m[1];
      const inp = makeEl(`reply-input-${tid}`);
      replyInputs.set(tid, inp);
      const form = makeEl(`reply-form-${tid}`, { attrs: { "data-reply-form": tid } });
      form.querySelector = (s) => (s.includes("reply") || s.includes("body") ? inp : null);
      return form;
    });
  };

  Object.defineProperty(scrollEl, "innerHTML", {
    get() {
      return els.get("scrollHtml") || "";
    },
    set(val) {
      els.set("scrollHtml", String(val || ""));
      wireDynamicControls(els.get("scrollHtml") || "");
    },
  });
  scrollEl.querySelectorAll = (sel) => {
    if (sel === "[data-thread-load-more]") return loadMoreBtns;
    if (sel === "[data-select-thread]") return selectBtns;
    return [];
  };
  scrollEl.querySelector = (sel) => {
    if (sel === "[data-thread-list-retry]") return null;
    return null;
  };

  const container = {
    get innerHTML() {
      return html;
    },
    set innerHTML(val) {
      html = String(val || "");
      els.set("scrollHtml", html);
      bannerEl.classList.toggle("hidden", /data-thread-updates-banner[^>]*hidden/.test(html) || html.includes('tl-updates-banner hidden'));
      wireDynamicControls(html);
    },
    contains: () => false,
    addEventListener: () => {},
    querySelector(sel) {
      if (sel === ".thread-layout") return html.includes("thread-layout") ? {} : null;
      if (sel === "[data-thread-list-scroll]") return scrollEl;
      if (sel === "[data-thread-updates-banner]") return bannerEl;
      if (sel === "[data-thread-back-to-latest]") return backBtn;
      if (sel === "[data-thread-search]") return searchInput;
      if (sel === "[data-clear-thread-search]") return clearBtn;
      if (sel === "[data-action-zone]") return {
        contains: () => false,
        querySelector: () => null,
        querySelectorAll: (s) => (s === "[data-reply-form]" ? replyForms : []),
      };
      if (sel === "[data-thread-detail]") return { querySelector: () => null, querySelectorAll: () => [] };
      const tabMatch = /^\[data-thread-filter="(all|active|pending|abnormal)"\]$/.exec(sel);
      if (tabMatch) return tabBtns[tabMatch[1]];
      if (sel === "[data-delete-thread]") return deleteThreadBtns[0] || null;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === "[data-thread-filter]") return Object.values(tabBtns);
      if (sel === "[data-thread-load-more]") return loadMoreBtns;
      if (sel === "[data-select-thread]") return selectBtns;
      if (sel === "[data-delete-thread]") return deleteThreadBtns;
      if (sel === "[data-reply-form]") return replyForms;
      return [];
    },
    get scrollEl() { return scrollEl; },
    get bannerEl() { return bannerEl; },
    get backBtn() { return backBtn; },
    get searchInput() { return searchInput; },
    get tabBtns() { return tabBtns; },
    get loadMoreBtns() { return loadMoreBtns; },
    get selectBtns() { return selectBtns; },
    get deleteThreadBtns() { return deleteThreadBtns; },
    get replyInputs() { return replyInputs; },
  };
  return container;
}

test("#228 P0: 519 线程全量分页、可信来源标识、伪造前缀拦截与首页分池差异", async () => {
  const hub = await startIsolatedHub("ah-228-519-");
  try {
    hub.rt.store.createAgent({ id: "w1", name: "执行器1", role: "worker", kind: "agent" });
    const db = hub.rt.store.db;
    const baseMs = 1_760_000_000_000;
    inTx(db, () => {
      // 最近 200 条里包含 72 条定时/事件，其余 319 条里包含 51 条定时/事件，总计 519 = 396 手动 + 123 定时/事件
      for (let i = 0; i < 519; i++) {
        const isRecent200 = i < 200;
        const isSched = isRecent200 ? i < 72 : i - 200 < 51;
        const isEvent = isSched && i % 3 === 0;
        const cid = `ctx_519_${String(i).padStart(4, "0")}`;
        const ts = baseMs - i * 1000;
        seedRawTask(db, {
          id: `tsk_519_${String(i).padStart(4, "0")}`,
          context_id: cid,
          from_node: isEvent ? "hub:event" : isSched ? "hub:cron" : i === 150 ? "hub:event" : "owner",
          to_agent_id: "w1",
          // 在手动任务中故意塞入伪造前缀 [定时] / [事件]，验证绝不凭标题贴来源标
          title: isSched ? `例行任务 ${i}` : i === 151 ? `[定时] 伪造标题 ${i}` : i === 152 ? `[事件] 伪造标题 ${i}` : `手动任务 ${i}`,
          state: "completed",
          source: isEvent ? "hub_event" : isSched ? "hub_cron" : "direct",
          schedule_id: isSched ? `sch_${i}` : null,
          created_at: ts,
          updated_at: ts,
          completed_at: ts,
        });
      }
    });

    const collected = [];
    let cursor = "";
    let pages = 0;
    do {
      const qs = new URLSearchParams({ summary: "1", limit: "30" });
      if (cursor) qs.set("cursor", cursor);
      const res = await hub.req(`/api/v1/threads?${qs.toString()}`);
      assert.equal(res.status, 200);
      assert.equal(Array.isArray(res.data.threads), true);
      for (const th of res.data.threads) {
        assert.equal("tasks" in th, false, "summary=1 不应内嵌 tasks[]");
        collected.push(th);
      }
      cursor = res.data.next_cursor || "";
      pages += 1;
      assert.ok(pages <= 20, "分页次数异常");
    } while (cursor);

    assert.equal(pages, 18, "519 条按每页 30 应精确 18 页");
    assert.equal(collected.length, 519);
    assert.equal(new Set(collected.map((t) => t.context_id)).size, 519, "无重复无漏项");
    const recent200 = collected.slice(0, 200);
    assert.equal(recent200.filter((t) => t.is_scheduled).length, 72);
    assert.equal(collected.filter((t) => t.is_scheduled).length, 123);
    assert.equal(collected.filter((t) => !t.is_scheduled).length, 396);

    // 伪造 from_node='hub:event' 但无 schedule_id、及伪造标题前缀均不得判为定时/事件
    for (const fakeIdx of [150, 151, 152]) {
      const fake = collected.find((t) => t.context_id === `ctx_519_${String(fakeIdx).padStart(4, "0")}`);
      assert.ok(fake);
      assert.equal(fake.is_scheduled, false);
      assert.equal(fake.is_cron, false);
      assert.equal(fake.is_event, false);
      const vmItem = buildThreadListItem(fake, new Map(), new Map());
      assert.deepEqual(vmItem.originBadges, [], `伪造样本 ${fakeIdx} 不得产生来源标`);
    }

    // 全部列表保留例行完成定时/事件并带可信标签；首页 recentDone 排除例行完成定时且上限 5
    const listModel = buildThreadListModel(recent200, { filter: "all" });
    assert.equal(listModel.visibleItems.length, 200, "全部列表不再折叠例行定时任务");
    const evItem = listModel.visibleItems.find((i) => i.isEvent);
    const cronItem = listModel.visibleItems.find((i) => i.isCron && !i.isEvent);
    assert.deepEqual(evItem.originBadges, ["事件"]);
    assert.deepEqual(cronItem.originBadges, ["定时"]);

    const homeVm = buildHomeViewModel({
      agents: [{ id: "w1", name: "执行器1", role: "worker", enabled: true, online: true }],
      devices: [],
      threads: recent200,
      tasks: [],
      schedules: [],
      pending_actions: [],
      pending_confirms: [],
      workflow_runs: [],
      completeness: { truncated: false },
    });
    assert.equal(homeVm.recentDone.visibleItems.length, 5, "首页近期完成仍限制 5 条");
    assert.ok(homeVm.recentDone.items.every((r) => !r.isRoutineScheduled), "首页近期完成继续排除例行完成定时");

    // 混合线程详情：单节点显示各自可信来源芯片
    const mixedDetail = {
      context_id: "ctx_mixed_origin",
      title: "混合来源线程",
      from_node: "hub:cron",
      agents: ["w1"],
      tasks: [
        { id: "tm1", context_id: "ctx_mixed_origin", from_node: "hub:cron", to_agent_id: "w1", title: "定时启动", source: "hub_cron", schedule_id: "sch_1", state: "completed", created_at: baseMs - 2000, updated_at: baseMs - 2000, messages: [] },
        { id: "tm2", context_id: "ctx_mixed_origin", from_node: "hub:event", to_agent_id: "w1", title: "事件跟进", source: "hub_event", schedule_id: "sch_2", state: "completed", created_at: baseMs - 1000, updated_at: baseMs - 1000, messages: [] },
        { id: "tm3", context_id: "ctx_mixed_origin", from_node: "owner", to_agent_id: "w1", title: "[定时] 人工追问", source: "direct", schedule_id: null, state: "completed", created_at: baseMs, updated_at: baseMs, messages: [] },
      ],
    };
    const mixedVm = buildThreadViewModel(mixedDetail, { agentMap: new Map([["w1", { id: "w1", name: "执行器1" }]]), controllerMap: new Map() });
    const mixedHtml = renderThreadDetailView(mixedVm, {
      expandedNodeIds: new Set(),
      expandedChainIds: new Set(),
      agentMap: new Map([["w1", { id: "w1", name: "执行器1" }]]),
      controllerMap: new Map(),
    });
    assert.ok(mixedHtml.includes('class="tl-origin-chip">定时</span>'));
    assert.ok(mixedHtml.includes('class="tl-origin-chip is-event">事件</span>'));
  } finally {
    await hub.close();
  }
});

test("#228 P0: 250+10 与 5000+5000 同时间戳静态游标遍历无重无漏，且长链关注查询毫秒级完成", async () => {
  const hub = await startIsolatedHub("ah-228-tie-");
  try {
    hub.rt.store.createAgent({ id: "w1", name: "执行器1", role: "worker", kind: "agent" });
    const db = hub.rt.store.db;
    const sameTs = 1_760_000_000_000;

    // 1) 250 手动 + 10 定时同时间
    inTx(db, () => {
      for (let i = 0; i < 250; i++) {
        seedRawTask(db, { id: `t_m250_${i}`, context_id: `ctx_m250_${String(i).padStart(4, "0")}`, to_agent_id: "w1", state: "completed", source: "direct", updated_at: sameTs });
      }
      for (let i = 0; i < 10; i++) {
        seedRawTask(db, { id: `t_s10_${i}`, context_id: `ctx_s10_${String(i).padStart(4, "0")}`, to_agent_id: "w1", state: "completed", source: "hub_cron", schedule_id: `sch_${i}`, updated_at: sameTs });
      }
    });
    const traverseAll = (limit = 300) => {
      const seen = new Set();
      let count = 0;
      let cursor = null;
      do {
        const page = hub.rt.taskService.listThreadsPage({ limit, includeTasks: false, cursor });
        for (const th of page.threads) {
          assert.equal(seen.has(th.context_id), false, `游标遍历重复: ${th.context_id}`);
          seen.add(th.context_id);
          count += 1;
        }
        cursor = page.next_cursor;
      } while (cursor);
      return count;
    };
    assert.equal(traverseAll(70), 260);

    // 2) 清空后构造 5000 手动 + 5000 定时同时间
    db.exec("DELETE FROM tasks");
    inTx(db, () => {
      for (let i = 0; i < 5000; i++) {
        seedRawTask(db, { id: `t_m5k_${i}`, context_id: `ctx_m5k_${String(i).padStart(5, "0")}`, to_agent_id: "w1", state: "completed", source: "direct", updated_at: sameTs });
      }
      for (let i = 0; i < 5000; i++) {
        seedRawTask(db, { id: `t_s5k_${i}`, context_id: `ctx_s5k_${String(i).padStart(5, "0")}`, to_agent_id: "w1", state: "completed", source: "hub_cron", schedule_id: `sch_5k_${i}`, updated_at: sameTs });
      }
    });
    assert.equal(traverseAll(300), 10000);

    // 3) 长链回归：2000 单任务 + 8×1000 同链完成任务（基线阻塞 2521ms）
    db.exec("DELETE FROM tasks");
    inTx(db, () => {
      for (let i = 0; i < 2000; i++) {
        seedRawTask(db, { id: `t_lc_s_${i}`, context_id: `ctx_lc_s_${i}`, to_agent_id: "w1", state: "completed", source: "direct", updated_at: sameTs - i });
      }
      for (let c = 0; c < 8; c++) {
        for (let k = 0; k < 1000; k++) {
          seedRawTask(db, { id: `t_lc_${c}_${k}`, context_id: `ctx_lc_chain_${c}`, to_agent_id: "w1", state: "completed", source: "direct", updated_at: sameTs - 3000 - c * 1000 - k });
        }
      }
    });
    for (const sf of ["manual_attention", "attention", "scheduled_attention"]) {
      const t0 = performance.now();
      const res = hub.rt.taskService.listThreadsPage({ limit: 300, includeTasks: false, scheduledFilter: sf });
      const elapsed = performance.now() - t0;
      assert.equal(res.threads.length, 0);
      assert.ok(elapsed < 500, `${sf} 空结果耗时过长: ${elapsed.toFixed(1)}ms`);
    }
  } finally {
    await hub.close();
  }
});

test("#228 P0: 旧审批 + 120 失败 + 220 完成、>1000 额度阻塞候选防假空与续查", async () => {
  const hub = await startIsolatedHub("ah-228-attn-");
  try {
    hub.rt.store.createAgent({ id: "w1", name: "执行器1", role: "worker", kind: "agent" });
    const db = hub.rt.store.db;
    const baseMs = 1_760_000_000_000;

    // 场景 A：1 条最旧 auth-required + 120 条失败 + 220 条最新完成
    inTx(db, () => {
      seedRawTask(db, { id: "t_old_auth", context_id: "ctx_old_auth", to_agent_id: "w1", state: "auth-required", updated_at: baseMs - 1_000_000 });
      for (let i = 0; i < 120; i++) {
        seedRawTask(db, { id: `t_fail_${i}`, context_id: `ctx_fail_${i}`, to_agent_id: "w1", state: "failed", updated_at: baseMs - 500_000 + i });
      }
      for (let i = 0; i < 220; i++) {
        seedRawTask(db, { id: `t_ok_${i}`, context_id: `ctx_ok_${i}`, to_agent_id: "w1", state: "completed", updated_at: baseMs + i });
      }
    });
    const resA = await hub.req("/api/v1/threads?summary=1&view=attention");
    assert.equal(resA.status, 200);
    assert.equal(resA.data.threads.length, 121);
    assert.equal(resA.data.has_more, false);
    const vmA = buildThreadListModel(resA.data.threads, { filter: "pending" });
    assert.equal(vmA.counts.pending, 1);
    assert.equal(vmA.counts.abnormal, 120);
    assert.equal(vmA.visibleItems[0].context_id, "ctx_old_auth");

    // 场景 B：1000 条 newer 额度阻塞候选 + 1 条更旧 auth-required 审批
    db.exec("DELETE FROM tasks");
    inTx(db, () => {
      seedRawTask(db, { id: "t_hidden_auth", context_id: "ctx_hidden_auth", to_agent_id: "w1", state: "auth-required", updated_at: baseMs - 2_000_000 });
      for (let i = 0; i < 1000; i++) {
        seedRawTask(db, {
          id: `t_cap_${i}`,
          context_id: `ctx_cap_${String(i).padStart(4, "0")}`,
          to_agent_id: "w1",
          state: "failed",
          receipt_json: JSON.stringify({ meta: { error_class: "quota_exhausted" } }),
          updated_at: baseMs - i,
        });
      }
    });
    const batch1 = await hub.req("/api/v1/threads?summary=1&view=attention");
    assert.equal(batch1.status, 200);
    assert.equal(batch1.data.threads.length, 1000);
    assert.equal(batch1.data.has_more, true);
    assert.ok(batch1.data.next_cursor);

    const pendingModel1 = buildThreadListModel(batch1.data.threads, { filter: "pending", attentionHasMore: true });
    assert.equal(pendingModel1.visibleItems.length, 0);
    const sidebarHtml = renderThreadListSidebar({
      listModel: pendingModel1,
      isAttentionView: true,
      hasMore: true,
      loadedCount: batch1.data.threads.length,
    });
    assert.ok(sidebarHtml.includes("…"), "未读完且计数为 0 时应用「…」而非精确 0");
    assert.ok(!sidebarHtml.includes("当前没有待你处理的事项"), "候选未读完禁止报假空");
    assert.ok(sidebarHtml.includes("继续加载更多"));

    const batch2 = await hub.req(`/api/v1/threads?summary=1&view=attention&cursor=${encodeURIComponent(batch1.data.next_cursor)}`);
    assert.equal(batch2.status, 200);
    assert.equal(batch2.data.threads.length, 1);
    assert.equal(batch2.data.threads[0].context_id, "ctx_hidden_auth");
    assert.equal(batch2.data.has_more, false);
  } finally {
    await hub.close();
  }
});

test("#228 P0: 混合状态、Coordinator 吸收子任务失败与 Workflow 门控分类准确", () => {
  const mixed = buildThreadListItem({
    context_id: "ctx_mix",
    title: "混合执行与审批",
    states: { working: 1, "auth-required": 1 },
    task_count: 2,
    pending_action_count: 1,
    unresolved_failed_count: 0,
    updated_at: 1000,
  });
  assert.equal(mixed.pendingCount, 1);
  assert.equal(mixed.isActive, true);
  assert.equal(mixed.overallStatus, "pending");

  const coordAbsorbed = buildThreadListItem({
    context_id: "ctx_coord_ok",
    title: "负责人吸收子任务失败",
    states: { completed: 1, failed: 1 },
    task_count: 2,
    pending_action_count: 0,
    unresolved_failed_count: 1,
    needs_attention_fail_count: 0,
    coordinator: { root_task_id: "r1", status: "completed" },
    updated_at: 2000,
  });
  assert.equal(coordAbsorbed.attentionFailCount, 0);
  assert.notEqual(coordAbsorbed.overallStatus, "failed");

  for (const wfStatus of ["waiting_confirm", "paused_error"]) {
    const wfItem = buildThreadListItem({
      context_id: `ctx_wf_${wfStatus}`,
      title: `工作流 ${wfStatus}`,
      states: { completed: 1 },
      task_count: 1,
      pending_action_count: 0,
      unresolved_failed_count: 0,
      workflow: { id: "wf1", status: wfStatus },
      updated_at: 3000,
    });
    assert.ok(wfItem.pendingCount >= 1);
    assert.equal(wfItem.overallStatus, "pending");
  }
});

test("#228 P0: 角色权限、Worker 零越权泄露、多 Leader 水位不变、旧请求与 MCP 兼容", async () => {
  const hub = await startIsolatedHub("ah-228-acl-");
  try {
    const { token: workerToken } = hub.rt.store.createAgent({ id: "w1", name: "普通工人", role: "worker", kind: "agent" });
    hub.rt.store.createAgent({ id: "w2", name: "他人助手", role: "worker", kind: "agent" });
    const { token: leaderToken } = hub.rt.store.createAgent({ id: "l1", name: "Leader1", role: "leader", kind: "agent" });
    const { token: ctlToken } = hub.rt.store.createController({ id: "ctl1", name: "控制端1" });

    const db = hub.rt.store.db;
    const now = Date.now();
    // 线程 ctx_secret：最早根任务归 w2，中途派了任务给 w1，且带他人 workflow 与他人 coordinator
    seedRawTask(db, {
      id: "t_root_secret",
      context_id: "ctx_secret",
      from_node: "owner",
      to_agent_id: "w2",
      title: "SECRET_ROOT_TITLE",
      state: "completed",
      source: "coordinator",
      params_json: JSON.stringify({ coordinator: { enabled: true, _origin: COORDINATOR_ORIGIN, round: 1, status: "running", current_round: 1, max_rounds: 8, total_subtasks: 1 } }),
      created_at: now - 5000,
      updated_at: now - 5000,
    });
    seedRawTask(db, {
      id: "t_w1_part",
      context_id: "ctx_secret",
      from_node: "w2",
      to_agent_id: "w1",
      title: "VISIBLE_CHILD",
      state: "working",
      source: "direct",
      created_at: now - 1000,
      updated_at: now - 1000,
    });
    db.prepare(`
      INSERT INTO workflow_runs (id, context_id, from_node, status, steps_json, current_step_index, created_at, updated_at)
      VALUES ('wf_foreign', 'ctx_secret', 'w2', 'running', '[]', 0, ?, ?)
    `).run(now - 4000, now - 4000);

    // 线程 ctx_own_wf：w1 自己发起的 workflow
    seedRawTask(db, { id: "t_w1_own", context_id: "ctx_own_wf", from_node: "w1", to_agent_id: "w2", title: "OWN_WF", state: "working", created_at: now - 500, updated_at: now - 500 });
    db.prepare(`
      INSERT INTO workflow_runs (id, context_id, from_node, status, steps_json, current_step_index, created_at, updated_at)
      VALUES ('wf_own', 'ctx_own_wf', 'w1', 'running', '[]', 0, ?, ?)
    `).run(now - 400, now - 400);

    // 非法 view / 非摘要 view=attention / view=attention 带 agent 过滤均应拒收 400
    const badView = await hub.req("/api/v1/threads?summary=1&view=invalid");
    assert.equal(badView.status, 400);
    assert.equal(badView.data.error, "invalid_view");

    const nonSummaryAttn = await hub.req("/api/v1/threads?view=attention");
    assert.equal(nonSummaryAttn.status, 400);
    assert.equal(nonSummaryAttn.data.error, "summary_required");

    const agentAttn = await hub.req("/api/v1/threads?summary=1&view=attention&agent=w1");
    assert.equal(agentAttn.status, 400);
    assert.equal(agentAttn.data.error, "agent_filter_not_supported");

    // 普通 Worker view=attention -> 403
    const workerAttn = await hub.req("/api/v1/threads?summary=1&view=attention", { token: workerToken });
    assert.equal(workerAttn.status, 403);

    // 构造子任务失败场景：隐藏的他人负责人已完成吸收，旧接口/MCP 保留基线吸收语义，
    // 新摘要受限 Worker 不泄露负责人状态也不产生失败计数差分泄露。
    seedRawTask(db, {
      id: "t_diff_root",
      context_id: "ctx_diff_leak",
      from_node: "owner",
      to_agent_id: "w2",
      title: "HIDDEN_COORD",
      state: "completed",
      source: "coordinator",
      params_json: JSON.stringify({ coordinator: { enabled: true, _origin: COORDINATOR_ORIGIN, round: 1, status: "completed", current_round: 2, max_rounds: 8, total_subtasks: 1 } }),
      created_at: now - 3000,
      updated_at: now - 3000,
    });
    seedRawTask(db, {
      id: "t_diff_sub",
      context_id: "ctx_diff_leak",
      parent_task_id: "t_diff_root",
      from_node: "w2",
      to_agent_id: "w1",
      title: "WORKER_SUB_FAIL",
      state: "failed",
      source: "coordinator_subtask",
      error_message: "boom",
      created_at: now - 2000,
      updated_at: now - 2000,
    });

    // 普通 Worker summary=1：不泄露他人 workflow/coordinator/根标题/发起人，且按可见集计失败数（不因隐藏负责人吸收变成 0）
    const workerList = await hub.req("/api/v1/threads?summary=1", { token: workerToken });
    assert.equal(workerList.status, 200);
    const secTh = workerList.data.threads.find((t) => t.context_id === "ctx_secret");
    assert.ok(secTh);
    assert.equal(secTh.title, "VISIBLE_CHILD");
    assert.notEqual(secTh.title, "SECRET_ROOT_TITLE");
    assert.equal(secTh.from_node, "w2");
    assert.equal(secTh.workflow, undefined, "不得泄露他人 workflow");
    assert.equal(secTh.coordinator, undefined, "不得泄露他人 coordinator");
    const diffTh = workerList.data.threads.find((t) => t.context_id === "ctx_diff_leak");
    assert.ok(diffTh);
    assert.equal(diffTh.coordinator, undefined, "受限 Worker 摘要不得泄露他人 coordinator");
    assert.equal(diffTh.needs_attention_fail_count, 1, "受限 Worker 摘要应按可见集计算失败数，拒绝隐藏状态差分泄露");
    const ownTh = workerList.data.threads.find((t) => t.context_id === "ctx_own_wf");
    assert.ok(ownTh?.workflow?.id === "wf_own", "应保留自己发起的 workflow");

    // 旧请求 GET /api/v1/threads（无 summary=1）：对 Worker 仍保持基线语义（保留完整 tasks[]、根标题、coordinator 与失败吸收）
    const workerLegacy = await hub.req("/api/v1/threads", { token: workerToken });
    assert.equal(workerLegacy.status, 200);
    const workerLegacySec = workerLegacy.data.threads.find((t) => t.context_id === "ctx_secret");
    assert.equal(workerLegacySec?.title, "SECRET_ROOT_TITLE", "旧接口保留基线根标题语义");
    assert.equal(workerLegacySec?.from_node, "owner", "旧接口保留基线发起人语义");
    assert.ok(workerLegacySec?.workflow?.id === "wf_foreign", "旧接口保留基线 workflow 语义");
    const workerLegacyDiff = workerLegacy.data.threads.find((t) => t.context_id === "ctx_diff_leak");
    assert.equal(workerLegacyDiff?.coordinator?.status, "completed", "旧接口保留基线 coordinator 语义");
    assert.equal(workerLegacyDiff?.needs_attention_fail_count, 0, "旧接口保留基线失败吸收语义");

    // Leader & Controller 全局读成功，且不修改 Leader 水位
    hub.rt.store.setWatermark("l1", 42);
    const leaderRes = await hub.req("/api/v1/threads?summary=1&view=attention", { token: leaderToken });
    assert.equal(leaderRes.status, 200);
    assert.ok(leaderRes.data.threads.some((t) => t.context_id === "ctx_secret"));
    assert.equal(hub.rt.store.getWatermark("l1"), 42, "只读摘要查询不得写 Leader 水位");

    const ctlRes = await hub.req("/api/v1/threads?summary=1&view=attention", { token: ctlToken });
    assert.equal(ctlRes.status, 200);
    assert.ok(ctlRes.data.threads.length >= 2);

    // 旧请求 GET /api/v1/threads（无 summary=1）仍返回完整 tasks[]
    const legacyRes = await hub.req("/api/v1/threads");
    assert.equal(legacyRes.status, 200);
    assert.ok(Array.isArray(legacyRes.data.threads[0]?.tasks), "旧请求必须保留 tasks[]");

    // MCP a2a_list_threads 契约不变且不写水位（/api/v1/mcp 严格限定 OAuth 2.1，直接通过 MCP RPC 入口校验）
    const leaderAgent = hub.rt.store.getAgent("l1");
    const mcpRes = await handleMcpRpcMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "a2a_list_threads", arguments: {} } },
      {
        actorKind: "agent",
        agentId: "l1",
        role: "leader",
        agent: leaderAgent,
        rawActor: { kind: "agent", id: "l1", role: "leader", authenticated: true, agent: leaderAgent },
        store: hub.rt.store,
        taskService: hub.rt.taskService,
        workflowService: hub.rt.workflowService,
        broker: hub.rt.broker,
        wakeChannels: hub.rt.wakeChannels,
        mcpEvents: hub.rt.mcpEvents,
        fileStore: hub.rt.fileStore,
        schedules: hub.rt.schedules,
        notifier: hub.rt.notifier,
        telemetry: hub.rt.telemetry,
        configDir: hub.dir,
        hubUrlResolver: () => hub.baseUrl,
      }
    );
    assert.ok(!mcpRes?.error && !mcpRes?.result?.isError, `MCP 调用不应失败: ${JSON.stringify(mcpRes)}`);
    assert.equal(hub.rt.store.getWatermark("l1"), 42);
  } finally {
    await hub.close();
  }
});

test("#228 P0: 前端线程状态机（30→300 整体重取、>300 游标追加、历史区 SSE 防跳、A→B→A 竞态、草稿、删除、IME 与单步标题去重）", async () => {
  const origListThreads = api.listThreads;
  const origGetThread = api.getThread;
  const origSearchThreads = api.searchThreads;
  const origDeleteThread = api.deleteThread;
  const origConfirm = globalThis.confirm;
  const origDoc = globalThis.document;
  const origCss = globalThis.CSS;
  globalThis.CSS = globalThis.CSS || { escape: (s) => String(s) };
  globalThis.document = globalThis.document || { getElementById: () => null };
  globalThis.confirm = () => true;

  const makeThreadRow = (i, extra = {}) => ({
    context_id: `ctx_ui_${String(i).padStart(4, "0")}`,
    title: `线程 ${i}`,
    from_node: "owner",
    agents: ["w1"],
    states: { completed: 1 },
    task_count: 1,
    pending_action_count: 0,
    unresolved_failed_count: 0,
    updated_at: 1_760_000_000_000 - i * 1000,
    ...extra,
  });

  try {
    resetThreadsViewState();
    const listCalls = [];
    const totalRows = 320;
    const allRows = Array.from({ length: totalRows }, (_, i) => makeThreadRow(i));

    api.listThreads = async ({ view = "", limit = 30, cursor = "" } = {}) => {
      if (view === "attention") {
        return { ok: true, threads: [], next_cursor: null, has_more: false };
      }
      listCalls.push({ limit, cursor });
      const start = cursor ? Number(cursor) : 0;
      const slice = allRows.slice(start, start + limit);
      const next = start + slice.length < allRows.length ? String(start + slice.length) : null;
      return { ok: true, threads: slice, next_cursor: next, has_more: Boolean(next) };
    };
    api.getThread = async (cid) => ({
      ok: true,
      thread: {
        context_id: cid,
        title: `详情 ${cid}`,
        from_node: "owner",
        agents: ["w1"],
        tasks: [{ id: `t_${cid}`, context_id: cid, from_node: "owner", to_agent_id: "w1", title: `详情 ${cid}`, state: "input-required", messages: [] }],
      },
    });

    const container = createInteractiveThreadsContainer();
    setState({
      activeTab: "threads",
      threadFilter: "all",
      threadSearch: "",
      selectedThreadId: "ctx_ui_0000",
      selectedThreadDetail: null,
      state: { agents: [{ id: "w1", name: "助手1" }], devices: [], controllers: [], tasks: [], threads: [], schedules: [], pending_actions: [], pending_confirms: [], workflow_runs: [] },
    });

    renderThreadsView(container, async () => {});
    await flushTicks(20);
    assert.deepEqual(listCalls[0], { limit: 30, cursor: "" });

    // 30 -> 60 -> ... -> 300 整体重取（cursor 始终为空），300 之后转游标追加
    for (let expected = 60; expected <= 300; expected += 30) {
      const btn = container.loadMoreBtns.find((b) => b.getAttribute("data-thread-load-more") === "all");
      assert.ok(btn, `应存在加载更多按钮 (${expected})`);
      btn.dispatch("click");
      await flushTicks(20);
      assert.deepEqual(listCalls.at(-1), { limit: expected, cursor: "" });
    }
    const cursorBtn = container.loadMoreBtns.find((b) => b.getAttribute("data-thread-load-more") === "all");
    assert.ok(cursorBtn);
    cursorBtn.dispatch("click");
    await flushTicks(20);
    assert.deepEqual(listCalls.at(-1), { limit: 30, cursor: "300" });

    // 正在浏览历史区（olderItems.length > 0）收到 SSE：不自动重取，仅亮「有更新，回到最新」提示
    const countBeforeSse = listCalls.length;
    notifyThreadsLiveUpdate({ contextIds: ["ctx_ui_0001"] });
    await flushTicks(200);
    assert.equal(listCalls.length, countBeforeSse, "历史区收到 SSE 不应自动重取列表");
    assert.equal(container.bannerEl.classList.contains("hidden"), false, "应亮起有更新提示");

    // 断线重连在历史区也不跳位置或强清 olderItems
    notifyThreadsLiveUpdate({ reconnected: true });
    await flushTicks(200);
    assert.equal(listCalls.length, countBeforeSse);

    // 点击「回到最新」重置窗口为 30 与游标
    container.backBtn.dispatch("click");
    await flushTicks(20);
    assert.deepEqual(listCalls.at(-1), { limit: 30, cursor: "" });
    assert.equal(container.bannerEl.classList.contains("hidden"), true);

    // A -> B -> A 乱序保护：慢的首次 A 不得覆盖新的第二次 A
    resetThreadsViewState();
    const slowA = makeDeferred();
    const freshA = makeDeferred();
    const quickB = makeDeferred();
    let callA = 0;
    api.listThreads = async () => ({ ok: true, threads: [makeThreadRow(0), makeThreadRow(1)], next_cursor: null, has_more: false });
    api.getThread = (cid) => {
      if (cid === "ctx_A") {
        callA += 1;
        return callA === 1 ? slowA.promise : freshA.promise;
      }
      return quickB.promise;
    };
    setState({ selectedThreadId: "ctx_A", selectedThreadDetail: null });
    renderThreadsView(container, async () => {});
    setState({ selectedThreadId: "ctx_B", selectedThreadDetail: null });
    renderThreadsView(container, async () => {});
    quickB.resolve({ ok: true, thread: { context_id: "ctx_B", title: "B", tasks: [] } });
    await flushTicks(10);
    setState({ selectedThreadId: "ctx_A", selectedThreadDetail: null });
    renderThreadsView(container, async () => {});
    freshA.resolve({ ok: true, thread: { context_id: "ctx_A", title: "FRESH_A", tasks: [] } });
    await flushTicks(10);
    assert.equal(store.selectedThreadDetail?.title, "FRESH_A");
    slowA.resolve({ ok: true, thread: { context_id: "ctx_A", title: "STALE_A", tasks: [] } });
    await flushTicks(10);
    assert.equal(store.selectedThreadDetail?.title, "FRESH_A", "慢的旧 A 响应不得覆盖新 A");

    // 跨线程回复草稿保护：在 A 输入草稿，切到 B 并刷新 B，再切回 A 草稿仍在
    resetThreadsViewState();
    api.listThreads = async () => ({ ok: true, threads: [makeThreadRow(0, { context_id: "ctx_da" }), makeThreadRow(1, { context_id: "ctx_db" })], next_cursor: null, has_more: false });
    api.getThread = async (cid) => ({
      ok: true,
      thread: {
        context_id: cid,
        title: cid,
        from_node: "owner",
        agents: ["w1"],
        tasks: [{ id: `task_${cid}`, context_id: cid, from_node: "owner", to_agent_id: "w1", title: cid, state: "input-required", messages: [] }],
      },
    });
    setState({ selectedThreadId: "ctx_da", selectedThreadDetail: null });
    renderThreadsView(container, async () => {});
    await flushTicks(15);
    renderThreadsView(container, async () => {});
    const inpA = container.replyInputs.get("task_ctx_da");
    assert.ok(inpA);
    inpA.value = "未发送草稿_A";
    inpA.dispatch("input");
    setState({ selectedThreadId: "ctx_db", selectedThreadDetail: null });
    renderThreadsView(container, async () => {});
    await flushTicks(15);
    setState({ selectedThreadId: "ctx_da", selectedThreadDetail: null });
    renderThreadsView(container, async () => {});
    await flushTicks(15);
    renderThreadsView(container, async () => {});
    assert.equal(container.replyInputs.get("task_ctx_da")?.value, "未发送草稿_A", "跨线程草稿不得被误删");

    // 搜索 IME：组词期间不触发 searchThreads，compositionend 后才触发；清空搜索同步清理残留结果
    const searchCalls = [];
    api.searchThreads = async (q) => {
      searchCalls.push(q);
      return { ok: true, results: [{ context_id: "ctx_hit", title: "命中", match_in: "title", updated_at: Date.now() }] };
    };
    renderThreadsView(container, async () => {});
    container.searchInput.dispatch("compositionstart");
    container.searchInput.value = "ni";
    container.searchInput.dispatch("input", { isComposing: true });
    await flushTicks(300);
    assert.equal(searchCalls.length, 0, "IME 组词期间不得触发后端搜索");
    container.searchInput.value = "你好";
    container.searchInput.dispatch("compositionend");
    await flushTicks(300);
    assert.deepEqual(searchCalls, ["你好"]);
    // 模拟从首页/自动化跳转直达清空 threadSearch
    setState({ threadSearch: "", selectedThreadId: "ctx_db", selectedThreadDetail: null });
    renderThreadsView(container, async () => {});
    await flushTicks(15);
    assert.equal(container.innerHTML.includes("ctx_hit"), false, "清空搜索后不得残留旧检索结果");

    // 删除线程：从缓存剔除且在途旧响应不得复活
    resetThreadsViewState();
    const staleList = makeDeferred();
    let listNum = 0;
    api.listThreads = () => {
      listNum += 1;
      if (listNum === 1) return Promise.resolve({ ok: true, threads: [makeThreadRow(0, { context_id: "ctx_del" })], next_cursor: null, has_more: false });
      return staleList.promise;
    };
    api.deleteThread = async () => ({ ok: true });
    setState({
      selectedThreadId: "ctx_del",
      selectedThreadDetail: { context_id: "ctx_del", title: "待删", from_node: "owner", agents: ["w1"], tasks: [{ id: "t_del", context_id: "ctx_del", from_node: "owner", to_agent_id: "w1", title: "待删", state: "completed", messages: [] }] },
    });
    renderThreadsView(container, async () => {});
    await flushTicks(15);
    renderThreadsView(container, async () => {});
    // 触发在途列表刷新后删除
    notifyThreadsLiveUpdate({ contextIds: ["ctx_del"] });
    await flushTicks(180);
    container.deleteThreadBtns[0]?.dispatch("click");
    await flushTicks(15);
    staleList.resolve({ ok: true, threads: [makeThreadRow(0, { context_id: "ctx_del" })], next_cursor: null, has_more: false });
    await flushTicks(15);
    renderThreadsView(container, async () => {});
    assert.equal(container.selectBtns.some((b) => b.getAttribute("data-select-thread") === "ctx_del"), false, "已删线程不得被在途请求复活");

    // 列表请求乱序保护：旧的慢列表响应不得覆盖新的列表响应
    resetThreadsViewState();
    const slowList = makeDeferred();
    const newerList = makeDeferred();
    let seqCall = 0;
    api.listThreads = () => {
      seqCall += 1;
      return seqCall === 1 ? slowList.promise : newerList.promise;
    };
    setState({ threadFilter: "all", threadSearch: "", selectedThreadId: null, selectedThreadDetail: null });
    renderThreadsView(container, async () => {});
    container.backBtn.dispatch("click");
    newerList.resolve({ ok: true, threads: [makeThreadRow(0, { context_id: "ctx_list_new", title: "NEW_LIST" })], next_cursor: null, has_more: false });
    await flushTicks(15);
    slowList.resolve({ ok: true, threads: [makeThreadRow(0, { context_id: "ctx_list_old", title: "OLD_LIST" })], next_cursor: null, has_more: false });
    await flushTicks(15);
    renderThreadsView(container, async () => {});
    assert.ok(container.selectBtns.some((b) => b.getAttribute("data-select-thread") === "ctx_list_new"));
    assert.equal(container.selectBtns.some((b) => b.getAttribute("data-select-thread") === "ctx_list_old"), false, "慢的旧列表响应不得覆盖新列表");

    // 单步直派节点标题与线程标题相同时（trim 后）省略 .tr-node-title
    const directVm = buildThreadViewModel({
      context_id: "ctx_direct_dedup",
      title: "  整理日报  ",
      from_node: "owner",
      agents: ["w1"],
      tasks: [{ id: "td1", context_id: "ctx_direct_dedup", from_node: "owner", to_agent_id: "w1", title: "整理日报", state: "completed", messages: [] }],
    }, { agentMap: new Map([["w1", { id: "w1", name: "助手1" }]]), controllerMap: new Map() });
    assert.equal(directVm.header.threadMode, "direct");
    const directHtml = renderThreadDetailView(directVm, {
      expandedNodeIds: new Set(),
      expandedChainIds: new Set(),
      agentMap: new Map([["w1", { id: "w1", name: "助手1" }]]),
      controllerMap: new Map(),
    });
    assert.equal(directHtml.includes('class="tr-node-title"'), false, "单步直派标题重复时应省略节点标题");
  } finally {
    api.listThreads = origListThreads;
    api.getThread = origGetThread;
    api.searchThreads = origSearchThreads;
    api.deleteThread = origDeleteThread;
    globalThis.confirm = origConfirm;
    globalThis.document = origDoc;
    globalThis.CSS = origCss;
    resetThreadsViewState();
  }
});

test("#228 P0: 首页进度文案、统一发起人映射、自动化筛选归一化与季度 Cron 只改名保存端到端", async () => {
  // 1) formatHomeProgressText
  for (const raw of [
    { stage: "running" },
    { detail: "working" },
    { stage: "submitted" },
    { stage: "thinking", detail: "thinking" },
    { stage: "tool_use", detail: "tool: Bash" },
    { stage: "init", detail: "session initialized" },
    { pct: "" },
    { pct: null },
    { pct: false },
    { pct: 150 },
  ]) {
    assert.equal(formatHomeProgressText(raw), "", `应过滤无效/占位进度: ${JSON.stringify(raw)}`);
  }
  assert.equal(formatHomeProgressText({ pct: 0 }), "进度 0%");
  assert.equal(formatHomeProgressText({ stage: "单测验证中", detail: "3/5 通过", pct: 60 }), "单测验证中（60%）");

  // 2) SPECIAL_ACTOR_LABELS & formatActorDisplayName / actorDisplayName 兼容
  assert.equal(SPECIAL_ACTOR_LABELS["hub:cron"], "定时触发");
  assert.equal(SPECIAL_ACTOR_LABELS["hub:event"], "事件触发");
  assert.equal(SPECIAL_ACTOR_LABELS.hub, "中台");
  assert.equal(SPECIAL_ACTOR_LABELS.owner, "我");
  const agMap = new Map([["w1", { id: "w1", name: "CLI", kind: "device-worker", device_id: "d1", device_name: "Mac" }]]);
  const ctlMap = buildControllerMap({ controllers: [{ id: "ctl_known", name: "Cursor" }] });
  assert.equal(formatActorDisplayName("hub:cron", agMap, ctlMap), "定时触发");
  assert.equal(formatActorDisplayName("hub:event", agMap, ctlMap), "事件触发");
  assert.equal(formatActorDisplayName("w1", agMap, ctlMap), "Mac · CLI");
  assert.equal(formatActorDisplayName("ctl_unknown", agMap, ctlMap, { maskUnknownController: true }), "外部控制台");
  assert.equal(actorDisplayName("ctl_unknown", agMap, ctlMap), "ctl_unknown");

  // 3) normalizeScheduleFilter
  assert.equal(normalizeScheduleFilter("abnormal"), "attention");
  assert.equal(normalizeScheduleFilter("notify_failed"), "attention");
  assert.equal(normalizeScheduleFilter("paused"), "disabled");
  assert.equal(normalizeScheduleFilter("muted"), "disabled");
  for (const legacy of ["hub", "event", "edge", "unknown", ""]) {
    assert.equal(normalizeScheduleFilter(legacy), "all");
  }

  // 4) 季度 Cron 展示与只改名保存端到端
  assert.ok(formatHumanSchedule({ cron_expr: "38 8 1 1,4,7,10 *", timezone: "Asia/Tokyo" }).includes("1、4、7、10 月的 1 日 08:38"));
  const complexText = formatHumanSchedule({ cron_expr: "38 8 1 1,4,7,10 1", timezone: "Asia/Tokyo" });
  assert.ok(complexText.includes("38 8 1 1,4,7,10 1") && complexText.includes("Asia/Tokyo"));

  const hub = await startIsolatedHub("ah-228-qtr-");
  try {
    hub.rt.store.createAgent({ id: "w1", name: "执行器1", role: "worker", kind: "agent" });
    const created = await hub.req("/api/v1/schedules", {
      method: "POST",
      body: {
        id: "sch_qtr",
        name: "季度报告",
        cron_expr: "38 8 1 1,4,7,10 *",
        timezone: "Asia/Tokyo",
        task_template: { title: "季度报告", input_text: "生成季度报告", to: ["w1"] },
      },
    });
    assert.equal(created.status, 201);

    const draft = createHubFormDraft({ existing: created.data.schedule });
    draft.name = "季度报告（改名）";
    const built = buildHubSchedulePayload(draft, { isCreate: false });
    assert.equal("cron_expr" in built, false, "仅改名时不应下发 cron_expr");
    assert.equal("timezone" in built, false, "仅改名时不应下发 timezone");

    const updated = await hub.req("/api/v1/schedules/sch_qtr", { method: "PUT", body: built });
    assert.equal(updated.status, 200);
    assert.equal(updated.data.schedule.name, "季度报告（改名）");
    assert.equal(updated.data.schedule.cron_expr, "38 8 1 1,4,7,10 *");
    assert.equal(updated.data.schedule.timezone, "Asia/Tokyo");

    // 校验下一年度 4 次触发时间
    let cur = Date.UTC(2026, 11, 24, 0, 0, 0);
    const runs = [];
    for (let i = 0; i < 4; i++) {
      cur = nextCronRunMs(updated.data.schedule.cron_expr, cur, updated.data.schedule.timezone);
      runs.push(getZonedParts(cur, "Asia/Tokyo"));
    }
    assert.deepEqual(
      runs.map((p) => [p.year, p.month, p.day, p.hour, p.minute]),
      [
        [2027, 1, 1, 8, 38],
        [2027, 4, 1, 8, 38],
        [2027, 7, 1, 8, 38],
        [2027, 10, 1, 8, 38],
      ]
    );
  } finally {
    await hub.close();
  }
});

test("#228 P0: 局部 CSS 布局契约守门（首页宽屏、状态防折行、长文案防溢出、自动化单行与结果网格）", () => {
  const css = fs.readFileSync(path.resolve("src/web/styles.css"), "utf8");
  const homeBlock = /#home-page\.hm-page\s*\{[^}]*\}/.exec(css)?.[0] || "";
  assert.ok(homeBlock && !/max-width\s*:\s*860px/.test(homeBlock), "首页不应再被限制在 860px");
  assert.match(css, /\.tr-status-badge[\s\S]*?white-space\s*:\s*nowrap/);
  assert.match(css, /\.tr-node-status[\s\S]*?white-space\s*:\s*nowrap/);
  assert.match(css, /\.tr-title[\s\S]*?overflow-wrap\s*:\s*anywhere/);
  assert.match(css, /\.tr-live-headline[\s\S]*?flex-wrap\s*:\s*wrap/);
  assert.match(css, /\.tr-live-headline\s+strong[\s\S]*?overflow-wrap\s*:\s*anywhere/);
  assert.equal(/\.tl-pager\s*\{/.test(css), false, "已删除冗余 .tl-pager 样式");
  assert.equal(/\.tl-scheduled-fold\s*\{/.test(css), false, "已删除冗余 .tl-scheduled-fold 样式");
  assert.match(css, /\.agent-card[\s\S]*?min-width\s*:\s*0[\s\S]*?overflow\s*:\s*hidden/);
  assert.match(css, /\.device-node-card[\s\S]*?min-width\s*:\s*0/);
  assert.match(css, /minmax\(\s*min\(\s*100%/);
  assert.match(css, /\.chip[\s\S]*?overflow-wrap\s*:\s*anywhere/);
  assert.match(css, /\.auto-fact-line\.is-result[\s\S]*?grid-template-columns\s*:\s*52px\s+minmax\(0,\s*1fr\)/);
  assert.match(css, /\.auto-toolbar[\s\S]*?flex-wrap\s*:\s*nowrap/);
});

test("#228 P0 复审回归: F1/F2/F3/F5/F6/P0-A（失败停重试、按筛选滚动、全局角标、404 清详情、翻页不丢、首载 SSE 补取与跨登录序号单调）", async () => {
  const origListThreads = api.listThreads;
  const origGetThread = api.getThread;
  const origCss = globalThis.CSS;
  const origDoc = globalThis.document;
  globalThis.CSS = globalThis.CSS || { escape: (s) => String(s) };
  globalThis.document = globalThis.document || { getElementById: () => null };

  const makeRow = (i, extra = {}) => ({
    context_id: `ctx_fix_${i}`,
    title: `记录 ${i}`,
    from_node: "owner",
    agents: ["w1"],
    states: { completed: 1 },
    task_count: 1,
    pending_action_count: 0,
    unresolved_failed_count: 0,
    updated_at: 1_760_000_000_000 - i * 1000,
    ...extra,
  });

  try {
    // 1) F1：过期刷新遇到 502 不得紧循环，且空状态分支显示错误与重试
    resetThreadsViewState();
    let reqCount = 0;
    let shouldFail = false;
    api.listThreads = async () => {
      reqCount += 1;
      if (shouldFail) {
        const err = new Error("bad gateway");
        err.status = 502;
        throw err;
      }
      return { ok: true, threads: [], next_cursor: null, has_more: false };
    };
    const container = createInteractiveThreadsContainer();
    setState({
      activeTab: "threads",
      threadFilter: "all",
      threadSearch: "",
      selectedThreadId: null,
      selectedThreadDetail: null,
      state: { agents: [{ id: "w1", name: "助手1" }], devices: [], controllers: [], tasks: [], threads: [], schedules: [], pending_actions: [], pending_confirms: [], workflow_runs: [] },
    });
    renderThreadsView(container, async () => {});
    await flushTicks(20);
    setState({ activeTab: "home" });
    shouldFail = true;
    notifyThreadsLiveUpdate({ contextIds: ["ctx_new"] });
    const before502 = reqCount;
    setState({ activeTab: "threads" });
    renderThreadsView(container, async () => {});
    await flushTicks(250);
    renderThreadsView(container, async () => {});
    renderThreadsView(container, async () => {});
    await flushTicks(250);
    assert.ok(reqCount - before502 <= 2, `502 后不得紧循环重试，实际新增 ${reqCount - before502} 次`);
    assert.ok(container.innerHTML.includes("data-thread-list-retry"), "空列表失败时必须渲染重试按钮");
    assert.equal(container.innerHTML.includes("暂无任务记录"), false, "失败时不得误显示暂无任务记录");

    // 2) F3/P0-B：默认「全部」Tab 角标始终源自共享关注池（1 待处理 / 120 异常）
    resetThreadsViewState();
    const recent30 = Array.from({ length: 30 }, (_, i) => makeRow(i));
    const attnRows = [
      makeRow(999, { context_id: "ctx_old_pend", states: { "input-required": 1 }, pending_action_count: 1 }),
      ...Array.from({ length: 120 }, (_, i) => makeRow(1000 + i, { context_id: `ctx_fail_${i}`, states: { failed: 1 }, unresolved_failed_count: 1, needs_attention_fail_count: 1 })),
    ];
    api.listThreads = async ({ view = "" } = {}) => ({
      ok: true,
      threads: view === "attention" ? attnRows : recent30,
      next_cursor: null,
      has_more: false,
    });
    setState({ activeTab: "threads", threadFilter: "all", selectedThreadId: null, selectedThreadDetail: null });
    renderThreadsView(container, async () => {});
    await flushTicks(25);
    assert.ok(container.tabBtns.pending.innerHTML.includes(">1<") || container.innerHTML.includes('data-thread-filter="pending"'), "渲染顶部筛选 Tab");
    renderThreadsView(container, async () => {});
    assert.ok(container.innerHTML.match(/data-thread-filter="pending"[\s\S]*?>1</), "默认全部页应显示待处理角标 1");
    assert.ok(container.innerHTML.match(/data-thread-filter="abnormal"[\s\S]*?>120</), "默认全部页应显示异常角标 120");

    // 3) F2：在「全部」下滚后新增追问并切到「待处理」，不能沿用全部页 scrollTop 导致待处理停在旧数据
    container.scrollEl.scrollTop = 600;
    container.scrollEl.dispatch("scroll");
    const newPend = makeRow(2000, { context_id: "ctx_new_pend", states: { "input-required": 1 }, pending_action_count: 1 });
    attnRows.unshift(newPend);
    notifyThreadsLiveUpdate({ contextIds: ["ctx_new_pend"] });
    await flushTicks(200);
    setState({ threadFilter: "pending" });
    renderThreadsView(container, async () => {});
    await flushTicks(30);
    renderThreadsView(container, async () => {});
    assert.ok(container.innerHTML.includes("ctx_new_pend"), "切到待处理后应刷新到最新待处理记录");

    // 4) P0-A：首个摘要请求在途期间到达 SSE，旧响应释放后必须补取一次新数据
    resetThreadsViewState();
    const firstHold = makeDeferred();
    let p0aCalls = 0;
    api.listThreads = ({ view = "" } = {}) => {
      if (view === "attention") return Promise.resolve({ ok: true, threads: [], next_cursor: null, has_more: false });
      p0aCalls += 1;
      if (p0aCalls === 1) return firstHold.promise;
      return Promise.resolve({ ok: true, threads: [makeRow(0, { context_id: "ctx_during", title: "DuringFirstLoad" })], next_cursor: null, has_more: false });
    };
    setState({ activeTab: "threads", threadFilter: "all", selectedThreadId: null, selectedThreadDetail: null });
    renderThreadsView(container, async () => {});
    notifyThreadsLiveUpdate({ contextIds: ["ctx_during"] });
    firstHold.resolve({ ok: true, threads: [makeRow(0, { context_id: "ctx_old", title: "OldFirstLoad" })], next_cursor: null, has_more: false });
    await flushTicks(260);
    renderThreadsView(container, async () => {});
    assert.equal(p0aCalls, 2, "首载期间到达 SSE 应在旧响应释放后补取一次");
    assert.ok(container.innerHTML.includes("DuringFirstLoad"), "补取后首行应为最新任务");

    // 5) F5：别处删除选中线程后，SSE 刷新遇到 404 应清缓存并显示错误框（不保留删除按钮）
    resetThreadsViewState();
    api.listThreads = async () => ({ ok: true, threads: [makeRow(0, { context_id: "ctx_gone" })], next_cursor: null, has_more: false });
    api.getThread = async () => {
      const err = new Error("Thread 不存在");
      err.status = 404;
      err.code = "not_found";
      throw err;
    };
    setState({
      activeTab: "threads",
      threadFilter: "all",
      selectedThreadId: "ctx_gone",
      selectedThreadDetail: { context_id: "ctx_gone", title: "即将被删", from_node: "owner", agents: ["w1"], tasks: [{ id: "tg1", context_id: "ctx_gone", from_node: "owner", to_agent_id: "w1", title: "即将被删", state: "completed", messages: [] }] },
    });
    renderThreadsView(container, async () => {});
    notifyThreadsLiveUpdate({ contextIds: ["ctx_gone"] });
    await flushTicks(30);
    renderThreadsView(container, async () => {});
    assert.equal(store.selectedThreadDetail, null);
    assert.ok(container.innerHTML.includes("tr-detail-error"), "404 后应显示错误框");
    assert.equal(container.innerHTML.includes('data-delete-thread="ctx_gone"'), false, "404 后不得残留删除按钮");

    // 6) F6 & 跨登录单调序号：loadOlderTasks 不被同线程实时详情刷新吞没，且重置后旧在途响应不得覆盖新会话
    resetThreadsViewState();
    const olderHold = makeDeferred();
    let getCall = 0;
    api.listThreads = async () => ({ ok: true, threads: [makeRow(0, { context_id: "ctx_long" })], next_cursor: null, has_more: false });
    api.getThread = (cid, opts = {}) => {
      getCall += 1;
      if (opts?.before_created_at) return olderHold.promise;
      return Promise.resolve({
        ok: true,
        thread: {
          context_id: cid,
          title: "长线程",
          from_node: "owner",
          agents: ["w1"],
          tasks: [
            { id: "t_new", context_id: cid, from_node: "owner", to_agent_id: "w1", title: "新任务", state: "completed", created_at: 2000, updated_at: 2000, messages: [] },
          ],
          pagination: { has_more: true, returned_tasks: 1, total_tasks: 2, next_before_created_at: 1500, next_before_rowid: 5 },
        },
      });
    };
    const fakeLoadOlderBtn = { addEventListener: (ev, fn) => { if (ev === "click") fakeLoadOlderBtn._onClick = fn; } };
    const origQS = container.querySelector.bind(container);
    container.querySelector = (sel) => (sel === "[data-load-older-tasks]" ? fakeLoadOlderBtn : origQS(sel));
    setState({
      activeTab: "threads",
      threadFilter: "all",
      selectedThreadId: "ctx_long",
      selectedThreadDetail: {
        context_id: "ctx_long",
        title: "长线程",
        from_node: "owner",
        agents: ["w1"],
        tasks: [{ id: "t_mid", context_id: "ctx_long", from_node: "owner", to_agent_id: "w1", title: "中段", state: "completed", created_at: 1500, updated_at: 1500, messages: [] }],
        pagination: { has_more: true, returned_tasks: 1, total_tasks: 2, next_before_created_at: 1500, next_before_rowid: 5 },
      },
    });
    renderThreadsView(container, async () => {});
    fakeLoadOlderBtn._onClick?.();
    // 翻页未完成期间同线程到达实时详情刷新（递增 detailReqSeq）
    notifyThreadsLiveUpdate({ contextIds: ["ctx_long"] });
    await flushTicks(20);
    olderHold.resolve({
      ok: true,
      thread: {
        context_id: "ctx_long",
        title: "长线程",
        tasks: [{ id: "t_old", context_id: "ctx_long", from_node: "owner", to_agent_id: "w1", title: "旧任务", state: "completed", created_at: 1000, updated_at: 1000, messages: [] }],
        pagination: { has_more: false, returned_tasks: 1, total_tasks: 2 },
      },
    });
    await flushTicks(20);
    const mergedIds = (store.selectedThreadDetail?.tasks || []).map((t) => t.id);
    assert.ok(mergedIds.includes("t_old") && mergedIds.includes("t_new"), `翻页结果应合并到最新详情上，实际: ${mergedIds.join(",")}`);
    assert.ok(getCall >= 2);

    // 重置会话后，旧会话在途响应绝不因 seq 归零重号覆盖新会话
    const preLogoutRes = makeDeferred();
    const postLoginRes = makeDeferred();
    let authStep = 0;
    api.listThreads = ({ view = "" } = {}) => {
      if (view === "attention") return Promise.resolve({ ok: true, threads: [], next_cursor: null, has_more: false });
      authStep += 1;
      return authStep === 1 ? preLogoutRes.promise : postLoginRes.promise;
    };
    resetThreadsViewState();
    setState({ activeTab: "threads", threadFilter: "all", selectedThreadId: null, selectedThreadDetail: null });
    renderThreadsView(container, async () => {});
    resetThreadsViewState();
    renderThreadsView(container, async () => {});
    postLoginRes.resolve({ ok: true, threads: [makeRow(0, { context_id: "ctx_new_session", title: "NEW_SESSION" })], next_cursor: null, has_more: false });
    await flushTicks(15);
    preLogoutRes.resolve({ ok: true, threads: [makeRow(0, { context_id: "ctx_old_session", title: "OLD_SESSION" })], next_cursor: null, has_more: false });
    await flushTicks(15);
    renderThreadsView(container, async () => {});
    assert.ok(container.innerHTML.includes("NEW_SESSION"));
    assert.equal(container.innerHTML.includes("OLD_SESSION"), false, "切换登录重置后旧会话响应不得重号覆盖新会话");

    // 7) 整窗刷新在途时不允许并发追加旧游标页（防止拼接或 loading 卡死）
    resetThreadsViewState();
    const full300 = Array.from({ length: 300 }, (_, i) => makeRow(i));
    const refreshHold = makeDeferred();
    let winCalls = 0;
    let cursorCalls = 0;
    api.listThreads = ({ view = "", limit = 30, cursor = "" } = {}) => {
      if (view === "attention") return Promise.resolve({ ok: true, threads: [], next_cursor: null, has_more: false });
      if (cursor) {
        cursorCalls += 1;
        return Promise.resolve({ ok: true, threads: [makeRow(300)], next_cursor: null, has_more: false });
      }
      winCalls += 1;
      if (winCalls === 1) return Promise.resolve({ ok: true, threads: full300, next_cursor: "c300", has_more: true });
      return refreshHold.promise;
    };
    setState({ activeTab: "threads", threadFilter: "all", selectedThreadId: null, selectedThreadDetail: null });
    renderThreadsView(container, async () => {});
    await flushTicks(15);
    // 升窗到 300 后触发整窗刷新并在途点击追加，应忽略并发游标请求
    for (let next = 60; next <= 300; next += 30) {
      renderThreadsView(container, async () => {});
      const moreBtn = container.loadMoreBtns.find((b) => b.getAttribute("data-thread-load-more") === "all");
      moreBtn?.dispatch("click");
      await flushTicks(5);
    }
    notifyThreadsLiveUpdate({ contextIds: ["ctx_fix_0"] });
    await flushTicks(180);
    assert.equal(cursorCalls, 0);
    refreshHold.resolve({ ok: true, threads: full300, next_cursor: "c300", has_more: true });
    await flushTicks(15);
  } finally {
    api.listThreads = origListThreads;
    api.getThread = origGetThread;
    globalThis.CSS = origCss;
    globalThis.document = origDoc;
    resetThreadsViewState();
  }
});

test("#228 P0 复审回归: F7（事件子任务/重试不误标定时、真正混合与跨页详情）与 P0-D（自动化分组状态措辞）", async () => {
  const hub = await startIsolatedHub("ah-228-f7-");
  try {
    hub.rt.store.createAgent({ id: "lead", name: "总管", role: "leader", kind: "agent" });
    hub.rt.store.createAgent({ id: "w1", name: "执行器1", role: "worker", kind: "agent" });
    const db = hub.rt.store.db;
    const now = Date.now();

    // 1) 事件触发 Coordinator + 子任务继承 schedule_id -> 仅「事件」
    const c1 = await hub.req("/api/v1/schedules", {
      method: "POST",
      body: { id: "evt-coord", name: "事件编排", task_template: { trigger: { type: "event", debounce_sec: 0 }, to: "lead", input_text: "处理事件" } },
    });
    assert.equal(c1.status, 201);
    inTx(db, () => {
      seedRawTask(db, { id: "ec_root", context_id: "ctx_ec", from_node: "hub:event", to_agent_id: "lead", title: "事件根", source: "hub_event", schedule_id: "evt-coord", created_at: now - 4000, updated_at: now - 4000 });
      seedRawTask(db, { id: "ec_sub", context_id: "ctx_ec", parent_task_id: "ec_root", from_node: "lead", to_agent_id: "w1", title: "事件子任务", source: "direct", schedule_id: "evt-coord", created_at: now - 3000, updated_at: now - 3000 });
    });

    // 2) 事件触发 Workflow + 机主重试继承 schedule_id（含跨页仅取最新 1 条）-> 仅「事件」
    const c2 = await hub.req("/api/v1/schedules", {
      method: "POST",
      body: { id: "evt-flow", name: "事件流程", task_template: { trigger: { type: "event", debounce_sec: 0 }, steps: [{ agents: ["w1"] }], input_text: "跑流程" } },
    });
    assert.equal(c2.status, 201);
    inTx(db, () => {
      seedRawTask(db, { id: "ef_step", context_id: "ctx_ef", from_node: "hub:event", to_agent_id: "w1", run_id: "run_ef", step_index: 0, title: "失败步骤", state: "failed", source: "workflow", schedule_id: "evt-flow", created_at: now - 4000, updated_at: now - 4000 });
      seedRawTask(db, { id: "ef_retry", context_id: "ctx_ef", parent_task_id: "ef_step", from_node: "owner", to_agent_id: "w1", run_id: "run_ef", step_index: 0, title: "重试步骤", state: "completed", source: "workflow", schedule_id: "evt-flow", created_at: now - 1000, updated_at: now - 1000 });
    });

    // 3) 真正混合线程：同线程同时含 cron 与 event -> 「定时」「事件」并存
    inTx(db, () => {
      seedRawTask(db, { id: "mx_cron", context_id: "ctx_mix_ce", from_node: "hub:cron", to_agent_id: "w1", title: "定时任务", source: "hub_cron", schedule_id: "sch_c", created_at: now - 2000, updated_at: now - 2000 });
      seedRawTask(db, { id: "mx_evt", context_id: "ctx_mix_ce", from_node: "hub:event", to_agent_id: "w1", title: "事件任务", source: "hub_event", schedule_id: "evt-flow", created_at: now - 1000, updated_at: now - 1000 });
    });

    const list = await hub.req("/api/v1/threads?summary=1");
    assert.equal(list.status, 200);
    const byCtx = new Map(list.data.threads.map((t) => [t.context_id, t]));
    assert.deepEqual(buildThreadListItem(byCtx.get("ctx_ec")).originBadges, ["事件"], "事件子任务不得误标定时");
    assert.equal(byCtx.get("ctx_ec").is_cron, false);
    assert.deepEqual(buildThreadListItem(byCtx.get("ctx_ef")).originBadges, ["事件"], "事件重试不得误标定时");
    assert.equal(byCtx.get("ctx_ef").is_cron, false);
    assert.deepEqual(buildThreadListItem(byCtx.get("ctx_mix_ce")).originBadges, ["定时", "事件"], "真正混合线程必须保留两个来源标签");

    // 跨页详情：只取最新 1 条 ef_retry 时，origin_kind 仍精确解析为 event，绝不渲染「定时」
    const page1 = await hub.req("/api/v1/threads/ctx_ef?limit=1");
    assert.equal(page1.status, 200);
    assert.equal(page1.data.thread.tasks.length, 1);
    assert.equal(page1.data.thread.tasks[0].id, "ef_retry");
    assert.equal(page1.data.thread.tasks[0].origin_kind, "event");

    // P0-D：自动化分组头不得把 attention/missed 标成「执行失败」
    const { renderSchedulesView } = await import("../src/web/views/schedules.js");
    const host = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
    setState({
      scheduleFilter: "all",
      scheduleSearch: "",
      state: {
        agents: [{ id: "w1", name: "执行器1", role: "worker", enabled: true }],
        devices: [],
        schedules: [
          { id: "s_attn", agent_id: "__hub__", driver: "hub", name: "待介入任务", enabled: true, health: "attention", task_template: { steps: [{ agents: ["w1"] }] } },
          { id: "s_miss", agent_id: "__hub__", driver: "hub", name: "超时任务", enabled: true, health: "missed", task_template: { steps: [{ agents: ["w1"] }] } },
          { id: "s_fail", agent_id: "__hub__", driver: "hub", name: "失败任务", enabled: true, health: "failing", task_template: { steps: [{ agents: ["w1"] }] } },
        ],
      },
    });
    renderSchedulesView(host, async () => {});
    assert.ok(host.innerHTML.includes("1 项执行失败"));
    assert.ok(host.innerHTML.includes("1 项超时未报"));
    assert.ok(host.innerHTML.includes("1 项待介入"));
    assert.equal(host.innerHTML.includes("3 项执行失败"), false);
  } finally {
    await hub.close();
  }
});

test("#228 P0 二轮复核回归: F6 按深度统一重取（M1-M4/>2000/防饥饿/翻页失败保留）、C1 跨页重拉、C2 续读后角标刷新与两项 P3", async () => {
  const origListThreads = api.listThreads;
  const origGetThread = api.getThread;
  const origCss = globalThis.CSS;
  const origDoc = globalThis.document;
  globalThis.CSS = globalThis.CSS || { escape: (s) => String(s) };
  globalThis.document = globalThis.document || { getElementById: () => null };

  const makeTasks = (total, extra = {}) =>
    Array.from({ length: total }, (_, i) => ({
      id: `T${i}`,
      context_id: extra.context_id || "ctx_depth",
      from_node: "owner",
      to_agent_id: "w1",
      title: `任务 ${i}`,
      state: extra.stateMap?.get?.(`T${i}`) || "completed",
      created_at: 1_760_000_000_000 + i * 100,
      updated_at: 1_760_000_000_000 + i * 100,
      messages: [],
    }));

  const serveThreadPage = (tasks, { limit = 1000, before_created_at = null, before_rowid = null } = {}, cid = "ctx_depth") => {
    const safeLimit = Math.min(Math.max(Number(limit) || 1000, 1), 1000);
    let endIdx = tasks.length;
    if (before_created_at !== null && before_created_at !== undefined && before_created_at !== "") {
      const bc = Number(before_created_at);
      const br = before_rowid !== null && before_rowid !== undefined ? Number(before_rowid) : Infinity;
      endIdx = tasks.filter((t, idx) => t.created_at < bc || (t.created_at === bc && idx < br)).length;
    }
    const startIdx = Math.max(0, endIdx - safeLimit);
    const slice = tasks.slice(startIdx, endIdx);
    const hasMore = startIdx > 0;
    const oldest = slice[0];
    return {
      ok: true,
      thread: {
        context_id: cid,
        title: "深度测试线程",
        from_node: "owner",
        agents: ["w1"],
        tasks: slice,
        pagination: {
          total_tasks: tasks.length,
          returned_tasks: slice.length,
          has_more: hasMore,
          next_before_created_at: hasMore && oldest ? oldest.created_at : null,
          next_before_rowid: hasMore ? startIdx : null,
        },
      },
    };
  };

  try {
    const container = createInteractiveThreadsContainer();
    const fakeLoadOlderBtn = { addEventListener: (ev, fn) => { if (ev === "click") fakeLoadOlderBtn._onClick = fn; } };
    const fakeRetryBtn = { addEventListener: (ev, fn) => { if (ev === "click") fakeRetryBtn._onClick = fn; } };
    const origQS = container.querySelector.bind(container);
    container.querySelector = (sel) => {
      if (sel === "[data-load-older-tasks]") return fakeLoadOlderBtn;
      if (sel === "[data-thread-list-retry]") return fakeRetryBtn;
      return origQS(sel);
    };
    const origScrollQS = container.scrollEl.querySelector.bind(container.scrollEl);
    container.scrollEl.querySelector = (sel) => (sel === "[data-thread-list-retry]" ? fakeRetryBtn : origScrollQS(sel));

    const mkSummaryRow = (cid, extra = {}) => ({
      context_id: cid,
      title: cid,
      from_node: "owner",
      agents: ["w1"],
      states: { completed: 1 },
      task_count: 1,
      pending_action_count: 0,
      unresolved_failed_count: 0,
      updated_at: 1_760_000_000_000,
      ...extra,
    });

    // 1) F6：M1（翻页延迟+并发新任务）、M2（头页延迟+在途点翻页）、M3（翻页后完成事件）、高频合并防饥饿、>2000 全量 ID 完整性
    resetThreadsViewState();
    let dbTasks = makeTasks(1150);
    let delayOlder = null;
    let delayHead = null;
    let headHits = 0;
    let failOlderOnce = false;
    api.listThreads = async () => ({ ok: true, threads: [mkSummaryRow("ctx_depth")], next_cursor: null, has_more: false });
    api.getThread = async (cid, opts = {}) => {
      if (opts?.before_created_at !== undefined && opts?.before_created_at !== null) {
        if (failOlderOnce) {
          failOlderOnce = false;
          const err = new Error("bad gateway");
          err.status = 502;
          throw err;
        }
        if (delayOlder) await delayOlder.promise;
        return serveThreadPage(dbTasks, opts, cid);
      }
      headHits += 1;
      if (delayHead) await delayHead.promise;
      return serveThreadPage(dbTasks, { limit: 1000 }, cid);
    };

    setState({
      activeTab: "threads",
      threadFilter: "all",
      threadSearch: "",
      selectedThreadId: "ctx_depth",
      selectedThreadDetail: null,
      state: { agents: [{ id: "w1", name: "助手1" }], devices: [], controllers: [], tasks: [], threads: [], schedules: [], pending_actions: [], pending_confirms: [], workflow_runs: [] },
    });
    renderThreadsView(container, async () => {});
    await flushTicks(25);
    assert.equal(headHits, 1, "未翻页首次打开仅 1 次请求");
    assert.equal(store.selectedThreadDetail?.tasks?.length, 1000);

    // M1：翻页在途时到达新任务 SSE + 密集连发 5 次，合并为 1 次补取且无缺口
    delayOlder = makeDeferred();
    renderThreadsView(container, async () => {});
    fakeLoadOlderBtn._onClick();
    await flushTicks(10);
    dbTasks.push({
      id: "T_NEW_M1",
      context_id: "ctx_depth",
      from_node: "owner",
      to_agent_id: "w1",
      title: "新任务 M1",
      state: "working",
      created_at: 1_760_000_200_000,
      updated_at: 1_760_000_200_000,
      messages: [],
    });
    const hitsBeforeBurst = headHits;
    for (let k = 0; k < 5; k++) notifyThreadsLiveUpdate({ contextIds: ["ctx_depth"] });
    delayOlder.resolve();
    delayOlder = null;
    await flushTicks(40);
    assert.equal(headHits - hitsBeforeBurst, 1, "高频事件在途合并应只补跑 1 轮（防饥饿）");
    const m1Ids = new Set(store.selectedThreadDetail.tasks.map((t) => t.id));
    assert.equal(m1Ids.size, 1101, "按总量正增量（+1）顺延深度保住最早已读节点 T50");
    assert.ok(m1Ids.has("T_NEW_M1"));
    assert.ok(m1Ids.has("T50"), "应连续包含 T50..T1149 + T_NEW_M1，无缺口");

    // 翻页失败：保留当前 1101 条可读详情（不截断回 1000，不自动重试风暴）
    failOlderOnce = true;
    const hitsBeforeFail = headHits;
    renderThreadsView(container, async () => {});
    fakeLoadOlderBtn._onClick();
    await flushTicks(40);
    assert.equal(store.selectedThreadDetail.tasks.length, 1101, "翻页 502 应保留已加载 1101 条");
    assert.equal(headHits - hitsBeforeFail, 1, "翻页失败不应触发重试风暴");

    // M2：头页在途时点击翻页，结束后自动补至 1200 且无缺口
    delayHead = makeDeferred();
    notifyThreadsLiveUpdate({ contextIds: ["ctx_depth"] });
    await flushTicks(10);
    fakeLoadOlderBtn._onClick();
    delayHead.resolve();
    delayHead = null;
    await flushTicks(50);
    const m2Ids = new Set(store.selectedThreadDetail.tasks.map((t) => t.id));
    assert.equal(m2Ids.size, 1151, "全部补齐至 has_more=false");
    assert.equal(store.selectedThreadDetail.pagination.has_more, false);
    for (let i = 0; i < 1150; i++) assert.ok(m2Ids.has(`T${i}`), `缺少 T${i}`);
    assert.ok(m2Ids.has("T_NEW_M1"));

    // M3：翻页完成后同线程任务完成事件到来，不回退到 1000 且状态更新
    dbTasks[dbTasks.length - 1] = { ...dbTasks[dbTasks.length - 1], state: "completed" };
    notifyThreadsLiveUpdate({ contextIds: ["ctx_depth"] });
    await flushTicks(40);
    assert.equal(store.selectedThreadDetail.tasks.length, 1151);
    assert.equal(store.selectedThreadDetail.tasks.find((t) => t.id === "T_NEW_M1")?.state, "completed");

    // >2000 深度翻页验证：2150 条翻到 has_more=false，精确校验全量 ID 集合
    resetThreadsViewState();
    dbTasks = makeTasks(2150, { context_id: "ctx_2150" });
    setState({ activeTab: "threads", selectedThreadId: "ctx_2150", selectedThreadDetail: null });
    renderThreadsView(container, async () => {});
    await flushTicks(25);
    let clicks = 0;
    while (store.selectedThreadDetail?.pagination?.has_more && clicks < 20) {
      renderThreadsView(container, async () => {});
      fakeLoadOlderBtn._onClick();
      await flushTicks(25);
      clicks += 1;
    }
    const ids2150 = new Set(store.selectedThreadDetail.tasks.map((t) => t.id));
    assert.equal(store.selectedThreadDetail.pagination.has_more, false);
    assert.equal(ids2150.size, 2150);
    for (let i = 0; i < 2150; i++) assert.ok(ids2150.has(`T${i}`), `>2000 深度缺少 T${i}`);

    // 2) C1：离开任务记录页期间状态变化，返回时重拉详情
    resetThreadsViewState();
    let curTaskState = "working";
    let c1DetailHits = 0;
    api.listThreads = async () => ({ ok: true, threads: [mkSummaryRow("ctx_c1")], next_cursor: null, has_more: false });
    api.getThread = async () => {
      c1DetailHits += 1;
      return {
        ok: true,
        thread: {
          context_id: "ctx_c1",
          title: "被观察线程",
          from_node: "owner",
          agents: ["w1"],
          tasks: [{ id: "tc1", context_id: "ctx_c1", from_node: "owner", to_agent_id: "w1", title: "被观察线程", state: curTaskState, messages: [] }],
        },
      };
    };
    setState({ activeTab: "threads", selectedThreadId: "ctx_c1", selectedThreadDetail: null });
    renderThreadsView(container, async () => {});
    await flushTicks(20);
    assert.equal(store.selectedThreadDetail.tasks[0].state, "working");
    const hitsBeforeLeave = c1DetailHits;
    setState({ activeTab: "home" });
    curTaskState = "input-required";
    notifyThreadsLiveUpdate({ contextIds: ["ctx_c1"] });
    setState({ activeTab: "threads" });
    renderThreadsView(container, async () => {}, { reentered: true });
    await flushTicks(25);
    assert.equal(c1DetailHits - hitsBeforeLeave, 1, "返回任务记录页应重新拉取选中线程详情");
    assert.equal(store.selectedThreadDetail.tasks[0].state, "input-required");

    // 3) C2：在关注 Tab 续读第二批后回到「全部」页，新增待回复仍重取首批并更新角标为非精确值
    resetThreadsViewState();
    const failPool = Array.from({ length: 1100 }, (_, i) =>
      mkSummaryRow(`cf_${i}`, { states: { failed: 1 }, unresolved_failed_count: 1, needs_attention_fail_count: 1, updated_at: 1_760_000_000_000 - i })
    );
    let hasNewAsk = false;
    api.listThreads = async ({ view = "", cursor = "" } = {}) => {
      if (view === "attention") {
        const pool = hasNewAsk
          ? [mkSummaryRow("c_new_ask", { states: { "input-required": 1 }, pending_action_count: 1, updated_at: 1_760_000_500_000 }), ...failPool]
          : failPool;
        if (!cursor) {
          return { ok: true, threads: pool.slice(0, 1000), next_cursor: "p2", has_more: true };
        }
        return { ok: true, threads: pool.slice(1000), next_cursor: null, has_more: false };
      }
      return {
        ok: true,
        threads: hasNewAsk ? [mkSummaryRow("c_new_ask", { states: { "input-required": 1 }, pending_action_count: 1 })] : [mkSummaryRow("cf_0")],
        next_cursor: null,
        has_more: false,
      };
    };
    setState({ activeTab: "threads", threadFilter: "abnormal", selectedThreadId: null, selectedThreadDetail: null });
    renderThreadsView(container, async () => {});
    await flushTicks(20);
    renderThreadsView(container, async () => {});
    container.loadMoreBtns.find((b) => b.getAttribute("data-thread-load-more") === "attention")?.dispatch("click");
    await flushTicks(25);
    setState({ threadFilter: "all" });
    renderThreadsView(container, async () => {});
    await flushTicks(20);
    hasNewAsk = true;
    notifyThreadsLiveUpdate({ contextIds: ["c_new_ask"] });
    await flushTicks(220);
    renderThreadsView(container, async () => {});
    assert.ok(container.innerHTML.match(/data-thread-filter="pending"[\s\S]*?>1\+</), "续读后回全部页新增待回复应显示非精确角标 1+");
    assert.ok(container.innerHTML.match(/data-thread-filter="abnormal"[\s\S]*?>999\+</), "续读后回全部页异常角标应刷新为 999+");

    // 4) P3 #1：502 后点「重试加载」同时恢复列表和关注池角标
    resetThreadsViewState();
    let fail502 = true;
    let attnRetryCalls = 0;
    api.listThreads = async ({ view = "" } = {}) => {
      if (view === "attention") attnRetryCalls += 1;
      if (fail502) {
        const err = new Error("bad gateway");
        err.status = 502;
        throw err;
      }
      return {
        ok: true,
        threads: view === "attention" ? [mkSummaryRow("c_p", { states: { "input-required": 1 }, pending_action_count: 1 })] : [mkSummaryRow("c_p")],
        next_cursor: null,
        has_more: false,
      };
    };
    setState({ activeTab: "threads", threadFilter: "all", selectedThreadId: null, selectedThreadDetail: null });
    renderThreadsView(container, async () => {});
    await flushTicks(20);
    assert.equal(attnRetryCalls, 1);
    fail502 = false;
    renderThreadsView(container, async () => {});
    fakeRetryBtn._onClick?.();
    await flushTicks(30);
    renderThreadsView(container, async () => {});
    assert.equal(attnRetryCalls, 2, "重试加载应同时重拉关注池");
    assert.ok(container.innerHTML.match(/data-thread-filter="pending"[\s\S]*?>1</), "重试后角标应恢复为 1");

    // 5) P3 #2：「助手自己管理」与设备子分组复用 renderGroupHealthPills，不再笼统写「项异常」
    const { renderSchedulesView } = await import("../src/web/views/schedules.js");
    const host = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
    setState({
      scheduleFilter: "all",
      scheduleSearch: "",
      state: {
        agents: [{ id: "w_dev", name: "设备助手", device_id: "d1", device_name: "Mac1", role: "worker", enabled: true }],
        devices: [{ id: "d1", name: "Mac1", enabled: true, online: true }],
        schedules: [
          { id: "e_fail", agent_id: "w_dev", driver: "edge", name: "自管失败", enabled: true, health: "failing" },
          { id: "e_miss", agent_id: "w_dev", driver: "edge", name: "自管超时", enabled: true, health: "missed" },
          { id: "e_attn", agent_id: "w_dev", driver: "edge", name: "自管待介入", enabled: true, health: "attention" },
        ],
      },
    });
    renderSchedulesView(host, async () => {});
    assert.equal(host.innerHTML.includes("项异常"), false, "自管分组与设备子分组不应再写笼统的「项异常」");
    assert.ok(host.innerHTML.includes("1 项执行失败"));
    assert.ok(host.innerHTML.includes("1 项超时未报"));
    assert.ok(host.innerHTML.includes("1 项待介入"));
  } finally {
    api.listThreads = origListThreads;
    api.getThread = origGetThread;
    globalThis.CSS = origCss;
    globalThis.document = origDoc;
    resetThreadsViewState();
  }
});

test("#228 P0 三轮复核回归: 窄屏设备卡头 flex、在途重入补刷、关注首载 502 恢复、跨页空草稿保护、翻页正增量保底与逾期提醒文案", async () => {
  // 1) 窄屏（<=640px）设备卡头纵向布局下必须重置 flex-basis，避免高度暴涨
  const css = fs.readFileSync(path.resolve("src/web/styles.css"), "utf8");
  const mobile640Match = /@media\s*\(max-width:\s*640px\)\s*\{[\s\S]*?\.device-node-head\s*>\s*\.device-node-toggle\s*\{\s*flex:\s*0\s+0\s+auto;\s*\}/.exec(css);
  assert.ok(mobile640Match, "640px 媒体查询内必须重置 .device-node-head > .device-node-toggle { flex: 0 0 auto; }");

  const origListThreads = api.listThreads;
  const origGetThread = api.getThread;
  const origCss = globalThis.CSS;
  const origDoc = globalThis.document;
  globalThis.CSS = globalThis.CSS || { escape: (s) => String(s) };
  globalThis.document = globalThis.document || { getElementById: () => null };

  const mkSummaryRow = (cid, extra = {}) => ({
    context_id: cid,
    title: cid,
    from_node: "owner",
    agents: ["w1"],
    states: { completed: 1 },
    task_count: 1,
    pending_action_count: 0,
    unresolved_failed_count: 0,
    updated_at: 1_760_000_000_000,
    ...extra,
  });
  const makeTasks = (total, cid = "ctx_delta") =>
    Array.from({ length: total }, (_, i) => ({
      id: `T${i}`,
      context_id: cid,
      from_node: "owner",
      to_agent_id: "w1",
      title: `任务 ${i}`,
      state: "completed",
      created_at: 1_760_000_000_000 + i * 100,
      updated_at: 1_760_000_000_000 + i * 100,
      messages: [],
    }));
  const servePage = (tasks, { limit = 1000, before_created_at = null, before_rowid = null } = {}, cid = "ctx_delta") => {
    const safeLimit = Math.min(Math.max(Number(limit) || 1000, 1), 1000);
    let endIdx = tasks.length;
    if (before_created_at !== null && before_created_at !== undefined && before_created_at !== "") {
      const bc = Number(before_created_at);
      const br = before_rowid !== null && before_rowid !== undefined ? Number(before_rowid) : Infinity;
      endIdx = tasks.filter((t, idx) => t.created_at < bc || (t.created_at === bc && idx < br)).length;
    }
    const startIdx = Math.max(0, endIdx - safeLimit);
    const slice = tasks.slice(startIdx, endIdx);
    const hasMore = startIdx > 0;
    const oldest = slice[0];
    return {
      ok: true,
      thread: {
        context_id: cid,
        title: cid,
        from_node: "owner",
        agents: ["w1"],
        tasks: slice,
        pagination: {
          total_tasks: tasks.length,
          returned_tasks: slice.length,
          has_more: hasMore,
          next_before_created_at: hasMore && oldest ? oldest.created_at : null,
          next_before_rowid: hasMore ? startIdx : null,
        },
      },
    };
  };

  try {
    const container = createInteractiveThreadsContainer();
    const fakeLoadOlderBtn = { addEventListener: (ev, fn) => { if (ev === "click") fakeLoadOlderBtn._onClick = fn; } };
    const origQS = container.querySelector.bind(container);
    container.querySelector = (sel) => (sel === "[data-load-older-tasks]" ? fakeLoadOlderBtn : origQS(sel));

    // 2) 在途返回（reentered）复用 dirty 合并补核对一次
    resetThreadsViewState();
    const hold = makeDeferred();
    let detailCalls = 0;
    let stateVal = "working";
    api.listThreads = async () => ({ ok: true, threads: [mkSummaryRow("ctx_inflight")], next_cursor: null, has_more: false });
    api.getThread = async () => {
      detailCalls += 1;
      const snap = stateVal;
      if (detailCalls === 2) await hold.promise;
      return {
        ok: true,
        thread: {
          context_id: "ctx_inflight",
          title: "慢详情线程",
          from_node: "owner",
          agents: ["w1"],
          tasks: [{ id: "ti1", context_id: "ctx_inflight", from_node: "owner", to_agent_id: "w1", title: "慢详情", state: snap, messages: [] }],
        },
      };
    };
    setState({
      activeTab: "threads",
      threadFilter: "all",
      threadSearch: "",
      selectedThreadId: "ctx_inflight",
      selectedThreadDetail: null,
      state: { agents: [{ id: "w1", name: "助手1" }], devices: [], controllers: [], tasks: [], threads: [], schedules: [], pending_actions: [], pending_confirms: [], workflow_runs: [] },
    });
    renderThreadsView(container, async () => {});
    await flushTicks(20);
    assert.equal(detailCalls, 1);
    notifyThreadsLiveUpdate({ contextIds: ["ctx_inflight"] });
    await flushTicks(10);
    assert.equal(detailCalls, 2);
    setState({ activeTab: "home" });
    stateVal = "input-required";
    setState({ activeTab: "threads" });
    renderThreadsView(container, async () => {}, { reentered: true });
    hold.resolve();
    await flushTicks(35);
    assert.equal(detailCalls, 3, "旧请求在途期间返回任务记录页必须补发 1 次核对");
    assert.equal(store.selectedThreadDetail?.tasks?.[0]?.state, "input-required");

    // 4) 关注池首载 502 后停在「全部」页：普通重绘不自旋，下一相关事件或重新进入可恢复
    resetThreadsViewState();
    let attnFails = true;
    let attnCalls = 0;
    api.listThreads = async ({ view = "" } = {}) => {
      if (view === "attention") {
        attnCalls += 1;
        if (attnFails) {
          const err = new Error("bad gateway");
          err.status = 502;
          throw err;
        }
        return { ok: true, threads: [mkSummaryRow("ctx_p", { states: { "input-required": 1 }, pending_action_count: 1 })], next_cursor: null, has_more: false };
      }
      return { ok: true, threads: [mkSummaryRow("ctx_p")], next_cursor: null, has_more: false };
    };
    setState({ activeTab: "threads", threadFilter: "all", selectedThreadId: null, selectedThreadDetail: null });
    renderThreadsView(container, async () => {});
    await flushTicks(25);
    renderThreadsView(container, async () => {});
    await flushTicks(25);
    assert.equal(attnCalls, 1, "首载 502 后普通重渲染不得重试风暴");
    attnFails = false;
    notifyThreadsLiveUpdate({ contextIds: ["ctx_p"] });
    await flushTicks(220);
    renderThreadsView(container, async () => {});
    assert.equal(attnCalls, 2, "下一个相关事件到来应恢复重试 1 次");
    assert.ok(container.innerHTML.match(/data-thread-filter="pending"[\s\S]*?>1</), "恢复后全部页角标应显示 1");

    // 仍失败时重新进入任务记录页也能再试一次
    resetThreadsViewState();
    attnFails = true;
    attnCalls = 0;
    renderThreadsView(container, async () => {});
    await flushTicks(25);
    assert.equal(attnCalls, 1);
    attnFails = false;
    setState({ activeTab: "home" });
    setState({ activeTab: "threads" });
    renderThreadsView(container, async () => {}, { reentered: true });
    await flushTicks(25);
    assert.equal(attnCalls, 2, "重新进入任务记录页应重试关注首载 1 次");

    // 5) 跨页返回时不采集非 .thread-layout（首页）里的同任务空回复框草稿
    resetThreadsViewState();
    api.listThreads = async () => ({ ok: true, threads: [mkSummaryRow("ctx_da"), mkSummaryRow("ctx_db")], next_cursor: null, has_more: false });
    api.getThread = async (cid) => ({
      ok: true,
      thread: {
        context_id: cid,
        title: cid,
        from_node: "owner",
        agents: ["w1"],
        tasks: [{ id: `task_${cid}`, context_id: cid, from_node: "owner", to_agent_id: "w1", title: cid, state: "input-required", messages: [] }],
      },
    });
    setState({ activeTab: "threads", threadFilter: "all", selectedThreadId: "ctx_da", selectedThreadDetail: null });
    renderThreadsView(container, async () => {});
    await flushTicks(15);
    renderThreadsView(container, async () => {});
    const draftA = container.replyInputs.get("task_ctx_da");
    assert.ok(draftA);
    draftA.value = "跨首页保留草稿";
    draftA.dispatch("input");
    setState({ selectedThreadId: "ctx_db", selectedThreadDetail: null });
    renderThreadsView(container, async () => {});
    await flushTicks(15);
    // 模拟从首页切回时容器内仍是首页 DOM（无 .thread-layout，但有同任务空回复框）
    container.innerHTML = `<div class="hm-page"><form data-reply-form="task_ctx_da"><input name="reply" value=""></form></div>`;
    renderThreadsView(container, async () => {}, { reentered: true });
    await flushTicks(15);
    setState({ selectedThreadId: "ctx_da", selectedThreadDetail: null });
    renderThreadsView(container, async () => {});
    await flushTicks(15);
    renderThreadsView(container, async () => {});
    assert.equal(container.replyInputs.get("task_ctx_da")?.value, "跨首页保留草稿", "不得被首页同任务空回复框覆盖草稿");

    // 6) 翻页后按总量正增量顺延深度保住最早节点，并发翻页不双计，删任务不追旧 ID，未翻页仍仅 1 次请求
    resetThreadsViewState();
    let dbTasks = makeTasks(1150);
    let headHits = 0;
    let delayHead = null;
    api.listThreads = async () => ({ ok: true, threads: [mkSummaryRow("ctx_delta")], next_cursor: null, has_more: false });
    api.getThread = async (cid, opts = {}) => {
      if (opts?.before_created_at !== undefined && opts?.before_created_at !== null) {
        return servePage(dbTasks, opts, cid);
      }
      headHits += 1;
      if (delayHead) await delayHead.promise;
      return servePage(dbTasks, { limit: 1000 }, cid);
    };
    setState({ activeTab: "threads", threadFilter: "all", selectedThreadId: "ctx_delta", selectedThreadDetail: null });
    renderThreadsView(container, async () => {});
    await flushTicks(25);
    assert.equal(headHits, 1, "未翻页打开仅发 1 次请求");
    // 翻 1 页 -> 1100 条（最早 T50）
    renderThreadsView(container, async () => {});
    fakeLoadOlderBtn._onClick();
    await flushTicks(30);
    assert.equal(store.selectedThreadDetail.tasks.length, 1100);
    assert.equal(store.selectedThreadDetail.tasks[0].id, "T50");
    // 新增 3 条 -> 总量 1153，深度顺延至 1103，最早仍为 T50
    for (let i = 0; i < 3; i++) {
      dbTasks.push({
        id: `T_NEW_${i}`,
        context_id: "ctx_delta",
        from_node: "owner",
        to_agent_id: "w1",
        title: `新任务 ${i}`,
        state: "completed",
        created_at: 1_760_000_200_000 + i * 100,
        updated_at: 1_760_000_200_000 + i * 100,
        messages: [],
      });
    }
    notifyThreadsLiveUpdate({ contextIds: ["ctx_delta"] });
    await flushTicks(30);
    assert.equal(store.selectedThreadDetail.tasks.length, 1103);
    assert.equal(store.selectedThreadDetail.tasks[0].id, "T50", "新增 3 条后最早已读节点 T50 应保留在页内");
    // 删除 1 条 -> 总量减为 1152，不追旧 ID，条数保持 1103
    dbTasks.pop();
    notifyThreadsLiveUpdate({ contextIds: ["ctx_delta"] });
    await flushTicks(30);
    assert.equal(store.selectedThreadDetail.tasks.length, 1103);
    // 并发：头页在途期间点翻页 + 新增 1 条（总 1153），深度 1103 + 100(点击) + 1(正增量) = 1204 -> 全量 1153 无双计
    delayHead = makeDeferred();
    dbTasks.push({
      id: "T_CONC",
      context_id: "ctx_delta",
      from_node: "owner",
      to_agent_id: "w1",
      title: "并发任务",
      state: "completed",
      created_at: 1_760_000_300_000,
      updated_at: 1_760_000_300_000,
      messages: [],
    });
    notifyThreadsLiveUpdate({ contextIds: ["ctx_delta"] });
    await flushTicks(10);
    fakeLoadOlderBtn._onClick();
    delayHead.resolve();
    delayHead = null;
    await flushTicks(40);
    assert.equal(store.selectedThreadDetail.tasks.length, 1153);
    assert.equal(store.selectedThreadDetail.pagination.has_more, false);
  } finally {
    api.listThreads = origListThreads;
    api.getThread = origGetThread;
    globalThis.CSS = origCss;
    globalThis.document = origDoc;
    resetThreadsViewState();
  }
});

test("#228 P0 四轮回归: D1（loadingMore 在途事件保点击/历史提示）、D2（重置清搜索不伤深链）、D3（默认详情首载在途 SSE 与改选防覆盖）", async () => {
  const origListThreads = api.listThreads;
  const origGetThread = api.getThread;
  const origCss = globalThis.CSS;
  const origDoc = globalThis.document;
  globalThis.CSS = globalThis.CSS || { escape: (s) => String(s) };
  globalThis.document = globalThis.document || { getElementById: () => null };

  const mkRow = (i, extra = {}) => ({
    context_id: `ctx_d_${i}`,
    title: `记录 ${i}`,
    from_node: "owner",
    agents: ["w1"],
    states: { completed: 1 },
    task_count: 1,
    pending_action_count: 0,
    unresolved_failed_count: 0,
    updated_at: 1_760_000_000_000 - i * 1000,
    ...extra,
  });

  try {
    const container = createInteractiveThreadsContainer();
    setState({
      activeTab: "threads",
      threadFilter: "all",
      threadSearch: "",
      selectedThreadId: null,
      selectedThreadDetail: null,
      state: { agents: [{ id: "w1", name: "助手1" }], devices: [], controllers: [], tasks: [], threads: [], schedules: [], pending_actions: [], pending_confirms: [], workflow_runs: [] },
    });

    // D1a: 30→60 整窗加载更多在途来事件，不回退到 limit=30，最终保持 60 条并补刷
    resetThreadsViewState();
    const rows80 = Array.from({ length: 80 }, (_, i) => mkRow(i));
    const hold60 = makeDeferred();
    const d1aCalls = [];
    let held60 = false;
    api.listThreads = async ({ view = "", limit = 30, cursor = "" } = {}) => {
      if (view === "attention") return { ok: true, threads: [], next_cursor: null, has_more: false };
      d1aCalls.push({ limit, cursor });
      if (limit === 60 && !held60) {
        held60 = true;
        await hold60.promise;
      }
      return { ok: true, threads: rows80.slice(0, limit), next_cursor: limit < rows80.length ? String(limit) : null, has_more: limit < rows80.length };
    };
    api.getThread = async (cid) => ({ ok: true, thread: { context_id: cid, title: cid, from_node: "owner", agents: ["w1"], tasks: [] } });
    renderThreadsView(container, async () => {});
    await flushTicks(20);
    renderThreadsView(container, async () => {});
    assert.equal(container.selectBtns.length, 30);
    container.loadMoreBtns.find((b) => b.getAttribute("data-thread-load-more") === "all")?.dispatch("click");
    await flushTicks(10);
    notifyThreadsLiveUpdate({ contextIds: ["ctx_new_other"] });
    await flushTicks(200);
    assert.deepEqual(d1aCalls, [{ limit: 30, cursor: "" }, { limit: 60, cursor: "" }], "加载更多在途不得发出 limit=30 覆盖点击");
    hold60.resolve();
    await flushTicks(220);
    renderThreadsView(container, async () => {});
    assert.equal(container.selectBtns.length, 60, "在途事件补刷后应保持 60 条");
    assert.deepEqual(d1aCalls, [{ limit: 30, cursor: "" }, { limit: 60, cursor: "" }, { limit: 60, cursor: "" }]);

    // D1b: >300 历史游标追加在途来事件，保留 330 条并亮更新提示，不触发整窗刷新
    resetThreadsViewState();
    const rows350 = Array.from({ length: 350 }, (_, i) => mkRow(i));
    const holdOlder = makeDeferred();
    let d1bHeadAfterClick = 0;
    let olderClicked = false;
    api.listThreads = async ({ view = "", limit = 30, cursor = "" } = {}) => {
      if (view === "attention") return { ok: true, threads: [], next_cursor: null, has_more: false };
      if (cursor) {
        await holdOlder.promise;
        const start = Number(cursor);
        return { ok: true, threads: rows350.slice(start, start + limit), next_cursor: start + limit < rows350.length ? String(start + limit) : null, has_more: start + limit < rows350.length };
      }
      if (olderClicked) d1bHeadAfterClick += 1;
      return { ok: true, threads: rows350.slice(0, limit), next_cursor: limit < rows350.length ? String(limit) : null, has_more: limit < rows350.length };
    };
    setState({ activeTab: "threads", threadFilter: "all", selectedThreadId: null, selectedThreadDetail: null });
    renderThreadsView(container, async () => {});
    await flushTicks(15);
    renderThreadsView(container, async () => {});
    for (let next = 60; next <= 300; next += 30) {
      container.loadMoreBtns.find((b) => b.getAttribute("data-thread-load-more") === "all")?.dispatch("click");
      await flushTicks(10);
      renderThreadsView(container, async () => {});
    }
    olderClicked = true;
    container.loadMoreBtns.find((b) => b.getAttribute("data-thread-load-more") === "all")?.dispatch("click");
    await flushTicks(10);
    notifyThreadsLiveUpdate({ contextIds: ["ctx_new_during_older"] });
    await flushTicks(200);
    assert.equal(d1bHeadAfterClick, 0, ">300 游标追加在途不得触发整窗刷新");
    holdOlder.resolve();
    await flushTicks(200);
    renderThreadsView(container, async () => {});
    assert.equal(container.selectBtns.length, 330, "游标追加完成后应保留 330 条");
    assert.equal(d1bHeadAfterClick, 0, "历史阅读态收到在途事件不应强刷回 300");
    assert.equal(container.bannerEl.classList.contains("hidden"), false, "历史阅读态应亮起有更新提示");

    // D1c: >1000 关注续读在途来事件（在 abnormal Tab），保留 1100 条并亮更新提示，不被首批覆盖
    resetThreadsViewState();
    const failRows = Array.from({ length: 1100 }, (_, i) =>
      mkRow(i, { context_id: `ctx_af_${i}`, states: { failed: 1 }, unresolved_failed_count: 1, needs_attention_fail_count: 1 })
    );
    const holdAttnMore = makeDeferred();
    let attnFirstAfterMore = 0;
    let attnMoreClicked = false;
    api.listThreads = async ({ view = "", cursor = "" } = {}) => {
      if (view !== "attention") return { ok: true, threads: [mkRow(0)], next_cursor: null, has_more: false };
      if (cursor) {
        await holdAttnMore.promise;
        return { ok: true, threads: failRows.slice(1000), next_cursor: null, has_more: false };
      }
      if (attnMoreClicked) attnFirstAfterMore += 1;
      return { ok: true, threads: failRows.slice(0, 1000), next_cursor: "p2", has_more: true };
    };
    setState({ activeTab: "threads", threadFilter: "abnormal", selectedThreadId: null, selectedThreadDetail: null });
    renderThreadsView(container, async () => {});
    await flushTicks(20);
    renderThreadsView(container, async () => {});
    attnMoreClicked = true;
    container.loadMoreBtns.find((b) => b.getAttribute("data-thread-load-more") === "attention")?.dispatch("click");
    await flushTicks(10);
    notifyThreadsLiveUpdate({ contextIds: ["ctx_new_fail"] });
    await flushTicks(200);
    assert.equal(attnFirstAfterMore, 0, "关注续读在途不得被首批刷新覆盖");
    holdAttnMore.resolve();
    await flushTicks(200);
    renderThreadsView(container, async () => {});
    assert.equal(container.selectBtns.length, 1100, "关注续读完成后应保留 1100 条");
    assert.equal(attnFirstAfterMore, 0, "关注历史续读态不应强刷回 1000");
    assert.equal(container.bannerEl.classList.contains("hidden"), false, "关注续读态应亮起有更新提示");

    // D2: resetThreadsViewState 清空 store.threadSearch，但保留 store.selectedThreadId（不伤初始 ?thread= 深链）
    setState({ threadSearch: "不存在的词", selectedThreadId: "ctx_deep_link" });
    resetThreadsViewState();
    assert.equal(store.threadSearch, "", "退出/重登重置必须清空残留搜索词");
    assert.equal(store.selectedThreadId, "ctx_deep_link", "重置不得误清外部深链选中的线程");

    // D3a: 默认自动选中（selectedThreadId=null）首载详情在途来 SSE，必须补发第 2 次并更新为 input-required
    setState({ activeTab: "threads", threadFilter: "all", threadSearch: "", selectedThreadId: null, selectedThreadDetail: null });
    const d3Hold = makeDeferred();
    let d3State = "working";
    let d3Calls = 0;
    api.listThreads = async ({ view = "" } = {}) => ({
      ok: true,
      threads: view === "attention" ? [] : [mkRow(0, { context_id: "ctx_auto" })],
      next_cursor: null,
      has_more: false,
    });
    api.getThread = async (cid) => {
      d3Calls += 1;
      const snap = d3State;
      if (d3Calls === 1) await d3Hold.promise;
      return {
        ok: true,
        thread: {
          context_id: cid,
          title: "默认线程",
          from_node: "owner",
          agents: ["w1"],
          tasks: [{ id: "td3", context_id: cid, from_node: "owner", to_agent_id: "w1", title: "默认线程", state: snap, messages: [] }],
        },
      };
    };
    renderThreadsView(container, async () => {});
    await flushTicks(20);
    renderThreadsView(container, async () => {});
    assert.equal(store.selectedThreadId, null, "首载返回前尚未写入 selectedThreadId");
    assert.equal(d3Calls, 1);
    d3State = "input-required";
    notifyThreadsLiveUpdate({ contextIds: ["ctx_auto"] });
    d3Hold.resolve();
    await flushTicks(40);
    assert.equal(d3Calls, 2, "默认选中详情在途期间来 SSE 必须自动补发核对");
    assert.equal(store.selectedThreadDetail?.tasks?.[0]?.state, "input-required");

    // D3b: 默认自动选中首载在途时用户改选线程 B，旧默认线程响应不得覆盖 B
    resetThreadsViewState();
    setState({ activeTab: "threads", threadFilter: "all", selectedThreadId: null, selectedThreadDetail: null });
    const holdAutoA = makeDeferred();
    api.listThreads = async ({ view = "" } = {}) => ({
      ok: true,
      threads: view === "attention" ? [] : [mkRow(0, { context_id: "ctx_auto_a" }), mkRow(1, { context_id: "ctx_pick_b" })],
      next_cursor: null,
      has_more: false,
    });
    api.getThread = async (cid) => {
      if (cid === "ctx_auto_a") {
        await holdAutoA.promise;
        return { ok: true, thread: { context_id: "ctx_auto_a", title: "STALE_AUTO_A", tasks: [] } };
      }
      return { ok: true, thread: { context_id: "ctx_pick_b", title: "PICKED_B", tasks: [] } };
    };
    renderThreadsView(container, async () => {});
    await flushTicks(20);
    renderThreadsView(container, async () => {});
    container.selectBtns.find((b) => b.getAttribute("data-select-thread") === "ctx_pick_b")?.dispatch("click");
    renderThreadsView(container, async () => {});
    await flushTicks(20);
    assert.equal(store.selectedThreadDetail?.context_id, "ctx_pick_b");
    holdAutoA.resolve();
    await flushTicks(20);
    assert.equal(store.selectedThreadId, "ctx_pick_b");
    assert.equal(store.selectedThreadDetail?.title, "PICKED_B", "旧默认选中响应不得覆盖用户改选的线程 B");
  } finally {
    api.listThreads = origListThreads;
    api.getThread = origGetThread;
    globalThis.CSS = origCss;
    globalThis.document = origDoc;
    resetThreadsViewState();
  }
});
