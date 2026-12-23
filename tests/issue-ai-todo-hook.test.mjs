import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const WORKFLOW_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".github", "workflows", "issue-ai-todo-hook.yml");
const RAW_YAML = fs.readFileSync(WORKFLOW_PATH, "utf8").replace(/\r\n/g, "\n");
const URL_OK = "https://hub.example.test/api/v1/hooks/sch_1";
const TOKEN_OK = "ah_hk_offline_test_token_123456";

const lines = RAW_YAML.split("\n");
const start = lines.findIndex((l) => /^\s*node --input-type=module <<'AH_HOOK_SCRIPT'\s*$/.test(l));
const indent = lines[start].match(/^(\s*)/)[1];
const end = lines.indexOf(`${indent}AH_HOOK_SCRIPT`, start + 1);
const SCRIPT_SRC = lines.slice(start + 1, end).map((l) => (l ? l.slice(indent.length) : "")).join("\n") + "\n";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ah-issue-hook-"));
const SCRIPT = path.join(TMP, "hook.mjs");
const LOADER = path.join(TMP, "loader.mjs");
fs.writeFileSync(SCRIPT, SCRIPT_SRC, "utf8");
fs.writeFileSync(LOADER, `
import fs from "node:fs";
const spec = JSON.parse(fs.readFileSync(process.env.MOCK_SPEC, "utf8"));
const out = { requests: [], delays: [] };
let idx = 0;
const save = () => fs.writeFileSync(process.env.MOCK_OUT, JSON.stringify(out), "utf8");
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...a) => { out.delays.push(ms); save(); return realSetTimeout(fn, 0, ...a); };
globalThis.fetch = async (url, init = {}) => {
  out.requests.push({ url: String(url), method: init.method, redirect: init.redirect, body: init.body });
  save();
  const s = spec[Math.min(idx++, spec.length - 1)];
  if (s.throw) { const e = new TypeError("fail"); if (s.name) e.name = s.name; if (s.code) e.cause = { code: s.code }; throw e; }
  return new Response(s.json !== undefined ? JSON.stringify(s.json) : (s.raw || ""), { status: s.status ?? 200, headers: s.headers ?? { "content-type": "application/json" } });
};
`, "utf8");
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

let seq = 0;
const mkEvent = ({ action = "opened", number = 42, state = "open", labels = ["ai-todo"], eventLabel = null, fork = false, title = "t", body = "b" } = {}) => ({
  action, repository: { full_name: "backtomyfuture/a2a-hub", fork },
  issue: { number, state, title, body, user: { login: "alice" }, html_url: `https://github.com/o/r/issues/${number}`, labels: labels.map((name) => ({ name })) },
  ...(eventLabel ? { label: { name: eventLabel } } : {}),
});

async function run({ event = mkEvent(), env = { AH_HOOK_URL: URL_OK, AH_HOOK_TOKEN: TOKEN_OK }, responses = [] } = {}) {
  const dir = path.join(TMP, `c-${++seq}`); fs.mkdirSync(dir);
  const [eventPath, summaryPath, specPath, outPath] = ["event.json", "summary.md", "spec.json", "out.json"].map((f) => path.join(dir, f));
  fs.writeFileSync(eventPath, JSON.stringify(event), "utf8");
  fs.writeFileSync(specPath, JSON.stringify(responses), "utf8");
  let code = 0, stdout = "", stderr = "";
  try {
    ({ stdout, stderr } = await execFileAsync(process.execPath, ["--import", pathToFileURL(LOADER).href, SCRIPT], {
      env: { PATH: process.env.PATH || "", SYSTEMROOT: process.env.SYSTEMROOT || "", GITHUB_EVENT_PATH: eventPath, GITHUB_STEP_SUMMARY: summaryPath, MOCK_SPEC: specPath, MOCK_OUT: outPath, ...env },
      timeout: 10_000,
    }));
  } catch (e) { code = e.code ?? 1; stdout = e.stdout || ""; stderr = e.stderr || ""; }
  const summary = fs.existsSync(summaryPath) ? fs.readFileSync(summaryPath, "utf8") : "";
  const mock = fs.existsSync(outPath) ? JSON.parse(fs.readFileSync(outPath, "utf8")) : { requests: [], delays: [] };
  return { code, stdout, stderr, summary, ...mock };
}

test("工作流结构安全约束、job 级并发分组与语法检查", async () => {
  assert.ok(start >= 0 && end > start);
  assert.match(RAW_YAML, /^permissions:\s*\{\}$/m);
  assert.doesNotMatch(RAW_YAML, /actions\/checkout/);
  assert.doesNotMatch(RAW_YAML, /^concurrency:/m);
  const jobBlock = RAW_YAML.slice(RAW_YAML.indexOf("  fire-hub-hook:"), RAW_YAML.indexOf("    runs-on:"));
  assert.match(
    jobBlock,
    /^    concurrency:\n      group: issue-ai-todo-hook-\$\{\{ github\.event\.issue\.number \}\}\n      cancel-in-progress: false$/m,
  );
  assert.match(jobBlock, /^    if: >-\n/m);
  assert.match(jobBlock, /github\.event\.action == 'opened' \|\| github\.event\.action == 'reopened'/);
  assert.match(jobBlock, /github\.event\.action == 'labeled' && github\.event\.label\.name == 'ai-todo'/);
  assert.match(jobBlock, /github\.event\.action == 'unlabeled' && github\.event\.label\.name == 'ai-todo'/);
  assert.match(jobBlock, /github\.event\.action == 'closed' && contains\(github\.event\.issue\.labels\.\*\.name, 'ai-todo'\)/);
  assert.doesNotMatch(RAW_YAML.slice(RAW_YAML.indexOf("run: |")), /\$\{\{/);
  await execFileAsync(process.execPath, ["--check", SCRIPT]);
});

test("事件路由：fire / cancel（同 key）、大小写不敏感与忽略边界", async () => {
  for (const [ev, act] of [
    [mkEvent({ action: "opened", number: 1 }), "fire"],
    [mkEvent({ action: "reopened", number: 2 }), "fire"],
    [mkEvent({ action: "labeled", number: 3, eventLabel: "ai-todo" }), "fire"],
    [mkEvent({ action: "unlabeled", number: 4, labels: [], eventLabel: "ai-todo" }), "cancel"],
    [mkEvent({ action: "closed", number: 5, state: "closed" }), "cancel"],
    [mkEvent({ action: "opened", number: 6, labels: ["AI-TODO"] }), "fire"],
    [mkEvent({ action: "reopened", number: 7, labels: ["Ai-Todo"] }), "fire"],
    [mkEvent({ action: "labeled", number: 8, labels: ["AI-TODO"], eventLabel: "AI-TODO" }), "fire"],
    [mkEvent({ action: "unlabeled", number: 9, labels: [], eventLabel: "Ai-Todo" }), "cancel"],
    [mkEvent({ action: "closed", number: 10, state: "closed", labels: ["AI-TODO"] }), "cancel"],
    [mkEvent({ action: "OPENED", number: 11, state: "OPEN", labels: ["AI-TODO"] }), "fire"],
  ]) {
    const resp = {
      status: act === "fire" ? 202 : 200,
      json: { ok: true, status: act === "fire" ? "fired" : "canceled", key: `issue-${ev.issue.number}` },
    };
    const r = await run({ event: ev, responses: [resp] });
    assert.equal(r.code, 0);
    assert.equal(r.requests.length, 1);
    assert.equal(r.requests[0].redirect, "manual");
    const sent = JSON.parse(r.requests[0].body);
    assert.deepEqual({ action: sent.action, key: sent.key }, { action: act, key: `issue-${ev.issue.number}` });
  }

  // 超过 50 个标签时，末尾大写 AI-TODO 仍需保留在 payload.labels 中
  const manyLabels = [...Array.from({ length: 50 }, (_, i) => `tag-${i}`), "AI-TODO"];
  const manyRes = await run({
    event: mkEvent({ action: "opened", number: 12, labels: manyLabels }),
    responses: [{ status: 202, json: { ok: true, status: "fired", key: "issue-12" } }],
  });
  assert.equal(manyRes.code, 0);
  const keptLabels = JSON.parse(manyRes.requests[0].body).payload.labels;
  assert.equal(keptLabels.length, 50);
  assert.equal(keptLabels[49], "AI-TODO");

  for (const ev of [
    mkEvent({ action: "opened", labels: ["bug"] }),
    mkEvent({ action: "labeled", state: "closed", eventLabel: "ai-todo" }),
    mkEvent({ action: "labeled", state: "closed", labels: ["AI-TODO"], eventLabel: "AI-TODO" }),
    mkEvent({ action: "labeled", labels: ["ai-todo", "bug"], eventLabel: "bug" }),
    mkEvent({ action: "labeled", labels: ["AI-TODO", "bug"], eventLabel: "bug" }),
    mkEvent({ action: "unlabeled", eventLabel: "bug" }),
    mkEvent({ action: "closed", state: "closed", labels: ["bug"] }),
  ]) {
    const r = await run({ event: ev, env: {} });
    assert.equal(r.code, 0);
    assert.equal(r.requests.length, 0);
    assert.match(r.stdout, /status=ignored/);
  }
});

test("配置校验、fork 跳过与 16KB 截断", async () => {
  assert.equal((await run({ event: mkEvent({ fork: true }), env: {} })).code, 0);
  assert.equal((await run({ event: mkEvent({ fork: true }), env: { AH_HOOK_URL: URL_OK } })).code, 1);
  assert.equal((await run({ env: {} })).code, 1);
  assert.equal((await run({ env: { AH_HOOK_URL: "http://hub.example.test/h", AH_HOOK_TOKEN: TOKEN_OK } })).code, 1);
  assert.equal((await run({ env: { AH_HOOK_URL: `${URL_OK}?t=1`, AH_HOOK_TOKEN: TOKEN_OK } })).code, 1);
  assert.equal((await run({ env: { AH_HOOK_URL: URL_OK, AH_HOOK_TOKEN: "ghp_bad" } })).code, 1);
  const big = await run({
    event: mkEvent({ body: "🚀".repeat(3500) }),
    responses: [{ status: 202, json: { ok: true, status: "scheduled", key: "issue-42" } }],
  });
  const payload = JSON.parse(big.requests[0].body).payload;
  assert.equal(big.code, 0);
  assert.ok(Buffer.byteLength(JSON.stringify(payload), "utf8") <= 16384 && payload.body_truncated);
});

test("Hub 状态分类、key 校验与日志防泄露", async () => {
  const leak = "SECRET_LEAK\n::warning::FAKE";
  const cases = [
    ["opened", { status: 202, json: { ok: true, status: "fired", key: "issue-42" } }, 0, /status=fired/],
    ["opened", { status: 202, json: { ok: true, status: "scheduled", key: "issue-42" } }, 0, /status=scheduled/],
    ["opened", { status: 202, json: { ok: true, status: "queued_overlap", key: "issue-42" } }, 0, /status=queued_overlap/],
    ["opened", { status: 200, json: { ok: true, status: "deduped", key: "issue-42" } }, 0, /status=deduped/],
    ["opened", { status: 200, json: { ok: true, status: "paused" } }, 0, /::warning::.*status=paused.*not dispatched/],
    ["opened", { status: 200, json: { ok: true, status: "paused", key: "issue-42" } }, 0, /::warning::.*status=paused.*not dispatched/],
    ["opened", { status: 200, json: { ok: true, status: "paused_targets", key: "issue-42", reason: leak } }, 0, /::warning::.*status=paused_targets.*not dispatched/],
    ["closed", { status: 200, json: { ok: true, status: "canceled", key: "issue-42" } }, 0, /status=canceled/],
    ["closed", { status: 200, json: { ok: true, status: "noop", key: "issue-42" } }, 0, /status=noop/],
    ["unlabeled", { status: 200, json: { ok: true, status: "paused" } }, 1, /::error::.*status=paused.*cancel not applied/],
    ["closed", { status: 200, json: { ok: true, status: "paused", key: "issue-42" } }, 1, /::error::.*status=paused.*cancel not applied/],
    ["opened", { status: 202, json: { ok: true, status: "fired" } }, 1, /status=invalid_response/],
    ["opened", { status: 202, json: { ok: true, status: "scheduled" } }, 1, /status=invalid_response/],
    ["opened", { status: 202, json: { ok: true, status: "queued_overlap" } }, 1, /status=invalid_response/],
    ["opened", { status: 200, json: { ok: true, status: "deduped" } }, 1, /status=invalid_response/],
    ["opened", { status: 200, json: { ok: true, status: "paused_targets" } }, 1, /status=invalid_response/],
    ["closed", { status: 200, json: { ok: true, status: "canceled" } }, 1, /status=invalid_response/],
    ["closed", { status: 200, json: { ok: true, status: "noop" } }, 1, /status=invalid_response/],
    ["opened", { status: 202, json: { ok: true, status: "fired", key: "issue-99" } }, 1, /status=invalid_response/],
    ["opened", { status: 200, json: { ok: true, status: "paused_targets", key: "issue-99" } }, 1, /status=invalid_response/],
    ["opened", { status: 200, json: { ok: true, status: "paused", key: "issue-99" } }, 1, /status=invalid_response/],
    ["unlabeled", { status: 200, json: { ok: true, status: "paused", key: "issue-99" } }, 1, /status=invalid_response/],
    ["unlabeled", { status: 200, json: { ok: true, status: "canceled", key: "issue-99" } }, 1, /status=invalid_response/],
    ["unlabeled", { status: 202, json: { ok: true, status: "paused" } }, 1, /status=invalid_response/],
    ["opened", { status: 202, json: { ok: true, status: "paused" } }, 1, /status=invalid_response/],
    ["opened", { status: 422, json: { ok: false, status: "paused_error", error: leak } }, 1, /status=paused_error/],
    ["opened", { status: 200, headers: { "content-type": "text/html" }, raw: leak }, 1, /status=invalid_response/],
    ["opened", { status: 202, json: { ok: true, status: "canceled", key: "issue-42" } }, 1, /status=invalid_response/],
    ["opened", { status: 302, headers: { location: "https://evil.example" }, raw: leak }, 1, /status=unexpected_redirect/],
  ];

  for (const [action, resp, expectCode, re] of cases) {
    const ev = mkEvent({
      action,
      state: action === "closed" ? "closed" : "open",
      labels: action === "unlabeled" ? [] : ["ai-todo"],
      eventLabel: action === "unlabeled" ? "ai-todo" : null,
      title: leak,
      body: leak,
    });
    const r = await run({ event: ev, responses: [resp] });
    assert.equal(r.code, expectCode);
    assert.equal(r.requests.length, 1);
    assert.match(expectCode === 0 ? r.stdout : r.stderr, re);
    const all = r.stdout + r.stderr + r.summary;
    assert.ok(!all.includes("SECRET_LEAK") && !all.includes("FAKE") && !all.includes(URL_OK) && !all.includes(TOKEN_OK));
    if (expectCode === 0 && resp.json?.status?.startsWith("paused")) {
      assert.match(r.summary, /not dispatched/);
    }
    if (
      (action === "unlabeled" || action === "closed") &&
      resp.status === 200 &&
      resp.json?.status === "paused" &&
      (!resp.json.key || resp.json.key === "issue-42")
    ) {
      assert.match(r.summary, /cancel not applied/);
    }
  }
});

test("瞬态重试：fire 防重复副作用，补 UND_ERR_CONNECT_TIMEOUT 与 cancel UND_ERR_SOCKET", async () => {
  const retryFire = await run({
    responses: [
      { status: 429, headers: { "content-type": "application/json", "retry-after": "3" }, json: { ok: false, error: "rate_limited" } },
      { status: 503, raw: "down" },
      { status: 202, json: { ok: true, status: "fired", key: "issue-42" } },
    ],
  });
  assert.equal(retryFire.code, 0);
  assert.equal(retryFire.requests.length, 3);
  assert.deepEqual(retryFire.delays, [3000, 4000]);

  assert.equal((await run({ responses: [{ status: 429, json: { ok: false, error: "hook_pending_limit_exceeded" } }] })).requests.length, 1);
  assert.equal((await run({ responses: [{ status: 504 }] })).requests.length, 1);
  assert.equal((await run({ responses: [{ throw: true, name: "TimeoutError" }] })).requests.length, 1);
  assert.equal((await run({ responses: [{ throw: true, code: "ECONNRESET" }] })).requests.length, 1);
  assert.equal((await run({ responses: [{ throw: true, code: "UND_ERR_SOCKET" }] })).requests.length, 1);

  const fireRefused = await run({
    responses: [{ throw: true, code: "ECONNREFUSED" }, { status: 202, json: { ok: true, status: "fired", key: "issue-42" } }],
  });
  assert.equal(fireRefused.code, 0);
  assert.equal(fireRefused.requests.length, 2);

  const fireConnectTimeout = await run({
    responses: [
      { throw: true, code: "UND_ERR_CONNECT_TIMEOUT" },
      { status: 202, json: { ok: true, status: "fired", key: "issue-42" } },
    ],
  });
  assert.equal(fireConnectTimeout.code, 0);
  assert.equal(fireConnectTimeout.requests.length, 2);

  const cancelConnectTimeout = await run({
    event: mkEvent({ action: "unlabeled", labels: [], eventLabel: "ai-todo" }),
    responses: [
      { throw: true, code: "UND_ERR_CONNECT_TIMEOUT" },
      { status: 200, json: { ok: true, status: "canceled", key: "issue-42" } },
    ],
  });
  assert.equal(cancelConnectTimeout.code, 0);
  assert.equal(cancelConnectTimeout.requests.length, 2);

  const retryCancel = await run({
    event: mkEvent({ action: "unlabeled", labels: [], eventLabel: "ai-todo" }),
    responses: [
      { status: 504 },
      { throw: true, code: "ECONNRESET" },
      { status: 200, json: { ok: true, status: "noop", key: "issue-42" } },
    ],
  });
  assert.equal(retryCancel.code, 0);
  assert.equal(retryCancel.requests.length, 3);

  const retryCancelSocket = await run({
    event: mkEvent({ action: "unlabeled", labels: [], eventLabel: "ai-todo" }),
    responses: [
      { throw: true, code: "UND_ERR_SOCKET" },
      { status: 200, json: { ok: true, status: "noop", key: "issue-42" } },
    ],
  });
  assert.equal(retryCancelSocket.code, 0);
  assert.equal(retryCancelSocket.requests.length, 2);
});
