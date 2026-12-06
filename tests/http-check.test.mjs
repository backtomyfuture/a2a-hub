// 定时任务前置 HTTP 确定性检查（Issue #92）单元与集成回归测试。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { HubStore } from "../src/store/db.mjs";
import { TaskService } from "../src/core/task-service.mjs";
import { WorkflowService } from "../src/core/workflow-service.mjs";
import { ScheduleService } from "../src/core/schedules.mjs";
import {
  assertPublicHttpsUrl,
  extractJsonPath,
  HTTP_CHECK_SECRET_MASK,
  isForbiddenIp,
  normalizeHttpCheckConfig,
  parseSimpleJsonPath,
  redactSecrets,
  runHttpCheck,
} from "../src/core/http-check.mjs";

const PUBLIC_LOOKUP = async () => [{ address: "140.82.114.6", family: 4 }];
const METADATA_IP = [169, 254, 169, 254].join(".");

function makeJsonResponse(data, { status = 200, headers = {} } = {}) {
  const bodyText = typeof data === "string" ? data : JSON.stringify(data);
  const hdrs = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    status,
    headers: {
      get: (k) => hdrs.get(String(k).toLowerCase()) ?? null,
    },
    text: async () => bodyText,
  };
}

function makeHarness(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-http-check-"));
  const store = new HubStore(path.join(dir, "hub.db"));
  const events = [];
  store.setChangeHook((ev) => events.push(ev));
  const taskService = new TaskService(store);
  const workflowService = new WorkflowService(store, taskService);
  taskService.setWorkflowHook((ev, payload) => workflowService.handleTaskHook(ev, payload));
  const schedules = new ScheduleService(store, taskService, {
    workflowService,
    lookupFn: PUBLIC_LOOKUP,
    logger: { error() {}, warn() {}, info() {} },
  });

  store.createAgent({ id: "muse", name: "Muse", role: "leader", kind: "agent", enabled: true });
  store.createAgent({ id: "coder", name: "Coder", role: "worker", kind: "agent", enabled: true });
  store.createAgent({ id: "tester", name: "Tester", role: "worker", kind: "agent", enabled: true });

  t.after(() => {
    try { store.close(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });

  return { store, taskService, workflowService, schedules, events };
}

test("http-check: SSRF IPv4/IPv6 与 DNS 校验严格拦截非公网目标", async () => {
  for (const badIp of [
    "127.0.0.1",
    "10.0.0.1",
    "172.16.5.9",
    "192.168.1.10",
    METADATA_IP,
    "100.100.100.200",
    "0.0.0.0",
    "::1",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "::ffff:127.0.0.1",
    `::ffff:${METADATA_IP}`,
  ]) {
    assert.equal(isForbiddenIp(badIp), true, `应拦截私网/保留 IP: ${badIp}`);
  }
  assert.equal(isForbiddenIp("140.82.114.6"), false);
  assert.equal(isForbiddenIp("2606:4700:4700::1111"), false);

  await assert.rejects(
    () => assertPublicHttpsUrl("http://api.github.com/repos/a/b", { lookupFn: PUBLIC_LOOKUP }),
    (err) => err.code === "ssrf_blocked"
  );
  await assert.rejects(
    () => assertPublicHttpsUrl("https://localhost/check", { lookupFn: PUBLIC_LOOKUP }),
    (err) => err.code === "ssrf_blocked"
  );
  await assert.rejects(
    () => assertPublicHttpsUrl(`https://${METADATA_IP}/check`, { lookupFn: PUBLIC_LOOKUP }),
    (err) => err.code === "ssrf_blocked"
  );
  await assert.rejects(
    () =>
      assertPublicHttpsUrl("https://rebind.example.com/api", {
        lookupFn: async () => [{ address: "10.0.0.8", family: 4 }],
      }),
    (err) => err.code === "ssrf_blocked"
  );
});

test("http-check: 模板占位符、JSONPath、响应体上限与重定向严格校验", async () => {
  assert.throws(
    () =>
      normalizeHttpCheckConfig({
        type: "http",
        url: "https://api.github.com/{env.BAD_EXPR}",
      }),
    (err) => err.code === "invalid_check_template"
  );
  assert.throws(() => parseSimpleJsonPath("$.items[?(@.open)]"), (err) => err.code === "invalid_json_path");
  assert.throws(() => parseSimpleJsonPath("$.items[*].id"), (err) => err.code === "invalid_json_path");

  const sample = { items: [{ id: 92, title: "Issue 92" }] };
  assert.deepEqual(extractJsonPath(sample, "$.items[0].id"), { found: true, value: 92 });
  assert.deepEqual(extractJsonPath(sample, "$.items[1].id"), { found: false, value: undefined });

  const redirRes = await runHttpCheck(
    { type: "http", url: "https://api.github.com/search/issues?q=test", pick: "$.items[0]" },
    {},
    {
      lookupFn: PUBLIC_LOOKUP,
      fetchFn: async () => makeJsonResponse({}, { status: 302 }),
    }
  );
  assert.equal(redirRes.ok, false);
  assert.match(redirRes.error, /重定向/);

  const bigRes = await runHttpCheck(
    { type: "http", url: "https://api.github.com/search/issues?q=test", pick: "$.items[0]" },
    {},
    {
      lookupFn: PUBLIC_LOOKUP,
      maxBodyBytes: 64,
      fetchFn: async () => makeJsonResponse({ items: [{ body: "x".repeat(200) }] }),
    }
  );
  assert.equal(bigRes.ok, false);
  assert.match(bigRes.error, /上限/);

  assert.equal(redactSecrets("err with mock-tok-123!", ["mock-tok-123"]), "err with [REDACTED]!");
});

test("schedules + http-check: GitHub Issue 闭环回归（空转零记录、命中建单、去重防自激、密钥脱敏）", async (t) => {
  const { store, schedules, events } = makeHarness(t);
  const fakeSecret = "mock-github-val-92-xyz";
  const baseNow = Date.parse("2026-12-06T08:00:00Z");

  // 保存阶段即拦截内网 SSRF 目标
  assert.throws(
    () =>
      schedules.upsertHubSchedule(
        "bad-ssrf",
        {
          name: "非法内网巡检",
          every: "5m",
          task_template: {
            check: { type: "http", url: `http://${METADATA_IP}/check` },
            steps: [{ name: "评审", agents: ["muse"] }],
          },
        },
        { now: baseNow }
      ),
    (err) => err.code === "ssrf_blocked"
  );

  // 创建合法的 GitHub Issue 5 分钟巡检定时
  schedules.upsertHubSchedule(
    "gh-issue-watch",
    {
      name: "GitHub 新 Issue 闭环",
      every: "5m",
      task_template: {
        title: "GitHub 闭环",
        input_text: "请按规范评审并推进此 Issue。",
        check: {
          type: "http",
          preset: "github_issues",
          method: "GET",
          url: "https://api.github.com/search/issues?q=repo:{params.repo}+is:issue+is:open+label:{params.label}&sort=created&order=asc&per_page=1",
          headers: {
            Authorization: "Bearer {secret:params.github_token}",
            Accept: "application/vnd.github+json",
          },
          pick: "$.items[0]",
          dedup_key: "$.id",
          inject_fields: ["number", "title", "html_url", "body"],
        },
        params: {
          repo: "backtomyfuture/a2a-hub",
          label: "ai-todo",
          github_token: fakeSecret,
        },
        steps: [
          { name: "独立评审", agents: ["muse"], gate: true },
          { name: "编码实现", agents: ["coder"] },
          { name: "回归测试", agents: ["tester"] },
        ],
        summarize_by: "muse",
      },
    },
    { now: baseNow }
  );

  // 控制台读取列表时，密钥必须脱敏为 ***
  const listed = schedules.listWithStatus(null, baseNow);
  const item = listed.find((s) => s.id === "gh-issue-watch");
  assert.equal(item.task_template.params.github_token, HTTP_CHECK_SECRET_MASK);

  // 编辑其他字段并回传脱敏占位符 *** 时，不覆盖真实密钥
  schedules.upsertHubSchedule(
    "gh-issue-watch",
    {
      name: "GitHub 新 Issue 闭环（已改名）",
      task_template: {
        ...item.task_template,
        params: { ...item.task_template.params, github_token: HTTP_CHECK_SECRET_MASK },
      },
    },
    { now: baseNow + 1000 }
  );
  const storedAfterEdit = store.getSchedule("__hub__", "gh-issue-watch");
  assert.equal(storedAfterEdit.task_template.params.github_token, fakeSecret);

  // 同步 tick() 跳过带 check 的定时任务，不破坏存量行为
  const syncRes = schedules.tick(baseNow + 6 * 60_000);
  assert.equal(syncRes.dispatched.length, 0);
  assert.equal(store.listWorkflowRuns({ limit: 20 }).length, 0);

  // 1) 无新 Issue 轮次：零 workflow_run、零 task、recent_ticks 记 noop
  let seenAuthHeader = "";
  const rEmpty = await schedules.tickAsync(baseNow + 6 * 60_000, {
    fetchFn: async (_url, init) => {
      seenAuthHeader = init.headers.Authorization;
      return makeJsonResponse({ total_count: 0, items: [] });
    },
    lookupFn: PUBLIC_LOOKUP,
  });
  assert.equal(seenAuthHeader, `Bearer ${fakeSecret}`);
  assert.equal(rEmpty.noop.length, 1);
  assert.equal(rEmpty.dispatched.length, 0);
  assert.equal(store.listWorkflowRuns({ limit: 20 }).length, 0);
  assert.equal(store.listTasks({ limit: 20 }).length, 0);

  // 2) 命中 1 条新 Issue（含模拟密钥回显以验证脱敏）：正确建单并写入 _seen_ids
  const issuePayload = {
    total_count: 1,
    items: [
      {
        id: 920001,
        number: 92,
        title: "支持前置 HTTP 检查",
        html_url: "https://github.com/backtomyfuture/a2a-hub/issues/92",
        body: `需要零 LLM 巡检能力，避免泄露 ${fakeSecret}`,
      },
    ],
  };
  const rHit = await schedules.tickAsync(baseNow + 12 * 60_000, {
    fetchFn: async () => makeJsonResponse(issuePayload),
    lookupFn: PUBLIC_LOOKUP,
  });
  assert.equal(rHit.dispatched.length, 1);
  assert.equal(rHit.dispatched[0].dedup_id, "920001");

  const runs = store.listWorkflowRuns({ limit: 20 });
  assert.equal(runs.length, 1);
  assert.match(runs[0].title, /支持前置 HTTP 检查/);
  assert.match(runs[0].goal_text, /https:\/\/github\.com\/backtomyfuture\/a2a-hub\/issues\/92/);

  const tasks = store.listTasks({ limit: 20 });
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].to_agent_id, "muse");
  assert.match(tasks[0].input_text, /需要零 LLM 巡检能力/);

  // 密钥卫生：全量检查 workflow_run、task 与事件流均不得包含真实密钥
  const dumpAll = JSON.stringify({ runs, tasks, events });
  assert.equal(dumpAll.includes(fakeSecret), false, "真实密钥不得泄露到 run、task 或事件流");
  assert.equal(tasks[0].params.github_token, undefined);
  assert.equal(tasks[0].params._seen_ids, undefined);

  // _seen_ids 已落库
  const afterHitSch = store.getSchedule("__hub__", "gh-issue-watch");
  assert.deepEqual(afterHitSch.task_template.params._seen_ids, ["920001"]);

  // 结束该轮 workflow，模拟下一轮 5 分钟依然返回同一条 Issue（尚未改标签或有新评论）：应被去重为 noop
  store.updateWorkflowRun(runs[0].id, { status: "completed", completed_at: baseNow + 13 * 60_000 });
  const rDup = await schedules.tickAsync(baseNow + 18 * 60_000, {
    fetchFn: async () => makeJsonResponse(issuePayload),
    lookupFn: PUBLIC_LOOKUP,
  });
  assert.equal(rDup.dispatched.length, 0);
  assert.equal(rDup.noop.length, 1);
  assert.equal(rDup.noop[0].reason, "duplicate");
  assert.equal(store.listWorkflowRuns({ limit: 20 }).length, 1);

  // 3) Token 失效（401）：fail-closed，记 failed 并推送 schedule.failed，后续步零派发
  events.length = 0;
  const r401 = await schedules.tickAsync(baseNow + 24 * 60_000, {
    fetchFn: async () => makeJsonResponse({ message: "Bad credentials" }, { status: 401 }),
    lookupFn: PUBLIC_LOOKUP,
  });
  assert.equal(r401.failed.length, 1);
  assert.equal(r401.dispatched.length, 0);
  assert.ok(events.some((e) => e.type === "schedule.failed"));
  assert.equal(store.listWorkflowRuns({ limit: 20 }).length, 1);
});

test("schedules + http-check: POST + JSON body 兼容 Linear GraphQL / Notion Query", async (t) => {
  const { store, schedules } = makeHarness(t);
  const baseNow = Date.parse("2026-12-06T09:00:00Z");

  schedules.upsertHubSchedule(
    "linear-triage-watch",
    {
      name: "Linear Triage 巡检",
      every: "5m",
      task_template: {
        title: "Linear 需求",
        check: {
          type: "http",
          preset: "linear_issues",
          method: "POST",
          url: "https://api.linear.app/graphql",
          headers: {
            Authorization: "{secret:params.linear_key}",
          },
          body: {
            query: "query($team: String!) { issues(filter: { team: { key: { eq: $team } } }, first: 1) { nodes { id title url description } } }",
            variables: { team: "{params.team}" },
          },
          pick: "$.data.issues.nodes[0]",
          dedup_key: "$.id",
          inject_fields: ["title", "url", "description"],
        },
        params: {
          team: "A2A",
          linear_key: "mock-linear-val-abc",
        },
        steps: [{ name: "评估", agents: ["muse"] }],
      },
    },
    { now: baseNow }
  );

  let capturedMethod = "";
  let capturedBody = null;
  const res = await schedules.tickAsync(baseNow + 6 * 60_000, {
    fetchFn: async (_url, init) => {
      capturedMethod = init.method;
      capturedBody = JSON.parse(init.body);
      return makeJsonResponse({
        data: {
          issues: {
            nodes: [
              {
                id: "LIN-42",
                title: "支持 Notion 与 Linear 轮询",
                url: "https://linear.app/a2a/issue/LIN-42",
                description: "通过 POST JSON body 查询待办列表",
              },
            ],
          },
        },
      });
    },
    lookupFn: PUBLIC_LOOKUP,
  });

  assert.equal(capturedMethod, "POST");
  assert.equal(capturedBody.variables.team, "A2A");
  assert.equal(res.dispatched.length, 1);
  assert.equal(res.dispatched[0].dedup_id, "LIN-42");

  const runs = store.listWorkflowRuns({ limit: 10 });
  assert.equal(runs.length, 1);
  assert.match(runs[0].goal_text, /https:\/\/linear\.app\/a2a\/issue\/LIN-42/);
});

test("http-check 加固回归: IPv6 特殊网段/尾点域名、GraphQL 200 errors、嵌套字段与引号路径、标量去重与 Header 去重", async () => {
  for (const badIpv6 of [
    "0:0:0:0:0:0:0:1",
    "0:0:0:0:0:0:0:0",
    "0:0:0:0:0:ffff:127.0.0.1",
    "::127.0.0.1",
    "::ffff:0:127.0.0.1",
    `64:ff9b::${METADATA_IP}`,
    "64:ff9b:1::1",
    "100::1",
    "2001:0:4136:e378:8000:63bf:3fff:fdd2",
    "2001:db8::1",
    "2002:7f00:1::",
    "fec0::1",
  ]) {
    assert.equal(isForbiddenIp(badIpv6), true, `应拦截特殊/非压缩 IPv6: ${badIpv6}`);
  }

  for (const badUrl of [
    "https://localhost./check",
    "https://metadata.google.internal./check",
    "https://[::127.0.0.1]/check",
    "https://[::ffff:0:127.0.0.1]/check",
    `https://[64:ff9b::${METADATA_IP}]/check`,
    "https://[fec0::1]/check",
    "https://[2002:7f00:1::]/check",
  ]) {
    await assert.rejects(
      () => assertPublicHttpsUrl(badUrl, { lookupFn: PUBLIC_LOOKUP }),
      (err) => err.code === "ssrf_blocked",
      `应拦截 SSRF URL: ${badUrl}`
    );
  }

  // POST body 禁止裸字符串
  assert.throws(
    () =>
      normalizeHttpCheckConfig({
        type: "http",
        method: "POST",
        url: "https://api.linear.app/graphql",
        body: "{\"query\":\"{ viewer { id } }\"}",
      }),
    (err) => err.code === "invalid_check_body"
  );

  // GraphQL HTTP 200 + errors 数组必须 fail-closed
  const gqlErr = await runHttpCheck(
    {
      type: "http",
      method: "POST",
      url: "https://api.linear.app/graphql",
      body: { query: "{ issues { nodes { id } } }" },
      pick: "$.data.issues.nodes[0]",
    },
    {},
    {
      lookupFn: PUBLIC_LOOKUP,
      fetchFn: async () =>
        makeJsonResponse({
          data: null,
          errors: [{ message: "Authentication required" }],
        }),
    }
  );
  assert.equal(gqlErr.ok, false);
  assert.match(gqlErr.error, /Authentication required/);

  // dedup_key 指向对象必须 fail-closed（不得变成 [object Object]）
  const objDedup = await runHttpCheck(
    {
      type: "http",
      url: "https://api.notion.com/v1/pages",
      pick: "$.results[0]",
      dedup_key: "$.properties",
    },
    {},
    {
      lookupFn: PUBLIC_LOOKUP,
      fetchFn: async () =>
        makeJsonResponse({
          results: [{ id: "p1", properties: { Name: { title: [{ plain_text: "任务A" }] } } }],
        }),
    }
  );
  assert.equal(objDedup.ok, false);
  assert.match(objDedup.error, /标量字段/);

  // Notion 嵌套字段、中文引号属性名与大小写 Header 去重
  let capturedHeaders = null;
  const notionRes = await runHttpCheck(
    {
      type: "http",
      method: "POST",
      url: "https://api.notion.com/v1/databases/db1/query",
      headers: {
        accept: "application/vnd.custom+json",
        "user-agent": "custom-ua/1.0",
      },
      body: { page_size: 1 },
      pick: "$.results[0]",
      dedup_key: "$.id",
      inject_fields: ['properties["任务名称"].title[0].plain_text', "state.name"],
    },
    {},
    {
      lookupFn: PUBLIC_LOOKUP,
      fetchFn: async (_url, init) => {
        capturedHeaders = init.headers;
        return makeJsonResponse({
          results: [
            {
              id: "page-001",
              state: { name: "待评审" },
              properties: {
                任务名称: { title: [{ plain_text: "优化多 Agent 编排" }] },
              },
            },
          ],
        });
      },
    }
  );
  assert.equal(notionRes.ok, true);
  assert.equal(notionRes.matched, true);
  assert.match(notionRes.injected_text, /优化多 Agent 编排/);
  assert.match(notionRes.injected_text, /待评审/);
  assert.equal(Object.keys(capturedHeaders).filter((k) => k.toLowerCase() === "accept").length, 1);
  assert.equal(Object.keys(capturedHeaders).filter((k) => k.toLowerCase() === "user-agent").length, 1);
});

test("schedules + http-check 加固回归: 全出口脱敏、防密钥降级、_seen_ids 保护与并发/删停竞态", async (t) => {
  const { store, schedules } = makeHarness(t);
  const realSecret = "mock-secret-keep-safe-92";
  const baseNow = Date.parse("2026-12-06T10:00:00Z");

  // 1) 创建返回体即必须脱敏，且禁止 run: true 绕过前置检查
  assert.throws(
    () =>
      schedules.upsertHubSchedule(
        "no-sync-run",
        {
          name: "禁止同步直跑",
          every: "5m",
          run: true,
          task_template: {
            check: { type: "http", url: "https://api.github.com/search/issues?q=test" },
            steps: [{ name: "评审", agents: ["muse"] }],
          },
        },
        { now: baseNow }
      ),
    (err) => err.code === "check_schedule_async_trigger_required"
  );

  const created = schedules.upsertHubSchedule(
    "sec-watch",
    {
      name: "安全脱敏巡检",
      every: "5m",
      task_template: {
        check: {
          type: "http",
          url: "https://api.github.com/search/issues?q=repo:a/b",
          headers: { Authorization: "Bearer {secret:params.tok}" },
          pick: "$.items[0]",
          dedup_key: "$.id",
        },
        params: { tok: realSecret },
        steps: [{ name: "评审", agents: ["muse"] }],
      },
    },
    { now: baseNow }
  );
  assert.equal(created.schedule.task_template.params.tok, HTTP_CHECK_SECRET_MASK);

  // 2) 手动 triggerHubScheduleAsync 命中建单、返回体脱敏且隐藏 _seen_ids
  const trigHit = await schedules.triggerHubScheduleAsync("sec-watch", {
    now: baseNow + 1000,
    fetchFn: async () => makeJsonResponse({ items: [{ id: "id-1", title: "首单" }] }),
    lookupFn: PUBLIC_LOOKUP,
  });
  assert.equal(trigHit.schedule.task_template.params.tok, HTTP_CHECK_SECRET_MASK);
  assert.equal(trigHit.schedule.task_template.params._seen_ids, undefined);
  assert.deepEqual(store.getSchedule("__hub__", "sec-watch").task_template.params._seen_ids, ["id-1"]);

  // 3) ack 返回体同样脱敏
  const acked = schedules.ackHubSchedule("sec-watch", { now: baseNow + 2000 });
  assert.equal(acked.schedule.task_template.params.tok, HTTP_CHECK_SECRET_MASK);

  // 4) 编辑 task_template 时未传 params，原有 _seen_ids 仍必须保留；且若将 secret 降级为普通参数，旧密钥应被清除
  schedules.upsertHubSchedule(
    "sec-watch",
    {
      name: "安全脱敏巡检-无 params 更新",
      task_template: {
        check: {
          type: "http",
          url: "https://api.github.com/search/issues?q=repo:a/b",
          headers: { Authorization: "Bearer {params.tok}" },
          pick: "$.items[0]",
          dedup_key: "$.id",
        },
        steps: [{ name: "评审", agents: ["muse"] }],
      },
    },
    { now: baseNow + 3000 }
  );
  const rawAfterDowngrade = store.getSchedule("__hub__", "sec-watch");
  assert.equal(rawAfterDowngrade.task_template.params.tok, undefined, "降级为非 secret 时必须清除旧密钥");
  assert.deepEqual(rawAfterDowngrade.task_template.params._seen_ids, ["id-1"], "未传 params 时不得清空 _seen_ids");

  // 5) 并发互斥 + 挂起期间删除不复活幽灵行（先删除前序测试条目避免干扰）
  schedules.deleteHubSchedule("sec-watch");
  schedules.upsertHubSchedule(
    "race-watch",
    {
      name: "竞态测试",
      every: "5m",
      task_template: {
        check: {
          type: "http",
          url: "https://api.github.com/search/issues?q=repo:a/b",
          pick: "$.items[0]",
          dedup_key: "$.id",
        },
        steps: [{ name: "评审", agents: ["muse"] }],
      },
    },
    { now: baseNow }
  );

  let releaseFetch;
  const fetchStarted = new Promise((resolve) => {
    releaseFetch = resolve;
  });
  let unblockFetch;
  const fetchGate = new Promise((resolve) => {
    unblockFetch = resolve;
  });

  const tickPromise = schedules.tickAsync(baseNow + 6 * 60_000, {
    fetchFn: async () => {
      releaseFetch();
      await fetchGate;
      return makeJsonResponse({ items: [{ id: "id-race", title: "竞态单" }] });
    },
    lookupFn: PUBLIC_LOOKUP,
  });

  await fetchStarted;
  // 并发手动触发应被 _inFlightChecks 拦截返回 409
  await assert.rejects(
    () => schedules.triggerHubScheduleAsync("race-watch", { now: baseNow + 6 * 60_000 }),
    (err) => err.code === "check_in_flight" && err.statusCode === 409
  );
  // 挂起期间删除该定时任务
  schedules.deleteHubSchedule("race-watch");
  unblockFetch();
  const raceRes = await tickPromise;
  assert.equal(raceRes.dispatched.length, 0);
  assert.equal(store.getSchedule("__hub__", "race-watch"), null, "已删除的定时任务绝不得复活成幽灵行");
});
