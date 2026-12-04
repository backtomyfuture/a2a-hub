// Hub 统一服务器密钥与机主审批校验。
// 用于会话 Cookie HMAC、OAuth CSRF HMAC、一次性审批链接 HMAC，以及执行端基于服务端消息流的机主放行校验。

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const SERVER_SECRET_FILE = "server.secret";
const LEGACY_PEM_FILE = "approval_key.pem";

// 读不到则新建（0600，32 字节随机 hex）；若旧版 approval_key.pem 存在则派生确定性密钥平滑过渡。
export function loadOrCreateServerSecret(configDir) {
  const file = path.join(configDir, SERVER_SECRET_FILE);
  let secret = "";
  if (fs.existsSync(file)) {
    secret = fs.readFileSync(file, "utf8").trim();
  }
  if (!secret) {
    const legacyPem = path.join(configDir, LEGACY_PEM_FILE);
    if (fs.existsSync(legacyPem)) {
      const pem = fs.readFileSync(legacyPem, "utf8");
      secret = crypto.createHash("sha256").update("ah-server-secret-from-pem-v1\n").update(pem).digest("hex");
    } else {
      secret = crypto.randomBytes(32).toString("hex");
    }
    const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, `${secret}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  try {
    fs.chmodSync(file, 0o600);
  } catch {}
  return secret;
}

// 只读：尚未生成 server.secret 时返回空串，不自动创建。
export function readServerSecret(configDir) {
  try {
    return fs.readFileSync(path.join(configDir, SERVER_SECRET_FILE), "utf8").trim();
  } catch {
    return "";
  }
}

// 任务消息里最后一条审批请求；决定与它的 request_id 绑定，旧请求上的决定对新请求无效。
export function extractLastAuthRequest(task) {
  const msgs = Array.isArray(task?.messages) ? task.messages : [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.kind === "auth_request") return msgs[i];
  }
  return null;
}

// 执行端统一审批校验：任务带过审批请求时，必须存在匹配最新 request_id 且来自机主（from_node === 'owner'）的 approved 决定才放行。
// 返回 { needed, ok, error, approvedIndex }；needed=false 表示任务从未进入过审批，无需等待审批。
export function isTaskApproved(task) {
  const authReq = extractLastAuthRequest(task);
  if (!authReq) return { needed: false, ok: true, error: "", approvedIndex: -1 };
  const reqId = String(authReq.data?.request_id || "default");
  const msgs = Array.isArray(task?.messages) ? task.messages : [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m?.kind !== "auth_decision") continue;
    if (m.from_node !== "owner") continue;
    const msgReqId = String(m.data?.request_id || "default");
    if (msgReqId !== reqId) continue;
    const decision = String(m.data?.decision || m.body || "");
    if (decision === "approved") {
      return { needed: true, ok: true, error: "", approvedIndex: i };
    }
    return { needed: true, ok: false, error: "审批未批准或已被拒绝", approvedIndex: -1 };
  }
  return { needed: true, ok: false, error: "审批无效或未批准", approvedIndex: -1 };
}
