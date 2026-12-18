// T3 能力卡目录回归：缓存模型只允许来自 settings.json 中存在且启用的 provider 实例。
// 实证 Bug：用户在 T3 里删掉 provider（如 grok）后 ~/.t3/caches/grok.json 残留，
// 中台仍把 grok/grok-4.7 当有效模型上报，派单进去才被 T3 报 Provider instance disabled。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readT3CapabilityCard } from "../src/core/cli-catalog.mjs";

function makeT3Home() {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-cli-catalog-"));
  const t3Home = path.join(homeDir, ".t3");
  fs.mkdirSync(path.join(t3Home, "caches"), { recursive: true });
  fs.mkdirSync(path.join(t3Home, "userdata"), { recursive: true });
  return { homeDir, t3Home, cachesDir: path.join(t3Home, "caches") };
}

function writeSettings(t3Home, providerInstances) {
  fs.writeFileSync(
    path.join(t3Home, "userdata", "settings.json"),
    JSON.stringify({ providerInstances })
  );
}

function writeCache(cachesDir, file, instanceId, models) {
  fs.writeFileSync(
    path.join(cachesDir, file),
    JSON.stringify({ instanceId, enabled: true, status: "ready", models })
  );
}

function modelIds(card) {
  assert.ok(card, "能力卡不应为 null");
  return card.models.map((m) => m.id);
}

test("T3 能力卡：实例缺失但缓存残留 → 该 provider 模型不上报，其余已启用 provider 照常", () => {
  const { t3Home, cachesDir } = makeT3Home();
  // 用户已删掉 grok provider：settings.json 里根本没有 grok 实例键
  writeSettings(t3Home, { pi: { enabled: true } });
  writeCache(cachesDir, "grok.json", "grok", [{ slug: "grok-4.7", name: "Grok 4.7" }]);
  writeCache(cachesDir, "pi.json", "pi", [{ slug: "pi-1", name: "Pi 1" }]);

  const ids = modelIds(readT3CapabilityCard(t3Home, { T3CODE_HOME: t3Home }));
  assert.deepEqual(ids, ["pi/pi-1"]);
  assert.ok(!ids.some((id) => id.startsWith("grok/")), "残留 grok 缓存不得上报");
});

test("T3 能力卡：实例存在且启用 + 缓存存在 → 模型照常上报", () => {
  const { t3Home, cachesDir } = makeT3Home();
  writeSettings(t3Home, { grok: { enabled: true }, pi: { enabled: true } });
  writeCache(cachesDir, "grok.json", "grok", [{ slug: "grok-4.7", name: "Grok 4.7" }]);
  writeCache(cachesDir, "pi.json", "pi", [{ slug: "pi-1", name: "Pi 1" }]);

  const ids = modelIds(readT3CapabilityCard(t3Home, { T3CODE_HOME: t3Home }));
  assert.ok(ids.includes("grok/grok-4.7"), "已启用实例的缓存模型必须上报");
  assert.ok(ids.includes("pi/pi-1"));
});

test("T3 能力卡：实例 enabled=false → 缓存模型不上报（保持既有行为）", () => {
  const { t3Home, cachesDir } = makeT3Home();
  writeSettings(t3Home, { grok: { enabled: false }, pi: { enabled: true } });
  writeCache(cachesDir, "grok.json", "grok", [{ slug: "grok-4.7", name: "Grok 4.7" }]);
  writeCache(cachesDir, "pi.json", "pi", [{ slug: "pi-1", name: "Pi 1" }]);

  const ids = modelIds(readT3CapabilityCard(t3Home, { T3CODE_HOME: t3Home }));
  assert.deepEqual(ids, ["pi/pi-1"]);
});

test("T3 能力卡：数组形式 providerInstances 同样按「存在且启用」收口", () => {
  const { t3Home, cachesDir } = makeT3Home();
  writeSettings(t3Home, [{ id: "pi", enabled: true }]);
  writeCache(cachesDir, "removed.json", "removed", [{ slug: "removed-1", name: "Removed 1" }]);
  writeCache(cachesDir, "pi.json", "pi", [{ slug: "pi-1", name: "Pi 1" }]);

  const ids = modelIds(readT3CapabilityCard(t3Home, { T3CODE_HOME: t3Home }));
  assert.deepEqual(ids, ["pi/pi-1"]);
});

test("T3 能力卡：settings.json 缺失时缓存一律不上报；非缓存来源（prefs）不受影响", () => {
  const { t3Home, cachesDir } = makeT3Home();
  writeCache(cachesDir, "grok.json", "grok", [{ slug: "grok-4.7", name: "Grok 4.7" }]);
  // 无 settings.json：无任何已登记实例，缓存模型全部不上报
  assert.deepEqual(modelIds(readT3CapabilityCard(t3Home, { T3CODE_HOME: t3Home })), []);

  // providerModelPreferences 属非缓存来源：实例存在且启用时仍照常上报
  fs.writeFileSync(
    path.join(t3Home, "userdata", "settings.json"),
    JSON.stringify({
      providerInstances: { pi: { enabled: true } },
      providerModelPreferences: {
        pi: { modelOrder: ["pi-9"] },
      },
    })
  );
  assert.deepEqual(
    modelIds(readT3CapabilityCard(t3Home, { T3CODE_HOME: t3Home })),
    ["pi/pi-9"]
  );
});
