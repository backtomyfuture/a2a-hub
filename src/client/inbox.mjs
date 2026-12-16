// 本地 Agent 收件箱、人类审批与定时打卡 CLI（`ah inbox`、`ah present` 与 `ah schedule`）。
// 仅走 Hub REST API，不直接碰 SQLite。

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GatewayClient } from "./gateway-client.mjs";
import { parseSimpleFlags } from "../cli/flags.mjs";
import { loadConfigJson, readLiveHubUrl, resolveClientToken } from "../core/config.mjs";
import { DEFAULT_TIMEZONE } from "../core/cron.mjs";
import { normalizeFlowAction } from "../core/task-present.mjs";
import { extractHubFileId, guessMimeByFilename } from "../store/files.mjs";

export async function uploadLocalAttachments(client, rawAttach, { taskId = null } = {}) {
  if (!rawAttach) return [];
  const list = (Array.isArray(rawAttach) ? rawAttach : [rawAttach])
    .flatMap((v) => String(v || "").split(","))
    .map((s) => s.trim())
    .filter(Boolean);
  const uploaded = [];
  for (const filePath of list) {
    const absPath = path.resolve(filePath);
    if (!fs.existsSync(absPath)) {
      // 支持直接使用 hub://files/<id> 或 /api/v1/files/<id> 零拷贝转发已有附件
      const fid = extractHubFileId(filePath);
      if (fid) {
        uploaded.push({ id: fid, uri: `hub://files/${fid}` });
        continue;
      }
      throw new Error(`附件文件不存在: ${filePath}`);
    }
    const st = fs.statSync(absPath);
    if (!st.isFile()) {
      throw new Error(`附件路径不是普通文件: ${filePath}`);
    }
    const buf = fs.readFileSync(absPath);
    const name = path.basename(absPath);
    const mime = guessMimeByFilename(name);
    const res = await client.uploadFile({ buffer: buf, name, mime, taskId });
    const f = res.file;
    uploaded.push({
      id: f.id,
      uri: f.uri,
      name: f.name,
      mime: f.mime,
      size: f.size,
      sha256: f.sha256,
    });
  }
  return uploaded;
}

export function makeClientForConfig(configDir, { hubUrl, token } = {}) {
  const cfg = loadConfigJson(configDir);
  const url = hubUrl || readLiveHubUrl(configDir) || cfg.hubUrl || "http://127.0.0.1:8787";
  const tok = resolveClientToken(configDir, {
    explicitToken: token,
    prefer: cfg.mode === "agent" ? "agent" : "auto",
  });
  return {
    client: new GatewayClient(url, { token: tok }),
    cfg,
    agentId: cfg.agentId || "",
  };
}

function parseOptionalLeaseSec(flags) {
  if (flags.lease === undefined) return undefined;
  const n = flags.lease === true || flags.lease === "" ? NaN : Number(flags.lease);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error("--lease 必须是大于 0 的数字");
  }
  return Math.trunc(n);
}

export async function runInboxCommand(args, { configDir, io = console } = {}) {
  const flags = parseSimpleFlags(args);
  const sub = flags._[0] || (flags.pop ? "pop" : "list");
  const pos = flags._.slice(1);
  const { client, agentId } = makeClientForConfig(configDir, { hubUrl: flags.hub, token: flags.token });
  const targetAgent = (typeof flags.agent === "string" ? flags.agent : "") || agentId;
  const rawClaimToken = flags["claim-token"] ?? flags.claim_token ?? process.env.AH_CLAIM_TOKEN;
  const claimTokenOpt = typeof rawClaimToken === "string" && rawClaimToken.trim() ? { claimToken: rawClaimToken.trim() } : {};

  if (sub === "check") {
    if (!targetAgent) throw new Error("请指定 --agent <id> 或在 agent 模式下配置 agentId");
    const r = await client.checkAgent(targetAgent);
    io.log(JSON.stringify(r, null, 2));
    return 0;
  }

  if (sub === "pop") {
    const leaseSec = parseOptionalLeaseSec(flags);
    const r = await client.claimNext({
      agentIds: targetAgent ? [targetAgent] : null,
      ...(leaseSec !== undefined ? { leaseSec } : {}),
    });
    if (r?.task) {
      io.log(JSON.stringify(r.task, null, 2));
    }
    return 0;
  }

  if (sub === "list") {
    if (targetAgent) {
      const r = await client.inboxAgent(targetAgent, { state: flags.state || "" });
      io.log(JSON.stringify(r.tasks || [], null, 2));
      return 0;
    }
    const r = await client.listTasks({ state: flags.state || "" });
    io.log(JSON.stringify(r.tasks || [], null, 2));
    return 0;
  }

  if (sub === "show" || sub === "read") {
    const taskId = pos[0];
    if (!taskId) throw new Error("用法: ah inbox show <task_id>");
    const r = await client.getTask(taskId);
    io.log(JSON.stringify(r.task, null, 2));
    return 0;
  }

  if (sub === "claim") {
    const taskId = pos[0];
    if (!taskId) throw new Error("用法: ah inbox claim <task_id> [--lease <sec>]");
    const leaseSec = parseOptionalLeaseSec(flags);
    const r = await client.claimTask(taskId, {
      ...(leaseSec !== undefined ? { leaseSec } : {}),
    });
    io.log(JSON.stringify(r.task, null, 2));
    return 0;
  }

  if (sub === "heartbeat") {
    const taskId = pos[0];
    if (!taskId) throw new Error("用法: ah inbox heartbeat <task_id> [--text <进度>] [--lease <sec>]");
    const leaseSec = parseOptionalLeaseSec(flags);
    const progressText = typeof flags.text === "string" ? flags.text : (typeof flags.summary === "string" ? flags.summary : "");
    const r = await client.heartbeat(taskId, {
      progress: progressText ? { text: progressText } : {},
      ...(leaseSec !== undefined ? { leaseSec } : {}),
      ...claimTokenOpt,
    });
    io.log(JSON.stringify(r.task, null, 2));
    return 0;
  }

  if (sub === "complete" || sub === "done") {
    const taskId = pos[0];
    if (!taskId) throw new Error("用法: ah inbox done <task_id> [--summary ...] [--text ...] [--data <json|@file>] [--transfer <json|@file>] [--attach <file>] [--flow-action <continue|stop>]");
    const dataObj = parseJsonOrFileFlag(flags, "data");
    const transferObj = parseJsonOrFileFlag(flags, "transfer");
    const rawFlowAction = flags["flow-action"] !== undefined ? flags["flow-action"] : flags.flow_action;
    const flowAction = rawFlowAction !== undefined ? normalizeFlowAction(rawFlowAction, { strict: true }) : "";
    const attachments = await uploadLocalAttachments(client, flags.attach, { taskId });
    const r = await client.complete(taskId, {
      summary: flags.summary || flags.text || "完成",
      text: flags.text || flags.summary || "完成",
      ...(dataObj !== undefined ? { data: dataObj } : {}),
      ...(transferObj !== undefined ? { transfer: transferObj } : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(flowAction ? { flow_action: flowAction } : {}),
      ...claimTokenOpt,
    });
    io.log(JSON.stringify(r.task, null, 2));
    return 0;
  }

  if (sub === "fail") {
    const taskId = pos[0];
    if (!taskId) throw new Error("用法: ah inbox fail <task_id> [--error ... | --text ...]");
    const r = await client.fail(taskId, {
      error: flags.error || flags.text || "failed",
      retryable: Boolean(flags.retryable),
      ...claimTokenOpt,
    });
    io.log(JSON.stringify(r.task, null, 2));
    return 0;
  }

  if (sub === "ask") {
    const taskId = pos[0];
    if (!taskId) throw new Error("用法: ah inbox ask <task_id> --prompt <问题>");
    const r = await client.ask(taskId, { prompt: flags.prompt || flags.text || "", ...claimTokenOpt });
    io.log(JSON.stringify(r.task, null, 2));
    return 0;
  }

  if (sub === "auth") {
    const taskId = pos[0];
    if (!taskId) throw new Error("用法: ah inbox auth <task_id> --reason <原因>");
    const r = await client.requestAuth(taskId, {
      reason: flags.reason || flags.text || "需要机主审批",
      riskLevel: flags.risk || "high",
      ...claimTokenOpt,
    });
    io.log(JSON.stringify(r.task, null, 2));
    return 0;
  }

  if (sub === "updates") {
    if (!targetAgent) throw new Error("请指定 --agent <leader_id>");
    const r = await client.getAgentUpdates(targetAgent, {
      since: flags.since,
      ack: flags.ack,
      advance: Boolean(flags.new || flags.advance),
      full: Boolean(flags.full),
      includeWorking: Boolean(flags["include-working"] || flags.include_working),
    });
    io.log(JSON.stringify(r, null, 2));
    return 0;
  }

  throw new Error(`未知 inbox 子命令: ${sub}`);
}

function parseJsonOrFileFlag(flags, flagName) {
  const raw = flags[flagName];
  if (raw === undefined) return undefined;
  if (raw === true || !String(raw).trim()) throw new Error(`--${flagName} 需要指定 JSON 字符串或 @文件路径`);
  const spec = String(raw).trim();
  const text = spec.startsWith("@")
    ? fs.readFileSync(path.resolve(spec.slice(1).trim()), "utf8")
    : spec;
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`--${flagName} 不是合法 JSON: ${err.message}`);
  }
}

function parseOptionalNonNegIntFlag(flags, flagName) {
  const raw = flags[flagName];
  if (raw === undefined) return undefined;
  if (raw === true || String(raw).trim() === "") {
    throw new Error(`--${flagName} 需要指定非负整数`);
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0 || Math.floor(num) !== num) {
    throw new Error(`--${flagName} 必须是非负整数（收到 ${raw}）`);
  }
  return num;
}

export async function runPresentCommand(args, { configDir, io = console } = {}) {
  const flags = parseSimpleFlags(args);
  const sub = flags._[0] || "list";
  const pos = flags._.slice(1);
  const { client } = makeClientForConfig(configDir, { hubUrl: flags.hub, token: flags.token });

  if (sub === "list") {
    const [a, q] = await Promise.all([
      client.listTasks({ state: "auth-required", summary: 1 }),
      client.listTasks({ state: "input-required", summary: 1 }),
    ]);
    const items = [...(a.tasks || []), ...(q.tasks || [])].sort((x, y) => x.created_at - y.created_at);
    if (!items.length) {
      io.log("暂无待我处理的审批或追问。");
      return 0;
    }
    for (const t of items) {
      io.log(`[${t.state}] ${t.id} -> ${t.to_agent_id} | ${t.title}`);
    }
    return 0;
  }

  if (sub === "approve" || sub === "deny") {
    const taskId = pos[0];
    if (!taskId) throw new Error(`用法: ah present ${sub} <task_id> [--note ...]`);
    const r = await client.decideApproval(taskId, {
      decision: sub === "approve" ? "approve" : "deny",
      note: flags.note || "",
      channel: "cli",
    });
    io.log(`已${sub === "approve" ? "签名批准" : "拒绝"}任务 ${taskId} -> 状态 ${r.task.state}`);
    return 0;
  }

  if (sub === "reply") {
    const taskId = pos[0];
    const body = flags.body || flags.text || pos.slice(1).join(" ");
    const attachments = await uploadLocalAttachments(client, flags.attach, { taskId });
    if (!taskId || (!body && !attachments.length)) {
      throw new Error("用法: ah present reply <task_id> <回复文本> [--attach <file>]");
    }
    const r = await client.replyTask(taskId, { body: body || "", attachments });
    io.log(`已回复任务 ${taskId} -> 状态 ${r.task.state}`);
    return 0;
  }

  throw new Error(`未知 present 子命令: ${sub}`);
}

export async function runScheduleCommand(args, { configDir, io = console, spawnFn = spawn } = {}) {
  // 切分 `--` 之后的被包裹命令（供 `ah schedule run <id> --every 6d -- ./my-job.sh` 零侵入包裹执行）
  const dashIdx = args.indexOf("--");
  const headArgs = dashIdx >= 0 ? args.slice(0, dashIdx) : args;
  const wrappedCmd = dashIdx >= 0 ? args.slice(dashIdx + 1) : [];

  const flags = parseSimpleFlags(headArgs);
  const sub = flags._[0] || "list";
  const pos = flags._.slice(1);
  const { client, agentId } = makeClientForConfig(configDir, { hubUrl: flags.hub, token: flags.token });
  const targetAgent = (typeof flags.agent === "string" ? flags.agent : "") || agentId;

  const postRun = (scheduleId, payload) => {
    if (targetAgent) {
      return client.reportScheduleRun(targetAgent, scheduleId, payload);
    }
    return client.post(`/api/v1/schedules/${encodeURIComponent(scheduleId)}/runs`, payload);
  };

  if (sub === "list") {
    const pathUrl = targetAgent
      ? `/api/v1/schedules?agent_id=${encodeURIComponent(targetAgent)}`
      : "/api/v1/schedules";
    const r = await client.get(pathUrl);
    if (flags.json) {
      io.log(JSON.stringify(r.schedules || [], null, 2));
      return 0;
    }
    for (const s of r.schedules || []) {
      const expr =
        s.trigger_type === "event"
          ? `event (debounce ${s.task_template?.trigger?.debounce_sec || 0}s, pending ${s.pending_hooks_count || 0})`
          : s.cron_expr
            ? `${s.cron_expr} (${s.timezone || DEFAULT_TIMEZONE})`
            : `every ${s.interval_min}m`;
      io.log(
        `${s.agent_id}/${s.id}  [${(s.driver || "edge").padEnd(4)} | ${(s.health || "idle").padEnd(8)}]  ${expr}  | ${s.name}`
      );
    }
    return 0;
  }

  // 零 Token 包裹执行任意本地命令：直接传参数数组不经 shell（防引号丢失与注入），收到信号终止一律判失败。
  if (sub === "run") {
    const scheduleId = pos[0];
    const cmdParts = wrappedCmd.length ? wrappedCmd : pos.slice(1);
    if (!scheduleId || !cmdParts.length) {
      throw new Error("用法: ah schedule run <schedule_id> [--every 6d] [--name 名称] -- <原命令与参数...>");
    }
    const outStream = io === console ? process.stdout : io?.stdout;
    const errStream = io === console ? process.stderr : io?.stderr;
    const startedAt = Date.now();
    const execRes = await new Promise((resolve) => {
      let outTail = "";
      let errTail = "";
      let settled = false;
      const finish = (val) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };
      const child = spawnFn(cmdParts[0], cmdParts.slice(1), {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      child.stdout?.on("data", (chunk) => {
        outStream?.write?.(chunk);
        outTail = (outTail + chunk.toString("utf8")).slice(-1200);
      });
      child.stderr?.on("data", (chunk) => {
        errStream?.write?.(chunk);
        errTail = (errTail + chunk.toString("utf8")).slice(-1200);
      });
      child.on("error", (err) => finish({ code: 1, signal: null, outTail, errTail: err.message }));
      child.on("close", (code, signal) => {
        if (signal) {
          const sigNum = os.constants?.signals?.[signal] || 0;
          finish({ code: sigNum ? 128 + sigNum : 1, signal, outTail, errTail });
          return;
        }
        finish({ code: typeof code === "number" ? code : 1, signal: null, outTail, errTail });
      });
    });

    const durationMs = Math.max(0, Date.now() - startedAt);
    const lastLine = (txt) =>
      String(txt || "")
        .trim()
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .pop() || "";

    const ok = execRes.code === 0 && !execRes.signal;
    try {
      await postRun(scheduleId, {
        outcome: ok ? "completed" : "failed",
        ...(flags.name ? { name: String(flags.name) } : {}),
        ...(flags.every ? { every: String(flags.every) } : {}),
        ...(flags.cron ? { cron_expr: String(flags.cron) } : {}),
        ...(flags.timezone ? { timezone: String(flags.timezone) } : {}),
        ...(flags.window ? { window_key: String(flags.window) } : {}),
        duration_ms: durationMs,
        ...(ok
          ? { summary: flags.summary || lastLine(execRes.outTail) || "执行成功" }
          : {
              error:
                flags.error ||
                lastLine(execRes.errTail) ||
                (execRes.signal ? `进程被信号终止 (${execRes.signal})` : lastLine(execRes.outTail) || `命令退出码 ${execRes.code}`),
            }),
      });
    } catch (err) {
      io.error?.(`[ah schedule] 上报状态失败: ${err?.message || err}`);
    }
    return execRes.code;
  }

  if (sub === "ok" || sub === "fail" || sub === "noop") {
    const scheduleId = pos[0];
    const positionalMsg = pos.slice(1).join(" ").trim();
    if (!scheduleId) {
      throw new Error(`用法: ah schedule ${sub} <schedule_id> [简短说明] [--every 6d] [--name 名称]`);
    }
    const outcome = sub === "fail" ? "failed" : sub === "noop" ? "noop" : "completed";
    const attachments = outcome === "completed" ? await uploadLocalAttachments(client, flags.attach) : [];
    const msg = flags.summary || flags.text || positionalMsg;
    const payload = {
      outcome,
      ...(flags.name ? { name: String(flags.name) } : {}),
      ...(flags.every ? { every: String(flags.every) } : {}),
      ...(flags.cron ? { cron_expr: String(flags.cron) } : {}),
      ...(flags.timezone ? { timezone: String(flags.timezone) } : {}),
      ...(flags.window ? { window_key: String(flags.window) } : {}),
      ...(flags.title ? { title: String(flags.title) } : {}),
      ...(outcome === "completed"
        ? {
            summary: msg || "完成",
            ...(flags.text ? { text: String(flags.text) } : {}),
          }
        : {}),
      ...(outcome === "failed" ? { error: String(flags.error || msg || "执行失败") } : {}),
      ...(outcome === "noop" && msg ? { summary: msg } : {}),
      ...(attachments.length ? { attachments } : {}),
    };
    const r = await postRun(scheduleId, payload);
    io.log(JSON.stringify(r, null, 2));
    return 0;
  }

  if (sub === "hook") {
    const hookPos = flags._.slice(1);
    const action = String(hookPos[0] || "").trim().toLowerCase();
    const id = String(hookPos[1] || flags.id || "").trim();
    if (!action || !id) {
      throw new Error(
        "用法: ah schedule hook <create|token|rotate|fire|cancel> <id> [选项]"
      );
    }

    if (action === "create") {
      const stepsObj = parseJsonOrFileFlag(flags, "steps");
      const schemaObj = parseJsonOrFileFlag(flags, "schema");
      const gateRuleObj = parseJsonOrFileFlag(flags, "gate-rule") ?? parseJsonOrFileFlag(flags, "gate_rule");
      const notifyRuleObj = parseJsonOrFileFlag(flags, "notify-rule") ?? parseJsonOrFileFlag(flags, "notify_rule");
      const rawNotifyMode = flags["notify-mode"] ?? flags.notify_mode;
      const notifyMode =
        rawNotifyMode !== undefined && rawNotifyMode !== true && String(rawNotifyMode).trim() !== ""
          ? String(rawNotifyMode).trim().toLowerCase()
          : undefined;

      const rawTo = Array.isArray(flags.to)
        ? flags.to
        : flags.to !== undefined && flags.to !== true
          ? [flags.to]
          : [];
      const toList = [
        ...new Set(
          rawTo
            .flatMap((v) => String(v || "").split(","))
            .map((s) => s.trim())
            .filter(Boolean)
        ),
      ];

      if (!stepsObj && !toList.length) {
        throw new Error("请指定 --to <agent[,agent2]> 或 --steps <json|@file>");
      }
      if (stepsObj !== undefined && (!Array.isArray(stepsObj) || !stepsObj.length)) {
        throw new Error("--steps 必须是非空 JSON 数组");
      }
      if (stepsObj && (schemaObj !== undefined || gateRuleObj !== undefined)) {
        throw new Error("传入 --steps 时请将 receipt_schema 与 gate_rule 直接写进对应步骤中");
      }

      const debounceSec = parseOptionalNonNegIntFlag(flags, "debounce");
      const debounceModeRaw = flags["debounce-mode"] ?? flags.debounce_mode;
      const dedupSec = parseOptionalNonNegIntFlag(flags, "dedup");
      const maxWaitSec =
        flags["max-wait"] !== undefined
          ? parseOptionalNonNegIntFlag(flags, "max-wait")
          : parseOptionalNonNegIntFlag(flags, "max_wait");

      const trigger = {
        type: "event",
        ...(debounceSec !== undefined ? { debounce_sec: debounceSec } : {}),
        ...(debounceModeRaw !== undefined ? { debounce_mode: String(debounceModeRaw).trim() } : {}),
        ...(dedupSec !== undefined ? { dedup_window_sec: dedupSec } : {}),
        ...(maxWaitSec !== undefined ? { max_wait_sec: maxWaitSec } : {}),
      };

      const nameText = typeof flags.name === "string" && flags.name.trim() ? flags.name.trim() : id;
      const titleText = typeof flags.title === "string" && flags.title.trim() ? flags.title.trim() : nameText;
      const inputText = typeof flags.text === "string" ? flags.text : "";

      const taskTemplate = {
        trigger,
        title: titleText,
        ...(inputText ? { input_text: inputText } : {}),
        ...(notifyMode !== undefined ? { notify_mode: notifyMode } : {}),
        ...(notifyRuleObj !== undefined ? { notify_rule: notifyRuleObj } : {}),
        ...(stepsObj
          ? { steps: stepsObj }
          : gateRuleObj !== undefined
            ? {
                steps: [
                  {
                    agents: toList,
                    ...(schemaObj !== undefined ? { receipt_schema: schemaObj } : {}),
                    gate_rule: gateRuleObj,
                  },
                ],
              }
            : {
                to: toList.length === 1 ? toList[0] : toList,
                ...(schemaObj !== undefined ? { params: { receipt_schema: schemaObj } } : {}),
              }),
      };

      const r = await client.upsertHubSchedule(id, {
        driver: "hub",
        name: nameText,
        enabled: flags.disabled ? false : true,
        task_template: taskTemplate,
      });
      const createdHook = r?.hook || {};
      const createdUrl = createdHook.url || createdHook.path || r?.hook_url || "";
      const createdTok = createdHook.token || r?.hook_token || "";
      if (flags.json) {
        io.log(JSON.stringify(r, null, 2));
      } else {
        io.log(`已创建事件触发规则: ${r.schedule?.id || id}`);
        if (createdUrl) io.log(`Hook URL: ${createdUrl}`);
        if (createdTok) io.log(`Hook Token: ${createdTok}`);
      }
      return 0;
    }

    if (action === "token") {
      const r = await client.getScheduleHook(id);
      const h = r?.hook || {};
      const hookUrl = h.url || h.path || r?.hook_url || "";
      const hookTok = h.token || r?.hook_token || "";
      const keyVer = h.key_version ?? r?.key_version ?? 1;
      if (flags.json) {
        io.log(JSON.stringify(r, null, 2));
      } else {
        io.log(`Schedule: ${h.schedule_id || r?.schedule_id || id} (key_version=${keyVer})`);
        if (hookUrl) io.log(`Hook URL: ${hookUrl}`);
        if (hookTok) io.log(`Hook Token: ${hookTok}`);
      }
      return 0;
    }

    if (action === "rotate") {
      const r = await client.rotateScheduleHookToken(id);
      const h = r?.hook || {};
      const hookUrl = h.url || h.path || r?.hook_url || "";
      const hookTok = h.token || r?.hook_token || "";
      const keyVer = h.key_version ?? r?.key_version ?? "";
      if (flags.json) {
        io.log(JSON.stringify(r, null, 2));
      } else {
        io.log(`已轮换 Hook Token: ${id} (key_version=${keyVer})`);
        if (hookUrl) io.log(`Hook URL: ${hookUrl}`);
        if (hookTok) io.log(`Hook Token: ${hookTok}`);
      }
      return 0;
    }

    if (action === "fire" || action === "cancel") {
      const explicitToken =
        typeof flags["hook-token"] === "string"
          ? flags["hook-token"].trim()
          : typeof flags.hook_token === "string"
            ? flags.hook_token.trim()
            : "";
      let hookToken = explicitToken;
      if (!hookToken) {
        const info = await client.getScheduleHook(id);
        hookToken = String(info?.hook?.token || info?.hook_token || "").trim();
      }
      if (!hookToken) {
        throw new Error(`未能获取 ${id} 的 hook_token（可传入 --hook-token）`);
      }
      const payloadObj = parseJsonOrFileFlag(flags, "payload");
      if (payloadObj !== undefined && (!payloadObj || typeof payloadObj !== "object" || Array.isArray(payloadObj))) {
        throw new Error("--payload 必须是 JSON 对象");
      }
      const key = typeof flags.key === "string" ? flags.key.trim() : "";
      const body = {
        action,
        ...(key ? { key } : {}),
        ...(payloadObj !== undefined ? { payload: payloadObj } : {}),
      };
      const r = await client.fireEventHook(id, hookToken, body);
      io.log(JSON.stringify(r, null, 2));
      return 0;
    }

    throw new Error(`未知 hook 子命令: ${action}（支持 create | token | rotate | fire | cancel）`);
  }

  throw new Error(`未知 schedule 子命令: ${sub}（支持 list | run | ok | fail | noop | hook）`);
}
