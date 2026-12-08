// 独立常驻 Agent 守护进程（mode=agent）。
// 适合云端/容器或单独运行某个可执行命令的 Agent，通过 40s HTTP 长轮询接单并回报结果。

import os from "node:os";
import path from "node:path";
import { isTaskApproved } from "../core/server-secret.mjs";
import { clampTimeoutSec, findCliSpec, loadConfigJson, resolveClientToken, taskHeartbeatIntervalMs, taskLivenessLeaseSec } from "../core/config.mjs";
import { markHubReceipt, recordActiveWorker } from "../core/active-task.mjs";
import { runDetachedCommand } from "../core/proc.mjs";
import { formatCliFailure, parseCliOutput, renderWorkerCommand } from "../core/receipt.mjs";
import { buildThinkingArgs, isThinkingEmbeddedInModel, normalizeThinkingLevel } from "../core/thinking.mjs";
import { GatewayClient } from "./gateway-client.mjs";
import { buildTaskPrompt, isClaimConflictError, prepareTaskRunDir, sleepAbortable, startTaskHeartbeat } from "./task-runner.mjs";

export const AGENT_RECONNECT_DELAYS_MS = [1000, 3000, 8000, 30_000];

export class AgentDaemon {
  constructor({
    configDir,
    agentId,
    hubUrl,
    token = "",
    command = "",
    cwd = "",
    platform = "",
    modelFlag = "",
    client = null,
    runner = runDetachedCommand,
    pollTimeoutSec = 35,
    heartbeatIntervalMs = undefined,
    idleWaitMs = 2000,
    reconnectDelaysMs = AGENT_RECONNECT_DELAYS_MS,
    logger = console,
  } = {}) {
    this.configDir = configDir;
    const cfg = loadConfigJson(configDir);
    this.agentId = agentId || cfg.agentId || "";
    this.hubUrl = String(hubUrl || cfg.hubUrl || "http://127.0.0.1:8787").replace(/\/+$/, "");
    this.token = resolveClientToken(configDir, { explicitToken: token, prefer: "agent" });
    this.command = command || cfg.command || "";
    this.cwd = cwd || cfg.cwd || os.homedir();
    this.platform = platform || cfg.platform || "";
    this.modelFlag = modelFlag || cfg.modelFlag || cfg.model_flag || "";
    this.client = client || new GatewayClient(this.hubUrl, { token: this.token });
    this.runner = runner;
    this.pollTimeoutSec = pollTimeoutSec;
    this.heartbeatIntervalMs = heartbeatIntervalMs !== undefined
      ? Math.max(Number(heartbeatIntervalMs) || 0, 20)
      : taskHeartbeatIntervalMs();
    this.idleWaitMs = idleWaitMs;
    this.reconnectDelaysMs = Array.isArray(reconnectDelaysMs) && reconnectDelaysMs.length
      ? reconnectDelaysMs
      : AGENT_RECONNECT_DELAYS_MS;
    this.logger = logger;
    this._running = false;
    this._seq = 0;
    this._pollAbort = new AbortController();
    this._taskAbort = new AbortController();
    this._activeTaskPromise = null;
  }

  async registerOnline() {
    const res = await this.client.registerAgent(
      {
        id: this.agentId,
        metadata: { host: os.hostname(), mode: "agent-daemon" },
      },
      { signal: this._pollAbort.signal }
    );
    if (!this.platform && res?.agent?.platform) {
      this.platform = String(res.agent.platform);
    }
    return res;
  }

  _buildPrompt(task, opts = {}) {
    return buildTaskPrompt(task, { ...opts, agentId: this.agentId });
  }

  async _prepareRunDir(task) {
    return await prepareTaskRunDir(task, {
      configDir: this.configDir,
      client: this.client,
      agentId: this.agentId,
      logTag: "agent-daemon",
      logger: this.logger,
    });
  }

  async runOnce() {
    const pollRes = await this.client.pollAgent(this.agentId, {
      since: this._seq,
      timeout: this.pollTimeoutSec,
      signal: this._pollAbort.signal,
    });
    if (pollRes?.seq) this._seq = Math.max(this._seq, Number(pollRes.seq));
    if (pollRes?.paused || !pollRes?.tasks?.length) return 0;

    // 收件箱保活模式（无 command，如 Muse VM）：仅长轮询维持在线，不抢单也不误标记 fail
    if (!this.command) {
      if (this.idleWaitMs > 0) {
        await sleepAbortable(this.idleWaitMs, this._pollAbort.signal);
      }
      return 0;
    }

    const candidate = pollRes.tasks[0];
    let claimed;
    try {
      const r = await this.client.claimTask(candidate.id, { leaseSec: taskLivenessLeaseSec() });
      claimed = r?.task;
    } catch {
      return 0;
    }
    if (!claimed) return 0;

    const claimToken = claimed.claim_token || undefined;
    const claimTokenOpt = claimToken ? { claimToken } : {};

    // 与 DeviceDaemon 同一条边界：进入过 auth-required 的任务，没有机主放行记录就不执行。
    const verdict = isTaskApproved(claimed);
    if (!verdict.ok) {
      await this.client.fail(claimed.id, { error: verdict.error, retryable: false, ...claimTokenOpt });
      return 1;
    }

    const { runDir, promptPath, promptText } = await this._prepareRunDir(claimed);

    const usesPromptArg = /\{prompt(?:_file)?\}/.test(String(this.command || ""));
    const cmdFirstTok = String(this.command || "").trim().replace(/^["']|["']$/g, "").split(/\s+/)[0] || "";
    const cmdBinBase = cmdFirstTok ? path.basename(cmdFirstTok).replace(/\.(?:exe|cmd|bat)$/i, "") : "";
    const spec = findCliSpec(this.platform) || findCliSpec(this.agentId) || findCliSpec(cmdBinBase);
    const requestedModel = String(claimed.model || "").trim();
    const rawThinking = normalizeThinkingLevel(claimed.thinking_level || "");
    const effectivePlatform = (spec && spec.platform) || this.platform || "";
    const requestedThinking = isThinkingEmbeddedInModel(requestedModel, effectivePlatform || this.agentId)
      ? ""
      : rawThinking;
    const { effectiveLevel: effectiveThinking } = buildThinkingArgs(spec?.thinking || null, requestedThinking);
    const cmd = renderWorkerCommand({
      worker: {
        key: this.agentId,
        platform: effectivePlatform,
        model_flag: this.modelFlag || spec?.modelFlag || "",
        command: this.command,
        cwd: this.cwd,
      },
      prompt: promptText,
      promptFile: promptPath,
      model: requestedModel,
      thinkingLevel: requestedThinking,
    });
    const timeoutSec = clampTimeoutSec(claimed.timeout_sec);
    const hb = startTaskHeartbeat({
      client: this.client,
      taskId: claimed.id,
      leaseSec: taskLivenessLeaseSec(),
      claimToken,
      intervalMs: this.heartbeatIntervalMs,
      baseSignal: this._taskAbort.signal,
    });
    const taskPromise = (async () => {
      try {
        const res = await this.runner(
          cmd,
          usesPromptArg ? null : promptText,
          timeoutSec,
          this.cwd,
          {
            AH_AGENT_ID: claimed.to_agent_id || this.agentId,
            AH_TASK_ID: claimed.id,
            AH_CONTEXT_ID: claimed.context_id,
            AH_RUN_DIR: runDir,
          },
          {
            signal: hb.signal,
            onSpawn: (child) => {
              recordActiveWorker({ configDir: this.configDir, taskId: claimed.id, runDir, pid: child?.pid });
            },
          }
        );
        hb.settle();
        if (hb.isAborted()) {
          markHubReceipt({ configDir: this.configDir, taskId: claimed.id, runDir });
          return;
        }
        const parsed = parseCliOutput(res.stdout, res.stderr);
        if (res.code === 0 && !parsed.isError) {
          const text = parsed.text || "(完成)";
          await this.client.complete(claimed.id, {
            summary: text.slice(0, 240),
            text,
            usage: parsed.usage,
            data: {
              requested_model: requestedModel,
              actual_model: parsed.actualModel || "",
              thinking_level: requestedThinking,
              effective_thinking: effectiveThinking,
            },
            ...claimTokenOpt,
          });
        } else {
          await this.client.fail(claimed.id, {
            error: formatCliFailure(parsed, res.stderr, res.code),
            retryable: false,
            ...claimTokenOpt,
          });
        }
        markHubReceipt({ configDir: this.configDir, taskId: claimed.id, runDir });
      } catch (err) {
        hb.settle();
        if (hb.isAborted() || isClaimConflictError(err)) {
          if (!hb.isAborted()) {
            this.logger.warn?.(`[agent-daemon] 丢弃过时任务回执 ${claimed.id}: ${err?.code || err?.message}`);
          }
          markHubReceipt({ configDir: this.configDir, taskId: claimed.id, runDir });
          return;
        }
        throw err;
      } finally {
        hb.stop();
      }
    })();
    this._activeTaskPromise = taskPromise;
    try {
      await taskPromise;
    } finally {
      if (this._activeTaskPromise === taskPromise) this._activeTaskPromise = null;
    }
    return 1;
  }

  async start() {
    if (this._pollAbort.signal.aborted) this._pollAbort = new AbortController();
    if (this._taskAbort.signal.aborted) this._taskAbort = new AbortController();
    this._running = true;
    let delayIdx = 0;
    let needRegister = true;
    while (this._running) {
      try {
        if (needRegister) {
          await this.registerOnline();
          needRegister = false;
        }
        await this.runOnce();
        delayIdx = 0;
      } catch (err) {
        if (!this._running || this._pollAbort.signal.aborted) break;
        const waitMs = this.reconnectDelaysMs[Math.min(delayIdx, this.reconnectDelaysMs.length - 1)] || 3000;
        delayIdx = Math.min(delayIdx + 1, this.reconnectDelaysMs.length - 1);
        needRegister = true;
        this.logger.warn?.(`[agent-daemon] 轮询异常，${Math.round(waitMs / 1000)}s 后重试: ${err?.message || err}`);
        await sleepAbortable(waitMs, this._pollAbort.signal);
      }
    }
  }

  async stop({ graceMs = 3000 } = {}) {
    this._running = false;
    this._pollAbort.abort();
    const pending = this._activeTaskPromise;
    if (!pending) return;

    let timedOut = false;
    if (!Number.isFinite(graceMs) || graceMs <= 0) {
      this._taskAbort.abort();
      await Promise.race([pending.catch(() => {}), sleepAbortable(500)]);
      return;
    }
    await Promise.race([
      pending.catch(() => {}),
      sleepAbortable(graceMs).then(() => {
        timedOut = true;
      }),
    ]);
    if (timedOut && this._activeTaskPromise) {
      this._taskAbort.abort();
      await Promise.race([pending.catch(() => {}), sleepAbortable(500)]);
    }
  }
}
