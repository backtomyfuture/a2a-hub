import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { DeviceDaemon, resolveImessageWakeEnabled as reexportedResolveImessageWakeEnabled } from "../src/client/device-daemon.mjs";
import { runDoctor } from "../src/cli/doctor.mjs";
import { maybeConfigureImessageWake } from "../src/cli/setup.mjs";
import {
  EXEC_CONTROL_KEYS,
  loadWorkersJson,
  readEnvFile,
  saveConfigJson,
  saveWorkersJson,
  writeJsonAtomic,
  writeLockedAppEnvVars,
} from "../src/core/config.mjs";
import { startHubRuntime } from "../src/core/hub-runtime.mjs";
import {
  NODE_ENV_FIELD_SPECS,
  REMOTE_EDITABLE_ENV_KEYS,
  REMOTE_EDITABLE_WORKER_FIELDS,
  describeNodeEnvKeys,
  mutateWorkersJson,
  normalizeImessageWakeTargetsInput,
  parseBoolEnv,
  patchNodeAppEnv,
  readNodeAppEnvState,
  resolveImessageWakeEnabled,
  resolveRemoteDeviceSettings,
  resolveRemoteDeviceSettingsWithSource,
} from "../src/core/node-config.mjs";
import { applyWorkspaceRoot, resolveRemoteWorkspaceEdit } from "../src/core/workspace-edit.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AH_BIN = path.join(REPO_ROOT, "bin", "ah.mjs");

function makeTempDir(prefix = "ah-node-cfg-") {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function listTmpFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.includes(".tmp."));
}

function tryCreateSymlink(target, linkPath, type = "file") {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    if (process.platform === "win32" && (err?.code === "EPERM" || err?.code === "EACCES")) {
      return false;
    }
    throw err;
  }
}

// ==================== Suite A：原子写、权限加固、软链拒绝与防污染（1-5） ====================

test("Suite A-1: writeLockedAppEnvVars / patchNodeAppEnv 保留原注释、空行与未修改键顺序且无 .tmp 残留", () => {
  const dir = makeTempDir("ah-nc-a1-");
  try {
    const envPath = path.join(dir, "app.env");
    const initial = [
      "# 自定义头注释",
      "AH_API_TOKEN=tok_keep_first",
      "",
      "# 通知区块注释",
      "AH_TIMEZONE=Asia/Shanghai",
      "AH_PUBLIC_URL=https://old.example.com",
      "",
    ].join("\n");
    fs.writeFileSync(envPath, initial, { mode: 0o600 });

    writeLockedAppEnvVars(dir, {
      AH_PUBLIC_URL: "https://new.example.com",
      AH_IMESSAGE_WAKE: "1",
    });

    const after = fs.readFileSync(envPath, "utf8");
    const lines = after.trimEnd().split("\n");
    assert.deepEqual(lines, [
      "# 自定义头注释",
      "AH_API_TOKEN=tok_keep_first",
      "",
      "# 通知区块注释",
      "AH_TIMEZONE=Asia/Shanghai",
      "AH_PUBLIC_URL=https://new.example.com",
      "AH_IMESSAGE_WAKE=1",
    ]);
    assert.deepEqual(listTmpFiles(dir), []);

    // 删除某个键也不影响其余注释、空行和键顺序
    patchNodeAppEnv(dir, { AH_TIMEZONE: null }, { source: "local", processEnv: {} });
    const afterDel = fs.readFileSync(envPath, "utf8").trimEnd().split("\n");
    assert.deepEqual(afterDel, [
      "# 自定义头注释",
      "AH_API_TOKEN=tok_keep_first",
      "",
      "# 通知区块注释",
      "AH_PUBLIC_URL=https://new.example.com",
      "AH_IMESSAGE_WAKE=1",
    ]);
    assert.deepEqual(listTmpFiles(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Suite A-2: 非 Windows 下新建及原 0644 的 app.env / workers.json 写后严格为 0600", (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX 权限位断言在非 Windows 平台执行");
    return;
  }
  const dir = makeTempDir("ah-nc-a2-");
  try {
    const envPath = path.join(dir, "app.env");
    const workersPath = path.join(dir, "workers.json");

    // 新建文件必须为 0600
    patchNodeAppEnv(dir, { AH_IMESSAGE_WAKE: "1" }, { source: "local", processEnv: {} });
    assert.equal(fs.statSync(envPath).mode & 0o777, 0o600);

    mutateWorkersJson(dir, () => [{ key: "claude", name: "Claude", command: "claude -p {prompt}", enabled: true }]);
    assert.equal(fs.statSync(workersPath).mode & 0o777, 0o600);

    // 人为放宽为 0644 后再次写入，必须收敛回严格 0600
    fs.chmodSync(envPath, 0o644);
    fs.chmodSync(workersPath, 0o644);
    assert.equal(fs.statSync(envPath).mode & 0o777, 0o644);
    assert.equal(fs.statSync(workersPath).mode & 0o777, 0o644);

    patchNodeAppEnv(dir, { AH_IMESSAGE_WAKE: "0" }, { source: "local", processEnv: {} });
    assert.equal(fs.statSync(envPath).mode & 0o777, 0o600);

    mutateWorkersJson(dir, (list) => {
      list[0].enabled = false;
      return list;
    });
    assert.equal(fs.statSync(workersPath).mode & 0o777, 0o600);
    assert.deepEqual(listTmpFiles(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Suite A-3: app.env / workers.json 为软链目标时直接拒绝且外部目标文件内容不变", (t) => {
  const root = makeTempDir("ah-nc-a3-");
  try {
    const cfgDir = path.join(root, "cfg");
    const outsideDir = path.join(root, "outside");
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const outsideEnv = path.join(outsideDir, "victim.env");
    const outsideWorkers = path.join(outsideDir, "victim-workers.json");
    fs.writeFileSync(outsideEnv, "KEEP_ME=original\n", "utf8");
    fs.writeFileSync(outsideWorkers, '[{"key":"keep"}]\n', "utf8");

    const envLink = path.join(cfgDir, "app.env");
    const workersLink = path.join(cfgDir, "workers.json");
    if (!tryCreateSymlink(outsideEnv, envLink) || !tryCreateSymlink(outsideWorkers, workersLink)) {
      t.skip("当前 Windows 环境无创建符号链接权限");
      return;
    }

    assert.throws(
      () => writeLockedAppEnvVars(cfgDir, { AH_IMESSAGE_WAKE: "1" }),
      (err) => err?.code === "symlink_target_forbidden"
    );
    assert.throws(
      () => patchNodeAppEnv(cfgDir, { AH_IMESSAGE_WAKE: "1" }, { source: "local", processEnv: {} }),
      (err) => err?.code === "symlink_target_forbidden"
    );
    assert.equal(fs.readFileSync(outsideEnv, "utf8"), "KEEP_ME=original\n");

    assert.throws(
      () => writeJsonAtomic(workersLink, [{ key: "evil" }]),
      (err) => err?.code === "symlink_target_forbidden"
    );
    assert.throws(
      () => mutateWorkersJson(cfgDir, () => [{ key: "evil" }]),
      (err) => err?.code === "symlink_target_forbidden"
    );
    assert.equal(fs.readFileSync(outsideWorkers, "utf8"), '[{"key":"keep"}]\n');

    // 父目录为软链同样拒绝
    const linkCfgDir = path.join(root, "link-cfg");
    if (tryCreateSymlink(outsideDir, linkCfgDir, "dir")) {
      assert.throws(
        () => writeLockedAppEnvVars(linkCfgDir, { AH_IMESSAGE_WAKE: "1" }),
        (err) => err?.code === "symlink_target_forbidden"
      );
    }

    assert.deepEqual(listTmpFiles(cfgDir), []);
    assert.deepEqual(listTmpFiles(outsideDir), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Suite A-4: 值含换行/回车/空字符或非法 Key 名直接拒绝且原文件零修改", () => {
  const dir = makeTempDir("ah-nc-a4-");
  try {
    const envPath = path.join(dir, "app.env");
    const original = "# keep\nAH_API_TOKEN=tok_123\n";
    fs.writeFileSync(envPath, original, { mode: 0o600 });

    const badValues = ["ok\nINJECTED=1", "ok\rINJECTED=1", "ok\0bad"];
    for (const bad of badValues) {
      assert.throws(
        () => writeLockedAppEnvVars(dir, { AH_PUBLIC_URL: bad }),
        (err) => err?.code === "invalid_env_value"
      );
      assert.throws(
        () => patchNodeAppEnv(dir, { AH_PUBLIC_URL: bad }, { source: "local", processEnv: {} }),
        (err) => err?.code === "invalid_env_value"
      );
    }

    const badKeys = ["lower_key", "1START_NUM", "A", "BAD-KEY", "SPACE KEY", "A".repeat(65)];
    for (const badKey of badKeys) {
      assert.throws(
        () => writeLockedAppEnvVars(dir, { [badKey]: "1" }),
        (err) => err?.code === "invalid_env_key"
      );
      assert.throws(
        () => patchNodeAppEnv(dir, { [badKey]: "1" }, { source: "local", processEnv: {} }),
        (err) => err?.code === "invalid_env_key"
      );
    }

    // 领域校验失败（非法 iMessage 联系人 / 非法布尔开关）同样零落盘
    assert.throws(
      () => patchNodeAppEnv(dir, { AH_IMESSAGE_WAKE: "1", AH_IMESSAGE_WAKE_TARGETS: "not-a-phone" }, { source: "local", processEnv: {} }),
      (err) => err?.code === "invalid_wake_target"
    );
    assert.throws(
      () => patchNodeAppEnv(dir, { AH_IMESSAGE_WAKE: "maybe" }, { source: "local", processEnv: {} }),
      (err) => err?.code === "invalid_env_value"
    );

    assert.equal(fs.readFileSync(envPath, "utf8"), original);
    assert.deepEqual(listTmpFiles(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Suite A-5: 模拟写入/重命名/校验异常时原文件不损坏且零 .tmp 残留", () => {
  const dir = makeTempDir("ah-nc-a5-");
  try {
    const envPath = path.join(dir, "app.env");
    const workersPath = path.join(dir, "workers.json");
    const envBefore = "# intact\nAH_IMESSAGE_WAKE=0\n";
    const workersBefore = JSON.stringify([{ key: "claude", name: "Claude", command: "claude -p {prompt}" }], null, 2) + "\n";
    fs.writeFileSync(envPath, envBefore, { mode: 0o600 });
    fs.writeFileSync(workersPath, workersBefore, { mode: 0o600 });

    const failingRenameFs = {
      ...fs,
      renameSync() {
        const err = new Error("simulated rename failure");
        err.code = "EIO";
        throw err;
      },
    };

    assert.throws(
      () => writeLockedAppEnvVars(dir, { AH_IMESSAGE_WAKE: "1" }, { fsImpl: failingRenameFs }),
      /simulated rename failure/
    );
    assert.equal(fs.readFileSync(envPath, "utf8"), envBefore);
    assert.deepEqual(listTmpFiles(dir), []);

    assert.throws(
      () => mutateWorkersJson(dir, (list) => [...list, { key: "codex", command: "codex" }], { fsImpl: failingRenameFs }),
      /simulated rename failure/
    );
    assert.equal(fs.readFileSync(workersPath, "utf8"), workersBefore);
    assert.deepEqual(listTmpFiles(dir), []);

    // 模拟 writeFileSync 写了一半后抛错，临时文件仍会被 finally 清理
    const failingMidWriteFs = {
      ...fs,
      writeFileSync(p, data, opts) {
        fs.writeFileSync(p, String(data).slice(0, 4), opts);
        const err = new Error("simulated ENOSPC");
        err.code = "ENOSPC";
        throw err;
      },
    };
    assert.throws(
      () => writeJsonAtomic(workersPath, [{ key: "broken" }], 0o600, { fsImpl: failingMidWriteFs }),
      /simulated ENOSPC/
    );
    assert.equal(fs.readFileSync(workersPath, "utf8"), workersBefore);
    assert.deepEqual(listTmpFiles(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ==================== Suite B：远程白名单硬锁死与热加载/重启分类（6-8） ====================

test("Suite B-6: REMOTE_EDITABLE_ENV_KEYS 与 REMOTE_EDITABLE_WORKER_FIELDS 硬边界且与 EXEC_CONTROL_KEYS / 敏感键零交集", () => {
  assert.deepEqual([...REMOTE_EDITABLE_ENV_KEYS], ["AH_IMESSAGE_WAKE", "AH_IMESSAGE_WAKE_TARGETS"]);
  assert.deepEqual([...REMOTE_EDITABLE_WORKER_FIELDS], ["enabled", "workspace_root", "save_transcript_excerpts"]);

  const sensitiveKeys = Object.entries(NODE_ENV_FIELD_SPECS)
    .filter(([, spec]) => spec.sensitive)
    .map(([k]) => k);
  assert.ok(sensitiveKeys.includes("AH_API_TOKEN"));

  for (const key of REMOTE_EDITABLE_ENV_KEYS) {
    assert.equal(EXEC_CONTROL_KEYS.has(key.toLowerCase()), false);
    assert.equal(sensitiveKeys.includes(key), false);
    assert.equal(NODE_ENV_FIELD_SPECS[key]?.remoteEditable, true);
  }
  for (const field of REMOTE_EDITABLE_WORKER_FIELDS) {
    assert.equal(EXEC_CONTROL_KEYS.has(field.toLowerCase()), false);
  }
  // 远程编辑总开关本身绝不可被远端修改
  assert.equal(REMOTE_EDITABLE_ENV_KEYS.has("AH_REMOTE_DEVICE_SETTINGS"), false);
  assert.equal(REMOTE_EDITABLE_ENV_KEYS.has("AH_REMOTE_WORKSPACE_EDIT"), false);
});

test("Suite B-7: source='remote' 企图写入白名单外键全部抛出 remote_env_key_forbidden 且零落盘", () => {
  const dir = makeTempDir("ah-nc-b7-");
  try {
    const envPath = path.join(dir, "app.env");
    const forbiddenAttempts = [
      { AH_API_TOKEN: "evil_token" },
      { AH_REMOTE_DEVICE_SETTINGS: "1" },
      { AH_REMOTE_WORKSPACE_EDIT: "1" },
      { AH_PUBLIC_URL: "https://evil.example.com" },
      { AH_IMESSAGE_WAKE: "1", AH_API_TOKEN: "mixed_evil" },
    ];
    for (const payload of forbiddenAttempts) {
      assert.throws(
        () => patchNodeAppEnv(dir, payload, { source: "remote", processEnv: {} }),
        (err) => err?.code === "remote_env_key_forbidden"
      );
    }
    assert.equal(fs.existsSync(envPath), false, "任何被拒的 remote 写入都不得落盘");

    // 合法白名单键允许 remote 写入并自动去重归一化邮箱
    const res = patchNodeAppEnv(
      dir,
      {
        AH_IMESSAGE_WAKE: "1",
        AH_IMESSAGE_WAKE_TARGETS: "+8613800138000, Bot@iCloud.com; bot@icloud.com",
      },
      { source: "remote", processEnv: {} }
    );
    assert.equal(res.ok, true);
    assert.deepEqual(res.changed_keys, ["AH_IMESSAGE_WAKE", "AH_IMESSAGE_WAKE_TARGETS"]);
    assert.equal(readEnvFile(envPath).AH_IMESSAGE_WAKE_TARGETS, "+8613800138000,bot@icloud.com");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Suite B-8: patchNodeAppEnv 准确返回 hot_reloadable 与 requires_restart / restart_required 分类", () => {
  const dir = makeTempDir("ah-nc-b8-");
  try {
    // 1) 纯热加载键
    const hotRes = patchNodeAppEnv(
      dir,
      { AH_IMESSAGE_WAKE: "1", AH_REMOTE_DEVICE_SETTINGS: "1" },
      { source: "local", processEnv: {} }
    );
    assert.equal(hotRes.hot_reloadable, true);
    assert.equal(hotRes.requires_restart, false);
    assert.equal(hotRes.restart_required, false);
    assert.deepEqual(hotRes.hot_reloaded_keys, ["AH_IMESSAGE_WAKE", "AH_REMOTE_DEVICE_SETTINGS"]);
    assert.deepEqual(hotRes.restart_keys, []);

    // 2) 纯需重启键
    const restartRes = patchNodeAppEnv(
      dir,
      { AH_PUBLIC_URL: "https://hub.example.com", AH_TIMEZONE: "UTC" },
      { source: "local", processEnv: {} }
    );
    assert.equal(restartRes.hot_reloadable, false);
    assert.equal(restartRes.requires_restart, true);
    assert.equal(restartRes.restart_required, true);
    assert.deepEqual(restartRes.hot_reloaded_keys, []);
    assert.deepEqual(restartRes.restart_keys, ["AH_PUBLIC_URL", "AH_TIMEZONE"]);

    // 3) 混合热加载 + 需重启键
    const mixedRes = patchNodeAppEnv(
      dir,
      { AH_IMESSAGE_WAKE: "0", AH_NO_DEVICE: "1" },
      { source: "local", processEnv: {} }
    );
    assert.equal(mixedRes.hot_reloadable, false);
    assert.equal(mixedRes.requires_restart, true);
    assert.equal(mixedRes.restart_required, true);
    assert.deepEqual(mixedRes.hot_reloaded_keys, ["AH_IMESSAGE_WAKE"]);
    assert.deepEqual(mixedRes.restart_keys, ["AH_NO_DEVICE"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ==================== Suite C：环境变量覆写检测、脱敏视图与开关优先级矩阵（9-10） ====================

test("Suite C-9: readNodeAppEnvState 检测进程环境变量覆写；describeNodeEnvKeys 恒屏蔽 AH_API_TOKEN 明文", () => {
  const dir = makeTempDir("ah-nc-c9-");
  try {
    const diskSecret = "ah_owner_disk_SUPER_SECRET_999";
    const procSecret = "ah_owner_proc_SUPER_SECRET_888";
    writeLockedAppEnvVars(dir, {
      AH_API_TOKEN: diskSecret,
      AH_IMESSAGE_WAKE: "1",
      AH_PUBLIC_URL: "https://disk.example.com",
    });

    const barkSecretUrl = "https://bark.example.test/SUPER_SECRET_BARK_KEY";
    const feishuWebhook = "https://webhook.example.test/hook/SUPER_SECRET_HOOK";
    writeLockedAppEnvVars(dir, {
      AH_BARK_URL: barkSecretUrl,
      AH_FEISHU_WEBHOOK: feishuWebhook,
    });

    const procEnv = {
      PATH: "/usr/bin:/bin",
      AH_HOME: dir,
      AH_INSTALL_SKIP_FETCH: "1",
      AH_API_TOKEN: procSecret,
      AH_IMESSAGE_WAKE: "0",
      AH_REMOTE_DEVICE_SETTINGS: "0",
    };

    const state = readNodeAppEnvState(dir, { processEnv: procEnv });
    assert.equal(state.diskEnv.AH_IMESSAGE_WAKE, "1");
    assert.equal(state.mergedEnv.AH_IMESSAGE_WAKE, "0");
    assert.equal(state.mergedEnv.AH_PUBLIC_URL, "https://disk.example.com");
    // AH_HOME / AH_INSTALL_SKIP_FETCH 为目录选择器与安装开关，不得误报为覆写 app.env
    assert.deepEqual(state.overrides, ["AH_API_TOKEN", "AH_IMESSAGE_WAKE", "AH_REMOTE_DEVICE_SETTINGS"]);

    const desc = describeNodeEnvKeys(
      dir,
      ["AH_API_TOKEN", "AH_BARK_URL", "AH_FEISHU_WEBHOOK", "AH_IMESSAGE_WAKE", "AH_PUBLIC_URL", "AH_TIMEZONE"],
      { processEnv: procEnv }
    );
    assert.equal(desc.AH_API_TOKEN.configured, true);
    assert.equal(desc.AH_API_TOKEN.sensitive, true);
    assert.equal(desc.AH_API_TOKEN.value, null);
    assert.equal(desc.AH_API_TOKEN.source, "env");
    assert.equal(desc.AH_API_TOKEN.overridden_by_env, true);
    assert.equal(desc.AH_BARK_URL.sensitive, true);
    assert.equal(desc.AH_BARK_URL.value, null);
    assert.equal(desc.AH_FEISHU_WEBHOOK.sensitive, true);
    assert.equal(desc.AH_FEISHU_WEBHOOK.value, null);

    assert.equal(desc.AH_IMESSAGE_WAKE.value, "0");
    assert.equal(desc.AH_IMESSAGE_WAKE.source, "env");
    assert.equal(desc.AH_IMESSAGE_WAKE.overridden_by_env, true);
    assert.equal(desc.AH_IMESSAGE_WAKE.hot_reloadable, true);

    assert.equal(desc.AH_PUBLIC_URL.value, "https://disk.example.com");
    assert.equal(desc.AH_PUBLIC_URL.source, "app.env");
    assert.equal(desc.AH_PUBLIC_URL.overridden_by_env, false);

    assert.equal(desc.AH_TIMEZONE.configured, false);
    assert.equal(desc.AH_TIMEZONE.value, null);
    assert.equal(desc.AH_TIMEZONE.source, "unset");

    const serialized = JSON.stringify(desc);
    assert.equal(serialized.includes(diskSecret), false, "脱敏视图序列化不得含磁盘明文密钥");
    assert.equal(serialized.includes(procSecret), false, "脱敏视图序列化不得含进程明文密钥");
    assert.equal(serialized.includes(barkSecretUrl), false, "脱敏视图序列化不得含 Bark 密钥 URL");
    assert.equal(serialized.includes(feishuWebhook), false, "脱敏视图序列化不得含 Webhook 密钥 URL");

    // 修改旧别名 AH_REMOTE_WORKSPACE_EDIT 时，若进程级规范键 AH_REMOTE_DEVICE_SETTINGS 已设置，必须检出覆写
    const aliasPatch = patchNodeAppEnv(dir, { AH_REMOTE_WORKSPACE_EDIT: "1" }, { source: "local", processEnv: procEnv });
    assert.deepEqual(aliasPatch.overridden_by_env, ["AH_REMOTE_WORKSPACE_EDIT"]);

    // Issue #233 (S13-1 + 对抗回归)：兜底敏感键同时覆盖下划线词段、复数形式与兼容旧版紧贴后缀，且不误伤非下划线词根
    const probeEnv = {
      AH_WEBHOOK_URL: "https://hooks.example.test/SUPER_SECRET_WH_URL",
      AH_REFRESH_TOKEN_VALUE: "refresh_secret_val_999",
      AH_COOKIE_JAR: "sid=cookie_jar_secret_888",
      AH_API_KEY_STORE: "ak_store_secret_777",
      AH_BARK_URL_BACKUP: "https://bark.example.test/SUPER_SECRET_BACKUP",
      AH_MYTOKEN: "legacy_suffix_tok_111",
      AH_MYSECRET: "legacy_suffix_sec_222",
      AH_DBPASSWORD: "legacy_suffix_pwd_333",
      AH_TOKENS: "plural_toks_444",
      AH_SECRETS: "plural_secs_555",
      AH_COOKIES: "plural_cookies_666",
      AH_WEBHOOKS: "plural_hooks_777",
      AH_API_KEYS: "plural_keys_888",
      AH_PASSWORDS: "plural_pwds_999",
      AH_TOKENIZER: "cl100k_base",
    };
    const probeDesc = describeNodeEnvKeys(dir, Object.keys(probeEnv), { processEnv: probeEnv });
    for (const k of [
      "AH_WEBHOOK_URL",
      "AH_REFRESH_TOKEN_VALUE",
      "AH_COOKIE_JAR",
      "AH_API_KEY_STORE",
      "AH_BARK_URL_BACKUP",
      "AH_MYTOKEN",
      "AH_MYSECRET",
      "AH_DBPASSWORD",
      "AH_TOKENS",
      "AH_SECRETS",
      "AH_COOKIES",
      "AH_WEBHOOKS",
      "AH_API_KEYS",
      "AH_PASSWORDS",
    ]) {
      assert.equal(probeDesc[k].sensitive, true, `${k} 应判为敏感键`);
      assert.equal(probeDesc[k].configured, true);
      assert.equal(probeDesc[k].value, null, `${k} 不得泄露明文`);
    }
    assert.equal(probeDesc.AH_TOKENIZER.sensitive, false, "非下划线词根 AH_TOKENIZER 不得被误判敏感");
    assert.equal(probeDesc.AH_TOKENIZER.value, "cl100k_base");
    const probeJson = JSON.stringify(probeDesc);
    for (const [k, secretVal] of Object.entries(probeEnv)) {
      if (k === "AH_TOKENIZER") continue;
      assert.equal(probeJson.includes(secretVal), false, `序列化输出不得含明文: ${k}=${secretVal}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Suite C-10: resolveRemoteDeviceSettings 覆盖新旧键优先级与默认值完整矩阵", () => {
  // 均未设 -> 回退 defaultValue
  assert.equal(resolveRemoteDeviceSettings({}, false), false);
  assert.equal(resolveRemoteDeviceSettings({}, true), true);
  assert.deepEqual(resolveRemoteDeviceSettingsWithSource({}, true), {
    enabled: true,
    source: "default",
    key: "",
  });

  // 仅旧键 AH_REMOTE_WORKSPACE_EDIT
  assert.equal(resolveRemoteDeviceSettings({ AH_REMOTE_WORKSPACE_EDIT: "1" }, false), true);
  assert.equal(resolveRemoteDeviceSettings({ AH_REMOTE_WORKSPACE_EDIT: "0" }, true), false);
  assert.deepEqual(resolveRemoteDeviceSettingsWithSource({ AH_REMOTE_WORKSPACE_EDIT: "true" }, false), {
    enabled: true,
    source: "AH_REMOTE_WORKSPACE_EDIT",
    key: "AH_REMOTE_WORKSPACE_EDIT",
  });

  // 仅新键 AH_REMOTE_DEVICE_SETTINGS
  assert.equal(resolveRemoteDeviceSettings({ AH_REMOTE_DEVICE_SETTINGS: "1" }, false), true);
  assert.equal(resolveRemoteDeviceSettings({ AH_REMOTE_DEVICE_SETTINGS: "0" }, true), false);
  assert.deepEqual(resolveRemoteDeviceSettingsWithSource({ AH_REMOTE_DEVICE_SETTINGS: "off" }, true), {
    enabled: false,
    source: "AH_REMOTE_DEVICE_SETTINGS",
    key: "AH_REMOTE_DEVICE_SETTINGS",
  });

  // 同时存在时新键严格优先于旧键
  assert.equal(
    resolveRemoteDeviceSettings({ AH_REMOTE_DEVICE_SETTINGS: "0", AH_REMOTE_WORKSPACE_EDIT: "1" }, true),
    false
  );
  assert.equal(
    resolveRemoteDeviceSettings({ AH_REMOTE_DEVICE_SETTINGS: "1", AH_REMOTE_WORKSPACE_EDIT: "0" }, false),
    true
  );

  // 非法值回退下一级或默认值
  assert.equal(
    resolveRemoteDeviceSettings({ AH_REMOTE_DEVICE_SETTINGS: "garbage", AH_REMOTE_WORKSPACE_EDIT: "1" }, false),
    true
  );
  assert.equal(
    resolveRemoteDeviceSettings({ AH_REMOTE_DEVICE_SETTINGS: "garbage", AH_REMOTE_WORKSPACE_EDIT: "bogus" }, true),
    true
  );

  // workspace-edit 兼容出口与重导出校验
  assert.equal(resolveRemoteWorkspaceEdit({ AH_REMOTE_DEVICE_SETTINGS: "1" }, false), true);
  assert.equal(resolveRemoteWorkspaceEdit({ AH_REMOTE_DEVICE_SETTINGS: "0", AH_REMOTE_WORKSPACE_EDIT: "1" }, true), false);
  assert.equal(reexportedResolveImessageWakeEnabled, resolveImessageWakeEnabled);
  assert.equal(parseBoolEnv("yes", false), true);
  assert.equal(parseBoolEnv("no", true), false);
  assert.equal(parseBoolEnv("invalid", true), true);
  assert.deepEqual(normalizeImessageWakeTargetsInput("+8613800138000, User@iCloud.com; user@icloud.com").targets, [
    "+8613800138000",
    "user@icloud.com",
  ]);
});

// ==================== Suite D：workers.json 共享修改内核与回归（11-12） ====================

test("Suite D-11: mutateWorkersJson 正常落盘与 ah workers list 一致，抛错或 { abort: true } 零写盘", () => {
  const dir = makeTempDir("ah-nc-d11-");
  try {
    const workersPath = path.join(dir, "workers.json");

    // 1) 正常写入
    const added = mutateWorkersJson(dir, (list) => {
      list.push({
        key: "demo-cli",
        name: "Demo CLI",
        command: "demo --prompt {prompt}",
        enabled: true,
      });
      return list;
    });
    assert.equal(added.ok, true);
    assert.equal(added.changed, true);
    assert.equal(loadWorkersJson(dir).length, 1);

    // 验证 ah workers list 读取结果一致
    const listCli = spawnSync(process.execPath, [AH_BIN, "--config", dir, "workers", "list"], {
      encoding: "utf8",
      env: { ...process.env, AH_HOME: dir },
    });
    assert.equal(listCli.status, 0, listCli.stderr);
    assert.ok(listCli.stdout.includes("demo-cli"));
    assert.ok(listCli.stdout.includes("Demo CLI"));

    const rawBefore = fs.readFileSync(workersPath, "utf8");
    const mtimeBefore = fs.statSync(workersPath).mtimeMs;

    // 2) 返回 { abort: true } 零写盘
    const aborted = mutateWorkersJson(dir, (list) => {
      list.push({ key: "should-not-write", name: "No", command: "no" });
      return { abort: true, reason: "cancelled" };
    });
    assert.equal(aborted.aborted, true);
    assert.equal(aborted.changed, false);
    assert.equal(fs.readFileSync(workersPath, "utf8"), rawBefore);
    assert.equal(fs.statSync(workersPath).mtimeMs, mtimeBefore);

    // 3) mutator 抛错零写盘且缓存不被污染
    assert.throws(
      () =>
        mutateWorkersJson(dir, (list) => {
          list[0].name = "MutatedBeforeThrow";
          throw new Error("boom");
        }),
      /boom/
    );
    assert.equal(fs.readFileSync(workersPath, "utf8"), rawBefore);
    assert.equal(loadWorkersJson(dir)[0].name, "Demo CLI");
    assert.deepEqual(listTmpFiles(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Suite D-12: applyWorkspaceRoot 走共享 mutateWorkersJson 回归无 .tmp 残留且其他 Worker 不受影响", () => {
  const root = makeTempDir("ah-nc-d12-");
  try {
    const home = path.join(root, "home");
    const docs = path.join(home, "Documents");
    const customDir = path.join(home, "Projects");
    fs.mkdirSync(docs, { recursive: true });
    fs.mkdirSync(customDir, { recursive: true });

    const cfgDir = path.join(root, "cfg");
    fs.mkdirSync(cfgDir, { recursive: true });
    saveWorkersJson(cfgDir, [
      { key: "claude", name: "Claude", platform: "claude", command: "claude -p {prompt}", enabled: true },
      { key: "codex", name: "Codex", platform: "codex", command: "codex exec {prompt}", enabled: true, workspace_root: docs },
    ]);

    const ok = applyWorkspaceRoot(cfgDir, "claude", { mode: "custom", path: customDir }, { homeDir: home, env: {} });
    assert.equal(ok.ok, true);
    assert.equal(ok.changed, true);

    const workers = loadWorkersJson(cfgDir);
    assert.equal(workers.find((w) => w.key === "claude")?.workspace_root, customDir);
    assert.equal(workers.find((w) => w.key === "codex")?.workspace_root, docs, "其他 Worker 不得受影响");
    assert.deepEqual(listTmpFiles(cfgDir), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ==================== Suite E：DeviceDaemon 与内嵌 HubRuntime 热加载及进程 env 覆写（13-15） ====================

test("Suite E-13: 独立 DeviceDaemon 不重启热加载 AH_IMESSAGE_WAKE / TARGETS 与 AH_REMOTE_DEVICE_SETTINGS", async () => {
  const root = makeTempDir("ah-nc-e13-");
  try {
    const home = path.join(root, "home");
    const targetDir = path.join(home, "Projects");
    fs.mkdirSync(targetDir, { recursive: true });
    const cfgDir = path.join(root, "cfg");
    fs.mkdirSync(cfgDir, { recursive: true });
    saveWorkersJson(cfgDir, [
      { key: "claude", name: "Claude", platform: "claude", command: "claude -p {prompt}", enabled: true },
    ]);

    const sent = [];
    const wakeReports = [];
    const syncedMetas = [];
    // 拆分为 darwin 实例测 macOS iMessage 热加载 + process.platform 实例测工作区根路径热加载，
    // 避免 Windows CI 上宿主机盘符路径（C:\...）与硬编码 darwin POSIX 规则冲突。
    const imessageDaemon = new DeviceDaemon({
      configDir: cfgDir,
      deviceId: "mac-hot",
      hubUrl: "http://127.0.0.1:8787",
      homeDir: home,
      platform: "darwin",
      env: {},
      allowRemoteWorkspaceEdit: false,
      imessageSenderFn: async ({ target, message }) => {
        sent.push({ target, message });
        return { ok: true };
      },
      client: {
        async syncDevice(_id, _payload, meta) {
          syncedMetas.push(meta);
          return { ok: true };
        },
        async reportWakeResult(_id, res) {
          wakeReports.push(res);
          return { ok: true };
        },
      },
      logger: { info() {}, warn() {}, error() {}, log() {} },
    });
    const wsDaemon = new DeviceDaemon({
      configDir: cfgDir,
      deviceId: "host-hot",
      hubUrl: "http://127.0.0.1:8787",
      homeDir: home,
      platform: process.platform,
      env: {},
      allowRemoteWorkspaceEdit: false,
      client: {
        async syncDevice() {
          return { ok: true };
        },
      },
      logger: { info() {}, warn() {}, error() {}, log() {} },
    });

    // 初始均关闭
    assert.equal(imessageDaemon.imessageWakeReady, false);
    assert.equal(wsDaemon.remoteWorkspaceEdit, false);

    // 1) 未开启时收到 wake 与 workspace_apply 均拒绝
    await imessageDaemon._handlePendingWakes([
      {
        wake_id: "wk_1",
        agent_id: "cloud-a",
        channel: "imessage",
        target: "+8613800138000",
        message: "[A2A-WAKE] first",
        remaining_ttl_ms: 60_000,
      },
    ]);
    assert.equal(wakeReports.at(-1)?.error_code, "disabled");

    await wsDaemon._applyWorkspaceRequests([
      { request_id: "req_1", worker_key: "claude", root: { mode: "custom", path: targetDir }, operator: "owner" },
    ]);
    assert.equal(wsDaemon._lastWorkspaceApply.get("claude")?.code, "remote_edit_disabled");

    // 2) 运行期改写 app.env，不重启 daemon
    patchNodeAppEnv(
      cfgDir,
      {
        AH_IMESSAGE_WAKE: "1",
        AH_IMESSAGE_WAKE_TARGETS: "+8613800138000, Bot@iCloud.com",
        AH_REMOTE_DEVICE_SETTINGS: "1",
      },
      { source: "local", processEnv: {} }
    );

    // _refreshAppEnvState 感知变化并置 _pendingConfigSync = true
    assert.equal(imessageDaemon._refreshAppEnvState(), true);
    assert.equal(imessageDaemon._pendingConfigSync, true);
    assert.equal(imessageDaemon.imessageWakeReady, true);
    assert.equal(wsDaemon._refreshAppEnvState(), true);
    assert.equal(wsDaemon._pendingConfigSync, true);
    assert.equal(wsDaemon.remoteWorkspaceEdit, true);

    await imessageDaemon._flushLocalConfigChanges();
    assert.equal(imessageDaemon._pendingConfigSync, false);
    assert.equal(syncedMetas.at(-1)?.capabilities?.imessage_wake_enabled, true);

    // _handlePendingWakes 与 _applyWorkspaceRequests 立即按新磁盘值放行
    await imessageDaemon._handlePendingWakes([
      {
        wake_id: "wk_2",
        agent_id: "cloud-a",
        channel: "imessage",
        target: "bot@icloud.com",
        message: "[A2A-WAKE] hot reloaded",
        remaining_ttl_ms: 60_000,
      },
    ]);
    assert.equal(wakeReports.at(-1)?.ok, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].target, "bot@icloud.com");

    await wsDaemon._applyWorkspaceRequests([
      { request_id: "req_2", worker_key: "claude", root: { mode: "custom", path: targetDir }, operator: "owner" },
    ]);
    assert.equal(wsDaemon._lastWorkspaceApply.get("claude")?.ok, true);
    assert.equal(loadWorkersJson(cfgDir)[0].workspace_root, targetDir);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Suite E-14: startHubRuntime({ withDeviceDaemon: true }) 运行期改写 app.env 不重启即可同步能力到 Hub broker", async () => {
  const dir = makeTempDir("ah-nc-e14-");
  const deviceId = "hub-hot-local";
  saveConfigJson(dir, { mode: "hub", deviceId, listen: "127.0.0.1:0" });
  saveWorkersJson(dir, []);
  // 启动前先在磁盘写入关闭状态，专门验证 hub-runtime 不再把启动期 appEnv 快照传给 DeviceDaemon 导致热更新被永久遮蔽
  writeLockedAppEnvVars(dir, {
    AH_API_TOKEN: "hot_owner_tok",
    AH_IMESSAGE_WAKE: "0",
  });

  const rt = await startHubRuntime({
    configDir: dir,
    listen: "127.0.0.1:0",
    env: {},
    withDeviceDaemon: true,
    logger: { info() {}, warn() {}, error() {}, log() {} },
  });
  try {
    assert.ok(rt.deviceDaemon, "应已装配内嵌 DeviceDaemon");
    // 兼容非 macOS CI：确保平台判定按 darwin 验证 iMessage 能力热同步
    rt.deviceDaemon.platform = "darwin";

    const waitFor = async (pred, what) => {
      for (let i = 0; i < 100; i++) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error(`超时未等到: ${what}`);
    };

    await waitFor(() => rt.deviceDaemon._lastSyncSuccessAt > 0, "首次同步完成");
    assert.equal(rt.deviceDaemon.imessageWakeReady, false);
    assert.equal(rt.broker.getDeviceCapabilities(deviceId).imessage_wake_enabled, false);

    // 运行期写入 app.env 开启 iMessage 提醒与联系人白名单，不重启 Hub
    patchNodeAppEnv(
      dir,
      {
        AH_IMESSAGE_WAKE: "1",
        AH_IMESSAGE_WAKE_TARGETS: "+8613800138000",
      },
      { source: "local", processEnv: {} }
    );

    // 主动触发一次本地变更巡检（等价 5s 定时器 tick），确认不重启即可生效并同步到 Hub broker
    await rt.deviceDaemon._flushLocalConfigChanges();
    assert.equal(rt.deviceDaemon.imessageWakeReady, true);
    assert.equal(rt.broker.getDeviceCapabilities(deviceId).imessage_wake_enabled, true);
  } finally {
    await rt.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Suite E-15: 进程级外部 env 显式覆写 AH_IMESSAGE_WAKE=0 时写盘 app.env 不覆盖进程级设置且回执返回 overridden_by_env", () => {
  const dir = makeTempDir("ah-nc-e15-");
  try {
    const procEnv = { AH_IMESSAGE_WAKE: "0" };
    const daemon = new DeviceDaemon({
      configDir: dir,
      deviceId: "mac-override",
      hubUrl: "http://127.0.0.1:8787",
      platform: "darwin",
      env: procEnv,
      logger: { info() {}, warn() {}, error() {}, log() {} },
    });

    const patchRes = patchNodeAppEnv(
      dir,
      {
        AH_IMESSAGE_WAKE: "1",
        AH_IMESSAGE_WAKE_TARGETS: "+8613800138000",
      },
      { source: "local", processEnv: procEnv }
    );
    assert.equal(patchRes.ok, true);
    assert.deepEqual(patchRes.overridden_by_env, ["AH_IMESSAGE_WAKE"]);

    daemon._refreshAppEnvState();
    assert.equal(daemon.imessageWakeEnabled, false, "进程级 AH_IMESSAGE_WAKE=0 必须高于磁盘 app.env");
    assert.equal(daemon.imessageWakeReady, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ==================== Suite F：setup 与 doctor 联动及零密钥泄露（16） ====================

test("Suite F-16: maybeConfigureImessageWake 与 runDoctor 联动通过，进程 env 覆写给出明确提示且零密钥泄露", async () => {
  const dir = makeTempDir("ah-nc-f16-");
  try {
    saveConfigJson(dir, { mode: "device", deviceId: "mac-f16" });
    const answers = ["y", "invalid-target", "+8613800138000, Bot@iCloud.com, bot@icloud.com"];
    const rl = {
      question(_q, cb) {
        cb(answers.shift() || "");
      },
    };
    const setupLogs = [];
    const wrote = await maybeConfigureImessageWake({
      configDir: dir,
      rl,
      io: { log: (m) => setupLogs.push(String(m)) },
      platform: "darwin",
    });
    assert.equal(wrote, true);
    assert.ok(setupLogs.some((l) => l.includes("格式不对")));

    const envOnDisk = readEnvFile(path.join(dir, "app.env"));
    assert.equal(envOnDisk.AH_IMESSAGE_WAKE, "1");
    assert.equal(envOnDisk.AH_IMESSAGE_WAKE_TARGETS, "+8613800138000,bot@icloud.com");

    // 正常情况下 doctor 通过并报告开启了 2 个联系人
    const okLogs = [];
    await runDoctor({
      configDir: dir,
      platform: "darwin",
      env: {},
      io: { log: (m) => okLogs.push(String(m)) },
      fetchFn: async () => ({ ok: false, status: 599, json: async () => ({}) }),
    });
    assert.ok(okLogs.some((l) => l.includes("本机 iMessage 任务提醒已开启") && l.includes("2 个联系人")));
    assert.ok(okLogs.some((l) => l.includes("远程设备设置开关")));

    // 存在进程级环境变量覆写（包含高敏 AH_API_TOKEN）时，doctor 必须明示覆写键名且绝不泄露明文密钥
    const secretVal = "ah_owner_TOP_SECRET_DO_NOT_LOG_42";
    const overrideLogs = [];
    await runDoctor({
      configDir: dir,
      platform: "darwin",
      env: {
        AH_API_TOKEN: secretVal,
        AH_IMESSAGE_WAKE: "0",
        AH_REMOTE_DEVICE_SETTINGS: "1",
      },
      io: { log: (m) => overrideLogs.push(String(m)) },
      fetchFn: async () => ({ ok: false, status: 599, json: async () => ({}) }),
    });
    const combined = overrideLogs.join("\n");
    assert.ok(combined.includes("进程环境变量正在覆写"), "存在覆写时必须给出明确提示");
    assert.ok(combined.includes("AH_IMESSAGE_WAKE"));
    assert.ok(combined.includes("AH_API_TOKEN"));
    assert.ok(combined.includes("AH_REMOTE_DEVICE_SETTINGS"));
    assert.equal(combined.includes(secretVal), false, "doctor 输出严禁泄露任何明文密钥");

    // hub + noDevice（纯控制面 Hub）不应输出无关的远程设备设置开关提示
    const hubNoDevDir = makeTempDir("ah-nc-f16-hub-");
    try {
      saveConfigJson(hubNoDevDir, { mode: "hub", noDevice: true });
      const hubLogs = [];
      await runDoctor({
        configDir: hubNoDevDir,
        platform: "linux",
        env: { AH_HOME: hubNoDevDir },
        io: { log: (m) => hubLogs.push(String(m)) },
        fetchFn: async () => ({ ok: false, status: 599, json: async () => ({}) }),
      });
      const hubText = hubLogs.join("\n");
      assert.equal(hubText.includes("远程设备设置开关"), false, "纯控制面 Hub 不应输出远程设备设置开关");
      assert.equal(hubText.includes("进程环境变量正在覆写"), false, "仅设 AH_HOME 时不应误报覆写");
    } finally {
      fs.rmSync(hubNoDevDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
