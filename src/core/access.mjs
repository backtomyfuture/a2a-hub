// 纯领域访问控制与时序安全比较逻辑（供 core 与 server 层共用，避免 core 反向依赖 server/auth.mjs）。

import crypto from "node:crypto";
import { makeHttpError } from "./errors.mjs";

export const RESERVED_AGENT_IDS = new Set(["__hub__", "owner"]);
export const AGENT_ID_RE = /^[A-Za-z0-9._-]+$/;

// 严格校验 Agent ID：仅允许 [A-Za-z0-9._-]+，排除单独 . / .. 与系统保留字。
export function isValidAgentId(raw) {
  if (typeof raw !== "string" || !raw) return false;
  if (raw === "." || raw === "..") return false;
  if (RESERVED_AGENT_IDS.has(raw)) return false;
  return AGENT_ID_RE.test(raw);
}

export function timingSafeEqualStr(a, b) {
  const ha = crypto.createHash("sha256").update(String(a ?? ""), "utf8").digest();
  const hb = crypto.createHash("sha256").update(String(b ?? ""), "utf8").digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function deviceOwnsAgent(store, deviceId, agentId) {
  const ag = store.getAgent(agentId);
  return Boolean(ag && ag.device_id === deviceId);
}

export function isLeaderLikeActor(actor) {
  if (!actor) return false;
  if (actor.kind === "owner") return true;
  if (actor.kind === "controller") return true;
  return actor.kind === "agent" && actor.role === "leader";
}

// Agent 与控制端必须以自身 id 行事，不能改写发起方。device 虽也是非机主，但没有派单身份。
export function isSelfIdentifiedSender(actor) {
  return actor?.kind === "agent" || actor?.kind === "controller";
}

// 解析派单 / 协作流的发起方。
// agent / controller 锁定为 actor.id；若请求带了不同的 from_node 则抛 403。
export function resolveSenderFromNode(actor, requestedFrom = "") {
  const requested = String(requestedFrom || "").trim();
  if (isSelfIdentifiedSender(actor)) {
    if (requested && requested !== actor.id) {
      throw makeHttpError(`禁止伪造任务发起方 (${requested})`, 403, "impersonation_forbidden");
    }
    return actor.id;
  }
  return requested || "owner";
}

export function actorCanSeeTask(actor, task, store) {
  if (!task) return false;
  if (actor.kind === "owner") return true;
  if (actor.kind === "agent") {
    return task.to_agent_id === actor.id || task.from_node === actor.id;
  }
  if (actor.kind === "controller") {
    return task.from_node === actor.id;
  }
  if (actor.kind === "device") {
    return deviceOwnsAgent(store, actor.id, task.to_agent_id) || deviceOwnsAgent(store, actor.id, task.from_node);
  }
  return false;
}

// 只读可见与发起方控制分开。Leader 可只读全局任务（看线程、看详情、对已终态任务接力）。
// 回复、取消、水位确认不走这里，仍由 actorCanControlTaskAsSender 要求机主或 from_node === actor.id。
// worker / device 不因本函数获得全局可见，继续只看自己参与的任务。
export function actorCanReadTask(actor, task, store) {
  if (!actor || !task) return false;
  if (actor.kind === "owner") return true;
  if (actor.kind === "agent" && actor.role === "leader") return true;
  if (actor.kind === "controller") return true;
  return actorCanSeeTask(actor, task, store);
}

export function actorCanOperateTaskAsWorker(actor, task, store) {
  if (!task) return false;
  if (actor.kind === "owner") return true;
  if (actor.kind === "agent") return task.to_agent_id === actor.id;
  if (actor.kind === "device") return deviceOwnsAgent(store, actor.id, task.to_agent_id);
  return false;
}

export function actorCanControlTaskAsSender(actor, task) {
  if (!task) return false;
  if (actor.kind === "owner") return true;
  if (actor.kind === "agent" || actor.kind === "controller") return task.from_node === actor.id;
  return false;
}

// 统一文件访问鉴权：全部通过多对多 file_links 关联任务鉴权（不再回退 files.task_id）。
export function actorCanAccessFile(actor, fileMeta, store) {
  if (!actor || !fileMeta) return false;
  if (actor.kind === "owner") return true;
  if (fileMeta.owner_node && fileMeta.owner_node === actor.id) return true;
  if (actor.kind === "device" && fileMeta.owner_node && deviceOwnsAgent(store, actor.id, fileMeta.owner_node)) {
    return true;
  }
  if (typeof store.listFileLinkedTasks === "function") {
    const linkedTasks = store.listFileLinkedTasks(fileMeta.id);
    for (const t of linkedTasks) {
      if (actorCanSeeTask(actor, t, store)) return true;
    }
  }
  return false;
}
