// T3 能力卡目录回归：单轨真相源（仅来自 settings.json 白名单内且就绪的 caches/*.json）、
// detected_model 严格求交、slug/id 对齐，以及 S3 瞬态保护契约。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readT3CapabilityCard } from "../src/core/cli-catalog.mjs";
import { isNonEmptyCapabilityCard } from "../src/core/capability-card.mjs";

function makeT3Home() {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-cli-catalog-"));
  const t3Home = path.join(homeDir, ".t3");
  fs.mkdirSync(path.join(t3Home, "caches"), { recursive: true });
  fs.mkdirSync(path.join(t3Home, "userdata"), { recursive: true });
  return { homeDir, t3Home, cachesDir: path.join(t3Home, "caches") };
}

function writeSettings(t3Home, providerInstances, extra = {}) {
  fs.writeFileSync(
    path.join(t3Home, "userdata", "settings.json"),
    JSON.stringify({ providerInstances, ...extra })
  );
}

function writeCache(cachesDir, file, instanceId, models, { enabled = true, status = "ready" } = {}) {
  fs.writeFileSync(
    path.join(cachesDir, file),
    JSON.stringify({ instanceId, enabled, status, models })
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

test("T3 能力卡：settings.json 缺失或仅有 modelOrder 无就绪缓存时返回空列表，补上就绪缓存后才上报", () => {
  const { t3Home, cachesDir } = makeT3Home();
  writeCache(cachesDir, "grok.json", "grok", [{ slug: "grok-4.7", name: "Grok 4.7" }]);
  // 无 settings.json：无任何已登记实例，缓存模型全部不上报
  assert.deepEqual(modelIds(readT3CapabilityCard(t3Home, { T3CODE_HOME: t3Home })), []);

  // 仅 settings.json 存在 modelOrder 而无对应就绪缓存时，单轨口径下返回空列表 []
  writeSettings(
    t3Home,
    { pi: { enabled: true } },
    { providerModelPreferences: { pi: { modelOrder: ["pi-9"] } } }
  );
  assert.deepEqual(modelIds(readT3CapabilityCard(t3Home, { T3CODE_HOME: t3Home })), []);

  // 补上 pi 的就绪缓存后才正常上报
  writeCache(cachesDir, "pi.json", "pi", [{ slug: "pi-9", name: "Pi 9" }]);
  assert.deepEqual(
    modelIds(readT3CapabilityCard(t3Home, { T3CODE_HOME: t3Home })),
    ["pi/pi-9"]
  );
});

test("T3 能力卡：已删实例 + modelOrder 残留 + 无缓存文件 → 不上报", () => {
  const { t3Home, cachesDir } = makeT3Home();
  writeSettings(
    t3Home,
    { pi: { enabled: true } },
    {
      providerModelPreferences: {
        grok: { modelOrder: ["grok-4.7", "grok-4.6"] },
      },
    }
  );
  writeCache(cachesDir, "pi.json", "pi", [{ slug: "pi-1", name: "Pi 1" }]);

  const ids = modelIds(readT3CapabilityCard(t3Home, { T3CODE_HOME: t3Home }));
  assert.deepEqual(ids, ["pi/pi-1"]);
});

test("T3 能力卡：已删实例 + modelOrder 残留 + 残留缓存（ready 与 loading）→ 不上报且不拖死整卡", () => {
  const { t3Home, cachesDir } = makeT3Home();
  writeSettings(
    t3Home,
    { pi: { enabled: true } },
    {
      providerModelPreferences: {
        removedReady: { modelOrder: ["r-1"] },
        removedLoading: { modelOrder: ["l-1"] },
      },
    }
  );
  writeCache(cachesDir, "removedReady.json", "removedReady", [{ slug: "r-1" }], { enabled: true, status: "ready" });
  writeCache(cachesDir, "removedLoading.json", "removedLoading", [], { enabled: true, status: "loading" });
  writeCache(cachesDir, "pi.json", "pi", [{ slug: "pi-1", name: "Pi 1" }]);

  const card = readT3CapabilityCard(t3Home, { T3CODE_HOME: t3Home });
  assert.ok(card, "已删除实例的残留 loading 缓存必须被白名单拦截，不得导致整张卡返回 null");
  assert.deepEqual(modelIds(card), ["pi/pi-1"]);
});

test("T3 能力卡：已启用实例 + modelOrder 非空 + status=error 或 cache.enabled=false → 不复活，其余 ready 实例照常", () => {
  const { t3Home, cachesDir } = makeT3Home();
  writeSettings(
    t3Home,
    {
      broken: { enabled: true },
      cacheOff: { enabled: true },
      pi: { enabled: true },
    },
    {
      providerModelPreferences: {
        broken: { modelOrder: ["broken-1"] },
        cacheOff: { modelOrder: ["off-1"] },
      },
    }
  );
  writeCache(cachesDir, "broken.json", "broken", [{ slug: "broken-1" }], { enabled: true, status: "error" });
  writeCache(cachesDir, "cacheOff.json", "cacheOff", [{ slug: "off-1" }], { enabled: false, status: "ready" });
  writeCache(cachesDir, "pi.json", "pi", [{ slug: "pi-1" }], { enabled: true, status: "ready" });

  const ids = modelIds(readT3CapabilityCard(t3Home, { T3CODE_HOME: t3Home }));
  assert.deepEqual(ids, ["pi/pi-1"]);
});

test("T3 能力卡：已启用实例 + 缓存 ready + 所有模型被 hiddenModels 隐藏 + modelOrder 非空 → 不上报", () => {
  const { t3Home, cachesDir } = makeT3Home();
  writeSettings(
    t3Home,
    { pi: { enabled: true } },
    {
      providerModelPreferences: {
        pi: {
          hiddenModels: ["pi-1", "pi-2"],
          modelOrder: ["pi-1", "pi-2", "pi-ghost"],
        },
      },
    }
  );
  writeCache(cachesDir, "pi.json", "pi", [{ slug: "pi-1" }, { slug: "pi-2" }]);

  const card = readT3CapabilityCard(t3Home, { T3CODE_HOME: t3Home });
  assert.deepEqual(modelIds(card), []);
  assert.equal(isNonEmptyCapabilityCard(card), false);
});

test("T3 能力卡：已启用实例 + cache.enabled=true + status=loading → 返回 null（锁定 S3 契约）", () => {
  const { t3Home, cachesDir } = makeT3Home();
  writeSettings(t3Home, { pi: { enabled: true }, grok: { enabled: true } });
  writeCache(cachesDir, "grok.json", "grok", [{ slug: "grok-4.7" }], { enabled: true, status: "ready" });
  writeCache(cachesDir, "pi.json", "pi", [], { enabled: true, status: "loading" });

  assert.equal(readT3CapabilityCard(t3Home, { T3CODE_HOME: t3Home }), null);
});

test("T3 能力卡：detected_model 严格与最终就绪模型列表求交", () => {
  // 1) 指向已删实例 / 禁用实例 / error 实例 / 被隐藏模型，且无其余模型 → detected_model="" 且 isNonEmptyCapabilityCard=false
  const badCases = [
    {
      name: "已删实例",
      providerInstances: {},
      caches: [{ file: "grok.json", id: "grok", models: [{ slug: "grok-4.7" }] }],
      selection: { providerInstanceId: "grok", model: "grok-4.7" },
    },
    {
      name: "禁用实例",
      providerInstances: { grok: { enabled: false } },
      caches: [{ file: "grok.json", id: "grok", models: [{ slug: "grok-4.7" }] }],
      selection: { providerInstanceId: "grok", model: "grok-4.7" },
    },
    {
      name: "error 实例",
      providerInstances: { grok: { enabled: true } },
      caches: [{ file: "grok.json", id: "grok", models: [{ slug: "grok-4.7" }], status: "error" }],
      selection: { providerInstanceId: "grok", model: "grok-4.7" },
    },
    {
      name: "被隐藏模型",
      providerInstances: { grok: { enabled: true } },
      prefs: { grok: { hiddenModels: ["grok-4.7"] } },
      caches: [{ file: "grok.json", id: "grok", models: [{ slug: "grok-4.7" }] }],
      selection: { providerInstanceId: "grok", model: "grok-4.7" },
    },
  ];

  for (const c of badCases) {
    const { t3Home, cachesDir } = makeT3Home();
    writeSettings(t3Home, c.providerInstances, {
      defaultModelSelection: c.selection,
      ...(c.prefs ? { providerModelPreferences: c.prefs } : {}),
    });
    for (const cache of c.caches) {
      writeCache(cachesDir, cache.file, cache.id, cache.models, {
        enabled: cache.enabled ?? true,
        status: cache.status ?? "ready",
      });
    }
    const card = readT3CapabilityCard(t3Home, { T3CODE_HOME: t3Home });
    assert.ok(card, `${c.name} 不应返回 null`);
    assert.equal(card.detected_model, "", `${c.name} 时 detected_model 必须为空`);
    assert.deepEqual(card.models, [], `${c.name} 时 models 必须为空`);
    assert.equal(isNonEmptyCapabilityCard(card), false, `${c.name} 时不得误判为非空能力卡`);
  }

  // 2) 指向有效就绪模型时正常返回
  const { t3Home, cachesDir } = makeT3Home();
  writeSettings(
    t3Home,
    { pi: { enabled: true } },
    { defaultModelSelection: { providerInstanceId: "pi", model: "pi-1" } }
  );
  writeCache(cachesDir, "pi.json", "pi", [{ slug: "pi-1" }]);
  const okCard = readT3CapabilityCard(t3Home, { T3CODE_HOME: t3Home });
  assert.equal(okCard.detected_model, "pi/pi-1");
  assert.deepEqual(modelIds(okCard), ["pi/pi-1"]);
  assert.equal(isNonEmptyCapabilityCard(okCard), true);
});

test("T3 能力卡：slug/id 空白回退与别名对齐（hiddenModels / modelOrder / defaultModelSelection）", () => {
  // 1) slug 为纯空白时回退到 id
  {
    const { t3Home, cachesDir } = makeT3Home();
    writeSettings(t3Home, { pi: { enabled: true } });
    writeCache(cachesDir, "pi.json", "pi", [{ slug: "   ", id: "real-id", name: "Real Model" }]);
    const card = readT3CapabilityCard(t3Home, { T3CODE_HOME: t3Home });
    assert.deepEqual(modelIds(card), ["pi/real-id"]);
  }

  // 2) slug !== id 时，hiddenModels 写 id 能隐藏
  {
    const { t3Home, cachesDir } = makeT3Home();
    writeSettings(
      t3Home,
      { pi: { enabled: true } },
      { providerModelPreferences: { pi: { hiddenModels: ["model-id"] } } }
    );
    writeCache(cachesDir, "pi.json", "pi", [
      { slug: "model-slug", id: "model-id" },
      { slug: "keep-slug", id: "keep-id" },
    ]);
    assert.deepEqual(modelIds(readT3CapabilityCard(t3Home, { T3CODE_HOME: t3Home })), ["pi/keep-slug"]);
  }

  // 3) slug !== id 时，modelOrder 写 id 能置顶排序，且 defaultModelSelection.model 写 id 能归一命中 <inst>/model-slug
  {
    const { t3Home, cachesDir } = makeT3Home();
    writeSettings(
      t3Home,
      { pi: { enabled: true } },
      {
        defaultModelSelection: { providerInstanceId: "pi", model: "model-id" },
        providerModelPreferences: { pi: { modelOrder: ["model-id"] } },
      }
    );
    writeCache(cachesDir, "pi.json", "pi", [
      { slug: "first-slug", id: "first-id" },
      { slug: "model-slug", id: "model-id" },
    ]);
    const card = readT3CapabilityCard(t3Home, { T3CODE_HOME: t3Home });
    assert.deepEqual(modelIds(card), ["pi/model-slug", "pi/first-slug"]);
    assert.equal(card.detected_model, "pi/model-slug");
  }
});

test("T3 能力卡：数组形式 providerInstances 含重复 id 且后者 enabled=false → 按禁用处理不上报", () => {
  const { t3Home, cachesDir } = makeT3Home();
  writeSettings(t3Home, [
    { id: "grok", enabled: true },
    { id: "grok", enabled: false },
    { id: "pi", enabled: true },
  ]);
  writeCache(cachesDir, "grok.json", "grok", [{ slug: "grok-4.7" }]);
  writeCache(cachesDir, "pi.json", "pi", [{ slug: "pi-1" }]);

  const ids = modelIds(readT3CapabilityCard(t3Home, { T3CODE_HOME: t3Home }));
  assert.deepEqual(ids, ["pi/pi-1"]);
});
