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
  const devReg = await env.owner.post("/api/v1/devices", { id: devId, name: devId, max_concurrent: 4 });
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
