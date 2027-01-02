// 自托管首单派发和取消回归：本地临时 Hub，不外联。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import { getLocale, setLocale } from "../src/web/i18n.js";
import { setState, store } from "../src/web/state.js";
import { clearHomeTransientState, renderHomeView } from "../src/web/views/home.js";

const TOKEN = "tok_issue75_home_onboarding";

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

test("自托管首次派单：防双击重复、失败保留幂等键去重、refresh 失败不误报发送失败并立即进入等待态", async () => {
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
      const st0 = await getState();
      setState({
        session: { authenticated: true, auth_required: true, hosted: false },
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


test("自托管首单超时只允许取消明确追踪的测试任务", async () => {
  const previous = {
    fetch: globalThis.fetch,
    sessionStorage: globalThis.sessionStorage,
    localStorage: globalThis.localStorage,
    document: globalThis.document,
    session: store.session,
  };
  const storage = makeMemoryStorage();
  globalThis.sessionStorage = storage;
  globalThis.localStorage = makeMemoryStorage();
  globalThis.document = makeToastDoc().doc;
  try {
    await withHub(async ({ rt, call }) => {
      const created = await call(TOKEN, "POST", "/api/v1/agents", {
        platform: "muse", id: "muse", name: "Muse", role: "leader",
      });
      assert.equal(created.status, 201);
      rt.store.touchAgentSeen("muse", Date.now());
      const sent = await call(TOKEN, "POST", "/api/v1/tasks", { to: "muse", title: "连接测试", input_text: "ping" });
      assert.equal(sent.status, 201);
      const task = sent.body.tasks[0];
      const state = (await call(TOKEN, "GET", "/api/v1/state")).body;
      const oldTask = { ...task, created_at: Date.now() - 60_000, updated_at: Date.now() - 60_000 };
      setState({ session: { authenticated: true, auth_required: true }, pollConnected: true,
        state: { ...state, tasks: [oldTask], active_tasks: [oldTask] } });
      const realFetch = previous.fetch;
      globalThis.fetch = (url, options = {}) => realFetch(new URL(url, rt.url), {
        ...options, headers: { ...options.headers, Authorization: `Bearer ${TOKEN}` },
      });
      const retryBtn = makeControl({ "data-cancel-and-retry": task.id });
      const box = makeMockContainer({ "#home-onboarding-retry-waiting": retryBtn });
      let refreshCount = 0;
      let resolveRefresh;
      const refreshed = new Promise((resolve) => { resolveRefresh = resolve; });
      const refresh = async () => {
        refreshCount += 1;
        resolveRefresh();
      };
      clearHomeTransientState();
      renderHomeView(box, refresh);
      assert.ok(!box.innerHTML.includes('data-onboarding-phase="waiting_result"'));
      await retryBtn.fire("click");
      assert.equal(rt.store.getTask(task.id).state, "submitted", "普通任务不能被取消");
      storage.setItem("ah_onboarding_test_task_id", task.id);
      renderHomeView(box, refresh);
      assert.ok(box.innerHTML.includes('data-onboarding-phase="waiting_result"'));
      assert.ok(box.innerHTML.includes('id="home-onboarding-retry-waiting"'));
      await retryBtn.fire("click");
      let timeout;
      try {
        await Promise.race([refreshed, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("取消超时")), 3000); })]);
      } finally {
        clearTimeout(timeout);
      }
      assert.equal(refreshCount, 1);
      assert.equal(rt.store.getTask(task.id).state, "canceled");
      assert.equal(storage.getItem("ah_onboarding_test_task_id"), null);
      assert.equal(rt.store.listTasks({ limit: 20 }).length, 1, "取消不应自动重派");
    });
  } finally {
    clearHomeTransientState();
    globalThis.fetch = previous.fetch;
    globalThis.sessionStorage = previous.sessionStorage;
    globalThis.localStorage = previous.localStorage;
    globalThis.document = previous.document;
    setState({ session: previous.session });
  }
});

test("自托管首单响应体丢失时保留幂等键，重试不重复创建任务", async () => {
  const previous = {
    fetch: globalThis.fetch,
    sessionStorage: globalThis.sessionStorage,
    localStorage: globalThis.localStorage,
    document: globalThis.document,
    session: store.session,
  };
  const storage = makeMemoryStorage();
  globalThis.sessionStorage = storage;
  globalThis.localStorage = makeMemoryStorage();
  globalThis.document = makeToastDoc().doc;
  try {
    await withHub(async ({ rt, call }) => {
      const created = await call(TOKEN, "POST", "/api/v1/agents", {
        platform: "muse", id: "muse", name: "Muse", role: "leader",
      });
      assert.equal(created.status, 201);
      rt.store.touchAgentSeen("muse", Date.now());
      const state = (await call(TOKEN, "GET", "/api/v1/state")).body;
      setState({ session: { authenticated: true, auth_required: true }, pollConnected: true, state });
      const keys = [];
      let loseBody = true;
      const realFetch = previous.fetch;
      globalThis.fetch = async (url, options = {}) => {
        if (String(url) === "/api/v1/tasks") keys.push(JSON.parse(options.body).idempotency_key);
        const response = await realFetch(new URL(url, rt.url), {
          ...options, headers: { ...options.headers, Authorization: `Bearer ${TOKEN}` },
        });
        if (String(url) === "/api/v1/tasks" && loseBody) {
          loseBody = false;
          return { ok: true, status: response.status, json: async () => { throw new Error("response lost"); } };
        }
        return response;
      };
      clearHomeTransientState();
      const form = makeControl();
      const box = makeMockContainer({
        "#home-onboarding-form": form,
        "#home-onboarding-target": makeControl({}, { value: "muse" }),
        "#home-onboarding-prompt": makeControl({}, { value: "测试" }),
        "#home-onboarding-send": makeControl(),
      });
      renderHomeView(box, async () => {});
      await form.fire("submit");
      assert.equal(storage.getItem("ah_onboarding_test_task_id"), null);
      assert.equal(rt.store.listTasks({ limit: 20 }).length, 1, "服务端已经落库");
      await form.fire("submit");
      assert.equal(keys.length, 2);
      assert.ok(keys[0]);
      assert.equal(keys[0], keys[1], "响应体丢失不得换幂等键");
      assert.equal(rt.store.listTasks({ limit: 20 }).length, 1);
      assert.equal(storage.getItem("ah_onboarding_test_task_id"), rt.store.listTasks({ limit: 20 })[0].id);
    });
  } finally {
    clearHomeTransientState();
    globalThis.fetch = previous.fetch;
    globalThis.sessionStorage = previous.sessionStorage;
    globalThis.localStorage = previous.localStorage;
    globalThis.document = previous.document;
    setState({ session: previous.session });
  }
});

test("受控助手首单：工作区为空时阻止派发，唯一工作区自动发送，多工作区必须选择且幂等键随选择变化", async () => {
  const oldDoc = globalThis.document, oldFetch = globalThis.fetch;
  const oldSession = globalThis.sessionStorage, oldLocal = globalThis.localStorage;
  globalThis.document = makeToastDoc().doc;
  globalThis.sessionStorage = makeMemoryStorage();
  globalThis.localStorage = makeMemoryStorage();
  const sent = [];
  globalThis.fetch = async (_url, opts) => {
    sent.push(JSON.parse(opts.body));
    throw new Error("模拟网络失败");
  };
  try {
    clearHomeTransientState();
    const form = makeControl(), target = makeControl({}, { value: "worker" }), prompt = makeControl({}, { value: "测试" });
    const ws = makeControl({}, { value: "" });
    const root = makeMockContainer({ "#home-onboarding-form": form, "#home-onboarding-target": target, "#home-onboarding-prompt": prompt, "#home-onboarding-workspace": ws, "#home-onboarding-send": makeControl() });
    const render = (workspaces) => {
      setState({ session: { authenticated: true }, pollConnected: true, hasSyncedOnce: true, state: { agents: [{ id: "worker", name: "Worker", role: "worker", online: true, workspace_required: true, workspaces }], devices: [], tasks: [], threads: [], schedules: [] } });
      renderHomeView(root, async () => {});
    };
    render([]);
    assert.match(root.innerHTML, /请先在目标电脑本机授权工作区/);
    await form.fire("submit");
    assert.equal(sent.length, 0);
    render(["one"]);
    await form.fire("submit");
    assert.equal(sent[0].workspace, "one");
    render(["one", "two"]);
    await form.fire("submit");
    assert.equal(sent.length, 1);
    ws.value = "two";
    await form.fire("submit");
    assert.equal(sent[1].workspace, "two");
    assert.notEqual(sent[0].idempotency_key, sent[1].idempotency_key);
  } finally {
    clearHomeTransientState();
    globalThis.document = oldDoc; globalThis.fetch = oldFetch;
    globalThis.sessionStorage = oldSession; globalThis.localStorage = oldLocal;
  }
});
