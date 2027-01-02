import { randomBytes } from "node:crypto";
import { sha256Hex } from "../src/core/pair.mjs";

// 设备集成测试与真实 CLI 共用短码确认和凭据兑换流程。
export async function pairTestDevice(owner, { id, name, summary, platform, max_concurrent, rebind = false }) {
  const secret = randomBytes(32).toString("hex");
  const { pair_id, user_code } = await owner.post("/api/v1/pair/start", {
    device_id: id, name, summary, platform, secret_hash: sha256Hex(secret),
  });
  if (rebind) {
    const preview = await owner.get(`/api/v1/pair/lookup?code=${user_code}`);
    if (!preview.pair.existing_device) throw new Error("预期应为同名设备重绑");
  }
  await owner.post("/api/v1/pair/confirm", { pair_id, user_code, expected_device_id: id, replace_existing: rebind });
  const result = await owner.post("/api/v1/pair/exchange", { pair_id, secret });
  if (max_concurrent !== undefined) {
    const synced = await owner.post(`/api/v1/devices/${id}/sync`, { workers: [], max_concurrent });
    result.device = synced.device;
  }
  return result;
}
