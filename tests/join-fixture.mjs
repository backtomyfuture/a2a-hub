import { randomBytes } from "node:crypto";

// 设备集成测试共用的一次性接入码流程（Issue #310 Phase 2）。
export async function joinTestDevice(owner, { id, name, platform, max_concurrent, rebind = false } = {}) {
  const issued = await owner.post("/api/v1/devices/join-codes", rebind ? { device_id: id } : {});
  if (!issued || issued.ok === false || !issued.code) {
    const err = new Error(issued?.message || "签发一次性接入码失败");
    if (issued?.error) err.code = issued.error;
    throw err;
  }
  const result = await owner.post("/api/v1/join/exchange", {
    code: issued.code,
    client_nonce: randomBytes(24).toString("base64url"),
    device_id: id,
    name,
    platform,
    max_concurrent,
  });
  if (!result || result.ok === false || !result.token) {
    const err = new Error(result?.message || "兑换一次性接入码失败");
    if (result?.error) err.code = result.error;
    throw err;
  }
  return {
    ...result,
    code_id: issued.code_id,
    device: {
      id: result.device_id,
      name: name || result.device_id,
      enabled: true,
      ...(max_concurrent !== undefined ? { max_concurrent } : {}),
    },
  };
}

export const pairTestDevice = joinTestDevice;
