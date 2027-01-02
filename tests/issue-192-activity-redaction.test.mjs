import { pairTestDevice } from "./pair-fixture.mjs";
// Issue #192 回归测试：工作动态三层脱敏兜底（L1 写入 / L2 唤醒与读回 / L3 本机代理前置）与正则补洞。
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DeviceDaemon } from "../src/client/device-daemon.mjs";
import { GatewayClient } from "../src/client/gateway-client.mjs";
import { createInProcessDeviceClient, startHubRuntime } from "../src/core/hub-runtime.mjs";
import { isExactHubFileUri, redactActivityEvidence, redactSensitiveText } from "../src/core/receipt.mjs";
import { presentTaskActivity } from "../src/core/task-present.mjs";
import { hashToken } from "../src/store/db.mjs";
import { redactSensitiveDisplayText } from "../src/web/thread-view-model.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OWNER_TOKEN = "i192_owner_token";
const execFileAsync = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let seq = 0;
function unique(prefix) {
  seq += 1;
  return `${prefix}_${Date.now().toString(36)}_${seq}`;
}

async function waitFor(fn, { timeoutMs = 5000, intervalMs = 20, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw lastErr || new Error(`Timed out waiting for ${label}`);
}

async function bootHub(env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-i192-"));
  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: {
      AH_API_TOKEN: OWNER_TOKEN,
      AH_FINDING_COALESCE_MS: "25",
      ...env,
    },
    withDeviceDaemon: false,
  });
  return {
    dir,
    rt,
    owner: new GatewayClient(rt.url, { token: OWNER_TOKEN }),
    async done() {
      await rt.stop().catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function issueOAuthToken(store, actorId) {
  const client = store.createOAuthClient({
    clientName: `i192-${actorId}`,
    redirectUris: ["http://127.0.0.1:41999/cb"],
  });
  const now = Date.now();
  const accessToken = `ah_oa_${crypto.randomBytes(24).toString("base64url")}`;
  store.createOAuthGrant({
    clientId: client.client_id,
    clientName: `i192-${actorId}`,
    actorId,
    accessTokenHash: hashToken(accessToken),
    accessTokenExpiresAt: now + 3600_000,
    refreshTokenHash: hashToken(`ah_or_${crypto.randomBytes(24).toString("base64url")}`),
    refreshTokenExpiresAt: now + 86400_000,
    now,
  });
  return accessToken;
}

async function mcpCall(rt, token, name, args, id = 1) {
  const resp = await fetch(`${rt.url}/api/v1/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const json = await resp.json();
  return { status: resp.status, json };
}

async function startCoordChainWithWorker(env, { devId = "dev-i192" } = {}) {
  const devReg = await pairTestDevice(env.owner, { id: devId, name: devId, max_concurrent: 4 });
  const leaderRes = env.rt.store.createAgent({ id: unique("leader"), name: "负责人", role: "leader" });
  const workerRes = env.rt.store.createAgent({ id: unique("worker"), name: "执行器", role: "worker", device_id: devId });
  const leader = { id: leaderRes.agent.id, token: leaderRes.token };
  const worker = { id: workerRes.agent.id, token: workerRes.token };
  const leaderC = new GatewayClient(env.rt.url, { token: leader.token });
  const workerC = new GatewayClient(env.rt.url, { token: worker.token });

  const rootRes = await env.owner.dispatchTask({
    to: leader.id,
    context_id: unique("ctx_i192"),
    input_text: "Issue #192 脱敏端到端验证",
    coordinator: { enabled: true, max_rounds: 6, max_proactive_wakes: 6, deadline_sec: 3600 },
  });
  const rootId = rootRes.tasks[0].id;
  const rootClaim = await leaderC.claimTask(rootId);
  const subRes = await leaderC.dispatchTask({
    to: worker.id,
    parent_task_id: rootId,
    claim_token: rootClaim.task.claim_token,
    input_text: "子任务上报探针",
  });
  const subId = subRes.tasks[0].id;
  await leaderC.complete(rootId, { summary: "R1", text: "dispatched", claim_token: rootClaim.task.claim_token });
  const subClaim = await workerC.claimTask(subId);

  return {
    devId,
    devToken: devReg.token,
    leader,
    worker,
    leaderC,
    workerC,
    rootId,
    subId,
    subClaimToken: subClaim.task.claim_token,
  };
}

function getWakeupTasks(rt, rootId) {
  return rt.store.db.prepare(`
    SELECT id, state, input_text, attachments_json
    FROM tasks
    WHERE source = 'coordinator_wakeup'
      AND json_extract(params_json, '$.coordinator.root_task_id') = ?
    ORDER BY created_at ASC, rowid ASC
  `).all(rootId);
}

const S7_PROBES = [
  ["AKIA", "AKIAIOSFODNN7EXAMPLE"],
  ["ASIA", "ASIAIOSFODNN7EXAMPL1"],
  ["AWS_SECRET", "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"],
  ["GHP", "ghp_1234567890abcdefghij123456"],
  ["AH_OC", "ah_oc_1234567890abcdef"],
  ["AH_LOGIN", "ah_login_1234567890abcdef"],
  ["PEM_BODY", "MIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8QuKUpRKfFLfRYC9AIKjbJTWit"],
];

function buildProbeText(tag) {
  return [
    `[${tag}] 探针检查`,
    "aws_id=AWS_KEY_AKIAIOSFODNN7EXAMPLE",
    "sts_id=AWS_KEY_ASIAIOSFODNN7EXAMPL1",
    "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    "gh=ghp_1234567890abcdefghij123456",
    "oc=ah_oc_1234567890abcdef",
    "login=ah_login_1234567890abcdef",
    "-----BEGIN PRIVATE KEY-----\nMIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8QuKUpRKfFLfRYC9AIKjbJTWit\n-----END PRIVATE KEY-----",
  ].join("\n");
}

function assertNoProbes(label, text) {
  const s = String(text || "");
  for (const [name, secret] of S7_PROBES) {
    assert.equal(s.includes(secret), false, `${label} 不得包含 ${name} 明文，实际片段: ${s.slice(0, 300)}`);
  }
}

// ───────────────────────── 1. S7-B7 四入口端到端 ─────────────────────────

for (const entry of ["rest", "mcp", "in_process", "loopback"]) {
  test(`Issue #192 S7-B7 [${entry}]: SQLite/GET/Coordinator 唤醒均无明文`, async () => {
    const env = await bootHub();
    let daemon = null;
    try {
      const chain = await startCoordChainWithWorker(env);
      const probeBody = buildProbeText(entry);

      if (entry === "rest") {
        const res = await fetch(`${env.rt.url}/api/v1/tasks/${chain.subId}/activities`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${chain.worker.token}`,
          },
          body: JSON.stringify({
            kind: "finding",
            body: probeBody,
            claim_token: chain.subClaimToken,
          }),
        });
        assert.equal(res.status, 200, await res.text());
      } else if (entry === "mcp") {
        const mcpToken = issueOAuthToken(env.rt.store, chain.worker.id);
        const res = await mcpCall(env.rt, mcpToken, "a2a_report", {
          task_id: chain.subId,
          kind: "finding",
          text: probeBody,
          claim_token: chain.subClaimToken,
        });
        assert.equal(res.status, 200);
        assert.ok(!res.json.error && !res.json.result?.isError, JSON.stringify(res.json));
      } else if (entry === "in_process") {
        const inProcess = createInProcessDeviceClient({
          store: env.rt.store,
          taskService: env.rt.taskService,
          broker: env.rt.broker,
          fileStore: env.rt.fileStore,
          configDir: env.dir,
          deviceId: chain.devId,
        });
        await inProcess.reportActivity(chain.subId, {
          kind: "finding",
          body: probeBody,
          claimToken: chain.subClaimToken,
        });
      } else if (entry === "loopback") {
        const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-i192-dev-"));
        try {
          daemon = new DeviceDaemon({
            configDir: devDir,
            deviceId: chain.devId,
            hubUrl: env.rt.url,
            token: chain.devToken,
            client: new GatewayClient(env.rt.url, { token: chain.devToken }),
          });
          const reportUrl = await daemon._ensureReportServer();
          const reportToken = daemon._issueReportToken({
            taskId: chain.subId,
            agentId: chain.worker.id,
            claimToken: chain.subClaimToken,
          });
          const resp = await fetch(reportUrl, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${reportToken}`,
            },
            body: JSON.stringify({
              kind: "finding",
              body: probeBody,
              evidence: [{ type: "link", url: "https://example.com/?access_token=loopbacksecret123&page=2", label: "密钥：Abcd123456" }],
            }),
          });
          assert.equal(resp.status, 200, await resp.text());
        } finally {
          await daemon?._closeReportServer();
          fs.rmSync(devDir, { recursive: true, force: true });
        }
      }

      // 1) SQLite 直查
      const dbRows = env.rt.store.db.prepare(
        "SELECT body, evidence_json FROM task_activities WHERE task_id = ?"
      ).all(chain.subId);
      assert.equal(dbRows.length, 1);
      assertNoProbes(`${entry} SQLite body`, dbRows[0].body);
      assert.equal(dbRows[0].evidence_json.includes("loopbacksecret123"), false);
      assert.equal(dbRows[0].evidence_json.includes("Abcd123456"), false);

      // 2) GET /tasks/:id/activities（含 a2a_event.status.message.parts）
      const getResp = await fetch(`${env.rt.url}/api/v1/tasks/${chain.subId}/activities`, {
        headers: { Authorization: `Bearer ${OWNER_TOKEN}` },
      });
      assert.equal(getResp.status, 200);
      const getJson = await getResp.json();
      assert.equal(getJson.activities.length, 1);
      const item = getJson.activities[0];
      assertNoProbes(`${entry} GET body`, item.body);
      assertNoProbes(`${entry} GET a2a_event`, JSON.stringify(item.a2a_event.status.message.parts));

      // 3) Coordinator 唤醒 input_text
      const wakeups = await waitFor(() => {
        const list = getWakeupTasks(env.rt, chain.rootId);
        return list.length > 0 ? list : null;
      }, { label: `${entry} wakeup` });
      assertNoProbes(`${entry} Coordinator wakeup`, wakeups[0].input_text);
      assert.equal(wakeups[0].input_text.includes("loopbacksecret123"), false);
      assert.equal(wakeups[0].input_text.includes("Abcd123456"), false);
    } finally {
      await daemon?._closeReportServer();
      await env.done();
    }
  });
}

test("Issue #192 L3 DeviceDaemon._handleReportHttp 前置脱敏且不吞非字符串/非数组 400 校验", async () => {
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-i192-l3-"));
  const captured = [];
  const daemon = new DeviceDaemon({
    configDir: devDir,
    deviceId: "edge-mac",
    hubUrl: "http://127.0.0.1:1",
    token: "ah_dev_dummy",
    client: {
      async reportActivity(taskId, payload) {
        captured.push({ taskId, payload });
        return { activity: {}, deduplicated: false, pending_instructions: [] };
      },
    },
  });
  try {
    const reportUrl = await daemon._ensureReportServer();
    const reportToken = daemon._issueReportToken({
      taskId: "tsk_edge_1",
      agentId: "edge-mac--cli",
      claimToken: "clm_edge_1",
    });
    const post = (body) =>
      fetch(reportUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${reportToken}` },
        body: JSON.stringify(body),
      });

    const hubUri = "hub://files/0123456789abcdef0123456789abcdef";
    const evInput = [
      hubUri,
      "https://example.com/?access_token=edgequerysecret99&page=2",
      {
        type: "file",
        file_id: "0123456789abcdef0123456789abcdef",
        uri: hubUri,
        label: "report_AWS_KEY_AKIAIOSFODNN7EXAMPLE.txt",
      },
      {
        type: "link",
        url: "https://user:edgepw123@internal.example/doc",
        title: "数据库密码：EdgeSecretPass1",
      },
    ];
    const r1 = await post({
      kind: "progress",
      body: "Edge 直连 ah_oc_1234567890abcdef 与 glpat-1234567890abcdef",
      evidence: evInput,
    });
    assert.equal(r1.status, 200);
    assert.equal(captured[0].payload.body.includes("ah_oc_1234567890abcdef"), false);
    assert.equal(captured[0].payload.body.includes("glpat-1234567890abcdef"), false);
    assert.equal(captured[0].payload.evidence[0], hubUri);
    assert.equal(
      captured[0].payload.evidence[1],
      "https://example.com/?access_token=[REDACTED]&page=2",
    );
    assert.equal(captured[0].payload.evidence[2].uri, hubUri);
    assert.equal(captured[0].payload.evidence[2].label.includes("AKIAIOSFODNN7EXAMPLE"), false);
    assert.equal(captured[0].payload.evidence[3].url, "https://user:[REDACTED]@internal.example/doc");
    assert.equal(captured[0].payload.evidence[3].title.includes("EdgeSecretPass1"), false);
    // 原对象未被修改
    assert.ok(evInput[3].url.includes("edgepw123"));

    // 非字符串 body 与非数组 evidence 原样透传，保留服务端 400 校验契约
    const r2 = await post({ kind: "progress", body: 12345, evidence: "not-an-array" });
    assert.equal(r2.status, 200);
    assert.strictEqual(captured[1].payload.body, 12345);
    assert.strictEqual(captured[1].payload.evidence, "not-an-array");
  } finally {
    await daemon._closeReportServer();
    fs.rmSync(devDir, { recursive: true, force: true });
  }
});

// ───────────────────────── 2. 超 6000 字 findings Blob ─────────────────────────

test("Issue #192: 超 6000 字 coord_*_findings.md Blob 附件不含明文", async () => {
  const env = await bootHub();
  try {
    const chain = await startCoordChainWithWorker(env);
    for (let i = 0; i < 4; i++) {
      const body = `第 ${i + 1} 段发现 ${"说明".repeat(860)} ` +
        `AWS_KEY_AKIAIOSFODNN7EXAMPLE AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY ` +
        `ah_login_1234567890abcdef ghp_1234567890abcdefghij123456`;
      assert.ok(body.length <= 2000);
      await chain.workerC.post(`/api/v1/tasks/${chain.subId}/activities`, {
        kind: "finding",
        body,
        claim_token: chain.subClaimToken,
      });
    }

    const wakeups = await waitFor(() => {
      const list = getWakeupTasks(env.rt, chain.rootId);
      return list.length > 0 ? list : null;
    }, { label: "blob findings wakeup" });
    const wakeup = wakeups[0];
    assertNoProbes("blob wakeup input_text", wakeup.input_text);

    const attachments = JSON.parse(wakeup.attachments_json || "[]");
    const findingsAtt = attachments.find((a) => String(a?.name || "").includes("findings.md"));
    assert.ok(findingsAtt, `应生成 findings.md 附件，实得: ${wakeup.attachments_json}`);
    const fileId = findingsAtt.file_id || findingsAtt.id || String(findingsAtt.uri || "").replace("hub://files/", "");
    const blobObj = env.rt.fileStore.readBuffer(fileId);
    const blobText = blobObj.buffer.toString("utf8");
    assert.ok(blobText.length > 6000, `附件全文应超过 6000 字，实得 ${blobText.length}`);
    assertNoProbes("coord findings blob", blobText);
  } finally {
    await env.done();
  }
});

// ───────────────────────── 3. evidence 四形态 + 第 390 字边界 ─────────────────────────

test("Issue #192: evidence 四形态、第 390 字截断边界与脱敏后 URL 二次校验", async () => {
  const env = await bootHub();
  try {
    const chain = await startCoordChainWithWorker(env);
    const secretFilename = "export-ghp_1234567890abcdefghij123456.txt";
    const uploaded = env.rt.fileStore.put({
      name: secretFilename,
      mime: "text/plain",
      buffer: Buffer.from("hello"),
      ownerNode: chain.worker.id,
      contextId: env.rt.store.getTask(chain.subId).context_id,
    });
    const fileUri = `hub://files/${uploaded.id}`;
    const longPrefix = "https://example.com/r/" + "a".repeat(368); // length = 390
    const boundaryGhp = "ghp_9876543210zyxwvutsrq987654";
    const longUrl = `${longPrefix}/${boundaryGhp}`;

    const resp = await fetch(`${env.rt.url}/api/v1/tasks/${chain.subId}/activities`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${chain.worker.token}`,
      },
      body: JSON.stringify({
        kind: "finding",
        body: "evidence 检查",
        claim_token: chain.subClaimToken,
        evidence: [
          { type: "link", url: "https://example.com/list?access_token=qsecret12345678&page=2" },
          { type: "link", url: "https://u:mybasicpw@host.internal/path" },
          { type: "ref", ref: "doc-1", label: "说明 数据库密码：LabelSecret99" },
          { type: "file", file_id: uploaded.id },
          { type: "link", url: longUrl },
        ],
      }),
    });
    const respText = await resp.text();
    assert.equal(resp.status, 200, respText);
    const data = JSON.parse(respText);
    const ev = data.activity.evidence;
    assert.equal(ev.length, 5);

    // 1) ?access_token=...&page=2：密文清零且 &page=2 保留
    assert.equal(ev[0].ref.includes("qsecret12345678"), false);
    assert.ok(ev[0].ref.endsWith("&page=2"), `应保留 &page=2，实得 ${ev[0].ref}`);
    // 2) https://u:pw@host
    assert.equal(ev[1].ref.includes("mybasicpw"), false);
    assert.ok(ev[1].ref.includes("u:") && ev[1].ref.includes("@host.internal/path"), ev[1].ref);
    // 3) 含密文 label
    assert.equal(ev[2].label.includes("LabelSecret99"), false);
    assert.ok(ev[2].label.includes("[REDACTED]"), ev[2].label);
    // 4) 文件附件证据：file_id 与 uri 不变，label 文件名脱敏
    assert.equal(ev[3].file_id, uploaded.id);
    assert.equal(ev[3].uri, fileUri);
    assert.equal(ev[3].label.includes("ghp_9876543210"), false);
    assert.equal(ev[3].label.includes("ghp_1234567890abcdefghij123456"), false);
    assert.ok(ev[3].label.includes("[REDACTED]"), ev[3].label);
    // 5) 第 390 字处 ghp_... 不残留半截令牌
    assert.equal(ev[4].ref.length, 400);
    assert.equal(ev[4].ref.includes("ghp_"), false, `第 390 字边界不应残留 ghp_，实得尾部: ${ev[4].ref.slice(380)}`);
    assert.equal(ev[4].ref.includes("98765432"), false);

    // 脱敏后 URL 变为非法地址应返回 400
    const badUrlResp = await fetch(`${env.rt.url}/api/v1/tasks/${chain.subId}/activities`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${chain.worker.token}`,
      },
      body: JSON.stringify({
        kind: "progress",
        body: "非法链接脱敏测试",
        claim_token: chain.subClaimToken,
        evidence: [{ type: "link", url: "https://api_key=12345678" }],
      }),
    });
    assert.equal(badUrlResp.status, 400);
    const badUrlJson = await badUrlResp.json();
    assert.equal(badUrlJson.error, "invalid_evidence");
  } finally {
    await env.done();
  }
});

// ───────────────────────── 4. 脱敏膨胀不误拒 400 ─────────────────────────

test("Issue #192: 1995 字含短密钥脱敏膨胀后仍返回 200 且不断句", async () => {
  const env = await bootHub();
  try {
    const chain = await startCoordChainWithWorker(env);
    const secretPart = 'password="abcd"'; // 15 chars -> 21 chars after redaction (+6 => 2001)
    const body = "a".repeat(1995 - secretPart.length - 1) + " " + secretPart;
    assert.equal(body.length, 1995);

    const resp = await fetch(`${env.rt.url}/api/v1/tasks/${chain.subId}/activities`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${chain.worker.token}`,
      },
      body: JSON.stringify({
        kind: "progress",
        body,
        claim_token: chain.subClaimToken,
      }),
    });
    assert.equal(resp.status, 200, await resp.text());
    const saved = env.rt.store.db.prepare("SELECT body FROM task_activities WHERE task_id = ?").get(chain.subId);
    assert.equal(saved.body.includes("abcd"), false);
    assert.ok(saved.body.endsWith('password="[REDACTED]"'), `不应二次截断破坏闭合引号，实得尾部: ${saved.body.slice(-30)}`);
    assert.equal(saved.body.length, 2001);
  } finally {
    await env.done();
  }
});

// ───────────────────────── 5. 跨端 dedupe_key 幂等 ─────────────────────────

test("Issue #192: 未脱敏 REST 与已脱敏 ah report 用同一 dedupe_key 上报命中 deduplicated: true", async () => {
  const env = await bootHub();
  let daemon = null;
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-i192-dedupe-"));
  try {
    const chain = await startCoordChainWithWorker(env);
    const rawMsg = "跨端重试验证 AWS_KEY_AKIAIOSFODNN7EXAMPLE 与 password=\"supersecret\"";

    // 先由未脱敏 REST 直连写入
    const first = await fetch(`${env.rt.url}/api/v1/tasks/${chain.subId}/activities`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${chain.worker.token}`,
      },
      body: JSON.stringify({
        kind: "progress",
        body: rawMsg,
        dedupe_key: "cross-end-k1",
        claim_token: chain.subClaimToken,
      }),
    });
    assert.equal(first.status, 200);
    const firstJson = await first.json();
    assert.equal(firstJson.deduplicated, false);

    // 再由经 DeviceDaemon loopback 的 ah report CLI 用相同原文与 dedupe_key 上报
    daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId: chain.devId,
      hubUrl: env.rt.url,
      token: chain.devToken,
      client: new GatewayClient(env.rt.url, { token: chain.devToken }),
    });
    const reportUrl = await daemon._ensureReportServer();
    const reportToken = daemon._issueReportToken({
      taskId: chain.subId,
      agentId: chain.worker.id,
      claimToken: chain.subClaimToken,
    });
    const { stderr } = await execFileAsync(
      process.execPath,
      [path.join(ROOT, "bin/ah.mjs"), "report", "--dedupe", "cross-end-k1", rawMsg],
      { env: { ...process.env, AH_REPORT_URL: reportUrl, AH_REPORT_TOKEN: reportToken } },
    );
    assert.equal(stderr.includes("409"), false, `不应触发 409 冲突: ${stderr}`);

    // 也验证 REST 再次以已脱敏版本同 key 重试返回 deduplicated: true
    const second = await fetch(`${env.rt.url}/api/v1/tasks/${chain.subId}/activities`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${chain.worker.token}`,
      },
      body: JSON.stringify({
        kind: "progress",
        body: redactSensitiveText(rawMsg),
        dedupe_key: "cross-end-k1",
        claim_token: chain.subClaimToken,
      }),
    });
    const secondText = await second.text();
    assert.equal(second.status, 200, secondText);
    const secondJson = JSON.parse(secondText);
    assert.equal(secondJson.deduplicated, true);
    assert.equal(secondJson.activity.id, firstJson.activity.id);

    const cnt = env.rt.store.db.prepare(
      "SELECT COUNT(*) AS n FROM task_activities WHERE task_id = ? AND dedupe_key = ?"
    ).get(chain.subId, "cross-end-k1").n;
    assert.equal(cnt, 1);
  } finally {
    await daemon?._closeReportServer();
    fs.rmSync(devDir, { recursive: true, force: true });
    await env.done();
  }
});

// ───────────────────────── 6. 存量脏库读回与唤醒兜底 ─────────────────────────

test("Issue #192: 存量脏库直插明文行在 GET /activities、presentTaskActivity 与 Coordinator 唤醒（含截断边界）均已脱敏", async () => {
  const env = await bootHub();
  try {
    const chain = await startCoordChainWithWorker(env);
    const hubFileUri = "hub://files/abcdef0123456789abcdef0123456789";
    // 在第 395 字附近放置密钥，确保直接 SQL 脏行触发 perItemBodyLimit 截断时先脱敏再截断
    const dirtyBody = `脏库前缀 ${"文".repeat(388)} ghp_1234567890abcdefghij123456 尾文`;
    const dirtyEvidence = [
      { type: "link", ref: "https://user:dirtypwd@legacy.local/?access_token=dirtyqtok12345&page=2", label: "密钥：DirtyLabelKey1" },
      { type: "file", file_id: "abcdef0123456789abcdef0123456789", uri: hubFileUri, label: "AWS_KEY_AKIAIOSFODNN7EXAMPLE.md" },
    ];
    const nowIso = new Date().toISOString();
    const info = env.rt.store.db.prepare(`
      INSERT INTO task_activities (task_id, root_task_id, context_id, actor_id, kind, body, evidence_json, dedupe_key, created_at)
      VALUES (?, ?, ?, ?, 'finding', ?, ?, '', ?)
    `).run(
      chain.subId,
      chain.rootId,
      env.rt.store.getTask(chain.subId).context_id,
      chain.worker.id,
      dirtyBody,
      JSON.stringify(dirtyEvidence),
      nowIso,
    );
    const actId = Number(info.lastInsertRowid);

    // 1) presentTaskActivity 不修改入参原对象
    const rawObj = {
      id: actId,
      task_id: chain.subId,
      root_task_id: chain.rootId,
      context_id: "ctx",
      actor_id: chain.worker.id,
      kind: "finding",
      body: dirtyBody,
      evidence: structuredClone(dirtyEvidence),
      created_at: nowIso,
    };
    const presented = presentTaskActivity(rawObj);
    assert.equal(rawObj.body, dirtyBody, "不得修改入参 body");
    assert.ok(rawObj.evidence[0].ref.includes("dirtypwd"), "不得修改入参 evidence 对象");
    assert.equal(presented.body.includes("ghp_1234567890"), false);
    assert.equal(presented.a2a_event.status.message.parts[0].text.includes("ghp_1234567890"), false);
    assert.equal(presented.evidence[0].ref.includes("dirtypwd"), false);
    assert.equal(presented.evidence[0].ref.includes("dirtyqtok12345"), false);
    assert.ok(presented.evidence[0].ref.endsWith("&page=2"));
    assert.equal(presented.evidence[0].label.includes("DirtyLabelKey1"), false);
    assert.equal(presented.evidence[1].uri, hubFileUri);
    assert.equal(presented.evidence[1].label.includes("AKIAIOSFODNN7EXAMPLE"), false);

    // 2) GET /api/v1/tasks/:id/activities 读回已脱敏
    const getResp = await fetch(`${env.rt.url}/api/v1/tasks/${chain.subId}/activities`, {
      headers: { Authorization: `Bearer ${OWNER_TOKEN}` },
    });
    assert.equal(getResp.status, 200);
    const getJson = await getResp.json();
    const row = getJson.activities[0];
    assert.equal(row.body.includes("ghp_1234567890"), false);
    assert.equal(row.a2a_event.status.message.parts[0].text.includes("ghp_1234567890"), false);
    assert.equal(JSON.stringify(row.evidence).includes("dirtypwd"), false);
    assert.equal(JSON.stringify(row.evidence).includes("dirtyqtok12345"), false);
    assert.equal(JSON.stringify(row.evidence).includes("DirtyLabelKey1"), false);
    assert.equal(JSON.stringify(row.evidence).includes("AKIAIOSFODNN7EXAMPLE"), false);
    assert.equal(row.evidence[1].uri, hubFileUri);

    // 3) Coordinator _buildFindingsSection 带 perItemBodyLimit 截断时先脱敏再截断
    const section = env.rt.taskService.coordinatorService._buildFindingsSection(
      [{ id: actId, task_id: chain.subId, actor_id: chain.worker.id, created_at: nowIso, body: dirtyBody, evidence: dirtyEvidence }],
      { perItemBodyLimit: 400 },
    );
    assert.equal(section.includes("ghp_"), false, `截断边界不得泄露 ghp_: ${section}`);
    assert.equal(section.includes("1234567890"), false);
    assert.equal(section.includes("dirtypwd"), false);
    assert.equal(section.includes("dirtyqtok12345"), false);
    assert.equal(section.includes("DirtyLabelKey1"), false);
    assert.equal(section.includes("AKIAIOSFODNN7EXAMPLE"), false);
    assert.ok(section.includes(hubFileUri));
    assert.ok(section.includes("&page=2"));

    // 4) 触发真实调度器唤醒也已脱敏
    env.rt.taskService.coordinatorService.scheduleFindingEvaluation(chain.rootId);
    const wakeups = await waitFor(() => {
      const list = getWakeupTasks(env.rt, chain.rootId);
      return list.length > 0 ? list : null;
    }, { label: "dirty db wakeup" });
    assert.equal(wakeups[0].input_text.includes("ghp_"), false);
    assert.equal(wakeups[0].input_text.includes("dirtypwd"), false);
    assert.equal(wakeups[0].input_text.includes("dirtyqtok12345"), false);
    assert.equal(wakeups[0].input_text.includes("DirtyLabelKey1"), false);
    assert.equal(wakeups[0].input_text.includes("AKIAIOSFODNN7EXAMPLE"), false);
    assert.ok(wakeups[0].input_text.includes(hubFileUri));
  } finally {
    await env.done();
  }
});

// ───────────────────────── 7. 新正则、中文防误杀、幂等与 50 KiB 性能 ─────────────────────────

test("Issue #192: 新正则全覆盖、中文防误杀、严格幂等与 50 KiB 对抗性能 < 100ms", () => {
  const secretCases = [
    ["ah_oc_1234567890abcdef", "ah_oc_1234567890abcdef"],
    ["ah_login_1234567890abcdef", "ah_login_1234567890abcdef"],
    ["AWS_KEY_AKIAIOSFODNN7EXAMPLE", "AKIAIOSFODNN7EXAMPLE"],
    ["AWS_KEY_ASIAIOSFODNN7EXAMPL1", "ASIAIOSFODNN7EXAMPL1"],
    ["sk_live_0123456789abcdef12", "sk_live_0123456789abcdef12"],
    ["rk_test_0123456789abcdef12", "rk_test_0123456789abcdef12"],
    ["AIzaSyA0123456789_-abcdefghijklmnopqrst", "AIzaSyA0123456789_-abcdefghijklmnopqrst"],
    ["glpat-0123456789abcdef", "glpat-0123456789abcdef"],
    ["AWS_ACCESS_KEY_ID=testkey123456", "testkey123456"],
    ["access-key-id: akid12345678", "akid12345678"],
    ["password：fullwidthsecret99", "fullwidthsecret99"],
    ["Authorization：Basic dXNlcjpwYXNz", "dXNlcjpwYXNz"],
    ["https://a.test/?access_token=secret123456&page=2", "secret123456"],
    ["https://a.test/?access_token=secret123456#section", "secret123456"],
    ["数据库密码：DbPassw0rd!@", "DbPassw0rd!@"],
    ["登录口令=LoginPass99", "LoginPass99"],
    ['{"接口令牌":"iface_tok_1234"}', "iface_tok_1234"],
    ["访问密钥：'acc_key_99'", "acc_key_99"],
    ['管理密码："unclosed_zh_secret', "unclosed_zh_secret"],
    ["服务令牌：svc_token_abc123", "svc_token_abc123"],
    ["账户口令: acctpass1234", "acctpass1234"],
    ["用户密钥：usrkey123456，请保管", "usrkey123456"],
  ];

  for (const [input, secret] of secretCases) {
    const out1 = redactSensitiveText(input);
    const out2 = redactSensitiveText(out1);
    assert.equal(out1.includes(secret), false, `应脱敏 ${input}，实得 ${out1}`);
    assert.equal(out2, out1, `应严格幂等: ${input} -> ${out1} -> ${out2}`);
  }

  // 查询串分隔符保留
  assert.equal(
    redactSensitiveText("https://a.test/?access_token=secret123456&page=2"),
    "https://a.test/?access_token=[REDACTED]&page=2",
  );
  assert.equal(
    redactSensitiveText("https://a.test/?access_token=secret123456#section"),
    "https://a.test/?access_token=[REDACTED]#section",
  );
  // 中文句尾标点保留
  assert.equal(redactSensitiveText("用户密钥：usrkey123456，请保管"), "用户密钥：[REDACTED]，请保管");

  // 零误杀：纯中文说明与非凭据键必须原样保留且幂等
  const safeCases = [
    "密钥：已按文档完成轮换并校验通过",
    "口令：暂未配置无需处理",
    "已读取 password 字段说明",
    '密钥："已按文档完成轮换并校验通过"',
    '{"访问密钥": "暂未配置无需处理"}',
    "忘记密码：https://example.com/reset",
    '重置密码："https://example.com/reset"',
    'token_count: "1234", password_policy: "strict", api_key_id: "12345678"',
  ];
  for (const safe of safeCases) {
    assert.equal(redactSensitiveText(safe), safe, `不得误杀: ${safe}`);
    assert.equal(redactSensitiveText(redactSensitiveText(safe)), safe, `幂等校验: ${safe}`);
  }

  // isExactHubFileUri 与 redactActivityEvidence 边界
  assert.equal(isExactHubFileUri("hub://files/0123456789abcdef"), true);
  assert.equal(isExactHubFileUri("hub://files/0123456789abcdef?token=12345678"), false);
  const ev = redactActivityEvidence(["hub://files/0123456789abcdef?token=12345678"]);
  assert.equal(ev[0], "hub://files/0123456789abcdef?token=[REDACTED]");

  // 50 KiB 对抗噪声 < 100ms
  const hostilePayloads = [
    '数据库密码="' + "x".repeat(50 * 1024),
    "密码：" + "a".repeat(50 * 1024),
    "a_".repeat(25 * 1024) + "access_key_id=12345678",
    "AKIA" + "1".repeat(50 * 1024),
    "密钥：已按文档完成轮换".repeat(4500),
  ];
  const t0 = performance.now();
  for (const p of hostilePayloads) {
    const once = redactSensitiveText(p);
    assert.equal(redactSensitiveText(once), once);
  }
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 100, `50 KiB 对抗噪声脱敏应 < 100ms，实得 ${elapsed.toFixed(1)}ms`);
});

test("Issue #233: ah_ls_ / ah_csrf_ 脱敏、Cookie 整行脱敏回归与全仓凭据前缀防漂移静态检查", () => {
  const lsProbe = "ah_ls_1234567890abcdef123456";
  const csrfProbe = "ah_csrf_abcdef1234567890abcd";
  const lsOut = redactSensitiveText(`session=${lsProbe} token=${csrfProbe}`);
  assert.equal(lsOut.includes(lsProbe), false, `ah_ls_ 不得明文漏出: ${lsOut}`);
  assert.equal(lsOut.includes(csrfProbe), false, `ah_csrf_ 不得明文漏出: ${lsOut}`);
  assert.equal(redactSensitiveText(lsOut), lsOut, "ah_ls_/ah_csrf_ 脱敏必须幂等");

  // 既有 Cookie 头整行脱敏保持生效，且前后端 Cookie / Set-Cookie / 数组多值脱敏完全一致（P1-01 对抗回归）
  const cookieCases = [
    `Cookie: ah_local_session=${lsProbe}; sid=opaque1234; theme=dark`,
    "Cookie: sid=opaque1234; auth=opaque5678",
    "Set-Cookie: session_id=opaque9999; Path=/; HttpOnly",
    'Cookie: "sid=opaque1234"; theme=dark',
    'set-cookie: ["sid=opaque1234; Path=/", "auth=opaque5678"]',
  ];
  for (const sample of cookieCases) {
    const backend = redactSensitiveText(sample);
    const frontend = redactSensitiveDisplayText(sample);
    assert.equal(frontend, backend, `前后端 Cookie 脱敏必须一致: ${sample}`);
    assert.equal(frontend.includes("opaque1234"), false, `前端不得漏出普通会话明文: ${frontend}`);
    assert.equal(frontend.includes("opaque5678"), false, `前端不得漏出普通会话明文: ${frontend}`);
    assert.equal(frontend.includes("opaque9999"), false, `前端不得漏出 Set-Cookie 明文: ${frontend}`);
  }

  // 静态防漂移：扫描 src/ 下所有凭据前缀构造点，确保全部被 redactSensitiveText 命中
  const discoveredPrefixes = new Set();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith(".mjs")) continue;
      const src = fs.readFileSync(full, "utf8");
      for (const m of src.matchAll(/generateToken\(\s*(?:[A-Za-z_$][A-Za-z0-9_$]*\s*=\s*)?["'](ah_[a-z0-9]+_)["']\s*\)/g)) {
        discoveredPrefixes.add(m[1]);
      }
      for (const m of src.matchAll(/`(ah_[a-z0-9]+_)\$\{/g)) {
        discoveredPrefixes.add(m[1]);
      }
      for (const m of src.matchAll(/\b[A-Z0-9_]*TOKEN_PREFIX\s*=\s*["'](ah_[a-z0-9]+_)["']/g)) {
        discoveredPrefixes.add(m[1]);
      }
    }
  };
  walk(path.join(ROOT, "src"));
  assert.ok(discoveredPrefixes.has("ah_tok_"), "静态扫描应检出 ah_tok_");
  assert.ok(discoveredPrefixes.has("ah_ls_"), "静态扫描应检出 ah_ls_");
  assert.ok(discoveredPrefixes.has("ah_csrf_"), "静态扫描应检出 ah_csrf_");
  assert.ok(discoveredPrefixes.has("ah_tr_"), "静态扫描应检出 ah_tr_");
  assert.ok(discoveredPrefixes.has("ah_hk_"), "静态扫描应检出 ah_hk_");

  for (const prefix of [...discoveredPrefixes].sort()) {
    const sample = `${prefix}1234567890abcdef`;
    const redacted = redactSensitiveText(`leak=${sample}`);
    assert.equal(
      redacted.includes(sample),
      false,
      `新凭据前缀 ${prefix} 未覆盖在 redactSensitiveText 白名单中（实得: ${redacted}）`,
    );
    assert.equal(redactSensitiveText(sample), "[REDACTED]", `前缀 ${prefix} 应完整脱敏为 [REDACTED]`);
    assert.equal(
      redactSensitiveDisplayText(sample),
      "[REDACTED]",
      `前端展示脱敏 redactSensitiveDisplayText 应同步覆盖前缀 ${prefix}`,
    );
  }
});

// ───────────────────────── 8. Issue #283 裸会话类键名与转义 JSON 脱敏 ─────────────────────────

test("Issue #283: 裸会话类键名全形态覆盖、精准防误伤与前后端一致/幂等", () => {
  const secretCases = [
    // 五种裸会话键名 + 大小写/前缀变体 + jsessionid/phpsessid/sessid/sess_id/connect.sid
    ["session=probe12345678", "probe12345678"],
    ["session: probe12345678", "probe12345678"],
    ["session：probe12345678", "probe12345678"],
    ['{"session": "probe12345678"}', "probe12345678"],
    ["session='probe12345678'", "probe12345678"],
    ['session="unclosedprobe1234', "unclosedprobe1234"],
    ["session='unclosedprobe1234", "unclosedprobe1234"],
    ["https://a.test/?session=probe12345678&page=2", "probe12345678"],
    ['curl -b "session=probe12345678"', "probe12345678"],
    ['document.cookie="session=probe12345678"', "probe12345678"],
    ['document.cookie="session=probe12345678; sid=other98765432"', "probe12345678"],
    ['document.cookie="session=probe12345678; sid=other98765432"', "other98765432"],
    ["sid=sidprobe1234", "sidprobe1234"],
    ["sid: sidprobe1234", "sidprobe1234"],
    ["sid：sidprobe1234", "sidprobe1234"],
    ['{"sid": "sidprobe1234"}', "sidprobe1234"],
    ["sid='sid1'", "sid1"],
    ['sid="unclosedsid1', "unclosedsid1"],
    ["https://a.test/?sid=sidprobe1234#top", "sidprobe1234"],
    ["connect.sid=s%3Aprobe123456", "s%3Aprobe123456"],
    ["auth=authprobe1234", "authprobe1234"],
    ["auth: authprobe1234", "authprobe1234"],
    ["auth：authprobe1234", "authprobe1234"],
    ['{"auth": "authprobe1234"}', "authprobe1234"],
    ["auth='auth1234'", "auth1234"],
    ['auth="unclosedauth1234', "unclosedauth1234"],
    ["https://a.test/?auth=authprobe1234&ok=1", "authprobe1234"],
    ["session_id=sid_val_12345", "sid_val_12345"],
    ["session-id: sid-val-12345", "sid-val-12345"],
    ["sessionid：sidval12345", "sidval12345"],
    ['{"sessionId": "sidCamel1234"}', "sidCamel1234"],
    ["SESSION_ID='short'", "short"],
    ["jsessionid=JSESS12345678", "JSESS12345678"],
    ["JSESSIONID: JSESS99887766", "JSESS99887766"],
    ["phpsessid=phpsess123456", "phpsess123456"],
    ["PHPSESSID: phpsess654321", "phpsess654321"],
    ["sessid=rawsess123456", "rawsess123456"],
    ["sess_id=rawsess654321", "rawsess654321"],
    ["app_session=appsess123456", "appsess123456"],
    ["user_session_id: usersess12345", "usersess12345"],
    ["ah_local_session=localprobe123", "localprobe123"],
    ["x-auth: xauthprobe123", "xauthprobe123"],
    ["x-session-id: xsessprobe123", "xsessprobe123"],
    // 裸 session / auth 精准边界：= 形态、>= 16 位纯小写、带数字/大写、sid / session_id / 前缀键均照常脱敏
    ["session=recording", "recording"],
    ["auth=required", "required"],
    ["session: abcdefghijklmnop", "abcdefghijklmnop"],
    ["session: Recording", "Recording"],
    ["sid: recording", "recording"],
    ["session_id: recording", "recording"],
    ["sessionid: recording", "recording"],
    ["app_session: recording", "recording"],
    ['{"sid": "录制完成"}', "录制完成"],
    ['{"session": "录制完成 token123"}', "token123"],
    // 中文与凭据混写：仅脱敏前导 ASCII 凭据并保留中文标点/正文
    ["session：probe12345678，请勿外传", "probe12345678"],
    // auth URL 内嵌敏感参数仍被脱敏
    ['{"auth": "https://a.test/?token=secret123456&p=1"}', "secret123456"],
    ["auth: https://a.test/?sid=secret123456", "secret123456"],
  ];

  for (const [input, secret] of secretCases) {
    const out = redactSensitiveText(input);
    const ui = redactSensitiveDisplayText(input);
    assert.equal(out.includes(secret), false, `后端应脱敏 ${secret}: ${input} => ${out}`);
    assert.equal(ui, out, `前后端脱敏应逐字节一致: ${input}`);
    assert.equal(redactSensitiveText(out), out, `后端应严格幂等: ${input} => ${out}`);
    assert.equal(redactSensitiveDisplayText(ui), ui, `前端应严格幂等: ${input} => ${ui}`);
  }

  assert.equal(
    redactSensitiveText("session：probe12345678，请勿外传"),
    "session：[REDACTED]，请勿外传",
  );
  assert.equal(
    redactSensitiveText("https://a.test/?session=probe12345678&page=2"),
    "https://a.test/?session=[REDACTED]&page=2",
  );
  assert.equal(
    redactSensitiveText('{"auth": "https://a.test/?token=secret123456&p=1"}'),
    '{"auth": "[REDACTED]"}',
  );
  assert.equal(
    redactSensitiveText("auth: https://a.test/?sid=secret123456"),
    "auth: [REDACTED][REDACTED]",
  );

  // 防误伤对照组：原样保留且前后端一致、幂等
  const safeCases = [
    "session: recording started",
    "session: completed",
    "session: terminated",
    "session：录制完成后自动归档",
    "session: 录制v2完成后归档",
    "session：v2版本录制完成后归档",
    "auth: required",
    "auth: disabled",
    "auth: anonymous",
    "auth: authenticated",
    "auth：需要机主审批才能继续",
    "auth: true",
    '{"auth": false}',
    '{"session": null}',
    '{"session": "录制完成"}',
    '{"auth": "需要机主审批"}',
    "auth: https://example.com/login",
    '{"auth": "https://example.com/login"}',
    "session_timeout=3600",
    'session_count: "12"',
    'session_name: "demo"',
    'auth_mode: "oauth"',
    'auth_type: "bearer"',
    'author: "backtomyfuture"',
    'authority: "root"',
    'oauth: "enabled"',
    'sidebar: "open"',
    'consider: "something"',
    'recession: "data"',
  ];

  for (const safe of safeCases) {
    assert.equal(redactSensitiveText(safe), safe, `后端不得误伤: ${safe}`);
    assert.equal(redactSensitiveDisplayText(safe), safe, `前端不得误伤: ${safe}`);
    assert.equal(redactSensitiveText(redactSensitiveText(safe)), safe, `应严格幂等: ${safe}`);
  }
});

test("Issue #283: 转义 JSON（单/双/三重、等号、内嵌引号、尾反斜杠、截断、Cookie 数组与叠加形态）及 50 KiB 性能", () => {
  const innerSecretObj = {
    token: "tokEsc123456",
    api_key: "keyEsc123456",
    password: "pwdEsc123456",
    session: "sessEsc12345",
    sid: "sidEsc123456",
    auth: "authEsc12345",
    session_id: "sessIdEsc123",
    sessionid: "sessidEsc123",
    数据库密码: "zhDbPass1234",
  };
  const layer1 = JSON.stringify({ payload: JSON.stringify(innerSecretObj) });
  const layer2 = JSON.stringify({ wrap: JSON.stringify({ payload: JSON.stringify(innerSecretObj) }) });
  const layer3 = JSON.stringify({ l1: JSON.stringify({ l2: JSON.stringify({ payload: JSON.stringify(innerSecretObj) }) }) });

  for (const [label, input, depth] of [
    ["单层转义", layer1, 1],
    ["双重转义", layer2, 2],
    ["三重转义", layer3, 3],
  ]) {
    const out = redactSensitiveText(input);
    const ui = redactSensitiveDisplayText(input);
    assert.equal(ui, out, `${label} 前后端必须一致`);
    assert.equal(redactSensitiveText(out), out, `${label} 必须严格幂等`);
    for (const secret of Object.values(innerSecretObj)) {
      assert.equal(out.includes(secret), false, `${label} 不得漏出 ${secret}: ${out}`);
    }
    // 验证每一层 JSON.parse 均合法
    let cur = JSON.parse(out);
    for (let i = 0; i < depth; i += 1) {
      const nextStr = cur.l1 ?? cur.l2 ?? cur.wrap ?? cur.payload;
      cur = JSON.parse(nextStr);
    }
    assert.equal(cur.token, "[REDACTED]");
    assert.equal(cur.session, "[REDACTED]");
    assert.equal(cur.数据库密码, "[REDACTED]");
  }

  // 值内嵌转义引号 & 值尾带反斜杠（单/双/三重嵌套均保持外层及内层 JSON 合法）
  const embeddedRaw = String.raw`\"my\\\"pass1234\"`;
  const embeddedEq = `password=${embeddedRaw}`;
  const embeddedOut = redactSensitiveText(embeddedEq);
  assert.equal(embeddedOut.includes("pass1234"), false, `内嵌转义引号不得漏出: ${embeddedOut}`);
  assert.equal(redactSensitiveDisplayText(embeddedEq), embeddedOut);
  assert.equal(redactSensitiveText(embeddedOut), embeddedOut);

  const nestedEmbedded1 = JSON.stringify({ s: JSON.stringify({ password: 'my"pass1234' }) });
  const nestedEmbedded2 = JSON.stringify({ a: JSON.stringify({ b: JSON.stringify({ password: 'my"pass1234' }) }) });
  for (const sample of [nestedEmbedded1, nestedEmbedded2]) {
    const out = redactSensitiveText(sample);
    assert.equal(out.includes("pass1234"), false, `嵌套内嵌引号不得漏出: ${out}`);
    assert.equal(redactSensitiveDisplayText(sample), out);
    assert.equal(redactSensitiveText(out), out);
    assert.doesNotThrow(() => JSON.parse(out));
  }
  assert.equal(JSON.parse(JSON.parse(redactSensitiveText(nestedEmbedded1)).s).password, "[REDACTED]");
  assert.equal(JSON.parse(JSON.parse(JSON.parse(redactSensitiveText(nestedEmbedded2)).a).b).password, "[REDACTED]");

  const tailBs1 = JSON.stringify({ s: JSON.stringify({ token: "abc\\" }) });
  const tailBs2 = JSON.stringify({ a: JSON.stringify({ b: JSON.stringify({ token: "abc\\" }) }) });
  const tailBs3 = JSON.stringify({ a: JSON.stringify({ b: JSON.stringify({ c: JSON.stringify({ token: "abc\\" }) }) }) });
  for (const [sample, levels] of [[tailBs1, 2], [tailBs2, 3], [tailBs3, 4]]) {
    const out = redactSensitiveText(sample);
    assert.equal(out.includes("abc"), false, `尾反斜杠值不得漏出: ${out}`);
    assert.equal(redactSensitiveDisplayText(sample), out);
    assert.equal(redactSensitiveText(out), out);
    let parsed = JSON.parse(out);
    for (let i = 1; i < levels; i += 1) {
      parsed = JSON.parse(parsed.a ?? parsed.b ?? parsed.c ?? parsed.s);
    }
    assert.equal(parsed.token, "[REDACTED]");
  }

  // 转义等号形态、截断未闭合转义 JSON、转义 set-cookie 数组、叠加形态与中文防误伤
  const extraCases = [
    ['token=\\"eqSecret1234\\"', "eqSecret1234", 'token=\\"[REDACTED]\\"'],
    ['token=\\\\\\"eqSecret5678\\\\\\"', "eqSecret5678", 'token=\\\\\\"[REDACTED]\\\\\\"'],
    ["token=\\'sqSecret1234\\'", "sqSecret1234", "token=\\'[REDACTED]\\'"],
    ['{"msg": "{\\"token\\": \\"truncSecret1234"}', "truncSecret1234", '{"msg": "{\\"token\\": \\"[REDACTED]"}'],
    ['{"outer": "{\\"inner\\": \\"{\\\\\\"session\\\\\\": \\\\\\"truncDouble12\\"}"}', "truncDouble12", '{"outer": "{\\"inner\\": \\"{\\\\\\"session\\\\\\": \\\\\\"[REDACTED]\\"}"}'],
    ['{"raw": "{\\"set-cookie\\": [\\"foo=secret123456; Path=/\\", \\"bar=secret654321\\"]}"}', "secret123456", '{"raw": "{\\"set-cookie\\": [\\"[REDACTED]\\"]}"}'],
    ['{"raw": "{\\\\\\"set-cookie\\\\\\": [\\\\\\"foo=deepSecret1234\\\\\\"]}"}', "deepSecret1234", '{"raw": "{\\\\\\"set-cookie\\\\\\": [\\\\\\"[REDACTED]\\\\\\"]}"}'],
    ['{"raw": "set-cookie: [\\"foo=unquotedKeySecret\\"]"}', "unquotedKeySecret", '{"raw": "set-cookie: [\\"[REDACTED]\\"]"}'],
    ['{"raw": "{\\"set-cookie\\": [\\"foo=a]bSecret123; Path=/\\", \\"bar=bSecret456\\"]}"}', "bSecret456", '{"raw": "{\\"set-cookie\\": [\\"[REDACTED]\\"]}"}'],
    ['{"cmd": "curl -b \\"session=probe12345678\\""}', "probe12345678", '{"cmd": "curl -b \\"session=[REDACTED]\\""}'],
    ['{"url": "https://a.test/?session=probe12345678\\""}', "probe12345678", '{"url": "https://a.test/?session=[REDACTED]\\""}'],
    ['{"h": "Authorization: Bearer abc1234567890\\""}', "abc1234567890", '{"h": "Authorization: Bearer [REDACTED]\\""}'],
    ['{"outer": "{\\"auth\\": \\"https://a.test/?token=secret123456\\"}"}', "secret123456", '{"outer": "{\\"auth\\": \\"[REDACTED]\\"}"}'],
    ['{"a": "{\\"session\\": \\"录制完成\\", \\"sid\\": \\"录制完成\\"}"}', null, '{"a": "{\\"session\\": \\"录制完成\\", \\"sid\\": \\"[REDACTED]\\"}"}'],
    ['{"a": "{\\"密码\\": \\"这是中文说明\\"}"}', null, '{"a": "{\\"密码\\": \\"这是中文说明\\"}"}'],
    ['{"cmd": "curl -b \\"session=abcdefg\\""}', null, '{"cmd": "curl -b \\"session=abcdefg\\""}'],
    ['{"raw": "{\\"set-cookie\\": []}"}', null, '{"raw": "{\\"set-cookie\\": []}"}'],
    ['{"raw": "{\\"set-cookie\\": [\\"[REDACTED]\\"]}"}', null, '{"raw": "{\\"set-cookie\\": [\\"[REDACTED]\\"]}"}'],
    ['{"raw": "{\\\\\\"set-cookie\\\\\\": [\\\\\\"[REDACTED]\\\\\\"]}"}', null, '{"raw": "{\\\\\\"set-cookie\\\\\\": [\\\\\\"[REDACTED]\\\\\\"]}"}'],
    // 截断的转义 set-cookie 数组不吞外层 "}
    ['{"raw": "{\\"set-cookie\\": [\\"foo=truncCookie99"}', "truncCookie99", '{"raw": "{\\"set-cookie\\": [\\"[REDACTED]\\"]"}'],
    // fuzz 回归：中文转义键混写值内含英文 BARE 键时保持首轮即幂等
    ['密钥:\\"x-access-token:#api_key口令', "api_key", '密钥:\\"[REDACTED]'],
  ];

  for (const [input, secret, expected] of extraCases) {
    const out = redactSensitiveText(input);
    const ui = redactSensitiveDisplayText(input);
    assert.equal(out, expected, `输出不符: ${input}`);
    assert.equal(ui, out, `前后端必须一致: ${input}`);
    if (secret) assert.equal(out.includes(secret), false, `不得包含明文 ${secret}: ${out}`);
    assert.equal(redactSensitiveText(out), out, `必须严格幂等: ${input} => ${out}`);
    if (input.startsWith("{") && input.endsWith("}")) {
      assert.doesNotThrow(() => JSON.parse(out), `不得破坏外层 JSON.parse: ${out}`);
    }
  }

  // 50 KiB 转义/反斜杠对抗噪声：前后端单次均 < 100ms 且严格幂等
  const N = 50 * 1024;
  const rep = (s, n) => s.repeat(Math.ceil(n / s.length)).slice(0, n);
  const hostile = [
    `token=\\"${rep("\\\\", N)}`,
    rep('token=\\"a\\" ', N),
    rep('{\\"token\\": \\"ab\\"} ', N),
    rep('token=\\"' + '\\\\\\"', N),
    `token=\\"${rep('\\\\\\"', N)}`,
    rep('{\\"set-cookie\\": [\\"a=', N),
    rep("session   ", N) + '\\"x\\"',
    rep("set-cookie   ", N) + "[",
    rep('auth=\\"https://a.test/?x=', N),
  ];
  for (const p of hostile) {
    const t0 = performance.now();
    const out = redactSensitiveText(p);
    const dt = performance.now() - t0;
    const t1 = performance.now();
    const ui = redactSensitiveDisplayText(p);
    const dtUi = performance.now() - t1;
    assert.ok(dt < 100, `后端 50 KiB 对抗耗时 ${dt.toFixed(1)}ms >= 100ms`);
    assert.ok(dtUi < 100, `前端 50 KiB 对抗耗时 ${dtUi.toFixed(1)}ms >= 100ms`);
    assert.equal(ui, out, "对抗输入前后端必须一致");
    assert.equal(redactSensitiveText(out), out, "对抗输入必须严格幂等");
  }
});

test("Issue #283 红队回归: P0-1/P0-2/P1-1/P1-2/P1-3/P1-4/P2-4/P2-5 全覆盖、50 KiB 性能与 5 万次跨端 fuzz", () => {
  // 1) 必须脱敏样本（不得残留明文 secret，且前后端一致、严格幂等）
  const secretCases = [
    // P0-1: YAML 跨行、同行嵌套会话键、Base64 凭据
    ["auth:\n  password: secret1234", "secret1234", "auth:\n  password: [REDACTED]"],
    ["auth:\n  sid: secret1234", "secret1234", "auth:\n  sid: [REDACTED]"],
    ["session:\n  token: secret1234", "secret1234", "session:\n  token: [REDACTED]"],
    ["session: session_id: secret1234", "secret1234", "session: session_id: [REDACTED]"],
    ["auth: jsessionid: secret1234", "secret1234", "auth: jsessionid: [REDACTED]"],
    ["auth: bG9naW46cGFzcw==", "bG9naW46cGFzcw==", "auth: [REDACTED]"],
    // P0-2: 中文标点/分号/结构字符串联
    ["session：已过期，sid=probe12345678", "probe12345678", "session：已过期，sid=[REDACTED]"],
    ["session：abc12345x，password=secret1234", "secret1234", "session：[REDACTED]，password=[REDACTED]"],
    ["session：abc12345x，password=secret1234", "abc12345x", "session：[REDACTED]，password=[REDACTED]"],
    ["auth：失败；token=secret1234", "secret1234", "auth：失败；token=[REDACTED]"],
    ["auth: {password: secret1234}", "secret1234", "auth: {password: [REDACTED]}"],
    ['curl -b "session=probe12345678;theme=dark"', "probe12345678", 'curl -b "session=[REDACTED];theme=dark"'],
    ["session: abc12345.", "abc12345", "session: [REDACTED]"],
    // P1-1: URL 放行收紧（含空格、= 赋值、? 参数、# 锚点凭据）
    ['{"auth": "https://a.test/ Xsecret12"}', "Xsecret12", '{"auth": "[REDACTED]"}'],
    ['session="https://a.test/s/Xsecret12"', "Xsecret12", 'session="[REDACTED]"'],
    ['{"auth": "https://a.test/?code=Xsecret12"}', "Xsecret12", '{"auth": "[REDACTED]"}'],
    ['session=\\"https://a.test/s/Xsecret12\\"', "Xsecret12", 'session=\\"[REDACTED]\\"'],
    ["auth: https://app.example/cb#access_token=Xsecret12", "Xsecret12", "auth: [REDACTED][REDACTED]"],
    ["session: https://h/p;token=Xsecret12", "Xsecret12", "session: https://h/p;token=[REDACTED]"],
    // P1-2 / P2-4: 前导单双下划线与 CLI --flag 前缀
    ["_session_id=probe12345678", "probe12345678", "_session_id=[REDACTED]"],
    ["_gitlab_session=probe12345678", "probe12345678", "_gitlab_session=[REDACTED]"],
    ["__Host-session=probe12345678", "probe12345678", "__Host-session=[REDACTED]"],
    ["__Secure-sid=probe12345678", "probe12345678", "__Secure-sid=[REDACTED]"],
    ["--session-id=probe12345678", "probe12345678", "--session-id=[REDACTED]"],
    ["--sid=probe12345678", "probe12345678", "--sid=[REDACTED]"],
    ["--token=probe12345678", "probe12345678", "--token=[REDACTED]"],
    ["--api-key=probe12345678", "probe12345678", "--api-key=[REDACTED]"],
    ["--password=probe12345678", "probe12345678", "--password=[REDACTED]"],
    // P1-3: JSON 字符串内字面 \n/\r/\t、转义空白与头部截断容错
    ['{"log":"a\\nsession=probe12345678\\ntoken=tok98765432"}', "probe12345678", '{"log":"a\\nsession=[REDACTED]\\ntoken=[REDACTED]"}'],
    ['{"log":"a\\nsession=probe12345678\\ntoken=tok98765432"}', "tok98765432", '{"log":"a\\nsession=[REDACTED]\\ntoken=[REDACTED]"}'],
    ['{"log":"a\\rsession=probe12345678\\ttoken=tok98765432"}', "probe12345678", '{"log":"a\\rsession=[REDACTED]\\ttoken=[REDACTED]"}'],
    ['{"log":"a\\nsession=\\"probe12345678\\""}', "probe12345678", '{"log":"a\\nsession=\\"[REDACTED]\\""}'],
    ['{\\"session\\":\\n \\"probe12345678\\"}', "probe12345678", '{\\"session\\":\\n \\"[REDACTED]\\"}'],
    ['{\\\\\\"session\\\\\\":\\\\n  \\\\\\"probe12345678\\\\\\"}', "probe12345678", '{\\\\\\"session\\\\\\":\\\\n  \\\\\\"[REDACTED]\\\\\\"}'],
    ['{\\"set-cookie\\":\\n [\\"a=probe12345678\\"]}', "probe12345678", '{\\"set-cookie\\":\\n [\\"[REDACTED]\\"]}'],
    ['session\\": \\"probe12345678\\"', "probe12345678", 'session\\": \\"[REDACTED]\\"'],
    ['set-cookie\\": [\\"a=probe12345678\\"]', "probe12345678", 'set-cookie\\": [\\"[REDACTED]\\"]'],
    // P2-5: 中文未闭合单引号前后端逐字节一致（不补尾引号）
    ["密码：'abcd1234", "abcd1234", "密码：'[REDACTED]"],
    ["数据库密码：'unclosed12", "unclosed12", "数据库密码：'[REDACTED]"],
  ];

  for (const [input, secret, expected] of secretCases) {
    const out = redactSensitiveText(input);
    const ui = redactSensitiveDisplayText(input);
    assert.equal(out, expected, `输出不符: ${input}`);
    assert.equal(ui, out, `前后端必须一致: ${input}`);
    assert.equal(out.includes(secret), false, `不得残留明文 ${secret}: ${out}`);
    assert.equal(redactSensitiveText(out), out, `必须严格幂等: ${input} => ${out}`);
    assert.equal(redactSensitiveDisplayText(ui), ui, `前端必须严格幂等: ${input} => ${ui}`);
  }

  // 2) 防误伤对照组（原样保留且前后端一致、幂等）
  const safeCases = [
    "session: Authorization: [REDACTED]",
    "auth: password：[REDACTED]",
    "(auth: required)",
    "const auth = authenticate(req);",
    "const sid = getSessionId(ctx);",
    "session: completed.",
    "session: expired.",
    "http://auth:8080/v1/health",
    "http://auth:8080/report",
    "http://session:8080/status",
    "use crate::auth::verify_token;",
    "auth::v1::Handler",
    "auth::verify_token(req)",
    "https://app.example/cb#section",
    "auth: https://example.com/login",
    '{"auth": "https://example.com/login"}',
  ];
  for (const safe of safeCases) {
    assert.equal(redactSensitiveText(safe), safe, `后端不得误伤: ${safe}`);
    assert.equal(redactSensitiveDisplayText(safe), safe, `前端不得误伤: ${safe}`);
    assert.equal(redactSensitiveText(redactSensitiveText(safe)), safe, `应严格幂等: ${safe}`);
  }

  // 3) 新增/改写规则 50 KiB 对抗性能 < 100ms
  const N = 50 * 1024;
  const rep = (s, n) => s.repeat(Math.ceil(n / s.length)).slice(0, n);
  const newHostile = [
    rep('{\\"session\\":\\n ', N) + '\\"x\\"',
    rep("auth: session_id: ", N),
    rep("a\\nsession=", N),
    rep("--session-id=", N) + "x",
    rep("?access_token=", N),
    rep("#access_token=", N),
    `session:\\n${rep("\\\\n", N)}\\"x\\"`,
  ];
  for (const p of newHostile) {
    const t0 = performance.now();
    const out = redactSensitiveText(p);
    const dt = performance.now() - t0;
    const t1 = performance.now();
    const ui = redactSensitiveDisplayText(p);
    const dtUi = performance.now() - t1;
    assert.ok(dt < 100, `后端新增规则 50 KiB 耗时 ${dt.toFixed(1)}ms >= 100ms`);
    assert.ok(dtUi < 100, `前端新增规则 50 KiB 耗时 ${dtUi.toFixed(1)}ms >= 100ms`);
    assert.equal(ui, out, "新增规则对抗输入前后端必须一致");
    assert.equal(redactSensitiveText(out), out, "新增规则对抗输入必须严格幂等");
  }

  // 4) 50,000 次跨端一致性 + 严格幂等随机 fuzz
  let seed = 0x5f3759df;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const tokens = [
    "session", "auth", "sid", "token", "api_key", "password", "set-cookie", "cookie",
    "session_id", "jsessionid", "phpsessid", "_gitlab_session", "__Host-session",
    "--session-id", "--token", "Authorization", "密码", "密钥", "数据库密码",
    ":", "=", "：", ": ", " = ", " ", "\t", "\n", "\\n", "\\r", "\\t", "\\\\n",
    '"', '\\"', '\\\\\\"', "'", "\\'", "{", "}", "[", "]", "(", ")", ";", "；", "，", "。", "、", ",", "<", ">",
    "?", "&", "#", "://", "::", "@", ".", "!", "_", "-", "--", "__", "\\", "\\\\",
    "probe12345678", "secret1234", "abcd", "abcdefgh", "completed", "required", "expired",
    "https://a.test/", "https://a.test/?code=", "https://a.test/#", "8080/health",
    "录制完成", "已过期", "失败", "[REDACTED]", "x-access-token", "Bearer ",
    "authenticate", "getSessionId",
  ];
  for (let i = 0; i < 50_000; i += 1) {
    const len = 2 + Math.floor(rand() * 9);
    let s = "";
    for (let j = 0; j < len; j += 1) s += pick(tokens);
    const out = redactSensitiveText(s);
    const ui = redactSensitiveDisplayText(s);
    assert.equal(ui, out, `fuzz#${i} 前后端不一致: ${JSON.stringify(s)}`);
    assert.equal(redactSensitiveText(out), out, `fuzz#${i} 后端非幂等: ${JSON.stringify(s)} => ${JSON.stringify(out)}`);
  }
});

test("Issue #283 第二轮终审收口: P0-1/P0-2/P1-1/P1-2/P1-3/P2 零回归、100 KiB 性能与基线对齐", () => {
  // P0-1: 嵌套引号/转义引号/跨行键名不得被外层 auth/sid/session 吞噬
  // P1-1: 竖线分隔的会话键与后续敏感键同时脱敏
  // P1-2: 嵌套扩展键名（= / : / 空格分隔）让路保护
  // P1-3: BASE_CORE 短前段后接字面 \n/\r/\t 保持基线整段脱敏，长前段后接合法 KV 时精准分行脱敏
  // P2: 紧贴函数调用括号、裸 ::、非标准协议 host:port 与核心键基线行为对齐
  const cases = [
    // P0-1
    ['auth: "password": "secret1234"', "secret1234", 'auth: "password": "[REDACTED]"'],
    ['auth:\n  "password": "secret1234"', "secret1234", 'auth:\n  "password": "[REDACTED]"'],
    ['auth: "set-cookie": "a=secret1234; Path=/"', "secret1234", 'auth: "set-cookie": "[REDACTED]"'],
    ['auth: \\"password\\": \\"secret1234\\"', "secret1234", 'auth: \\"password\\": \\"[REDACTED]\\"'],
    ['auth: "session_id": "secret1234"', "secret1234", 'auth: "session_id": "[REDACTED]"'],
    ['sid: "数据库密码": "secret1234"', "secret1234", 'sid: "数据库密码": "[REDACTED]"'],
    ['auth: \\"数据库密码\\": \\"secret1234\\"', "secret1234", 'auth: \\"数据库密码\\": \\"[REDACTED]\\"'],
    ['auth: "password": "abcd"', "abcd", 'auth: "password": "[REDACTED]"'],
    // P1-1
    ["sid=abc12345|密码: secret1234", "secret1234", "sid=[REDACTED]|密码: [REDACTED]"],
    ["sid=abc12345|密码: secret1234", "abc12345", "sid=[REDACTED]|密码: [REDACTED]"],
    ["?sid=abc12345|密码: secret1234", "secret1234", "?sid=[REDACTED]|密码: [REDACTED]"],
    // P1-2
    ["auth: session_id= secret1234", "secret1234", "auth: session_id= [REDACTED]"],
    ["auth: session_id = secret1234", "secret1234", "auth: session_id = [REDACTED]"],
    ["auth: session_id : secret1234", "secret1234", "auth: session_id : [REDACTED]"],
    ["session: PHPSESSID = secret1234", "secret1234", "session: PHPSESSID = [REDACTED]"],
    ["auth: jsessionid = secret1234", "secret1234", "auth: jsessionid = [REDACTED]"],
    ["?sid=password: secret1234", "secret1234", "?sid=password: [REDACTED]"],
    ["?sid=session_id = secret1234", "secret1234", "?sid=session_id = [REDACTED]"],
    // P1-3
    ["password=Ab\\nsecret1234", "secret1234", "password=[REDACTED]"],
    ["AH_API_TOKEN=tok_123\\n", "tok_123", "AH_API_TOKEN=[REDACTED]"],
    ["password=Pa55word\\nsecret1234", "secret1234", "password=[REDACTED]"],
    // 严格两层收口：Layer 1 完整按原基线 HEAD 脱敏核心键（不做条件 \n 切分，密文全部清除且零基线回归）
    ['{"log":"token=tok12345678\\npassword=pwd12345678"}', "tok12345678", '{"log":"token=[REDACTED]"}'],
    ['{"log":"token=tok12345678\\npassword=pwd12345678"}', "pwd12345678", '{"log":"token=[REDACTED]"}'],
    // 多层转义 JSON 内核心键字面 \\n 保持基线整段脱敏且合法 JSON
    [
      JSON.stringify({ a: JSON.stringify({ b: "token=tok12345678\npassword=pwd12345678" }) }),
      "pwd12345678",
      JSON.stringify({ a: JSON.stringify({ b: "token=[REDACTED]" }) }),
    ],
    // P2 & 核心键严格对齐 HEAD 基线（绝不放过 :: 或非标准协议）
    ["sid=secret1234(expired)", "secret1234", "sid=[REDACTED](expired)"],
    ["session_id=f14e9a8b7c6d(user=bob)", "f14e9a8b7c6d", "session_id=[REDACTED](user=bob)"],
    ["auth::secret1234", "secret1234", "auth:[REDACTED]"],
    ["password::secret1234", "secret1234", "password:[REDACTED]"],
    ["token::secret1234", "secret1234", "token:[REDACTED]"],
    ["client_secret::secret1234", "secret1234", "client_secret:[REDACTED]"],
    ["x://token:12345/secret1234", "secret1234", "x://token:[REDACTED]"],
    ["http://token:8080/health", "8080/health", "http://token:[REDACTED]"],
    ["std::token::KindToken", "KindToken", "std::token:[REDACTED]"],
    // 200k 差分 fuzz 回归：字面 \n 核心键与嵌套值均脱敏、Base64 末尾 == 不误触发分行、严格 :: 作用域幂等
    [
      "required\\napi_key:access_key_idsession_token : __Tok987654321access_key_id",
      "Tok987654321",
      "required\\napi_key:[REDACTED] : [REDACTED]",
    ],
    [
      "api_key:12345678---token\\tauthorizationbG9naW46cGFzcw==",
      "bG9naW46cGFzcw==",
      "api_key:[REDACTED]",
    ],
    [
      "session-id::cookiecompleted密码://::jsessionid://?",
      "jsessionid",
      "session-id:[REDACTED]密码:[REDACTED]?",
    ],
    [
      "session::jsessionid令牌_token=sidphpsessidx://",
      "sidphpsessidx",
      "session:[REDACTED]令牌_token=[REDACTED]",
    ],
    [
      "auth = required令牌 = passwordK5_SESS_44332",
      "K5_SESS_44332",
      "auth = [REDACTED]令牌 = [REDACTED]",
    ],
    [
      "\ntoken=(cookieclient_secret\\rpostgres://K5_SESS_44332",
      "K5_SESS_44332",
      "\ntoken=[REDACTED]",
    ],
    [
      "Authorization:token: M2_PASS_88776set-cookieexpired;令牌phpsessid",
      "M2_PASS_88776",
      "Authorization:token: [REDACTED]",
    ],
    ["auth: sid: secret1234", "secret1234", "auth: sid: [REDACTED]"],
    ["auth: sid = secret1234", "secret1234", "auth: sid = [REDACTED]"],
  ];

  for (const [input, secret, expected] of cases) {
    const out = redactSensitiveText(input);
    const ui = redactSensitiveDisplayText(input);
    assert.equal(out, expected, `终审回归输出不符: ${input}`);
    assert.equal(ui, out, `终审回归前后端不一致: ${input}`);
    assert.equal(out.includes(secret), false, `终审回归不得泄露 ${secret}: ${out}`);
    assert.equal(redactSensitiveText(out), out, `终审回归后端非幂等: ${input} => ${out}`);
    assert.equal(redactSensitiveDisplayText(ui), ui, `终审回归前端非幂等: ${input} => ${ui}`);
  }

  // P0-2: 50 KiB / 100 KiB 尾标点与最坏重复输入性能断言均 < 100ms
  const K50 = 50 * 1024;
  const K100 = 100 * 1024;
  const worstCases = [
    "auth: " + "!".repeat(K50) + "a",
    "auth: " + "!".repeat(K100) + "a",
    "auth: " + ".".repeat(K100) + "a",
    "auth: " + "?".repeat(K100) + "a",
    "auth: " + "!".repeat(K100),
    "auth: ".repeat(Math.ceil(K100 / 6)).slice(0, K100),
    "token:\n".repeat(Math.ceil(K100 / 7)).slice(0, K100),
    "token=tok12345\\n".repeat(Math.ceil(K100 / 16)).slice(0, K100),
    "token=tok12345678\\\\n".repeat(Math.ceil(K100 / 20)).slice(0, K100),
    "password: api_key: ".repeat(Math.ceil(K100 / 19)).slice(0, K100),
  ];
  for (const payload of worstCases) {
    const t0 = performance.now();
    const out = redactSensitiveText(payload);
    const dt = performance.now() - t0;
    const t1 = performance.now();
    const ui = redactSensitiveDisplayText(payload);
    const dtUi = performance.now() - t1;
    assert.ok(dt < 100, `后端 50/100 KiB 最坏输入耗时 ${dt.toFixed(1)}ms >= 100ms (${payload.slice(0, 24)})`);
    assert.ok(dtUi < 100, `前端 50/100 KiB 最坏输入耗时 ${dtUi.toFixed(1)}ms >= 100ms (${payload.slice(0, 24)})`);
    assert.equal(ui, out, `最坏输入前后端必须一致 (${payload.slice(0, 24)})`);
    assert.equal(redactSensitiveText(out), out, `最坏输入后端必须幂等 (${payload.slice(0, 24)})`);
  }
});

test("Issue #283 第三轮严格两层收口: P0-A/P0-B/P1-C/P1-D/P1-E/P2 全回归与幂等护栏", () => {
  const S = "Zx9qK2mP7vL4";
  const cases = [
    // P0-A: 形似自定义前缀敏感键名的值不得被误判为嵌套键名而跳过
    ["password=Summer2024-secret: invalid credentials", "Summer2024-secret", "password=[REDACTED] invalid credentials"],
    ["token: my-service-token = expired", "my-service-token", "token: [REDACTED] = expired"],
    ["client_secret=Zq9x-Kf3L-sid: denied", "Zq9x-Kf3L-sid", "client_secret=[REDACTED] denied"],
    ["api_key=prod-k8s-auth: rejected", "prod-k8s-auth", "api_key=[REDACTED] rejected"],
    // P0-B: 非内置键名的尾冒号/全角冒号/引号/转义引号值照常脱敏且保留外层标点
    [`sid=${S}: session expired`, S, "sid=[REDACTED]: session expired"],
    ["session_id=f14e8a9c3b2d7e61：会话已过期", "f14e8a9c3b2d7e61", "session_id=[REDACTED]：会话已过期"],
    ["session_id=f47ac10b-58cc-4372: not found", "f47ac10b-58cc-4372", "session_id=[REDACTED]: not found"],
    [`sid="${S}": expired`, S, 'sid="[REDACTED]": expired'],
    [`sid=\\"${S}\\": expired`, S, 'sid=\\"[REDACTED]\\": expired'],
    // 短于 8 位的尾冒号值整段脱敏，绝不漏明文
    ["sid=abcdefg: session expired", "abcdefg", "sid=[REDACTED] session expired"],
    // P1-C: 扩展 Query（? / # / &）在中文标点、分号与非 ASCII 处精准截断，不跳键不吞后续敏感键
    [`?sid=abc12345，密码: ${S}`, S, "?sid=[REDACTED]，密码: [REDACTED]"],
    [`#auth=abc12345（密码: ${S}）`, S, "#auth=[REDACTED]（密码: [REDACTED]）"],
    [`&session_id=abc12345;密码: ${S}`, S, "&session_id=[REDACTED];密码: [REDACTED]"],
    // P1-D: 短值/分隔符后的紧邻核心键照常在 Layer 1 命中，多行 Cookie 放行后仍由 Layer 1 命中
    [`token=$token : ${S}`, S, "token=$token : [REDACTED]"],
    [`password=a|token = ${S}`, S, "password=a|token = [REDACTED]"],
    [`?token=a?token = ${S}`, S, "?token=a?token = [REDACTED]"],
    [`Cookie: token:\n  ${S}`, S, "Cookie: token:\n  [REDACTED]"],
    // P1-E: 中文规则先在 Layer 1 执行，避免转义引号值跨行漏掉密码
    [`sid=\\"abc12345 密码:\n${S}`, S, 'sid=\\"[REDACTED]\n[REDACTED]'],
    // P2: 单侧普通引号 Cookie 数组、7 位值尾反斜杠与字面 \n 核心键
    [`foo cookie": ["a=${S}"]`, S, 'foo cookie": ["[REDACTED]"]'],
    [`'cookie": ["a=${S}"]`, S, '\'cookie": ["[REDACTED]"]'],
    ['password=abcdefg\\"', "abcdefg", 'password=[REDACTED]\\"'],
    [`x\\ntoken=abcdefgh;password : ${S}`, S, "x\\ntoken=[REDACTED];password : [REDACTED]"],
    [`password=abcdefgh\\nrecovery=${S}`, S, "password=[REDACTED]"],
    // 第四轮红队 P1/P2 回归：Cookie 头不因前导 [REDACTED] 跳过后续 cookie，数组扩展形态不抢跑 Layer 1
    [`Cookie: [REDACTED] remember_me=${S}`, S, "Cookie:[REDACTED]"],
    [`cookie: \\"ghp_abcdefghijklmnopqrstuvwx\\"; remember_me=${S}`, S, "cookie: [REDACTED]"],
    [`Set-Cookie: \\"sk-proj-abcdefghij1234567890\\"; csrftoken=${S}; Path=/`, S, "Set-Cookie: [REDACTED]"],
    [`cookie:\n[a=1];remember_me=${S}`, S, "cookie:\n[REDACTED]"],
    [`Cookie:[\\"\\"]remember_me=${S}`, S, 'Cookie:["[REDACTED]"]'],
    [`Set-Cookie:[\\\\\\"@host]"?\\"${S}`, S, 'Set-Cookie:["[REDACTED]"]'],
    [`set-cookie: [\\"a=1\\"]\nremember_me=${S}`, S, 'set-cookie: ["[REDACTED]"]'],
    ['Cookie: \\"secret123456\\"', "secret123456", "Cookie: [REDACTED]"],
    ['{"raw": "{\\"cookie\\": \\"secret123456\\"}"}', "secret123456", '{"raw": "{\\"cookie\\": \\"[REDACTED]\\"}"}'],
    // 200k 差分 fuzz 回归：非标准协议 URL userinfo 边界幂等与 \nhttp:// 端口保护
    ['\\nhttp://auth:8080/auth$my-service-token}@abcd--"', null, '\\nhttp://auth:8080/auth$my-service-token}@abcd--"'],
    ["aZq9x-Kf3L-sidhttp://auth:8080/sessionsession口令@K5_SESS_44332 = ;", "8080/sessionsession", "aZq9x-Kf3L-sidhttp://auth:[REDACTED]@K5_SESS_44332 = ;"],
    ["abcdhttp://auth:8080/session、_密钥@abcdZq9x-Kf3L-sid\\\\", "8080/session", "abcdhttp://auth:[REDACTED]@abcdZq9x-Kf3L-sid\\\\"],
    // Cookie 头回溯与转义边界回归
    ['Cookie: \\"abc 1234', "1234", 'Cookie: \\"[REDACTED]'],
    ['password=cookie:\\"[REDACTED]\\\\\\"\\tZq9x-Kf3L-sida ', "Zq9x-Kf3L-sid", "password=[REDACTED]"],
    // 仍正确保留内置嵌套键名让路（不含任意自定义前缀）
    [`auth: "x-api-key": "${S}"`, S, 'auth: "x-api-key": "[REDACTED]"'],
    [`auth: "__Host-session": "${S}"`, S, 'auth: "__Host-session": "[REDACTED]"'],
    [`auth: \\"__Secure-sid\\": \\"${S}\\"`, S, 'auth: \\"__Secure-sid\\": \\"[REDACTED]\\"'],
    [`auth: --token = ${S}`, S, "auth: --token = [REDACTED]"],
    [`auth: _secret: ${S}`, S, "auth: _secret: [REDACTED]"],
  ];

  for (const [input, secret, expected] of cases) {
    const out = redactSensitiveText(input);
    const ui = redactSensitiveDisplayText(input);
    assert.equal(out, expected, `第三轮回归输出不符: ${input}`);
    assert.equal(ui, out, `第三轮回归前后端不一致: ${input}`);
    if (secret) assert.equal(out.includes(secret), false, `第三轮回归不得泄露 ${secret}: ${out}`);
    assert.equal(redactSensitiveText(out), out, `第三轮回归后端非幂等: ${input} => ${out}`);
    assert.equal(redactSensitiveDisplayText(ui), ui, `第三轮回归前端非幂等: ${input} => ${ui}`);
  }

  // 畸形转义引号 Cookie 头紧跟短尾串：不漏明文、前后端一致且两轮稳定收敛（绝不为了短尾串放行含后续凭据的整行 Cookie）
  for (const malformed of [
    'cookie:\\"password : \\"k3',
    'Cookie: \\"）\\\\\\"Authorization: Bearer \\"Zq9x-Kf3L-sid[',
  ]) {
    const r1 = redactSensitiveText(malformed);
    const r2 = redactSensitiveText(r1);
    const r3 = redactSensitiveText(r2);
    assert.equal(redactSensitiveDisplayText(malformed), r1);
    assert.equal(redactSensitiveDisplayText(r1), r2);
    assert.equal(r1.includes("password"), false);
    assert.equal(r1.includes("Authorization"), false);
    assert.equal(r3, r2, `畸形 Cookie 头应两轮稳定收敛: ${malformed} => ${r1} => ${r2} => ${r3}`);
  }
});
