// Issue #75 首页首单引导与失败分类回归：全部使用本地临时 Hub 运行时与合成数据，不外联、不改现有测试。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { api, setApiCsrfToken } from "../src/web/api.js";
import {
  buildHomeViewModel,
  ONBOARDING_QUEUED_TIMEOUT_MS,
  ONBOARDING_WORKING_TIMEOUT_MS,
} from "../src/web/home-view-model.js";
import { getLocale, setLocale } from "../src/web/i18n.js";
import { setState, store } from "../src/web/state.js";
import { clearHomeTransientState, renderHomeView } from "../src/web/views/home.js";

const TOKEN = "tok_issue75_home_onboarding";
const HAN_RE = /[\u4e00-\u9fff]/;

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(String(k)) ? map.get(String(k)) : null),
    setItem: (k, v) => map.set(String(k), String(v)),
    removeItem: (k) => map.delete(String(k)),
    clear: () => map.clear(),
    _map: map,
  };
}

function makeControl(attrs = {}, extra = {}) {
  const listeners = new Map();
  const attrMap = new Map(Object.entries(attrs));
  return {
    disabled: Boolean(extra.disabled),
    value: extra.value ?? "",
    textContent: extra.textContent ?? "",
    getAttribute: (k) => (attrMap.has(k) ? attrMap.get(k) : null),
    setAttribute: (k, v) => attrMap.set(k, String(v)),
    removeAttribute: (k) => attrMap.delete(k),
    addEventListener: (ev, fn) => listeners.set(ev, fn),
    focus: () => {},
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    fire(ev, extraEv = {}) {
      return listeners.get(ev)?.({
        preventDefault() {},
        stopPropagation() {},
        target: this,
        currentTarget: this,
        ...extraEv,
      });
    },
    ...extra,
  };
}

function makeMockContainer(bySelector = {}, byAll = {}) {
  let html = "";
  return {
    get innerHTML() {
      return html;
    },
    set innerHTML(v) {
      html = String(v ?? "");
    },
    contains: () => false,
    querySelector: (sel) => bySelector[sel] || null,
    querySelectorAll: (sel) => byAll[sel] || [],
    addEventListener: () => {},
    classList: { toggle() {}, add() {}, remove() {} },
  };
}

function makeToastDoc() {
  const toasts = [];
  return {
    toasts,
    doc: {
      getElementById: (id) => (id === "toast-root" ? { appendChild: (el) => toasts.push(el) } : null),
      querySelector: () => null,
      activeElement: null,
      createElement: () => ({ className: "", textContent: "", remove() {} }),
    },
  };
}

async function withHub(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-i75-home-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: TOKEN, AH_NOTIFY_ON: "off" },
    withDeviceDaemon: false,
  });
  const call = async (token, method, route, body) => {
    const r = await fetch(`${rt.url}${route}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const json = await r.json().catch(() => ({}));
    return { status: r.status, ok: r.ok, body: json };
  };
  try {
    return await fn({ rt, call });
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("Issue #75 真实首次派单：防双击重复、失败保留幂等键去重、refresh 失败不误报发送失败并立即进入等待态", async () => {
  const prevDoc = globalThis.document;
  const prevFetch = globalThis.fetch;
  const prevSessionStorage = globalThis.sessionStorage;
  const prevLocalStorage = globalThis.localStorage;
  const prevLocale = getLocale();
  const prevSession = store.session;

  const toastCtx = makeToastDoc();
  const ss = makeMemoryStorage();
  const ls = makeMemoryStorage();
  globalThis.document = toastCtx.doc;
  globalThis.sessionStorage = ss;
  globalThis.localStorage = ls;
  setLocale("zh-CN", { persist: false, notify: false });

  try {
    await withHub(async ({ rt, call }) => {
      const museRes = await call(TOKEN, "POST", "/api/v1/agents", {
        platform: "muse",
        id: "muse",
        name: "Muse",
        role: "leader",
      });
      assert.equal(museRes.status, 201);
      rt.store.touchAgentSeen("muse", Date.now());

      const getState = async () => {
        const res = await call(TOKEN, "GET", "/api/v1/state");
        assert.equal(res.status, 200);
        return res.body;
      };

      const fetchCalls = [];
      let failOnceOnClientAfterServer = false;
      const realFetch = prevFetch;
      globalThis.fetch = async (url, opts = {}) => {
        const targetUrl = String(url).startsWith("/") ? `${rt.url}${url}` : String(url);
        const headers = { ...(opts.headers || {}), Authorization: `Bearer ${TOKEN}` };
        fetchCalls.push({ url: String(url), method: opts.method || "GET", body: opts.body });
        const resp = await realFetch(targetUrl, { ...opts, headers });
        if (failOnceOnClientAfterServer && String(url) === "/api/v1/tasks" && opts.method === "POST") {
          failOnceOnClientAfterServer = false;
          throw new Error("simulated client network drop after server commit");
        }
        return resp;
      };

      clearHomeTransientState();
      setApiCsrfToken("");
      const st0 = await getState();
      setState({
        session: { authenticated: true, auth_required: true, hosted: true, csrf_token: "", devices_enabled: false },
        pollConnected: true,
        hasSyncedOnce: true,
        state: st0,
      });

      const form = makeControl();
      const targetEl = makeControl({}, { value: "muse" });
      const promptEl = makeControl({}, { value: "请回复连通状态" });
      const sendBtn = makeControl({}, { textContent: "发送测试任务" });
      const container = makeMockContainer({
        "#home-onboarding-form": form,
        "#home-onboarding-target": targetEl,
        "#home-onboarding-prompt": promptEl,
        "#home-onboarding-send": sendBtn,
      });

      // 1) 模拟服务端已落库但响应丢包，随后用户再次点击提交：必须复用相同 idempotency_key，Hub 只创建 1 条任务
      failOnceOnClientAfterServer = true;
      let refreshCount = 0;
      const refreshFn = async () => {
        refreshCount += 1;
        setState({ state: await getState() });
      };
      renderHomeView(container, refreshFn);
      assert.ok(container.innerHTML.includes('data-onboarding-phase="send_test"'));

      // 并发双击：第二下在 onboardingSending=true 时直接拦截
      const p1 = form.fire("submit");
      const p2 = form.fire("submit");
      await Promise.all([p1, p2]);
      assert.equal(fetchCalls.filter((c) => c.url === "/api/v1/tasks").length, 1, "双击只能发一次请求");
      assert.equal(sendBtn.disabled, false, "派单失败后必须恢复发送按钮可用");

      // 用户重点一次提交，复用同一个 idempotency_key
      await form.fire("submit");
      const postBodies = fetchCalls
        .filter((c) => c.url === "/api/v1/tasks")
        .map((c) => JSON.parse(String(c.body || "{}")));
      assert.equal(postBodies.length, 2);
      assert.ok(postBodies[0].idempotency_key, "必须携带 idempotency_key");
      assert.equal(postBodies[0].idempotency_key, postBodies[1].idempotency_key, "失败重试必须复用同一幂等键");

      const allTasksAfterRetry = rt.store.listTasks({ limit: 20 });
      assert.equal(allTasksAfterRetry.length, 1, "幂等重试后 Hub 中绝不能出现重复测试任务");
      assert.equal(ss.getItem("ah_onboarding_test_task_id"), allTasksAfterRetry[0].id, "测试任务 ID 必须持久化到 sessionStorage");
      assert.equal(refreshCount, 1);

      // 2) 取消后再测「dispatch 成功但 refreshFn 抛错」：不误报发送失败，立即乐观切到 waiting_result
      await call(TOKEN, "POST", `/api/v1/tasks/${allTasksAfterRetry[0].id}/cancel`, { reason: "reset" });
      clearHomeTransientState();
      setState({ state: await getState() });
      toastCtx.toasts.length = 0;

      const form2 = makeControl();
      const targetEl2 = makeControl({}, { value: "muse" });
      const promptEl2 = makeControl({}, { value: "第二次测试" });
      const sendBtn2 = makeControl({}, { textContent: "发送测试任务" });
      const container2 = makeMockContainer({
        "#home-onboarding-form": form2,
        "#home-onboarding-target": targetEl2,
        "#home-onboarding-prompt": promptEl2,
        "#home-onboarding-send": sendBtn2,
      });
      renderHomeView(container2, async () => {
        throw new Error("temporary refresh 502");
      });
      await form2.fire("submit");

      const toastTexts = toastCtx.toasts.map((t) => t.textContent);
      assert.ok(
        toastTexts.some((t) => t.includes("已发出测试任务")),
        `应提示已发出测试任务，实际: ${JSON.stringify(toastTexts)}`
      );
      assert.ok(
        !toastTexts.some((t) => t.includes("发送测试任务失败")),
        `refresh 失败绝不能误报发送失败，实际: ${JSON.stringify(toastTexts)}`
      );
      // 乐观更新后立即再渲染，应直接进入 waiting_result 而非停留在可重复提交的 send_test
      renderHomeView(container2, async () => {});
      assert.ok(container2.innerHTML.includes('data-onboarding-phase="waiting_result"'));
    });
  } finally {
    clearHomeTransientState();
    globalThis.document = prevDoc;
    globalThis.fetch = prevFetch;
    globalThis.sessionStorage = prevSessionStorage;
    globalThis.localStorage = prevLocalStorage;
    setLocale(prevLocale, { persist: false, notify: false });
    setState({ session: prevSession });
  }
});

test("Issue #75 首单失败分类、刷新续追、英文限额与无关任务隔离", async () => {
  const prevDoc = globalThis.document;
  const prevSessionStorage = globalThis.sessionStorage;
  const prevLocalStorage = globalThis.localStorage;
  const prevLocale = getLocale();
  const prevSession = store.session;

  const ss = makeMemoryStorage();
  const ls = makeMemoryStorage();
  globalThis.document = makeToastDoc().doc;
  globalThis.sessionStorage = ss;
  globalThis.localStorage = ls;

  try {
    await withHub(async ({ rt, call }) => {
      const museRes = await call(TOKEN, "POST", "/api/v1/agents", {
        platform: "muse",
        id: "muse",
        name: "Muse",
        role: "leader",
      });
      const museToken = museRes.body.token;
      rt.store.touchAgentSeen("muse", Date.now());

      // 先派一条首单测试任务，再派一条更新更晚的无关普通失败任务
      const testDispatch = await call(TOKEN, "POST", "/api/v1/tasks", {
        to: "muse",
        title: "连接测试",
        input_text: "ping",
      });
      const testTaskId = testDispatch.body.tasks[0].id;
      const testClaim = await call(museToken, "POST", `/api/v1/tasks/${testTaskId}/claim`, {});
      await call(museToken, "POST", `/api/v1/tasks/${testTaskId}/fail`, {
        claim_token: testClaim.body.task.claim_token,
        error: "provider-raw-error sk-secret-token-1234567890",
        error_class: "quota_exhausted",
      });

      const unrelatedDispatch = await call(TOKEN, "POST", "/api/v1/tasks", {
        to: "muse",
        title: "普通无关任务",
        input_text: "do work",
      });
      const unrelatedId = unrelatedDispatch.body.tasks[0].id;
      const unrelatedClaim = await call(museToken, "POST", `/api/v1/tasks/${unrelatedId}/claim`, {});
      await call(museToken, "POST", `/api/v1/tasks/${unrelatedId}/fail`, {
        claim_token: unrelatedClaim.body.task.claim_token,
        error: "unrelated-boom-raw",
        error_class: "task_error",
      });

      const st = (await call(TOKEN, "GET", "/api/v1/state")).body;

      // 1) 未传 onboardingTestTaskId 时：两条失败任务都不应混入首单提示
      setLocale("zh-CN", { persist: false, notify: false });
      const vmNoTrack = buildHomeViewModel(st, { now: Date.now() });
      assert.equal(vmNoTrack.onboarding.lastAttemptOutcome, "");
      assert.equal(vmNoTrack.onboarding.lastAttemptError, "");

      // 2) 传入 testTaskId 时：严格按 testTaskId 读取限额分类，不被更晚的 unrelatedId 覆盖
      const vmZh = buildHomeViewModel(st, { now: Date.now(), onboardingTestTaskId: testTaskId });
      assert.equal(vmZh.onboarding.phase, "send_test");
      assert.equal(vmZh.onboarding.lastAttemptOutcome, "failed");
      assert.match(vmZh.onboarding.lastAttemptError, /额度/);
      assert.equal(vmZh.onboarding.lastAttemptError.includes("provider-raw-error"), false);
      assert.equal(vmZh.onboarding.lastAttemptError.includes("unrelated-boom-raw"), false);
      assert.equal(vmZh.onboarding.lastAttemptError.includes("sk-secret-token"), false);

      // 3) 英文模式下限额失败必须显示纯英文，且整页渲染不含中文、不含原始错误、不含密钥
      setLocale("en", { persist: false, notify: false });
      const vmEn = buildHomeViewModel(st, { now: Date.now(), onboardingTestTaskId: testTaskId });
      assert.equal(vmEn.onboarding.lastAttemptOutcome, "failed");
      assert.match(vmEn.onboarding.lastAttemptError, /Quota blocked/i);
      assert.equal(HAN_RE.test(vmEn.onboarding.lastAttemptError), false, `English quota error leaked Chinese: ${vmEn.onboarding.lastAttemptError}`);
      assert.equal(vmEn.onboarding.lastAttemptError.includes("provider-raw-error"), false);
      assert.equal(vmEn.onboarding.lastAttemptError.includes("sk-secret-token"), false);

      // 模拟浏览器 F5 刷新：内存清空但 sessionStorage 仍保存 testTaskId
      clearHomeTransientState();
      ss.setItem("ah_onboarding_test_task_id", testTaskId);
      const onlyQuotaState = {
        ...st,
        tasks: st.tasks.filter((t) => t.id === testTaskId),
        attention_failed_tasks: st.attention_failed_tasks.filter((t) => t.id === testTaskId),
        threads: st.threads.filter((th) => th.context_id === testDispatch.body.tasks[0].context_id),
      };
      setState({
        session: { authenticated: true, auth_required: true, hosted: true, csrf_token: "c", devices_enabled: false },
        pollConnected: true,
        hasSyncedOnce: true,
        state: onlyQuotaState,
      });
      const box = makeMockContainer();
      renderHomeView(box, async () => {});
      assert.ok(box.innerHTML.includes("Quota blocked"), `刷新后英文首单限额提示缺失: ${box.innerHTML}`);
      assert.equal(HAN_RE.test(box.innerHTML), false, `英文刷新页面泄露中文: ${box.innerHTML}`);
      assert.equal(box.innerHTML.includes("provider-raw-error"), false);
      assert.equal(box.innerHTML.includes("sk-secret-token"), false);

      // 4) 空错误详情的 task_error 在英文模式下也不应泄露中文兜底文案
      const emptyErrVm = buildHomeViewModel(
        {
          ...onlyQuotaState,
          tasks: [
            {
              id: "tsk_empty_err",
              context_id: "ctx_empty_err",
              to_agent_id: "muse",
              state: "failed",
              title: "Connection test",
              error_message: "执行失败（上游未返回具体错误详情）",
              receipt: { meta: { error_class: "task_error" } },
              created_at: Date.now() - 2000,
              updated_at: Date.now() - 1000,
            },
          ],
          attention_failed_tasks: [],
          threads: [],
        },
        { now: Date.now(), onboardingTestTaskId: "tsk_empty_err" }
      );
      assert.equal(HAN_RE.test(emptyErrVm.onboarding.lastAttemptError), false, `Empty task_error leaked Chinese: ${emptyErrVm.onboarding.lastAttemptError}`);
    });
  } finally {
    clearHomeTransientState();
    globalThis.document = prevDoc;
    globalThis.sessionStorage = prevSessionStorage;
    globalThis.localStorage = prevLocalStorage;
    setLocale(prevLocale, { persist: false, notify: false });
    setState({ session: prevSession });
  }
});

test("Issue #75 等待、超时取消重试、完成转建议、空回执、仅控制端与自托管/托管对照", async () => {
  const prevDoc = globalThis.document;
  const prevFetch = globalThis.fetch;
  const prevSessionStorage = globalThis.sessionStorage;
  const prevLocalStorage = globalThis.localStorage;
  const prevLocale = getLocale();
  const prevSession = store.session;

  const ss = makeMemoryStorage();
  const ls = makeMemoryStorage();
  globalThis.document = makeToastDoc().doc;
  globalThis.sessionStorage = ss;
  globalThis.localStorage = ls;
  setLocale("zh-CN", { persist: false, notify: false });

  try {
    await withHub(async ({ rt, call }) => {
      // 1) 仅控制端（真实 /api/v1/state 输出在 state.controllers 而非 state.agents）
      rt.store.createAgent({ id: "ctl_desktop", name: "Claude Desktop", kind: "controller", role: "worker", platform: "claude-desktop" });
      const ctlState = (await call(TOKEN, "GET", "/api/v1/state")).body;
      assert.equal(ctlState.agents.length, 0);
      assert.equal(ctlState.controllers.length, 1);

      const ctlVm = buildHomeViewModel(ctlState, { now: Date.now() });
      assert.equal(ctlVm.onboarding.phase, "connect_first");
      assert.equal(ctlVm.onboarding.controllerOnly, true);
      assert.match(ctlVm.headline.text, /外部控制端/);

      // 自托管模式下仅控制端提示应提及执行助手或电脑，保留 #home-onboarding-add
      setState({
        session: { authenticated: true, auth_required: true, hosted: false, csrf_token: "" },
        pollConnected: true,
        hasSyncedOnce: true,
        state: ctlState,
      });
      const box = makeMockContainer();
      renderHomeView(box, async () => {});
      assert.ok(box.innerHTML.includes('data-controller-only="1"'));
      assert.ok(box.innerHTML.includes('id="home-onboarding-add"'));
      assert.ok(box.innerHTML.includes("本机电脑"));

      // 托管态且未开电脑时，仅控制端提示不出现「电脑」且提供 Muse/MCP 按钮
      setState({
        session: { authenticated: true, auth_required: true, hosted: true, csrf_token: "c", devices_enabled: false },
      });
      renderHomeView(box, async () => {});
      assert.ok(box.innerHTML.includes("home-onboarding-add-muse"));
      assert.ok(box.innerHTML.includes("home-onboarding-add-mcp"));
      assert.equal(box.innerHTML.includes("home-onboarding-add-device"), false);

      // 2) 添加 Muse 后走真实：派单(submitted) -> 超时 -> 取消重试 -> 重派 -> 领取(working) -> 追问(input-required) -> 有效完成(suggestions)
      const museRes = await call(TOKEN, "POST", "/api/v1/agents", {
        platform: "muse",
        id: "muse",
        name: "Muse",
        role: "leader",
      });
      const museToken = museRes.body.token;
      rt.store.touchAgentSeen("muse", Date.now());

      const t1Res = await call(TOKEN, "POST", "/api/v1/tasks", { to: "muse", title: "连接测试", input_text: "ping 1" });
      const t1 = t1Res.body.tasks[0];
      const stQueued = (await call(TOKEN, "GET", "/api/v1/state")).body;

      // 未发连接测试或测试 ID 已失效时，普通待办不能被当成可取消的测试任务。
      for (const testId of ["", "tsk_missing", "tsk_finished"]) {
        const untracked = buildHomeViewModel(stQueued, {
          now: t1.created_at + ONBOARDING_QUEUED_TIMEOUT_MS + 1000,
          onboardingTestTaskId: testId,
        });
        assert.notEqual(untracked.onboarding.phase, "waiting_result");
        assert.equal(untracked.onboarding.waitingTaskId, "");
      }

      // 45s 后判定等待领取超时，总览与引导一致标明超时，不矛盾地说「暂无需要处理」
      const vmTimedOut = buildHomeViewModel(stQueued, {
        now: t1.created_at + ONBOARDING_QUEUED_TIMEOUT_MS + 1000,
        onboardingTestTaskId: t1.id,
      });
      assert.equal(vmTimedOut.onboarding.phase, "waiting_result");
      assert.equal(vmTimedOut.onboarding.waitingTimedOut, true);
      assert.equal(vmTimedOut.headline.tone, "warn");
      assert.match(vmTimedOut.headline.text, /超时/);

      // 断线时「取消并重试」按钮必须被禁用
      const retryBtn = makeControl({ "data-cancel-and-retry": t1.id });
      const offlineBox = makeMockContainer(
        { "#home-onboarding-retry-waiting": retryBtn },
        {
          '[data-decide-approve], [data-decide-deny], [data-quick-reply-task], [data-reply-form] button[type="submit"], [data-retry-task], [data-resolve-task], [data-cancel-task], [data-cancel-and-retry], [data-home-cancel-thread]':
            [retryBtn],
        }
      );
      setState({
        pollConnected: false,
        state: {
          ...stQueued,
          tasks: stQueued.tasks.map((t) => ({ ...t, created_at: Date.now() - 60_000, updated_at: Date.now() - 60_000 })),
        },
      });
      renderHomeView(offlineBox, async () => {});
      assert.equal(retryBtn.disabled, true, "断线时取消并重试按钮必须禁用");

      // 恢复在线并点击「取消并重试」：只取消原任务、清空 sessionStorage、不自动重复派单
      const realFetch = prevFetch;
      globalThis.fetch = async (url, opts = {}) => {
        const targetUrl = String(url).startsWith("/") ? `${rt.url}${url}` : String(url);
        return realFetch(targetUrl, {
          ...opts,
          headers: { ...(opts.headers || {}), Authorization: `Bearer ${TOKEN}` },
        });
      };
      ss.setItem("ah_onboarding_test_task_id", t1.id);
      const retryBtnOnline = makeControl({ "data-cancel-and-retry": t1.id });
      const onlineBox = makeMockContainer(
        { "#home-onboarding-retry-waiting": retryBtnOnline },
        {
          '[data-decide-approve], [data-decide-deny], [data-quick-reply-task], [data-reply-form] button[type="submit"], [data-retry-task], [data-resolve-task], [data-cancel-task], [data-cancel-and-retry], [data-home-cancel-thread]':
            [retryBtnOnline],
        }
      );
      setState({ pollConnected: true });
      let refreshedAfterCancel = false;
      let refreshCountAfterCancel = 0;
      let resolveRefresh;
      let rejectRefresh;
      const refreshDone = new Promise((resolve, reject) => {
        resolveRefresh = resolve;
        rejectRefresh = reject;
      });
      renderHomeView(onlineBox, async () => {
        try {
          const stRes = await call(TOKEN, "GET", "/api/v1/state");
          assert.equal(stRes.status, 200);
          setState({ state: stRes.body });
          refreshCountAfterCancel += 1;
          refreshedAfterCancel = true;
          resolveRefresh();
        } catch (err) {
          rejectRefresh(err);
          throw err;
        }
      });
      let refreshTimer;
      try {
        const clickResult = retryBtnOnline.fire("click");
        await Promise.race([
          Promise.all([Promise.resolve(clickResult), refreshDone]),
          new Promise((_, reject) => {
            refreshTimer = setTimeout(
              () => reject(new Error("timed out waiting for cancel-and-retry refresh")),
              5_000
            );
            refreshTimer.unref?.();
          }),
        ]);
      } finally {
        clearTimeout(refreshTimer);
      }
      assert.equal(refreshedAfterCancel, true);
      assert.equal(refreshCountAfterCancel, 1);
      assert.equal(store.state.tasks.find((t) => t.id === t1.id)?.state, "canceled");
      assert.equal(ss.getItem("ah_onboarding_test_task_id"), null, "取消超时任务后应清空已记录的测试任务 ID");
      assert.equal(rt.store.listTasks({ limit: 20 }).length, 1, "取消并重试绝不能自动创建重复任务");
      assert.equal(rt.store.getTask(t1.id).state, "canceled");

      // 3) 重新派第二条测试任务：领取(working) 超时按 claimed_at 算 -> 追问(input-required) -> 有效完成 -> suggestions
      const t2Res = await call(TOKEN, "POST", "/api/v1/tasks", { to: "muse", title: "连接测试", input_text: "ping 2" });
      const t2 = t2Res.body.tasks[0];
      ss.setItem("ah_onboarding_test_task_id", t2.id);
      const claim2 = await call(museToken, "POST", `/api/v1/tasks/${t2.id}/claim`, {});
      const stWorking = (await call(TOKEN, "GET", "/api/v1/state")).body;
      const workingTask = stWorking.tasks.find((t) => t.id === t2.id);
      const vmWorkingFresh = buildHomeViewModel(stWorking, {
        now: (workingTask.claimed_at || Date.now()) + 10_000,
        onboardingTestTaskId: t2.id,
      });
      assert.equal(vmWorkingFresh.onboarding.phase, "waiting_result");
      assert.equal(vmWorkingFresh.onboarding.waitingTaskState, "working");
      assert.equal(vmWorkingFresh.onboarding.waitingTimedOut, false);
      const vmWorkingTimedOut = buildHomeViewModel(stWorking, {
        now: (workingTask.claimed_at || Date.now()) + ONBOARDING_WORKING_TIMEOUT_MS + 1000,
        onboardingTestTaskId: t2.id,
      });
      assert.equal(vmWorkingTimedOut.onboarding.waitingTimedOut, true);

      // 追问态提示用户去下方「待你处理」回复，而不是只说助手在忙
      await call(museToken, "POST", `/api/v1/tasks/${t2.id}/ask`, {
        claim_token: claim2.body.task.claim_token,
        prompt: "请确认是否继续？",
      });
      const stAsk = (await call(TOKEN, "GET", "/api/v1/state")).body;
      setState({ state: stAsk });
      renderHomeView(box, async () => {});
      assert.ok(box.innerHTML.includes('data-waiting-state="input-required"'));
      assert.ok(box.innerHTML.includes("待你处理"));

      // 回复并提交有效回执 -> 转入 suggestions，总览显示「连接测试已通过」且清空 sessionStorage
      await call(TOKEN, "POST", `/api/v1/tasks/${t2.id}/reply`, { body: "继续" });
      const claim2b = await call(museToken, "POST", `/api/v1/tasks/${t2.id}/claim`, {});
      await call(museToken, "POST", `/api/v1/tasks/${t2.id}/complete`, {
        claim_token: claim2b.body.task.claim_token,
        summary: "已连通，一切正常",
        text: "Muse 当前在线并可正常接单。",
      });
      const stDone = (await call(TOKEN, "GET", "/api/v1/state")).body;
      const vmDone = buildHomeViewModel(stDone, { now: Date.now(), onboardingTestTaskId: t2.id });
      assert.equal(vmDone.onboarding.phase, "suggestions");
      assert.equal(vmDone.headline.tone, "ok");
      assert.match(vmDone.headline.text, /连接测试已通过/);
      const noTrackedSuccess = buildHomeViewModel(stDone, { now: Date.now() });
      assert.notEqual(noTrackedSuccess.onboarding.phase, "suggestions", "普通任务完成不得显示测试已通过");

      setState({ state: stDone });
      renderHomeView(box, async () => {});
      assert.ok(box.innerHTML.includes('data-onboarding-phase="suggestions"'));
      assert.equal(ss.getItem("ah_onboarding_test_task_id"), null, "首单完成后应清空临时测试任务 ID");
    });
  } finally {
    clearHomeTransientState();
    globalThis.document = prevDoc;
    globalThis.fetch = prevFetch;
    globalThis.sessionStorage = prevSessionStorage;
    globalThis.localStorage = prevLocalStorage;
    setLocale(prevLocale, { persist: false, notify: false });
    setState({ session: prevSession });
  }
});
