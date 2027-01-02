import { pairTestDevice } from "../join-fixture.mjs";
// PR1 (#253) 测试共享夹具与临时运行环境辅助（全部隔离在临时目录，不触碰真实配置、CLI 或账号）。

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DeviceDaemon } from "../../src/client/device-daemon.mjs";
import { GatewayClient } from "../../src/client/gateway-client.mjs";
import { saveWorkersJson } from "../../src/core/config.mjs";
import { startHubRuntime } from "../../src/core/hub-runtime.mjs";
import { shellQuote } from "../../src/core/receipt.mjs";

export const AH_BIN = path.resolve("bin/ah.mjs");

export function mkTmp(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export function rmTmp(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

export function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, "utf8").trim();
  return raw ? raw.split(/\r?\n/).map(JSON.parse) : [];
}

export const readInvs = readJsonl;

export function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

// 三平台均可直接作为首命令执行的假 CLI 包装器（Windows 用 .cmd，POSIX 用 /bin/sh exec process.execPath）。
export function writeExecutableNodeWrapper(dir, baseName, mjsSource) {
  const implPath = path.join(dir, `${baseName}.impl.mjs`);
  fs.writeFileSync(implPath, mjsSource, "utf8");
  if (process.platform === "win32") {
    const cmdPath = path.join(dir, `${baseName}.cmd`);
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${implPath}" %*\r\n`, "utf8");
    return cmdPath;
  }
  const shPath = path.join(dir, baseName);
  fs.writeFileSync(
    shPath,
    `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(implPath)} "$@"\n`,
    { mode: 0o755 }
  );
  return shPath;
}

export const writeExecWrapper = writeExecutableNodeWrapper;

export function rawHttp({ port, method = "GET", reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (body !== null) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

export async function loginLocalUi(rt) {
  const u = new URL(rt.loginUrl);
  const r = await rawHttp({
    port: rt.port,
    reqPath: `${u.pathname}${u.search}`,
    headers: { Host: `127.0.0.1:${rt.port}` },
  });
  assert.equal(r.status, 302);
  const cookiePair = (Array.isArray(r.headers["set-cookie"]) ? r.headers["set-cookie"][0] : String(r.headers["set-cookie"] || "")).split(";")[0];
  const ses = await rawHttp({
    port: rt.port,
    reqPath: "/local-api/v1/session",
    headers: { Host: `127.0.0.1:${rt.port}`, Cookie: cookiePair },
  });
  assert.equal(ses.status, 200);
  return { cookiePair, csrfToken: ses.json.csrf_token };
}

export async function withHubAndDaemon(prefix, workers, daemonOpts = {}, fn) {
  const dir = mkTmp(prefix);
  const hubDir = path.join(dir, "hub");
  const devDir = path.join(dir, "dev");
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(devDir, { recursive: true });
  const deviceId = daemonOpts.deviceId || "dev-r7";
  const token = "pr1_owner_tok";
  const rt = await startHubRuntime({
    configDir: hubDir,
    listen: "127.0.0.1:0",
    env: { AH_API_TOKEN: token },
    withDeviceDaemon: false,
  });
  const pool = daemonOpts.warmPool || null;
  try {
    const reg = await pairTestDevice(new GatewayClient(rt.url, { token }), {
      id: deviceId,
      name: "PR1 Test Device",
    });
    saveWorkersJson(devDir, workers);
    const client = new GatewayClient(rt.url, { token: reg.token });
    const daemon = new DeviceDaemon({
      configDir: devDir,
      deviceId,
      hubUrl: rt.url,
      client,
      validateWorker: null,
      modelProbeIntervalMs: 0,
      configWatchIntervalMs: 0,
      manageLocalRetention: false,
      collectGitChangesFn: async () => ({ changes: [], status: "ok" }),
      logger: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
      ...daemonOpts,
    });
    await daemon.syncNow();
    await fn({ dir, devDir, rt, client, daemon, deviceId });
  } finally {
    if (pool) await pool.stopAll();
    await rt.stop();
    rmTmp(dir);
  }
}
