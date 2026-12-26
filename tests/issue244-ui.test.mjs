import { buildThreadViewModel } from "../src/web/thread-view-model.js";
import { renderThreadDetailView } from "../src/web/components/thread-process.js";
import assert from "node:assert/strict";
import test from "node:test";
import { api } from "../src/web/api.js";
import {
  bindWorkflowActionEvents,
  clearWorkflowActionDrafts,
  renderWorkflowActionControls,
  syncActionButtonDisabled,
  updateWorkflowActionDisabledState,
} from "../src/web/components/workflow-actions.js";
import { getLocale, setLocale, translateErrorMessage } from "../src/web/i18n.js";
import { setState, store } from "../src/web/state.js";
import { clearHomeTransientState, renderHomeView } from "../src/web/views/home.js";

function makeMockButton(attrs = {}, { disabled = false } = {}) {
  const map = new Map(Object.entries(attrs));
  const listeners = new Map();
  return {
    disabled,
    innerHTML: "btn",
    textContent: "btn",
    getAttribute(k) {
      return map.has(k) ? map.get(k) : null;
    },
    hasAttribute(k) {
      return map.has(k);
    },
    setAttribute(k, v) {
      map.set(k, String(v));
      if (k === "disabled") this.disabled = true;
    },
    removeAttribute(k) {
      map.delete(k);
      if (k === "disabled") this.disabled = false;
    },
    addEventListener(ev, fn) {
      listeners.set(ev, fn);
    },
    click() {
      return listeners.get("click")?.();
    },
    closest() {
      return null;
    },
  };
}

function makeMockToastRoot() {
  const items = [];
  return {
    items,
    appendChild(el) {
      items.push(el);
    },
  };
}

function setupToastDocument(toastRoot) {
  return {
    getElementById(id) {
      if (id === "toast-root") return toastRoot;
      return null;
    },
    querySelector() {
      return null;
    },
    createElement() {
      return {
        className: "",
        textContent: "",
        remove() {},
      };
    },
    activeElement: null,
  };
}

test("PR #244 P1-4: 断线禁用与重连恢复不放开原本已被禁用的按钮，并保留草稿与 review_ref", async () => {
  const prevPoll = store.pollConnected;
  const origDoc = globalThis.document;
  const origFetch = globalThis.fetch;
  globalThis.document = { getElementById: () => null, querySelector: () => null, activeElement: null };

  try {
    // 1) 在线渲染时，正常按钮断线禁用、重连恢复；原本已禁用（无 ref / 外部禁用）重连后仍保持禁用
    const btnConfirmOnline = makeMockButton({
      "data-wf-confirm": "wf_p14",
      "data-wf-step-index": "0",
      "data-wf-review-ref": "ref_v1",
      title: "确认此步",
    });
    const btnReviseOnline = makeMockButton({
      "data-wf-revise": "wf_p14",
      "data-wf-step-index": "0",
      "data-wf-review-ref": "ref_v1",
    });
    const btnMissingRef = makeMockButton(
      {
        "data-wf-confirm": "wf_p14",
        "data-wf-step-index": "1",
        "data-wf-review-ref": "",
      },
      { disabled: true }
    );
    const btnPreDisabled = makeMockButton(
      {
        "data-wf-cancel": "wf_p14",
      },
      { disabled: true }
    );
    const reviseInput = {
      disabled: false,
      value: "把第二段改短一点",
      getAttribute: (k) => (k === "data-wf-review-ref" ? "ref_v1" : null),
    };
    const allBtns = [btnConfirmOnline, btnReviseOnline, btnMissingRef, btnPreDisabled];
    const host = {
      querySelectorAll() {
        return allBtns;
      },
    };

    updateWorkflowActionDisabledState(host, { prefix: "wf", pollConnected: false });
    assert.equal(btnConfirmOnline.disabled, true);
    assert.equal(btnConfirmOnline.getAttribute("data-offline-disabled"), "1");
    assert.equal(btnReviseOnline.disabled, true);
    assert.equal(btnReviseOnline.getAttribute("data-offline-disabled"), "1");
    assert.equal(btnMissingRef.disabled, true);
    assert.equal(btnMissingRef.getAttribute("data-offline-disabled"), null);
    assert.equal(btnPreDisabled.disabled, true);
    assert.equal(btnPreDisabled.getAttribute("data-offline-disabled"), null);
    // 输入框草稿与版本标识不受影响
    assert.equal(reviseInput.disabled, false);
    assert.equal(reviseInput.value, "把第二段改短一点");
    assert.equal(btnConfirmOnline.getAttribute("data-wf-review-ref"), "ref_v1");

    // 重连恢复
    updateWorkflowActionDisabledState(host, { prefix: "wf", pollConnected: true });
    assert.equal(btnConfirmOnline.disabled, false);
    assert.equal(btnConfirmOnline.getAttribute("title"), "确认此步");
    assert.equal(btnReviseOnline.disabled, false);
    assert.equal(btnMissingRef.disabled, true, "缺少 review_ref 的按钮重连后仍须保持禁用");
    assert.equal(btnPreDisabled.disabled, true, "断线前已被禁用的按钮重连后不得被误放开");

    // 2) 断线态首次渲染 HTML 必须给断线按钮打 data-offline-disabled，缺失 ref 不打
    setState({ pollConnected: false });
    const offlineHtml = renderWorkflowActionControls({
      id: "wf_off",
      status: "waiting_confirm",
      current_step_index: 0,
      steps: [
        { key: "s0", name: "起草", agents: ["w1"] },
        { key: "s1", name: "校对", agents: ["w2"] },
      ],
      step_states: [
        { index: 0, key: "s0", name: "起草", status: "waiting_confirm", round: 1, review_ref: "ref_ok", can_revise: true },
        { index: 1, key: "s1", name: "校对", status: "waiting_confirm", round: 1, review_ref: "", can_revise: false },
      ],
    });
    assert.match(offlineHtml, /data-wf-confirm="wf_off"[^>]*data-wf-review-ref="ref_ok"[^>]*disabled data-offline-disabled="1"/);
    assert.match(offlineHtml, /data-wf-revise="wf_off"[^>]*disabled data-offline-disabled="1"/);
    assert.match(offlineHtml, /data-wf-cancel="wf_off"[^>]*disabled data-offline-disabled="1"/);
    const missingRefMatch = /<button[^>]*data-wf-confirm="wf_off"[^>]*data-wf-review-ref=""[^>]*>/.exec(offlineHtml);
    assert.ok(missingRefMatch);
    assert.match(missingRefMatch[0], /\bdisabled\b/);
    assert.equal(missingRefMatch[0].includes("data-offline-disabled"), false);

    // 3) 断线期间变 busy 的按钮，重连时仍保持禁用，直至 busy 解除
    const btnBecomeBusy = makeMockButton({ title: "提交" });
    syncActionButtonDisabled(btnBecomeBusy, { disconnected: true, busy: false });
    assert.equal(btnBecomeBusy.disabled, true);
    syncActionButtonDisabled(btnBecomeBusy, { disconnected: false, busy: true });
    assert.equal(btnBecomeBusy.disabled, true);
    assert.equal(btnBecomeBusy.getAttribute("data-busy-disabled"), "1");
    syncActionButtonDisabled(btnBecomeBusy, { disconnected: false, busy: false });
    assert.equal(btnBecomeBusy.disabled, false);

    // 4) 初始在途 busy -> 断线 -> busy 结束（仍断线）-> 重连后恢复
    const btnBusyThenDisc = makeMockButton({ title: "重试" });
    syncActionButtonDisabled(btnBusyThenDisc, { disconnected: false, busy: true });
    syncActionButtonDisabled(btnBusyThenDisc, { disconnected: true, busy: true });
    syncActionButtonDisabled(btnBusyThenDisc, { disconnected: true, busy: false });
    assert.equal(btnBusyThenDisc.disabled, true);
    syncActionButtonDisabled(btnBusyThenDisc, { disconnected: false, busy: false });
    assert.equal(btnBusyThenDisc.disabled, false);

    // 5) 请求在途断线并失败后，仅本来可点的按钮标记 data-offline-disabled，原本禁用的按钮不标记
    setState({ pollConnected: true });
    globalThis.fetch = async () => {
      setState({ pollConnected: false });
      return { ok: false, status: 500, json: async () => ({ ok: false, error: "server_error", message: "boom" }) };
    };
    const btnRetry = makeMockButton({ "data-wf-retry": "wf_err" });
    const btnOtherDisabled = makeMockButton({ "data-wf-skip": "wf_err" }, { disabled: true });
    const runGroup = { querySelectorAll: () => [btnRetry, btnOtherDisabled] };
    btnRetry.closest = () => runGroup;
    bindWorkflowActionEvents(
      {
        querySelector: () => null,
        querySelectorAll: (sel) => (sel === "[data-wf-retry]" ? [btnRetry] : []),
      },
      { prefix: "wf", reloadFn: async () => {} }
    );
    btnRetry.click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(btnRetry.disabled, true);
    assert.equal(btnRetry.getAttribute("data-offline-disabled"), "1");
    assert.equal(btnOtherDisabled.disabled, true);
    assert.equal(btnOtherDisabled.getAttribute("data-offline-disabled"), null);
  } finally {
    globalThis.document = origDoc;
    globalThis.fetch = origFetch;
    setState({ pollConnected: prevPoll });
  }
});

test("PR #244 P2-4: skip 后 toast 准确区分 waiting_confirm / completed / running（中英文）", async () => {
  const prevPoll = store.pollConnected;
  const prevLocale = getLocale();
  const origDoc = globalThis.document;
  const origSkip = api.skipWorkflow;

  try {
    setState({ pollConnected: true });
    const runCase = async (locale, nextStatus) => {
      setLocale(locale, { persist: false, notify: false });
      const toastRoot = makeMockToastRoot();
      globalThis.document = setupToastDocument(toastRoot);
      api.skipWorkflow = async () => ({ ok: true, workflow_run: { id: "wf_skip", status: nextStatus } });
      const btn = makeMockButton({ "data-wf-skip": "wf_skip" });
      bindWorkflowActionEvents(
        {
          querySelector: () => null,
          querySelectorAll: (sel) => (sel === "[data-wf-skip]" ? [btn] : []),
        },
        { prefix: "wf", reloadFn: async () => {} }
      );
      btn.click();
      await new Promise((r) => setTimeout(r, 20));
      clearWorkflowActionDrafts("wf_skip");
      return toastRoot.items.map((x) => x.textContent);
    };

    assert.deepEqual(await runCase("zh-CN", "waiting_confirm"), ["已解除异常，请确认当前交付后继续"]);
    assert.deepEqual(await runCase("zh-CN", "completed"), ["已跳过当前失败，协作已完成"]);
    assert.deepEqual(await runCase("zh-CN", "running"), ["已跳过当前失败并推进下一步"]);
    assert.deepEqual(await runCase("en", "waiting_confirm"), ["Issue cleared — please confirm the current delivery to continue"]);
    assert.deepEqual(await runCase("en", "completed"), ["Skipped failed step — workflow completed"]);
    assert.deepEqual(await runCase("en", "running"), ["Skipped failed step and advanced"]);
  } finally {
    api.skipWorkflow = origSkip;
    globalThis.document = origDoc;
    setLocale(prevLocale, { persist: false, notify: false });
    setState({ pollConnected: prevPoll });
  }
});

test("PR #244 P2-4: 首页 DAG 多等待点附件按步骤归属展示，不汇总到顶部单个附件栏", () => {
  const prevState = store.state;
  const prevPoll = store.pollConnected;
  const origDoc = globalThis.document;
  globalThis.document = { getElementById: () => null, querySelector: () => null, activeElement: null };

  try {
    clearHomeTransientState();
    const now = Date.now();
    const multiRun = {
      id: "wf_multi_att",
      context_id: "ctx_multi_att",
      status: "waiting_confirm",
      current_step_index: 0,
      updated_at: now,
      steps: [
        { key: "a", name: "分支A", agents: ["w1"], depends_on: [] },
        { key: "b", name: "分支B", agents: ["w2"], depends_on: [] },
        { key: "c", name: "汇总", agents: ["w1"], depends_on: ["a", "b"] },
      ],
      step_states: [
        { index: 0, key: "a", name: "分支A", status: "waiting_confirm", round: 1, review_ref: "ref_a", can_revise: true, task_ids: ["ta"] },
        { index: 1, key: "b", name: "分支B", status: "waiting_confirm", round: 1, review_ref: "ref_b", can_revise: true, task_ids: ["tb"] },
        { index: 2, key: "c", name: "汇总", status: "pending", task_ids: [] },
      ],
      step_tasks: [
        {
          id: "ta",
          step_index: 0,
          to_agent_id: "w1",
          state: "completed",
          receipt: {
            text: "A 的文字交付",
            attachments: [{ uri: "hub://files/fil_a1", name: "alpha-report.md", mime: "text/markdown", size: 100 }],
          },
        },
        {
          id: "tb",
          step_index: 1,
          to_agent_id: "w2",
          state: "completed",
          receipt: {
            // 无正文仅附件也必须在分支 B 卡片内展示
            text: "",
            attachments: [{ uri: "hub://files/fil_b1", name: "beta-chart.png", mime: "image/png", size: 200 }],
          },
        },
      ],
    };

    setState({
      pollConnected: true,
      state: {
        seq: 1,
        agents: [
          { id: "w1", name: "助手甲", kind: "cloud", enabled: true, online: true },
          { id: "w2", name: "助手乙", kind: "cloud", enabled: true, online: true },
        ],
        devices: [],
        tasks: [],
        threads: [],
        schedules: [],
        pending_actions: [],
        pending_confirms: [multiRun],
        state_completeness: {
          tasks_total: 2,
          threads_total: 1,
          has_effective_completion: true,
          has_workflow_history: true,
          has_existing_usage: true,
          pending_actions: { auth_total: 0, auth_returned: 0, input_total: 0, input_returned: 0, total: 0, returned: 0 },
          pending_confirms: { waiting_confirm_total: 1, waiting_confirm_returned: 1, paused_error_total: 0, paused_error_returned: 0, total: 1, returned: 1 },
          active_tasks: { total: 0, returned: 0, truncated: false },
          attention_failed: { total: 0, returned: 0, truncated: false },
        },
      },
    });
    const el = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
    renderHomeView(el, async () => {});
    const html = el.innerHTML;

    const idxGroupA = html.indexOf('data-wf-step-group="wf_multi_att::0::ref_a"');
    const idxGroupB = html.indexOf('data-wf-step-group="wf_multi_att::1::ref_b"');
    const idxAttA = html.indexOf("alpha-report.md");
    const idxAttB = html.indexOf("beta-chart.png");
    assert.ok(idxGroupA > -1 && idxGroupB > idxGroupA);
    assert.ok(idxAttA > idxGroupA && idxAttA < idxGroupB, "alpha-report.md 应位于分支 A 卡片内");
    assert.ok(idxAttB > idxGroupB, "beta-chart.png 应位于分支 B 卡片内");
    assert.equal(html.slice(0, idxGroupA).includes("attachment-bar"), false, "多等待点顶部不得再渲染汇总附件栏");
    assert.equal((html.match(/class="attachment-bar"/g) || []).length, 2, "每个分支卡片内应各自渲染 1 个附件栏");
    assert.equal(html.slice(idxGroupB).includes("alpha-report.md"), false, "分支 A 附件不得出现在分支 B");
    assert.equal(html.slice(idxGroupA, idxGroupB).includes("beta-chart.png"), false, "分支 B 附件不得出现在分支 A");

    // 线程详情通过独立的 tasks 数组提供交付，不含首页的 step_tasks。
    const { step_tasks: tasks, ...workflow_run } = multiRun;
    const detail = renderThreadDetailView(buildThreadViewModel({
      context_id: multiRun.context_id, workflow_run, tasks,
    }), { expandedNodeIds: new Set(), expandedChainIds: new Set() });
    const groups = detail.split('data-wf-step-group="');
    assert.equal(groups.length, 3);
    assert.match(groups[1], /alpha-report\.md/);
    assert.doesNotMatch(groups[1], /beta-chart\.png/);
    assert.match(groups[2].split('data-wf-confirm="')[0], /beta-chart\.png/);

    // paused_error + 并行待确认分支：等待分支附件只留在分支卡片，不混入顶部受阻步骤
    const mixedRun = {
      ...multiRun,
      id: "wf_mixed_att",
      status: "paused_error",
      current_step_index: 1,
      error_message: "分支B失败",
      step_states: [
        { index: 0, key: "a", name: "分支A", status: "waiting_confirm", round: 1, review_ref: "ref_ma", can_revise: true, task_ids: ["tma"] },
        { index: 1, key: "b", name: "分支B", status: "failed", task_ids: [] },
      ],
      step_tasks: [
        {
          id: "tma",
          step_index: 0,
          to_agent_id: "w1",
          state: "completed",
          receipt: {
            text: "A 产出",
            attachments: [{ uri: "hub://files/fil_ma", name: "branch-a-only.md", mime: "text/markdown", size: 64 }],
          },
        },
        {
          id: "tmb",
          step_index: 1,
          to_agent_id: "w2",
          state: "failed",
          error_message: "出错了",
          attachments: [{ uri: "hub://files/fil_mb", name: "failed-b-input.md", mime: "text/markdown", size: 64 }],
        },
      ],
    };
    setState({
      state: {
        ...store.state,
        seq: 2,
        pending_confirms: [mixedRun],
        state_completeness: {
          ...store.state.state_completeness,
          pending_confirms: { waiting_confirm_total: 0, waiting_confirm_returned: 0, paused_error_total: 1, paused_error_returned: 1, total: 1, returned: 1 },
        },
      },
    });
    renderHomeView(el, async () => {});
    const mixedHtml = el.innerHTML;
    const idxParallelCard = mixedHtml.indexOf('data-wf-step-group="wf_mixed_att::0::ref_ma"');
    assert.ok(idxParallelCard > -1);
    assert.ok(mixedHtml.indexOf("branch-a-only.md") > idxParallelCard, "待确认分支附件不得泄漏到顶部失败步骤");
    assert.ok(mixedHtml.indexOf("failed-b-input.md") > -1 && mixedHtml.indexOf("failed-b-input.md") < idxParallelCard);
  } finally {
    globalThis.document = origDoc;
    clearHomeTransientState();
    setState({ state: prevState, pollConnected: prevPoll });
  }
});

test("PR #244 P2-5: 去除重复资格推断与幽灵别名，补齐 no_reviewable_delivery，中英文与能力变化通用回退正常", async () => {
  const prevLocale = getLocale();
  const prevPoll = store.pollConnected;
  const origFetch = globalThis.fetch;
  const origDoc = globalThis.document;
  globalThis.document = { getElementById: () => null, querySelector: () => null, activeElement: null };

  try {
    setState({ pollConnected: true });
    const agentMap = new Map([
      ["sc1", { id: "sc1", name: "脚本", kind: "device-worker", worker_kind: "script" }],
    ]);

    // 1) 无 revise_block_reason / revise_block_code 时，即使带幽灵字段与脚本/满轮次/branches 也不做重复推断
    setLocale("zh-CN", { persist: false, notify: false });
    const noReasonHtml = renderWorkflowActionControls(
      {
        id: "wf_no_infer",
        status: "waiting_confirm",
        current_step_index: 0,
        steps: [{ key: "s0", name: "步骤", agents: ["sc1"], branches: [{ key: "b1", agent: "sc1" }] }],
        step_states: [
          {
            index: 0,
            key: "s0",
            status: "waiting_confirm",
            round: 5,
            review_ref: "ref_1",
            can_revise: false,
            revise_blocked_reason: "GHOST_1",
            cannot_revise_reason: "GHOST_2",
            revise_reason: "GHOST_3",
          },
        ],
      },
      { agentMap }
    );
    assert.ok(noReasonHtml.includes("当前步骤不支持一键修改，你仍可确认继续或终止后重新派单。"));
    assert.equal(noReasonHtml.includes("GHOST_"), false);
    assert.equal(noReasonHtml.includes("固定脚本步骤"), false);
    assert.equal(noReasonHtml.includes("异构分支"), false);
    assert.equal(noReasonHtml.includes("5 轮修改上限"), false);

    // 2) 后端新增能力变化原因：中文直出、英文可逐句翻译则直出英文、无法逐句翻译则回退错误码/通用英文不泄漏中文
    const wsDriftState = {
      index: 0,
      key: "s0",
      status: "waiting_confirm",
      round: 1,
      review_ref: "ref_ws",
      can_revise: false,
      revise_block_code: "revise_agent_unavailable",
      revise_block_reason: "第 1 步（Draft） · 目标 Agent「W1」(w1) 不存在工作区「proj-a」，可选工作区：proj-b",
    };
    const wsDriftRun = {
      id: "wf_ws_drift",
      status: "waiting_confirm",
      current_step_index: 0,
      steps: [{ key: "s0", name: "Draft", agents: ["w1"] }],
      step_states: [wsDriftState],
    };
    assert.ok(renderWorkflowActionControls(wsDriftRun).includes("不存在工作区「proj-a」"));

    setLocale("en", { persist: false, notify: false });
    const wsDriftEnHtml = renderWorkflowActionControls(wsDriftRun);
    assert.match(wsDriftEnHtml, /has no workspace &quot;proj-a&quot;/);
    assert.doesNotMatch(wsDriftEnHtml, /[\u4e00-\u9fff]/);

    const unknownCapEnHtml = renderWorkflowActionControls({
      ...wsDriftRun,
      step_states: [
        {
          ...wsDriftState,
          revise_block_code: "revise_agent_unavailable",
          revise_block_reason: "第 1 步 · 原助手新增未知能力限制",
        },
      ],
    });
    assert.match(unknownCapEnHtml, /incompatible with this step&#39;s settings|unavailable/);
    assert.doesNotMatch(unknownCapEnHtml, /[\u4e00-\u9fff]/);

    const futureCodeOnlyEnHtml = renderWorkflowActionControls({
      ...wsDriftRun,
      step_states: [
        {
          ...wsDriftState,
          revise_block_code: "future_capability_changed",
          revise_block_reason: "未知新增原因",
        },
      ],
    });
    assert.match(futureCodeOnlyEnHtml, /future_capability_changed/);
    assert.doesNotMatch(futureCodeOnlyEnHtml, /[\u4e00-\u9fff]/);

    // 3) 错误码词典：补齐 no_reviewable_delivery / legacy_workflow_field_removed，清理 9 个幽灵别名
    assert.equal(
      translateErrorMessage("没有可供确认的交付", "no_reviewable_delivery"),
      "There is no reviewable delivery available. Retry the failed item or stop the workflow."
    );
    assert.equal(
      translateErrorMessage("旧参数已下线", "legacy_workflow_field_removed"),
      "Legacy workflow override parameters are no longer supported. Submit explicit steps directly."
    );
    const removedGhostCodes = [
      "playbooks_deprecated",
      "deprecated_playbook_endpoint",
      "send_back_deprecated",
      "deprecated_workflow_param",
      "stale_review_ref",
      "review_ref_conflict",
      "step_not_waiting_confirm",
      "revision_not_allowed",
      "revision_limit_reached",
    ];
    for (const ghostCode of removedGhostCodes) {
      assert.equal(
        translateErrorMessage("中文", ghostCode),
        `Action failed (${ghostCode}).`,
        `${ghostCode} 应已从前端幽灵别名表移除`
      );
    }

    // 4) isConflictError 仅认真实后端错误码（不含幽灵别名）
    setLocale("zh-CN", { persist: false, notify: false });
    const runConflictProbe = async (errorCode) => {
      let reloaded = 0;
      clearWorkflowActionDrafts("wf_cprobe");
      globalThis.fetch = async () => ({
        ok: false,
        status: 400, // 故意用非 409，测错误码识别本身
        json: async () => ({ ok: false, error: errorCode, message: "err" }),
      });
      const btn = makeMockButton({
        "data-wf-confirm": "wf_cprobe",
        "data-wf-step-index": "0",
        "data-wf-review-ref": "ref_c",
        "data-wf-step-key": "wf_cprobe::0::ref_c",
        "data-wf-action-kind": "confirm_complete",
      });
      bindWorkflowActionEvents(
        {
          querySelector: () => null,
          querySelectorAll: (sel) => (sel === "[data-wf-confirm]" ? [btn] : []),
        },
        { prefix: "wf", reloadFn: async () => { reloaded += 1; } }
      );
      btn.click();
      await new Promise((r) => setTimeout(r, 20));
      clearWorkflowActionDrafts("wf_cprobe");
      return reloaded;
    };
    assert.equal(await runConflictProbe("review_ref_mismatch"), 1);
    assert.equal(await runConflictProbe("stale_review_ref"), 0);
  } finally {
    globalThis.fetch = origFetch;
    globalThis.document = origDoc;
    setLocale(prevLocale, { persist: false, notify: false });
    setState({ pollConnected: prevPoll });
  }
});
