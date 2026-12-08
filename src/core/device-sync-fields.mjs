// 设备同步字段白名单：这些字段以电脑本机 workers.json 为准，远端 device-worker 在中台只读。
// 前端与服务端共用本文件的判定结果（经 state-views 下发 readonly_fields），避免两端规则漂移。
export const DEVICE_SYNCED_FIELDS = Object.freeze(["name", "summary", "skills", "role", "approval_policy"]);

// 远端 device-worker：类型为 device-worker 且不属于本机 Hub 设备。hubDeviceId 为空时一律视为远端（fail-closed）。
export function isRemoteDeviceWorker(agent, hubDeviceId) {
  if (!agent || agent.kind !== "device-worker") return false;
  return !(hubDeviceId && agent.device_id === hubDeviceId);
}

export function readonlyFieldsFor(agent, hubDeviceId) {
  return isRemoteDeviceWorker(agent, hubDeviceId) ? [...DEVICE_SYNCED_FIELDS] : [];
}

function normalizeFieldValue(field, value) {
  if (field === "skills") {
    const list = Array.isArray(value) ? value : [];
    return JSON.stringify(list.map((s) => String(s ?? "").trim()).filter(Boolean));
  }
  return String(value ?? "").trim();
}

// 返回 patch 中「实质改变」了的同步字段；与现值归一化后相等的同值写入视为 no-op 放行。
export function changedDeviceSyncedFields(existing, patch) {
  const changed = [];
  for (const field of DEVICE_SYNCED_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(patch, field) || patch[field] === undefined) continue;
    if (normalizeFieldValue(field, patch[field]) !== normalizeFieldValue(field, existing?.[field])) {
      changed.push(field);
    }
  }
  return changed;
}
